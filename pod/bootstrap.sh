#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

runtime_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
export COMFY_DIR="${COMFY_DIR:-/opt/ComfyUI}"
export COMFY_STATE_DIR="${COMFY_STATE_DIR:-/tmp/comfy-bridge}"
export BOOTSTRAP_STATE_FILE="${BOOTSTRAP_STATE_FILE:-/tmp/bootstrap_state.json}"
COMFYUI_REF="${COMFYUI_REF:-v0.36.0}"

install_s5cmd() (
  set -euo pipefail
  command -v s5cmd >/dev/null && exit 0
  local version="2.3.0" archive directory url
  case "$(uname -m)" in
    x86_64) archive="s5cmd_${version}_Linux-64bit.tar.gz" ;;
    aarch64) archive="s5cmd_${version}_Linux-arm64.tar.gz" ;;
    *) echo "Unsupported architecture for s5cmd." >&2; exit 1 ;;
  esac
  directory="$(mktemp -d)"
  trap 'rm -rf -- "$directory"' EXIT
  cd "$directory"
  url="https://github.com/peak/s5cmd/releases/download/v${version}"
  curl -fsSLo "$archive" --retry 3 --max-time 120 "$url/$archive"
  curl -fsSLo checksums.txt --retry 3 --max-time 60 "$url/s5cmd_checksums.txt"
  awk -v archive="$archive" '$2 == archive { print; found=1 } END { if (!found) exit 1 }' checksums.txt | sha256sum -c -
  tar -xzf "$archive" s5cmd
  install -m 0755 s5cmd /usr/local/bin/s5cmd
)

cache_dwpose_weight() (
  local cache="$1" repo="$2" revision="$3" filename="$4" checksum="$5" target temporary
  target="$cache/$repo/$filename"
  mkdir -p "$(dirname -- "$target")"
  if [[ -f "$target" ]] && printf '%s  %s\n' "$checksum" "$target" | sha256sum -c --status; then
    exit 0
  fi
  temporary="$(mktemp "${target}.part.XXXXXX")"
  trap 'rm -f -- "$temporary"' EXIT
  curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --retry-max-time 600 \
    --connect-timeout 15 --max-time 300 -o "$temporary" "https://huggingface.co/$repo/resolve/$revision/$filename"
  printf '%s  %s\n' "$checksum" "$temporary" | sha256sum -c -
  mv -f -- "$temporary" "$target"
)

install_comfyui() (
  if [[ ! -f "$COMFY_DIR/main.py" ]]; then
    timeout 600 git clone --depth 1 --branch "$COMFYUI_REF" https://github.com/Comfy-Org/ComfyUI.git "$COMFY_DIR"
  fi
  local custom_nodes="$COMFY_DIR/custom_nodes"
  mkdir -p "$custom_nodes" "$COMFY_DIR/models/ultralytics/"{bbox,segm} "$COMFY_DIR/models/"{sams,model_patches}
  # The Impact installers honor this marker. The Pod syncs model weights from R2.
  touch "$custom_nodes/skip_download_model"

  if [[ ! -d "$custom_nodes/ComfyUI-Impact-Pack" ]]; then
    timeout 600 git clone --depth 1 --branch Main https://github.com/ltdrdata/ComfyUI-Impact-Pack.git "$custom_nodes/ComfyUI-Impact-Pack"
  fi
  if [[ ! -d "$custom_nodes/ComfyUI-Impact-Subpack" ]]; then
    timeout 600 git clone --depth 1 --branch main https://github.com/ltdrdata/ComfyUI-Impact-Subpack.git "$custom_nodes/ComfyUI-Impact-Subpack"
  fi
  if [[ ! -d "$custom_nodes/ComfyUI-Detail-Daemon" ]]; then
    timeout 600 git clone --depth 1 --branch main https://github.com/Jonseed/ComfyUI-Detail-Daemon.git "$custom_nodes/ComfyUI-Detail-Daemon"
  fi
  if [[ ! -d "$custom_nodes/ComfyUI_UltimateSDUpscale" ]]; then
    timeout 600 git clone --depth 1 --recursive https://github.com/ssitu/ComfyUI_UltimateSDUpscale.git "$custom_nodes/ComfyUI_UltimateSDUpscale"
  fi
  if [[ ! -d "$custom_nodes/comfyui_controlnet_aux" ]]; then
    timeout 600 git clone --depth 1 --branch main https://github.com/Fannovel16/comfyui_controlnet_aux.git "$custom_nodes/comfyui_controlnet_aux"
  fi

  local scratch constraints pack
  scratch="$(mktemp -d)"
  constraints="$scratch/constraints.txt"
  trap 'rm -rf -- "$scratch"' EXIT
  python3 - "$constraints" <<'PY'
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path
import sys
versions = []
for name in ("torch", "torchvision", "torchaudio"):
    try:
        versions.append(f"{name}=={version(name)}")
    except PackageNotFoundError:
        pass
Path(sys.argv[1]).write_text("\n".join(versions) + "\n")
PY
  local requirements=(-r "$COMFY_DIR/requirements.txt" -r "$runtime_dir/requirements.txt")
  if [[ -f "$COMFY_DIR/manager_requirements.txt" ]]; then
    requirements+=(-r "$COMFY_DIR/manager_requirements.txt")
  else
    requirements+=("comfyui-manager==4.2.2")
  fi
  for pack in ComfyUI-Impact-Pack ComfyUI-Impact-Subpack ComfyUI-Detail-Daemon ComfyUI_UltimateSDUpscale comfyui_controlnet_aux; do
    if [[ -f "$custom_nodes/$pack/requirements.txt" ]]; then
      # Keep the CUDA packages from the base image and a single cv2 wheel.
      # MediaPipe-specific preprocessors are optional and pull in opencv-contrib-python.
      sed -E '/^[[:space:]]*(torch|torchvision|torchaudio|opencv-python|mediapipe|ultralytics)([[:space:];<=>!~#]|$)/Id' \
        "$custom_nodes/$pack/requirements.txt" > "$scratch/$pack.txt"
      requirements+=(-r "$scratch/$pack.txt")
    fi
  done
  # This official Ultralytics distribution imports as ultralytics and depends on
  # opencv-python-headless. CPU ONNX Runtime satisfies aux's startup check.
  requirements+=("ultralytics-opencv-headless==8.4.271" "opencv-python-headless" "onnxruntime")
  timeout 1200 python3 -m pip install --no-cache-dir -c "$constraints" "${requirements[@]}"

  # DWPreprocessor uses PyTorch CUDA for these TorchScript models. Precache just
  # these two files (~337 MiB total), checked against the published SHA-256,
  # in aux's default ckpts/<repo>/<filename> layout without a second HF cache.
  local dwpose_cache="$custom_nodes/comfyui_controlnet_aux/ckpts"
  cache_dwpose_weight "$dwpose_cache" hr16/yolox-onnx main yolox_l.torchscript.pt \
    80bc14b13c260c24b3014cd42c02994bf52296ab8fa2d80a60b6afe08c93ef42
  cache_dwpose_weight "$dwpose_cache" hr16/DWPose-TorchScript-BatchSize5 359d662a9b33b73f6d0f21732baf8845f17bb4be \
    dw-ll_ucoco_384_bs5.torchscript.pt d86a0b2b59fddc0901a7076e9f59c9f8602602133ed72511c693fd11eea23d91
)

if [[ "${1:-}" == --install ]]; then
  install_s5cmd
  install_comfyui
  exit 0
fi

mkdir -p "$COMFY_STATE_DIR"
state() {
  PYTHONPATH="$runtime_dir" python3 - "$@" <<'PY'
import sys
from storage import BOOTSTRAP_STATE, write_json
status, *error = sys.argv[1:]
write_json(BOOTSTRAP_STATE, {"status": status, **({"error": error[0]} if error else {})})
PY
}

sidecar_pid="" comfy_pid="" caddy_pid=""
kill_children() {
  for pid in "$comfy_pid" "$caddy_pid" "$sidecar_pid"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  wait || true
}
trap kill_children EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

failure() {
  trap - ERR
  state stopped "$1" || true
  echo "$1" >&2
  for pid in "$comfy_pid" "$caddy_pid"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  done
  # Keep the health endpoint and the idle watchdog alive to report and terminate a failed boot.
  if [[ -n "$sidecar_pid" ]]; then wait "$sidecar_pid" || true; fi
  exit 1
}

state booting
python3 -u "$runtime_dir/sidecar.py" &
sidecar_pid=$!
trap 'failure "Pod bootstrap failed. Check the RunPod container logs."' ERR

for name in COMFY_BRIDGE_TOKEN COMFY_WEBUI_PASSWORD R2_ENDPOINT R2_BUCKET_NAME R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY; do
  if [[ -z "${!name:-}" ]]; then failure "Missing pod configuration: $name"; fi
done
command -v caddy >/dev/null
command -v htpasswd >/dev/null
install_s5cmd
if [[ ! -f "$COMFY_DIR/main.py" ]]; then install_comfyui; fi

state syncing_models
timeout "${BOOT_TIMEOUT_MINUTES:-60}m" env PYTHONPATH="$runtime_dir" python3 - "${COMFY_PROFILE:-default}" "$runtime_dir/profiles" <<'PY'
from pathlib import Path
import sys
from storage import sync_profile
sync_profile(sys.argv[1], Path(sys.argv[2]))
PY
mkdir -p "$COMFY_DIR/workflows"

state starting_comfyui
hash="$(printf '%s\n' "$COMFY_WEBUI_PASSWORD" | htpasswd -niBC 10 comfy)"
without_secrets=(env -u RUNPOD_API_KEY -u COMFY_RUNPOD_TERMINATION_KEY -u COMFY_BRIDGE_TOKEN
  -u R2_ACCESS_KEY_ID -u R2_SECRET_ACCESS_KEY -u COMFY_WEBUI_PASSWORD
  -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN)
"${without_secrets[@]}" COMFY_WEBUI_PASSWORD_HASH="${hash#comfy:}" \
  caddy run --config "$runtime_dir/Caddyfile" --adapter caddyfile &
caddy_pid=$!
unset hash

cd "$COMFY_DIR"
manager_args=()
if [[ "${COMFY_ENABLE_MANAGER:-0}" == 1 ]]; then manager_args+=(--enable-manager); fi
"${without_secrets[@]}" python3 -u main.py --listen 127.0.0.1 --port 8190 \
  --disable-auto-launch "${manager_args[@]}" &
comfy_pid=$!

wait -n "$sidecar_pid" "$comfy_pid" "$caddy_pid" || true
if ! kill -0 "$sidecar_pid" 2>/dev/null; then exit 1; fi
failure "ComfyUI or the WebUI proxy exited. Check the RunPod container logs."
