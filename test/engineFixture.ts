import { blobSha, reconcile } from "../src/engine";
import type { Change, LocalEntry, Options, Ports, RemoteEntry, State, Tree } from "../src/engine";

export const bytes = (s: string) => new TextEncoder().encode(s);
export const file = (path: string, value: string): LocalEntry => ({ path, kind: "file", bytes: bytes(value) });
export const options = { device: "Tablet", date: "2026-01-02" };
export const copy = "n (conflict 2026-01-02 Tablet).md";

export class Fixture {
  local: LocalEntry[] = [];
  remote: Tree = { head: "0", entries: [] };
  blobs = new Map<string, Uint8Array>();
  state: State | null = null;
  writes = 0;
  history = new Set(["0"]);
  commits = new Map<string, { parent: string; changes: Change[] }>();

  async setRemote(path: string, value: string | null) {
    this.remote.entries = this.remote.entries.filter(e => e.path !== path);
    if (value !== null) this.remote.entries.push(await this.entry(path, bytes(value)));
    this.remote.head += "r";
    this.history.add(this.remote.head);
  }
  async entry(path: string, value: Uint8Array): Promise<RemoteEntry> {
    const sha = await blobSha(value);
    this.blobs.set(sha, value);
    return { kind: "file", path, sha };
  }
  get(path: string) {
    const entry = this.remote.entries.find(e => e.path === path);
    return entry?.kind === "file" ? new TextDecoder().decode(this.blobs.get(entry.sha)) : undefined;
  }
  async seed(value = "base") {
    this.local.push(file("n.md", value));
    await this.setRemote("n.md", value);
    await this.run();
  }
  private runs = 0;
  now = { wall: Date.UTC(2026, 0, 2), up: 0 };
  /** As on Android and iOS: writes are never confirmed as flushed, and runs of Obsidian have names. */
  tablet() {
    Object.assign(this.ports.vault, { buffered: true, run: "run 0", clock: () => ({ ...this.now }) });
    return this;
  }
  wait(ms: number) {
    this.now.wall += ms;
    this.now.up += ms;
  }
  /** Obsidian starts again, as after a power cut. */
  restart(ms = 1000) {
    this.now = { wall: this.now.wall + ms, up: 0 };
    Object.assign(this.ports.vault, { run: "run " + ++this.runs });
  }
  run(extra: Partial<Options> = {}) {
    return reconcile(this.ports, { ...options, ...extra });
  }
  ports: Ports = {
    vault: {
      pathKey: path => path,
      scan: async () => structuredClone(this.local),
      replace: async (path, expected, next) => {
        const old = this.local.find(e => e.path === path);
        if (old && old.kind !== "file") return false;
        if (JSON.stringify(old?.bytes ?? null) !== JSON.stringify(expected)) return false;
        this.local = this.local.filter(e => e.path !== path);
        if (next) this.local.push({ path, kind: "file", bytes: next });
        this.writes++;
        return true;
      },
      removeEmptyFolder: async path => {
        if (!this.local.some(e => e.path === path && e.kind === "folder") ||
            this.local.some(e => e.path.startsWith(path + "/"))) return false;
        this.local = this.local.filter(e => e.path !== path);
        this.writes++;
        return true;
      },
    },
    git: {
      tree: async () => structuredClone(this.remote),
      blob: async sha => this.blobs.get(sha)!,
      prepare: async (parent, changes) => {
        const id = "c" + this.commits.size;
        this.commits.set(id, { parent, changes });
        this.writes++;
        return id;
      },
      publish: async id => {
        const { parent, changes } = this.commits.get(id)!;
        if (parent !== this.remote.head) return false;
        for (const { path, bytes } of changes) {
          this.remote.entries = this.remote.entries.filter(e => e.path !== path);
          if (bytes) this.remote.entries.push(await this.entry(path, bytes));
        }
        this.remote.head = id;
        this.history.add(id);
        this.writes++;
        return true;
      },
      contains: async (head, id) => head === this.remote.head && this.history.has(id),
    },
    store: {
      load: async () => structuredClone(this.state),
      save: async state => { this.state = structuredClone(state); this.writes++; },
    },
  };
}
