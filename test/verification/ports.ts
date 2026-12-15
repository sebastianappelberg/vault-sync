import { createHash } from "node:crypto";
import { same, vaultKey, type Files, type Special } from "./model";
import { Schedule } from "./replay";

export class Store<T> {
  private saved: T;
  constructor(private schedule: Schedule, initial: T) {
    this.saved = structuredClone(initial);
  }
  inspect() { return structuredClone(this.saved); }
  load() { return this.schedule.run("load", "", "read", false, () => this.inspect()); }
  save(next: T) {
    this.schedule.run("save", "", "local", true, () => { this.saved = structuredClone(next); });
  }
}

export class Vault {
  private data: Files = new Map();
  private folders = new Set<string>();
  constructor(private schedule: Schedule, readonly ignoresCase = false, initial: Files = new Map(),
    folders: Iterable<string> = []) {
    for (const folder of folders) this.makeParents(folder + "/file");
    for (const [p, data] of initial) this.write(p, data);
  }

  private key(p: string) { return vaultKey(p, this.ignoresCase); }
  private find(p: string, paths: Iterable<string>) {
    return [...paths].find(q => this.key(p) === this.key(q));
  }
  private makeParents(p: string) {
    const parts = p.split("/");
    let parent = "";
    for (const part of parts.slice(0, -1)) {
      const next = parent + part;
      if (this.find(next, this.data.keys())) throw new Error("Parent is a file");
      const stored = this.find(next, this.folders) ?? next;
      this.folders.add(stored);
      parent = stored + "/";
    }
    return parent + parts.at(-1);
  }
  private write(p: string, data?: Uint8Array) {
    if (this.find(p, this.folders)) throw new Error("Slot is a folder");
    const stored = this.find(p, this.data.keys());
    if (data) this.data.set(stored ?? this.makeParents(p), new Uint8Array(data));
    else if (stored) this.data.delete(stored);
  }

  // Owner operations bypass the engine schedule.
  change(p: string, data?: Uint8Array) { this.write(p, data); }
  move(p: string, dest: string) {
    const data = this.data.get(p);
    if (!data) throw new Error("Missing source");
    this.data.delete(p);
    this.write(dest, data);
  }
  inspect() { return structuredClone({ local: this.data, folders: this.folders }); }
  scan() { return this.schedule.run("scan", "", "read", false, () => this.inspect()); }
  read(p: string) {
    return this.schedule.run("read", p, "read", false, () =>
      structuredClone(this.data.get(this.find(p, this.data.keys()) ?? p)));
  }
  replace(p: string, expected: Uint8Array | undefined, next: Uint8Array | undefined) {
    return this.schedule.run("replace", p, "local", true, () => {
      const stored = this.find(p, this.data.keys());
      for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) {
        const parent = p.slice(0, i);
        const folder = this.find(parent, this.folders);
        if (folder && folder !== parent) return false;
      }
      if ((stored && stored !== p) || !same(this.data.get(p), expected) ||
        this.find(p, this.folders) || [...this.data.keys()].some(q => this.key(p).startsWith(this.key(q) + "/"))) {
        return false;
      }
      this.write(p, next);
      return true;
    });
  }
  removeEmptyFolder(p: string) {
    return this.schedule.run("removeEmptyFolder", p, "local", true, () => {
      if ([...this.data.keys(), ...this.folders].some(q => q.startsWith(p + "/"))) return false;
      return this.folders.delete(p);
    });
  }
}

export function blobId(data: Uint8Array) {
  return createHash("sha1").update("blob " + data.length + "\0").update(data).digest("hex");
}
export type Tree = Map<string, { kind: "blob" | Special; id: string }>;
type Commit = { parent?: string; tree: string; message: string };
// Commits and trees have synthetic immutable IDs. Blob IDs use Git framing.
function id(value: unknown) {
  return createHash("sha1").update(JSON.stringify(value)).digest("hex");
}
function get<T>(map: Map<string, T>, key: string): T {
  const value = map.get(key);
  if (!value) throw new Error("Unknown object " + key);
  return value;
}

export class Git {
  private blobs = new Map<string, Uint8Array>();
  private trees = new Map<string, Tree>();
  private commits = new Map<string, Commit>();
  private main: string;
  constructor(private schedule: Schedule, initial: Files = new Map()) {
    this.main = this.record({ tree: this.snapshot(initial), message: "root" });
  }
  private snapshot(files: Files, special = new Map<string, Special>()) {
    const tree: Tree = new Map();
    for (const [path, data] of files) tree.set(path, { kind: "blob", id: this.storeBlob(data) });
    for (const [path, kind] of special) tree.set(path, { kind, id: id([kind, path]) });
    return this.storeTree(tree);
  }
  private storeBlob(data: Uint8Array) {
    const sha = blobId(data);
    this.blobs.set(sha, new Uint8Array(data));
    return sha;
  }
  private storeTree(tree: Tree) {
    for (const [p, entry] of tree) {
      if (entry.kind === "blob") get(this.blobs, entry.id);
      if ([...tree.keys()].some(q => q.startsWith(p + "/"))) throw new Error("File/folder collision");
    }
    const sha = id([...tree].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    this.trees.set(sha, structuredClone(tree));
    return sha;
  }
  private record(commit: Commit) {
    get(this.trees, commit.tree);
    if (commit.parent) get(this.commits, commit.parent);
    const sha = id(commit);
    this.commits.set(sha, { ...commit });
    return sha;
  }
  private contains(ancestor: string, head: string) {
    get(this.commits, ancestor);
    let cursor: string | undefined = head;
    while (cursor) {
      if (cursor === ancestor) return true;
      cursor = get(this.commits, cursor).parent;
    }
    return false;
  }

  // External main activity uses whole snapshots and never counts as a fault.
  advance(files: Files, special?: Map<string, Special>) {
    this.main = this.record({ parent: this.main, tree: this.snapshot(files, special), message: "external" });
    return this.main;
  }
  inspect(head = this.main) {
    const tree = get(this.trees, get(this.commits, head).tree);
    const remote: Files = new Map(), special = new Map<string, Special>();
    for (const [p, entry] of tree) {
      if (entry.kind === "blob") remote.set(p, get(this.blobs, entry.id).slice());
      else special.set(p, entry.kind);
    }
    return { head, remote, special };
  }
  head() { return this.schedule.run("head", "", "github", false, () => this.main); }
  tree(head: string) {
    return this.schedule.run("tree", head, "github", false, () =>
      structuredClone(get(this.trees, get(this.commits, head).tree)));
  }
  blob(sha: string) {
    return this.schedule.run("blob", sha, "github", false, () => get(this.blobs, sha).slice());
  }
  createBlob(data: Uint8Array) {
    return this.schedule.run("createBlob", blobId(data), "github", true, () => this.storeBlob(data));
  }
  createTree(tree: Tree) {
    return this.schedule.run("createTree", "", "github", true, () => this.storeTree(tree));
  }
  createCommit(parent: string, tree: string, message: string) {
    return this.schedule.run("createCommit", parent, "github", true, () => this.record({ parent, tree, message }));
  }
  ancestor(candidate: string, head: string) {
    return this.schedule.run("ancestor", candidate, "github", false, () => this.contains(candidate, head));
  }
  publish(candidate: string) {
    return this.schedule.run("publish", candidate, "github", true, () => {
      if (!this.contains(this.main, candidate)) return false;
      this.main = candidate;
      return true;
    });
  }
}
