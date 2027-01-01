import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/config";
import { Lifecycle } from "../src/lifecycle";
import type { Bucket } from "../src/r2";
import { MAX_STAGED_IMAGE_BYTES, MAX_UPLOAD_IMAGE_BYTES } from "../src/input-images";

const endpoint = "https://worker.example/mcp";
const provider = "https://api.runpod.io/v2/pods";
const bridge = "https://test-pod-8189.proxy.runpod.net";
const workflow = { "1": { class_type: "TextEncoder", inputs: { text: "{{prompt}}" } } };
const generationId = "11111111-1111-4111-8111-111111111111";
const downloadId = "22222222-2222-4222-8222-222222222222";
const syncId = "33333333-3333-4333-8333-333333333333";
const pullId = "44444444-4444-4444-8444-444444444444";
const activeKey = "state/active_pod.json";
const resultKey = `jobs/${generationId}.json`;
const activePod = { pod_id: "test-pod", gpu_type: "test-gpu", profile: "default", name: "test", bridge_token: "bridge-token" };

function fakeBucket() {
  const objects = new Map<string, { data: Uint8Array; etag: string }>();
  let revision = 0;
  return {
    get: vi.fn<Bucket["get"]>(async (key) => {
      const object = objects.get(key);
      return object ? {
        size: object.data.byteLength, etag: object.etag,
        json: async () => JSON.parse(new TextDecoder().decode(object.data)),
      } : null;
    }),
    head: vi.fn<Bucket["head"]>(async (key) => {
      const object = objects.get(key);
      return object ? { size: object.data.byteLength } : null;
    }),
    put: vi.fn<Bucket["put"]>(async (key, value, options) => {
      const current = objects.get(key);
      const ifMatch = options?.onlyIf?.get("If-Match");
      if ((options?.onlyIf?.get("If-None-Match") === "*" && current) ||
          (ifMatch && ifMatch !== `"${current?.etag}"`)) return null;
      const etag = String(++revision);
      objects.set(key, { data: typeof value === "string" ? new TextEncoder().encode(value) : value.slice(), etag });
      return { etag };
    }),
    delete: vi.fn<Bucket["delete"]>(async (key) => { objects.delete(key); }),
    list: vi.fn<Bucket["list"]>(async ({ prefix, cursor, limit }) => {
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const offset = Number(cursor ?? 0);
      const objectsPage = keys.slice(offset, offset + limit).map((key) => ({
        key, size: objects.get(key)!.data.byteLength, uploaded: new Date("2026-01-02"),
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
  async function failure(name: string, args?: Record<string, unknown>) {
    const result = await call(name, args);
    expect(result.isError).toBe(true);
    return result.content[0]?.text;
  }
  const trackPod = () => bucket.put(activeKey, JSON.stringify(activePod));
  return { env, bucket, rpc, call, success, failure, trackPod };
}

afterEach(() => vi.unstubAllGlobals());

const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG1sAAAAASUVORK5CYII=";
const pngBytes = Uint8Array.from(Buffer.from(pngBase64, "base64"));
const imageUrl = "https://images.example/reference.png?version=1";

function dnsResponse(url: string, records = ["8.8.8.8"], ipv6: string[] = []) {
  const type = Number(new URL(url).searchParams.get("type"));
  return Response.json({ Status: 0, Answer: (type === 1 ? records : ipv6).map((data) => ({ type, data })) });
}

describe("input image MCP tools", () => {
  it("downloads public HTTPS redirects, stores bytes and metadata, signs the GET, and keeps the Pod alive", async () => {
    const { bucket, success, trackPod } = fixture();
    await trackPod();
    const redirected = "https://cdn.example/pose.png";
    const request = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://cloudflare-dns.com/")) return dnsResponse(url);
      if (url === imageUrl) {
        expect(init?.redirect).toBe("manual");
        return new Response(null, { status: 302, headers: { Location: redirected } });
      }
      if (url === redirected) return new Response(pngBytes, { headers: { "Content-Type": "image/png; binary=1" } });
      expect(url).toBe(bridge + "/keepalive");
      expect(init).toMatchObject({ method: "POST", headers: { Authorization: "Bearer bridge-token" } });
      return Response.json({ idle_timeout_minutes: 15, idle_shutdown_seconds: 900 });
    });
    vi.stubGlobal("fetch", request);
    const result = await success("upload_input_image", { filename: "pose.png", source_url: imageUrl });
    expect(result).toMatchObject({ r2_key: "inputs/pose.png", size_bytes: pngBytes.length, content_type: "image/png" });
    const signed = new URL(String(result.url));
    expect(signed.origin).toBe("https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com");
    expect(signed.pathname).toBe("/test-bucket/inputs/pose.png");
    expect(signed.searchParams.get("X-Amz-Expires")).toBe("86400");
    expect(signed.searchParams.get("X-Amz-Signature")).toMatch(/^[\da-f]{64}$/);
    expect(bucket.put).toHaveBeenLastCalledWith("inputs/pose.png", pngBytes, { httpMetadata: { contentType: "image/png" } });
    expect(request.mock.lastCall?.[0]).toBe(bridge + "/keepalive");
    expect((await success("list_workflows", { assets: "inputs" })).assets).toMatchObject({
      items: [{ key: "inputs/pose.png", size_bytes: pngBytes.length }],
    });
  });

  it("accepts binary uploads above the regular RPC cap with no active Pod", async () => {
    const { bucket, success } = fixture();
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    const bytes = Buffer.alloc(300 * 1024);
    bytes.set(pngBytes);
    expect(await success("upload_input_image", {
      filename: "pose.PNG", base64_data: bytes.toString("base64"), content_type: "image/png",
    })).toMatchObject({ r2_key: "inputs/pose.PNG", size_bytes: bytes.length });
    expect(bucket.put).toHaveBeenCalledWith("inputs/pose.PNG", new Uint8Array(bytes), { httpMetadata: { contentType: "image/png" } });
    expect(request).not.toHaveBeenCalled();
  });

  it("stores the upload even if the active Pod cannot be kept alive", async () => {
    const { success, trackPod } = fixture();
    await trackPod();
    const request = vi.fn<typeof fetch>(async () => Response.json({ error: "Unavailable" }, { status: 503 }));
    vi.stubGlobal("fetch", request);
    expect(await success("upload_input_image", {
      filename: "pose.png", base64_data: pngBase64, content_type: "image/png",
    })).toMatchObject({ r2_key: "inputs/pose.png" });
    expect(request.mock.lastCall?.[0]).toBe(bridge + "/keepalive");
  });

  it.each([
    [{}, /exactly one/],
    [{ source_url: imageUrl, base64_data: pngBase64 }, /exactly one/],
    [{ base64_data: pngBase64 }, /content_type/],
    [{ base64_data: pngBase64, content_type: "image/jpeg" }, /content_type/],
    [{ base64_data: "bl!h", content_type: "image/png" }, /valid base64/],
    [{ base64_data: "YWJjZA==", content_type: "image/png" }, /signature/],
    [{ filename: "../pose.png", base64_data: pngBase64, content_type: "image/png" }, /filename/],
  ] as const)("rejects invalid upload arguments (%j)", async (args, message) => {
    const { bucket, failure } = fixture();
    expect(await failure("upload_input_image", { filename: "pose.png", ...args })).toMatch(message);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it.each([
    ["https://127.0.0.1/pose.png", "literal"],
    ["https://[::1]/pose.png", "literal"],
    ["http://images.example/pose.png", "literal"],
    ["https://images.example:444/pose.png", "literal"],
    [imageUrl, "private IPv4 answer"],
    [imageUrl, "private IPv6 answer"],
    [imageUrl, "private redirect"],
  ])("blocks unsafe HTTPS uploads (%s, %s)", async (source_url, caseName) => {
    const { bucket, failure } = fixture();
    const request = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.startsWith("https://cloudflare-dns.com/")) {
        return dnsResponse(url, caseName === "private IPv4 answer" ? ["8.8.8.8", "192.168.1.1"] : ["8.8.8.8"],
          caseName === "private IPv6 answer" ? ["fd00::1"] : []);
      }
      expect(caseName).toBe("private redirect");
      expect(url).toBe(imageUrl);
      return new Response(null, { status: 307, headers: { Location: "https://169.254.169.254/pose.png" } });
    });
    vi.stubGlobal("fetch", request);
    expect(await failure("upload_input_image", { filename: "pose.png", source_url })).toMatch(/public HTTPS|public internet/);
    expect(request).toHaveBeenCalledTimes(caseName === "literal" ? 0 : caseName === "private redirect" ? 3 : 2);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong MIME type", () => new Response(pngBytes, { headers: { "Content-Type": "image/jpeg" } }), /Content-Type/],
    ["wrong signature", () => new Response("not an image", { headers: { "Content-Type": "image/png" } }), /signature/],
    ["oversized header", () => new Response(pngBytes, {
      headers: { "Content-Type": "image/png", "Content-Length": String(MAX_UPLOAD_IMAGE_BYTES + 1) },
    }), /20 MiB/],
    ["incomplete body", () => new Response(pngBytes, {
      headers: { "Content-Type": "image/png", "Content-Length": String(pngBytes.length + 1) },
    }), /incomplete/],
    ["oversized stream", () => new Response(new ReadableStream({
      start(controller) {
        const chunk = new Uint8Array(1024 ** 2);
        for (let count = 0; count <= 20; count++) controller.enqueue(chunk);
        controller.close();
      },
    }), { headers: { "Content-Type": "image/png" } }), /20 MiB/],
  ] as const)("rejects a bad HTTPS response (%s)", async (_name, response, message) => {
    const { bucket, failure } = fixture();
    vi.stubGlobal("fetch", async (input: string) => input === imageUrl ? response() : dnsResponse(input));
    expect(await failure("upload_input_image", { filename: "pose.png", source_url: imageUrl })).toMatch(message);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it("enforces the decoded base64 size even when the encoded length fits", async () => {
    const { bucket, failure } = fixture();
    const base64_data = Buffer.alloc(MAX_UPLOAD_IMAGE_BYTES + 1).toString("base64");
    expect(await failure("upload_input_image", { filename: "pose.png", content_type: "image/png", base64_data }))
      .toMatch(/exceeds 20 MiB/);
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it("queues the pose preset and injects R2, output, and HTTPS slots into declared LoadImage inputs", async () => {
    const { bucket, success, trackPod } = fixture();
    await trackPod();
    await bucket.put("inputs/pose.png", pngBytes);
    const outputKey = `outputs/${generationId}/000.png`;
    await bucket.put(outputKey, pngBytes);
    const request = vi.fn<typeof fetch>(async (input) => String(input).startsWith("https://cloudflare-dns.com/")
      ? dnsResponse(String(input)) : Response.json({ job_id: generationId, status: "queued" }, { status: 202 }));
    vi.stubGlobal("fetch", request);
    const submission = () => {
      const [url, init] = request.mock.lastCall!;
      expect(url).toBe(bridge + "/jobs");
      return JSON.parse(String(init?.body));
    };
    expect(await success("submit_generation", {
      workflow: "photo_zimage_pose_pro", input_images: { pose_image: "r2://inputs/pose.png" },
    })).toEqual({ job_id: generationId, status: "queued" });
    expect(submission()).toMatchObject({
      workflow: { "30": { class_type: "LoadImage", inputs: { image: "{{pose_image}}" } } },
      input_images: { pose_image: { r2_key: "inputs/pose.png" } },
    });
    await success("submit_generation", {
      workflow_json: {
        workflow: {
          "1": { class_type: "LoadImage", inputs: { image: "local.png" } },
          "2": { class_type: "LoadImage", inputs: { image: "{{reference}}" } },
        },
        parameters: { source: [{ node: "1", input: "image" }] },
      },
      input_images: { source: outputKey, reference: imageUrl },
    });
    expect(submission()).toMatchObject({
      workflow: { "1": { inputs: { image: "{{source}}" } }, "2": { inputs: { image: "{{reference}}" } } },
      input_images: { source: { r2_key: outputKey }, reference: { url: imageUrl } },
    });
    expect(bucket.head.mock.calls).toEqual([["inputs/pose.png"], [outputKey]]);
    expect(request.mock.calls.some(([url]) => url === imageUrl)).toBe(false);
  });

  it("rejects unsafe, missing, empty and oversized submit sources before sending a job", async () => {
    const { bucket, failure, trackPod } = fixture();
    await trackPod();
    bucket.head.mockImplementation(async (key) => key === "outputs/oversize.png" ? { size: MAX_STAGED_IMAGE_BYTES + 1 }
      : key === "inputs/empty.png" ? { size: 0 } : null);
    const request = vi.fn<typeof fetch>(async (input) => dnsResponse(String(input), ["10.0.0.1"]));
    vi.stubGlobal("fetch", request);
    for (const [source, error] of [
      ["inputs/../pose.png", /safe PNG/], ["outputs/%2e%2e/pose.png", /safe PNG/],
      ["inputs/png", /safe PNG/], ["models/pose.png", /safe PNG/], ["https://127.0.0.1/pose.png", /public HTTPS/],
      [imageUrl, /public internet/], ["inputs/missing.png", /not found/],
      ["outputs/oversize.png", /25 MiB/], ["inputs/empty.png", /nonempty/],
    ] as const) {
      expect(await failure("submit_generation", {
        workflow: "photo_zimage_pose_pro", input_images: { pose_image: source },
      })).toMatch(error);
    }
    expect(bucket.head.mock.calls).toEqual([["inputs/missing.png"], ["outputs/oversize.png"], ["inputs/empty.png"]]);
    expect(request.mock.calls.every(([url]) => String(url).startsWith("https://cloudflare-dns.com/"))).toBe(true);
  });
});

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
      "list_workflows", "get_preset", "save_workflow", "save_profile", "start_comfyui", "get_status", "keep_alive",
      "submit_generation", "upload_input_image", "get_generation_result", "download_model_to_r2", "pull_from_r2", "sync_to_r2",
      "open_webui_url", "stop_comfyui",
    ]);
    expect(await success("list_workflows")).toMatchObject({
      workflows: { items: expect.arrayContaining([
        { name: "sdxl_txt2img", description: expect.any(String), source: "bundled" },
        { name: "photo_sdxl", description: expect.any(String), source: "bundled" },
        { name: "photo_chroma", description: expect.any(String), source: "bundled" },
        { name: "photo_zimage", description: expect.any(String), source: "bundled" },
        { name: "photo_chroma_pro", description: expect.any(String), source: "bundled" },
        { name: "photo_zimage_pro", description: expect.any(String), source: "bundled" },
        { name: "photo_zimage_pose_pro", description: expect.any(String), source: "bundled" },
      ]) },
      profiles: { items: expect.arrayContaining([
        { name: "default", description: expect.any(String), source: "bundled" },
        { name: "photo_sdxl", description: expect.any(String), source: "bundled" },
        { name: "photo_chroma", description: expect.any(String), source: "bundled" },
        { name: "photo_zimage", description: expect.any(String), source: "bundled" },
        { name: "photo_chroma_pro", description: expect.any(String), source: "bundled" },
        { name: "photo_zimage_pro", description: expect.any(String), source: "bundled" },
        { name: "photo_zimage_pose_pro", description: expect.any(String), source: "bundled" },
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
      extraParams: {
        lora1_strength: 0.6, lora2_strength: 0, lora3_strength: 0.4, shift: 2.5,
        output_scale: 0.5,
      },
      expectedNodes: {
        "1": { inputs: { ckpt_name: "z-image-turbo-fp8-aio.safetensors" } },
        "2": { inputs: { strength_model: 0.6 } },
        "3": { inputs: { strength_model: 0 } },
        "15": { inputs: { strength_model: 0.4 } },
        "4": { inputs: { shift: 2.5 } },
        "5": { inputs: { text: "Candid portrait in daylight" } },
        "7": { inputs: { width: 1280, height: 1920 } },
        "8": { inputs: { steps: 14 } },
        "10": { inputs: { model_name: "4x-UltraSharp.pth" } },
        "12": { inputs: { scale_by: 0.5 } },
        "13": { class_type: "SaveImage", inputs: { filename_prefix: "photo_zimage" } },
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

  it.each([
    {
      name: "photo_zimage_pro", detail: 0.25, face: 0.3, upscale: 0.24,
      extraParams: { lora1_strength: 0.6, lora2_strength: 0, lora3_strength: 0.4 },
      defaultNodes: {
        "2": { inputs: { strength_model: 0.4 } }, "3": { inputs: { strength_model: 0.45 } },
        "4": { inputs: { strength_model: 0.2 } },
      },
      overrideNodes: {
        "2": { inputs: { strength_model: 0.6 } }, "3": { inputs: { strength_model: 0 } },
        "4": { inputs: { strength_model: 0.4 } },
      },
    },
    { name: "photo_chroma_pro", detail: 0.3, face: 0.32, upscale: 0.25 },
  ])("submits bundled $name with defaults and overrides", async (test) => {
    const { bucket, success, trackPod } = fixture();
    await trackPod();
    const request = vi.fn<typeof fetch>(async () => Response.json({ job_id: generationId, status: "queued" }, { status: 202 }));
    vi.stubGlobal("fetch", request);
    const workflow = test.name;
    const expectSubmission = (detail: number, face: number, upscale: number, scale: number, nodes: object = {}) => {
      const [url, init] = request.mock.lastCall!;
      expect(url).toBe(bridge + "/jobs");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toMatchObject({ workflow: {
        ...nodes,
        "11": { class_type: "DetailDaemonSamplerNode", inputs: { detail_amount: detail } },
        "18": { class_type: "FaceDetailer", inputs: { denoise: face } },
        "20": { class_type: "UltimateSDUpscale", inputs: { denoise: upscale, upscale_by: scale } },
        "21": { class_type: "SaveImage", inputs: { images: ["20", 0], filename_prefix: workflow } },
      } });
    };

    expect(await success("get_preset", { kind: "profile", name: workflow })).toMatchObject({
      source: "bundled", content: { models: expect.arrayContaining([
        { path: "ultralytics/bbox/face_yolov8m.pt", optional: false },
        { path: "sams/sam_vit_b_01ec64.pth", optional: false },
        { path: "upscale_models/4x-UltraSharp.pth", optional: false },
      ]) },
    });
    expect(await success("submit_generation", { workflow })).toEqual({ job_id: generationId, status: "queued" });
    expectSubmission(test.detail, test.face, test.upscale, 1.5, test.defaultNodes);
    await success("submit_generation", {
      workflow,
      extra_params: { ...test.extraParams, detail_amount: 0.5, face_denoise: 0.4, upscale_denoise: 0.35, upscale_by: 2 },
    });
    expectSubmission(0.5, 0.4, 0.35, 2, test.overrideNodes);
    expect(bucket.get).toHaveBeenCalledWith(`workflows/${workflow}.json`);
    expect(request).toHaveBeenCalledTimes(2);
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
      if (url === bridge + "/keepalive" && method === "POST") {
        expect(body).toEqual({});
        return Response.json({ ok: true, idle_timeout_minutes: 7, idle_shutdown_seconds: 420 });
      }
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

describe("R2 presets and hot-loading models", () => {
  it("reads R2 overrides, falls back for missing preset keys and reports missing presets", async () => {
    const { bucket, success, failure } = fixture();
    const workflowKey = "workflows/sdxl_txt2img.json";
    const profileKey = "profiles/default.json";
    const workflowLookup = { kind: "workflow", name: "sdxl_txt2img" };
    const profileLookup = { kind: "profile", name: "default" };
    expect(await success("get_preset", workflowLookup)).toEqual({
      ...workflowLookup, key: workflowKey, source: "bundled", content: expect.objectContaining({ workflow: expect.any(Object) }),
    });
    await bucket.put(workflowKey, JSON.stringify(workflow));
    expect(await success("get_preset", workflowLookup)).toEqual({
      ...workflowLookup, key: workflowKey, source: "r2", content: workflow,
    });
    await bucket.put("profiles/unrelated.json", "{}");
    expect(await success("get_preset", profileLookup)).toEqual({
      ...profileLookup, key: profileKey, source: "bundled", content: expect.objectContaining({ models: expect.any(Array) }),
    });
    expect(await failure("get_preset", { kind: "workflow", name: "constructor" })).toMatch(/not found.*404/);
    expect(await failure("get_preset", { kind: "profile", name: "missing" })).toMatch(/not found.*404/);
  });

  it("saves an object and a JSON manifest to R2 while the Pod is stopped, with an atomic overwrite guard", async () => {
    const { bucket, success, failure } = fixture();
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    const key = "workflows/draft.json";
    const graph = { "1": { class_type: "TextEncoder", inputs: { text: "Forest" } } };
    const manifest = { description: "A draft", defaults: { prompt: "Trees" }, workflow };
    expect(await success("save_workflow", { name: "draft", workflow_json: graph, overwrite: false })).toEqual({
      name: "draft", key, saved: true, keep_alive_applied: false,
    });
    expect(bucket.put).toHaveBeenCalledWith(key, JSON.stringify(graph), {
      onlyIf: new Headers({ "If-None-Match": "*" }), httpMetadata: { contentType: "application/json" },
    });
    expect(await failure("save_workflow", { name: "draft", workflow_json: manifest, overwrite: false })).toMatch(/already exists.*409/);
    expect(await (await bucket.get(key))?.json()).toEqual(graph);
    await success("save_workflow", { name: "draft", workflow_json: JSON.stringify(manifest, null, 2) });
    expect(await (await bucket.get(key))?.json()).toEqual(manifest);
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON, broken workflow graphs and manifests, and oversized inputs before saving", async () => {
    const { bucket, failure } = fixture();
    for (const [workflow_json, message] of [
      ["{", /must contain valid JSON/],
      [{ "1": {} }, /Invalid API-format ComfyUI node/],
      [{ workflow, defaults: { prompt: "trees" }, parameters: { prompt: [{ node: "2", input: "text" }] } }, /Invalid workflow target/],
      [{ workflow }, /Missing workflow parameter/],
      [{ ...workflow, "1": { class_type: "TextEncoder", inputs: { text: "é".repeat(132_000) } } }, /exceeds 256 KiB/],
      [JSON.stringify({ "1": { class_type: "TextEncoder", inputs: {} } }) + " ".repeat(256 * 1024), /exceeds 256 KiB/],
    ] as const) {
      expect(await failure("save_workflow", { name: "invalid", workflow_json })).toMatch(message);
    }
    expect(bucket.put).not.toHaveBeenCalled();
  });

  it("saves a profile with defaults, validates storage paths, and honors overwrite false", async () => {
    const { bucket, success, failure } = fixture();
    const key = "profiles/travel.json";
    const content = { description: "Travel models", models: [
      { path: "checkpoints/inside/model v1.bin", optional: false }, { path: "vae/é.bin", optional: true },
    ] };
    expect(await success("save_profile", { name: "travel", ...content, models: [
      { path: content.models[0]!.path }, content.models[1],
    ] })).toEqual({ name: "travel", key, model_count: 2, saved: true, keep_alive_applied: false });
    expect(await success("get_preset", { kind: "profile", name: "travel" })).toEqual({
      kind: "profile", name: "travel", key, source: "r2", content,
    });
    expect(await failure("save_profile", { name: "travel", models: [], overwrite: false })).toMatch(/already exists.*409/);
    for (const path of ["../file", "/checkpoints/file", "checkpoints/../file", "checkpoints", "a//b", "a/b\\c",
      "a/b\u0000", "a/b\uD800", `a/${"x".repeat(241)}`, `a/${"é".repeat(200)}/${"é".repeat(200)}`]) {
      expect(await failure("save_profile", { name: "travel", models: [{ path }] })).toMatch(/safe relative/);
    }
    expect(await (await bucket.get(key))?.json()).toEqual(content);
  });

  it("best-effort resets the idle countdown after saving either preset and handles a booting Pod", async () => {
    const { success, trackPod } = fixture();
    await trackPod();
    const request = vi.fn<typeof fetch>(async () => Response.json({
      ok: true, idle_timeout_minutes: 15, idle_shutdown_seconds: 900,
    }));
    vi.stubGlobal("fetch", request);
    const draft = { name: "draft", workflow_json: { "1": { class_type: "SaveImage", inputs: {} } } };
    expect(await success("save_workflow", draft)).toMatchObject({ saved: true, keep_alive_applied: true });
    expect(await success("save_profile", { name: "draft", models: [] })).toMatchObject({ saved: true, keep_alive_applied: true });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith(bridge + "/keepalive", expect.objectContaining({
      method: "POST", body: "{}", headers: expect.objectContaining({ Authorization: "Bearer bridge-token" }),
    }));
    request.mockResolvedValueOnce(Response.json({ error: "Starting" }, { status: 503 }));
    request.mockRejectedValueOnce(new Error("Unreachable"));
    expect(await success("save_workflow", draft)).toMatchObject({ saved: true, keep_alive_applied: false });
    expect(await success("save_profile", { name: "draft", models: [] })).toMatchObject({ saved: true, keep_alive_applied: false });
  });

  it("registers queued downloads in new, bundled, and existing profiles without duplicating paths", async () => {
    const { bucket, success, trackPod } = fixture();
    await trackPod();
    const request = vi.fn<typeof fetch>(async () => Response.json({ job_id: downloadId, status: "queued" }, { status: 202 }));
    vi.stubGlobal("fetch", request);
    const download = { url: "https://models.example/model.bin", category: "checkpoints", filename: "model.bin" };
    const path = "checkpoints/model.bin";
    const readProfile = async (name: string) => (await bucket.get(`profiles/${name}.json`))?.json();
    const bundled = (await success("get_preset", { kind: "profile", name: "default" })).content as { models: unknown[] };
    expect(await success("download_model_to_r2", { ...download, add_to_profile: "default", optional: true }))
      .toEqual({ job_id: downloadId, status: "queued" });
    expect(await readProfile("default")).toEqual({ ...bundled, models: [...bundled.models, { path, optional: true }] });
    await success("download_model_to_r2", { ...download, add_to_profile: "default" });
    expect(await readProfile("default")).toEqual({ ...bundled, models: [...bundled.models, { path, optional: false }] });
    await success("download_model_to_r2", { ...download, add_to_profile: "new" });
    expect(await readProfile("new")).toEqual({ models: [{ path, optional: false }] });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenLastCalledWith(bridge + "/models/download", expect.objectContaining({
      method: "POST", body: JSON.stringify(download), headers: expect.objectContaining({ Authorization: "Bearer bridge-token" }),
    }));
  });

  it.each(["ultralytics/bbox", "ultralytics/bbox/portraits", "model_patches"])(
    "queues and registers a download in category %s", async (category) => {
      const { bucket, success, trackPod } = fixture();
      await trackPod();
      const request = vi.fn<typeof fetch>(async () => Response.json({ job_id: downloadId, status: "queued" }, { status: 202 }));
      vi.stubGlobal("fetch", request);
      const filename = category === "model_patches" ? "controlnet.safetensors" : "face_yolov8m.pt";
      const download = { url: `https://models.example/${filename}`, category, filename };
      expect(await success("download_model_to_r2", { ...download, add_to_profile: "detectors" }))
        .toEqual({ job_id: downloadId, status: "queued" });
      expect(request).toHaveBeenCalledWith(bridge + "/models/download", expect.objectContaining({
        method: "POST", body: JSON.stringify(download),
      }));
      expect(await (await bucket.get("profiles/detectors.json"))?.json()).toEqual({
        models: [{ path: `${category}/${filename}`, optional: false }],
      });
    },
  );

  it("rejects unsafe model categories before sending a download to the Pod", async () => {
    const { failure, trackPod } = fixture();
    await trackPod();
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    for (const category of [
      "ultralytics/../etc", "/ultralytics", "ultralytics/", "ultralytics//bbox", "a/b/c/d",
      "ultralytics/bb.ox", "ultralytics/bbox\n", `ultralytics/${"x".repeat(65)}`,
    ]) {
      expect(await failure("download_model_to_r2", {
        url: "https://models.example/model.pt", category, filename: "model.pt",
      })).toMatch(/category/);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("preserves concurrent profile edits and skips registration if the Pod rejects the download", async () => {
    const { bucket, success, failure, trackPod } = fixture();
    await trackPod();
    const request = vi.fn<typeof fetch>(async () => Response.json({ job_id: downloadId, status: "queued" }));
    vi.stubGlobal("fetch", request);
    const download = { url: "https://models.example/model.bin", category: "checkpoints", filename: "model.bin", add_to_profile: "draft" };
    const key = "profiles/draft.json";
    const concurrent = { description: "Concurrent edit", models: [{ path: "vae/other.bin", optional: true }] };
    const put = bucket.put.getMockImplementation()!;
    bucket.put.mockImplementationOnce(async (...args) => {
      await put(key, JSON.stringify(concurrent));
      return put(...args);
    });
    await success("download_model_to_r2", download);
    expect(await (await bucket.get(key))?.json()).toEqual({
      ...concurrent, models: [...concurrent.models, { path: "checkpoints/model.bin", optional: false }],
    });
    request.mockResolvedValueOnce(Response.json({ error: "Wait for initial sync." }, { status: 503 }));
    expect(await failure("download_model_to_r2", { ...download, add_to_profile: "rejected" })).toMatch(/Wait for initial sync/);
    expect(await bucket.get("profiles/rejected.json")).toBeNull();
  });

  it("queues an authenticated model pull and returns model_pull metadata from the Pod and R2", async () => {
    const { bucket, success, failure, trackPod } = fixture();
    const paths = ["checkpoints/nested/model.bin"];
    const input = { profile: "default", paths };
    const metadata = { kind: "model_pull", job_id: pullId, status: "completed", pulled_models: 4 };
    await trackPod();
    const request = vi.fn<typeof fetch>(async (url) => {
      if (url === bridge + "/models/pull") return Response.json({ job_id: pullId, status: "queued" }, { status: 202 });
      if (url === bridge + `/jobs/${pullId}`) return Response.json(metadata);
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", request);
    expect(await failure("pull_from_r2")).toMatch(/Provide a profile or paths/);
    expect(await failure("pull_from_r2", { paths: ["checkpoints/../model.bin"] })).toMatch(/safe relative/);
    expect(request).not.toHaveBeenCalled();
    for (const args of [input, { paths }, { profile: "default" }]) {
      expect(await success("pull_from_r2", args)).toEqual({ job_id: pullId, status: "queued" });
      expect(request).toHaveBeenLastCalledWith(bridge + "/models/pull", expect.objectContaining({
        method: "POST", body: JSON.stringify(args), headers: expect.objectContaining({ Authorization: "Bearer bridge-token" }),
      }));
    }
    expect(await success("get_generation_result", { job_id: pullId })).toEqual(metadata);
    expect(request).toHaveBeenLastCalledWith(bridge + `/jobs/${pullId}`, expect.objectContaining({ method: "GET" }));
    await bucket.put(`jobs/${pullId}.json`, JSON.stringify(metadata));
    await bucket.delete(activeKey);
    request.mockClear();
    expect(await success("get_generation_result", { job_id: pullId })).toEqual(metadata);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("Interactive idle countdown", () => {
  it("resets the countdown explicitly, accepts an integer timeout, and explains Pod errors", async () => {
    const { success, failure, trackPod } = fixture();
    const request = vi.fn<typeof fetch>(async (_url, init) => {
      const minutes = JSON.parse(String(init?.body)).idle_timeout_minutes ?? 15;
      return Response.json({ ok: true, idle_timeout_minutes: minutes, idle_shutdown_seconds: minutes * 60 });
    });
    vi.stubGlobal("fetch", request);
    expect(await failure("keep_alive")).toMatch(/Start ComfyUI/);
    await trackPod();
    for (const idle_timeout_minutes of [0, 1441, 1.5, "7"]) {
      expect(await failure("keep_alive", { idle_timeout_minutes })).toBeTruthy();
    }
    expect(request).not.toHaveBeenCalled();
    expect(await success("keep_alive")).toEqual({
      pod_id: "test-pod", status: "ok", idle_timeout_minutes: 15, idle_shutdown_seconds: 900,
    });
    expect(await success("keep_alive", { idle_timeout_minutes: 1440 })).toEqual({
      pod_id: "test-pod", status: "ok", idle_timeout_minutes: 1440, idle_shutdown_seconds: 86400,
    });
    expect(request).toHaveBeenLastCalledWith(bridge + "/keepalive", expect.objectContaining({
      method: "POST", body: '{"idle_timeout_minutes":1440}', headers: expect.objectContaining({ Authorization: "Bearer bridge-token" }),
    }));
    request.mockResolvedValueOnce(Response.json({ error: "Pod idle termination is in progress." }, { status: 503 }));
    expect(await failure("keep_alive")).toMatch(/termination is in progress/);
  });

  it("warns when 300 seconds or less remain and resets only for interactive requests", async () => {
    const { success, trackPod } = fixture();
    await trackPod();
    let seconds: number | null = 300;
    const request = vi.fn<typeof fetch>(async (url) => {
      if (url === provider + "/test-pod") return Response.json({ id: "test-pod", status: "RUNNING" });
      if (url === bridge + "/health") {
        return Response.json({ status: "ready", queue_depth: 0, idle_shutdown_seconds: seconds, active_jobs: 0 });
      }
      if (url === bridge + "/keepalive") {
        seconds = 900;
        return Response.json({ ok: true, idle_timeout_minutes: 15, idle_shutdown_seconds: seconds });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", request);
    expect(await success("get_status")).toMatchObject({
      idle_warning: "Pod will auto-terminate in 300s. Call keep_alive to reset or extend the idle timer.",
    });
    seconds = 0;
    expect(await success("get_status", { keep_alive: false })).toMatchObject({ idle_warning: expect.stringContaining("in 0s") });
    for (const countdown of [301, null]) {
      seconds = countdown;
      expect(await success("get_status")).not.toHaveProperty("idle_warning");
    }
    expect(request.mock.calls.filter(([url]) => url === bridge + "/keepalive")).toHaveLength(0);
    for (const [tool, args] of [["get_status", { keep_alive: true }], ["open_webui_url", {}]] as const) {
      seconds = 300;
      const status = await success(tool, args);
      expect(status.idle_shutdown_seconds).toBe(900);
      expect(status).not.toHaveProperty("idle_warning");
    }
    expect(request.mock.calls.filter(([url]) => url === bridge + "/keepalive")).toHaveLength(2);
    const respond = request.getMockImplementation()!;
    request.mockImplementation(async (...args) => args[0] === bridge + "/keepalive"
      ? Response.json({ error: "Pod idle termination is in progress." }, { status: 503 }) : respond(...args));
    seconds = 0;
    expect(await success("open_webui_url")).toMatchObject({
      webui_url: "https://test-pod-8188.proxy.runpod.net", idle_warning: expect.stringContaining("in 0s"),
    });
  });
});
