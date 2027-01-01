ARG TORCH_IMAGE=pytorch/pytorch:2.8.0-cuda12.8-cudnn9-runtime
FROM caddy:2.11.7-alpine AS proxy
FROM ${TORCH_IMAGE}

ARG COMFYUI_REF=v0.36.0
ENV COMFYUI_REF=${COMFYUI_REF} COMFY_DIR=/opt/ComfyUI PYTHONUNBUFFERED=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    apache2-utils ca-certificates curl ffmpeg git libgl1 libglib2.0-0 tini util-linux \
    && rm -rf /var/lib/apt/lists/*
COPY --from=proxy /usr/bin/caddy /usr/local/bin/caddy
COPY pod/bootstrap.sh pod/Caddyfile pod/requirements.txt pod/sidecar.py pod/storage.py pod/model_download.py pod/input_images.py /opt/comfy-bridge/
COPY presets/profiles/ /opt/comfy-bridge/profiles/
RUN bash /opt/comfy-bridge/bootstrap.sh --install \
    && python3 -m pip check \
    && s5cmd version && caddy version \
    && python3 -m py_compile /opt/comfy-bridge/*.py
WORKDIR /opt/ComfyUI
EXPOSE 8188 8189
ENTRYPOINT ["/usr/bin/tini", "--", "/bin/bash", "/opt/comfy-bridge/bootstrap.sh"]
