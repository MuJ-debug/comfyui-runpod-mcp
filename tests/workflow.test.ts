import { describe, expect, it } from "vitest";
import photoSdxl from "../presets/workflows/photo_sdxl.json";
import photoChroma from "../presets/workflows/photo_chroma.json";
import photoChromaPro from "../presets/workflows/photo_chroma_pro.json";
import photoZimage from "../presets/workflows/photo_zimage.json";
import photoZimagePro from "../presets/workflows/photo_zimage_pro.json";
import photoZimagePosePro from "../presets/workflows/photo_zimage_pose_pro.json";
import chromaProfile from "../presets/profiles/photo_chroma_pro.json";
import zimageProfile from "../presets/profiles/photo_zimage_pro.json";
import poseProfile from "../presets/profiles/photo_zimage_pose_pro.json";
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

describe("photo_chroma preset", () => {
  it("patches defaults and wires the Chroma sampling graph", () => {
    expect(patchWorkflow(photoChroma)).toEqual({
      "1": { class_type: "UNETLoader", inputs: {
        unet_name: "Chroma1-HD-fp8mixed.safetensors", weight_dtype: "default",
      } },
      "2": { class_type: "CLIPLoader", inputs: {
        clip_name: "t5xxl_fp8_e4m3fn_scaled.safetensors", type: "chroma", device: "default",
      } },
      "3": { class_type: "T5TokenizerOptions", inputs: { clip: ["2", 0], min_padding: 1, min_length: 0 } },
      "4": { class_type: "VAELoader", inputs: { vae_name: "ae.safetensors" } },
      "5": { class_type: "ModelSamplingAuraFlow", inputs: { model: ["1", 0], shift: 1 } },
      "6": { class_type: "CLIPTextEncode", inputs: { clip: ["3", 0], text: photoChroma.defaults.prompt } },
      "7": { class_type: "CLIPTextEncode", inputs: { clip: ["3", 0], text: photoChroma.defaults.negative_prompt } },
      "8": { class_type: "EmptySD3LatentImage", inputs: { width: 896, height: 1280, batch_size: 1 } },
      "9": { class_type: "CFGGuider", inputs: { model: ["5", 0], positive: ["6", 0], negative: ["7", 0], cfg: 3.8 } },
      "10": { class_type: "KSamplerSelect", inputs: { sampler_name: "euler" } },
      "11": { class_type: "BetaSamplingScheduler", inputs: { model: ["5", 0], steps: 28, alpha: 0.45, beta: 0.45 } },
      "12": { class_type: "RandomNoise", inputs: { noise_seed: 1 } },
      "13": { class_type: "SamplerCustomAdvanced", inputs: {
        noise: ["12", 0], guider: ["9", 0], sampler: ["10", 0], sigmas: ["11", 0], latent_image: ["8", 0],
      } },
      "14": { class_type: "VAEDecode", inputs: { samples: ["13", 0], vae: ["4", 0] } },
      "15": { class_type: "SaveImage", inputs: { images: ["14", 0], filename_prefix: "photo_chroma" } },
    });
  });

  it("applies model, shift, sampler and prompt overrides", () => {
    expect(patchWorkflow(photoChroma, {
      negative_prompt: "The photograph is out of focus.",
      extra_params: { unet_name: "another-chroma.safetensors", shift: 1.5, sampler_name: "heun" },
    })).toMatchObject({
      "1": { inputs: { unet_name: "another-chroma.safetensors" } },
      "5": { inputs: { shift: 1.5 } },
      "7": { inputs: { text: "The photograph is out of focus." } },
      "10": { inputs: { sampler_name: "heun" } },
    });
  });
});

describe("photo_zimage preset", () => {
  it("patches defaults and wires three LoRAs, 4x upscale and downscale", () => {
    expect(patchWorkflow(photoZimage)).toEqual({
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "z-image-turbo-fp8-aio.safetensors" } },
      "2": { class_type: "LoraLoaderModelOnly", inputs: {
        model: ["1", 0], lora_name: "zit_amateur_photo.safetensors", strength_model: 0.45,
      } },
      "3": { class_type: "LoraLoaderModelOnly", inputs: {
        model: ["2", 0], lora_name: "zit_nsfw_master.safetensors", strength_model: 0.5,
      } },
      "15": { class_type: "LoraLoaderModelOnly", inputs: {
        model: ["3", 0], lora_name: "zit_detail_hands_skin.safetensors", strength_model: 0.5,
      } },
      "4": { class_type: "ModelSamplingAuraFlow", inputs: { model: ["15", 0], shift: 3 } },
      "5": { class_type: "CLIPTextEncode", inputs: { clip: ["1", 1], text: photoZimage.defaults.prompt } },
      "6": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["5", 0] } },
      "7": { class_type: "EmptyLatentImage", inputs: { width: 1280, height: 1920, batch_size: 1 } },
      "8": { class_type: "KSampler", inputs: {
        model: ["4", 0], positive: ["5", 0], negative: ["6", 0], latent_image: ["7", 0],
        seed: 1, cfg: 1, sampler_name: "euler_ancestral", scheduler: "beta", steps: 14, denoise: 1,
      } },
      "9": { class_type: "VAEDecode", inputs: { samples: ["8", 0], vae: ["1", 2] } },
      "10": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-UltraSharp.pth" } },
      "11": { class_type: "ImageUpscaleWithModel", inputs: {
        upscale_model: ["10", 0], image: ["9", 0],
      } },
      "12": { class_type: "ImageScaleBy", inputs: {
        image: ["11", 0], upscale_method: "lanczos", scale_by: 0.421875,
      } },
      "13": { class_type: "SaveImage", inputs: { images: ["12", 0], filename_prefix: "photo_zimage" } },
    });
  });

  it("applies LoRA strengths, shift and upscale overrides", () => {
    expect(patchWorkflow(photoZimage, {
      seed: 42,
      extra_params: {
        lora1_strength: 0.6, lora2_strength: 0, lora3_strength: 0.4, shift: 2.5,
        output_scale: 0.5, upscale_model: "another-4x.pth",
      },
    })).toMatchObject({
      "2": { inputs: { strength_model: 0.6 } },
      "3": { inputs: { strength_model: 0 } },
      "15": { inputs: { strength_model: 0.4 } },
      "4": { inputs: { shift: 2.5 } },
      "8": { inputs: { seed: 42, denoise: 1 } },
      "10": { inputs: { model_name: "another-4x.pth" } },
      "12": { inputs: { scale_by: 0.5 } },
    });
  });

  it("declares defaults only for referenced parameters and rejects a negative prompt", () => {
    const placeholders = JSON.stringify(photoZimage.workflow).matchAll(/"\{\{(\w+)\}\}"/g);
    expect(new Set(Array.from(placeholders, ([, key]) => key))).toEqual(new Set(Object.keys(photoZimage.defaults)));
    expect(() => patchWorkflow(photoZimage, { negative_prompt: "blurry" }))
      .toThrow('Workflow does not declare parameter "negative_prompt".');
  });
});

describe("Pro photo presets", () => {
  const proPresets = [
    {
      name: "photo_zimage_pro", preset: photoZimagePro, clip: ["1", 1], vae: ["1", 2],
      width: 960, height: 1440, latentClass: "EmptyLatentImage", baseCfg: 1,
      sampler: "res_multistep", scheduler: "BasicScheduler", schedule: { steps: 10, scheduler: "beta", denoise: 1 },
      detail: 0.25, faceDenoise: 0.3, faceSteps: 8, refinementCfg: 1, upscaleDenoise: 0.24, upscaleSteps: 7,
    },
    {
      name: "photo_chroma_pro", preset: photoChromaPro, clip: ["3", 0], vae: ["4", 0],
      width: 896, height: 1280, latentClass: "EmptySD3LatentImage", baseCfg: 3.8,
      sampler: "euler", scheduler: "BetaSamplingScheduler", schedule: { steps: 28, alpha: 0.45, beta: 0.45 },
      detail: 0.3, faceDenoise: 0.32, faceSteps: 16, refinementCfg: 3.5, upscaleDenoise: 0.25, upscaleSteps: 14,
    },
  ];

  it.each(proPresets)("patches defaults and connects all stages for $name", (test) => {
    const conditioning = { model: ["5", 0], positive: ["6", 0], negative: ["7", 0] };
    const refinement = { ...conditioning, vae: test.vae, seed: 1, cfg: test.refinementCfg,
      sampler_name: test.sampler, scheduler: "beta" };
    const graph = patchWorkflow(test.preset);
    expect(JSON.stringify(graph)).not.toContain("{{");
    expect(graph).toMatchObject({
      "6": { class_type: "CLIPTextEncode", inputs: { clip: test.clip, text: test.preset.defaults.prompt } },
      "8": { class_type: test.latentClass, inputs: { width: test.width, height: test.height, batch_size: 1 } },
      "9": { class_type: "CFGGuider", inputs: { ...conditioning, cfg: test.baseCfg } },
      "10": { class_type: "KSamplerSelect", inputs: { sampler_name: test.sampler } },
      "11": { class_type: "DetailDaemonSamplerNode", inputs: {
        sampler: ["10", 0], detail_amount: test.detail, start: 0.15, end: 0.75, bias: 0.5, exponent: 1,
        start_offset: 0, end_offset: 0, fade: 0, smooth: true, cfg_scale_override: 0,
      } },
      "12": { class_type: test.scheduler, inputs: { model: ["5", 0], ...test.schedule } },
      "13": { class_type: "RandomNoise", inputs: { noise_seed: 1 } },
      "14": { class_type: "SamplerCustomAdvanced", inputs: {
        noise: ["13", 0], guider: ["9", 0], sampler: ["11", 0], sigmas: ["12", 0], latent_image: ["8", 0],
      } },
      "15": { class_type: "VAEDecode", inputs: { samples: ["14", 0], vae: test.vae } },
      "16": { class_type: "UltralyticsDetectorProvider", inputs: { model_name: "bbox/face_yolov8m.pt" } },
      "17": { class_type: "SAMLoader", inputs: { model_name: "sam_vit_b_01ec64.pth", device_mode: "AUTO" } },
      "18": { class_type: "FaceDetailer", inputs: {
        ...refinement, image: ["15", 0], clip: test.clip, bbox_detector: ["16", 0], sam_model_opt: ["17", 0],
        steps: test.faceSteps, denoise: test.faceDenoise, guide_size: 768, sam_mask_hint_use_negative: "False",
      } },
      "19": { class_type: "UpscaleModelLoader", inputs: { model_name: "4x-UltraSharp.pth" } },
      "20": { class_type: "UltimateSDUpscale", inputs: {
        ...refinement, image: ["29", 0], upscale_model: ["19", 0], upscale_by: 1.5,
        steps: test.upscaleSteps, denoise: test.upscaleDenoise, tile_width: 1024, tile_height: 1024,
        mode_type: "Chess", seam_fix_mode: "Band Pass", seam_fix_denoise: 0.22, batch_size: 1,
      } },
      "21": { class_type: "SaveImage", inputs: { images: ["20", 0], filename_prefix: test.name } },
    });
  });

  it.each(proPresets)("applies stage overrides for $name", ({ preset }) => {
    expect(patchWorkflow(preset, {
      seed: 42, extra_params: { detail_amount: 0, face_denoise: 0.4, upscale_denoise: 0.35, upscale_by: 2 },
    })).toMatchObject({
      "11": { inputs: { detail_amount: 0 } },
      "13": { inputs: { noise_seed: 42 } },
      "18": { inputs: { seed: 42, denoise: 0.4 } },
      "20": { inputs: { seed: 42, denoise: 0.35, upscale_by: 2 } },
    });
  });

  it("chains the Z-Image LoRAs and accepts individual strength overrides", () => {
    expect(patchWorkflow(photoZimagePro)).toMatchObject({
      "1": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "z-image-turbo-fp8-aio.safetensors" } },
      "2": { class_type: "LoraLoaderModelOnly", inputs: {
        model: ["1", 0], lora_name: "zit_amateur_photo.safetensors", strength_model: 0.4,
      } },
      "3": { class_type: "LoraLoaderModelOnly", inputs: {
        model: ["2", 0], lora_name: "zit_nsfw_master.safetensors", strength_model: 0.45,
      } },
      "4": { class_type: "LoraLoaderModelOnly", inputs: {
        model: ["3", 0], lora_name: "zit_detail_hands_skin.safetensors", strength_model: 0.2,
      } },
      "5": { class_type: "ModelSamplingAuraFlow", inputs: { model: ["4", 0], shift: 3 } },
      "7": { class_type: "ConditioningZeroOut", inputs: { conditioning: ["6", 0] } },
    });
    expect(patchWorkflow(photoZimagePro, {
      extra_params: { lora1_strength: 0.6, lora2_strength: 0, lora3_strength: 0.35 },
    })).toMatchObject({
      "2": { inputs: { strength_model: 0.6 } },
      "3": { inputs: { strength_model: 0 } },
      "4": { inputs: { strength_model: 0.35 } },
    });
  });
});

describe("Pro graph and profile schemas", () => {
  const outputCounts: Record<string, number> = {
    CheckpointLoaderSimple: 3, LoraLoaderModelOnly: 1, UNETLoader: 1, CLIPLoader: 1, VAELoader: 1,
    T5TokenizerOptions: 1, ModelSamplingAuraFlow: 1, CLIPTextEncode: 1, ConditioningZeroOut: 1,
    EmptyLatentImage: 1, EmptySD3LatentImage: 1, CFGGuider: 1, KSamplerSelect: 1, DetailDaemonSamplerNode: 1,
    BasicScheduler: 1, BetaSamplingScheduler: 1, RandomNoise: 1, SamplerCustomAdvanced: 2, VAEDecode: 1,
    UltralyticsDetectorProvider: 2, SAMLoader: 1, FaceDetailer: 6, UpscaleModelLoader: 1, UltimateSDUpscale: 1,
    SaveImage: 0, LoadImage: 2, DWPreprocessor: 2, ModelPatchLoader: 1, ZImageFunControlnet: 1, ImpactConditionalBranch: 1,
  };
  const modelInputs: Record<string, [category: string, input: string]> = {
    CheckpointLoaderSimple: ["checkpoints", "ckpt_name"], LoraLoaderModelOnly: ["loras", "lora_name"],
    UNETLoader: ["diffusion_models", "unet_name"], CLIPLoader: ["text_encoders", "clip_name"],
    VAELoader: ["vae", "vae_name"], UpscaleModelLoader: ["upscale_models", "model_name"],
    UltralyticsDetectorProvider: ["ultralytics", "model_name"], SAMLoader: ["sams", "model_name"],
    ModelPatchLoader: ["model_patches", "name"],
  };
  const faceInputs = ("image model clip vae guide_size guide_size_for max_size seed steps cfg sampler_name scheduler " +
    "positive negative denoise feather noise_mask force_inpaint bbox_threshold bbox_dilation bbox_crop_factor " +
    "sam_detection_hint sam_dilation sam_threshold sam_bbox_expansion sam_mask_hint_threshold sam_mask_hint_use_negative " +
    "drop_size bbox_detector wildcard cycle sam_model_opt").split(" ").sort();
  type Node = { class_type: string; inputs: Record<string, unknown> };

  it.each([
    { name: "photo_zimage_pro", preset: photoZimagePro, profile: zimageProfile },
    { name: "photo_chroma_pro", preset: photoChromaPro, profile: chromaProfile },
    { name: "photo_zimage_pose_pro", preset: photoZimagePosePro, profile: poseProfile },
  ])("validates all model paths and references in $name", ({ preset, profile }) => {
    const graph = patchWorkflow(preset) as Record<string, Node>;
    const models = new Set<string>();
    const visited = new Set<string>();
    const visiting = new Set<string>();
    function visit(id: string) {
      expect(visiting.has(id), `cycle at node ${id}`).toBe(false);
      if (visited.has(id)) return;
      visiting.add(id);
      const node = graph[id];
      expect(outputCounts).toHaveProperty(node.class_type);
      const model = modelInputs[node.class_type];
      if (model) models.add(`${model[0]}/${node.inputs[model[1]]}`);
      for (const [input, value] of Object.entries(node.inputs)) {
        if (!Array.isArray(value)) continue;
        const [source, output] = value;
        expect(value, `${id}.${input}`).toHaveLength(2);
        expect(typeof source, `${id}.${input}`).toBe("string");
        expect(graph, `${id}.${input}`).toHaveProperty(source);
        expect(Number.isInteger(output), `${id}.${input}`).toBe(true);
        expect(output, `${id}.${input}`).toBeGreaterThanOrEqual(0);
        expect(output, `${id}.${input}`).toBeLessThan(outputCounts[graph[source].class_type]);
        visit(source);
      }
      visiting.delete(id);
      visited.add(id);
    }
    visit("21");
    expect(visited.size).toBe(Object.keys(graph).length);
    expect([...models].sort()).toEqual(profile.models.filter(({ optional }) => !optional).map(({ path }) => path).sort());
    expect(JSON.stringify(graph)).not.toContain("{{");

    const detailers = ["18", "23", "25", "27", "29"];
    const detectors = ["16", "22", "24", "26", "28"];
    const filenames = ["face_yolov8m.pt", "hand_yolov8s.pt", "female_breast-v4.2.pt", "vagina-v3.2.pt", "penis.pt"];
    expect(Object.entries(graph).filter(([, node]) => node.class_type === "FaceDetailer").map(([id]) => id)).toEqual(detailers);
    for (const [index, id] of detailers.entries()) {
      expect(Object.keys(graph[id].inputs).sort()).toEqual(faceInputs);
      expect(graph[id].inputs).toMatchObject({
        image: [detailers[index - 1] ?? "15", 0], model: ["5", 0],
        bbox_detector: [detectors[index], 0], sam_model_opt: ["17", 0],
        guide_size_for: true, noise_mask: true, force_inpaint: index > 0, sam_mask_hint_use_negative: "False",
      });
      expect(graph[detectors[index]]).toEqual({
        class_type: "UltralyticsDetectorProvider", inputs: { model_name: `bbox/${filenames[index]}` },
      });
    }
    expect(graph["20"].inputs).toMatchObject({ image: ["29", 0], model: ["5", 0] });
  });

  it("validates the pose branch and supplies the patched model only to base sampling", () => {
    const graph = patchWorkflow(photoZimagePosePro, {}, ["pose_image"]);
    expect(graph["30"]).toEqual({ class_type: "LoadImage", inputs: { image: "{{pose_image}}" } });
    expect(graph["31"]).toEqual({ class_type: "DWPreprocessor", inputs: {
      image: ["30", 0], detect_hand: "enable", detect_body: "enable", detect_face: "enable", resolution: 1024,
      bbox_detector: "yolox_l.torchscript.pt", pose_estimator: "dw-ll_ucoco_384_bs5.torchscript.pt",
      scale_stick_for_xinsr_cn: "disable",
    } });
    expect(graph["32"]).toEqual({ class_type: "ModelPatchLoader", inputs: {
      name: photoZimagePosePro.defaults.controlnet_patch,
    } });
    expect(graph["33"]).toEqual({ class_type: "ZImageFunControlnet", inputs: {
      model: ["5", 0], model_patch: ["32", 0], vae: ["1", 2], image: ["34", 0], strength: 0.75,
    } });
    expect(graph["34"]).toEqual({ class_type: "ImpactConditionalBranch", inputs: {
      cond: true, tt_value: ["31", 0], ff_value: ["30", 0],
    } });
    expect(graph["9"]).toMatchObject({ class_type: "CFGGuider", inputs: { model: ["33", 0] } });
    expect(patchWorkflow(photoZimagePosePro, { extra_params: { extract_pose: false, controlnet_strength: 0.5 } })).toMatchObject({
      "33": { inputs: { strength: 0.5 } }, "34": { inputs: { cond: false } },
    });
  });
});

describe("workflow parameter injection", () => {
  it("binds image slots only to direct LoadImage.image declarations", () => {
    const load = { class_type: "LoadImage", inputs: { image: "{{reference}}" } };
    expect(patchWorkflow({ "1": load, "2": load }, {}, ["reference"])).toEqual({ "1": load, "2": load });
    expect(() => patchWorkflow({ "1": load }, {}, ["unused"])).toThrow(/Missing workflow parameter/);
    expect(() => patchWorkflow({ "1": load }, {}, ["prompt"])).toThrow(/conflicting/);
    expect(() => patchWorkflow({ "1": load }, { extra_params: { reference: "old.png" } }, ["reference"]))
      .toThrow(/conflicting/);
    expect(() => patchWorkflow({ "1": { class_type: "Other", inputs: { image: "{{reference}}" } } }, {}, ["reference"]))
      .toThrow(/must target LoadImage.image/);
    expect(() => patchWorkflow({ "1": load, "2": { class_type: "Other", inputs: { config: ["{{reference}}"] } } }, {}, ["reference"]))
      .toThrow(/must target LoadImage.image/);
    expect(() => patchWorkflow({ "1": load, "2": { class_type: "LoadImage", inputs: { image: "{{other}}" } } },
      { extra_params: { other: "{{reference}}" } }, ["reference"])).toThrow(/directly on LoadImage.image/);
    expect(() => patchWorkflow({ "1": load }, {}, ["reference", "unused"])).toThrow(/does not declare parameter "unused"/);
  });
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
