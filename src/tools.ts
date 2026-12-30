import { z } from "zod";
import type { Env } from "./config";
import { Lifecycle, PodBridgeError, slug, startInput } from "./lifecycle";
import { makePresigner, readJson } from "./r2";
import { parameterShape, patchWorkflow } from "./workflow";
import sdxl from "../presets/workflows/sdxl_txt2img.json";
import photoSdxl from "../presets/workflows/photo_sdxl.json";
import photoChroma from "../presets/workflows/photo_chroma.json";
import photoZimage from "../presets/workflows/photo_zimage.json";
import flux from "../presets/workflows/flux_txt2img.json";
import wan from "../presets/workflows/wan_txt2video.json";
import defaultProfile from "../presets/profiles/default.json";
import illustrious from "../presets/profiles/sdxl_illustrious.json";
import photoSdxlProfile from "../presets/profiles/photo_sdxl.json";
import photoChromaProfile from "../presets/profiles/photo_chroma.json";
import photoZimageProfile from "../presets/profiles/photo_zimage.json";
import fluxProfile from "../presets/profiles/flux_dev.json";
import wanProfile from "../presets/profiles/wan_video.json";

const workflows: Record<string, { description: string }> = {
  sdxl_txt2img: sdxl, photo_sdxl: photoSdxl, photo_chroma: photoChroma, photo_zimage: photoZimage,
  flux_txt2img: flux, wan_txt2video: wan,
};
const profiles = {
  default: defaultProfile, sdxl_illustrious: illustrious, photo_sdxl: photoSdxlProfile,
  photo_chroma: photoChromaProfile, photo_zimage: photoZimageProfile, flux_dev: fluxProfile, wan_video: wanProfile,
};
const cursor = z.string().min(1).max(8192).optional();
const listInput = z.object({
  workflow_cursor: cursor, profile_cursor: cursor,
  assets: z.enum(["models", "outputs"]).optional(), asset_cursor: cursor,
  limit: z.number().int().min(1).max(100).default(50),
});
const submitInput = z.object({ workflow: slug.optional(), workflow_json: z.unknown().optional(), ...parameterShape });
const jobId = z.uuidv4();
const resultInput = z.object({
  job_id: jobId, offset: z.number().int().min(0).max(500).default(0),
  limit: z.number().int().min(1).max(16).default(8),
});
const downloadInput = z.object({
  url: z.url({ protocol: /^https$/ }).max(8192),
  category: slug,
  filename: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,199}$/),
  auth_token: z.string().regex(/^[!-~]{1,2048}$/).optional(),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
});
const accepted = z.object({ job_id: jobId, status: z.literal("queued") });
const output = z.object({
  key: z.string(),
  filename: z.string(),
  content_type: z.string(),
  size_bytes: z.number().int().nonnegative(),
  preview_key: z.string().optional(),
});
const jobSchema = z.object({
  job_id: jobId,
  status: z.enum(["queued", "running", "uploading", "completed", "failed"]),
  kind: z.enum(["generation", "model_download", "sync"]),
  prompt_id: z.string().optional(),
  error: z.string().optional(),
  model_key: z.string().optional(),
  synced_objects: z.number().int().nonnegative().optional(),
  outputs: z.array(output).max(500).optional(),
});

interface ToolContext { env: Env; lifecycle: Lifecycle }

async function list({ env }: ToolContext, input: z.infer<typeof listInput>) {
  const listPage = (prefix: string, cursor?: string) => env.R2_BUCKET.list({ prefix, cursor, limit: input.limit });
  const [templates, modelProfiles, assets] = await Promise.all([
    listPage("workflows/", input.workflow_cursor), listPage("profiles/", input.profile_cursor),
    input.assets ? listPage(input.assets + "/", input.asset_cursor) : undefined,
  ]);
  function entries(page: Awaited<ReturnType<typeof listPage>>, prefix: string, bundled: Record<string, { description: string }>,
    cursor?: string) {
    const items = page.objects
      .filter(({ key }) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.json$/.test(key.slice(prefix.length)))
      .map(({ key }) => ({ name: key.slice(prefix.length, -5), key, source: "r2" }));
    const fallback = !page.objects.length && !page.truncated && !cursor;
    return {
      items: fallback ? Object.entries(bundled).map(([name, { description }]) =>
        ({ name, description, source: "bundled" })) : items,
      next_cursor: page.truncated ? page.cursor : null,
    };
  }
  return {
    workflows: entries(templates, "workflows/", workflows, input.workflow_cursor),
    profiles: entries(modelProfiles, "profiles/", profiles, input.profile_cursor),
    ...(assets && { assets: {
      items: assets.objects.map(({ key, size, uploaded }) => ({ key, size_bytes: size, uploaded_at: uploaded.toISOString() })),
      next_cursor: assets.truncated ? assets.cursor : null,
    } }),
  };
}

async function enqueue(context: ToolContext, path: string, body: unknown) {
  const record = await context.lifecycle.active();
  if (!record) throw new Error("Start ComfyUI before submitting a pod job.");
  return accepted.parse(await context.lifecycle.bridge(record.pod, path, body));
}

async function submit(context: ToolContext, input: z.infer<typeof submitInput>) {
  const { workflow, workflow_json, ...params } = input;
  if ((workflow !== undefined) === (workflow_json !== undefined)) {
    throw new Error("Provide exactly one of workflow or workflow_json.");
  }
  let source = workflow_json;
  if (workflow) {
    const record = await readJson(context.env.R2_BUCKET, `workflows/${workflow}.json`);
    if (!record && !Object.hasOwn(workflows, workflow)) throw new Error(`Workflow "${workflow}" was not found.`);
    source = record ? record.value : workflows[workflow];
  } else if (typeof source === "string") {
    try { source = JSON.parse(source); }
    catch { throw new Error("workflow_json must contain valid JSON."); }
  }
  return enqueue(context, "/jobs", { workflow: patchWorkflow(source, params) });
}

async function result({ env, lifecycle }: ToolContext, input: z.infer<typeof resultInput>) {
  const key = `jobs/${input.job_id}.json`;
  let job = (await readJson(env.R2_BUCKET, key, 512 * 1024))?.value;
  if (job === undefined) {
    const active = await lifecycle.active();
    if (active) {
      try {
        job = await lifecycle.bridge(active.pod, `/jobs/${input.job_id}`);
      } catch (error) {
        if (!(error instanceof PodBridgeError && error.status === 404)) throw error;
        job = (await readJson(env.R2_BUCKET, key, 512 * 1024))?.value;
      }
    }
    if (job === undefined) throw new Error("Job was not found in the active pod or R2.");
  }
  const { outputs, ...metadata } = jobSchema.parse(job);
  if (metadata.job_id !== input.job_id) throw new Error("Job metadata ID mismatch.");
  if (!outputs?.length || metadata.status !== "completed") return metadata;

  const presign = makePresigner(env);
  const prefix = `outputs/${input.job_id}/`;
  const safeKey = (key: string) => key.startsWith(prefix) &&
    key.slice(prefix.length).split("/").every((part) => part && part !== "." && part !== "..");
  const page = outputs.slice(input.offset, input.offset + input.limit);
  const items = await Promise.all(page.map(async ({ key, preview_key, ...file }) => {
    if (!safeKey(key) || (preview_key && !safeKey(preview_key))) {
      throw new Error("Job output key does not belong to this job.");
    }
    const [download_url, preview_url] = await Promise.all([
      presign("GET", key), preview_key && presign("GET", preview_key),
    ]);
    return { ...file, key, download_url, ...(preview_url && { preview_url }) };
  }));
  return { ...metadata, outputs: items, total_outputs: outputs.length, url_expires_in_seconds: 86_400,
    next_offset: input.offset + page.length < outputs.length ? input.offset + page.length : null };
}

export const tools = {
  list_workflows: {
    schema: listInput, description: "List workflow templates and model profiles. Optionally list R2 models or outputs with an asset cursor.",
    handle: list,
  },
  start_comfyui: {
    schema: startInput, description: "Provision a Secure Cloud GPU pod globally. Returns before ComfyUI starts. force_new terminates and replaces the current pod.",
    handle: (context: ToolContext, input: z.infer<typeof startInput>) => context.lifecycle.start(input),
  },
  get_status: {
    schema: z.object({}), description: "Check RunPod status, ComfyUI readiness, queue depth and the idle shutdown countdown.",
    handle: (context: ToolContext) => context.lifecycle.status(),
  },
  submit_generation: {
    schema: submitInput, description: "Queue a ComfyUI API workflow from a named template or raw workflow_json. Poll the returned job ID.",
    handle: submit,
  },
  get_generation_result: {
    schema: resultInput, description: "Poll a generation, model download or sync job. Completed media has direct 24-hour R2 URLs and optional thumbnails. Use next_offset to page.",
    handle: result,
  },
  download_model_to_r2: {
    schema: downloadInput, description: "Queue a public HTTPS model download to the pod and R2. Supports a Bearer auth token and optional SHA-256. Poll the returned job ID.",
    handle: (context: ToolContext, input: z.infer<typeof downloadInput>) => enqueue(context, "/models/download", input),
  },
  sync_to_r2: {
    schema: z.object({}), description: "Queue upload of local models and saved workflows to R2. Poll the returned job ID.",
    handle: (context: ToolContext) => enqueue(context, "/sync-to-r2", {}),
  },
  open_webui_url: {
    schema: z.object({}), description: "Get the authenticated ComfyUI WebUI URL and readiness status.",
    handle: (context: ToolContext) => context.lifecycle.status(),
  },
  stop_comfyui: {
    schema: z.object({}), description: "Terminate the current pod and stop pod billing. Already uploaded R2 outputs remain available.",
    handle: (context: ToolContext) => context.lifecycle.stop(),
  },
};
