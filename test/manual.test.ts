import childProcess from "node:child_process";
import * as macDirectory from "../src/sync/macDirectory";
import "fake-indexeddb/auto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { Vault } from "obsidian";
import { blobSha, type Outcome, type State } from "../src/engine";
import { GitHub } from "../src/github/git";
import type { Http } from "../src/github/http";

import { Manual } from "../src/sync/manual";
import { activate, connection, Journal } from "../src/sync/store";
import { linkHelpers, linkUnnamed, Notes } from "../src/sync/vault";
import { respond } from "./fakeHttp";

import { Chunks } from "../src/library/chunks";
import { CHUNK, digest } from "../src/library/assets";
import type { LibraryReview, Selection } from "../src/library/sync";

const bytes = (s: string) => new TextEncoder().encode(s);
const decode = (b?: Uint8Array) => new TextDecoder().decode(b);
type Entry = { path: string; type: string; sha: string; mode: string };

class Server {
  counter = 0;
  hash() { return (++this.counter).toString(16).padStart(40, "0"); }
  head = this.hash();
  roots = new Map<string, string>();
  trees = new Map<string, Entry[]>();
  parents = new Map<string, string>();
  blobs = new Map<string, Uint8Array>();
  offline = false;
  lost = false;
  truncated = false;
  pushes = 0;
  private = true;
  id = 1;
  write = true;
  refused = false;
  async put(path: string, value: string | null, mode = "100644") {
    const tree = this.entries().filter(e => e.path !== path);
    if (value !== null) {
      const sha = await blobSha(bytes(value));
      this.blobs.set(sha, bytes(value));
      tree.push({ path, sha, type: "blob", mode });
    }
    const root = this.hash(), head = this.hash();
    this.trees.set(root, tree);
    this.roots.set(head, root);
    this.parents.set(head, this.head);
    this.head = head;
  }
  entries() { return this.trees.get(this.roots.get(this.head)!) ?? []; }
  read(path: string) { return decode(this.blobs.get(this.entries().find(e => e.path === path)?.sha ?? "")); }
  http: Http = async req => {
    if (this.offline) throw new Error("offline");
    const path = req.url.split("/repos/me/test")[1]!;
    const data = JSON.parse(String(req.body ?? "{}"));
    const hash = path.split("?")[0]!.split("/").pop()!;
    const ref = () => ({ ref: "refs/heads/main", object: { type: "commit", sha: this.head } });
    if (!path) return respond(200, { full_name: "me/test", private: this.private, id: this.id, archived: false, permissions: { push: true } });
    if (path === "/git/ref/heads/main") return respond(200, ref());
    if (path === "/git/blobs") {
      if (!this.write) return respond(403);
      const b = Uint8Array.from(Buffer.from(data.content, "base64")), sha = await blobSha(b);
      this.blobs.set(sha, b);
      return respond(201, { sha });
    }
    if (path.startsWith("/git/blobs/")) {
      const b = this.blobs.get(hash)!;
      return respond(200, { sha: hash, encoding: "base64", size: b.length, content: Buffer.from(b).toString("base64") });
    }
    if (path.startsWith("/git/trees/"))
      return respond(200, { sha: hash, truncated: this.truncated, tree: this.trees.get(hash) });
    if (path.startsWith("/git/commits/")) return respond(200, { sha: hash, tree: { sha: this.roots.get(hash) } });
    if (path === "/git/trees") {
      const tree = new Map(this.trees.get(data.base_tree)!.map(e => [e.path, e]));
      if (data.tree.some((e: Entry) => e.path === ".library/index.json"))
        tree.set(".library", { path: ".library", type: "tree", mode: "040000", sha: this.hash() });
      for (const e of data.tree) e.sha ? tree.set(e.path, e) : tree.delete(e.path);
      const sha = this.hash();
      this.trees.set(sha, [...tree.values()]);
      return respond(201, { sha });
    }
    if (path === "/git/commits") {
      const sha = this.hash();
      this.roots.set(sha, data.tree);
      this.parents.set(sha, data.parents[0]);
      return respond(201, { sha, parents: [{ sha: data.parents[0] }] });
    }
    if (path === "/git/refs/heads/main") {
      expect(data.force).toBe(false);
      if (this.refused) {
        this.refused = false;
        await this.put("concurrent.md", "other");
      }
      if (this.parents.get(data.sha) !== this.head) return respond(422);
      this.head = data.sha;
      this.pushes++;
      if (this.lost) { this.lost = false; throw new Error("lost"); }
      return respond(200, ref());
    }
    if (path.startsWith("/compare/")) {
      const [base, head] = hash.split("...");
      const ancestors = new Set<string>();
      for (let p = head; p; p = this.parents.get(p)) ancestors.add(p);
      let common = base;
      while (common && !ancestors.has(common)) common = this.parents.get(common);
      return respond(200, { status: common === base ? "ahead" : "diverged",
        base_commit: { sha: base }, merge_base_commit: { sha: common } });
    }
    throw new Error(path);
  };
}

async function device(server: Server) {
  const files = new Map<string, Uint8Array>();
  const adapter = {
    exists: async (p: string) => files.has(p),
    getFullPath: (path: string) => "/storage/emulated/0/test/" + path,
    list: async () => ({ files: [...files.keys()], folders: [] }),
    stat: async (p: string) => ({ type: "file", size: files.get(p)!.length }),
    readBinary: vi.fn(async (p: string) => files.get(p)!.slice().buffer),
    process: async (p: string, fn: (s: string) => string) => files.set(p, bytes(fn(decode(files.get(p))))),
  };
  const host = { configDir: ".obsidian", adapter, getAllLoadedFiles: () => [],
    createBinary: async (p: string, b: ArrayBuffer) => {
      if (files.has(p)) throw new Error("occupied");
      files.set(p, new Uint8Array(b));
    } };
  const vault = new Notes(host as unknown as Vault, null);
  let pointer: unknown;
  const app = { loadLocalStorage: () => pointer, saveLocalStorage: (_: string, v: unknown) => { pointer = v; } };
  const manual = new Manual(app, server.http);
  const setup = () => manual.setup("me/test", "fake", () => {});
  await setup();
  const run = async (approve = false) => {
    let outcome!: Outcome;
    await manual.run(vault, "fake", "Tablet", o => { outcome = o; }, async () => approve);
    return outcome;
  };
  return { files, app, run, manual, vault, adapter, setup, host };
}

async function server() {
  const s = new Server();
  await s.put("README.md", "initial", "100755");
  return s;
}

test("two devices preserve conflicts, protected entries and executable modes across a ref race", async () => {
  const s = await server();
  await s.put("link", "target", "120000");
  await s.put("book.pdf", "book");
  const a = await device(s), b = await device(s);
  a.files.set("link", bytes("mine"));
  a.files.set("book.pdf", bytes("big"));
  expect((await a.run()).skipped).toContain("link");
  expect(a.adapter.readBinary).not.toHaveBeenCalledWith("book.pdf");
  await b.run();
  a.files.set("README.md", bytes("A"));
  b.files.set("README.md", bytes("B"));
  s.refused = true;
  await a.run(true);
  const result = await b.run(true);
  const copy = result.conflicts[0]!.copy;
  expect(s.read(copy)).toBe("B");
  expect(decode(b.files.get(copy))).toBe("B");
  expect(decode(b.files.get("README.md"))).toBe("A");
  expect(s.entries().find(e => e.path === "README.md")!.mode).toBe("100755");
  expect(s.read("link")).toBe("target");
  expect(s.read("concurrent.md")).toBe("other");
});

test("offline and lost publish followed by revert recover through compare", async () => {
  const s = await server(), a = await device(s);
  await a.run();
  a.files.set("README.md", bytes("edit"));
  s.offline = true;
  await expect(a.run()).rejects.toThrow("offline");
  s.offline = false;
  s.lost = true;
  await expect(a.run(true)).rejects.toThrow("lost");
  await s.put("README.md", "initial");
  await a.run();
  expect(decode(a.files.get("README.md"))).toBe("initial");
  expect(s.pushes).toBe(1);
});

test("approval is explicit, local removal stays pending without changing the note", async () => {
  const s = await server(), a = await device(s);
  for (let i = 0; i < 5; i++) a.files.set(i + ".md", bytes(String(i)));
  await a.run();
  a.files.delete("1.md");
  a.files.delete("2.md");
  expect((await a.run()).status).toBe("approval");
  expect(s.read("1.md")).toBe("1");
  await a.run(true);
  expect(s.read("1.md")).toBe("");
  await s.put("README.md", null);
  await expect(a.run()).rejects.toThrow("Pending local removal");
  expect(decode(a.files.get("README.md"))).toBe("initial");
  expect((await new Journal(connection(a.app)!).load()).pending).toBeUndefined();
});

test("strict structured journal, failed intent and isolated reconnect", async () => {
  const s = await server(), a = await device(s);
  const old = connection(a.app)!;
  const save = Journal.prototype.save;
  const spy = vi.spyOn(Journal.prototype, "save").mockImplementation(async function(this: Journal, state) {
    if (state.pending) throw new Error("quota");
    await save.call(this, state);
  });
  try { await expect(a.run()).rejects.toThrow("quota"); } finally { spy.mockRestore(); }
  expect(a.files.size).toBe(0);
  const journal = new Journal(old);
  const state: State = { tracked: [], pending: { kind: "local", beforeHash: null, afterHash: null,
    action: { path: "x", kind: "replace", expected: null, bytes: Uint8Array.of(0,255), after: [] } } };
  await journal.save(state);
  expect(await journal.load()).toStrictEqual(state);
  await activate(a.app, "me/test", 2);
  await activate(a.app, "me/test", 1);
  expect(connection(a.app)!.generation).not.toBe(old.generation);
  expect(await new Journal(connection(a.app)!).load()).toEqual({ tracked: [] });
});

test("fail closed on changed identity, visibility, write access or incomplete trees", async () => {
  const s = await server();
  const check = () => GitHub.connect(s.http, "me/test", "fake", 1);
  s.id = 2;
  await expect(check()).rejects.toThrow("private");
  s.id = 1;
  s.private = false;
  await expect(check()).rejects.toThrow("private");
  s.private = true;
  s.write = false;
  await expect(check()).rejects.toThrow("403");
  s.write = true;
  s.truncated = true;
  await expect(check()).rejects.toThrow("Incomplete");
});

test("conditional update, create race, unsafe paths and desktop links", async () => {
  const a = await device(await server());
  a.files.set("x", bytes("owner"));
  expect(await a.vault.replace("x", bytes("old"), bytes("new"))).toBe(false);
  expect(await a.vault.replace("x", null, bytes("new"))).toBe(false);
  expect(decode(a.files.get("x"))).toBe("owner");
  await expect(a.vault.replace("../x", null, bytes("new"))).rejects.toThrow();
  expect(a.adapter.readBinary).not.toHaveBeenCalled();
});

test("an omitted tracked file cannot become a Git deletion, and hidden files stay private", async () => {
  const s = await server(), a = await device(s);
  a.files.set(".env", bytes("private"));
  await s.put(".hidden", "hidden");
  await a.run();
  expect(a.files.has(".hidden")).toBe(false);
  expect(s.read(".env")).toBe("");
  expect(a.adapter.readBinary).not.toHaveBeenCalledWith(".env");
  a.adapter.list = async () => ({ files: [], folders: [] });
  await expect(a.run()).rejects.toThrow("Incomplete");
  expect(s.read("README.md")).toBe("initial");
});

test("setup and sync share one flight, released on failure", async () => {
  const { manual } = await device(await server());
  vi.stubGlobal("navigator", { locks: { request: (_key: string, _opts: unknown, run: (lock: object) => unknown) => run({}) } });
  try {
    await expect(manual.exclusive(async () => {
      await expect(manual.exclusive(async () => {})).rejects.toThrow("already running");
      throw new Error("failed");
    })).rejects.toThrow("failed");
    await manual.exclusive(async () => {});
  } finally { vi.unstubAllGlobals(); }
});

test("nested create is exclusive, and a binary replacement stays pending", async () => {
  const a = await device(await server());
  let folder = "";
  const host = {
    ...a.host,
    createFolder: async (path: string) => { folder = path; },
    adapter: {
      ...a.adapter,
      list: async (dir: string) => dir === "/"
        ? { folders: folder ? [folder] : [], files: [] }
        : { folders: [], files: [...a.files.keys()] },
      stat: async (path: string) => path === folder ? { type: "folder", size: 0 } : a.adapter.stat(path),
    },
  };
  const vault = new Notes(host as unknown as Vault, null);
  const binary = Uint8Array.of(0xff, 0x00);
  expect(await vault.replace("Folder/file", null, binary)).toBe(true);
  expect(folder).toBe("Folder");
  expect(await vault.replace("folder/other", null, binary)).toBe(false);
  expect(() => vault.preflight([{ path: "Folder/file", kind: "replace", expected: binary, bytes: bytes("new"), after: [] }]))
    .toThrow("Pending binary");
  expect(a.files.get("Folder/file")).toEqual(binary);
});

test("a conflict slot filled during create cannot overwrite the owner or original", async () => {
  const s = await server(), a = await device(s);
  a.files.set("README.md", bytes("mine"));
  const create = a.host.createBinary;
  a.host.createBinary = async (path, data) => {
    a.files.set(path, bytes("owner"));
    await create(path, data);
  };
  await expect(a.run()).rejects.toThrow("occupied");
  expect(decode(a.files.get("README.md"))).toBe("mine");
  a.host.createBinary = create;
  await a.run(true);
  expect([...a.files.values()].map(decode).sort()).toEqual(["initial", "mine", "owner"]);
});

test("conflict bytes outlive buffered vault writes and a failed run reports the copy immediately", async () => {
  const s = await server(), a = await device(s);
  a.files.set("README.md", bytes("mine"));
  const process = a.adapter.process;
  a.adapter.process = async (path, fn) => {
    const result = await process(path, fn);
    s.offline = true;
    return result;
  };
  const reports: Outcome[] = [];
  await expect(a.manual.run(a.vault, "fake", "Tablet", o => reports.push(o), async () => false)).rejects.toThrow("offline");
  const copy = reports.flatMap(o => o.conflicts)[0]!.copy;
  expect(decode(a.files.get(copy))).toBe("mine");
  expect(decode(a.files.get("README.md"))).toBe("initial");
  const journal = new Journal(connection(a.app)!);
  expect((await journal.load()).retained?.[0]?.bytes).toEqual(bytes("mine"));
  // Simulate persistence of the original replacement but loss of the copy.
  a.files.delete(copy);
  s.offline = false;
  await a.run();
  expect(decode(a.files.get(copy))).toBe("mine");
  expect(s.read(copy)).toBe("mine");
  expect((await journal.load()).retained).toEqual([]);
});

test("unsafe device labels cannot strand tracking, including after a preflight failure", async () => {
  const a = await device(await server());
  a.files.set("README.md", bytes("mine"));
  const preflight = vi.spyOn(a.vault, "preflight").mockImplementationOnce(() => { throw new Error("invalid path"); });
  await expect(a.run()).rejects.toThrow("invalid path");
  preflight.mockRestore();
  expect((await new Journal(connection(a.app)!).load()).tracked).toEqual([]);
  await a.manual.run(a.vault, "fake", "Bad\uFFFD", () => {}, async () => false);
  expect([...a.files.keys()].some(path => path.includes("Bad_"))).toBe(true);
  expect((await a.run()).status).toBe("synced");
});

test("missing journal requires explicit reset of the verified generation", async () => {
  const a = await device(await server());
  const old = connection(a.app)!;
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("forge-vault-sync-v1");
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("journal", "readwrite");
      tx.objectStore("journal").delete([old.id, old.generation]);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => reject(tx.error);
    };
  });
  await expect(a.setup()).rejects.toThrow("journal missing");
  await expect(a.manual.setup("me/test", "fake", () => {}, "stale")).rejects.toThrow("journal missing");
  expect(connection(a.app)).toEqual(old);
  await a.manual.setup("me/test", "fake", () => {}, old.generation);
  expect(connection(a.app)?.generation).not.toBe(old.generation);
  expect((await a.run()).status).toBe("synced");
});

test("desktop link swaps at open cannot leak bytes or redirect creates or replacements", async () => {
  const a = await device(await server());
  const base = await fs.mkdtemp(join(tmpdir(), "vault-"));
  const root = join(base, "notes"), outside = join(base, "outside");
  const host = { ...a.host, adapter: { ...a.adapter, getFullPath: (p: string) => join(root, p) } };
  const leaf = join(root, "x.md");
  try {
    await fs.mkdir(root);
    await fs.writeFile(outside, "owner");
    await fs.writeFile(leaf, "owner");
    const swap = async (path: string, flags: string | number) => {
      await fs.symlink(outside, join(base, "link"));
      await fs.rename(join(base, "link"), path);
      return fs.open(path, flags);
    };
    const vault = new Notes(host as unknown as Vault, { ...fs, open: swap }, process.platform === "linux" ? "linux" : "manual");
    await expect(vault.scan()).rejects.toThrow("Incomplete");
    expect((await vault.scan())[0]?.kind).toBe("symlink");
    await fs.unlink(leaf);
    await expect(vault.replace("x.md", null, bytes("new"))).rejects.toThrow();
    await expect(vault.replace("x.md", bytes("owner"), bytes("new"))).rejects.toThrow("Pending desktop");
    await expect(vault.replace("folder/x.md", null, bytes("new"))).rejects.toThrow("Pending desktop");
    expect(await fs.readFile(outside, "utf8")).toBe("owner");
    expect(a.adapter.readBinary).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual([]);
    if (process.platform !== "linux") {
      await expect(vault.replace("x.md", null, bytes("new"))).rejects.toThrow("Automatic creation unavailable");
      return;
    }
    const normal = new Notes(host as unknown as Vault, fs);
    expect(await normal.replace("x.md", null, bytes("new"))).toBe(true);
    expect(await normal.scan()).toEqual([{ path: "x.md", kind: "file", bytes: bytes("new") }]);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("a parent link substituted after listing cannot redirect desktop reads", async () => {
  const a = await device(await server());
  const base = await fs.mkdtemp(join(tmpdir(), "vault-"));
  const root = join(base, "vault"), dir = join(root, "sub"), outside = join(base, "other");
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(join(dir, "note"), "local");
    await fs.writeFile(join(outside, "note"), "other");
    const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
    const open = async (path: string, flags: string | number) => {
      await fs.rename(dir, join(base, "old"));
      await fs.symlink(outside, dir, "junction");
      return fs.open(path, flags);
    };
    const vault = new Notes(host as unknown as Vault, { ...fs, open }, "manual");
    await expect(vault.scan()).rejects.toThrow("Incomplete");
    await expect(vault.replace("sub/new", null, bytes("x"))).rejects.toThrow("Pending desktop");
    expect(await fs.readdir(outside)).toEqual(["note"]);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("F4 restart after replacement commit replays the intact conflict until UI delivery", async () => {
  const s = await server(), a = await device(s);
  a.files.set("README.md", bytes("mine"));
  const save = Journal.prototype.save;
  const spy = vi.spyOn(Journal.prototype, "save").mockImplementation(async function(this: Journal, state) {
    await save.call(this, state);
    if (!state.pending && state.retained?.length) throw new Error("stop after commit");
  });
  try { await expect(a.run()).rejects.toThrow("stop after commit"); } finally { spy.mockRestore(); }
  const restart = (report: (o: Outcome) => void) =>
    new Manual(a.app, s.http).run(a.vault, "fake", "Tablet", report, async () => false);
  await expect(restart(o => { if (o.conflicts.length) throw new Error("UI unavailable"); })).rejects.toThrow("UI unavailable");
  const delivered: string[] = [];
  await restart(o => delivered.push(...o.conflicts.map(c => c.copy)));
  expect(decode(a.files.get(delivered[0]!))).toBe("mine");
  expect((await a.run()).conflicts).toEqual([]);
});

test.skipIf(process.platform !== "linux").each(["link", "unlink"])("F9 owner replacement at %s survives and never becomes the note", async boundary => {
  const a = await device(await server());
  const root = await fs.mkdtemp(join(tmpdir(), "publish-"));
  const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
  const decoy = join(root, ".forge-vault-sync-old");
  let replacement: string | undefined;
  const swap = async (stage: string) => {
    replacement = stage;
    const owner = join(root, "owner");
    await fs.writeFile(owner, "unrelated");
    await fs.rename(owner, stage);
  };
  // Attack the old path operations if present. With unnamed staging,
  // replace an old staging file at the corresponding sync boundary.
  const disk = { ...fs,
    async open(name: string, flags: string | number, mode?: number) {
      const file = await fs.open(name, flags, mode);
      if (typeof flags === "number") {
        const sync = file.sync.bind(file), close = file.close.bind(file);
        file.sync = async () => {
          await sync();
          expect((await file.stat()).nlink).toBe(0);
          if (boundary === "link") await swap(decoy);
        };
        file.close = async () => {
          await close();
          if (boundary === "unlink") await swap(decoy);
        };
      }
      return file;
    },
    async link(stage: string, dest: string) {
      if (boundary === "link") await swap(stage);
      await fs.link(stage, dest);
    },
    async unlink(stage: string) {
      if (boundary === "unlink") await swap(stage);
      await fs.unlink(stage);
    },
  };
  try {
    const vault = new Notes(host as unknown as Vault, disk);
    await fs.writeFile(decoy, "old");
    const result = await vault.replace("x.md", null, bytes("note")).catch(() => false);
    expect(await fs.readFile(replacement!, "utf8")).toBe("unrelated");
    const path = join(root, "x.md");
    expect(await fs.readFile(path, "utf8")).toBe("note");
    expect(result).toBe(true);
    expect((await fs.stat(path)).nlink).toBe(1);
    expect((await fs.readdir(root)).sort()).toEqual([".forge-vault-sync-old", "x.md"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux").each(["file", "directory link"])(
  "F6 desktop never writes through a racing %s", async kind => {
    const a = await device(await server());
    const root = await fs.mkdtemp(join(tmpdir(), "publish-"));
    const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
    const path = join(root, "x.md");
    const open = async (name: string, flags: string | number, mode?: number) => {
      const file = await fs.open(name, flags, mode);
      if (typeof flags === "number") {
        const sync = file.sync.bind(file);
        file.sync = async () => {
          await sync();
          expect(await fs.readdir(root)).toEqual([]);
          if (kind === "file") await fs.writeFile(path, "owner");
          else await fs.symlink(root, path);
        };
      }
      return file;
    };
    try {
      const vault = new Notes(host as unknown as Vault, { ...fs, open });
      await expect(vault.replace("x.md", null, bytes("newer"))).rejects.toThrow("could not be confirmed");
      if (kind === "file") expect(await fs.readFile(path, "utf8")).toBe("owner");
      else expect(await fs.readlink(path)).toBe(root);
      expect(await fs.readdir(root)).toEqual(["x.md"]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

test.each(["create","replacement","published copy"])("F7 holds rolled back %s across later sync", async kind => {
  const s = await server(), a = await device(s);
  if (kind === "published copy") a.files.set("README.md", bytes("mine"));
  const first = await a.run();
  const path = first.conflicts[0]?.copy ?? "README.md";
  if (kind === "replacement") {
    await s.put(path, "second");
    await a.run();
  }
  await a.run();
  const before = s.head;
  if (kind === "replacement") a.files.set(path, bytes("initial"));
  else a.files.delete(path);
  const result = await a.run();
  expect(result.status).toBe("approval");
  expect(result.approvals[0]?.paths).toContain(path);
  expect(s.head).toBe(before);
  expect((await a.run(true)).status).toBe("synced");
  expect(s.read(path)).toBe(kind === "replacement" ? "initial" : "");
});

test.skipIf(process.platform !== "linux").each(["unsupported", "before link", "after link"])(
  "F9 desktop publication interrupted (%s)", async boundary => {
    const a = await device(await server());
    const root = await fs.mkdtemp(join(tmpdir(), "unsupported-"));
    const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
    const open = async (name: string, flags: string | number, mode?: number) => {
      if (boundary === "unsupported") throw new Error("unsupported");
      const file = await fs.open(name, flags, mode);
      if ((typeof flags === "number") === (boundary === "before link"))
        file.sync = async () => { throw new Error("interrupted"); };
      return file;
    };
    try {
      const vault = new Notes(host as unknown as Vault, { ...fs, open });
      await expect(vault.replace("n.md", null, bytes("new"))).rejects.toThrow("hard link");
      if (boundary === "after link") {
        expect(await fs.readdir(root)).toEqual(["n.md"]);
        const path = join(root, "n.md");
        expect(await fs.readFile(path, "utf8")).toBe("new");
        expect((await fs.stat(path)).nlink).toBe(1);
      } else expect(await fs.readdir(root)).toEqual([]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

test.skipIf(process.platform !== "linux")("Linux unnamed publication falls back to python3 linkat and never falls through on failure", async () => {
  const base = await fs.mkdtemp(join(tmpdir(), "link-helpers-"));
  const root = join(base, "vault"), outside = join(base, "outside");
  try {
    await fs.mkdir(root);
    await fs.mkdir(outside);
    expect(linkHelpers(root, "note.md").map(([command]) => command)).toEqual([
      "/usr/bin/gnuln",
      "/usr/bin/python3",
      "/usr/bin/ln",
    ]);

    const openTmp = async (text: string) => {
      const { O_DIRECTORY, O_RDWR, O_NOFOLLOW } = fsConstants;
      const file = await fs.open(root, 0o20000000 | O_DIRECTORY | O_RDWR | O_NOFOLLOW, 0o600);
      await file.writeFile(bytes(text));
      await file.sync();
      return file;
    };

    const pythonHelper = (name: string, dir = root) =>
      linkHelpers(dir, name).find(([command]) => command === "/usr/bin/python3")!;

    // Falls back past a missing helper to python3 os.link(..., dst_dir_fd, follow_symlinks=True).
    const first = await openTmp("python-fallback");
    try {
      await linkUnnamed(root, "note.md", first.fd, [["/nonexistent/gnuln", []], pythonHelper("note.md")]);
    } finally { await first.close(); }
    expect(await fs.readFile(join(root, "note.md"), "utf8")).toBe("python-fallback");
    expect((await fs.stat(join(root, "note.md"))).nlink).toBe(1);

    // Occupied regular file is not overwritten.
    await fs.writeFile(join(root, "occupied.md"), "owner");
    const second = await openTmp("new");
    try {
      await expect(linkUnnamed(root, "occupied.md", second.fd, [pythonHelper("occupied.md")])).rejects.toThrow("Link failed");
    } finally { await second.close(); }
    expect(await fs.readFile(join(root, "occupied.md"), "utf8")).toBe("owner");

    // Racing directory symlink is not dereferenced or modified.
    await fs.symlink(outside, join(root, "dirlink.md"));
    const third = await openTmp("new");
    try {
      await expect(linkUnnamed(root, "dirlink.md", third.fd, [pythonHelper("dirlink.md")])).rejects.toThrow("Link failed");
    } finally { await third.close(); }
    expect(await fs.readlink(join(root, "dirlink.md"))).toBe(outside);
    expect(await fs.readdir(outside)).toEqual([]);

    // Symlinked root directory is rejected by O_NOFOLLOW.
    const symroot = join(base, "symroot");
    await fs.symlink(outside, symroot);
    const fourth = await openTmp("new");
    try {
      await expect(linkUnnamed(symroot, "escaped.md", fourth.fd, [pythonHelper("escaped.md", symroot)])).rejects.toThrow("Link failed");
    } finally { await fourth.close(); }
    expect(await fs.readdir(outside)).toEqual([]);

    // Non-zero exit stops immediately instead of falling through to a later working helper.
    const fifth = await openTmp("should-not-publish");
    try {
      await expect(linkUnnamed(root, "stopped.md", fifth.fd, [
        ["/usr/bin/python3", ["-I", "-c", "import sys; sys.exit(1)"]],
        pythonHelper("stopped.md"),
      ])).rejects.toThrow("Link failed");
    } finally { await fifth.close(); }
    await expect(fs.lstat(join(root, "stopped.md"))).rejects.toThrow();
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("F7 ordinary restart and remote advances sync normally, deliberate edits survive review", async () => {
  const s = await server(), a = await device(s), b = await device(s);
  await a.run();
  await b.run();
  const restart = async () => {
    const reports: Outcome[] = [];
    await new Manual(a.app, s.http).run(a.vault, "fake", "A", o => reports.push(o), async () => false);
    return reports.at(-1)!;
  };
  expect((await restart()).status).toBe("synced");
  for (const edit of ["next", "third"]) {
    b.files.set("README.md", bytes(edit));
    await b.run(true);
    expect((await restart()).status).toBe("synced");
    expect(decode(a.files.get("README.md"))).toBe(edit);
  }
  a.files.set("README.md", bytes("initial"));
  await s.put("README.md", "fourth");
  expect((await restart()).status).toBe("approval");
  expect(s.read("README.md")).toBe("fourth");
  a.files.set("README.md", bytes("third"));
  expect((await restart()).status).toBe("synced");
  expect(decode(a.files.get("README.md"))).toBe("fourth");
  a.files.set("README.md", bytes("new edit"));
  expect((await restart()).status).toBe("approval");
  expect((await a.run(true)).status).toBe("synced");
  expect(s.read("README.md")).toBe("new edit");
  expect((await b.run()).status).toBe("synced");
  expect(decode(b.files.get("README.md"))).toBe("new edit");
});

test("F7 stale rollback grant cannot approve another version or remote head", async () => {
  const s = await server(), a = await device(s);
  await a.run();
  await s.put("README.md", "new");
  await a.run();
  a.files.delete("README.md");
  let prompts = 0;
  await a.manual.run(a.vault, "fake", "A", () => {}, async () => {
    prompts++;
    if (prompts > 1) return false;
    await s.put("another.md", "remote");
    a.files.set("README.md", bytes("initial"));
    return true;
  });
  expect(prompts).toBe(2);
  expect(s.read("README.md")).toBe("new");
});

async function libraryServer() {
  const s = await server(), git = s.http;
  const assets = new Map<string, Uint8Array>();
  let created = false, uploads = 0;
  s.http = async request => {
    const url = new URL(request.url);
    if (!url.pathname.includes("/releases")) return git(request);
    if (s.offline) throw new Error("offline");
    if (url.pathname.endsWith("/releases")) {
      if (request.method === "POST") {
        created = true;
        throw new Error("lost release response");
      }
      return respond(200, created ? [{ id: 1, tag_name: "library-0001", draft: false }] : []);
    }
    if (url.pathname.endsWith("/1/assets")) {
      if (request.method === "POST") {
        uploads++;
        assets.set(url.searchParams.get("name")!, new Uint8Array(request.body as ArrayBuffer));
        throw new Error("lost asset response");
      }
      return respond(200, [...assets].map(([name, data], i) => ({
        name, id: i + 1, state: "uploaded", digest: "sha256:" + digest(data), size: data.length,
      })));
    }
    const data = [...assets.values()][Number(url.pathname.split("/").pop()) - 1]!;
    if (!request.headers?.Range) return respond(200, data);
    const [start, end] = request.headers.Range.slice(6).split("-").map(Number);
    return respond(206, data.slice(start, end! + 1), { "content-range": "bytes " + start + "-" + end + "/" + data.length });
  };
  return { s, assets, count: () => uploads, index: () => JSON.parse(s.read(".library/index.json")) };
}

async function libraryDevice(s: Server) {
  const d = await device(s);
  const pending: string[] = [];
  const sync = async (mode: Selection["mode"] = "all", approve = true, intentional = false) => {
    pending.length = 0;
    await d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => true, {
      selection: { mode, folders: ["Books"] }, vault: d.vault, progress() {},
      pending: message => pending.push(message), review: async () => intentional, remove: async () => approve,
    });
  };
  return { ...d, sync, pending };
}

test("library opt-in, offline retry, duplicate books, move and reviewed removal after lost replies", async () => {
  const { s, count, index } = await libraryServer();
  const a = await libraryDevice(s), b = await libraryDevice(s);
  a.files.set("A.pdf", bytes("one"));
  a.files.set("B.PDF", bytes("one"));
  await a.sync("none");
  expect(count()).toBe(0);
  s.offline = true;
  await expect(a.sync()).rejects.toThrow();
  s.offline = false;
  s.refused = true;
  s.lost = true;
  await a.sync();
  expect(count()).toBe(1);
  expect(index()["A.pdf"]).toEqual(index()["B.PDF"]);
  expect(s.read("concurrent.md")).toBe("other");
  await b.sync("chosen");
  expect(b.files.has("A.pdf")).toBe(false);
  await b.sync();
  expect(decode(b.files.get("A.pdf"))).toBe("one");
  a.files.delete("A.pdf");
  a.files.set("C.pdf", bytes("one"));
  await a.sync();
  expect(Object.keys(index()).sort()).toEqual(["B.PDF","C.pdf"]);
  a.files.delete("C.pdf");
  await a.sync("all", false);
  expect(index()["C.pdf"]).toBeDefined();
  await a.sync();
  expect(Object.keys(index())).toEqual(["B.PDF"]);
  expect(count()).toBe(1);
  await b.sync();
  expect(b.pending.join()).toContain("Removed remotely");
  expect(b.files.has("A.pdf")).toBe(true);
});

test("concurrent books preserve both versions and Android never reads over-limit additions", async () => {
  const { s, count, index } = await libraryServer();
  const a = await libraryDevice(s), b = await libraryDevice(s);
  a.files.set("a.epub", bytes("theirs"));
  b.files.set("a.epub", bytes("mine"));
  b.files.set("big.pdf", new Uint8Array(20 * 1024 ** 2 + 1));
  await a.sync();
  await b.sync();
  expect(b.pending.join()).toContain("computer");
  expect(b.adapter.readBinary).not.toHaveBeenCalledWith("big.pdf");
  expect(Object.keys(index())).toHaveLength(2);
  expect(index()["a.epub"].sha256).toBe(digest(bytes("theirs")));
  expect(decode(b.files.get("a.epub"))).toBe("mine");
  await b.sync();
  expect(count()).toBe(2);
  expect(Object.keys(index())).toHaveLength(2);
});

test("desktop stages root and nested downloads without linking or unlinking library paths", async () => {
  const { s, index, count } = await libraryServer();
  const root = await fs.mkdtemp(join(tmpdir(), "forge-library-"));
  const file = join(root, "large.pdf");
  try {
    const mobile = await libraryDevice(s);
    mobile.files.set("tablet.pdf", bytes("small"));
    await mobile.sync();
    const host = { configDir: ".obsidian", getAllLoadedFiles: () => [], adapter: {
      getFullPath: () => root, exists: async (p: string) => fs.stat(join(root,p)).then(() => true, () => false),
    } };
    const link = vi.fn(fs.link), unlink = vi.fn(fs.unlink);
    const disk = { ...fs, link, unlink };
    const vault = new Notes(host as unknown as Vault, disk, "manual");
    await fs.writeFile(join(root, "README.md"), "initial");
    const messages: string[] = [];
    const stage = (path: string) => messages.find(m => m.endsWith(": " + path))!.split(" ")[1]!;
    const d = await device(s);
    const run = () => d.manual.run(vault, "fake", "Computer", () => {}, async () => true, {
      selection: { mode: "all", folders: [] }, vault, progress() {}, pending(message) { messages.push(message); }, remove: async () => true,
    });
    const data = new Uint8Array(21 * 1024 * 1024 + 19).fill(42);
    await fs.writeFile(file, data);
    await fs.writeFile(join(root,"new.bin"), data);
    await run();
    expect(count()).toBe(3);
    await expect(fs.stat(join(root, "tablet.pdf"))).rejects.toThrow();
    const first = stage("tablet.pdf");
    expect(await fs.readFile(join(root, first), "utf8")).toBe("small");
    // Simulate substitution at the staging name before the next pass.
    await fs.writeFile(join(root, first), "owner");
    await run();
    expect(await fs.readFile(join(root, first), "utf8")).toBe("owner");
    expect(messages.join()).toContain("Changed or missing staging file");
    for (const [source] of link.mock.calls) expect(String(source)).not.toMatch(/\.part$/);
    for (const [source] of unlink.mock.calls) expect(String(source)).not.toMatch(/\.part$/);
    messages.length = 0;
    expect(index()["large.pdf"].size).toBe(data.length);
    expect(index()["new.bin"].sha256).toBe(digest(data));
    expect(s.read("new.bin")).toBe("");
    await s.put(".library/index.json", JSON.stringify({ ...index(), "Nested/copy.pdf": index()["tablet.pdf"] }));
    await fs.writeFile(join(root,"tablet.pdf"), bytes("occupied"));
    await expect(vault.createLibrary("tablet.pdf", bytes("new"))).rejects.toThrow();
    expect(await fs.readFile(join(root,"tablet.pdf"), "utf8")).toBe("occupied");
    await fs.unlink(join(root,"tablet.pdf"));
    await fs.unlink(file);
    const other = await device(s);
    await other.manual.run(vault, "fake", "Desktop2", () => {}, async () => true, {
      selection: { mode: "all", folders: [] }, vault, progress() {}, pending(message) { messages.push(message); }, remove: async () => true,
    });
    await expect(fs.stat(file)).rejects.toThrow();
    expect(digest(await fs.readFile(join(root, stage("large.pdf"))))).toBe(digest(data));
    const temp = stage("Nested/copy.pdf");
    expect(await fs.readFile(join(root, temp), "utf8")).toBe("small");
    expect(await vault.staged(temp, 5)).toBe(true);
    await expect(fs.stat(join(root, "Nested"))).rejects.toThrow();
    await fs.rename(join(root, stage("tablet.pdf")), join(root, "tablet.pdf"));
    await run();
    await fs.writeFile(join(root,"tablet.pdf"), "edited");
    await run();
    expect(index()["tablet.pdf"].sha256).toBe(digest(bytes("edited")));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 20000);

test("replan after a concurrent index addition with an asset outside the cached listing", async () => {
  const { s, index } = await libraryServer();
  const first = await libraryDevice(s);
  const transport = s.http;
  let raced = false;
  s.http = async req => {
    if (!raced && req.method === "PATCH") {
      raced = true;
      first.files.set("other.pdf", bytes("different"));
      await first.sync();
    }
    return transport(req);
  };
  const second = await libraryDevice(s);
  second.files.set("local.pdf", bytes("local"));
  await second.sync();
  expect(raced).toBe(true);
  expect(Object.keys(index()).sort()).toEqual(["local.pdf", "other.pdf"]);
  expect(decode(second.files.get("other.pdf"))).toBe("different");
});

test("edit during upload leaves the stale asset unindexed and retries with the new bytes", async () => {
  const { s, index } = await libraryServer();
  const a = await libraryDevice(s);
  a.files.set("edit.pdf", bytes("old"));
  const read = a.adapter.readBinary.getMockImplementation()!;
  a.adapter.readBinary.mockImplementation(async p => {
    const data = await read(p);
    if (p === "edit.pdf") a.files.set(p, bytes("new"));
    return data;
  });
  await expect(a.sync()).rejects.toThrow("changed during upload");
  expect(s.read(".library/index.json")).toBe("");
  await a.sync();
  expect(index()["edit.pdf"].sha256).toBe(digest(bytes("new")));
});

test("Android accepts exactly 20 MiB and skips one extra byte before reading", async () => {
  const { s, index } = await libraryServer();
  const a = await libraryDevice(s);
  const limit = 20 * 1024 * 1024;
  a.files.set("limit.pdf", new Uint8Array(limit));
  a.files.set("above.epub", new Uint8Array(limit + 1));
  await a.sync();
  expect(index()["limit.pdf"].size).toBe(limit);
  expect(index()["above.epub"]).toBeUndefined();
  expect(a.adapter.readBinary).not.toHaveBeenCalledWith("above.epub");
}, 15000);

test("partial Android publication after restart cannot overwrite the indexed book", async () => {
  const { s, index, count } = await libraryServer();
  const a = await libraryDevice(s), b = await libraryDevice(s);
  a.files.set("book.pdf", bytes("complete"));
  await a.sync();
  const create = b.host.createBinary;
  b.host.createBinary = async (path, data) => {
    if (path !== "book.pdf") return create(path, data);
    b.files.set(path, bytes("part"));
    throw new Error("stop");
  };
  await expect(b.sync()).rejects.toThrow("stop");
  b.host.createBinary = create;
  await b.sync();
  expect(b.pending.join()).toContain("incomplete download");
  expect(count()).toBe(1);
  expect(index()["book.pdf"].sha256).toBe(digest(bytes("complete")));
  expect(decode(b.files.get("book.pdf"))).toBe("part");
});

test("Android resumes after offline restart, preserves changed staging and recognizes manual placement", async () => {
  const { s, assets, index, count } = await libraryServer();
  const a = await libraryDevice(s);
  a.files.set("seed.pdf", bytes("seed"));
  await a.sync();
  const path = "large.pdf", data = new Uint8Array(4 * CHUNK + 417).fill(37);
  const sha256 = digest(data), name = sha256 + ".pdf";
  assets.set(name, data);
  await s.put(".library/index.json", JSON.stringify({
    [path]: { size: data.length, sha256, asset: "library-0001/" + name },
  }));
  const d = await device(s);
  const starts: number[] = [], pending: string[] = [];
  let offline = true;
  const http: Http = async req => {
    if (req.headers?.Range) {
      const start = Number(req.headers.Range.slice(6).split("-")[0]);
      starts.push(start);
      if (offline && start === 2 * CHUNK) throw new Error("offline");
    }
    return s.http(req);
  };
  Object.assign(d.adapter, {
    getResourcePath: (p: string) => "https://localhost/" + p,
    writeBinary: async (p: string) => d.files.set(p, new Uint8Array()),
    appendBinary: async (p: string, buf: ArrayBuffer) => {
      const old = d.files.get(p)!;
      const next = new Uint8Array(old.length + buf.byteLength);
      next.set(old);
      next.set(new Uint8Array(buf), old.length);
      d.files.set(p, next);
    },
  });
  vi.stubGlobal("fetch", async (url: URL) => {
    const file = d.files.get(url.pathname.slice(1))!;
    let offset = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (offset >= file.length) return controller.close();
        controller.enqueue(file.subarray(offset, offset + CHUNK));
        offset += CHUNK;
      },
    }));
  });
  const run = () => {
    pending.length = 0;
    const vault = new Notes(d.host as unknown as Vault, null);
    return new Manual(d.app, http).run(vault, "fake", "Tablet", () => {}, async () => true, {
      vault, selection: { mode: "all", folders: [] }, pending: message => pending.push(message),
      progress() {}, remove: async () => { throw new Error("unexpected removal"); },
    });
  };
  const stages = () => [...d.files.keys()].filter(p => p.endsWith(".part"));
  try {
    await expect(run()).rejects.toThrow("offline");
    const partial = stages()[0]!;
    d.files.set(partial, bytes("owner edit"));
    offline = false;
    await run();
    expect(starts).toEqual([0, CHUNK, 2*CHUNK, 2*CHUNK, 3*CHUNK, 4*CHUNK]);
    expect(decode(d.files.get(partial))).toBe("owner edit");
    const completed = stages()[1]!;
    expect(pending.join()).toContain(completed);
    expect(pending.join()).toContain(path);
    d.files.get(completed)![0] = 42;
    await run();
    expect(d.files.get(completed)![0]).toBe(42);
    const valid = stages()[2]!;
    expect(digest(d.files.get(valid)!)).toBe(sha256);
    d.files.set(path, d.files.get(valid)!);
    d.files.delete(valid);
    starts.length = 0;
    await run();
    expect(starts).toEqual([]);
    expect(pending).toEqual([]);
    expect(count()).toBe(1);
    expect(index()[path].sha256).toBe(sha256);
    expect(d.adapter.readBinary).not.toHaveBeenCalledWith(path);
  } finally { vi.unstubAllGlobals(); }
}, 20000);

test.each(["race", "crash", "revert"])("downloaded bytes never replace a concurrent removal or revert (%s)", async mode => {
  const { s, index, count } = await libraryServer();
  const a = await libraryDevice(s), b = await libraryDevice(s);
  const path = "book.pdf";
  let replacement = "{}";
  if (mode === "revert") {
    a.files.set(path, bytes("earlier"));
    await a.sync();
    await b.sync();
    replacement = JSON.stringify(index());
    b.files.delete(path);
  }
  a.files.set(path, bytes("download"));
  await a.sync();
  const uploads = count();
  const create = b.host.createBinary;
  b.host.createBinary = async (p, data) => {
    await create(p, data);
    if (p !== path) return;
    if (mode === "crash") throw new Error("crash");
    await s.put(".library/index.json", replacement);
  };
  if (mode === "crash") {
    await expect(b.sync()).rejects.toThrow("crash");
    await s.put(".library/index.json", replacement);
  }
  await b.sync();
  await b.sync();
  expect(index()).toEqual(JSON.parse(replacement));
  expect(count()).toBe(uploads);
  expect(decode(b.files.get(path))).toBe("download");
  expect(b.pending.join()).toContain(mode === "revert" ? "Remote update" : "Removed remotely");
});

test("completed Android download accepts later edits and preserves concurrent edits", async () => {
  const { s, index } = await libraryServer();
  const a = await libraryDevice(s), b = await libraryDevice(s);
  const path = "book.pdf";
  a.files.set(path, bytes("start"));
  await a.sync();
  await b.sync();
  b.files.set(path, bytes("edit"));
  await b.sync("all", true, true);
  expect(index()[path].sha256).toBe(digest(bytes("edit")));
  const c = await libraryDevice(s);
  await c.sync();
  await c.sync();
  b.files.set(path, bytes("theirs"));
  c.files.set(path, bytes("mine"));
  await b.sync("all", true, true);
  await c.sync("all", true, true);
  expect(index()[path].sha256).toBe(digest(bytes("theirs")));
  const copy = Object.keys(index()).find(p => p.includes("conflict"))!;
  expect(index()[copy].sha256).toBe(digest(bytes("mine")));
});

test("excluding a synced file retains its base across a remote removal", async () => {
  const { s, index, count } = await libraryServer();
  const a = await libraryDevice(s), b = await libraryDevice(s);
  a.files.set("outside.pdf", bytes("book"));
  await a.sync();
  await b.sync();
  await b.sync("chosen");
  a.files.delete("outside.pdf");
  await a.sync();
  await b.sync("chosen");
  await b.sync("all");
  expect(index()).toEqual({});
  expect(count()).toBe(1);
  expect(b.pending.join()).toContain("Removed remotely");
  expect(decode(b.files.get("outside.pdf"))).toBe("book");
});

async function reviewDevice(s: Server, desktop = false) {
  const d = await device(s);
  const review = vi.fn(async (_change: LibraryReview) => false);
  const stages: Uint8Array[] = [];
  const hash = vi.fn(async (path: string) => digest(d.files.get(path)!));
  const pending: string[] = [];
  const run = async (mode: Selection["mode"] = "all") => {
    pending.length = 0;
    const vault = new Notes(d.host as unknown as Vault, null);
    if (desktop) {
      Object.defineProperty(vault, "mobile", { value: false });
      vault.localHash = hash;
      vault.stageDesktop = async transfer => {
        const name = ".forge-vault-sync-" + stages.length + ".part";
        await transfer(async chunk => {
          const data = new Uint8Array(chunk);
          d.files.set(name, data);
          stages.push(data);
        });
        return name;
      };
    }
    const ui = { vault, selection: { mode, folders: [] }, progress() {}, review,
      pending: (line: string) => pending.push(line), remove: async () => true };
    await new Manual(d.app, s.http).run(vault, "fake", "Device", () => {}, async () => true, ui);
  };
  return { ...d, run, stages, hash, pending, review };
}

test.each([true, false])("F1 earlier manual placement survives later staging, restart and reselection (removed=%s)", async removed => {
  const { s, index } = await libraryServer();
  const a = await libraryDevice(s), b = await reviewDevice(s, true);
  const path = "book.pdf";
  for (const version of ["A","B"]) {
    a.files.set(path, bytes(version));
    await a.sync();
    await b.run();
  }
  expect(b.stages.map(decode)).toEqual(["A","B"]);
  if (removed) { a.files.delete(path); await a.sync(); }
  const expected = index();
  b.files.set(path, b.stages[0]!);
  for (const mode of ["chosen","all","all","chosen","all"] as const) {
    await b.run(mode);
    expect(index()).toEqual(expected);
  }
  expect(decode(b.files.get(path))).toBe("A");
});

test.each(["comp", "xorn!!", null])("F7 committed Android download rolls back to %s", async value => {
  const { s, index, count } = await libraryServer();
  const a = await libraryDevice(s), b = await reviewDevice(s);
  const path = "book.pdf";
  a.files.set(path, bytes("complete"));
  await a.sync();
  await b.run();
  await b.run();
  if (value) b.files.set(path, bytes(value));
  else b.files.delete(path);
  await b.run();
  await b.run();
  expect(index()[path]?.sha256).toBe(digest(bytes("complete")));
  expect(count()).toBe(1);
  expect(b.review).toHaveBeenCalledTimes(2);
});

test("F8 transient desktop hash failure preserves base after remote removal", async () => {
  const { s, index } = await libraryServer();
  const a = await libraryDevice(s), b = await reviewDevice(s, true);
  const path = "book.pdf";
  a.files.set(path, bytes("same"));
  b.files.set(path, bytes("same"));
  await a.sync();
  await b.run();
  b.hash.mockRejectedValueOnce(new Error("unreadable"));
  await b.run();
  expect(b.pending.join()).toContain("could not be verified");
  a.files.delete(path);
  await a.sync();
  await b.run();
  expect(index()).toEqual({});
});

test.each(["edit", "delete", "remote"])("F7 rejects stale approval after %s during review", async action => {
  const { s, index } = await libraryServer();
  const a = await libraryDevice(s), b = await reviewDevice(s);
  const path = "book.pdf", original = digest(bytes("start"));
  a.files.set(path, bytes("start"));
  await a.sync();
  await b.run();
  if (action === "delete") b.files.delete(path);
  else b.files.set(path, bytes("local"));
  const head = s.head;
  b.review.mockImplementationOnce(async change => {
    expect(change).toEqual({ path, head, intended: original, base: original, remote: original,
      local: action === "delete" ? null : digest(bytes("local")) });
    if (action === "remote") {
      a.files.set(path, bytes("other"));
      await a.sync();
    } else b.files.set(path, bytes("later"));
    return true;
  });
  await expect(b.run()).rejects.toThrow("changed during review");
  await b.run();
  expect(b.review).toHaveBeenCalledTimes(2);
  expect(index()[path].sha256).toBe(action === "remote" ? digest(bytes("other")) : original);
  expect(Object.keys(index())).toEqual([path]);
});

test("F7 approves intentional removal after a declined missing-file review", async () => {
  const { s, index } = await libraryServer();
  const a = await libraryDevice(s), b = await reviewDevice(s);
  a.files.set("book.pdf", bytes("start"));
  await a.sync();
  await b.run();
  b.files.delete("book.pdf");
  await b.run();
  expect(index()["book.pdf"]).toBeDefined();
  b.review.mockResolvedValueOnce(true);
  await b.run();
  expect(index()).toEqual({});
});

test("F6 independent verified downloads allow removals, uncertain moves name the blocker", async () => {
  const { s, index } = await libraryServer();
  const a = await libraryDevice(s), b = await reviewDevice(s, true);
  b.files.set("old.pdf", bytes("book"));
  await b.run();
  a.files.set("new.pdf", bytes("other"));
  await a.sync();
  b.files.delete("old.pdf");
  await b.run();
  expect(b.pending.join()).toContain("new.pdf");
  expect(Object.keys(index())).toEqual(["new.pdf"]);
  a.files.delete("new.pdf");
  a.files.set("possible-move.epub", new Uint8Array(21 * 1024 * 1024));
  await a.sync();
  expect(a.pending.find(line => line.includes("waiting for review"))).toContain("possible-move.epub");
  expect(index()["new.pdf"]).toBeDefined();
});

test.each(["removed", "reverted", "edited"])("F10 accepted library push survives a crash before journal settlement (%s)", async mode => {
  const { s, index } = await libraryServer();
  const d = await reviewDevice(s, true);
  const path = "book.pdf";
  let replacement = "{}";
  if (mode === "reverted") {
    d.files.set(path, bytes("earlier"));
    await d.run();
    replacement = JSON.stringify(index());
  }
  d.files.set(path, bytes("uploaded"));
  const before = s.pushes;
  const save = Journal.prototype.save;
  const spy = vi.spyOn(Journal.prototype, "save").mockImplementation(async function(this: Journal, state) {
    if (s.pushes > before) throw new Error("crash after publication");
    await save.call(this, state);
  });
  try { await expect(d.run()).rejects.toThrow("crash after publication"); }
  finally { spy.mockRestore(); }
  expect(index()[path].sha256).toBe(digest(bytes("uploaded")));
  await s.put(".library/index.json", replacement);
  if (mode === "edited") d.files.set(path, bytes("later local edit"));
  await d.run("chosen");
  await d.run();
  await d.run();
  if (mode === "edited") {
    expect(index()[path].sha256).toBe(digest(bytes("later local edit")));
  } else {
    expect(index()).toEqual(JSON.parse(replacement));
    expect(d.pending.join()).toContain(mode === "removed" ? "Removed remotely" : "Remote update");
    expect(decode(d.files.get(path))).toBe("uploaded");
  }
});

test.each(["unchanged", "advanced"])("F10 crash before PATCH never confirms an unaccepted upload (%s main)", async mode => {
  const { s, index, count } = await libraryServer();
  const d = await reviewDevice(s, true);
  d.files.set("book.pdf", bytes("new"));
  const save = Journal.prototype.save;
  const spy = vi.spyOn(Journal.prototype, "save").mockImplementation(async function(this: Journal, state) {
    await save.call(this, state);
    if (state.libraryPushes?.length) throw new Error("crash before PATCH");
  });
  try { await expect(d.run()).rejects.toThrow("crash before PATCH"); }
  finally { spy.mockRestore(); }
  expect(s.pushes).toBe(0);
  if (mode === "advanced") await s.put("unrelated.md", "other");
  await d.run();
  expect(index()["book.pdf"].sha256).toBe(digest(bytes("new")));
  expect(count()).toBe(1);
  expect((await new Journal(connection(d.app)!).load()).libraryPushes).toBeUndefined();
});

async function desktop(s: Server, root: string, platform: string) {
  const d = await device(s);
  const host = { ...d.host, adapter: { ...d.adapter, getFullPath: () => root,
    exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
  const vault = new Notes(host as unknown as Vault, fs, platform);
  const run = async (approve = false, library = false) => {
    let result!: Outcome;
    const pending: string[] = [];
    await new Manual(d.app, s.http).run(vault, "fake", "Computer", r => { result = r; }, async () => approve,
      library ? { vault, selection: { mode: "all", folders: [] }, pending: m => pending.push(m),
        progress() {}, remove: async () => false } : undefined);
    return { ...result, pending };
  };
  return { ...d, vault, run };
}

test.each(["manual"])("%s desktop manual placement and Ubuntu Git round trip", async platform => {
  const root = await fs.mkdtemp(join(tmpdir(), "desktop-"));
  try {
    const s = await server(), android = await device(s);
    android.files.set("Note.md", bytes("Android\r\n"));
    await android.run();
    const d = await desktop(s, root, platform);
    const note = join(root, "Note.md");
    await fs.writeFile(join(root, "independent.md"), "upload");
    const first = (await d.run()).review!;
    expect(s.read("independent.md")).toBe("upload");
    expect(first.head).toBe(s.head);
    expect(await fs.readdir(root)).toEqual(["independent.md"]);
    for (const action of first.actions) await fs.writeFile(join(root, action.path), action.bytes!, { flag: "wx" });
    expect(await fs.readFile(note, "utf8")).toBe("Android\r\n");
    const count = s.pushes;
    expect((await d.run()).status).toBe("synced");
    expect(s.pushes).toBe(count);
    await fs.writeFile(note, "desktop");
    expect((await d.run()).approvals[0]?.direction).toBe("rollback");
    await d.run(true);
    await android.run(true);
    expect(decode(android.files.get("Note.md"))).toBe("desktop");
    android.files.set("Note.md", bytes("second"));
    await android.run(true);
    const second = (await d.run()).review!.actions[0]!;
    expect(decode(second.bytes!)).toBe("second");
    expect(decode(second.expected!)).toBe("desktop");
    await fs.writeFile(note, "external edit");
    const conflict = (await d.run(true)).review!;
    const original = conflict.actions.find(a => a.path === "Note.md")!;
    expect(await fs.readFile(note, "utf8")).toBe("external edit");
    expect(decode(conflict.actions.find(a => a.path === original.copy)!.bytes!)).toBe("external edit");
    await fs.rename(note, join(root, original.copy!));
    await fs.writeFile(note, original.bytes!, { flag: "wx" });
    await d.run();
    expect(s.read(original.copy!)).toBe("external edit");
    expect(s.read("Note.md")).toBe("second");

    // A Git client on Ubuntu edits main independently of Obsidian.
    await s.put("MiXeD/Work.md", "ubuntu");
    s.entries().push({ path: "MiXeD", type: "tree", mode: "040000", sha: s.hash() });
    const nested = (await d.run()).review!.actions[0]!;
    expect(nested.path).toBe("MiXeD/Work.md");
    await fs.mkdir(join(root, "MiXeD"));
    const work = join(root, nested.path);
    await fs.writeFile(work, nested.bytes!);
    expect((await d.run()).status).toBe("synced");
    await fs.writeFile(work, "desktop nested");
    await d.run(true);
    expect(s.read(nested.path)).toBe("desktop nested");
    await s.put(nested.path, "ubuntu again");
    const next = (await d.run()).review!.actions[0]!;
    expect(decode(next.bytes!)).toBe("ubuntu again");
    await fs.writeFile(work, next.bytes!);
    expect((await d.run()).status).toBe("synced");
    await s.put("MiXeD/work.md", "other");
    expect((await d.run()).skipped).toContain(nested.path);
    expect(await fs.readFile(work, "utf8")).toBe("ubuntu again");
    expect(d.files.size).toBe(0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("old manual download cannot silently resurrect a deletion or reuse approval on a new head", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "stale-"));
  try {
    const s = await server(), d = await desktop(s, root, "manual");
    const offered = (await d.run()).review!.actions[0]!;
    await s.put("README.md", null);
    await fs.writeFile(join(root, offered.path), offered.bytes!);
    const grant = vi.fn(async () => {
      if (grant.mock.calls.length > 1) return false;
      await s.put("elsewhere.md", "other");
      return true;
    });
    await d.manual.run(d.vault, "fake", "Desktop", () => {}, grant);
    expect(grant).toHaveBeenCalledTimes(2);
    expect((await d.run()).approvals[0]?.direction).toBe("placement");
    expect(s.entries().some(e => e.path === offered.path)).toBe(false);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.each(["manual", ...(["linux", "win32", "darwin"].includes(process.platform) ? [process.platform] : [])])(
  "%s desktop PDF and EPUB placement and no-op retry", async platform => {
    const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "books-"));
    try {
      const { s, count } = await libraryServer(), a = await libraryDevice(s);
      a.files.set("Book.pdf", bytes("pdf"));
      a.files.set("Book.epub", bytes("epub"));
      await a.sync();
      const d = await desktop(s, root, platform);
      await fs.writeFile(join(root, "README.md"), "initial");
      const { pending } = await d.run(false, true);
      for (const ext of ["pdf", "epub"]) {
        const name = "Book." + ext, file = join(root, name);
        if (platform === "manual") {
          await expect(fs.stat(file)).rejects.toThrow();
          const stage = pending.find(m => m.endsWith(": " + name))!.split(" ")[1]!;
          await fs.rename(join(root, stage), file);
        }
        expect(await fs.readFile(file, "utf8")).toBe(ext);
        expect((await fs.stat(file)).nlink).toBe(1);
      }
      const head = s.head;
      expect((await d.run(false, true)).pending).toEqual([]);
      expect(s.head).toBe(head);
      expect(count()).toBe(2);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30000);

test.skipIf(process.platform !== "linux")("Linux rejects corrupt books and occupied destinations before publication", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "books-"));
  try {
    const { vault } = await desktop(await server(), root, "linux");
    const file = join(root, "test.pdf");
    const race = vi.fn(async () => fs.writeFile(file, "owner"));
    for (const value of ["bad", "pdf"]) {
      await expect(vault.publishBook("test.pdf", 3, digest(bytes("pdf")),
        append => append(bytes(value).slice().buffer), race)).rejects.toThrow();
    }
    expect(race).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(file, "utf8")).toBe("owner");
    expect(await fs.readdir(root)).toEqual(["test.pdf"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("desktop merged review preserves both inputs and a placed merge publishes once", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "merge-"));
  try {
    const s = await server(), d = await desktop(s, root, "manual");
    const file = join(root, "README.md");
    await s.put("README.md", "one\ntwo\nthree\n");
    await fs.writeFile(file, s.read("README.md"));
    await d.run();
    await fs.writeFile(file, "local\ntwo\nthree\n");
    await s.put("README.md", "one\ntwo\nremote\n");
    const action = (await d.run()).review!.actions[0]!;
    expect(decode(action.incoming!)).toBe(s.read("README.md"));
    expect(decode(action.expected!)).toBe(await fs.readFile(file, "utf8"));
    expect(decode(action.bytes!)).toBe("local\ntwo\nremote\n");
    await fs.writeFile(file, action.bytes!);
    expect((await d.run()).status).toBe("synced");
    expect(s.read("README.md")).toBe("local\ntwo\nremote\n");
    expect((await d.run()).status).toBe("synced");
    expect(s.pushes).toBe(1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("matching notes retain deletion history while another desktop pull waits", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "partial-"));
  try {
    const s = await server(), d = await desktop(s, root, "manual");
    await s.put("pending.md", "later");
    await fs.writeFile(join(root, "README.md"), "initial");
    expect((await d.run()).review!.actions).toHaveLength(1);
    await s.put("README.md", null);
    expect((await d.run()).review!.actions.find(a => a.path === "README.md")?.bytes).toBeNull();
    expect(s.pushes).toBe(0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("moving a file aside during review cannot delete a reverted Git version", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "revert-"));
  try {
    const s = await server(), d = await desktop(s, root, "manual");
    const path = join(root, "README.md");
    await fs.writeFile(path, "initial");
    await d.run();
    await s.put("README.md", "incoming");
    expect((await d.run()).review!.actions).toHaveLength(1);
    await fs.rename(path, join(root, ".backup"));
    await s.put("README.md", "initial");
    expect((await d.run()).approvals[0]?.direction).toBe("placement");
    expect(s.pushes).toBe(0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("Android nested note round trip with desktop and a parent swap during review", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "nested-"));
  const vault = join(root, "vault"), other = join(root, "other");
  try {
    await fs.mkdir(vault);
    await fs.mkdir(other);
    const s = await server(), android = await device(s);
    const path = "Notes/Todo.md";
    s.entries().push({ path: "Notes", type: "tree", mode: "040000", sha: s.hash() });
    Object.assign(android.adapter, {
      list: async (dir: string) => dir === "/" ?
        { files: [...android.files.keys()].filter(p => !p.includes("/")), folders: ["Notes"] } :
        { files: [path], folders: [] },
      stat: async (p: string) => p === "Notes" ? { type: "folder", size: 0 } :
        { type: "file", size: android.files.get(p)!.length },
    });
    android.files.set(path, bytes("from Android"));
    await android.run();
    const d = await desktop(s, vault, "manual");
    await fs.writeFile(join(vault, "README.md"), "initial");
    const action = (await d.run()).review!.actions[0]!;
    expect(action.path).toBe(path);
    await fs.mkdir(join(vault, "Notes"));
    await fs.writeFile(join(vault, path), action.bytes!);
    expect((await d.run()).status).toBe("synced");
    await fs.writeFile(join(vault, path), "from computer");
    await d.run(true);
    await android.run(true);
    expect(decode(android.files.get(path))).toBe("from computer");
    android.files.set(path, bytes("second"));
    await android.run(true);
    expect(decode((await d.run()).review!.actions[0]!.bytes!)).toBe("second");
    await fs.writeFile(join(other, "Todo.md"), "outside");
    await fs.rename(join(vault, "Notes"), join(root, "saved"));
    await fs.symlink(other, join(vault, "Notes"), "junction");
    expect((await d.run()).approvals[0]?.direction).toBe("rollback");
    expect((await d.run(true)).skipped).toContain(path);
    expect(await fs.readFile(join(other, "Todo.md"), "utf8")).toBe("outside");
    expect(s.read(path)).toBe("second");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.each(["missing", "reverted", "torn"])("F1 manual note placement survives %s bytes after a successful retry", async fault => {
  const root = await fs.mkdtemp(join(tmpdir(), "rollback-"));
  try {
    const s = await server(), d = await desktop(s, root, "manual");
    const file = join(root, "README.md");
    if (fault === "reverted") {
      await fs.writeFile(file, "initial");
      await d.run();
      await s.put("README.md", "updated");
    }
    const offered = (await d.run()).review!.actions[0]!;
    await fs.writeFile(file, offered.bytes!);
    expect((await d.run()).status).toBe("synced");
    expect((await d.run()).status).toBe("synced");
    if (fault === "missing") await fs.unlink(file);
    else await fs.writeFile(file, fault === "reverted" ? "initial" : "ini");
    const head = s.head;
    expect((await d.run()).approvals).toContainEqual(expect.objectContaining({
      direction: "rollback", expected: await blobSha(offered.bytes!), head,
    }));
    expect(s.head).toBe(head);
    expect(s.read("README.md")).toBe(decode(offered.bytes!));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("F3 a placed conflict download cannot resurrect its deleted GitHub copy", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "conflict-"));
  try {
    const s = await server(), d = await desktop(s, root, "manual");
    await fs.writeFile(join(root, "README.md"), "device");
    const review = (await d.run()).review!;
    const copy = review.actions.find(a => a.path !== "README.md")!;
    for (const action of review.actions) await fs.writeFile(join(root, action.path), action.bytes!);
    expect((await d.run()).status).toBe("synced");
    expect(s.read(copy.path)).toBe("device");
    await s.put(copy.path, null);
    expect((await d.run()).review!.actions[0]?.bytes).toBeNull();
    await fs.unlink(join(root, copy.path));
    expect((await d.run(true)).status).toBe("synced");
    await fs.writeFile(join(root, copy.path), copy.bytes!);
    const head = s.head;
    expect((await d.run()).approvals).toContainEqual(expect.objectContaining({
      direction: "placement", paths: [copy.path], head, expected: null,
    }));
    expect(s.head).toBe(head);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(!["linux", "win32", "darwin"].includes(process.platform)).each(["before", "after"])(
  "desktop book recovery %s publication reuses the saved download", async boundary => {
    const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "book-recovery-"));
    try {
      const { s, count } = await libraryServer(), a = await libraryDevice(s);
      a.files.set("Book.pdf", bytes("verified"));
      await a.sync();
      const d = await desktop(s, root, process.platform);
      await fs.writeFile(join(root, "README.md"), "initial");
      const publish = d.vault.publishBook.bind(d.vault);
      const spy = vi.spyOn(d.vault, "publishBook").mockImplementationOnce(async (path, size, hash, transfer, prepare) => {
        await publish(path, size, hash, transfer, async () => {
          await prepare();
          if (boundary === "before") throw new Error("interrupted");
        });
        throw new Error("interrupted");
      });
      try { await expect(d.run(false, true)).rejects.toThrow(); }
      finally { spy.mockRestore(); }
      const file = join(root, "Book.pdf");
      if (boundary === "before") await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await fs.readFile(file, "utf8")).toBe("verified");
      expect((await new Journal(connection(d.app)!).load()).libraryWrites).toEqual([["Book.pdf", digest(bytes("verified"))]]);
      const head = s.head;
      const clear = vi.spyOn(Chunks.prototype, "clear");
      try {
        expect((await d.run(false, true)).pending).toEqual([]);
        expect(clear).toHaveBeenCalledOnce();
      } finally { clear.mockRestore(); }
      expect(await fs.readFile(file, "utf8")).toBe("verified");
      expect((await new Journal(connection(d.app)!).load()).libraryWrites).toEqual([]);
      expect(s.head).toBe(head);
      expect(count()).toBe(1);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30000);

const recoveryPlatforms = ["darwin"];
if (["linux", "win32"].includes(process.platform)) recoveryPlatforms.push(process.platform);
for (const platform of recoveryPlatforms) {
  const content = platform === "darwin" && process.platform !== "darwin" ? "" : "download";
  test.each(["before", "after", "occupied", "changed upstream"])(
    platform + " root note recovery on host filesystem (%s)", async mode => {
      const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "empty-note-"));
      try {
        const s = await server(), d = await desktop(s, root, platform);
        const path = "Empty.md", dest = join(root, path);
        await fs.writeFile(join(root, "README.md"), "initial");
        await s.put(path, content);
        const replace = d.vault.replace.bind(d.vault);
        const spy = vi.spyOn(d.vault, "replace").mockImplementationOnce(async (...args) => {
          if (mode === "after") await replace(...args);
          throw new Error("interrupted");
        });
        try { await expect(d.run()).rejects.toThrow("interrupted"); }
        finally { spy.mockRestore(); }
        if (mode === "occupied") await fs.writeFile(dest, "owner");
        if (mode === "changed upstream") await s.put(path, "new");
        const head = s.head;
        const result = await d.run();
        if (mode === "occupied" || mode === "changed upstream") {
          expect(result.approvals[0]?.direction).toBe("rollback");
          if (mode === "occupied") expect(await fs.readFile(dest, "utf8")).toBe("owner");
          else await expect(fs.stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          expect(result.status).toBe("synced");
          expect(await fs.readFile(dest, "utf8")).toBe(content);
          expect((await d.run()).status).toBe("synced");
          await fs.writeFile(dest, "editable", { flag: "r+" });
        }
        expect(s.head).toBe(head);
      } finally { await fs.rm(root, { recursive: true, force: true }); }
    }, 30000);
}

test("macOS empty create refuses a late occupant and restricts nonempty placement to Mac roots", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "empty-note-"));
  try {
    const host = { configDir: ".obsidian", adapter: { getFullPath: () => root, exists: async () => false } };
    const open = async (path: string, flags: string | number, mode?: number) => {
      await fs.writeFile(path, "owner", { flag: "wx" });
      return fs.open(path, flags, mode);
    };
    const vault = new Notes(host as unknown as Vault, { ...fs, open }, "darwin");
    expect(await vault.replace("note.md", null, bytes(""))).toBe(false);
    expect(await fs.readFile(join(root, "note.md"), "utf8")).toBe("owner");
    expect(vault.atomicCreate("folder/new.md", bytes(""))).toBe(false);
    expect(vault.atomicCreate("new.md", bytes("x"))).toBe(process.platform === "darwin");
    expect(vault.canPublish("book.pdf")).toBe(process.platform === "darwin");
    expect(await fs.readdir(root)).toEqual(["note.md"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

// Exercise normal Sync now with real pipes, two pinned directories and the
// IndexedDB journal. Only the Darwin child and OS temp location are simulated.
test.skipIf(process.platform !== "linux").each(["transfer", "journal", "occupied", "unsupported", "directory swap", "damaged", "missing"])(
  "Mac normal placement and recovery (%s)", async fault => {
    const parent = await fs.mkdtemp(join(tmpdir(), "mac-sync-"));
    const root = join(parent, "vault");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const spawn = childProcess.spawn, make = fs.mkdtemp;
    try {
      await fs.mkdir(root);
      const { s, count } = await libraryServer(), a = await libraryDevice(s);
      a.files.set("Book.pdf", bytes("verified"));
      a.files.set("Book.epub", bytes("epub"));
      await a.sync();
      const head = s.head;
      const d = await desktop(s, root, "darwin");
      const journal = new Journal(connection(d.app)!);
      const book = join(root, "Book.pdf");
      let interrupt = true;
      let tempPath = "";
      if (fault === "directory swap") {
        const save = Journal.prototype.save;
        vi.spyOn(Journal.prototype, "save").mockImplementation(async function(this: Journal, state) {
          await save.call(this, state);
          if (interrupt && state.libraryWrites?.some(([path]) => path === "Book.pdf")) {
            await fs.rename(tempPath, tempPath + "-moved");
            await fs.mkdir(tempPath, { mode: 0o700 });
            await fs.writeFile(join(tempPath, "owner"), "preserve");
          }
        });
      }
      vi.spyOn(macDirectory, "makeMacDirectory").mockImplementation(async () => {
        const temp = await make(join(parent, "stage-"));
        tempPath = temp;
        if (fault === "unsupported" && interrupt) await fs.chmod(temp, 0o755);
        return temp;
      });
      const child = `
        const fs = require("node:fs"), assert = require("node:assert/strict");
        const root = "/proc/self/fd/3/", temp = "/proc/self/fd/4/";
        assert.notEqual(fs.statSync(root).ino, fs.statSync(temp).ino);
        const read = n => {
          const buf = Buffer.alloc(n);
          return buf.subarray(0, fs.readSync(0, buf));
        };
        let line = "", c;
        while ((c = read(1).toString()) !== "\\n") { assert.ok(c); line += c; }
        const [size, hash, encoded] = JSON.parse(line), dest = decodeURIComponent(encoded);
        const mode = dest === "Book.pdf" ? process.argv[1] : "";
        fs.writeSync(1, Buffer.of(1));
        const data = read(size);
        if (mode === "transfer") process.exit(1);
        assert.equal(require("node:crypto").createHash("sha256").update(data).digest("hex"), hash);
        fs.writeSync(1, Buffer.of(2));
        if (read(1)[0] !== 1 || read(1).length || mode === "journal") process.exit(1);
        if (mode === "occupied") fs.writeFileSync(root + dest, "owner", {flag:"wx"});
        fs.writeFileSync(root + dest, data, {flag:"wx"});
      `;
      const launch = vi.spyOn(childProcess, "spawn").mockImplementation((cmd, args, opts) => {
        expect(cmd).toBe("/usr/bin/osascript");
        expect(JSON.stringify(args)).not.toContain("Book.pdf");
        return spawn(process.execPath, ["-e", child, interrupt ? fault : ""], opts);
      });
      Object.defineProperty(process, "platform", { value: "darwin" });
      expect(d.vault.canPublish("sub/book.pdf")).toBe(false);
      if (fault === "missing" || fault === "damaged") {
        await d.run(false, true);
        if (fault === "missing") await fs.unlink(book);
        else await fs.writeFile(book, "corrupt!");
      } else {
        await expect(d.run(false, true)).rejects.toThrow("manual pulls");
        if (fault === "unsupported") expect(launch).not.toHaveBeenCalled();
        if (fault === "directory swap") expect(await fs.readFile(join(tempPath, "owner"), "utf8")).toBe("preserve");
        if (fault === "journal" || fault === "occupied" || fault === "directory swap")
          expect((await journal.load()).libraryWrites).toContainEqual(["Book.pdf", digest(bytes("verified"))]);
        else expect((await journal.load()).libraryWrites ?? []).toEqual([]);
        if (fault !== "occupied") await expect(fs.stat(book)).rejects.toMatchObject({ code: "ENOENT" });
      }
      interrupt = false;
      const result = await d.run(false, true);
      expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("initial");
      if (["occupied", "missing", "damaged"].includes(fault)) {
        expect(result.pending.join()).toContain("incomplete download");
        if (fault !== "missing") expect(await fs.readFile(book, "utf8")).toBe(fault === "occupied" ? "owner" : "corrupt!");
      } else {
        expect(result.pending).toEqual([]);
        expect(await fs.readFile(book, "utf8")).toBe("verified");
        expect(await fs.readFile(join(root, "Book.epub"), "utf8")).toBe("epub");
        expect((await journal.load()).libraryWrites).toEqual([]);
      }
      expect(count()).toBe(2);
      expect(s.head).toBe(head);
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.restoreAllMocks();
      await fs.rm(parent, { recursive: true, force: true });
    }
  }, 30000);
