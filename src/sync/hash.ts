import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

export function sha256Hex(data: Uint8Array | ArrayBuffer): string {
  return bytesToHex(sha256(data instanceof Uint8Array ? data : new Uint8Array(data)));
}

export function sha256Utf8(text: string): string {
  return bytesToHex(sha256(utf8ToBytes(text)));
}
