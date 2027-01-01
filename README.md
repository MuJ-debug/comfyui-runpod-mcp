# comfyui-runpod-mcp

把 **ComfyUI on RunPod** 包装成一个运行在 **Cloudflare Workers** 上的 Remote MCP Server。你在 Antigravity、Claude、Cursor 或支持 Remote MCP 的手机/网页客户端里发一句指令，它就能按需拉起 GPU Pod、提交工作流、把生成的图片/视频存到 **Cloudflare R2**，最后返回 R2 的限时签名直链。

> 不需要买云服务器，也不需要一直开着昂贵的 GPU。**Worker 永远在线负责“调度”**，GPU Pod 按需创建，任务结束或闲置后自动销毁。

---

## 1. 项目简介与核心特性

| 特性 | 说明 |
|---|---|
| **零云服务器费用** | Remote MCP Server 托管在 **Cloudflare Workers 免费版**，没有常驻 VPS 费用；GPU Pod 由 RunPod 按量计费，任务结束或闲置后自动销毁。 |
| **低存储成本** | 模型、工作流、成品全部放在 **Cloudflare R2**：前 10 GB 存储免费，**出站流量 $0**。生成结果由 Pod 直接上传 R2，不经过 Worker 转发。 |
| **全球不缺卡** | 只使用 **RunPod Secure Cloud**，按优先级自动尝试 8 个 GPU 型号，某个卡型无库存/容量不足时自动回退下一个。 |
| **大文件 / 视频不卡顿** | 模型同步和成品上传由 Pod 内的 `s5cmd` 直连 R2；`get_generation_result` 只返回 **24 小时有效的 R2 预签名直链**，客户端直接下载，不占用 Worker 带宽。支持图片缩略图和分页。 |
| **闲置自动销毁防忘关机** | Pod 内 sidecar watchdog 在无任务、队列为空达到 `IDLE_TIMEOUT_MINUTES`（默认 15 分钟）后，调用 RunPod API 终止 Pod；也可以随时调用 `stop_comfyui` 手动销毁。 |
| **RunPod 海外高速代下模型** | `download_model_to_r2` 让 RunPod 节点直接下载公开 HTTPS 模型文件，落到 Pod 本地后自动转存 R2，避免本地网络或带宽瓶颈。 |
| **开箱即用的预设** | 内置 SDXL、FLUX.1 dev、Wan 2.1 1.3B 文生图/文生视频工作流模板和模型 profile；R2 优先，没有配置时回退到镜像/代码内置预设。 |

> 成本提示：Cloudflare Workers 免费版和 R2 免费额度内不产生服务器/存储费用（R2 激活时 Cloudflare 可能要求绑定支付方式，以官网当前政策为准）；RunPod 是预充值按量计费，**GPU 运行期间仍会产生费用**，本项目通过闲置自动销毁把费用控制到最低。

### 核心目录

| 路径 | 作用 |
|---|---|
| `src/` | Cloudflare Worker：`/mcp` 认证与 Streamable HTTP、MCP 工具定义、Pod 生命周期、RunPod API、R2 签名/元数据 |
| `pod/` | GPU Pod 镜像：`Dockerfile`、启动脚本 `bootstrap.sh`、sidecar 任务服务、Caddy WebUI 认证代理、`s5cmd` 存储、模型下载器 |
| `presets/` | 内置的模型 profile（`profiles/`）和 API 格式工作流模板（`workflows/`） |
| `scripts/` | 本地 R2 连通性测试（`test_r2.py`）和预设上传（`sync_presets_to_r2.py`） |
| `.github/workflows/build-pod-image.yml` | GitHub Actions 自动构建并推送 Pod 镜像到 GitHub Container Registry（GHCR） |

---

## 2. 系统架构图

```mermaid
flowchart LR
    C["MCP 客户端<br/>Antigravity / Claude / Cursor / 手机·网页"] -->|"HTTPS POST /mcp<br/>Authorization: Bearer"| W["Cloudflare Worker<br/>comfyui-runpod-mcp<br/>认证 + MCP 工具编排"]
    W -->|"R2 Binding<br/>状态 / 列表 / 预签名 URL"| R[("Cloudflare R2<br/>bucket: comfyui-assets")]
    W -->|"RunPod API<br/>创建 / 查询 / 终止 Pod"| RP["RunPod Secure Cloud"]
    RP --> P["GPU Pod（按需创建）<br/>ComfyUI :8190（仅本机）<br/>Caddy :8188 Basic Auth<br/>Sidecar :8189 Bridge Auth"]
    P -->|"s5cmd：启动时同步模型<br/>任务完成时上传成品/元数据"| R
    P -->|"空闲 watchdog 调用 RunPod API 自毁"| RP
    U["本地脚本<br/>test_r2.py / sync_presets_to_r2.py"] -->|"R2 S3 API"| R
    C -.->|"24 小时预签名直链<br/>直接从 R2 下载图片/视频"| R
```

一次完整请求的数据流：

1. 客户端带 `Authorization: Bearer <MCP_AUTH_TOKEN>` 调用 Worker 的 `/mcp`。
2. `start_comfyui` 触发 Worker 调用 RunPod API 创建 Secure Cloud Pod；Worker 把 R2 凭据、`COMFY_BRIDGE_TOKEN`、`COMFY_WEBUI_PASSWORD` 等注入 Pod 环境变量，并把当前 Pod 记录写入 R2 `state/active_pod.json`。
3. Pod 启动时按 `profile` 从 R2 `profiles/<profile>.json` 读取模型清单，通过 `s5cmd` 把 `models/...` 同步到本地 `/opt/ComfyUI/models/`。
4. 提交生成/下载/同步任务后，Pod 内 sidecar 执行任务，产物直接上传到 R2 `outputs/<job_id>/...`，任务元数据写入 `jobs/<job_id>.json`。
5. Worker 读取元数据并为成品生成 **24 小时有效**的 R2 预签名下载链接；客户端直接连 R2 下载。
6. Pod 空闲超时后自行调用 RunPod API 终止自己；手工 `stop_comfyui` 也会立即终止 Pod。

Pod 端口说明：

- `8188`：Caddy 反向代理到 ComfyUI，启用 Basic Auth（用户名固定为 `comfy`，密码为 Worker secret `COMFY_WEBUI_PASSWORD`）。RunPod 代理地址为 `https://<pod_id>-8188.proxy.runpod.net`。
- `8189`：sidecar Bridge 服务，仅接受 Worker 使用随机 `COMFY_BRIDGE_TOKEN` 的 Bearer 请求。
- `8190`：ComfyUI 实际监听在容器回环地址 `127.0.0.1`，不直接暴露。

---

## 3. MCP 工具一览表

所有工具在 `/mcp` 上以 **Streamable HTTP** 提供。即使 Pod 已停止，也可以列出、读取和保存 R2 预设。提交任务前先通过 `start_comfyui` 启动 Pod。

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `list_workflows` | 列出工作流模板、模型 profile，可选列出 R2 资源。 | `workflow_cursor`、`profile_cursor`、`asset_cursor`（可选）；<br>`assets` 可选 `"models"`、`"outputs"` 或 `"inputs"`；<br>`limit` 每页 1–100，默认 `50` |
| `get_preset` | 读取预设的完整 `content`。优先读取 R2，缺失时读取内置预设。响应包含 `key` 和 `source`。 | `kind`（`"workflow"` 或 `"profile"`）、`name` |
| `save_workflow` | 校验并保存 API 工作流图或包装格式到 R2（上限 256 KiB）。 | `name`、`workflow_json`（对象或 JSON 字符串）、`overwrite`（默认 `true`） |
| `save_profile` | 保存模型 profile 到 R2，返回 `model_count`。 | `name`、`description`（可选，最多 500 字符）、`models`（最多 200 项，每项包含 `path` 和 `optional`，后者默认 `false`）、`overwrite`（默认 `true`） |
| `start_comfyui` | 在 RunPod Secure Cloud 按 GPU 优先级创建或复用当前 Pod；**立即返回**，不等待 ComfyUI 就绪。 | `profile`：profile 名（默认 `"default"`）；<br>`gpu_preference`：单个 GPU 名称字符串，或 1–8 个 GPU 名称的数组（可选，覆盖默认顺序）；<br>`idle_timeout_minutes`：1–1440（可选，默认取 Worker 的 `IDLE_TIMEOUT_MINUTES` / 15）；<br>`container_disk_gb`：20–2000，默认 `100`；<br>`force_new`：布尔值，默认 `false`（为 `true` 时终止并替换当前 Pod） |
| `get_status` | 查看 RunPod 状态、ComfyUI 就绪阶段、队列深度、活跃任务数和闲置销毁倒计时。 | `keep_alive`（默认 `false`，交互时可传 `true` 重置倒计时） |
| `keep_alive` | 重置当前 Pod 的闲置倒计时，返回 `status: "ok"`、当前超时分钟数和剩余秒数。 | `idle_timeout_minutes`（可选，整数 1–1440） |
| `submit_generation` | 提交 ComfyUI 生成任务，返回 `{ job_id, status: "queued" }`，之后轮询 `get_generation_result`。 | `workflow`（模板名）或 `workflow_json`（API 图、包装对象或 JSON 字符串）二选一；<br>核心参数包括 `prompt`、`negative_prompt`、`width`、`height`、`steps`、`cfg`、`seed`、`batch_size`；<br>`extra_params` 最多 64 个；`input_images` 最多 4 个 |
| `upload_input_image` | 保存或覆盖 R2 中的 `inputs/<filename>`，返回 `r2_key`、`size_bytes`、`content_type` 和 24 小时预签名 `url`。Pod 停止时也可使用。 | `filename` 使用 `.png`、`.jpg`、`.jpeg` 或 `.webp`。传 `source_url`（公网 HTTPS）或 `base64_data`（纯 Base64）二选一。Base64 上传须提供与扩展名一致的 `content_type`。单张上限 20 MiB。 |
| `get_generation_result` | 轮询生成、模型下载、模型拉取或同步任务；生成完成后返回成品元数据及 24 小时预签名链接，支持分页。 | `job_id`：UUID v4（必填）；<br>`offset`：0–500，默认 `0`；<br>`limit`：1–16，默认 `8` |
| `download_model_to_r2` | 让 Pod 通过公网 HTTPS 下载模型并上传到 R2，可同时登记到 profile。返回 `{ job_id, status: "queued" }`。 | `url`（公开 HTTPS URL）、`category`、`filename`、`auth_token`（可选 Bearer Token）、`sha256`（可选）、`add_to_profile`（可选 profile 名）、`optional`（仅用于登记，默认 `false`） |
| `pull_from_r2` | 将 R2 中已有的模型拉取到当前 Pod，无需重启。返回 `{ job_id, status: "queued" }`。 | `profile`（profile 名）、`paths`（1–50 个相对于 `models/` 的路径），至少传一项 |
| `sync_to_r2` | 把 Pod 本地模型和已保存工作流上传到 R2；返回 `{ job_id, status: "queued" }`。 | 无参数 |
| `open_webui_url` | 获取受认证保护的 ComfyUI WebUI 地址和就绪状态，并尝试重置闲置倒计时。 | 无参数 |
| `stop_comfyui` | 终止当前 Pod，立即停止 RunPod 计费；已上传到 R2 的成品仍然保留。 | 无参数 |

`get_status` 和 `open_webui_url` 会在倒计时剩余 300 秒或更少时返回 `idle_warning`。讨论提示词或编辑工作流时可调用 `keep_alive`。保存预设也会尝试重置当前 Pod 的倒计时，结果由 `keep_alive_applied` 表示。传 `overwrite: false` 时，保存工具会在 R2 已有同名预设的情况下返回冲突。

### 生成参数限制（`submit_generation`）

| 参数 | 类型 / 范围 |
|---|---|
| `prompt` | 字符串，最多 16,000 字符 |
| `negative_prompt` | 字符串，最多 16,000 字符 |
| `width` / `height` | 整数，16–8192 |
| `steps` | 整数，1–1000 |
| `cfg` | 数字，0–100 |
| `seed` | 非负整数 |
| `batch_size` | 整数，1–64 |
| `extra_params` | 对象，最多 64 个键；键名需匹配 `[a-zA-Z][a-zA-Z0-9_]{0,63}`，且不能与核心参数重名或使用保留字 `__proto__`、`constructor`、`prototype` |

传入的参数必须在工作流中被声明/使用（通过 `{{参数名}}` 占位符或 `parameters` 映射），否则会报错。

### 任务状态与结果

- 任务从 `queued` 进入 `running`，可以经过 `uploading`，最终进入 `completed` 或 `failed`。
- `kind` 包含 `generation`（生成）、`model_download`（模型下载）、`model_pull`（从 R2 拉取）和 `sync`（同步到 R2）。
- 生成任务完成后，`outputs` 中的每项包含 `key`、`filename`、`content_type`、`size_bytes`，以及：
  - `download_url`：R2 预签名下载链接，**有效期 86,400 秒（24 小时）**；
  - `preview_url`：图片输出可能附带缩略图链接（可选）。
- 返回中还包含 `total_outputs`、`url_expires_in_seconds`、`next_offset`；用 `next_offset` 作为下一次的 `offset` 翻页。
- 任务元数据保存在 R2 `jobs/<job_id>.json`，Pod 销毁后仍可查询已完成任务的结果（直到对应 R2 对象被删除）。
- `sync_to_r2` 完成后返回 `synced_objects`，`download_model_to_r2` 完成后返回 `model_key`，`pull_from_r2` 完成后返回实际拉取数量 `pulled_models`。

### 典型调用顺序（示意）

```text
1. list_workflows()
2. start_comfyui({ "profile": "photo_sdxl" })
3. get_status()                      # 轮询直到 status == "ready"
4. submit_generation({ "workflow": "photo_sdxl", "prompt": "Candid portrait in soft window light" })
5. get_generation_result({ "job_id": "<第 4 步返回的 job_id>" })   # 轮询直到 completed
6. 在 24 小时内访问 download_url 下载成品
7. stop_comfyui()                    # 可选；不调用则空闲后自动销毁
```

> `start_comfyui` 会立即返回 `booting`，请用 `get_status` 持续轮询到 `ready` 再提交生成任务。Pod 启动阶段依次为 `booting` → `syncing_models` → `starting_comfyui` → `ready`（失败时可见 `bootstrap_error`）。

`photo_sdxl` 使用 ComfyUI 原生节点分两阶段生成写实人像。先用 LUSTIFY 生成，再用 4x-UltraSharp 放大并缩放到 1.5 倍分辨率，最后细化皮肤纹理（默认从 896 × 1344 到 1344 × 2016）。启动前请将 `checkpoints/lustify.safetensors` 和 `upscale_models/4x-UltraSharp.pth` 上传到 R2 的 `models/` 下。换用 Big Lust 或 BigASP 时，更新 profile 的 checkpoint 路径，并在提交时通过 `extra_params.checkpoint_name` 指定相同的文件名。

`photo_chroma` 和 `photo_zimage` 均使用 ComfyUI v0.36.0 原生节点，无需安装插件。将对应 profile 中的必需模型按原路径上传到 R2 的 `models/` 下，启动时选择同名 profile，提交时选择同名 workflow。

- `photo_chroma` 使用 Chroma1-HD 8.9B FP8、T5-XXL FP8 和 AE VAE，默认以 896 × 1280、28 步生成，支持自然语言 `negative_prompt`。参考 [Chroma1-HD 官方工作流](https://huggingface.co/lodestones/Chroma1-HD/blob/main/ComfyUI_Chroma1-HD_T2I-workflow.json)。
- `photo_zimage` 使用集成 Qwen3-4B 和 VAE 的 Z-Image-Turbo FP8 AIO，挂载 Amateur Photography、NSFW Master 和 Detail Hands & Skin 三个 LoRA。先生成 1280 × 1920 图像，再经 4x-UltraSharp 放大 4 倍并用 Lanczos 缩到 2160 × 3240。负面条件由 `ConditioningZeroOut` 提供，提交时省略 `negative_prompt`。参考 [ZIT-AIO v2.0 工作流](https://huggingface.co/SeeSee21/Z-Image-Turbo-AIO/blob/main/workflows/ZIT-AIO-v2.0.json)。

调试 `photo_zimage` 时，可在 `extra_params` 中从默认值 `lora1_strength: 0.45`（Amateur Photography）、`lora2_strength: 0.5`（NSFW Master）和 `lora3_strength: 0.5`（Detail Hands & Skin）开始，固定种子并逐个小幅调整。将任一强度设为 `0` 可关闭该 LoRA 的效果，仍需保留对应模型文件。`upscale_model` 与 `output_scale` 分别控制超分模型和最终缩放比例（默认 `4x-UltraSharp.pth`、`0.421875`）。

### Pro 写实预设

Pro 工作流用 Detail Daemon 进行基础采样，依次对脸、手、乳房、外阴和阴茎执行五段 FaceDetailer 修整，最后用 Ultimate SD Upscale 进行 1.5 倍分块扩散放大。每段使用各自的检测器和共享的 SAM 模型生成遮罩，仅在检测到目标时重绘。

| Profile 与 workflow | 默认分辨率 | 基础模型 |
|---|---|---|
| `photo_zimage_pro` | 960 × 1440 → 1440 × 2160 | Z-Image-Turbo FP8 AIO 与三个 LoRA |
| `photo_chroma_pro` | 896 × 1280 → 1344 × 1920 | Chroma1-HD FP8，支持 `negative_prompt` |
| `photo_zimage_pose_pro` | 960 × 1440 → 1440 × 2160 | Z-Image-Turbo FP8 AIO、三个 LoRA 和 Union 2.1 ControlNet |

启动前，把同名 profile 中所有必需模型按原路径上传到 R2 的 `models/` 下。可用 `extra_params` 调整 `detail_amount`、`face_denoise`、`hand_denoise`、`anatomy_denoise`、`upscale_denoise`、`upscale_by` 和 Z-Image 的 LoRA 强度。

Pose 版额外需要 `model_patches/` 下的 ControlNet 权重，可用 `download_model_to_r2` 的 `category: "model_patches"` 入库。镜像自带 DWPose 及其 TorchScript 权重。Pose 版在基础采样时使用 ControlNet，后续修整和放大使用基础模型及其 LoRA。传 `extra_params.extract_pose: false` 可直接使用预制姿势图，`extra_params.controlnet_strength` 可调整控制强度（默认 `0.75`）。

### 提交参考图

先用 `upload_input_image` 保存参考图，再把返回的 `r2_key` 传给 `input_images`。也可使用 `outputs/` 下已有的图片键或公网 HTTPS 图片 URL。Pod 会在生成前下载并校验单帧 PNG、JPEG 或 WebP，每张最多 25 MiB 和 2400 万像素。

```json
{
  "workflow": "photo_zimage_pose_pro",
  "input_images": { "pose_image": "inputs/pose.png" },
  "prompt": "A candid photo of a florist carrying a crate of wildflowers"
}
```

自定义 API 工作流可在 `LoadImage` 节点的 `image` 输入中使用完整占位符 `{{pose_image}}`，也可在包装格式的 `parameters` 中将 `pose_image` 映射到该输入。

---

## 4. 从零开始部署教程（保姆级步骤）

### 准备清单

- Cloudflare 账号（用于 Workers + R2）
- RunPod 账号并已充值（用于 GPU Pod）
- GitHub 账号（用 GitHub Actions 自动构建 Pod 镜像，不需要本地 Docker）
- 本地环境：
  - Node.js `^22.12.0 || >=24.0.0`（`package.json` 要求）
  - Python 3 + `pip` + `venv`（仅用于本地 R2 脚本）
  - Git（可选，用于推送代码/打 tag）

---

### 第 1 步：Cloudflare R2 独立建桶与最小权限 Token

**目标：只给本项目创建一个专用桶，权限只覆盖这个桶，避免碰到你其他的桶（例如 Obsidian）。**

1. 登录 Cloudflare 控制台 → **R2 Object Storage** → **Create bucket**。
2. 桶名填写 **`comfyui-assets`**（必须和 `wrangler.jsonc` 里的绑定一致；如果你想用别的名字，后面要同步修改 `wrangler.jsonc` 和 `.env`）。
3. 保持桶为**私有**（不要开启 Public access）。本项目通过 Worker 生成预签名 URL 临时授权下载，不需要公开桶。
4. 创建 **R2 API Token**：
   - 进入 **R2 Object Storage → Manage R2 API Tokens → Create API token**；
   - 权限选择 **Object Read & Write**（不要选 Admin，也不要选全桶权限）；
   - 在 **Specify bucket(s) / Apply to specific buckets only** 中**只选择 `comfyui-assets`**；
   - 创建后保存以下信息（Secret 通常只显示一次）：
     - `R2_ENDPOINT`：`https://<你的 Cloudflare Account ID>.r2.cloudflarestorage.com`（Account ID 是 32 位十六进制字符串）
     - `R2_ACCESS_KEY_ID`
     - `R2_SECRET_ACCESS_KEY`

> 隔离建议：不要复用你 Obsidian 或其他项目的 R2 Token。你可以为本地脚本和 Worker 各创建一个 Token，但两者都只授权 `comfyui-assets` 这一个桶。这样即使某个 Token 泄露，也不会影响其他桶。
>
> 注意：`R2_ENDPOINT` 必须是 HTTPS，且不要带端口、路径或末尾斜杠（格式为 `https://<32位十六进制>.r2.cloudflarestorage.com`，部分区域可能带 `.eu` / `.fedramp` 后缀）。

可选：也可以先登录 Wrangler 后用命令行建桶：

```bash
npx wrangler login
npx wrangler r2 bucket create comfyui-assets
```

---

### 第 2 步：RunPod 账号与 API Key 准备

1. 注册/登录 [RunPod](https://www.runpod.io/)，在 **Billing** 中充值余额。RunPod 是预付费按量计费，余额不足会导致 Pod 无法创建或运行中断。
2. 打开 RunPod 控制台的 **Settings → API Keys**，创建一个 API Key 并保存为 `RUNPOD_API_KEY`。
3. 本项目的 Pod 创建参数固定使用：
   - 云类型：**Secure Cloud**（`SECURE`）
   - GPU 数量：1 张
   - 端口：`8188/http`、`8189/http`
   - 重启策略：`NEVER`（v2 API 下同时设置 `terminateOnExit: true`）
4. 默认 GPU 尝试顺序为：
   `NVIDIA GeForce RTX 4090` → `NVIDIA A40` → `NVIDIA L40S` → `NVIDIA RTX PRO 4500 Blackwell` → `NVIDIA L4` → `NVIDIA RTX 4000 Ada Generation` → `NVIDIA RTX PRO 6000 Blackwell Server Edition MIG 1g.24gb` → `NVIDIA GeForce RTX 5090`
   如果全部无容量，会返回 `No requested GPU has available Secure Cloud capacity.`，稍后重试或通过 `RUNPOD_GPU_PREFERENCE` / `gpu_preference` 调整候选列表即可。
5. 可选：如果你想为 Pod 内部“空闲自毁”单独使用一把 API Key，可以再创建一个 Key，配置为 Worker secret `RUNPOD_TERMINATION_API_KEY`；不设置时自动回退使用 `RUNPOD_API_KEY`。

> 自动销毁机制：Pod 内 sidecar 每隔 5 秒检查任务与 ComfyUI 队列；空闲达到超时时间后，调用 RunPod API `DELETE /pods/<pod_id>` 终止自己。默认超时 15 分钟，可通过 `IDLE_TIMEOUT_MINUTES` 或 `start_comfyui.idle_timeout_minutes` 调整（1–1440 分钟）。

---

### 第 3 步：构建或使用 Pod 镜像（GitHub Actions 自动推到 GHCR）

**不需要在本地安装 Docker 或手动构建镜像。**

1. 把本仓库推送到你的 GitHub（fork 或新建仓库均可）。
2. 打开 GitHub 仓库的 **Actions** 页面，选择工作流 **`Build and publish pod image`**：
   - 方式 A：点击 **Run workflow**（在默认分支手动触发）；
   - 方式 B：推送一个 `v*` 标签触发：

     ```bash
     git tag v0.1.0
     git push origin v0.1.0
     ```

3. 工作流会使用 `pod/Dockerfile` 构建 `linux/amd64` 镜像，并推送到 GitHub Container Registry（GHCR）：

   ```text
   ghcr.io/<你的 GitHub 用户名或组织>/<仓库名>-pod
   ```

   例如仓库名为 `comfyui-runpod-mcp` 时：

   ```text
   ghcr.io/your-owner/comfyui-runpod-mcp-pod:latest
   ```

   > 手动在默认分支运行会生成 `:latest`；推送 `v*` 标签会生成对应的版本标签（同时通常会生成 `sha-...` 标签）。请以 Actions 构建日志里显示的 tags 为准。生产使用建议固定版本标签而不是浮动 `latest`。

4. **把 GHCR 包设为 Public**：首次构建完成后，进入 GitHub 个人/组织页面的 **Packages**，找到 `<仓库名>-pod` 包 → Package settings → Change visibility → **Public**。
   原因：本项目的 Worker 调用 RunPod API 创建 Pod 时不会附带私有镜像仓库凭据；镜像公开后 RunPod 才能直接拉取。如果你使用私有镜像，请自行确保 RunPod 侧已配置对应仓库凭据（本项目默认流程不包含）。
5. 记下镜像地址，稍后设置为 Worker secret `RUNPOD_CONTAINER_IMAGE`，例如：

   ```text
   RUNPOD_CONTAINER_IMAGE=ghcr.io/your-owner/comfyui-runpod-mcp-pod:latest
   ```

镜像内部包含：PyTorch 2.8.0 CUDA 12.8 runtime、ComfyUI `v0.36.0`、Caddy、`s5cmd 2.3.0`、sidecar 与 bootstrap 脚本、以及 `presets/profiles/` 内置 profile。

---

### 第 4 步：配置本地 `.env`，上传预设模板并测试连通性

本地脚本只读取仓库根目录的 `.env`（或当前 shell 环境变量），它和 Worker 用的 `.dev.vars` 是两套文件。

1. 创建 `.env` 并填写 R2 信息：

   ```bash
   cp .env.example .env
   ```

   `.env` 内容示例：

   ```dotenv
   R2_ENDPOINT=https://<你的 Account ID>.r2.cloudflarestorage.com
   R2_BUCKET_NAME=comfyui-assets
   R2_ACCESS_KEY_ID=<你的 R2 Access Key ID>
   R2_SECRET_ACCESS_KEY=<你的 R2 Secret Access Key>
   ```

2. 安装脚本依赖 `boto3`（建议使用虚拟环境）：

   ```bash
   python3 -m venv .venv
   source .venv/bin/activate
   python3 -m pip install boto3
   ```

3. 测试 R2 连通性：

   ```bash
   # 只读检查：列出 workflows/ 前缀（验证 Endpoint / 桶名 / 凭据 / 权限）
   python3 scripts/test_r2.py

   # 可选写入检查：在 checks/ 下创建临时对象，读写后自动删除
   python3 scripts/test_r2.py --write-check
   ```

   - 只读检查失败：检查 `.env` 中的 endpoint、桶名、Access Key/Secret，以及 Token 是否有该桶的读权限。
   - `--write-check` 成功会创建并删除 `checks/connectivity-<uuid>.txt`；本地脚本需要上传预设，所以 Token 仍需 **Object Read & Write**。

4. 上传内置预设到 R2：

   ```bash
   # 先校验本地 JSON（不访问 R2）
   python3 scripts/sync_presets_to_r2.py --dry-run

   # 上传 presets/workflows/*.json -> workflows/<name>.json
   # 上传 presets/profiles/*.json  -> profiles/<name>.json
   python3 scripts/sync_presets_to_r2.py

   # 如果 R2 里已有同名预设，默认会跳过；需要覆盖时加 --overwrite
   python3 scripts/sync_presets_to_r2.py --overwrite
   ```

   脚本会检查 JSON 合法性，单个预设文件不能超过 256 KiB；默认使用 `If-None-Match: *`，不会覆盖已存在的 R2 对象。

> **重要提示**：`presets/` 里的 profile 只是模型清单模板，不是模型文件本身。`default` profile 的 `models` 为空，可以立即启动 Pod；`flux_dev`、`sdxl_illustrious`、`wan_video` 等 profile 需要 R2 中已经存在对应模型（或你把 profile 里的文件名改成你自己的模型名）才能启动成功。模型可以用下面的 `download_model_to_r2` 或手动上传到 R2。`sdxl_illustrious.json` 中的 `checkpoints/your-sdxl.safetensors` 是占位文件名，记得替换。

---

### 第 5 步：部署到 Cloudflare Workers 免费版

1. 确认 Node.js 版本符合要求（`^22.12.0 || >=24.0.0`），安装依赖并登录 Cloudflare：

   ```bash
   npm install
   npx wrangler login
   ```

2. （可选）本地调试：复制 `.dev.vars.example` 为 `.dev.vars` 并填写配置，然后运行：

   ```bash
   cp .dev.vars.example .dev.vars
   # 编辑 .dev.vars，填入 MCP_AUTH_TOKEN、RUNPOD_API_KEY、镜像地址、R2 凭据等
   npm run dev
   ```

   `.dev.vars` 已被 `.gitignore` 忽略，不要提交。

3. 设置生产环境 Secrets。以下 **7 个**是必需的（每个命令会提示你粘贴值，粘贴后回车）：

   ```bash
   npx wrangler secret put MCP_AUTH_TOKEN
   npx wrangler secret put COMFY_WEBUI_PASSWORD
   npx wrangler secret put RUNPOD_API_KEY
   npx wrangler secret put RUNPOD_CONTAINER_IMAGE
   npx wrangler secret put R2_ENDPOINT
   npx wrangler secret put R2_ACCESS_KEY_ID
   npx wrangler secret put R2_SECRET_ACCESS_KEY
   ```

   必填配置说明：

   | 名称 | 设置方式 | 说明 |
   |---|---|---|
   | `MCP_AUTH_TOKEN` | `wrangler secret put` | 客户端访问 `/mcp` 的 Bearer Token。建议用 `openssl rand -hex 32` 生成；不能包含空格或逗号（认证解析规则为 `Bearer <token>`）。 |
   | `COMFY_WEBUI_PASSWORD` | `wrangler secret put` | ComfyUI WebUI Basic Auth 密码，**16–72 个可打印 ASCII 字符，不能含空格**。Basic Auth 用户名固定为 `comfy`。可用 `openssl rand -hex 24` 生成。 |
   | `RUNPOD_API_KEY` | `wrangler secret put` | RunPod API Key，用于 Worker 创建/查询/终止 Pod；未设置 `RUNPOD_TERMINATION_API_KEY` 时也用于 Pod 自毁。 |
   | `RUNPOD_CONTAINER_IMAGE` | `wrangler secret put` | 第 3 步发布的 Pod 镜像地址，如 `ghcr.io/your-owner/comfyui-runpod-mcp-pod:latest`。`start_comfyui` 必须用到。 |
   | `R2_ENDPOINT` | `wrangler secret put` | R2 S3 Endpoint，格式 `https://<32位十六进制>.r2.cloudflarestorage.com`（可带 `.eu` / `.fedramp`）。 |
   | `R2_ACCESS_KEY_ID` | `wrangler secret put` | R2 API Token 的 Access Key ID。 |
   | `R2_SECRET_ACCESS_KEY` | `wrangler secret put` | R2 API Token 的 Secret Access Key。 |

   以下两项已经写在 `wrangler.jsonc` 的 `vars` 中，通常无需再 `secret put`：

   | 名称 | 默认值 | 说明 |
   |---|---|---|
   | `R2_BUCKET_NAME` | `comfyui-assets` | 与 `wrangler.jsonc` 中 `r2_buckets` 的 `bucket_name` 及实际桶名保持一致。要改名需同时修改 `wrangler.jsonc` 的绑定、vars 和 `.env`。 |
   | `IDLE_TIMEOUT_MINUTES` | `15` | Pod 空闲自动销毁超时（分钟），范围 1–1440；也可在 `start_comfyui` 中用 `idle_timeout_minutes` 单次覆盖。 |

   可选配置（按需设置）：

   | 名称 | 设置方式 | 说明 |
   |---|---|---|
   | `MCP_ALLOWED_ORIGINS` | secret 或 vars | 逗号分隔的允许来源（Origin）。浏览器/网页端客户端如果发送的 `Origin` 与 Worker 自身域名不同，必须把它的来源（如 `https://your-client.example`）加入白名单，否则返回 403。手机 App 或服务端调用通常不带 `Origin`，无需配置。 |
   | `RUNPOD_GPU_PREFERENCE` | secret 或 vars | 逗号分隔的 GPU 名称，覆盖默认回退顺序，例如 `NVIDIA GeForce RTX 4090,NVIDIA A40,NVIDIA L40S,NVIDIA GeForce RTX 5090`。 |
   | `RUNPOD_API_VERSION` | secret 或 vars | `v2`（默认）或 `v1`；只在需要兼容旧版 RunPod API 时设置。 |
   | `RUNPOD_TERMINATION_API_KEY` | `wrangler secret put` | 可选，仅用于 Pod 内部空闲自毁的独立 API Key；不设置则使用 `RUNPOD_API_KEY`。 |

4. 可选类型检查，然后部署：

   ```bash
   npm run typecheck
   npm run deploy
   ```

   `npm run deploy` 会执行 `wrangler deploy`，根据 `wrangler.jsonc` 部署名为 `comfyui-runpod-mcp` 的 Worker，并绑定 R2 桶 `comfyui-assets`（绑定名 `R2_BUCKET`）。

5. 验证部署：

   ```bash
   curl https://comfyui-runpod-mcp.<你的-workers子域>.workers.dev/health
   ```

   应返回：

   ```json
   {"status":"ok"}
   ```

   MCP 端点为：

   ```text
   https://comfyui-runpod-mcp.<你的-workers子域>.workers.dev/mcp
   ```

   `/health` 是公开的只读健康检查；`/mcp` 必须带正确的 `Authorization: Bearer <MCP_AUTH_TOKEN>`，否则返回 401。部署后可用 `npx wrangler tail` 查看 Worker 日志。

> 注意：`wrangler.jsonc` 中的 `r2_buckets[].bucket_name` 必须是 `comfyui-assets`，且第 1 步的桶已经存在。如果你修改了 `wrangler.jsonc` 的 vars 或绑定，需要重新执行 `npm run deploy`；只修改 secret 时，重新 `secret put` 后通常立即生效。

---

### 第 6 步：接入 MCP 客户端

本服务使用 **Streamable HTTP**，端点为 `/mcp`，认证方式是请求头：

```http
Authorization: Bearer <MCP_AUTH_TOKEN>
```

通用 Remote MCP 配置 JSON 示例（适用于支持 Streamable HTTP / Remote MCP 的客户端，如 Antigravity、Claude、Cursor、手机或网页端 MCP 客户端）：

```json
{
  "mcpServers": {
    "comfyui-runpod-mcp": {
      "type": "streamable-http",
      "url": "https://comfyui-runpod-mcp.<你的-workers子域>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

不同客户端的字段名可能略有差异，例如：

- 有的客户端使用 `"transport": "http"` 而不是 `"type": "streamable-http"`；
- 有的使用 `"serverUrl"` 而不是 `"url"`；
- 有的客户端没有 `headers` JSON 字段，而是在 UI 的 “Headers / Custom Headers” 中填写 `Authorization`；
- 有的网页端/移动端 Remote MCP 客户端只提供 URL 输入框，需要你在其设置中找到自定义 Header 或认证选项。

核心只有两点：**URL 指向 `/mcp`，并带上 `Authorization: Bearer <MCP_AUTH_TOKEN>`**。如果客户端运行在浏览器里并向 Worker 发送了 `Origin` 请求头且来源与 Worker 不同，请把该来源加入 Worker secret `MCP_ALLOWED_ORIGINS` 再使用。仅支持本地 `stdio` 的客户端不能直接使用 HTTP URL，需要客户端自身支持 Remote MCP 或额外桥接。

接入后的标准流程：

1. 调 `list_workflows` 查看可用模板和 profile（返回项会标记 `source: "r2"` 或 `"bundled"`）。
2. 调 `start_comfyui`（例如先试 `profile: "default"`），然后反复调 `get_status` 直到 `status` 为 `"ready"`。
3. 调 `submit_generation`，拿到 `job_id`。
4. 反复调 `get_generation_result`，直到 `status` 为 `"completed"`，在 24 小时内下载 `download_url`。
5. 用完后调 `stop_comfyui` 立即停止计费；即使忘了，闲置超时后 Pod 也会自动销毁。

> 说明：`open_webui_url` 返回的 `webui_url` 形式为 `https://<pod_id>-8188.proxy.runpod.net`，用浏览器打开时需要输入 Basic Auth 用户名 `comfy` 和密码 `COMFY_WEBUI_PASSWORD`。密码不会通过 MCP 返回。

---

## 5. 如何挑选与添加自己的模型和工作流

### 5.1 R2 目录约定

| R2 Key | 内容 | 说明 |
|---|---|---|
| `workflows/<name>.json` | 工作流模板 | `list_workflows` 列出；`submit_generation` 用 `workflow: "<name>"` 时优先读取这里 |
| `profiles/<name>.json` | 模型 profile | `start_comfyui` 用 `profile: "<name>"` 时在 Pod 启动阶段读取并同步模型 |
| `models/<category>/<filename>` 等 | 模型文件 | 例如 `models/checkpoints/my-sdxl.safetensors`、`models/diffusion_models/flux1-dev.safetensors`；启动时同步到 Pod 的 `/opt/ComfyUI/models/...` |
| `inputs/<filename>` | 可复用参考图 | `upload_input_image` 保存，`submit_generation` 的 `input_images` 可按键引用 |
| `outputs/<job_id>/<NNN>.<ext>` | 生成的图片/视频 | sidecar 按顺序命名（`000.png`、`001.mp4` 等），元数据保留原始文件名 |
| `outputs/<job_id>/previews/<NNN>.jpg` | 图片缩略图 | 可选，图片输出时生成（最大 384×384 JPEG） |
| `jobs/<job_id>.json` | 任务元数据 | 任务完成/失败后由 Pod 写入，供 `get_generation_result` 查询 |
| `workflows/webui/<...>` | Pod 内保存的 WebUI 工作流 | `sync_to_r2` 从 ComfyUI `user/default/workflows/` 上传 |
| `state/active_pod.json`、`state/lifecycle_lock.json` | Worker 生命周期内部状态 | 不要手动修改或删除 |
| `checks/connectivity-<uuid>.txt` | R2 连通性测试临时对象 | `test_r2.py --write-check` 自动创建并删除 |

Pod 使用**临时容器盘**，没有持久化卷；R2 才是真正的持久化存储。容器盘默认 100 GB，如果模型或视频中间文件较大，可以在 `start_comfyui` 中调大 `container_disk_gb`（20–2000）。

### 5.2 模型 Profile 格式（`presets/profiles/<name>.json`）

```json
{
  "description": "My SDXL model set",
  "models": [
    {
      "path": "checkpoints/my-sdxl.safetensors",
      "optional": false
    }
  ]
}
```

- Pod 可读取最多 500 个 `models` 条目。`save_profile` 每次可保存最多 200 项。
- `path` 相对于 ComfyUI 的 `models/` 目录，也就是 R2 中的 `models/<path>`。例如：
  - `checkpoints/my-sdxl.safetensors`
  - `diffusion_models/flux1-dev.safetensors`
  - `text_encoders/clip_l.safetensors`
  - `vae/ae.safetensors`
- `optional`：布尔值，默认 `false`。`false` 的模型在 R2 中缺失会导致 Pod 启动同步失败；`true` 的模型缺失时会打印 skip 并继续启动。
- Pod 启动时按以下顺序查找 profile：先读 R2 `profiles/<name>.json`；如果 R2 没有，再回退到镜像内置的 `profiles/<name>.json`（内置有 `default`、`sdxl_illustrious`、`photo_sdxl`、`flux_dev`、`wan_video`）。
- 自定义 profile **必须上传到 R2 的 `profiles/<name>.json`** 才能被 Worker/Pod 使用。

### 5.3 工作流格式（`presets/workflows/<name>.json`）

`presets/workflows/` 里的工作流必须是 **ComfyUI API 格式**（在 ComfyUI 中使用 “Save (API Format)” / “Export (API)” 导出的节点 JSON），不是 WebUI 的普通界面工作流格式。本项目支持的包装格式如下：

```json
{
  "description": "My SDXL text-to-image",
  "defaults": {
    "prompt": "a red fox in snow",
    "negative_prompt": "blurry",
    "width": 1024,
    "height": 1024,
    "steps": 25,
    "cfg": 6,
    "seed": 1,
    "batch_size": 1,
    "checkpoint_name": "my-sdxl.safetensors"
  },
  "workflow": {
    "1": {
      "class_type": "CheckpointLoaderSimple",
      "inputs": { "ckpt_name": "{{checkpoint_name}}" }
    },
    "2": {
      "class_type": "CLIPTextEncode",
      "inputs": { "clip": ["1", 1], "text": "{{prompt}}" }
    },
    "3": {
      "class_type": "CLIPTextEncode",
      "inputs": { "clip": ["1", 1], "text": "{{negative_prompt}}" }
    },
    "4": {
      "class_type": "EmptyLatentImage",
      "inputs": {
        "width": "{{width}}",
        "height": "{{height}}",
        "batch_size": "{{batch_size}}"
      }
    },
    "5": {
      "class_type": "KSampler",
      "inputs": {
        "model": ["1", 0],
        "positive": ["2", 0],
        "negative": ["3", 0],
        "latent_image": ["4", 0],
        "seed": "{{seed}}",
        "steps": "{{steps}}",
        "cfg": "{{cfg}}",
        "sampler_name": "dpmpp_2m",
        "scheduler": "karras",
        "denoise": 1
      }
    },
    "6": {
      "class_type": "VAEDecode",
      "inputs": { "samples": ["5", 0], "vae": ["1", 2] }
    },
    "7": {
      "class_type": "SaveImage",
      "inputs": { "images": ["6", 0], "filename_prefix": "my-sdxl" }
    }
  }
}
```

规则说明：

- `defaults`：给参数提供默认值，调用 `submit_generation` 时不必每次传所有参数。
- 占位符 `"{{参数名}}"` 必须**完整占据一个值**（例如 `"text": "{{prompt}}"`），不能写成 `"prefix {{prompt}}"`；占位符可以出现在嵌套的对象/数组中。
- `parameters`（可选）：显式指定参数绑定到哪个节点输入，格式为：
  ```json
  "parameters": {
    "checkpoint_name": [{ "node": "1", "input": "ckpt_name" }]
  }
  ```
  其中 `node` 是工作流中的节点 ID，`input` 是该节点的输入字段名。没有 `parameters` 时，`{{参数名}}` 占位符直接完成绑定。
- 工作流大小不能超过 **256 KiB**，节点数量 1–300。
- 所有被调用的参数必须在工作流中声明/使用；未声明的参数会报错。
- `extra_params` 可以覆盖非核心参数，例如在 `sdxl_txt2img` 中传 `extra_params: { "checkpoint_name": "my-sdxl.safetensors" }`；在内置 `flux_txt2img` / `wan_txt2video` 中也可以覆盖模型文件名、`guidance`、`frames`、`fps` 等模板中声明的参数。
- 如果你想提交一次性的原始工作流，可以不放进 R2，直接在 `submit_generation` 传 `workflow_json`（对象或 JSON 字符串）；但仍需满足相同的参数/占位符校验规则。

### 5.4 用 `download_model_to_r2` 让 RunPod 海外高速代下模型

R2 负责存储对象，HTTPS 下载和上传由 RunPod Pod 使用其网络连接完成。`download_model_to_r2` 要求 Pod 处于 `starting_comfyui` 或 `ready`。它会：

1. 在 Pod 内通过 HTTPS 流式下载模型到 `/opt/ComfyUI/models/<category>/<filename>`；
2. 同时用 `s5cmd` 上传到 R2 `models/<category>/<filename>`；
3. 完成后返回 `model_key`（例如 `models/checkpoints/my-model.safetensors`），并在 Pod 内记录为避免重复同步的基线。

调用示例（MCP 工具参数）：

```json
{
  "url": "https://huggingface.co/<repo>/resolve/main/<model>.safetensors",
  "category": "checkpoints",
  "filename": "my-model.safetensors",
  "add_to_profile": "my-sdxl",
  "sha256": "<可选，64 位十六进制 SHA-256>"
}
```

操作步骤：

1. 先 `start_comfyui({ "profile": "default" })`，轮询 `get_status()` 到 `ready`（或至少 `starting_comfyui`）。
2. 调 `download_model_to_r2`，记下返回的 `job_id`。
3. 轮询 `get_generation_result({ "job_id": "..." })`，直到 `status == "completed"`，响应中的 `model_key` 就是 R2 路径。
4. 使用 `add_to_profile` 时，任务入队后即按路径更新 R2 profile，缺失时会使用内置 profile 或新建 profile。使用该 profile 前先确认下载成功。也可以通过 `save_profile` 自行保存模型列表。
5. 以后 `start_comfyui({ "profile": "<name>" })` 启动 Pod 时，会自动从 R2 同步该模型。生成工作流时，模型名填 `my-model.safetensors`（ComfyUI 在对应类别目录中查找）。

约束与提示：

- `url` 必须是公网 HTTPS（443 端口，无内嵌用户名密码），域名解析结果必须是公网地址。
- `category` 支持 1–3 段由 `/` 分隔的 slug（例如 `ultralytics/bbox`）。每段 1–64 个字符，以字母或数字开头，可含 `-`、`_`。`filename` 需匹配 `[a-zA-Z0-9][a-zA-Z0-9_. -]{0,199}`。
- `auth_token` 只会发送给**原始 URL 的主机**（重定向到其他域名时不会携带）；适合 Hugging Face gated 模型等需要 Bearer 的场景。
- 单个下载默认最大 128 GiB、超时 30 分钟；大模型请确保 `container_disk_gb` 足够。
- 如果你手动把模型上传到 R2（例如通过 Cloudflare 控制台放到 `models/checkpoints/...`），也能达到同样效果；`download_model_to_r2` 的优势是利用 RunPod 海外节点带宽和自动落盘。

### 5.5 如何添加自定义预设

可以在 MCP 中用 `get_preset` 读取现有预设，再通过 `save_workflow` 或 `save_profile` 保存。如果模型已经在 R2，调用 `pull_from_r2({ "profile": "my-sdxl" })` 或 `pull_from_r2({ "paths": ["checkpoints/my-model.safetensors"] })` 即可在当前 Pod 加载模型，并用 `get_generation_result` 确认完成。

1. 把你自己的 `*.json` 放到 `presets/profiles/` 或 `presets/workflows/`（文件名即 R2 中的 `<name>`，会校验 JSON 合法性和 256 KiB 限制）。
2. 运行：

   ```bash
   python3 scripts/sync_presets_to_r2.py
   ```

   已存在的对象会被跳过；需要更新既有预设时加 `--overwrite`。
3. 调 `list_workflows` 确认新预设出现；然后：
   - 启动 Pod 时传 `profile: "<你的 profile 名>"`；
   - 提交生成时传 `workflow: "<你的工作流名>"`。
4. 或者你也可以直接在 Cloudflare R2 控制台上传/编辑对象，只要 key 分别是 `profiles/<name>.json` 和 `workflows/<name>.json` 即可。

### 5.6 用 `sync_to_r2` 保存 Pod 内新增内容

如果你在运行中的 Pod 里通过 ComfyUI WebUI 保存了工作流，或手动把模型放进了容器盘，可以调用 `sync_to_r2()`：

- 上传本地 `/opt/ComfyUI/models/` → R2 `models/`；
- 上传本地 `/opt/ComfyUI/workflows/` → R2 `workflows/`；
- 上传本地 `/opt/ComfyUI/user/default/workflows/` → R2 `workflows/webui/`。

返回 `job_id`，同样用 `get_generation_result` 轮询；完成后会包含 `synced_objects`。它会根据文件大小/修改时间/inode 基线跳过未变化文件。注意 `workflows/webui/` 中的文件是 ComfyUI WebUI 格式，不会作为 `submit_generation` 的 API 模板直接列出。

---

## 6. 安全与费用控制建议

### 安全

- **Bearer Token 保护**：所有 `/mcp` 请求必须带 `Authorization: Bearer <MCP_AUTH_TOKEN>`；代码使用 SHA-256 哈希 + 时序安全比较。不要把 Token 放进 URL 查询参数，不要提交到 Git；怀疑泄露时用 `npx wrangler secret put MCP_AUTH_TOKEN` 轮换，并同步更新客户端配置。
- **R2 最小权限隔离**：桶保持私有；为 `comfyui-assets` 创建单桶 `Object Read & Write` Token，不和 Obsidian 等其他桶共用。建议本地脚本和 Worker 使用不同 Token，便于单独撤销/轮换。
- **Origin 白名单**：浏览器/网页端客户端如果跨域调用，务必只把可信来源填入 `MCP_ALLOWED_ORIGINS`；不需要网页端访问时留空即可。
- **WebUI 密码**：`COMFY_WEBUI_PASSWORD` 需为 16–72 个无空格可打印 ASCII 字符；WebUI 通过 Caddy Basic Auth 保护（用户名 `comfy`），不会通过 MCP 返回密码。不要把密码写进提示词或日志。
- **请求大小限制**：MCP JSON 请求体上限 288 KiB，工作流补丁后上限 256 KiB；不要把大文件/大工作流塞进 `workflow_json`，模型和成品走 R2。
- **Pod 隔离**：sidecar 端口 8189 使用每个 Pod 随机生成的 `COMFY_BRIDGE_TOKEN`（由 Worker 创建时注入）；ComfyUI 本身只监听容器回环地址，通过 Caddy 8188 暴露基本认证代理。
- **Git 卫生**：`.env`、`.dev.vars` 已被 `.gitignore` 忽略；`.env.example` 和 `.dev.vars.example` 只包含占位符，不要填入真实密钥后提交。

### 费用控制

- **R2 生命周期自动清理 `outputs/`**：在 Cloudflare 控制台进入 R2 → `comfyui-assets` → Settings → **Object lifecycle rules**，添加规则：
  - 前缀：`outputs/`
  - 动作：在 N 天后删除对象（例如 1 天或 7 天，按你是否需要保留成品决定）
  - 注意预签名链接本身 24 小时过期，删除对象后链接也会失效；如果希望保留生成历史，不要把 `outputs/` 设得过短。
  - 不要给 `models/`、`profiles/`、`workflows/` 配置自动删除规则，否则后续 Pod 启动会缺少模型/预设。
  - 可选：`jobs/` 也可以按更长周期清理，但清理后将无法再查询历史任务元数据。
- **Cloudflare 预算提醒**：在 Cloudflare 控制台的 Billing / Budgets 中设置预算提醒（例如 $5 或更低），避免 R2 超额操作或流量产生意外账单。R2 免费额度通常包含前 10 GB 存储、一定的操作次数，且出站流量 $0；具体免费额度以 Cloudflare 官网当前价格页为准。
- **RunPod 闲置自动销毁**：默认无任务 15 分钟后自毁；可通过 `IDLE_TIMEOUT_MINUTES` 全局调整，或每次 `start_comfyui` 传 `idle_timeout_minutes`。任务完成后可主动调用 `stop_comfyui`，无需等待超时。记得在 RunPod 保留一定余额并开启余额提醒，余额耗尽会导致 Pod 异常中止。
- **不要滥用 `force_new`**：`force_new: true` 会终止并替换当前 Pod，旧 Pod 的本地未同步内容会丢失（已上传 R2 的成品不受影响）。
- **容器盘大小**：默认 100 GB，只按实际需要的模型和视频临时文件大小调整；它是临时盘，不产生 R2 存储费用，但 Pod 运行期间仍按配置计费。

---

## 7. 开源分享说明（让别人用自己的账号独立部署）

本仓库不包含任何真实密钥或账号配置；所有凭据都由部署者各自提供。别人克隆/ fork 后可以完全独立地使用自己的 Cloudflare 和 RunPod 账号部署，互不影响：

1. **各自准备账号与凭据**：
   - 自己的 Cloudflare 账号，自建 R2 桶 `comfyui-assets`，创建只授权该桶的 R2 API Token；
   - 自己的 RunPod 账号并充值，创建自己的 `RUNPOD_API_KEY`（可选独立 `RUNPOD_TERMINATION_API_KEY`）；
   - 生成自己的 `MCP_AUTH_TOKEN`、`COMFY_WEBUI_PASSWORD`。
2. **各自构建 Pod 镜像**：在自己的 GitHub 仓库运行 `Build and publish pod image` 工作流（或推 `v*` tag），得到 `ghcr.io/<自己的 GitHub 用户名或组织>/<仓库名>-pod`；设置包为 Public，并填入自己的 `RUNPOD_CONTAINER_IMAGE`。
3. **各自配置并测试本地 R2**：复制 `.env.example` 为 `.env`，填入自己的 R2 信息；安装 `boto3` 后运行 `python3 scripts/test_r2.py` 和 `python3 scripts/sync_presets_to_r2.py`，把自己的预设传到自己的桶里。
4. **各自部署自己的 Worker**：在本地执行 `npm install`、`npx wrangler login`（登录自己的 Cloudflare 账号），用 `npx wrangler secret put ...` 配置自己的全部 Secrets，最后 `npm run deploy`。
   - 如果需要修改 Worker 名称或桶名：
     - Worker 名称：修改 `wrangler.jsonc` 的 `name`；
     - 桶名：同时修改 `wrangler.jsonc` 的 `r2_buckets[0].bucket_name`、`vars.R2_BUCKET_NAME`，以及本地 `.env` 的 `R2_BUCKET_NAME`。
5. **各自接入 MCP 客户端**：使用自己部署得到的 `https://<自己 Worker 域名>/mcp` 和 `Authorization: Bearer <自己的 MCP_AUTH_TOKEN>`。

这样每个部署者只使用自己的 Cloudflare 免费/付费额度和 RunPod 余额，不会共享密钥或账单；仓库中的 `presets/` 可以按需替换成自己的模型清单和工作流模板。记得不要把自己的 `.env`、`.dev.vars` 或任何真实 Token 提交到公开仓库。

---

## 常见问题速查

| 现象 | 可能原因与处理 |
|---|---|
| `Authorization` 返回 401 | 请求头不是 `Bearer <MCP_AUTH_TOKEN>`，或 Worker secret 未设置/填错；重新 `npx wrangler secret put MCP_AUTH_TOKEN` 并检查客户端 Header。 |
| 浏览器客户端返回 403 `Forbidden origin` | 请求带了跨域 `Origin`；把客户端来源加入 `MCP_ALLOWED_ORIGINS`（逗号分隔）并重新部署/更新 secret。 |
| `start_comfyui` 报 `Set RUNPOD_CONTAINER_IMAGE ...` | 未配置 `RUNPOD_CONTAINER_IMAGE`，填入第 3 步得到的 GHCR 镜像地址。 |
| `No requested GPU has available Secure Cloud capacity.` | 当前候选 GPU 都没容量；稍后重试，或在 `start_comfyui.gpu_preference` / `RUNPOD_GPU_PREFERENCE` 中加入其他 GPU 型号。 |
| Pod 一直停在 `booting` | 镜像拉取慢或 RunPod 节点启动中；可查看 RunPod 容器日志。若镜像私有，RunPod 无法拉取，请把 GHCR 包设为 Public。 |
| `get_status` 出现 `bootstrap_error` | Pod 启动失败，常见原因是 profile 中非 optional 模型在 R2 缺失，或 `COMFY_WEBUI_PASSWORD` 格式不合法。修正后 `stop_comfyui` 再重新 `start_comfyui`。 |
| `submit_generation` 报工作流参数错误 | `workflow` 和 `workflow_json` 必须二选一；传入的参数必须在模板的 `defaults` 或 `{{占位符}}`/`parameters` 中声明；检查参数名拼写和范围。 |
| 下载 `download_url` 返回 404/过期 | 预签名链接只有 24 小时有效；R2 生命周期规则可能已删除 `outputs/` 对象。重新调用 `get_generation_result` 可生成新链接（前提是对象仍存在）。 |
| `scripts/test_r2.py` 报 R2 list failed | 检查 `.env` 的 endpoint 格式、桶名、Access Key/Secret，以及 Token 是否只授权了该桶且具备读取权限。 |
| 本地预设上传后 `list_workflows` 看不到 | 确认脚本输出为 `Uploaded ...`，或者 R2 中 key 是否为 `workflows/<name>.json`、`profiles/<name>.json`；确认 Worker 和脚本使用的是同一个桶。 |
