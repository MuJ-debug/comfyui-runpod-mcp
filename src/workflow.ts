import { z } from "zod";
import { MAX_WORKFLOW_BYTES } from "./r2";

const parameter = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const reserved = new Set(["__proto__", "constructor", "prototype"]);
const coreParams = z.object({
  prompt: z.string().max(16_000).optional(),
  negative_prompt: z.string().max(16_000).optional(),
  width: z.number().int().min(16).max(8192).optional(),
  height: z.number().int().min(16).max(8192).optional(),
  steps: z.number().int().min(1).max(1000).optional(),
  cfg: z.number().finite().min(0).max(100).optional(),
  seed: z.number().int().nonnegative().optional(),
  batch_size: z.number().int().min(1).max(64).optional(),
});
export const parameterShape = {
  ...coreParams.shape,
  extra_params: z.record(z.string().regex(parameter), z.unknown()).optional(),
};
type Params = z.infer<typeof coreParams> & { extra_params?: Record<string, unknown> };
const target = z.object({ node: z.string().min(1), input: z.string().min(1) });
const manifest = z.object({
  defaults: z.record(z.string().regex(parameter), z.unknown()).default({}),
  parameters: z.record(z.string().regex(parameter), z.array(target).min(1)).default({}),
});
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const placeholder = /^\{\{([a-zA-Z][a-zA-Z0-9_]{0,63})\}\}$/;

export function patchWorkflow(source: unknown, params: Params = {}, imageSlots: string[] = []) {
  if (!isRecord(source)) throw new Error("Provide a ComfyUI API-format graph or a workflow manifest.");
  const wrapped = Object.hasOwn(source, "workflow") &&
    (!isRecord(source.workflow) || !Object.hasOwn(source.workflow, "class_type"));
  const definition = wrapped ? manifest.parse(source) : manifest.parse({});
  const graph = structuredClone(wrapped ? source.workflow : source);
  if (!isRecord(graph) || !Object.keys(graph).length || Object.keys(graph).length > 300) {
    throw new Error("Expected a ComfyUI API-format graph with 1–300 nodes.");
  }
  const values = new Map(Object.entries(definition.defaults));
  const supplied = new Set<string>();
  const images = new Set(imageSlots);
  for (const key of images) {
    if (!parameter.test(key) || reserved.has(key) || Object.hasOwn(coreParams.shape, key) ||
      Object.hasOwn(params.extra_params ?? {}, key)) {
      throw new Error(`Invalid or conflicting input image slot "${key}".`);
    }
  }
  const { extra_params = {}, ...standard } = params;
  if (Object.keys(extra_params).length > 64) throw new Error("At most 64 extra parameters are supported.");
  for (const key of Object.keys(extra_params)) {
    if (reserved.has(key) || Object.hasOwn(coreParams.shape, key)) {
      throw new Error(`Invalid extra parameter "${key}".`);
    }
  }
  for (const [key, value] of [...Object.entries(extra_params), ...Object.entries(standard)]) {
    if (value === undefined) continue;
    values.set(key, value);
    supplied.add(key);
  }
  const validated = coreParams.parse(Object.fromEntries(values));
  for (const [key, value] of Object.entries(validated)) values.set(key, value);
  const used = new Set<string>();
  const designated = new Map<string, Map<string, string>>();

  for (const [key, locations] of Object.entries(definition.parameters)) {
    for (const { node, input } of locations) {
      const item = graph[node];
      if (reserved.has(node) || reserved.has(input) || !Object.hasOwn(graph, node) ||
        !isRecord(item) || !isRecord(item.inputs) || !Object.hasOwn(item.inputs, input)) {
        throw new Error(`Invalid workflow target "${node}.${input}".`);
      }
      const inputs = designated.get(node) ?? new Map<string, string>();
      if (inputs.has(input)) throw new Error(`Duplicate workflow target "${node}.${input}".`);
      inputs.set(input, key);
      designated.set(node, inputs);
    }
  }

  function resolve(value: unknown, depth = 0): unknown {
    if (depth > 40) throw new Error("Workflow input nesting exceeds 40 levels.");
    const key = typeof value === "string" ? placeholder.exec(value)?.[1] : undefined;
    if (key) {
      if (images.has(key)) throw new Error(`Input image slot "${key}" must target LoadImage.image.`);
      if (!values.has(key)) throw new Error(`Missing workflow parameter "${key}".`);
      used.add(key);
      return values.get(key);
    }
    if (Array.isArray(value)) return value.map((item) => resolve(item, depth + 1));
    if (isRecord(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolve(item, depth + 1)]));
    }
    return value;
  }

  for (const [node, item] of Object.entries(graph)) {
    if (reserved.has(node) || !isRecord(item) || typeof item.class_type !== "string" || !isRecord(item.inputs)) {
      throw new Error(`Invalid API-format ComfyUI node "${node}".`);
    }
    for (const [input, value] of Object.entries(item.inputs)) {
      const key = designated.get(node)?.get(input);
      const imageKey = key && (values.has(key) || images.has(key)) ? key :
        typeof value === "string" ? placeholder.exec(value)?.[1] : undefined;
      if (imageKey && images.has(imageKey)) {
        if (item.class_type !== "LoadImage" || input !== "image") {
          throw new Error(`Input image slot "${imageKey}" must target LoadImage.image.`);
        }
        // The Pod replaces this slot with its job-local filename once it verifies the file format.
        item.inputs[input] = `{{${imageKey}}}`;
        used.add(imageKey);
        continue;
      }
      const resolved = key && values.has(key) ? values.get(key) : resolve(value);
      if (item.class_type === "LoadImage" && input === "image" && typeof resolved === "string" &&
        images.has(placeholder.exec(resolved)?.[1] ?? "")) {
        throw new Error("Declare an input image slot directly on LoadImage.image.");
      }
      item.inputs[input] = resolved;
      if (key && values.has(key)) used.add(key);
    }
  }
  for (const key of [...supplied, ...images]) {
    if (!used.has(key)) throw new Error(`Workflow does not declare parameter "${key}".`);
  }
  if (new TextEncoder().encode(JSON.stringify(graph)).length > MAX_WORKFLOW_BYTES) {
    throw new Error("Patched workflow exceeds 256 KiB.");
  }
  return graph;
}
