import { z } from "zod";
import type { Env } from "./config";
import { podUrl } from "./config";
import { makePresigner, putJson, readJson } from "./r2";
import { DEFAULT_GPUS, RunPod, RunPodError, podIdSchema, podStopped, runpodStatus } from "./runpod";

export const ACTIVE_KEY = "state/active_pod.json";
export const LEASE_KEY = "state/lifecycle_lock.json";
const LEASE_MS = 180_000;

const candidateSchema = z.object({ name: z.string(), bridge_token: z.string(), gpu_type: z.string(), profile: z.string() });
const activeSchema = candidateSchema.extend({ pod_id: podIdSchema });
const leaseSchema = z.object({ owner: z.string(), expires: z.number(), candidate: candidateSchema.optional() });
type Candidate = z.infer<typeof candidateSchema>;
export type ActivePod = z.infer<typeof activeSchema>;

export const slug = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const gpuList = z.array(z.string().trim().min(1).max(100)).min(1).max(8);
const idleMinutes = z.number().int().min(1).max(1440);
export const keepAliveInput = z.object({ idle_timeout_minutes: idleMinutes.optional() });
export const startInput = z.object({
  profile: slug.default("default"),
  gpu_preference: z.union([z.string().trim().min(1).max(100), gpuList]).optional(),
  ...keepAliveInput.shape,
  container_disk_gb: z.number().int().min(20).max(2000).default(100),
  force_new: z.boolean().default(false),
});
export type StartInput = z.infer<typeof startInput>;

const healthSchema = z.object({
  status: z.enum(["booting", "syncing_models", "starting_comfyui", "ready", "stopped"]),
  queue_depth: z.number().int().nonnegative().nullable(),
  idle_shutdown_seconds: z.number().int().nonnegative().nullable(),
  active_jobs: z.number().int().nonnegative(),
  bootstrap_error: z.string().optional(),
});
const keepAliveResponse = z.object({
  ok: z.literal(true),
  idle_timeout_minutes: idleMinutes,
  idle_shutdown_seconds: z.number().int().nonnegative(),
});

function summary(active: ActivePod) {
  return {
    pod_id: active.pod_id,
    gpu_type: active.gpu_type,
    profile: active.profile,
    webui_url: podUrl(active.pod_id, 8188),
  };
}

export class PodBridgeError extends Error {
  constructor(readonly status: number) {
    super(status ? `Pod sidecar returned HTTP ${status}.` : "Pod sidecar is unreachable.");
  }
}

export class Lifecycle {
  readonly runpod: RunPod;

  constructor(private readonly env: Env, private readonly request: typeof fetch = (input, init) => fetch(input, init)) {
    const version = env.RUNPOD_API_VERSION ?? "v2";
    if (version !== "v1" && version !== "v2") throw new Error("Invalid RUNPOD_API_VERSION.");
    this.runpod = new RunPod(env.RUNPOD_API_KEY, version, request);
  }

  async active() {
    const record = await readJson(this.env.R2_BUCKET, ACTIVE_KEY, 4096);
    return record ? { etag: record.etag, pod: activeSchema.parse(record.value) } : null;
  }

  private async lease() {
    const bucket = this.env.R2_BUCKET;
    const previous = await readJson(bucket, LEASE_KEY, 4096);
    const held = previous ? leaseSchema.parse(previous.value) : null;
    if (held && held.expires > Date.now()) return null;

    const owner = crypto.randomUUID();
    let etag = previous?.etag;
    const write = async (expires: number, candidate?: Candidate) => {
      const condition = new Headers(etag ? { "If-Match": `"${etag}"` } : { "If-None-Match": "*" });
      const result = await putJson(bucket, LEASE_KEY, { owner, expires, candidate }, condition);
      if (result) etag = result.etag;
      return result !== null;
    };
    const set = async (candidate?: Candidate) => {
      if (!await write(Date.now() + LEASE_MS, candidate)) throw new Error("Pod lifecycle lease changed. Retry the request.");
    };
    if (!await write(Date.now() + LEASE_MS, held?.candidate)) return null;
    return { pending: held?.candidate, set, release: (candidate?: Candidate) => write(0, candidate) };
  }

  private async save(pod: ActivePod) {
    await putJson(this.env.R2_BUCKET, ACTIVE_KEY, pod);
    return pod;
  }

  private async recover(candidate?: Candidate) {
    if (!candidate) return;
    const found = await this.runpod.findByName(candidate.name);
    if (found && runpodStatus(found) !== "TERMINATED") {
      await this.save({ ...candidate, pod_id: found.id, gpu_type: found.gpu?.id ?? candidate.gpu_type });
    }
  }

  async bridge(active: ActivePod, path: string, body?: unknown): Promise<unknown> {
    const request = this.request;
    let response: Response;
    try {
      response = await request(podUrl(active.pod_id, 8189) + path, {
        method: body === undefined ? "GET" : "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        headers: {
          Authorization: `Bearer ${active.bridge_token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      throw new PodBridgeError(0);
    }
    if (!response.ok) {
      if ([400, 404, 409, 413, 422, 429, 503].includes(response.status)) {
        const error = await response.json().catch(() => null) as { error?: unknown } | null;
        if (typeof error?.error === "string" && error.error.length <= 300 && response.status !== 404) {
          throw new Error(error.error);
        }
      }
      throw new PodBridgeError(response.status);
    }
    return response.json();
  }

  private async resetIdle(pod: ActivePod, input: z.infer<typeof keepAliveInput>) {
    return keepAliveResponse.parse(await this.bridge(pod, "/keepalive", input));
  }

  async keepAlive(input: z.infer<typeof keepAliveInput> = {}) {
    const active = await this.active();
    if (!active) throw new Error("Start ComfyUI before resetting the idle timer.");
    const { idle_timeout_minutes, idle_shutdown_seconds } = await this.resetIdle(active.pod, input);
    return { pod_id: active.pod.pod_id, status: "ok" as const, idle_timeout_minutes, idle_shutdown_seconds };
  }

  async tryKeepAlive(pod?: ActivePod): Promise<boolean> {
    try {
      pod ??= (await this.active())?.pod;
      if (!pod) return false;
      await this.resetIdle(pod, {});
      return true;
    } catch {
      return false;
    }
  }

  async status(keepAlive = false) {
    const active = await this.active();
    if (!active) {
      const record = await readJson(this.env.R2_BUCKET, LEASE_KEY, 4096);
      const lease = record ? leaseSchema.parse(record.value) : null;
      return {
        status: lease && lease.expires > Date.now() ? "booting" : "stopped",
        queue_depth: null, idle_shutdown_seconds: null,
        ...(lease?.candidate ? { provisioning_recovery: true } : {}),
      };
    }
    const pod = await this.runpod.get(active.pod.pod_id);
    const runpod_status = pod ? runpodStatus(pod) : "TERMINATED";
    const base = { ...summary(active.pod), runpod_status, queue_depth: null, idle_shutdown_seconds: null };
    if (runpod_status === "TERMINATED") {
      const lease = await this.lease();
      if (lease) {
        // This cleanup must leave an unrelated pending create recoverable.
        try {
          if ((await this.active())?.etag === active.etag) await this.env.R2_BUCKET.delete(ACTIVE_KEY);
        } finally {
          await lease.release(lease.pending);
        }
      }
    }
    if (podStopped(runpod_status)) return { ...base, status: "stopped" };
    if (keepAlive) await this.tryKeepAlive(active.pod);
    try {
      const health = healthSchema.parse(await this.bridge(active.pod, "/health"));
      const seconds = health.idle_shutdown_seconds;
      return {
        ...base, ...health,
        ...(seconds !== null && seconds <= 300 && {
          idle_warning: `Pod will auto-terminate in ${seconds}s. Call keep_alive to reset or extend the idle timer.`,
        }),
      };
    } catch (error) {
      if (error instanceof PodBridgeError && [401, 403].includes(error.status)) throw error;
      return { ...base, status: "booting", sidecar_reachable: false };
    }
  }

  async start(input: StartInput) {
    const lease = await this.lease();
    if (!lease) return { status: "provisioning_in_progress" };
    let uncertain = Boolean(lease.pending);
    try {
      await this.recover(lease.pending);
      uncertain = false;
      const current = (await this.active())?.pod;
      if (current) {
        const pod = await this.runpod.get(current.pod_id);
        if (!input.force_new && pod && !podStopped(runpodStatus(pod))) {
          const health = await this.bridge(current, "/health").then(
            (value) => healthSchema.safeParse(value).data, () => undefined,
          );
          return { ...summary(current), status: health?.status ?? "booting",
            runpod_status: runpodStatus(pod), reused: true };
        }
      }
      const image = this.env.RUNPOD_CONTAINER_IMAGE?.trim();
      if (!image) throw new Error("Set RUNPOD_CONTAINER_IMAGE to the published pod image from the README.");
      const idle = input.idle_timeout_minutes ?? Number(this.env.IDLE_TIMEOUT_MINUTES ?? 15);
      if (!Number.isInteger(idle) || idle < 1 || idle > 1440) throw new Error("Invalid IDLE_TIMEOUT_MINUTES.");
      const configured = this.env.RUNPOD_GPU_PREFERENCE?.split(",").map((gpu) => gpu.trim()).filter(Boolean);
      const gpuPreference = [...new Set(gpuList.parse(typeof input.gpu_preference === "string"
        ? [input.gpu_preference] : input.gpu_preference ?? configured ?? DEFAULT_GPUS))];
      if (!/^[!-~]{16,72}$/.test(this.env.COMFY_WEBUI_PASSWORD ?? "")) {
        throw new Error("Configure COMFY_WEBUI_PASSWORD with 16–72 printable ASCII characters, excluding spaces.");
      }
      makePresigner(this.env); // Validate R2 settings before paying for a pod.
      if (current) {
        await this.runpod.terminate(current.pod_id);
        await this.env.R2_BUCKET.delete(ACTIVE_KEY);
      }

      const name = `comfy-mcp-${crypto.randomUUID()}`;
      const bridge_token = Array.from(crypto.getRandomValues(new Uint8Array(32)),
        (byte) => byte.toString(16).padStart(2, "0")).join("");
      const candidate = { name, bridge_token, profile: input.profile };
      const created = await this.runpod.create({
        name, image, disk: input.container_disk_gb,
        env: {
          R2_ENDPOINT: this.env.R2_ENDPOINT,
          R2_BUCKET_NAME: this.env.R2_BUCKET_NAME,
          R2_ACCESS_KEY_ID: this.env.R2_ACCESS_KEY_ID,
          R2_SECRET_ACCESS_KEY: this.env.R2_SECRET_ACCESS_KEY,
          COMFY_PROFILE: input.profile,
          IDLE_TIMEOUT_MINUTES: String(idle),
          RUNPOD_API_VERSION: this.runpod.version,
          RUNPOD_API_KEY: this.env.RUNPOD_TERMINATION_API_KEY || this.env.RUNPOD_API_KEY,
          COMFY_RUNPOD_TERMINATION_KEY: this.env.RUNPOD_TERMINATION_API_KEY || this.env.RUNPOD_API_KEY,
          COMFY_BRIDGE_TOKEN: bridge_token,
          COMFY_WEBUI_PASSWORD: this.env.COMFY_WEBUI_PASSWORD,
        },
      }, gpuPreference, async (gpu_type) => {
        await lease.set({ ...candidate, gpu_type });
        uncertain = true;
      });
      const active = await this.save({ ...candidate, pod_id: created.pod.id, gpu_type: created.gpuType });
      uncertain = false;
      return { ...summary(active), status: "booting", runpod_status: runpodStatus(created.pod), reused: false };
    } catch (error) {
      if (error instanceof RunPodError && (error.capacity || (error.status >= 400 && error.status < 500 && error.status !== 408))) {
        uncertain = false;
        if (error.capacity) throw new Error("No requested GPU has available Secure Cloud capacity.");
      }
      if (uncertain) throw new Error("RunPod provisioning could not be confirmed. Retry start or stop after three minutes to reconcile the request.");
      throw error;
    } finally {
      if (!uncertain) await lease.release();
    }
  }

  async stop() {
    const lease = await this.lease();
    if (!lease) throw new Error("A pod lifecycle operation is in progress. Retry shortly.");
    let recovered = !lease.pending;
    try {
      await this.recover(lease.pending);
      recovered = true;
      const active = (await this.active())?.pod;
      if (active) {
        await this.runpod.terminate(active.pod_id);
        await this.env.R2_BUCKET.delete(ACTIVE_KEY);
      }
      return { status: "stopped", pod_id: active?.pod_id ?? null, billing_stopped: true, outputs_retained: true };
    } finally {
      if (recovered) await lease.release();
    }
  }
}
