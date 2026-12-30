import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/config";
import { Lifecycle } from "../src/lifecycle";
import type { Bucket } from "../src/r2";

const endpoint = "https://worker.example/mcp";
const provider = "https://api.runpod.io/v2/pods";
const bridge = "https://test-pod-8189.proxy.runpod.net";
const workflow = { "1": { class_type: "TextEncoder", inputs: { text: "{{prompt}}" } } };
const generationId = "11111111-1111-4111-8111-111111111111";
const downloadId = "22222222-2222-4222-8222-222222222222";
const syncId = "33333333-3333-4333-8333-333333333333";
const activeKey = "state/active_pod.json";
const resultKey = `jobs/${generationId}.json`;

function fakeBucket() {
  const objects = new Map<string, { text: string; etag: string }>();
  let revision = 0;
  return {
    get: vi.fn<Bucket["get"]>(async (key) => {
      const object = objects.get(key);
      return object ? {
        size: new TextEncoder().encode(object.text).byteLength, etag: object.etag,
        json: async () => JSON.parse(object.text),
      } : null;
    }),
    put: vi.fn<Bucket["put"]>(async (key, text, options) => {
      const current = objects.get(key);
      const ifMatch = options?.onlyIf?.get("If-Match");
      if ((options?.onlyIf?.get("If-None-Match") === "*" && current) ||
          (ifMatch && ifMatch !== `"${current?.etag}"`)) return null;
      const etag = String(++revision);
      objects.set(key, { text, etag });
      return { etag };
    }),
    delete: vi.fn<Bucket["delete"]>(async (key) => { objects.delete(key); }),
    list: vi.fn<Bucket["list"]>(async ({ prefix, cursor, limit }) => {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const offset = Number(cursor ?? 0);
      const objectsPage = keys.slice(offset, offset + limit).map((key) => ({
        key, size: new TextEncoder().encode(objects.get(key)!.text).byteLength, uploaded: new Date("2026-01-02"),
      }));
      return offset + limit < keys.length
        ? { objects: objectsPage, truncated: true, cursor: String(offset + limit) }
        : { objects: objectsPage, truncated: false };
    }),
  };
}

interface ToolResult {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function fixture() {
  const bucket = fakeBucket();
  const env: Env = {
    R2_BUCKET: bucket,
    MCP_AUTH_TOKEN: "worker-token",
    RUNPOD_API_KEY: "provider-token",
    RUNPOD_TERMINATION_API_KEY: "termination-token",
    RUNPOD_CONTAINER_IMAGE: "ghcr.io/example/comfy-pod:test",
    COMFY_WEBUI_PASSWORD: "sample-password-123",
    R2_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    R2_BUCKET_NAME: "test-bucket",
    R2_ACCESS_KEY_ID: "test-access-key",
    R2_SECRET_ACCESS_KEY: "test-secret",
  };
  function rpc(method: string, params?: unknown, overrides?: HeadersInit) {
    const headers = new Headers({
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer worker-token",
      "Content-Type": "application/json",
    });
    new Headers(overrides).forEach((value, name) => headers.set(name, value));
    return worker.fetch(new Request(endpoint, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }), env);
  }
  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const response = await rpc("tools/call", { name, arguments: args });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const envelope = await response.json();
    expect(envelope).toMatchObject({ jsonrpc: "2.0", id: 1, result: { content: expect.any(Array) } });
    return envelope.result;
  }
  async function success(name: string, args?: Record<string, unknown>) {
    const result = await call(name, args);
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toBeDefined();
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
    return result.structuredContent!;
  }
  return { env, bucket, rpc, call, success };
}

afterEach(() => vi.unstubAllGlobals());

describe("Worker HTTP and MCP tools", () => {
  it.each(["default", "injected"])("calls RunPod and the sidecar with a Workers-compatible %s fetch", async (mode) => {
    const { env, bucket } = fixture();
    const active = { pod_id: "test-pod", gpu_type: "test-gpu", profile: "default", name: "test", bridge_token: "bridge-token" };
    await bucket.put(activeKey, JSON.stringify(active));
    const request = vi.fn<typeof fetch>(async function (this: unknown, input) {
      if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
      if (input === provider + "/test-pod") return Response.json({ id: "test-pod", status: "RUNNING" });
      if (input === bridge + "/health") {
        return Response.json({ status: "ready", queue_depth: 0, idle_shutdown_seconds: null, active_jobs: 0 });
      }
      throw new Error(`Unexpected request: ${input}`);
    });
    vi.stubGlobal("fetch", request);
    const lifecycle = new Lifecycle(env, mode === "injected" ? globalThis.fetch : undefined);

    await expect(lifecycle.status()).resolves.toMatchObject({ status: "ready", runpod_status: "RUNNING" });
    expect(request.mock.calls.map(([input]) => input)).toEqual([provider + "/test-pod", bridge + "/health"]);
    expect(request.mock.contexts).toEqual([undefined, undefined]);
  });

  it("serves public health with no caching and returns 404 on another route", async () => {
    const { env, bucket } = fixture();
    const response = await worker.fetch(new Request("https://worker.example/health"), env);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toEqual({ status: "ok" });
    expect((await worker.fetch(new Request("https://worker.example/unknown"), env)).status).toBe(404);
    expect(bucket.get).not.toHaveBeenCalled();
  });

  it.each([undefined, "Basic worker-token", "Bearer wrong-token"])(
    "rejects absent or invalid MCP credentials (%s)", async (authorization) => {
      const { env, bucket } = fixture();
      const response = await worker.fetch(new Request(endpoint, {
        method: "POST",
        headers: authorization ? { Authorization: authorization } : undefined,
      }), env);
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe('Bearer realm="comfyui-runpod-mcp"');
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(bucket.get).not.toHaveBeenCalled();
      expect(bucket.list).not.toHaveBeenCalled();
    },
  );

  it("rejects a foreign origin, incorrect content type, malformed JSON and oversized bodies", async () => {
    const { env, rpc } = fixture();
    expect((await rpc("tools/list", {}, { Origin: "https://foreign.example" })).status).toBe(403);
    expect((await rpc("tools/list", {}, { "Content-Type": "text/plain" })).status).toBe(415);
    const post = (body: string) => worker.fetch(new Request(endpoint, {
      method: "POST", headers: { Authorization: "Bearer worker-token", "Content-Type": "application/json" }, body,
    }), env);
    expect((await post("{")).status).toBe(400);
    expect((await post(JSON.stringify("x".repeat(288 * 1024)))).status).toBe(413);
  });

  it("advertises every tool and lists bundled and paginated R2 assets", async () => {
    const { bucket, rpc, success } = fixture();
    const response = await rpc("tools/list");
    expect(response.status).toBe(200);
    const { result } = await response.json();
    expect(result.tools.map(({ name }: { name: string }) => name)).toEqual([
      "list_workflows", "start_comfyui", "get_status", "submit_generation", "get_generation_result",
      "download_model_to_r2", "sync_to_r2", "open_webui_url", "stop_comfyui",
    ]);
    expect(await success("list_workflows")).toMatchObject({
      workflows: { items: expect.arrayContaining([
        { name: "sdxl_txt2img", description: expect.any(String), source: "bundled" },
        { name: "photo_sdxl", description: expect.any(String), source: "bundled" },
        { name: "photo_chroma", description: expect.any(String), source: "bundled" },
        { name: "photo_zimage", description: expect.any(String), source: "bundled" },
      ]) },
      profiles: { items: expect.arrayContaining([
        { name: "default", description: expect.any(String), source: "bundled" },
        { name: "photo_sdxl", description: expect.any(String), source: "bundled" },
        { name: "photo_chroma", description: expect.any(String), source: "bundled" },
        { name: "photo_zimage", description: expect.any(String), source: "bundled" },
      ]) },
    });
    await bucket.put("workflows/custom.json", JSON.stringify(workflow));
    await bucket.put("models/checkpoints/a.safetensors", "first");
    await bucket.put("models/checkpoints/b.safetensors", "second");
    expect(await success("list_workflows", { assets: "models", limit: 1 })).toEqual({
      workflows: { items: [{ name: "custom", key: "workflows/custom.json", source: "r2" }], next_cursor: null },
      profiles: { items: expect.any(Array), next_cursor: null },
      assets: { items: [{
        key: "models/checkpoints/a.safetensors", size_bytes: 5, uploaded_at: "2026-01-02T00:00:00.000Z",
      }], next_cursor: "1" },
    });
    expect((await success("list_workflows", { assets: "models", limit: 1, asset_cursor: "1" })).assets)
      .toMatchObject({ items: [{ key: "models/checkpoints/b.safetensors" }], next_cursor: null });
  });

  it("submits the bundled photo_sdxl workflow with overrides", async () => {
    const { bucket, success } = fixture();
    await bucket.put(activeKey, JSON.stringify({
      name: "comfy-mcp-test", pod_id: "test-pod", bridge_token: "bridge-token",
      gpu_type: "Test GPU", profile: "photo_sdxl",
    }));
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(bridge + "/jobs");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        workflow: {
          "1": { inputs: { ckpt_name: "bigasp.safetensors" } },
          "2": { inputs: { text: "Candid portrait in daylight" } },
          "7": { inputs: { model_name: "4x-UltraSharp.pth" } },
          "11": { inputs: { steps: 14, denoise: 0.3 } },
          "13": { class_type: "SaveImage", inputs: { filename_prefix: "photo_sdxl" } },
        },
      });
      return Response.json({ job_id: generationId, status: "queued" }, { status: 202 });
    });
    vi.stubGlobal("fetch", request);

    expect(await success("submit_generation", {
      workflow: "photo_sdxl",
      prompt: "Candid portrait in daylight",
      extra_params: { checkpoint_name: "bigasp.safetensors", hires_steps: 14, hires_denoise: 0.3 },
    })).toEqual({ job_id: generationId, status: "queued" });
    expect(bucket.get).toHaveBeenCalledWith("workflows/photo_sdxl.json");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: "photo_chroma",
      extraParams: { shift: 1.5 },
      expectedNodes: {
        "1": { inputs: { unet_name: "Chroma1-HD-fp8mixed.safetensors" } },
        "5": { inputs: { shift: 1.5 } },
        "6": { inputs: { text: "Candid portrait in daylight" } },
        "11": { inputs: { steps: 28 } },
        "15": { class_type: "SaveImage", inputs: { filename_prefix: "photo_chroma" } },
      },
    },
    {
      name: "photo_zimage",
      extraParams: { lora1_strength: 0.6, lora2_strength: 0, shift: 2.5, hires_denoise: 0.2 },
      expectedNodes: {
        "1": { inputs: { ckpt_name: "z-image-turbo-fp8-aio.safetensors" } },
        "2": { inputs: { strength_model: 0.6 } },
        "3": { inputs: { strength_model: 0 } },
        "4": { inputs: { shift: 2.5 } },
        "5": { inputs: { text: "Candid portrait in daylight" } },
        "8": { inputs: { steps: 10 } },
        "12": { inputs: { steps: 8, sampler_name: "res_multistep", denoise: 0.2 } },
        "14": { class_type: "SaveImage", inputs: { filename_prefix: "photo_zimage" } },
      },
    },
  ])("submits the bundled $name workflow with overrides", async ({ name, extraParams, expectedNodes }) => {
    const { bucket, success } = fixture();
    await bucket.put(activeKey, JSON.stringify({
      name: "comfy-mcp-test", pod_id: "test-pod", bridge_token: "bridge-token",
      gpu_type: "Test GPU", profile: name,
    }));
    const request = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe(bridge + "/jobs");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toMatchObject({ workflow: expectedNodes });
      return Response.json({ job_id: generationId, status: "queued" }, { status: 202 });
    });
    vi.stubGlobal("fetch", request);

    expect(await success("submit_generation", {
      workflow: name, prompt: "Candid portrait in daylight", extra_params: extraParams,
    })).toEqual({ job_id: generationId, status: "queued" });
    expect(bucket.get).toHaveBeenCalledWith(`workflows/${name}.json`);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("starts a pod, queues all job types and signs persisted generation outputs after termination", async () => {
    const { env, bucket, success } = fixture();
    const webuiUrl = "https://test-pod-8188.proxy.runpod.net";
    const health = { status: "ready", queue_depth: 0, idle_shutdown_seconds: 420, active_jobs: 0 };
    const model = { url: "https://example.com/model.bin", category: "checkpoints", filename: "model.bin" };
    const baseKey = `outputs/${generationId}/`;
    const output = {
      key: baseKey + "image 1.png", filename: "image 1.png", content_type: "image/png",
      size_bytes: 1024, preview_key: baseKey + "previews/000.jpg",
    };
    await bucket.put("workflows/custom.json", JSON.stringify(workflow));

    let bridgeToken: string | undefined;
    const request = vi.fn<typeof fetch>(async (url, init) => {
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url === provider || url === provider + "/test-pod") {
        expect(headers.get("Authorization")).toBe("Bearer provider-token");
      }
      if (url === provider && method === "POST") {
        expect(body).toMatchObject({
          name: expect.stringMatching(/^comfy-mcp-/), image: env.RUNPOD_CONTAINER_IMAGE, disk: 100,
          gpu: { id: "Test GPU", count: 1 }, env: {
            RUNPOD_API_KEY: "termination-token", COMFY_RUNPOD_TERMINATION_KEY: "termination-token",
            IDLE_TIMEOUT_MINUTES: "7", COMFY_PROFILE: "default",
          },
        });
        bridgeToken = body.env.COMFY_BRIDGE_TOKEN;
        expect(bridgeToken).toMatch(/^[a-f0-9]{64}$/);
        return Response.json({ id: "test-pod", status: "RUNNING" }, { status: 201 });
      }
      if (url === provider + "/test-pod" && method === "GET") {
        return Response.json({ id: "test-pod", status: "RUNNING" });
      }
      if (url === provider + "/test-pod" && method === "DELETE") return new Response(null, { status: 204 });

      expect(headers.get("Authorization")).toBe(`Bearer ${bridgeToken}`);
      expect(init?.redirect).toBe("manual");
      if (url === bridge + "/health" && method === "GET") return Response.json(health);
      if (url === bridge + "/jobs" && method === "POST") {
        expect(body).toEqual({ workflow: { "1": { class_type: "TextEncoder", inputs: { text: "Sunlit trees" } } } });
        return Response.json({ job_id: generationId, status: "queued" }, { status: 202 });
      }
      if (url === bridge + `/jobs/${generationId}` && method === "GET") {
        return Response.json({ job_id: generationId, kind: "generation", status: "running" });
      }
      if (url === bridge + "/models/download" && method === "POST") {
        expect(body).toEqual(model);
        return Response.json({ job_id: downloadId, status: "queued" }, { status: 202 });
      }
      if (url === bridge + "/sync-to-r2" && method === "POST") {
        expect(body).toEqual({});
        return Response.json({ job_id: syncId, status: "queued" }, { status: 202 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", request);

    expect(await success("get_status")).toMatchObject({ status: "stopped" });
    expect(await success("start_comfyui", { gpu_preference: "Test GPU", idle_timeout_minutes: 7 })).toEqual({
      pod_id: "test-pod", gpu_type: "Test GPU", profile: "default", webui_url: webuiUrl,
      status: "booting", runpod_status: "RUNNING", reused: false,
    });
    const status = await success("get_status");
    expect(status).toMatchObject({ ...health, runpod_status: "RUNNING", webui_url: webuiUrl });
    expect(await success("open_webui_url")).toEqual(status);
    expect(await success("start_comfyui")).toMatchObject({ pod_id: "test-pod", reused: true, status: "ready" });
    expect(request.mock.calls.filter(([url, init]) => url === provider && init?.method === "POST")).toHaveLength(1);
    expect(await success("submit_generation", { workflow: "custom", prompt: "Sunlit trees" }))
      .toEqual({ job_id: generationId, status: "queued" });
    expect(await success("get_generation_result", { job_id: generationId }))
      .toEqual({ job_id: generationId, kind: "generation", status: "running" });
    expect(await success("download_model_to_r2", model)).toEqual({ job_id: downloadId, status: "queued" });
    expect(await success("sync_to_r2")).toEqual({ job_id: syncId, status: "queued" });

    await bucket.put(resultKey, JSON.stringify({
      job_id: generationId, kind: "generation", status: "completed",
      outputs: [output, { ...output, key: baseKey + "second.png", preview_key: undefined }],
    }));
    expect(await success("stop_comfyui")).toEqual({
      status: "stopped", pod_id: "test-pod", billing_stopped: true, outputs_retained: true,
    });
    expect(request).toHaveBeenLastCalledWith(provider + "/test-pod", expect.objectContaining({ method: "DELETE" }));
    expect(await bucket.get(activeKey)).toBeNull();
    request.mockClear();
    expect(await success("get_status")).toMatchObject({ status: "stopped" });
    const result = await success("get_generation_result", { job_id: generationId, limit: 1 });
    expect(result).toMatchObject({
      job_id: generationId, status: "completed", total_outputs: 2, next_offset: 1, url_expires_in_seconds: 86_400,
    });
    expect(result.outputs).toEqual([expect.objectContaining({
      key: output.key, filename: output.filename, content_type: "image/png", size_bytes: 1024,
      download_url: expect.any(String), preview_url: expect.any(String),
    })]);
    const [file] = result.outputs as { download_url: string; preview_url: string }[];
    for (const [signed, path] of [[file!.download_url, "image%201.png"], [file!.preview_url, "previews/000.jpg"]]) {
      const url = new URL(signed);
      expect(url.origin).toBe(env.R2_ENDPOINT);
      expect(url.pathname).toBe(`/${env.R2_BUCKET_NAME}/${baseKey}${path}`);
      expect(url.searchParams.get("X-Amz-Expires")).toBe("86400");
      expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(await success("get_generation_result", { job_id: generationId, offset: 1 })).toMatchObject({
      next_offset: null, outputs: [{ key: baseKey + "second.png" }],
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("returns tool errors for unknown or invalid workflows, unsafe output metadata and jobs without a pod", async () => {
    const { bucket, call } = fixture();
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    for (const [name, args, message] of [
      ["submit_generation", { workflow: "missing" }, 'Workflow "missing" was not found.'],
      ["submit_generation", { workflow_json: "{" }, "workflow_json must contain valid JSON."],
      ["submit_generation", { workflow_json: { "1": {} } }, 'Invalid API-format ComfyUI node "1".'],
      ["sync_to_r2", {}, "Start ComfyUI before submitting a pod job."],
      ["get_generation_result", { job_id: generationId }, "Job was not found in the active pod or R2."],
    ] as const) {
      expect(await call(name, args)).toEqual({ isError: true, content: [{ type: "text", text: message }] });
    }

    await bucket.put(resultKey, JSON.stringify({
      job_id: generationId, kind: "generation", status: "completed",
      outputs: [{ key: "models/private.bin", filename: "private.bin", content_type: "image/png", size_bytes: 1 }],
    }));
    expect(await call("get_generation_result", { job_id: generationId })).toEqual({
      isError: true, content: [{ type: "text", text: "Job output key does not belong to this job." }],
    });
    expect(request).not.toHaveBeenCalled();
  });
});
