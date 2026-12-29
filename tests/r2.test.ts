import { describe, expect, it } from "vitest";
import { makePresigner } from "../src/r2";

const config = {
  R2_ENDPOINT: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  R2_BUCKET_NAME: "test-bucket",
  R2_ACCESS_KEY_ID: "test/key",
  R2_SECRET_ACCESS_KEY: "test-secret",
};
const now = new Date("2026-01-02T03:04:05Z");
const key = "outputs/猫 + !'()*.png";

describe("R2 SigV4 presigning", () => {
  // Signatures computed independently from the canonical request using Python hashlib and hmac.
  it.each([
    ["GET", "d1644c401bf2912ae1609be73ece64ac5953dae4f1abcc802712afe574938d1e"],
    ["PUT", "31dd408781eb15c2c470c220e2a51a4adaa3653c4c25c556f3bce3422c82b383"],
  ] as const)("signs %s with the encoded path and method-specific signature", async (method, signature) => {
    const sign = makePresigner(config, now);
    const result = await sign(method, key, 900);
    const url = new URL(result);

    expect(url.origin).toBe(config.R2_ENDPOINT);
    expect(url.pathname).toBe("/test-bucket/outputs/%E7%8C%AB%20%2B%20%21%27%28%29%2A.png");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      "X-Amz-Credential": "test/key/20260102/auto/s3/aws4_request",
      "X-Amz-Date": "20260102T030405Z",
      "X-Amz-Expires": "900",
      "X-Amz-SignedHeaders": "host",
      "X-Amz-Signature": signature,
    });
    expect(url.search).toContain("test%2Fkey%2F20260102%2Fauto%2Fs3%2Faws4_request");
    expect(await sign(method, key, 900)).toBe(result);
    expect(await makePresigner(config, now)(method, key, 900)).toBe(result);
    expect(new URL(await sign(method, key, 901)).searchParams.get("X-Amz-Signature")).not.toBe(signature);
  });

  it("defaults to one day and accepts both expiry boundaries", async () => {
    const sign = makePresigner(config, now);
    expect(new URL(await sign("GET", key)).searchParams.get("X-Amz-Expires")).toBe("86400");
    for (const expires of [1, 604_800]) {
      expect(new URL(await sign("PUT", key, expires)).searchParams.get("X-Amz-Expires")).toBe(String(expires));
    }
  });

  it.each([0, -1, 604_801, 1.5, NaN, Infinity])("rejects an invalid expiry (%s)", async (expires) => {
    await expect(makePresigner(config, now)("GET", key, expires)).rejects.toThrow(/expiry/);
  });

  it.each(["", "/absolute", "double//slash", "a/../b", "a/./b", "a/"])(
    "rejects invalid key segments (%s)", async (invalidKey) => {
      await expect(makePresigner(config, now)("PUT", invalidKey)).rejects.toThrow(/object key/);
    },
  );

  it("encodes literal percent escapes and rejects invalid bucket names or endpoints", async () => {
    const url = new URL(await makePresigner(config, now)("GET", "outputs/%2E%2E/a?#.png"));
    expect(url.pathname).toBe("/test-bucket/outputs/%252E%252E/a%3F%23.png");
    expect(() => makePresigner({ ...config, R2_BUCKET_NAME: "bad/bucket" }, now)).toThrow(/bucket name/);
    expect(() => makePresigner({ ...config, R2_ENDPOINT: config.R2_ENDPOINT + "/unexpected" }, now))
      .toThrow(/endpoint/);
  });
});
