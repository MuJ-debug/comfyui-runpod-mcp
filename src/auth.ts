const encoder = new TextEncoder();

export async function authorized(header: string | null, secret: string | undefined) {
  const token = header?.match(/^Bearer ([^\s,]+)$/i)?.[1];
  if (!token || !secret) return false;
  const [received, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(token)),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  const subtle: SubtleCrypto & {
    timingSafeEqual?(left: BufferSource, right: BufferSource): boolean;
  } = crypto.subtle;
  if (subtle.timingSafeEqual) return subtle.timingSafeEqual(received, expected);

  // The Worker uses the native method. This fixed-length fallback supports other Web Crypto hosts.
  const left = new Uint8Array(received);
  const right = new Uint8Array(expected);
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index] ^ right[index];
  return difference === 0;
}
