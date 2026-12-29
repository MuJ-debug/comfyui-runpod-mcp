import { afterEach, describe, expect, it, vi } from "vitest";
import { authorized } from "../src/auth";

const secret = "bridge-test-secret";

afterEach(() => vi.unstubAllGlobals());

describe("Bearer authorization", () => {
  it.each([null, "", "Basic abc", "Bearer", "Bearer  abc", "Bearer abc def", "Bearer a,b"])(
    "rejects a missing or malformed header (%s)",
    async (header) => {
      expect(await authorized(header, secret)).toBe(false);
    },
  );

  it("fails closed if the configured secret is absent", async () => {
    expect(await authorized(`Bearer ${secret}`, undefined)).toBe(false);
    expect(await authorized(`Bearer ${secret}`, "")).toBe(false);
  });

  it("checks valid and incorrect tokens with the Web Crypto fallback", async () => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    vi.stubGlobal("crypto", { subtle: { digest } });

    expect(await authorized(`bEaReR ${secret}`, secret)).toBe(true);
    expect(await authorized("Bearer short", secret)).toBe(false);
    expect(await authorized("Bearer bridge-test-secreT", secret)).toBe(false);
  });

  it("compares fixed-length SHA-256 digests through the native timing-safe method when available", async () => {
    const digest = vi.fn(crypto.subtle.digest.bind(crypto.subtle));
    const timingSafeEqual = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal("crypto", { subtle: { digest, timingSafeEqual } });

    expect(await authorized("Bearer wrong", secret)).toBe(false);
    expect(await authorized(`Bearer ${secret}`, secret)).toBe(true);
    expect(digest.mock.calls.map(([algorithm]) => algorithm)).toEqual(Array(4).fill("SHA-256"));
    const [received, expected] = timingSafeEqual.mock.calls[0]!;
    expect(received).toBeInstanceOf(ArrayBuffer);
    expect(expected).toBeInstanceOf(ArrayBuffer);
    expect(received.byteLength).toBe(32);
    expect(expected.byteLength).toBe(32);
    expect(new Uint8Array(received)).not.toEqual(new Uint8Array(expected));
    expect(timingSafeEqual).toHaveBeenCalledTimes(2);
    expect(timingSafeEqual.mock.calls[1]![0]).toEqual(timingSafeEqual.mock.calls[1]![1]);
  });
});
