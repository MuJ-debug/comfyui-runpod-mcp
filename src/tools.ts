import { z } from "zod";
import type { Env } from "./config";
import { keepAliveInput, Lifecycle, PodBridgeError, slug, startInput } from "./lifecycle";
import { makePresigner, MAX_WORKFLOW_BYTES, putJson, readJson } from "./r2";
import { parameterShape, patchWorkflow } from "./workflow";
import { imageKey, inputImagesSchema, MAX_STAGED_IMAGE_BYTES, publicImageUrl, readUploadImage, uploadImageSchema } from "./input-images";
import sdxl from "../presets/workflows/sdxl_txt2img.json";
import photoSdxl from "../presets/workflows/photo_sdxl.json";
import photoChroma from "../presets/workflows/photo_chroma.json";
import photoChromaPro from "../presets/workflows/photo_chroma_pro.json";
import photoZimage from "../presets/workflows/photo_zimage.json";
import photoZimagePro from "../presets/workflows/photo_zimage_pro.json";
import photoZimagePosePro from "../presets/workflows/photo_zimage_pose_pro.json";
import flux from "../presets/workflows/flux_txt2img.json";
import wan from "../presets/workflows/wan_txt2video.json";
import defaultProfile from "../presets/profiles/default.json";
import illustrious from "../presets/profiles/sdxl_illustrious.json";
import photoSdxlProfile from "../presets/profiles/photo_sdxl.json";
import photoChromaProfile from "../presets/profiles/photo_chroma.json";
import photoChromaProProfile from "../presets/profiles/photo_chroma_pro.json";
import photoZimageProfile from "../presets/profiles/photo_zimage.json";
import photoZimageProProfile from "../presets/profiles/photo_zimage_pro.json";
import photoZimagePoseProProfile from "../presets/profiles/photo_zimage_pose_pro.json";
import fluxProfile from "../presets/profiles/flux_dev.json";
import wanProfile from "../presets/profiles/wan_video.json";

const workflows: Record<string, { description: string }> = {
  sdxl_txt2img: sdxl, photo_sdxl: photoSdxl, photo_chroma: photoChroma, photo_zimage: photoZimage,
  photo_chroma_pro: photoChromaPro, photo_zimage_pro: photoZimagePro, photo_zimage_pose_pro: photoZimagePosePro,
  flux_txt2img: flux, wan_txt2video: wan,
};
const profiles: Record<string, { description: string }> = {
  default: defaultProfile, sdxl_illustrious: illustrious, photo_sdxl: photoSdxlProfile,
  photo_chroma: photoChromaProfile, photo_zimage: photoZimageProfile,
  photo_chroma_pro: photoChromaProProfile, photo_zimage_pro: photoZimageProProfile, photo_zimage_pose_pro: photoZimagePoseProProfile,
  flux_dev: fluxProfile, wan_video: wanProfile,
};
const cursor = z.string().min(1).max(8192).optional();
const listInput = z.object({
  workflow_cursor: cursor, profile_cursor: cursor,
  assets: z.enum(["models", "outputs", "inputs"]).optional(), asset_cursor: cursor,
  limit: z.number().int().min(1).max(100).default(50),
});
const presetInput = z.object({ kind: z.enum(["workflow", "profile"]), name: slug });
const overwrite = z.boolean().default(true);
const saveWorkflowInput = z.object({ name: slug, workflow_json: z.unknown(), overwrite });
const encoder = new TextEncoder();
function isModelPath(path: string) {
  const parts = path.split("/");
  // Match Pod storage limits, including the R2 key prefix and Unicode code point lengths.
  return parts.length >= 2 && encoder.encode(`models/${path}`).length <= 700 && parts.every((part) =>
    part.length > 0 && [...part].length <= 240 && part !== "." && part !== ".." &&
    !/[\x00-\x1f\x7f\\\uD800-\uDFFF]/u.test(part));
}
const invalidModelPath = "Model path must be a safe relative category/subpath.";
const modelPath = z.string().refine(isModelPath, invalidModelPath);
const modelEntry = { path: modelPath, optional: z.boolean().default(false) };
const saveProfileInput = z.object({
  name: slug, description: z.string().max(500).optional(), models: z.array(z.object(modelEntry)).max(200), overwrite,
});
const storedProfile = z.looseObject({ models: z.array(z.looseObject(modelEntry)).max(500) });
const maxProfileBytes = 512 * 1024;
const statusInput = z.object({ keep_alive: z.boolean().default(false) });
const submitInput = z.object({
  workflow: slug.optional(), workflow_json: z.unknown().optional(), input_images: inputImagesSchema, ...parameterShape,
});
const jobId = z.uuidv4();
const resultInput = z.object({
  job_id: jobId, offset: z.number().int().min(0).max(500).default(0),
  limit: z.number().int().min(1).max(16).default(8),
});
const downloadInput = z.object({
  url: z.url({ protocol: /^https$/ }).max(8192),
  category: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(?:\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}){0,2}$/),
  filename: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_. -]{0,199}$/),
  auth_token: z.string().regex(/^[!-~]{1,2048}$/).optional(),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  add_to_profile: slug.optional(),
  optional: z.boolean().default(false),
});
const pullInput = z.object({
  profile: slug.optional(),
  paths: z.array(z.string().min(3).max(500).refine(isModelPath, invalidModelPath))
    .min(1).max(50).optional(),
}).refine(({ profile, paths }) => profile !== undefined || paths !== undefined, "Provide a profile or paths to pull.");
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
  kind: z.enum(["generation", "model_download", "model_pull", "sync"]),
  prompt_id: z.string().optional(),
  error: z.string().optional(),
  model_key: z.string().optional(),
  pulled_models: z.number().int().nonnegative().optional(),
  synced_objects: z.number().int().nonnegative().optional(),
  outputs: z.array(output).max(500).optional(),
});

interface ToolContext { env: Env; lifecycle: Lifecycle }

async function getPreset({ env }: ToolContext, { kind, name }: z.infer<typeof presetInput>) {
  const key = `${kind}s/${name}.json`;
  const object = await readJson(env.R2_BUCKET, key, kind === "profile" ? maxProfileBytes : MAX_WORKFLOW_BYTES);
  if (object) return { kind, name, key, source: "r2" as const, content: object.value };
  const bundled = kind === "workflow" ? workflows : profiles;
  if (Object.hasOwn(bundled, name)) {
    return { kind, name, key, source: "bundled" as const, content: bundled[name] };
  }
  throw new Error(`${kind === "workflow" ? "Workflow" : "Profile"} "${name}" was not found in R2 or bundled presets (404).`);
}

function parseWorkflowJson(source: unknown) {
  if (typeof source !== "string") return source;
  try { return JSON.parse(source) as unknown; }
  catch { throw new Error("workflow_json must contain valid JSON."); }
}

async function savePreset({ env, lifecycle }: ToolContext, key: string, content: unknown, overwrite: boolean) {
  const condition = overwrite ? undefined : new Headers({ "If-None-Match": "*" });
  if (!await putJson(env.R2_BUCKET, key, content, condition)) {
    throw new Error(`R2 preset already exists (409): ${key}. Set overwrite to true to replace it.`);
  }
  return { key, saved: true as const, keep_alive_applied: await lifecycle.tryKeepAlive() };
}

async function saveWorkflow(context: ToolContext, input: z.infer<typeof saveWorkflowInput>) {
  const { name, workflow_json, overwrite } = input;
  if (typeof workflow_json === "string" && encoder.encode(workflow_json).length > MAX_WORKFLOW_BYTES) {
    throw new Error("Workflow exceeds 256 KiB.");
  }
  const content = parseWorkflowJson(workflow_json);
  if (encoder.encode(JSON.stringify(content)).length > MAX_WORKFLOW_BYTES) {
    throw new Error("Workflow exceeds 256 KiB.");
  }
  patchWorkflow(content, {});
  return { name, ...await savePreset(context, `workflows/${name}.json`, content, overwrite) };
}

async function saveProfile(context: ToolContext, input: z.infer<typeof saveProfileInput>) {
  const { name, description, models, overwrite } = input;
  const saved = await savePreset(context, `profiles/${name}.json`, { description, models }, overwrite);
  return { name, ...saved, model_count: models.length };
}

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
  const { workflow, workflow_json, input_images = {}, ...params } = input;
  if ((workflow !== undefined) === (workflow_json !== undefined)) {
    throw new Error("Provide exactly one of workflow or workflow_json.");
  }
  let source = workflow_json;
  if (workflow) {
    const record = await readJson(context.env.R2_BUCKET, `workflows/${workflow}.json`);
    if (!record && !Object.hasOwn(workflows, workflow)) throw new Error(`Workflow "${workflow}" was not found.`);
    source = record ? record.value : workflows[workflow];
  } else {
    source = parseWorkflowJson(source);
  }
  const slots = Object.entries(input_images);
  const graph = patchWorkflow(source, params, slots.map(([slot]) => slot));
  const images = await Promise.all(slots.map(async ([slot, source]) => {
    if (/^https:/i.test(source)) return [slot, { url: await publicImageUrl(source) }] as const;
    const key = imageKey(source);
    const object = await context.env.R2_BUCKET.head(key);
    if (!object) throw new Error(`R2 input image for "${slot}" was not found.`);
    if (!object.size || object.size > MAX_STAGED_IMAGE_BYTES) {
      throw new Error(`R2 input image for "${slot}" must be nonempty and at most 25 MiB.`);
    }
    return [slot, { r2_key: key }] as const;
  }));
  return enqueue(context, "/jobs", { workflow: graph, ...(images.length && { input_images: Object.fromEntries(images) }) });
}

async function uploadInputImage({ env, lifecycle }: ToolContext, input: z.infer<typeof uploadImageSchema>) {
  const { data, contentType } = await readUploadImage(input);
  const r2_key = `inputs/${input.filename}`;
  const url = await makePresigner(env)("GET", r2_key);
  if (!await env.R2_BUCKET.put(r2_key, data, { httpMetadata: { contentType } })) {
    throw new Error("Could not save the input image to R2.");
  }
  await lifecycle.tryKeepAlive();
  return { r2_key, size_bytes: data.length, content_type: contentType, url };
}

async function addModelToProfile(env: Env, name: string, path: string, optional: boolean) {
  const key = `profiles/${name}.json`;
  for (let attempt = 0; attempt < 5; attempt++) {
    const current = await readJson(env.R2_BUCKET, key, maxProfileBytes);
    const source = current ? current.value : Object.hasOwn(profiles, name)
      ? profiles[name] : { models: [] };
    const profile = storedProfile.parse(source);
    const index = profile.models.findIndex((model) => model.path === path);
    const models = profile.models.filter((model, i) => model.path !== path || i === index);
    if (index === -1) {
      if (models.length === 500) throw new Error("Profile models must be an array of up to 500 entries.");
      models.push({ path, optional });
    } else {
      models[index] = { ...models[index], path, optional };
    }
    const updated = { ...profile, models };
    if (encoder.encode(JSON.stringify(updated)).length > maxProfileBytes) throw new Error("Profile exceeds 512 KiB.");
    const condition = new Headers(current ? { "If-Match": `"${current.etag}"` } : { "If-None-Match": "*" });
    if (await putJson(env.R2_BUCKET, key, updated, condition)) return;
  }
  throw new Error("Profile changed concurrently. Retry the profile update.");
}

async function downloadModel(context: ToolContext, input: z.infer<typeof downloadInput>) {
  const { add_to_profile, optional, ...download } = input;
  const job = await enqueue(context, "/models/download", download);
  if (add_to_profile) {
    try {
      await addModelToProfile(context.env, add_to_profile, `${download.category}/${download.filename}`, optional);
    } catch (error) {
      const reason = error instanceof z.ZodError ? "Invalid profile JSON structure." :
        error instanceof Error ? error.message : "R2 update failed.";
      throw new Error(`Download job ${job.job_id} was queued, but profile "${add_to_profile}" could not be updated. ${reason}`);
    }
  }
  return job;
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
    schema: listInput, description: "List workflow templates and model profiles. Optionally list R2 models, outputs, or reusable inputs with an asset cursor.",
    handle: list,
  },
  get_preset: {
    schema: presetInput, description: "Read a workflow or model profile JSON document from R2, with bundled fallback.",
    handle: getPreset,
  },
  save_workflow: {
    schema: saveWorkflowInput, description: "Validate and save an API-format ComfyUI workflow or manifest to R2. Works with the Pod stopped.",
    handle: saveWorkflow,
  },
  save_profile: {
    schema: saveProfileInput, description: "Save a model profile to R2. Works with the Pod stopped. Model paths are relative to models/.",
    handle: saveProfile,
  },
  start_comfyui: {
    schema: startInput, description: "Provision a Secure Cloud GPU pod globally. Returns before ComfyUI starts. force_new terminates and replaces the current pod.",
    handle: (context: ToolContext, input: z.infer<typeof startInput>) => context.lifecycle.start(input),
  },
  get_status: {
    schema: statusInput, description: "Check RunPod status, ComfyUI readiness, queue depth and the idle countdown. Set keep_alive to reset the countdown during an interactive session.",
    handle: (context: ToolContext, input: z.infer<typeof statusInput>) => context.lifecycle.status(input.keep_alive),
  },
  keep_alive: {
    schema: keepAliveInput, description: "Reset the active Pod's idle countdown and optionally set a new timeout in minutes.",
    handle: (context: ToolContext, input: z.infer<typeof keepAliveInput>) => context.lifecycle.keepAlive(input),
  },
  submit_generation: {
    schema: submitInput, description: "Queue a ComfyUI API workflow. Optional input_images maps LoadImage slots (e.g. pose_image for photo_zimage_pose_pro) to inputs/ or outputs/ R2 keys, or public HTTPS image URLs. Poll the returned job ID.",
    handle: submit,
  },
  upload_input_image: {
    schema: uploadImageSchema, description: "Save or replace inputs/<filename> in R2 for reuse. Provide a PNG, JPEG, or WebP filename and one public source_url or base64_data with matching content_type. Limit 20 MiB. Returns the R2 key and a 24-hour GET URL.",
    handle: uploadInputImage,
  },
  get_generation_result: {
    schema: resultInput, description: "Poll a generation, model download, model pull or sync job. Completed media has direct 24-hour R2 URLs and optional thumbnails. Use next_offset to page.",
    handle: result,
  },
  download_model_to_r2: {
    schema: downloadInput, description: "Download a public HTTPS model through the active RunPod Pod and upload it to R2. Use category model_patches for native ComfyUI patches. Optionally register it with add_to_profile. Supports Bearer auth and SHA-256. Poll the returned job ID.",
    handle: downloadModel,
  },
  pull_from_r2: {
    schema: pullInput, description: "Queue copying existing R2 models onto the active Pod without restarting it. Provide a profile, paths relative to models/, or both. Poll the returned job ID.",
    handle: (context: ToolContext, input: z.infer<typeof pullInput>) => enqueue(context, "/models/pull", input),
  },
  sync_to_r2: {
    schema: z.object({}), description: "Queue upload of local models and saved workflows to R2. Poll the returned job ID.",
    handle: (context: ToolContext) => enqueue(context, "/sync-to-r2", {}),
  },
  open_webui_url: {
    schema: z.object({}), description: "Get the authenticated ComfyUI WebUI URL and readiness status, and reset the idle countdown if possible.",
    handle: (context: ToolContext) => context.lifecycle.status(true),
  },
  stop_comfyui: {
    schema: z.object({}), description: "Terminate the current pod and stop pod billing. Already uploaded R2 outputs remain available.",
    handle: (context: ToolContext) => context.lifecycle.stop(),
  },
};
