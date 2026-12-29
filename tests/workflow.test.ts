import { describe, expect, it } from "vitest";
import photoSdxl from "../presets/workflows/photo_sdxl.json";
import { patchWorkflow } from "../src/workflow";

describe("photo_sdxl preset", () => {
  it("patches defaults and connects both stages with native nodes", () => {
    const graph = patchWorkflow(photoSdxl);
    const conditioning = {
      model: ["1", 0], positive: ["2", 0], negative: ["3", 0],
      seed: 1, cfg: 5, sampler_name: "dpmpp_2m", scheduler: "karras",
    };
    expect(graph).toEqual({
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "lustify.safetensors" } },
      "2": { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: photoSdxl.defaults.prompt } },
      "3": { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: photoSdxl.defaults.negative_prompt } },
      "4": { class_type: "EmptyLatentImage", inputs: { width: 896, height: 1344, batch_size: 1 } },
      "5": { class_type: "KSampler", inputs: { ...conditioning, latent_image: ["4", 0], steps: 28, denoise: 1 } },
      "6": { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
      "7": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-UltraSharp.pth" } },
      "8": { class_type: "ImageUpscaleWithModel", inputs: { image: ["6", 0], upscale_model: ["7", 0] } },
      "9": { class_type: "ImageScaleBy", inputs: { image: ["8", 0], upscale_method: "lanczos", scale_by: 0.375 } },
      "10": { class_type: "VAEEncode", inputs: { pixels: ["9", 0], vae: ["1", 2] } },
      "11": { class_type: "KSampler", inputs: { ...conditioning, latent_image: ["10", 0], steps: 18, denoise: 0.36 } },
      "12": { class_type: "VAEDecode", inputs: { samples: ["11", 0], vae: ["1", 2] } },
      "13": { class_type: "SaveImage", inputs: { images: ["12", 0], filename_prefix: "photo_sdxl" } },
    });
  });

  it("applies checkpoint, upscaler and refinement overrides", () => {
    const graph = patchWorkflow(photoSdxl, {
      seed: 42,
      extra_params: {
        checkpoint_name: "big-lust.safetensors", upscale_model: "another-4x.pth",
        sampler_name: "euler", scheduler: "normal", hires_scale_by: 0.5, hires_steps: 12, hires_denoise: 0.25,
      },
    });
    const sampler = { seed: 42, sampler_name: "euler", scheduler: "normal" };
    expect(graph).toMatchObject({
      "1": { inputs: { ckpt_name: "big-lust.safetensors" } },
      "5": { inputs: { ...sampler, steps: 28, denoise: 1 } },
      "7": { inputs: { model_name: "another-4x.pth" } },
      "9": { inputs: { scale_by: 0.5 } },
      "11": { inputs: { ...sampler, steps: 12, denoise: 0.25 } },
    });
  });
});

describe("workflow parameter injection", () => {
  it("injects all standard parameters and typed nested extras without modifying the source", () => {
    const source = {
      workflow: {
        "1": { class_type: "TextEncoder", inputs: { text: "default text" } },
        "2": { class_type: "TextEncoder", inputs: { text: "{{negative_prompt}}" } },
        "3": { class_type: "LatentImage", inputs: {
          width: "{{width}}", height: "{{height}}", batch_size: "{{batch_size}}",
        } },
        "4": { class_type: "Sampler", inputs: {
          positive: ["1", 0], negative: ["2", 0], steps: "{{steps}}", cfg: "{{cfg}}", seed: "{{seed}}",
          settings: { modes: ["{{scheduler}}", { detail: "{{detail}}" }], label: "prefix {{seed}}" },
        } },
      },
      defaults: { width: 512, height: 768, scheduler: "default", detail: { enabled: true } },
      parameters: { prompt: [{ node: "1", input: "text" }] },
    };
    const before = structuredClone(source);
    expect(patchWorkflow(source, {
      prompt: "a misty valley", negative_prompt: "", width: 1024, steps: 25, cfg: 0, seed: 0, batch_size: 3,
      extra_params: { scheduler: "normal", detail: { enabled: false } },
    })).toEqual({
      "1": { class_type: "TextEncoder", inputs: { text: "a misty valley" } },
      "2": { class_type: "TextEncoder", inputs: { text: "" } },
      "3": { class_type: "LatentImage", inputs: { width: 1024, height: 768, batch_size: 3 } },
      "4": { class_type: "Sampler", inputs: {
        positive: ["1", 0], negative: ["2", 0], steps: 25, cfg: 0, seed: 0,
        settings: { modes: ["normal", { detail: { enabled: false } }], label: "prefix {{seed}}" },
      } },
    });
    expect(source).toEqual(before);
  });

  it("supports a raw graph and maps one parameter to multiple declared inputs", () => {
    const graph = { "1": { class_type: "Node", inputs: { first: "", second: "" } } };
    expect(patchWorkflow(graph)).toEqual(graph);
    expect(patchWorkflow({
      workflow: graph,
      parameters: { prompt: [{ node: "1", input: "first" }, { node: "1", input: "second" }] },
    }, { prompt: "both" })).toEqual({ "1": { class_type: "Node", inputs: { first: "both", second: "both" } } });
  });

  it.each([null, "missing", [], {}, { nodes: [] }, { "1": { class_type: "Node", inputs: [] } }])(
    "rejects an invalid API graph (%j)", (source) => {
      expect(() => patchWorkflow(source)).toThrow(/workflow manifest|API-format/);
    },
  );

  it("rejects missing placeholders and extra or standard parameters the graph does not declare", () => {
    const graph = { "1": { class_type: "Node", inputs: { text: "{{prompt}}" } } };
    expect(() => patchWorkflow(graph)).toThrow('Missing workflow parameter "prompt"');
    expect(() => patchWorkflow(graph, { prompt: "ok", seed: 1 })).toThrow('does not declare parameter "seed"');
    expect(() => patchWorkflow(graph, { prompt: "ok", extra_params: { unknown: 1 } }))
      .toThrow('does not declare parameter "unknown"');
  });

  it("rejects invalid parameters and unsafe overrides", () => {
    const graph = { "1": { class_type: "Node", inputs: { width: "{{width}}" } } };
    expect(() => patchWorkflow(graph, { width: 15 })).toThrow(/width/);
    expect(() => patchWorkflow(graph, { extra_params: { width: 512 } })).toThrow('Invalid extra parameter "width"');
    expect(() => patchWorkflow(graph, { extra_params: { constructor: 0 } }))
      .toThrow('Invalid extra parameter "constructor"');
  });

  it("rejects nonexistent and duplicate manifest targets", () => {
    const graph = { "1": { class_type: "Node", inputs: { text: "" } } };
    const target = { node: "1", input: "text" };
    expect(() => patchWorkflow({ workflow: graph, parameters: { prompt: [{ ...target, input: "absent" }] } }))
      .toThrow('Invalid workflow target "1.absent"');
    expect(() => patchWorkflow({ workflow: graph, parameters: { prompt: [target], negative_prompt: [target] } }))
      .toThrow('Duplicate workflow target "1.text"');
  });
});
