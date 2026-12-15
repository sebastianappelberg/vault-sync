import { diff3Merge } from "node-diff3";
import type { SHA } from "./types";

const encoder = new TextEncoder();

export async function blobSha(bytes: Uint8Array): Promise<SHA> {
  const header = encoder.encode(`blob ${bytes.length}\0`);
  const input = new Uint8Array(header.length + bytes.length);
  input.set(header);
  input.set(bytes, header.length);
  const digest = await crypto.subtle.digest("SHA-1", input);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}

export function same(a: Uint8Array | null, b: Uint8Array | null): boolean {
  return a === b || !!a && !!b && a.length === b.length && a.every((byte, i) => byte === b[i]);
}

// Keep terminators on individual lines so CRLF and a missing final newline survive.
function lines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function merge(path: string, local: Uint8Array, base: Uint8Array, remote: Uint8Array): Uint8Array | null {
  if (!/\.(md|txt|canvas|base|json|css|csv|svg|ya?ml|html|xml|tsv|markdown)$/i.test(path)) return null;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const decode = (bytes: Uint8Array) => {
      const text = decoder.decode(bytes);
      return { bom: text.startsWith("\uFEFF"), lines: lines(text.replace(/^\uFEFF/, "")) };
    };
    const a = decode(local), o = decode(base), b = decode(remote);
    const bom = a.bom === o.bom ? b.bom : a.bom;
    const output: string[] = [];
    for (const region of diff3Merge(a.lines, o.lines, b.lines)) {
      if (region.conflict) return null;
      output.push(...region.ok);
    }
    const text = output.join("");
    if (/\.(json|canvas)$/i.test(path)) JSON.parse(text);
    return encoder.encode((bom ? "\uFEFF" : "") + text);
  } catch {
    return null;
  }
}
