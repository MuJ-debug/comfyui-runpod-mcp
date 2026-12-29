import { describe, expect, it, vi } from "vitest";
import { RunPod, RunPodError } from "../src/runpod";

const options = { name: "comfy-test", image: "test-image:v1", disk: 100, env: { COMFY_PROFILE: "default" } };
const gpus = ["first GPU", "second GPU", "third GPU"];
const v2 = "https://api.runpod.io/v2/pods";
const v1 = "https://rest.runpod.io/v1/pods";

describe("RunPod REST client", () => {
  it("tries GPUs in order after explicit capacity errors and persists each attempt before POST", async () => {
    const events: string[] = [];
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const { gpu } = JSON.parse(String(init?.body));
      events.push(`post:${gpu.id}`);
      if (gpu.id === gpus[0]) return Response.json({ detail: "GPU out of stock" }, { status: 409 });
      if (gpu.id === gpus[1]) return Response.json({ message: "No eligible machines" }, { status: 503 });
      return Response.json({ id: "pod123", status: "RUNNING", gpu: { id: gpu.id } }, { status: 201 });
    });

    const created = await new RunPod("api-token", "v2", request).create(options, gpus, async (gpu) => {
      events.push(`record:${gpu}`);
    });

    expect(created).toEqual({ pod: { id: "pod123", status: "RUNNING", gpu: { id: gpus[2] } }, gpuType: gpus[2] });
    expect(events).toEqual(gpus.flatMap((gpu) => [`record:${gpu}`, `post:${gpu}`]));
    request.mock.calls.forEach(([url, init], index) => {
      expect(url).toBe(v2);
      expect(init).toMatchObject({
        method: "POST", redirect: "manual",
        headers: {
          Authorization: "Bearer api-token", "Content-Type": "application/json",
          "Idempotency-Key": `comfy-test-${index}`,
        },
        signal: expect.any(AbortSignal),
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        ...options, cloud: "SECURE", gpu: { id: gpus[index], count: 1, minCudaVersion: "12.8" },
        ports: ["8188/http", "8189/http"], restarts: { policy: "NEVER", terminateOnExit: true },
      });
    });
  });

  it("uses v1 request fields and falls back to the selected GPU if the response omits it", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ id: "pod-v1", desiredStatus: "RUNNING" }));
    const result = await new RunPod("api-token", "v1", request).create(options, gpus);
    expect(result.gpuType).toBe(gpus[0]);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe(v1);
    expect(new Headers(init?.headers).has("Idempotency-Key")).toBe(false);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      cloudType: "SECURE", computeType: "GPU", gpuTypeIds: [gpus[0]], gpuCount: 1,
      imageName: options.image, containerDiskInGb: options.disk, volumeInGb: 0, env: options.env,
    });
  });

  it("reports exhausted GPU capacity after all candidates fail", async () => {
    const request = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ title: "Insufficient GPU capacity" }, { status: 422 }));
    await expect(new RunPod("api-token", "v2", request).create(options, gpus))
      .rejects.toMatchObject({ status: 409, capacity: true });
    expect(request).toHaveBeenCalledTimes(gpus.length);
  });

  it.each([
    ["authorization", () => Response.json({ detail: "provider response may include sensitive data" }, { status: 401 }), 401],
    ["non-capacity server failure", () => new Response("temporarily unavailable", { status: 503 }), 503],
    ["invalid success payload", () => Response.json({ id: "/invalid" }), 0],
    ["network failure", () => { throw new Error("private connection details"); }, 0],
  ] as const)("stops after a %s and returns a sanitized error", async (_label, respond, status) => {
    const request = vi.fn<typeof fetch>(async () => respond());
    const operation = new RunPod("api-token", "v2", request).create(options, gpus);
    await expect(operation).rejects.toBeInstanceOf(RunPodError);
    await expect(operation).rejects.toMatchObject({
      status, capacity: false,
      message: status ? `RunPod API returned HTTP ${status}.` : "RunPod API timed out or returned an invalid response.",
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("treats an absent pod as a no-op for termination and surfaces other failures", async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const client = new RunPod("api-token", "v2", request);
    await expect(client.terminate("pod123")).resolves.toBeUndefined();
    await expect(client.terminate("pod123")).resolves.toBeUndefined();
    await expect(client.get("pod123")).resolves.toBeNull();
    await expect(client.terminate("pod123")).rejects.toMatchObject({ status: 403 });
    expect(request.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["DELETE", "DELETE", "GET", "DELETE"]);
    for (const [url, init] of request.mock.calls) {
      expect(url).toBe(v2 + "/pod123");
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer api-token");
    }
  });
});
