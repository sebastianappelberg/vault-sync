import { describe, expect, it } from "vitest";
import { bytesEqual, sha256Hex } from "../src/diagnostics/bytes";
import { sha256Hex as syncSha256Hex, sha256Utf8 } from "../src/sync/hash";

describe("bytes", () => {
  it("computes SHA-256", async () => {
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("compares bytes", () => {
    const sameRef = new Uint8Array([4, 5]);
    const padded = new Uint8Array([0, 1, 2, 9]);
    expect(bytesEqual(sameRef, sameRef)).toBe(true);
    expect(bytesEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
    expect(bytesEqual(padded.subarray(1, 3), new Uint8Array([1, 2]))).toBe(true);
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(bytesEqual(new Uint8Array([1]), new Uint8Array([1, 2]))).toBe(false);
  });

  it("computes synchronous SHA-256 for bytes, ArrayBuffer, subarrays and UTF-8 text", () => {
    const abcHex = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const abc = new TextEncoder().encode("abc");
    const padded = new Uint8Array([0xff, ...abc, 0xee]);
    expect(syncSha256Hex(abc)).toBe(abcHex);
    expect(syncSha256Hex(abc.slice().buffer)).toBe(abcHex);
    expect(syncSha256Hex(padded.subarray(1, 4))).toBe(abcHex);
    expect(sha256Utf8("abc")).toBe(abcHex);
    expect(sha256Utf8("é")).toBe(syncSha256Hex(new TextEncoder().encode("é")));
  });
});
