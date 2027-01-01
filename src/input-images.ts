import { z } from "zod";

export const MAX_UPLOAD_IMAGE_BYTES = 20 * 1024 ** 2;
export const MAX_STAGED_IMAGE_BYTES = 25 * 1024 ** 2;
export const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_UPLOAD_IMAGE_BYTES / 3);
const MAX_URL_LENGTH = 4096;

const types = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
} as const;
type ImageType = typeof types[keyof typeof types];

function extensionType(name: string): ImageType | undefined {
  const extension = /\.([a-z]+)$/i.exec(name)?.[1].toLowerCase();
  return extension && Object.hasOwn(types, extension) ? types[extension as keyof typeof types] : undefined;
}

export const inputImagesSchema = z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
  z.string().min(1).max(MAX_URL_LENGTH)).refine((images) => Object.keys(images).length <= 4,
  "Provide at most four input images.").optional();

export const uploadImageSchema = z.object({
  filename: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\.(?:png|jpe?g|webp)$/i),
  source_url: z.string().min(1).max(MAX_URL_LENGTH).optional(),
  base64_data: z.string().min(1).max(MAX_BASE64_LENGTH).optional(),
  content_type: z.enum(["image/png", "image/jpeg", "image/webp"]).optional(),
});

export function imageKey(source: string) {
  const key = source.startsWith("r2://") ? source.slice(5) : source;
  const [prefix, ...parts] = key.split("/");
  if ((prefix !== "inputs" && prefix !== "outputs") || !parts.length || key.length > 700 ||
    parts.some((part) => !/^[a-zA-Z0-9_-][a-zA-Z0-9_. -]{0,239}$/.test(part)) ||
    !extensionType(parts.at(-1)!)) {
    throw new Error("Use a safe PNG, JPEG, or WebP key under inputs/ or outputs/.");
  }
  return key;
}

function parsePublicUrl(value: string) {
  const url = URL.parse(value);
  // WHATWG normalizes unusual numeric IPv4 spellings before this test.
  if (!url || value.length > MAX_URL_LENGTH || !/^https:\/\//i.test(value) ||
    /[^\x21-\x7e]|\\/.test(value) || url.protocol !== "https:" || url.port ||
    url.username || url.password || url.hash ||
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(url.hostname) ||
    /\.(?:localhost|local|internal|lan|test|invalid|onion|home\.arpa)$/.test(url.hostname)) {
    throw new Error("Image URL must use a public HTTPS hostname on port 443 without credentials or fragments.");
  }
  return url;
}

function isPublicAddress(value: string, type: number) {
  if (type === 1) {
    if (!/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) return false;
    const [a, b, c, d] = value.split(".").map(Number);
    return Math.max(a, b, c, d) <= 255 &&
      !(a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 ||
          (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
        (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113));
  }
  const host = URL.parse(`https://[${value}]/`)?.hostname;
  if (!host) return false;
  const [first, second] = host.slice(1, -1).split(":").map((part) => parseInt(part || "0", 16));
  return first >= 0x2000 && first < 0x4000 && first !== 0x2002 && first !== 0x3fff &&
    !(first === 0x2001 && (second < 0x200 || second === 0xdb8));
}

export async function publicImageUrl(value: string, signal = AbortSignal.timeout(5_000)) {
  const url = parsePublicUrl(value);
  const records = await Promise.all([1, 28].map(async (type) => {
    try {
      const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${url.hostname}&type=${type}`, {
        headers: { Accept: "application/dns-json" }, redirect: "manual", signal,
      });
      if (!response.ok) throw new Error();
      const result = await response.json() as { Status: number; Answer?: { type: number; data: string }[] };
      if (result.Status !== 0 || result.Answer?.some((record) =>
        ![1, 5, 28].includes(record.type) || typeof record.data !== "string")) throw new Error();
      return result.Answer?.filter((record) => record.type !== 5) ?? [];
    } catch {
      throw new Error("Image hostname could not be resolved.");
    }
  }));
  const addresses = records.flat();
  if (!addresses.length || addresses.some(({ type, data }) => !isPublicAddress(data, type))) {
    throw new Error("Image hostname must resolve only to public internet addresses.");
  }
  return url.href;
}

function detectedType(data: Uint8Array): ImageType | undefined {
  const starts = (signature: number[], offset = 0) =>
    signature.every((byte, index) => data[offset + index] === byte);
  if (starts([137, 80, 78, 71, 13, 10, 26, 10])) return "image/png";
  if (starts([255, 216, 255])) return "image/jpeg";
  if (starts([82, 73, 70, 70]) && starts([87, 69, 66, 80], 8)) return "image/webp";
}

function decodeBase64(value: string) {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const size = value.length / 4 * 3 - padding;
  if (size > MAX_UPLOAD_IMAGE_BYTES) throw new Error("Input image exceeds 20 MiB.");
  if (value.length % 4 || /[^a-zA-Z0-9+/]/.test(value.slice(0, value.length - padding))) {
    throw new Error("Provide valid base64 data without a data URL prefix.");
  }
  const bytes = new Uint8Array(size);
  // Decode aligned chunks to keep temporary strings small.
  const chunkLength = 64 * 1024;
  for (let offset = 0; offset < value.length; offset += chunkLength) {
    const chunk = atob(value.slice(offset, offset + chunkLength));
    const start = offset / 4 * 3;
    for (let i = 0; i < chunk.length; i++) bytes[start + i] = chunk.charCodeAt(i);
  }
  return bytes;
}

async function fetchImage(source: string, contentType: ImageType) {
  const signal = AbortSignal.timeout(25_000);
  // Cloudflare checks the actual destination IP when deployed. Check DNS and redirects here too.
  const redirects = new Set([301, 302, 303, 307, 308]);
  for (let count = 0; count <= 4; count++) {
    const url = await publicImageUrl(source, signal);
    let response: Response;
    try {
      response = await fetch(url, { redirect: "manual", signal });
    } catch {
      throw new Error("Image download failed.");
    }
    if (redirects.has(response.status)) {
      await response.body?.cancel().catch(() => {});
      const location = response.headers.get("Location");
      const target = location && URL.parse(location, url);
      if (!target) throw new Error("Image server returned an invalid redirect.");
      source = target.href;
      continue;
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Image server returned no data.");
    try {
      if (response.status !== 200) throw new Error(`Image download returned HTTP ${response.status}.`);
      if (response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== contentType) {
        throw new Error("Image response Content-Type must match the filename extension.");
      }
      const length = response.headers.get("Content-Length");
      if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_UPLOAD_IMAGE_BYTES)) {
        throw new Error("Input image exceeds 20 MiB or has an invalid Content-Length.");
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const chunk = await reader.read().catch(() => { throw new Error("Image download was incomplete."); });
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > MAX_UPLOAD_IMAGE_BYTES) throw new Error("Input image exceeds 20 MiB.");
        chunks.push(chunk.value);
      }
      const encoding = response.headers.get("Content-Encoding")?.toLowerCase();
      if (!size || (length !== null && (!encoding || encoding === "identity") && size !== Number(length))) {
        throw new Error("Image download was empty or incomplete.");
      }
      const data = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        data.set(chunk, offset);
        offset += chunk.length;
      }
      return data;
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  throw new Error("Image download exceeded the redirect limit.");
}

export async function readUploadImage(input: z.infer<typeof uploadImageSchema>) {
  const { filename, source_url, base64_data, content_type } = input;
  if ((source_url === undefined) === (base64_data === undefined)) {
    throw new Error("Provide exactly one of source_url or base64_data.");
  }
  const expectedType = extensionType(filename)!;
  if ((base64_data !== undefined && content_type === undefined) ||
    (content_type !== undefined && content_type !== expectedType)) {
    throw new Error("Provide a content_type matching the filename extension for base64 uploads.");
  }
  const data = source_url === undefined ? decodeBase64(base64_data!) : await fetchImage(source_url, expectedType);
  if (detectedType(data) !== expectedType) throw new Error("Image signature does not match the filename extension.");
  return { data, contentType: expectedType };
}
