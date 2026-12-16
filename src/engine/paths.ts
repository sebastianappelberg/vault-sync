import type { Options, Snapshot } from "./types";

export function parents(path: string): string[] {
  const result: string[] = [];
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) result.push(path.slice(0, i));
  return result;
}

export type PathRules = Pick<Snapshot, "syncConfig" | "visibleOnly" | "pathKey">;

export function note(path: string, rules: PathRules): boolean {
  // Reserved names are always case-insensitive, even on a case-sensitive
  // vault. Also reject aliases that only this vault considers equivalent.
  const matches = (name: string, reserved: string) =>
    name.toLowerCase() === reserved || rules.pathKey(name) === rules.pathKey(reserved);
  const parts = path.split("/");
  if (rules.visibleOnly && parts.some(p => p.startsWith("."))) return false;
  if (parts.some(p => !p || p === "." || p === ".." || /[\\\x00-\x1f:]/.test(p)
    || [".library", ".git", ".trash"].some(name => matches(p, name)))) return false;
  // Normalize whole components before inspecting their shape. A vault may
  // discard trailing spaces or dots, changing where the extension ends.
  const filename = parts.at(-1)!;
  const book = /\.(pdf|epub)$/i;
  if (book.test(filename) || book.test(rules.pathKey(filename))) return false;
  if (!matches(parts[0]!, ".obsidian")) return true;
  if (!rules.syncConfig) return false;
  const [, child, plugin] = parts;
  if (!child) return true;
  if (matches(child, "plugins") && plugin && matches(plugin, "forge-vault-sync")) return false;
  const workspace = /^workspace.*\.json$/i;
  return !workspace.test(child) && !workspace.test(rules.pathKey(child));
}

/** Keep all spellings, including implicit remote folders. Never collapse two Git entries. */
export class Slots {
  private readonly names = new Map<string, Set<string>>();
  readonly folders = new Set<string>();
  constructor(readonly key: (path: string) => string, entries: {path: string; kind: string}[]) {
    for (const entry of entries) {
      this.reserve(entry.path);
      if (entry.kind === "folder") this.folders.add(entry.path);
      for (const p of parents(entry.path)) {
        this.reserve(p);
        this.folders.add(p);
      }
    }
  }
  at(path: string): string[] { return [...(this.names.get(this.key(path)) ?? [])]; }
  alternate(path: string): boolean { return this.at(path).some(p => p !== path); }
  reserve(path: string): void {
    const key = this.key(path);
    if (!this.names.has(key)) this.names.set(key, new Set());
    this.names.get(key)!.add(path);
  }
  conflict(path: string, options: Options, label = options.device): string {
    const dot = path.lastIndexOf(".");
    const split = dot > path.lastIndexOf("/") + 1 ? dot : path.length;
    const safe = label.replace(/[\\/:*?"<>|\x00-\x1f\uFFFD]/g, "_").trim() || "Device";
    const stem = `${path.slice(0, split)} (conflict ${options.date} ${safe})`;
    for (let n = 1; ; n++) {
      const candidate = stem + (n === 1 ? "" : " " + n) + path.slice(split);
      if (!this.at(candidate).length) {
        this.reserve(candidate);
        return candidate;
      }
    }
  }
}
