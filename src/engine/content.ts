import { diff3Merge, diffIndices } from "node-diff3";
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

/** One side's change: the base lines from `start` to `end` become `text`. */
interface Change {
  start: number; end: number; text: string[];
  /** Everything the change could stand for: its whole block, or every place an equal line lets it slide to. */
  from: number; to: number;
}

const even = (c: Change) => c.text.length === c.end - c.start;
const adds = (c: Change) => c.text.length > c.end - c.start;

function changes(base: string[], side: string[]): Change[] {
  const hunks = diffIndices(base, side);
  return hunks.flatMap(({ buffer1: [start, removed], buffer2Content: text }, i): Change[] => {
    const end = start + removed;
    // As many lines as before: a change line by line.
    if (removed === text.length) {
      return text.map((line, n) => ({ start: start + n, end: start + n + 1, text: [line], from: start, to: end }));
    }
    let up = 0;
    if (!removed || !text.length) {
      // Next to an equal line nobody can tell which one was added or removed. node-diff3 takes the last
      // such place, so only look upwards, and use the first.
      const moved = removed ? base.slice(start, end) : text, size = moved.length;
      const first = i ? hunks[i - 1]!.buffer1[0] + hunks[i - 1]!.buffer1[1] : 0;
      while (start - up > first && base[start - up - 1] === moved[size - 1 - up % size]) up++;
      const cut = text.length - up % size;
      if (!removed) text = [...text.slice(cut), ...text.slice(0, cut)];
    }
    return [{ start: start - up, end: end - up, text, from: start - up, to: end }];
  });
}

/** Applies both sides' changes, also to neighbouring lines, or returns null if they meet or their order is unclear. */
function combine(a: string[], o: string[], b: string[]): string[] | null {
  const ours = changes(o, a), theirs = changes(o, b), shared = new Set<Change>();
  for (const x of ours) for (const y of theirs) {
    if (x.to < y.from || y.to < x.from) continue;
    if (x.start === y.start && x.end === y.end && x.text.join("") === y.text.join("")) shared.add(y);
    // The same words side by side may be one change in two shapes, and would then be doubled.
    else if (x.text.some(line => line.trim() && y.text.includes(line))) return null;
    else if (even(x) && even(y)) {
      if (x.start === y.start) return null;
    } else if (x.from < y.to && y.from < x.to) return null;
    // Added lines have a clear place only beside a line that is still there, changed or not.
    else if ((adds(x) || adds(y)) && !even(x) && !even(y)) return null;
  }
  const output: string[][] = [];
  let at = 0;
  for (const c of [...ours, ...theirs.filter(y => !shared.has(y))].sort((x, y) => x.start - y.start || x.end - y.end)) {
    output.push(o.slice(at, c.start), c.text);
    at = c.end;
  }
  return [...output, o.slice(at)].flat();
}

/** Frontmatter and fenced code: YAML, queries, drawings and the like, where neighbouring lines depend on each other. */
function structured(text: string): string {
  return [
    .../^---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*\r?\n/.exec(text) ?? [],
    "", // tells frontmatter from code
    ...text.match(/^[ \t>]*(`{3,}|~{3,})[^\n]*\n(?:(?![ \t>]*\1)[^\n]*\n)*(?:[^\n]*\n)?/gm) ?? [],
  ].join("\0");
}

/**
 * Merges what diff3 gives up on because the changed lines are neighbours. For prose only.
 * A final newline is merged on its own, so adding one doesn't change the last line.
 */
function mergeNeighbours(a: string, o: string, b: string): string | null {
  // A last line that ends in a lone CR can't be told from CRLF once it is completed.
  if ([a, o, b].some(text => text.endsWith("\r"))) return null;
  const style = (text: string) => /\r?\n/.exec(text)?.[0];
  const fallback = style(o) ?? ((a + b).includes("\r\n") ? "\r\n" : "\n");
  const complete = (text: string) => !text || text.endsWith("\n") ? text : text + (style(text) ?? fallback);
  const [x, base, y] = [complete(a), complete(o), complete(b)];
  const merged = combine(lines(x), lines(base), lines(y))?.join("");
  if (merged === undefined) return null;

  const [ours, before, theirs] = [structured(x), structured(base), structured(y)];
  if (ours !== before && theirs !== before && ours !== theirs) return null;
  if (structured(merged) !== (ours === before ? theirs : ours)) return null;

  const open = (a === x) === (o === base) ? b !== y : a !== x;
  return open ? merged.replace(/\r?\n$/, "") : merged;
}

export function merge(path: string, local: Uint8Array, base: Uint8Array, remote: Uint8Array): Uint8Array | null {
  if (!/\.(md|txt|canvas|base|json|css|csv|svg|ya?ml|html|xml|tsv|markdown)$/i.test(path)) return null;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const decode = (bytes: Uint8Array) => {
      const text = decoder.decode(bytes);
      return { bom: text.startsWith("\uFEFF"), text: text.replace(/^\uFEFF/, "") };
    };
    const a = decode(local), o = decode(base), b = decode(remote);
    const bom = a.bom === o.bom ? b.bom : a.bom;
    const regions = diff3Merge(lines(a.text), lines(o.text), lines(b.text));
    const text = !regions.some(region => region.conflict) ? regions.flatMap(region => region.ok ?? []).join("")
      : /\.(md|markdown|txt)$/i.test(path) ? mergeNeighbours(a.text, o.text, b.text) : null;
    if (text === null) return null;
    if (/\.(json|canvas)$/i.test(path)) JSON.parse(text);
    return encoder.encode((bom ? "\uFEFF" : "") + text);
  } catch {
    return null;
  }
}
