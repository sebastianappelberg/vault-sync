import { blobSha, type Git, type Tree } from "../engine";
import { parents, Slots } from "../engine/paths";
import { SyncError } from "../sync/error";
import { safe } from "../sync/vault";

export const INDEX = ".library/index.json";
export const LIMIT = 20 * 1024 * 1024;
export const book = /\.(pdf|epub)$/i;
export const key = (p: string) => p.normalize("NFC").toUpperCase().toLowerCase();
export type RecordEntry = { sha256: string; size: number; asset: string };
export type Index = Map<string, RecordEntry>;
export function validPath(path: string) {
  return safe(path) && !path.split("/").some(part => part.startsWith(".")) &&
    new TextDecoder().decode(new TextEncoder().encode(path)) === path;
}
export function filename(path: string, hash: string) {
  const ext = /\.([a-z0-9]{1,32})$/i.exec(path)?.[1];
  return hash + "." + (ext?.toLowerCase() ?? "bin");
}
export function check(value: unknown): asserts value {
  if (!value) throw new SyncError("Invalid library index, path or release asset. Check GitHub before retrying.");
}
export function validate(index: Index) {
  const slots = new Slots(key, []);
  for (const [path, entry] of index) {
    check(validPath(path) && !slots.at(path).length && parents(path).every(p => !index.has(p) && !slots.alternate(p)));
    for (const p of [...parents(path), path]) slots.reserve(p);
    check(entry && Object.keys(entry).length === 3 && typeof entry.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(entry.sha256) && Number.isSafeInteger(entry.size) &&
      entry.size >= (book.test(path) ? 1 : LIMIT) && entry.size < 2 ** 31 &&
      typeof entry.asset === "string" && /^library-\d{4}\//.test(entry.asset) &&
      !entry.asset.startsWith("library-0000/") && entry.asset.slice(13) === filename(path, entry.sha256));
  }
}
export async function readIndex(git: Git, tree: Tree): Promise<Index> {
  for (const { path, kind } of tree.entries) {
    if (key(path) === ".library") check(path === ".library" && kind === "folder");
    if (key(path) === INDEX) check(path === INDEX && kind === "file");
  }
  const file = tree.entries.find(e => e.path === INDEX);
  if (!file) return new Map();
  check(file.kind === "file");
  const bytes = await git.blob(file.sha);
  check(await blobSha(bytes) === file.sha);
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const data = JSON.parse(text);
  check(data && typeof data === "object" && !Array.isArray(data));
  const index = new Map<string, RecordEntry>(Object.entries(data));
  validate(index);
  // One path plus three fields. JSON.parse alone silently collapses duplicate keys.
  check([...text.matchAll(/"(?:[^"\\]|\\.)*"\s*:/g)].length === index.size * 4);
  return index;
}
