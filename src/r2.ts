// The slice of the native R2 binding used by this Worker.
export interface Bucket {
  get(key: string): Promise<{
    size: number;
    etag: string;
    json(): Promise<unknown>;
  } | null>;
  head(key: string): Promise<{ size: number } | null>;
  put(key: string, value: string | Uint8Array, options?: {
    onlyIf?: Headers;
    httpMetadata?: { contentType: string };
  }): Promise<{ etag: string } | null>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; cursor?: string; limit: number }): Promise<{
    objects: { key: string; size: number; uploaded: Date }[];
  } & ({ truncated: true; cursor: string } | { truncated: false })>;
}

export interface R2Config {
  R2_ENDPOINT: string;
  R2_BUCKET_NAME: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
}

export const MAX_WORKFLOW_BYTES = 256 * 1024;
const encoder = new TextEncoder();
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g,
  (character) => "%" + character.charCodeAt(0).toString(16).toUpperCase());
const hex = (buffer: ArrayBuffer) => Array.from(new Uint8Array(buffer),
  (byte) => byte.toString(16).padStart(2, "0")).join("");

async function hmac(rawKey: BufferSource, data: string) {
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", key, encoder.encode(data));
}

export function makePresigner(config: R2Config, now = new Date()) {
  const endpoint = new URL(config.R2_ENDPOINT);
  if (endpoint.protocol !== "https:" || endpoint.pathname !== "/" || endpoint.port ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
    !/^[a-f0-9]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/.test(endpoint.hostname) ||
    !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.R2_BUCKET_NAME) ||
    !config.R2_ACCESS_KEY_ID || !config.R2_SECRET_ACCESS_KEY) {
    throw new Error("Configure a valid R2 S3 endpoint, bucket name, and access credentials.");
  }
  const timestamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = timestamp.slice(0, 8);
  const scope = `${date}/auto/s3/aws4_request`;
  let signingKey: Promise<ArrayBuffer> | undefined;

  return async (method: "GET" | "PUT", key: string, expires = 86_400) => {
    const segments = key.split("/");
    if (segments.some((segment) => !segment || segment === "." || segment === "..") ||
      !Number.isInteger(expires) || expires < 1 || expires > 604_800) {
      throw new Error("Invalid R2 object key or presigned URL expiry.");
    }
    const path = "/" + [config.R2_BUCKET_NAME, ...segments].map(encode).join("/");
    const query = [
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
      ["X-Amz-Credential", `${config.R2_ACCESS_KEY_ID}/${scope}`],
      ["X-Amz-Date", timestamp],
      ["X-Amz-Expires", String(expires)],
      ["X-Amz-SignedHeaders", "host"],
    ].map(([name, value]) => `${name}=${encode(value)}`).join("&");
    const canonical = `${method}\n${path}\n${query}\nhost:${endpoint.host}\n\nhost\nUNSIGNED-PAYLOAD`;
    const hash = await crypto.subtle.digest("SHA-256", encoder.encode(canonical));
    const stringToSign = `AWS4-HMAC-SHA256\n${timestamp}\n${scope}\n${hex(hash)}`;
    signingKey ??= hmac(encoder.encode("AWS4" + config.R2_SECRET_ACCESS_KEY), date)
      .then((key) => hmac(key, "auto"))
      .then((key) => hmac(key, "s3"))
      .then((key) => hmac(key, "aws4_request"));
    const signature = hex(await hmac(await signingKey, stringToSign));
    return `${endpoint.origin}${path}?${query}&X-Amz-Signature=${signature}`;
  };
}

export async function readJson(bucket: Bucket, key: string, maxBytes = MAX_WORKFLOW_BYTES) {
  const object = await bucket.get(key);
  if (!object) return null;
  if (object.size > maxBytes) throw new Error(`R2 metadata object is too large: ${key}`);
  return { value: await object.json(), etag: object.etag };
}

export function putJson(bucket: Bucket, key: string, value: unknown, onlyIf?: Headers) {
  return bucket.put(key, JSON.stringify(value), {
    onlyIf,
    httpMetadata: { contentType: "application/json" },
  });
}
