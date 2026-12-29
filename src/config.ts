import type { Bucket, R2Config } from "./r2";

export interface Env extends R2Config {
  R2_BUCKET: Bucket;
  MCP_AUTH_TOKEN?: string;
  MCP_ALLOWED_ORIGINS?: string;
  RUNPOD_API_KEY: string;
  RUNPOD_API_VERSION?: string;
  RUNPOD_TERMINATION_API_KEY?: string;
  RUNPOD_CONTAINER_IMAGE?: string;
  RUNPOD_GPU_PREFERENCE?: string;
  IDLE_TIMEOUT_MINUTES?: string;
  COMFY_WEBUI_PASSWORD: string;
}

export const podUrl = (podId: string, port: 8188 | 8189) =>
  `https://${podId}-${port}.proxy.runpod.net`;
