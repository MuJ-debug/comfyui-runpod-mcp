import { z } from "zod";

export const DEFAULT_GPUS = [
  "NVIDIA GeForce RTX 4090",
  "NVIDIA A40",
  "NVIDIA L40S",
  "NVIDIA RTX PRO 4500 Blackwell",
  "NVIDIA L4",
  "NVIDIA RTX 4000 Ada Generation",
  "NVIDIA RTX PRO 6000 Blackwell Server Edition MIG 1g.24gb",
  "NVIDIA GeForce RTX 5090",
] as const;
export const podIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,59}$/i);
const podSchema = z.object({
  id: podIdSchema,
  name: z.string().optional(),
  status: z.string().optional(),
  desiredStatus: z.string().optional(),
  gpu: z.object({ id: z.string().optional() }).nullish(),
});
const listSchema = z.object({
  pods: z.array(podSchema),
  pagination: z.object({ nextCursor: z.string().nullable(), hasNextPage: z.boolean() }),
});

type Pod = z.infer<typeof podSchema>;
export type ApiVersion = "v1" | "v2";
interface CreateOptions {
  name: string;
  image: string;
  disk: number;
  env: Record<string, string>;
}
interface CreateV2 extends CreateOptions {
  cloud: "SECURE";
  gpu: { id: string; count: 1; minCudaVersion: string };
  ports: string[];
  restarts: { policy: "NEVER"; terminateOnExit: true };
}
interface CreateV1 {
  name: string;
  cloudType: "SECURE";
  computeType: "GPU";
  gpuTypeIds: string[];
  gpuCount: 1;
  imageName: string;
  containerDiskInGb: number;
  volumeInGb: 0;
  ports: string[];
  env: Record<string, string>;
}

export const runpodStatus = (pod: Pod) => pod.status ?? pod.desiredStatus ?? "UNKNOWN";
export const podStopped = (status: string) => ["TERMINATED", "EXITED", "ERROR"].includes(status);

// Provider error bodies can echo credentials or pod environment variables.
const httpErrorDetails: Readonly<Partial<Record<number, string>>> = {
  400: "The request was invalid.",
  401: "Authentication failed.",
  403: "Access was denied.",
  404: "The resource was not found.",
  408: "The request timed out.",
  409: "The request conflicted with the current resource state.",
  422: "The request failed validation.",
  429: "The rate limit was exceeded.",
  502: "An upstream service failed.",
  503: "The service is temporarily unavailable.",
  504: "An upstream service timed out.",
};

export class RunPodError extends Error {
  readonly detail: string | undefined;

  constructor(public readonly status: number, public readonly capacity = false) {
    const detail = capacity ? "Requested GPU capacity is unavailable."
      : httpErrorDetails[status] ?? (status >= 500 && status < 600 ? "The service encountered an error."
        : status >= 400 && status < 500 ? "The request was rejected." : undefined);
    super(status ? `RunPod API returned HTTP ${status}.${detail ? ` ${detail}` : ""}`
      : "RunPod API timed out or returned an invalid response.");
    this.detail = detail;
  }
}

export class RunPod {
  private readonly base: string;
  constructor(private readonly apiKey: string, readonly version: ApiVersion = "v2",
    private readonly request: typeof fetch = (input, init) => fetch(input, init)) {
    this.base = version === "v1" ? "https://rest.runpod.io/v1/pods" : "https://api.runpod.io/v2/pods";
  }

  private async call(path: string, init: RequestInit = {}) {
    if (!this.apiKey) throw new Error("Configure RUNPOD_API_KEY.");
    const request = this.request;
    let response: Response;
    try {
      response = await request(this.base + path, {
        ...init,
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...(init.body ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new RunPodError(0);
    }
    return response;
  }

  private async fail(response: Response): Promise<never> {
    const error = await response.json().catch(() => ({})) as Record<string, unknown> | null;
    const detail = [error?.title, error?.detail, error?.message].filter((value) => typeof value === "string").join(" ");
    const capacity = [400, 404, 409, 422, 503].includes(response.status) &&
      /capacity|out of stock|insufficient (?:gpu|resources)|not enough (?:free |available )?(?:gpu|resources)|no (?:available |eligible )?(?:gpu|machines?|instances?)\b|no longer (?:any )?(?:gpu|machine|instance)s? available\b|unable to find (?:a |an )?(?:machine|instance)|(?:gpu|resource)s? (?:is |are )?(?:unavailable|not available)/i.test(detail);
    throw new RunPodError(response.status, capacity);
  }

  async create(options: CreateOptions, gpuPreference: readonly string[],
    beforeAttempt: (gpuType: string) => Promise<void> = async () => {}) {
    const ports = ["8188/http", "8189/http"];
    for (const gpuType of gpuPreference) {
      await beforeAttempt(gpuType);
      const body: CreateV1 | CreateV2 = this.version === "v1" ? {
        name: options.name, cloudType: "SECURE", computeType: "GPU", gpuCount: 1,
        gpuTypeIds: [gpuType], imageName: options.image, containerDiskInGb: options.disk,
        volumeInGb: 0, ports, env: options.env,
      } : {
        ...options, cloud: "SECURE", gpu: { id: gpuType, count: 1, minCudaVersion: "12.8" }, ports,
        restarts: { policy: "NEVER", terminateOnExit: true },
      };
      const response = await this.call("", {
        method: "POST",
        headers: this.version === "v2" ? { "Idempotency-Key": `${options.name}-${gpuPreference.indexOf(gpuType)}` } : undefined,
        body: JSON.stringify(body),
      });
      if (response.ok) {
        const result = podSchema.safeParse(await response.json().catch(() => null));
        if (!result.success) throw new RunPodError(0);
        return { pod: result.data, gpuType: result.data.gpu?.id ?? gpuType };
      }
      try {
        await this.fail(response);
      } catch (error) {
        if (!(error instanceof RunPodError && error.capacity)) throw error;
      }
    }
    throw new RunPodError(409, true);
  }

  async get(id: string) {
    const response = await this.call("/" + encodeURIComponent(id));
    if (response.status === 404) return null;
    if (!response.ok) await this.fail(response);
    return podSchema.parse(await response.json());
  }

  async findByName(name: string): Promise<Pod | undefined> {
    if (this.version === "v1") {
      const response = await this.call("?name=" + encodeURIComponent(name));
      if (!response.ok) await this.fail(response);
      return z.array(podSchema).parse(await response.json()).find((pod) => pod.name === name);
    }

    let cursor: string | null = null;
    // Bound each lifecycle request well below the Workers Free subrequest limit.
    for (let page = 0; page < 5; page++) {
      const response = await this.call("?limit=1000" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
      if (!response.ok) await this.fail(response);
      const { pods, pagination } = listSchema.parse(await response.json());
      const pod = pods.find((entry) => entry.name === name);
      if (pod || !pagination.hasNextPage) return pod;
      cursor = pagination.nextCursor;
      if (!cursor) break;
    }
    throw new Error("RunPod recovery could not scan the complete pod list. Check the RunPod console before retrying.");
  }

  async terminate(id: string) {
    const response = await this.call("/" + encodeURIComponent(id), { method: "DELETE" });
    if (response.status !== 404 && !response.ok) await this.fail(response);
  }
}
