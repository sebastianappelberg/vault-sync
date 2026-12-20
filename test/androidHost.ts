import type { Vault } from "obsidian";
import { Notes } from "../src/sync/vault";

// Obsidian's page load. Saves and editors do not outlive it.
let session = 1_700_000_000_000;
Object.defineProperty(performance, "timeOrigin", { configurable: true, get: () => session + 0.5 });

interface Node { path: string; file?: { bytes: Uint8Array } }
type Moment = "before" | "after";
const hidden = (path: string) => path.startsWith(".");
const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

// Obsidian's documented adapter over Android shared storage: names ignore case
// but keep their spelling, an open file stays open when it is renamed, and a
// rename replaces a file that has the new name. No undocumented help: folders
// are never removed and, unless serial, operations overlap.
export class AndroidHost {
  nodes = new Map<string, Node>();
  serial = true;
  /** Obsidian keeps track of a note renamed to a hidden path. */
  follows = false;
  /** How long Obsidian still lists a note that was moved away. */
  lag = 0;
  ops: string[] = [];
  hook: ((when: Moment, op: string, path: string) => unknown) | null = null;
  wrap: <T>(name: string, call: () => Promise<T>) => Promise<T> = (_, call) => call();
  private stale = new Set<string>();
  private followed = new Set<string>();
  private listeners = new Set<(file: { path: string }, oldPath: string) => void>();
  private queue: Promise<unknown> = Promise.resolve();

  private node(path: string) { return this.nodes.get(path.toLowerCase()); }
  private need(path: string) {
    const node = this.node(path);
    if (!node) throw new Error("File does not exist: " + path);
    return node;
  }
  private room(path: string) {
    if (parent(path) && (!this.node(parent(path)) || this.node(parent(path))!.file)) throw new Error("No folder for " + path);
  }
  private children(path: string) {
    return [...this.nodes.values()].filter(n => parent(n.path).toLowerCase() === path.toLowerCase() && n.path);
  }
  private enter<T>(call: () => Promise<T>): Promise<T> {
    if (!this.serial) return call();
    const run = this.queue.then(call);
    this.queue = run.catch(() => {});
    return run;
  }
  private change<T>(op: string, path: string, call: () => T) {
    return this.wrap(op + " " + path, () => this.enter(async () => {
      this.ops.push(op + " " + path);
      await this.hook?.("before", op, path);
      const result = call();
      await this.hook?.("after", op, path);
      return result;
    }));
  }

  // What another app or the test itself puts there, outside Obsidian.
  put(path: string, value: Uint8Array | string | null) {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
    const old = this.node(path);
    if (old?.file && bytes) old.file.bytes = bytes;
    else this.nodes.set(path.toLowerCase(), bytes ? { path, file: { bytes } } : { path });
  }
  drop(path: string) {
    for (const [key, { path: p }] of this.nodes) if (p === path || p.startsWith(path + "/")) this.nodes.delete(key);
  }
  bytes(path: string) {
    const node = this.node(path);
    return node?.path === path ? node.file?.bytes : undefined;
  }
  text(path: string) {
    const bytes = this.bytes(path);
    return bytes && new TextDecoder().decode(bytes);
  }
  visible() { return [...this.nodes.values()].filter(n => n.file && !hidden(n.path)).map(n => n.path).sort(); }
  held() { return [...this.nodes.values()].filter(n => hidden(n.path) && n.path.endsWith(".held")).map(n => n.path); }

  /** The owner gives a file or folder another spelling within Obsidian. */
  respell(from: string, to: string) {
    const moved = [...this.nodes.values()].filter(n => n.path === from || n.path.startsWith(from + "/"));
    for (const node of moved) {
      const old = node.path;
      this.nodes.delete(old.toLowerCase());
      node.path = to + old.slice(from.length);
      this.nodes.set(node.path.toLowerCase(), node);
      for (const tell of [...this.listeners]) tell({ path: node.path }, old);
    }
  }
  get watching() { return this.listeners.size; }

  // Obsidian saving an editor: open or create by name, empty, then write.
  save(path: string, value: string, middle: Promise<unknown> = Promise.resolve()) {
    return this.enter(async () => {
      this.room(path);
      if (!this.node(path)) this.put(path, "");
      const file = this.node(path)!.file!;
      file.bytes = new TextEncoder().encode(value.slice(0, 1));
      await middle;
      file.bytes = new TextEncoder().encode(value);
    });
  }

  adapter = {
    getFullPath: (path: string) => "/storage/emulated/0/Vault" + (path && "/" + path),
    exists: async (path: string, sensitive = false) => !!this.node(path) && (!sensitive || this.node(path)!.path === path),
    stat: async (path: string) => {
      const node = this.node(path);
      return node ? { type: node.file ? "file" : "folder", size: node.file?.bytes.length ?? 0, ctime: 0, mtime: 0 } : null;
    },
    list: async (path: string) => {
      const dir = path === "/" ? "" : path;
      if (dir) this.need(dir);
      const all = this.children(dir);
      return { files: all.filter(n => n.file).map(n => n.path), folders: all.filter(n => !n.file).map(n => n.path) };
    },
    readBinary: async (path: string) => {
      const { file } = this.need(path);
      if (!file) throw new Error("Not a file: " + path);
      return file.bytes.slice().buffer;
    },
    process: (path: string, fn: (text: string) => string) => this.change("process", path, () => {
      const { file } = this.need(path);
      const next = fn(new TextDecoder().decode(file!.bytes));
      file!.bytes = new TextEncoder().encode(next);
      return next;
    }),
    mkdir: (path: string) => this.change("mkdir", path, () => {
      this.room(path);
      if (this.node(path)?.file) throw new Error("Occupied: " + path);
      if (!this.node(path)) this.put(path, null);
    }),
    remove: (path: string) => this.change("remove", path, () => {
      if (!this.need(path).file) throw new Error("Not a file: " + path);
      this.drop(this.node(path)!.path);
    }),
    rmdir: async (path: string) => { throw new Error("Unproven rmdir of " + path); },
    rename: (from: string, to: string) => this.change("rename", from, () => {
      const node = this.need(from), target = this.node(to), old = node.path;
      this.room(to);
      if (!node.file && target && (target.file || this.children(to).length)) throw new Error("Occupied: " + to);
      const moved = [...this.nodes.values()].filter(n => n === node || n.path.startsWith(old + "/"));
      for (const n of moved) this.nodes.delete(n.path.toLowerCase());
      for (const n of moved) {
        n.path = to + n.path.slice(old.length);
        this.nodes.set(n.path.toLowerCase(), n);
      }
      if (this.follows) this.followed.add(to);
      if (this.lag) {
        this.stale.add(old);
        setTimeout(() => this.stale.delete(old), this.lag);
      }
    }),
  };
  host = {
    configDir: ".obsidian",
    adapter: this.adapter,
    getAllLoadedFiles: () => [...this.stale, ...[...this.nodes.values()].map(n => n.path)
      .filter(path => !hidden(path) || this.followed.has(path))].map(path => ({ path })),
    on: (_: "rename", call: (file: { path: string }, oldPath: string) => void) => { this.listeners.add(call); return call; },
    offref: (call: (file: { path: string }, oldPath: string) => void) => { this.listeners.delete(call); },
    createFolder: (path: string) => this.change("create", path, () => {
      this.room(path);
      if (this.node(path)) throw new Error("Folder already exists.");
      this.put(path, null);
    }),
    createBinary: (path: string, data: ArrayBuffer) => this.change("create", path, () => {
      this.room(path);
      if (this.node(path)) throw new Error("File already exists.");
      this.put(path, new Uint8Array(data.slice(0)));
    }),
  };
  /** Obsidian restarts on the same storage. */
  open() {
    session++;
    this.queue = Promise.resolve();
    this.stale.clear();
    this.followed.clear();
    this.listeners.clear();
    return this.notes();
  }
  /** Another sync in the same run of Obsidian. */
  notes() {
    return new Notes(this.host as unknown as Vault, null);
  }
}
