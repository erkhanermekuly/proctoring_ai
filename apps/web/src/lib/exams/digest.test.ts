import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { digestHex, sha256HexSync } from "./digest";

const encoder = new TextEncoder();

describe("sha256HexSync", () => {
  it("matches the FIPS 180-4 test vectors", () => {
    expect(sha256HexSync(encoder.encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256HexSync(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });

  it("agrees with Node for multi-block inputs", () => {
    const data = new Uint8Array(200_003).map((_, index) => (index * 31) % 251);
    expect(sha256HexSync(data)).toBe(createHash("sha256").update(data).digest("hex"));
  });
});

describe("digestHex", () => {
  it("hashes blobs", async () => {
    const blob = new Blob([encoder.encode("проверка")]);
    expect(await digestHex(blob)).toBe(createHash("sha256").update("проверка").digest("hex"));
  });
});
