import childProcess from "node:child_process";
import { runInNewContext } from "node:vm";
import * as macDirectory from "../src/sync/macDirectory";
import { MacOccupiedError, type MacReplaceResult } from "../src/sync/mac";
import "fake-indexeddb/auto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { Vault } from "obsidian";
import { blobSha, type Approval, type Outcome, type State } from "../src/engine";
import { GitHub } from "../src/github/git";
import type { Http } from "../src/github/http";

import { Manual } from "../src/sync/manual";
import { syncResult } from "../src/sync/scheduler";
import { activate, connection, Journal } from "../src/sync/store";
import { linkHelpers, linkUnnamed, Notes, RMDIR_MAC_SCRIPT } from "../src/sync/vault";
import {
  deleteScript as winDeleteScript,
  replaceScript as winReplaceScript,
  rmdirScript as winRmdirScript,
  script as winPublishScript,
} from "../src/sync/windows";
import { AndroidHost } from "./androidHost";
import { macHost } from "./macHost";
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
  staleHead?: string;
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
    const ref = (sha = this.head) => ({ ref: "refs/heads/main", object: { type: "commit", sha } });
    if (!path) return respond(200, { full_name: "me/test", private: this.private, id: this.id, archived: false, permissions: { push: true } });
    if (path === "/git/ref/heads/main") return respond(200, ref(this.staleHead));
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

async function staleAfterUpload(s: Server, root: string, run: () => Promise<Outcome>) {
  const path = "New note.md";
  await fs.writeFile(join(root, path), "draft");
  const pushes = s.pushes;
  s.staleHead = s.head;
  const first = await run();
  expect(s.read(path)).toBe("draft");
  expect(first).toMatchObject({ status: "retry", retryReason: "history" });
  expect(await fs.readFile(join(root, path), "utf8")).toBe("draft");
  expect((await run()).status).toBe("retry");
  expect(await fs.readFile(join(root, path), "utf8")).toBe("draft");
  s.staleHead = undefined;
  expect((await run()).status).toBe("synced");
  expect(s.pushes - pushes).toBe(1);
  expect(s.read(path)).toBe("draft");
  expect(await fs.readFile(join(root, path), "utf8")).toBe("draft");

  // A normal upload can finish before a later run sees the old parent.
  const parent = s.head;
  const later = "Later note.md";
  await fs.writeFile(join(root, later), "second draft");
  expect((await run()).status).toBe("synced");
  expect(s.read(later)).toBe("second draft");
  s.staleHead = parent;
  expect((await run()).status).toBe("retry");
  expect(await fs.readFile(join(root, later), "utf8")).toBe("second draft");
  s.staleHead = undefined;
  expect((await run()).status).toBe("synced");

  // A deletion reverted between syncs leaves identical bytes at a newer head.
  await s.put(path, null);
  const deleted = s.head;
  await s.put(path, "draft");
  expect((await run()).status).toBe("synced");
  s.staleHead = deleted;
  expect((await run()).status).toBe("retry");
  expect(await fs.readFile(join(root, path), "utf8")).toBe("draft");
  s.staleHead = undefined;

  // A genuine descendant deletion still reaches disk without another push.
  await s.put(path, null);
  expect((await run()).status).toBe("synced");
  expect(await fs.readdir(root)).not.toContain(path);
  expect(await fs.readFile(join(root, later), "utf8")).toBe("second draft");
  expect(s.read(later)).toBe("second draft");
  expect(s.pushes - pushes).toBe(2);
}

test.skipIf(process.platform === "win32")("Mac keeps a new note across stale main reads after upload", async () => {
  const s = await server(), d = await device(s), mac = await macHost();
  try {
    await fs.writeFile(join(mac.root, "README.md"), "initial");
    const run = async () => {
      let outcome!: Outcome;
      await d.manual.run(mac.vault, "fake", "Mac", r => { outcome = r; }, async () => false);
      return outcome;
    };
    expect((await run()).status).toBe("synced");
    await staleAfterUpload(s, mac.root, run);
  } finally { await mac.close(); }
});

test("a second device rejects a rewind after pulling a renamed note", async () => {
  const s = await server(), a = await device(s), b = await device(s);
  a.files.set("Untitled.md", bytes("draft"));
  await a.run();
  const old = s.head;
  a.files.delete("Untitled.md");
  a.files.set("Named.md", bytes("draft"));
  expect((await a.run()).status).toBe("synced");
  expect((await b.run()).status).toBe("synced");
  s.staleHead = old;
  expect((await b.run()).status).toBe("retry");
  expect(decode(b.files.get("Named.md"))).toBe("draft");
  expect(b.files.has("Untitled.md")).toBe(false);
  s.staleHead = undefined;
  expect((await b.run()).status).toBe("synced");
  expect(s.pushes).toBe(2);
});

test("a read older than the push parent cannot settle a lost reply", async () => {
  const s = await server(), a = await device(s);
  const old = s.head;
  await s.put("other.md", "other");
  a.files.set("New.md", bytes("draft"));
  s.lost = true;
  await expect(a.run()).rejects.toThrow("lost");
  s.staleHead = old;
  expect((await a.run()).status).toBe("retry");
  expect((await new Journal(connection(a.app)!).load()).pending?.kind).toBe("push");
  s.staleHead = undefined;
  expect((await a.run()).status).toBe("synced");
  expect(s.pushes).toBe(1);
});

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

test("approval is explicit before notes are deleted on GitHub", async () => {
  const s = await server(), a = await device(s);
  for (let i = 0; i < 5; i++) a.files.set(i + ".md", bytes(String(i)));
  await a.run();
  a.files.delete("1.md");
  a.files.delete("2.md");
  expect((await a.run()).status).toBe("approval");
  expect(s.read("1.md")).toBe("1");
  await a.run(true);
  expect(s.read("1.md")).toBe("");
});

test("Android receives deletions from GitHub, keeps a late edit and reopens cleanly", async () => {
  const s = await server(), a = await device(s), host = new AndroidHost();
  await s.put("Keep.md", "keep");
  await s.put("Gone.md", "gone");
  let outcome!: Outcome;
  const lines: string[] = [], asked: Approval[] = [];
  const run = async () => {
    await a.manual.run(host.open(), "fake", "Tablet", o => { outcome = o; lines.push(...o.conflicts.map(c => c.copy)); },
      async (_, changes) => { asked.push(...changes); return true; });
    return outcome.status;
  };
  const load = () => new Journal(connection(a.app)!).load();
  expect(await run()).toBe("synced");
  expect(host.visible()).toEqual(["Gone.md", "Keep.md", "README.md"]);

  // A plain deletion needs no prompt, makes no commit and leaves no note behind.
  await s.put("Gone.md", null);
  const pushes = s.pushes;
  expect(await run()).toBe("synced");
  expect(host.visible()).toEqual(["Keep.md", "README.md"]);
  expect(await a.manual.unchanged("fake")).toBe(false); // still watching the held note
  expect([host.held().length, asked, lines, s.pushes]).toEqual([1, [], [], pushes]);
  const state = await load();
  expect(state.pending).toBeUndefined();
  expect(await new Journal(connection(a.app)!).listBackups()).toContainEqual(expect.objectContaining({ path: "Gone.md", bytes: bytes("gone") }));
  expect(state.tracked.some(t => t.path.startsWith("."))).toBe(false);

  // An edit just before the move comes back as a conflict copy on both sides.
  await s.put("Keep.md", null);
  host.hook = (when, op, path) => { if (when === "before" && op === "rename" && path === "Keep.md") host.put(path, "typed"); };
  expect(await run()).toBe("synced");
  const copy = host.visible().find(path => path.includes("(conflict"))!;
  expect(lines).toContain(copy);
  expect([host.text(copy), s.read(copy), host.text("Keep.md"), s.read("Keep.md")]).toEqual(["typed", "typed", undefined, ""]);
  // Obsidian restarted for this sync, so only the note it deleted is held.
  expect(host.held().map(path => host.text(path))).toEqual(["typed"]);

  // A note deleted here goes to GitHub, and one restored there comes back.
  host.hook = null;
  host.drop(copy);
  await s.put("Gone.md", "again");
  expect(await run()).toBe("synced");
  expect(s.read(copy)).toBe("");
  expect(host.text("Gone.md")).toBe("again");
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
  const state: State = { tracked: [], noteHead: s.head, pending: { kind: "local", beforeHash: null, afterHash: null,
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

test("an unsafe tracking reservation stops the scan without probing that name", async () => {
  const d = await device(await server());
  const exists = vi.spyOn(d.adapter, "exists");
  await expect(d.vault.scan([{ path: "CON.md" }])).rejects.toThrow("unsafe path");
  expect(exists).not.toHaveBeenCalledWith("CON.md", true);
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

test("conflict review survives interruption on either side of recording before acknowledgement", async () => {
  const s = await server(), a = await device(s);
  a.files.set("README.md", bytes("mine"));
  const journal = new Journal(connection(a.app)!);
  const notices: string[] = [];
  const restart = () => new Manual(a.app, s.http).run(a.vault, "fake", "Tablet",
    o => { notices.push(...o.conflicts.map(c => c.copy)); }, async () => false);
  const record = Journal.prototype.recordConflict;
  const spy = vi.spyOn(Journal.prototype, "recordConflict")
    .mockRejectedValueOnce(new Error("storage full"))
    .mockImplementationOnce(async function(this: Journal, conflict) {
      await record.call(this, conflict);
      throw new Error("interrupted");
    });
  try {
    await expect(restart()).rejects.toThrow("storage full");
    expect(notices).toHaveLength(1);
    expect((await journal.load()).reports).toHaveLength(1);
    expect(await journal.listConflicts()).toEqual([]);
    await expect(restart()).rejects.toThrow("interrupted");
    expect((await journal.load()).reports).toHaveLength(1);
    expect(await journal.listConflicts()).toHaveLength(1);
  } finally { spy.mockRestore(); }
  await restart();
  expect((await journal.load()).reports).toBeUndefined();
  expect(await journal.listConflicts()).toMatchObject([{ path: "README.md", copy: notices[0] }]);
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
    exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false),
    stat: async (p: string) => {
      try {
        const s = await fs.lstat(join(root, p));
        if (s.isSymbolicLink()) return null;
        return { type: s.isDirectory() ? "folder" : "file", size: s.size };
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return null;
        throw error;
      }
    } } };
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

// Darwin zero-byte creation flushes the parent directory via POSIX open(root, "r"), which win32 rejects.
const recoveryPlatforms = process.platform === "win32" ? ["win32"] : ["darwin"];
if (process.platform === "linux") recoveryPlatforms.push("linux");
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
    expect(vault.atomicCreate("folder/new.md", bytes(""))).toBe(process.platform === "darwin");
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
      expect(d.vault.canPublish("sub/book.pdf")).toBe(true);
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
      if (fault === "occupied") {
        expect(result.pending.join()).toContain("incomplete download");
        expect(await fs.readFile(book, "utf8")).toBe("owner");
      } else if (fault === "missing") {
        expect(result.pending.join()).not.toContain("incomplete download");
        expect(result.pending.join()).toContain("Index removal deferred: Book.pdf");
      } else if (fault === "damaged") {
        expect(result.pending).toEqual([]);
        expect(await fs.readFile(book, "utf8")).toBe("corrupt!");
        expect(JSON.parse(s.read(".library/index.json"))["Book.pdf"].sha256).toBe(digest(bytes("corrupt!")));
      } else {
        expect(result.pending).toEqual([]);
        expect(await fs.readFile(book, "utf8")).toBe("verified");
        expect(await fs.readFile(join(root, "Book.epub"), "utf8")).toBe("epub");
        expect((await journal.load()).libraryWrites).toEqual([]);
      }
      expect(count()).toBe(fault === "damaged" ? 3 : 2);
      if (fault === "damaged") expect(s.head).not.toBe(head);
      else expect(s.head).toBe(head);
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.restoreAllMocks();
      await fs.rm(parent, { recursive: true, force: true });
    }
  }, 30000);

test.skipIf(process.platform !== "linux")("Linux desktop durableWrites clears rollback prompts after clean note and book writes", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "durable-"));
  try {
    const { s, count, index } = await libraryServer(), a = await libraryDevice(s);
    a.files.set("Book.pdf", bytes("verified"));
    await a.sync();
    const d = await desktop(s, root, "linux");
    expect(d.vault.durableWrites).toBe(true);
    expect((await d.run(false, true)).status).toBe("synced");
    expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("initial");
    expect(await fs.readFile(join(root, "Book.pdf"), "utf8")).toBe("verified");
    const journal = new Journal(connection(d.app)!);
    expect((await journal.load()).effects ?? []).toEqual([]);
    expect((await journal.load()).libraryProtected ?? []).toEqual([]);

    // Editing the pulled note and book afterward proceeds without rollback/review prompts.
    await fs.writeFile(join(root, "README.md"), "desktop edit");
    await fs.writeFile(join(root, "Book.pdf"), "book edit");
    const pending: string[] = [];
    let outcome!: Outcome;
    const review = vi.fn(async () => false);
    const remove = vi.fn(async () => true);
    await new Manual(d.app, s.http).run(d.vault, "fake", "Computer", r => { outcome = r; }, async () => false, {
      vault: d.vault, selection: { mode: "all", folders: [] },
      pending: m => pending.push(m), progress() {}, review, remove,
    });
    expect(outcome.status).toBe("synced");
    expect(outcome.approvals).toEqual([]);
    expect(s.read("README.md")).toBe("desktop edit");
    expect(review).not.toHaveBeenCalled();
    expect(pending).toEqual([]);
    expect(index()["Book.pdf"].sha256).toBe(digest(bytes("book edit")));
    expect(count()).toBe(2);

    // Deleting the synced note and book afterward proceeds without rollback/review prompts.
    await fs.unlink(join(root, "README.md"));
    await fs.unlink(join(root, "Book.pdf"));
    await new Manual(d.app, s.http).run(d.vault, "fake", "Computer", r => { outcome = r; }, async () => false, {
      vault: d.vault, selection: { mode: "all", folders: [] },
      pending: m => pending.push(m), progress() {}, review, remove,
    });
    expect(outcome.status).toBe("synced");
    expect(outcome.approvals).toEqual([]);
    expect(s.entries().some(e => e.path === "README.md")).toBe(false);
    expect(review).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(["Book.pdf"]);
    expect(index()["Book.pdf"]).toBeUndefined();

    // An interrupted publishBook STILL retains libraryProtected and prompts on damage/missing.
    const b = await libraryDevice(s);
    b.files.set("Crash.pdf", bytes("complete"));
    await b.sync();
    const publishBook = d.vault.publishBook.bind(d.vault);
    const spy = vi.spyOn(d.vault, "publishBook").mockImplementationOnce(async (path, size, hash, transfer, beforeLink) => {
      await publishBook(path, size, hash, transfer, beforeLink);
      throw new Error("interrupted");
    });
    try { await expect(d.run(false, true)).rejects.toThrow("interrupted"); }
    finally { spy.mockRestore(); }
    expect((await journal.load()).libraryProtected).toContainEqual(["Crash.pdf", digest(bytes("complete"))]);
    await fs.writeFile(join(root, "Crash.pdf"), "corrupt");
    const afterCrash = await d.run(false, true);
    expect(afterCrash.pending.join()).toContain("incomplete download");
    expect(index()["Crash.pdf"].sha256).toBe(digest(bytes("complete")));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30000);

test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "root removeEmptyFolder removes only exact empty folders and handles races safely", async () => {
    const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "rmdir-"));
    const root = join(base, "vault"), outside = join(base, "outside");
    try {
      await fs.mkdir(root);
      await fs.mkdir(outside);
      const { host } = await device(await server());
      const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
        exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
      const vault = new Notes(desktopHost as unknown as Vault, fs, process.platform);

      if (process.platform === "linux") {
        await fs.mkdir(join(root, "CaseProbe"));
        const caseInsensitive = await fs.lstat(join(root, "caseprobe")).then(() => true, () => false);
        await fs.rmdir(join(root, "CaseProbe"));
        if (caseInsensitive) {
          await fs.mkdir(join(root, "empty"));
          await expect(vault.removeEmptyFolder("empty")).rejects.toThrow("could not be confirmed");
          expect((await fs.lstat(join(root, "empty"))).isDirectory()).toBe(true);
          return;
        }
      }

      // Empty root folder is removed cleanly.
      await fs.mkdir(join(root, "empty"));
      expect(await vault.removeEmptyFolder("empty")).toBe(true);
      await expect(fs.lstat(join(root, "empty"))).rejects.toMatchObject({ code: "ENOENT" });

      // Missing folder returns false.
      expect(await vault.removeEmptyFolder("missing")).toBe(false);

      // Non-empty folder with a regular file returns false without deleting.
      await fs.mkdir(join(root, "nonempty"));
      await fs.writeFile(join(root, "nonempty", "a.md"), "keep");
      expect(await vault.removeEmptyFolder("nonempty")).toBe(false);
      expect(await fs.readFile(join(root, "nonempty", "a.md"), "utf8")).toBe("keep");

      // Non-empty folder with only a hidden dotfile returns false without deleting.
      await fs.mkdir(join(root, "dotdir"));
      await fs.writeFile(join(root, "dotdir", ".hidden"), "secret");
      expect(await vault.removeEmptyFolder("dotdir")).toBe(false);
      expect(await fs.readFile(join(root, "dotdir", ".hidden"), "utf8")).toBe("secret");

      // Regular file returns false without deleting.
      await fs.writeFile(join(root, "file.md"), "keep");
      expect(await vault.removeEmptyFolder("file.md")).toBe(false);
      expect(await fs.readFile(join(root, "file.md"), "utf8")).toBe("keep");

      // Symlink to an empty directory returns false; neither symlink nor target is deleted.
      await fs.symlink(outside, join(root, "dirlink"));
      expect(await vault.removeEmptyFolder("dirlink")).toBe(false);
      expect(await fs.readlink(join(root, "dirlink"))).toBe(outside);
      expect((await fs.lstat(outside)).isDirectory()).toBe(true);

      // Symlink to a file returns false without deleting.
      await fs.symlink(join(root, "file.md"), join(root, "filelink"));
      expect(await vault.removeEmptyFolder("filelink")).toBe(false);
      expect(await fs.readlink(join(root, "filelink"))).toBe(join(root, "file.md"));

      // Case-mismatched folder spelling returns false without deleting.
      await fs.mkdir(join(root, "CaseDir"));
      expect(await vault.removeEmptyFolder("casedir")).toBe(false);
      expect((await fs.lstat(join(root, "CaseDir"))).isDirectory()).toBe(true);

      // TOCTOU race: folder swapped to a symlink right before unlinkat returns false cleanly.
      await fs.mkdir(join(root, "raced"));
      const racingDisk = {
        ...fs,
        async open(path: string, flags: string | number, mode?: number) {
          if (path === root) {
            await fs.rmdir(join(root, "raced"));
            await fs.symlink(outside, join(root, "raced"));
          }
          return fs.open(path, flags, mode);
        },
      };
      const racingVault = new Notes(desktopHost as unknown as Vault, racingDisk, process.platform);
      expect(await racingVault.removeEmptyFolder("raced")).toBe(false);
      expect(await fs.readlink(join(root, "raced"))).toBe(outside);
      expect((await fs.lstat(outside)).isDirectory()).toBe(true);

      // TOCTOU race: folder populated right before unlinkat returns false cleanly.
      await fs.mkdir(join(root, "filled"));
      const fillingDisk = {
        ...fs,
        async open(path: string, flags: string | number, mode?: number) {
          if (path === root) await fs.writeFile(join(root, "filled", "new.md"), "owner");
          return fs.open(path, flags, mode);
        },
      };
      const fillingVault = new Notes(desktopHost as unknown as Vault, fillingDisk, process.platform);
      expect(await fillingVault.removeEmptyFolder("filled")).toBe(false);
      expect(await fs.readFile(join(root, "filled", "new.md"), "utf8")).toBe("owner");

      // TOCTOU race: case-only rename right before unlinkat returns false cleanly without deleting.
      await fs.mkdir(join(root, "Notes"));
      const renameDisk = {
        ...fs,
        async open(path: string, flags: string | number, mode?: number) {
          if (path === root) await fs.rename(join(root, "Notes"), join(root, "notes"));
          return fs.open(path, flags, mode);
        },
      };
      const renameVault = new Notes(desktopHost as unknown as Vault, renameDisk, process.platform);
      expect(await renameVault.removeEmptyFolder("Notes")).toBe(false);
      expect((await fs.lstat(join(root, "notes"))).isDirectory()).toBe(true);

      // F3 race: folder removed between readdir and lstat returns false instead of aborting.
      await fs.mkdir(join(root, "vanishing"));
      let removed = false;
      const vanishDisk = {
        ...fs,
        lstat: (async (path: string, options?: { bigint: true }) => {
          if (!removed && path === join(root, "vanishing")) {
            removed = true;
            await fs.rmdir(join(root, "vanishing"));
          }
          return options ? fs.lstat(path, options) : fs.lstat(path);
        }) as typeof fs.lstat,
      };
      const vanishVault = new Notes(desktopHost as unknown as Vault, vanishDisk, process.platform);
      expect(await vanishVault.removeEmptyFolder("vanishing")).toBe(false);
      expect(removed).toBe(true);

      // Symlinked vault root is refused before unlinkat.
      const symroot = join(base, "symroot");
      await fs.symlink(outside, symroot);
      await fs.mkdir(join(outside, "target"));
      const symHost = { ...desktopHost, adapter: { ...desktopHost.adapter, getFullPath: () => symroot } };
      const symVault = new Notes(symHost as unknown as Vault, fs, process.platform);
      await expect(symVault.removeEmptyFolder("target")).rejects.toThrow();
      expect((await fs.lstat(join(outside, "target"))).isDirectory()).toBe(true);

      // Nested paths are rejected on Linux, while hidden/unsafe paths and unsupported platforms are rejected everywhere.
      if (process.platform === "linux") await expect(vault.removeEmptyFolder("sub/empty")).rejects.toThrow();
      await expect(vault.removeEmptyFolder(".hidden")).rejects.toThrow();
      await expect(vault.removeEmptyFolder("../outside")).rejects.toThrow();
      const winVault = new Notes(desktopHost as unknown as Vault, fs, "win32");
      await expect(winVault.removeEmptyFolder("CaseDir")).rejects.toThrow();
      const manualVault = new Notes(desktopHost as unknown as Vault, fs, "manual");
      await expect(manualVault.removeEmptyFolder("CaseDir")).rejects.toThrow();
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  });

test.skipIf(process.platform !== "linux")("Linux desktop F5 removes empty root folder automatically while file deletion stays pending", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "f5-root-"));
  try {
    const s = await server();
    await s.put("README.md", null);
    await s.put("Empty", "from remote");
    await fs.mkdir(join(root, "empty"));
    const d = await desktop(s, root, "linux");
    expect(d.vault.manualPull({ kind: "removeEmptyFolder", path: "empty", expected: null, bytes: null, after: [] })).toBe(false);
    expect(d.vault.manualPull({ kind: "removeEmptyFolder", path: "sub/empty", expected: null, bytes: null, after: [] })).toBe(true);
    expect(d.vault.manualPull({ kind: "replace", path: "note.md", expected: bytes("old"), bytes: null, after: [] })).toBe(true);
    expect(() => d.vault.preflight([{ kind: "removeEmptyFolder", path: "empty", expected: null, bytes: null, after: [] }])).not.toThrow();
    expect(() => d.vault.preflight([{ kind: "replace", path: "note.md", expected: bytes("old"), bytes: null, after: [] }]))
      .toThrow("Pending local removal");

    const outcome = await d.run();
    expect(outcome.status).toBe("synced");
    expect(await fs.readFile(join(root, "Empty"), "utf8")).toBe("from remote");
    expect(await fs.readdir(root)).toEqual(["Empty"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("macOS root and nested removeEmptyFolder invokes osascript F_GETPATH + unlinkat AT_REMOVEDIR and handles ok/stale/failure", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-rmdir-"));
  const spawn = childProcess.spawn;
  try {
    const { host } = await device(await server());
    const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
      exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
    const vault = new Notes(desktopHost as unknown as Vault, fs, "darwin");
    expect(vault.manualPull({ kind: "removeEmptyFolder", path: "empty", expected: null, bytes: null, after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "removeEmptyFolder", path: "Parent/Sub", expected: null, bytes: null, after: [] })).toBe(false);
    expect(() => vault.preflight([{ kind: "removeEmptyFolder", path: "Parent/Sub", expected: null, bytes: null, after: [] }])).not.toThrow();

    await fs.mkdir(join(root, "empty"));
    await fs.mkdir(join(root, "Parent/Sub"), { recursive: true });
    const results = ["ok\n", "stale\n", undefined, "ok\n"];
    const launch = vi.spyOn(childProcess, "spawn").mockImplementation((cmd, args, opts) => {
      expect(cmd).toBe("/usr/bin/osascript");
      expect(args[0]).toBe("-l");
      expect(args[1]).toBe("JavaScript");
      expect(args[2]).toBe("-e");
      expect(args[3]).not.toContain("fpathconf");
      expect(args[3]).toContain("__fcntl");
      expect(args[3]).toContain("0x20100000");
      expect(args[3]).toContain("unlinkat");
      expect(args[3]).toContain("0x80");
      expect(args[3]).toContain("fsync");
      // No vault or relative paths in process argv.
      expect(args.slice(4)).toEqual([]);
      const output = results.shift();
      const script = output === undefined
        ? "process.exit(1)"
        : `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);if(m.length!==2)process.exit(2);process.stdout.write(${JSON.stringify(output)});});`;
      return spawn(process.execPath, ["-e", script], opts);
    });
    expect(await vault.removeEmptyFolder("empty")).toBe(true);
    expect(await vault.removeEmptyFolder("empty")).toBe(false);
    await expect(vault.removeEmptyFolder("empty")).rejects.toThrow("could not be confirmed");
    expect(await vault.removeEmptyFolder("Parent/Sub")).toBe(true);
    expect(launch).toHaveBeenCalledTimes(4);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test.each([
  "root-exact",
  "nested-exact",
  "utf8-nested",
  "wrong-case-root",
  "wrong-case-parent",
  "wrong-case-leaf",
  "late-case-rename",
  "nonempty",
  "symlink-parent",
  "symlink-target",
  "missing",
  "moved-root",
  "getpath-fail",
])("RMDIR_MAC_SCRIPT handles %s safely", scenario => {
  const vaultRoot = "/private/tmp/vault-mac";
  const relPath = scenario === "root-exact" || scenario === "wrong-case-root" ? "Empty"
    : scenario === "utf8-nested" ? "Dossier/café"
      : "Parent/Sub";
  const input = Buffer.from(JSON.stringify([encodeURIComponent(vaultRoot), encodeURIComponent(relPath)]) + "\n");
  let pos = 0, cwdFd = 3, nextFd = 10;
  const errno = [0];
  const dirFds = new Map<number, string>([[3, ""]]);
  const openFds = new Set<number>();
  const closedFds = new Set<number>();
  const realDirs = new Set<string>(["", "Empty", "Parent", "Parent/Sub", "Dossier", "Dossier/café"]);
  const symlinks = new Set<string>();
  const nonEmpty = new Set<string>();
  const targetGetPathCalls = new Map<number, number>();
  if (scenario === "missing") realDirs.delete("Parent/Sub");
  if (scenario === "symlink-parent") symlinks.add("Parent");
  if (scenario === "symlink-target") symlinks.add("Parent/Sub");
  if (scenario === "nonempty") nonEmpty.add("Parent/Sub");
  const removed: string[] = [];

  const resolveCaseInsensitive = (rel: string): string | null => {
    for (const d of realDirs) if (d.toLowerCase() === rel.toLowerCase()) return d;
    return null;
  };
  const getRealPath = (fd: number): string | null => {
    if (scenario === "getpath-fail" && fd === 3) return null;
    if (scenario === "moved-root" && fd === 3) return "/private/tmp/moved-vault";
    const rel = dirFds.get(fd);
    if (rel === undefined) return null;
    if (scenario === "late-case-rename" && rel === "Parent/Sub") {
      const seen = (targetGetPathCalls.get(fd) ?? 0) + 1;
      targetGetPathCalls.set(fd, seen);
      if (seen >= 2) return vaultRoot + "/Parent/sub";
    }
    return rel ? vaultRoot + "/" + rel : vaultRoot;
  };
  const native = {
    __error: () => errno,
    calloc: (n: number) => Buffer.alloc(n),
    read(_: number, buf: Buffer, count: number) {
      const n = input.copy(buf, 0, pos, pos + count);
      pos += n;
      return String(n);
    },
    fchdir(fd: number) { if (!dirFds.has(fd)) return -1; cwdFd = fd; return 0; },
    filesec_init: () => ({}),
    openx_np(name: string, flags: number) {
      if ((flags & 0x20000000) !== 0 && (flags & 0x100) !== 0) { errno[0] = 22; return -1; }
      if (flags !== 0x20100000) return -1;
      const base = dirFds.get(cwdFd)!;
      const rel = base ? base + "/" + name : name;
      if (symlinks.has(rel)) { errno[0] = 62; return -1; }
      const exact = resolveCaseInsensitive(rel);
      if (!exact) { errno[0] = 2; return -1; }
      if (scenario === "wrong-case-root" && exact === "Empty") {
        // Pretend caller asked for lower-case on case-insensitive APFS.
      }
      const fd = nextFd++;
      dirFds.set(fd, exact);
      openFds.add(fd);
      return fd;
    },
    __fcntl(fd: number, cmd: number, buf: Buffer) {
      if (cmd !== 50) return -1;
      const p = getRealPath(fd);
      if (!p) { errno[0] = 9; return -1; }
      buf.fill(0);
      const b = Buffer.from(p, "utf8");
      b.copy(buf, 0);
      return 0;
    },
    unlinkat(dirfd: number, name: string, flags: number) {
      if (flags !== 0x80) return -1;
      const base = dirFds.get(dirfd)!;
      const rel = base ? base + "/" + name : name;
      if (nonEmpty.has(rel)) { errno[0] = 66; return -1; }
      const exact = resolveCaseInsensitive(rel);
      if (!exact) { errno[0] = 2; return -1; }
      removed.push(exact);
      realDirs.delete(exact);
      return 0;
    },
    fsync: () => 0,
    close(fd: number) { if (openFds.has(fd)) closedFds.add(fd); return 0; },
  };

  if (scenario === "wrong-case-root") {
    realDirs.delete("Empty");
    realDirs.add("empty");
  } else if (scenario === "wrong-case-parent") {
    realDirs.delete("Parent");
    realDirs.delete("Parent/Sub");
    realDirs.add("parent");
    realDirs.add("parent/Sub");
  } else if (scenario === "wrong-case-leaf") {
    realDirs.delete("Parent/Sub");
    realDirs.add("Parent/sub");
  }

  const run = () => runInNewContext(RMDIR_MAC_SCRIPT + "\nrun()", {
    $: native,
    ObjC: { bindFunction(name: string) { if (!(name in native)) throw Error("missing " + name); } },
  });

  if (scenario === "moved-root" || scenario === "getpath-fail") {
    expect(run).toThrow();
    expect(removed).toEqual([]);
  } else if (["root-exact", "nested-exact", "utf8-nested"].includes(scenario)) {
    expect(run()).toBe("ok");
    expect(removed).toEqual([relPath]);
  } else {
    expect(run()).toBe("stale");
    expect(removed).toEqual([]);
  }
  expect([...closedFds].sort()).toEqual([...openFds].sort());
});

test("darwin Notes.replace returns false on MacOccupiedError while publishBook still throws", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-occupied-"));
  try {
    const { host } = await device(await server());
    const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
      exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
    class OccupiedMacVault extends Notes {
      protected override get producer() {
        return async () => {
          throw new MacOccupiedError("Mac destination occupied. Check the destination and same-volume APFS temporary storage. Preserve both versions. Retry or use Sync with manual pulls in settings.");
        };
      }
    }
    const vault = new OccupiedMacVault(desktopHost as unknown as Vault, fs, "darwin");
    expect(vault.canPublish("Dir/Note.md")).toBe(true);
    expect(await vault.replace("Dir/Note.md", null, bytes("hello"))).toBe(false);
    expect(await vault.replace("Dir/Empty.md", null, bytes(""))).toBe(false);
    await expect(vault.publishBook("Dir/Book.pdf", 4, digest(bytes("book")), async () => {}, async () => {}))
      .rejects.toThrow("manual pulls");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("native macOS root and nested removeEmptyFolder verifies exact casing on APFS", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-native-rmdir-"));
  const root = join(base, "vault"), outside = join(base, "outside");
  try {
    await fs.mkdir(root);
    await fs.mkdir(outside);
    const { host } = await device(await server());
    const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
      exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
    const vault = new Notes(desktopHost as unknown as Vault, fs, "darwin");

    await fs.mkdir(join(root, "EmptyRoot"));
    expect(await vault.removeEmptyFolder("emptyroot")).toBe(false);
    expect((await fs.lstat(join(root, "EmptyRoot"))).isDirectory()).toBe(true);
    expect(await vault.removeEmptyFolder("EmptyRoot")).toBe(true);
    await expect(fs.lstat(join(root, "EmptyRoot"))).rejects.toMatchObject({ code: "ENOENT" });

    await fs.mkdir(join(root, "Parent/Sub"), { recursive: true });
    expect(await vault.removeEmptyFolder("parent/Sub")).toBe(false);
    expect(await vault.removeEmptyFolder("Parent/sub")).toBe(false);
    expect(await vault.removeEmptyFolder("Parent/Sub")).toBe(true);
    await expect(fs.lstat(join(root, "Parent/Sub"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await vault.removeEmptyFolder("Parent")).toBe(true);

    await fs.mkdir(join(root, "NonEmpty/Child"), { recursive: true });
    await fs.writeFile(join(root, "NonEmpty/Child/keep.md"), "keep");
    expect(await vault.removeEmptyFolder("NonEmpty/Child")).toBe(false);
    await fs.symlink(outside, join(root, "SymDir"));
    expect(await vault.removeEmptyFolder("SymDir")).toBe(false);
    expect((await fs.lstat(outside)).isDirectory()).toBe(true);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("F1 durableWrites is false on win32, manual and Android and retains rollback protection", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-durable-"));
  try {
    const { s, index } = await libraryServer(), a = await libraryDevice(s);
    a.files.set("Book.pdf", bytes("verified"));
    await a.sync();
    expect(a.vault.durableWrites).toBe(false);

    const d = await desktop(s, root, "win32");
    expect(d.vault.durableWrites).toBe(false);
    expect(new Notes(d.host as unknown as Vault, fs, "linux").durableWrites).toBe(true);
    expect(new Notes(d.host as unknown as Vault, fs, "darwin").durableWrites).toBe(true);
    expect(new Notes(d.host as unknown as Vault, fs, "manual").durableWrites).toBe(false);

    // Simulate win32 automatic note and book placement without requiring PowerShell.
    d.vault.atomicCreate = (path, content) => path === "README.md" && content.length > 0;
    d.vault.replace = async (path, expected, next) => {
      if (expected || !next) return false;
      await fs.writeFile(join(root, path), next);
      return true;
    };
    d.vault.canPublish = path => path === "Book.pdf";
    d.vault.publishBook = async (path, size, hash, transfer, beforeLink) => {
      const chunks: Uint8Array[] = [];
      await transfer(async buf => { chunks.push(new Uint8Array(buf)); });
      const data = Buffer.concat(chunks);
      await beforeLink();
      await fs.writeFile(join(root, path), data);
      if (await d.vault.localHash(path, size) !== hash) throw new Error("hash");
    };

    const run = async () => {
      const pending: string[] = [];
      let outcome!: Outcome;
      await new Manual(d.app, s.http).run(d.vault, "fake", "WindowsPC", r => { outcome = r; }, async () => false, {
        vault: d.vault, selection: { mode: "all", folders: [] },
        pending: m => pending.push(m), progress() {}, review: async () => false, remove: async () => true,
      });
      return { outcome, pending };
    };

    const first = await run();
    expect(first.outcome.status).toBe("synced");
    expect(first.pending).toEqual([]);
    const journal = new Journal(connection(d.app)!);
    const saved = await journal.load();
    expect(saved.effects).toContainEqual({ path: "README.md", current: await blobSha(bytes("initial")) });
    expect(saved.libraryProtected).toContainEqual(["Book.pdf", digest(bytes("verified"))]);

    // Simulate losing the un-flushed Windows directory entry for Book.pdf after a power cut.
    await fs.unlink(join(root, "Book.pdf"));
    const afterBookLoss = await run();
    expect(afterBookLoss.outcome.status).toBe("synced");
    expect(afterBookLoss.pending.join()).toContain("incomplete download");
    expect(index()["Book.pdf"].sha256).toBe(digest(bytes("verified")));

    // Simulate losing the un-flushed Windows directory entry for README.md after a power cut.
    await fs.unlink(join(root, "README.md"));
    const afterNoteLoss = await run();
    expect(afterNoteLoss.outcome.status).toBe("approval");
    expect(syncResult(afterNoteLoss.outcome)).toBe("missing");
    expect(afterNoteLoss.outcome.approvals[0]).toMatchObject({ direction: "rollback", paths: ["README.md"] });
    expect(s.read("README.md")).toBe("initial");
    await fs.writeFile(join(root, "README.md"), "initial");
    expect(syncResult(await d.run())).toBe("done");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("F5 Linux root removeEmptyFolder refuses casefold, tmpfs casefold, ioctl failure and unverified filesystems", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "f5-linux-"));
  const root = join(base, "vault");
  const marker = join(base, "rmdir-called");
  const spawn = childProcess.spawn;
  try {
    await fs.mkdir(root);
    const { host } = await device(await server());
    const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
      exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };

    interface HarnessCase {
      fstype: number;
      flags?: number;
      ioctlError?: boolean;
      fdinfo?: string;
      mountinfo?: string;
    }
    const harness = String.raw`
import builtins, ctypes, errno, fcntl, io, json, os, struct, sys
cfg = json.loads(sys.argv[1])
script = sys.argv[2]
name = sys.argv[3]
marker = sys.argv[4]

real_rmdir = os.rmdir
def wrapped_rmdir(path, *args, **kwargs):
  with builtins.open(marker, "w") as m:
    m.write("called")
  return real_rmdir(path, *args, **kwargs)
os.rmdir = wrapped_rmdir

class FakeLibC:
  class _Fstatfs:
    argtypes = None
    restype = None
    def __call__(self, fd, buf):
      assert fd == 3
      struct.pack_into("L", buf, 0, cfg["fstype"])
      return 0
  fstatfs = _Fstatfs()
ctypes.CDLL = lambda name, use_errno=False: FakeLibC()

expected_req = (2 << 30) | (struct.calcsize("l") << 16) | (ord("f") << 8) | 1
def fake_ioctl(fd, req, arg):
  assert fd == 3
  assert req == expected_req
  if cfg.get("ioctlError"):
    raise OSError(errno.ENOTTY, "Inappropriate ioctl for device")
  out = bytearray(len(arg))
  struct.pack_into("I", out, 0, cfg["flags"])
  return bytes(out)
fcntl.ioctl = fake_ioctl

real_open = builtins.open
def fake_open(path, *args, **kwargs):
  if path == "/proc/self/fdinfo/3" and "fdinfo" in cfg:
    return io.StringIO(cfg["fdinfo"])
  if path == "/proc/self/mountinfo" and "mountinfo" in cfg:
    return io.StringIO(cfg["mountinfo"])
  return real_open(path, *args, **kwargs)
builtins.open = fake_open

sys.argv = ["-c", name]
exec(compile(script, "<rmdir>", "exec"), {"__name__": "__main__"})
`;

    const runCase = async (
      name: string,
      cfg: HarnessCase,
      disk: ConstructorParameters<typeof Notes>[1] = fs,
    ) => {
      await fs.rm(marker, { force: true });
      const launch = vi.spyOn(childProcess, "spawn").mockImplementation((cmd, args, opts) => {
        expect(cmd).toBe("/usr/bin/python3");
        expect(args[0]).toBe("-I");
        expect(args[1]).toBe("-c");
        return spawn("/usr/bin/python3", ["-I", "-c", harness, JSON.stringify(cfg), String(args[2]), String(args[3]), marker], opts);
      });
      try {
        const vault = new Notes(desktopHost as unknown as Vault, disk, "linux");
        return await vault.removeEmptyFolder(name);
      } finally {
        expect(launch).toHaveBeenCalledOnce();
        launch.mockRestore();
      }
    };

    const expectRefused = async (
      name: string,
      cfg: HarnessCase,
      disk: ConstructorParameters<typeof Notes>[1] = fs,
    ) => {
      await expect(runCase(name, cfg, disk)).rejects.toThrow("could not be confirmed");
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    };

    // F5 exact reproduction: ext4 (0xef53) with FS_CASEFOLD_FL (0x40000000) + case-only rename race.
    await fs.mkdir(join(root, "Notes"));
    const renameDisk = {
      ...fs,
      async open(path: string, flags: string | number, mode?: number) {
        if (path === root) await fs.rename(join(root, "Notes"), join(root, "notes"));
        return fs.open(path, flags, mode);
      },
    };
    await expectRefused("Notes", { fstype: 0xef53, flags: 0x40000000 }, renameDisk);
    expect((await fs.lstat(join(root, "notes"))).isDirectory()).toBe(true);
    await fs.rmdir(join(root, "notes"));

    // f2fs (0xf2f52010) with FS_CASEFOLD_FL (0x40000000).
    await fs.mkdir(join(root, "Dir"));
    await expectRefused("Dir", { fstype: 0xf2f52010, flags: 0x40000000 });
    expect((await fs.lstat(join(root, "Dir"))).isDirectory()).toBe(true);

    // Unverified / potentially case-insensitive filesystems (vfat, overlayfs, xfs).
    for (const fstype of [0x4d44, 0x794c7630, 0x58465342]) {
      await expectRefused("Dir", { fstype, flags: 0 });
      expect((await fs.lstat(join(root, "Dir"))).isDirectory()).toBe(true);
    }

    // FS_IOC_GETFLAGS fails with ENOTTY on ext4.
    await expectRefused("Dir", { fstype: 0xef53, ioctlError: true });
    expect((await fs.lstat(join(root, "Dir"))).isDirectory()).toBe(true);

    // tmpfs (0x01021994) with flags = 0 but mountinfo reports casefold=utf8-12.1.0.
    await expectRefused("Dir", {
      fstype: 0x01021994,
      flags: 0,
      fdinfo: "pos:\t0\nmnt_id:\t999\n",
      mountinfo: "999 1 0:97 / /tmp rw - tmpfs tmpfs rw,casefold=utf8-12.1.0\n",
    });
    expect((await fs.lstat(join(root, "Dir"))).isDirectory()).toBe(true);
    await fs.rmdir(join(root, "Dir"));

    // Control: ext4 (0xef53) without FS_CASEFOLD_FL (0x80000).
    await fs.mkdir(join(root, "Notes"));
    expect(await runCase("Notes", { fstype: 0xef53, flags: 0x80000 }, renameDisk)).toBe(false);
    expect((await fs.lstat(join(root, "notes"))).isDirectory()).toBe(true);
    await fs.rmdir(join(root, "notes"));

    await fs.mkdir(join(root, "Exact"));
    expect(await runCase("Exact", { fstype: 0xef53, flags: 0x80000 })).toBe(true);
    await expect(fs.lstat(join(root, "Exact"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.stat(marker).then(() => true, () => false)).toBe(true);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  }
});

async function putBytes(s: Server, path: string, value: Uint8Array | null, mode = "100644") {
  const tree = s.entries().filter(e => e.path !== path);
  if (value !== null) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!tree.some(e => e.path === dir)) tree.push({ path: dir, type: "tree", mode: "040000", sha: s.hash() });
    }
    const sha = await blobSha(value);
    s.blobs.set(sha, value);
    tree.push({ path, sha, type: "blob", mode });
  } else {
    // Drop empty parent tree entries to mirror GitHub's tree model.
    let dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    while (dir) {
      if (tree.some(e => e.path.startsWith(dir + "/"))) break;
      const idx = tree.findIndex(e => e.path === dir);
      if (idx !== -1) tree.splice(idx, 1);
      dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
    }
  }
  const root = s.hash(), head = s.hash();
  s.trees.set(root, tree);
  s.roots.set(head, root);
  s.parents.set(head, s.head);
  s.head = head;
}

test("Windows local NTFS automation handles updates, binary/BOM, merges, conflicts, deletions, empty folders, CAS miss and post-Step-1 failure", async () => {
  const realRoot = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-auto-"));
  const fakeRoot = "C:\\vault";
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const origSystemRoot = process.env.SystemRoot;
  const origSpawn = childProcess.spawn;
  const bin1 = Uint8Array.of(0x00, 0xff, 0x1a, 0x0d, 0x0a);
  const bin2 = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe);
  const bom1 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v1\n"));
  const bom2 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v2\n"));
  let faultMode: "" | "cas-miss-once" | "post-step1-fail" = "";

  const winChild = String.raw`
    const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
    const [op, realRoot, fault] = process.argv.slice(1);
    const rel = process.env.FORGE_PATH;
    const target = path.join(realRoot, ...rel.split("/"));
    const sha256 = b => crypto.createHash("sha256").update(b).digest("hex");
    const readExact = n => {
      const chunks = [];
      let got = 0;
      while (got < n) {
        const buf = Buffer.alloc(Math.min(65536, n - got));
        const r = fs.readSync(0, buf);
        if (!r) break;
        chunks.push(buf.subarray(0, r));
        got += r;
      }
      return Buffer.concat(chunks);
    };
    const exactExists = () => {
      const parts = rel.split("/");
      let dir = realRoot;
      for (const part of parts) {
        if (!fs.existsSync(dir) || !fs.readdirSync(dir).includes(part)) return false;
        dir = path.join(dir, part);
      }
      return true;
    };
    if (op === "rmdir") {
      if (!exactExists() || !fs.lstatSync(target).isDirectory()) process.exit(2);
      if (fs.readdirSync(target).length > 0) process.exit(2);
      fs.rmdirSync(target);
      process.exit(0);
    }
    if (op === "delete") {
      if (!exactExists() || !fs.lstatSync(target).isFile()) process.exit(2);
      const cur = fs.readFileSync(target);
      if (cur.length !== Number(process.env.FORGE_EXPECTED_SIZE) || sha256(cur) !== process.env.FORGE_EXPECTED_HASH.toLowerCase()) process.exit(2);
      fs.writeSync(1, Buffer.of(2));
      if (readExact(1)[0] !== 1 || readExact(1).length) process.exit(1);
      fs.unlinkSync(target);
      process.exit(0);
    }
    if (op === "publish") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeSync(1, Buffer.of(1));
      const data = readExact(Number(process.env.FORGE_SIZE));
      if (sha256(data) !== process.env.FORGE_HASH.toLowerCase()) process.exit(1);
      fs.writeSync(1, Buffer.of(2));
      if (readExact(1)[0] !== 1 || readExact(1).length) process.exit(1);
      fs.writeFileSync(target, data, { flag: "wx" });
      process.exit(0);
    }
    if (op === "replace") {
      if (!exactExists() || !fs.lstatSync(target).isFile()) process.exit(2);
      const dir = path.dirname(target);
      const stage = path.join(dir, ".forge-vault-sync-" + crypto.randomUUID() + ".part");
      let stageCreated = false;
      const dropStage = () => { if (stageCreated) { try { fs.unlinkSync(stage); } catch {} } };
      try {
        fs.writeSync(1, Buffer.of(1));
        const next = readExact(Number(process.env.FORGE_SIZE));
        fs.writeFileSync(stage, next, { flag: "wx" });
        stageCreated = true;
        if (sha256(next) !== process.env.FORGE_HASH.toLowerCase()) { dropStage(); process.exit(1); }
        if (fault === "cas-miss-once") {
          fs.writeFileSync(target, "concurrent-edit");
          dropStage();
          process.exit(2);
        }
        const cur = fs.readFileSync(target);
        if (cur.length !== Number(process.env.FORGE_EXPECTED_SIZE) || sha256(cur) !== process.env.FORGE_EXPECTED_HASH.toLowerCase()) {
          dropStage();
          process.exit(2);
        }
        fs.writeSync(1, Buffer.of(2));
        if (readExact(1)[0] !== 1 || readExact(1).length) { dropStage(); process.exit(1); }
        const q = path.join(dir, ".forge-vault-sync-old-" + crypto.randomUUID() + ".part");
        // Step 1: Move target into hidden quarantine before checking post-Step-1 fault.
        fs.renameSync(target, q);
        if (fault === "post-step1-fail") process.exit(1);
        // Step 2: Rename stage into target.
        fs.renameSync(stage, target);
        stageCreated = false;
        // Step 3: Remove quarantined original.
        fs.unlinkSync(q);
        process.exit(0);
      } catch {
        dropStage();
        process.exit(1);
      }
    }
    process.exit(1);
  `;

  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.SystemRoot = "C:\\Windows";
    const s = await server();
    await s.put("merge.md", "one\ntwo\nthree\n");
    await s.put("conflict.md", "base line\n");
    await putBytes(s, "Dir/Sub/bin.dat", bin1);
    await putBytes(s, "bom.md", bom1);
    await putBytes(s, "Nested/Sub/old.md", bytes("remove nested"));
    await putBytes(s, "old-root.md", bytes("remove root"));

    const mapPath = (p: string) => {
      const rel = p.replace(/^C:\\vault\/?/, "").replace(/\\/g, "/");
      return rel ? join(realRoot, rel) : realRoot;
    };
    const disk: ConstructorParameters<typeof Notes>[1] = {
      open: (p, flags, mode) => fs.open(mapPath(p), flags, mode),
      readdir: p => fs.readdir(mapPath(p)),
      lstat: ((p: string, opts?: { bigint: true }) => opts ? fs.lstat(mapPath(p), opts) : fs.lstat(mapPath(p))) as typeof fs.lstat,
    };

    const launch = vi.spyOn(childProcess, "spawn").mockImplementation((cmd, args, opts) => {
      expect(cmd).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      const ps = String(args[4]);
      const op = ps === winPublishScript ? "publish"
        : ps === winReplaceScript ? "replace"
        : ps === winDeleteScript ? "delete"
        : ps === winRmdirScript ? "rmdir"
        : "unknown";
      expect(op).not.toBe("unknown");
      const activeFault = op === "replace" ? faultMode : "";
      if (activeFault === "cas-miss-once") faultMode = "";
      return origSpawn(process.execPath, ["-e", winChild, op, realRoot, activeFault], {
        env: opts.env as NodeJS.ProcessEnv,
        stdio: opts.stdio as ("pipe" | "ignore")[],
      });
    });

    const d = await device(s);
    let staleDelete = false;
    const host = { ...d.host, adapter: { ...d.adapter, getFullPath: () => fakeRoot,
      exists: (p: string) => fs.lstat(join(realRoot, p)).then(() => true, () => {
        if (p !== "old-root.md" || !staleDelete) return false;
        staleDelete = false;
        return true;
      }) } };
    const vault = new Notes(host as unknown as Vault, disk, "win32");
    const manualVault = new Notes(host as unknown as Vault, disk, "manual");
    const run = async (approve = false) => {
      let outcome!: Outcome;
      await new Manual(d.app, s.http).run(vault, "fake", "WindowsPC", r => { outcome = r; }, async () => approve);
      return outcome;
    };

    // Windows allows updates (text, binary, BOM), deletions, and root/nested rmdir; durableWrites stays false (F1).
    expect(vault.durableWrites).toBe(false);
    expect(vault.manualPull({ kind: "replace", path: "a.md", expected: bytes("old"), bytes: bytes("new"), after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "replace", path: "Dir/a.md", expected: bin1, bytes: bin2, after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "replace", path: "Dir/a.md", expected: bytes("old"), bytes: null, after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "removeEmptyFolder", path: "EmptyRoot", expected: null, bytes: null, after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "removeEmptyFolder", path: "Dir/Sub", expected: null, bytes: null, after: [] })).toBe(false);
    expect(() => vault.preflight([
      { kind: "replace", path: "a.md", expected: bin1, bytes: bin2, after: [] },
      { kind: "replace", path: "bom.md", expected: bom1, bytes: bom2, after: [] },
      { kind: "replace", path: "Dir/old.md", expected: bytes("x"), bytes: null, after: [] },
      { kind: "removeEmptyFolder", path: "Dir/Sub", expected: null, bytes: null, after: [] },
    ])).not.toThrow();
    // Android keeps binary/BOM restriction; manual mode keeps all pulls manual.
    expect(() => d.vault.preflight([{ kind: "replace", path: "b.dat", expected: bin1, bytes: bin2, after: [] }]))
      .toThrow("Pending binary or BOM");
    expect(manualVault.manualPull({ kind: "replace", path: "a.md", expected: bytes("old"), bytes: bytes("new"), after: [] })).toBe(true);

    // 1. Initial pull.
    expect((await run()).status).toBe("synced");
    expect(new Uint8Array(await fs.readFile(join(realRoot, "Dir", "Sub", "bin.dat")))).toEqual(bin1);
    expect(new Uint8Array(await fs.readFile(join(realRoot, "bom.md")))).toEqual(bom1);

    // 2. Updates (text, binary, BOM), 3-way merge, conflict copy, deletions, and root+nested empty-folder removals.
    await s.put("README.md", "remote updated");
    await putBytes(s, "Dir/Sub/bin.dat", bin2);
    await putBytes(s, "bom.md", bom2);
    await fs.writeFile(join(realRoot, "merge.md"), "local one\ntwo\nthree\n");
    await s.put("merge.md", "one\ntwo\nremote three\n");
    await fs.writeFile(join(realRoot, "conflict.md"), "local conflict\n");
    await s.put("conflict.md", "remote conflict\n");
    await putBytes(s, "Nested/Sub/old.md", null);
    await putBytes(s, "Nested", bytes("file replacing nested empty dirs"));
    await putBytes(s, "old-root.md", null);
    staleDelete = true;
    await fs.mkdir(join(realRoot, "EmptyRoot"));
    await putBytes(s, "emptyroot", bytes("file replacing root empty dir"));
    await fs.mkdir(join(realRoot, "Dir", "EmptySub"));
    await putBytes(s, "Dir/emptysub", bytes("file replacing nested empty dir"));

    const res = await run(true);
    expect(res.status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "README.md"), "utf8")).toBe("remote updated");
    expect(new Uint8Array(await fs.readFile(join(realRoot, "Dir", "Sub", "bin.dat")))).toEqual(bin2);
    expect(new Uint8Array(await fs.readFile(join(realRoot, "bom.md")))).toEqual(bom2);
    expect(await fs.readFile(join(realRoot, "merge.md"), "utf8")).toBe("local one\ntwo\nremote three\n");
    expect(s.read("merge.md")).toBe("local one\ntwo\nremote three\n");
    expect(await fs.readFile(join(realRoot, "conflict.md"), "utf8")).toBe("remote conflict\n");
    const conflictFile = (await fs.readdir(realRoot)).find(n => n.startsWith("conflict (conflict "));
    expect(conflictFile).toBeDefined();
    expect(await fs.readFile(join(realRoot, conflictFile!), "utf8")).toBe("local conflict\n");
    expect(s.read(conflictFile!)).toBe("local conflict\n");
    expect((await fs.lstat(join(realRoot, "Nested"))).isFile()).toBe(true);
    expect(await fs.readFile(join(realRoot, "Nested"), "utf8")).toBe("file replacing nested empty dirs");
    expect(staleDelete).toBe(false);
    await expect(fs.lstat(join(realRoot, "old-root.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(join(realRoot, "emptyroot"), "utf8")).toBe("file replacing root empty dir");
    const rootEntries = await fs.readdir(realRoot);
    expect(rootEntries).toContain("emptyroot");
    expect(rootEntries).not.toContain("EmptyRoot");
    expect(await fs.readFile(join(realRoot, "Dir", "emptysub"), "utf8")).toBe("file replacing nested empty dir");
    const dirEntries = await fs.readdir(join(realRoot, "Dir"));
    expect(dirEntries).toContain("emptysub");
    expect(dirEntries).not.toContain("EmptySub");

    // 3. Pre-Step-1 CAS miss (exit 2) triggers clean rescan without aborting and preserves concurrent edit.
    await s.put("README.md", "remote v3");
    faultMode = "cas-miss-once";
    const afterCas = await run(true);
    expect(afterCas.status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "README.md"), "utf8")).toBe("remote v3");
    const casConflict = (await fs.readdir(realRoot)).find(n => n.startsWith("README (conflict "));
    expect(casConflict).toBeDefined();
    expect(await fs.readFile(join(realRoot, casConflict!), "utf8")).toBe("concurrent-edit");

    // 4. Post-Step-1 quarantine crash leaves target absent and both versions in hidden .part files;
    //    verify full restart and recovery across remote update, clean 3-way merge, and conflict overwrite.
    const listParts = async () => new Set((await fs.readdir(realRoot)).filter(n => n.endsWith(".part")));
    const expectNewQuarantineAndStage = async (beforeParts: Set<string>, expectedOld: string, expectedNext: string) => {
      const added = [...await listParts()].filter(n => !beforeParts.has(n));
      const oldPart = added.find(n => /^\.forge-vault-sync-old-.+\.part$/.test(n));
      const stagePart = added.find(n => /^\.forge-vault-sync-(?!old-).+\.part$/.test(n));
      expect(added).toHaveLength(2);
      expect(oldPart).toBeDefined();
      expect(stagePart).toBeDefined();
      expect(await fs.readFile(join(realRoot, oldPart!), "utf8")).toBe(expectedOld);
      expect(await fs.readFile(join(realRoot, stagePart!), "utf8")).toBe(expectedNext);
      return { oldPart: oldPart!, stagePart: stagePart! };
    };

    // 4a. Clean remote update (README.md: "remote v3" -> "remote v4").
    await s.put("README.md", "remote v4");
    const parts4a = await listParts();
    faultMode = "post-step1-fail";
    await expect(run(true)).rejects.toThrow("Windows replacement");
    await expect(fs.lstat(join(realRoot, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const files4a = await expectNewQuarantineAndStage(parts4a, "remote v3", "remote v4");
    expect((await new Journal(connection(d.app)!).load()).pending).toBeDefined();
    faultMode = "";
    const review4a = await run(false);
    expect(review4a.status).toBe("approval");
    expect(review4a.approvals).toEqual([expect.objectContaining({ direction: "rollback", observed: null, paths: ["README.md"] })]);
    expect((await new Journal(connection(d.app)!).load()).pending).toBeUndefined();
    expect((await run(true)).status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "README.md"), "utf8")).toBe("remote v4");
    expect(await fs.readFile(join(realRoot, files4a.oldPart), "utf8")).toBe("remote v3");
    expect(await fs.readFile(join(realRoot, files4a.stagePart), "utf8")).toBe("remote v4");
    expect((await run(false)).status).toBe("synced");

    // 4b. Clean 3-way merge (merge.md): follows the buffered F7 contract — no auto-written conflict copy
    //     before approval; both localMergeEdit (archived as "Observed on device" during rollback review
    //     because durableWrites is false) and mergedText ("Intended write") survive in Journal.backups and hidden .part files.
    const localMergeEdit = "local four\ntwo\nremote three\n";
    const remoteMergeEdit = "local one\ntwo\nremote four\n";
    const mergedText = "local four\ntwo\nremote four\n";
    await fs.writeFile(join(realRoot, "merge.md"), localMergeEdit);
    await s.put("merge.md", remoteMergeEdit);
    const parts4b = await listParts();
    const entriesBefore4b = new Set(await fs.readdir(realRoot));
    faultMode = "post-step1-fail";
    await expect(run(true)).rejects.toThrow("Windows replacement");
    await expect(fs.lstat(join(realRoot, "merge.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const files4b = await expectNewQuarantineAndStage(parts4b, localMergeEdit, mergedText);
    expect((await new Journal(connection(d.app)!).load()).pending).toBeDefined();
    faultMode = "";
    const review4b = await run(false);
    expect(review4b.status).toBe("approval");
    expect(review4b.approvals).toEqual([expect.objectContaining({ direction: "rollback", observed: null, paths: ["merge.md"] })]);
    const stateAfter4bReview = await new Journal(connection(d.app)!).load();
    expect(stateAfter4bReview.pending).toBeUndefined();
    await expect(fs.lstat(join(realRoot, "merge.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const newNonPart4b = (await fs.readdir(realRoot)).filter(n => !entriesBefore4b.has(n) && !n.endsWith(".part"));
    expect(newNonPart4b).toEqual([]);
    expect(await new Journal(connection(d.app)!).listBackups()).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "merge.md", source: "Observed on device", bytes: bytes(localMergeEdit) }),
      expect.objectContaining({ path: "merge.md", source: "Intended write", bytes: bytes(mergedText) }),
    ]));
    expect((await run(true)).status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "merge.md"), "utf8")).toBe(remoteMergeEdit);
    expect(s.read("merge.md")).toBe(remoteMergeEdit);
    expect(await new Journal(connection(d.app)!).listBackups()).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "merge.md", source: "Observed on device", bytes: bytes(localMergeEdit) }),
      expect.objectContaining({ path: "merge.md", source: "Intended write", bytes: bytes(mergedText) }),
    ]));
    expect(await fs.readFile(join(realRoot, files4b.oldPart), "utf8")).toBe(localMergeEdit);
    expect(await fs.readFile(join(realRoot, files4b.stagePart), "utf8")).toBe(mergedText);
    expect((await run(false)).status).toBe("synced");

    // 4c. Conflict overwrite (conflict.md): conflict copy exists before replace crashes after Step 1.
    await fs.writeFile(join(realRoot, "conflict.md"), "local conflict 2\n");
    await s.put("conflict.md", "remote conflict 2\n");
    const parts4c = await listParts();
    const conflictsBefore4c = new Set((await fs.readdir(realRoot)).filter(n => n.startsWith("conflict (conflict ")));
    faultMode = "post-step1-fail";
    await expect(run(true)).rejects.toThrow("Windows replacement");
    await expect(fs.lstat(join(realRoot, "conflict.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const newConflict4c = (await fs.readdir(realRoot)).find(n => n.startsWith("conflict (conflict ") && !conflictsBefore4c.has(n));
    expect(newConflict4c).toBeDefined();
    expect(await fs.readFile(join(realRoot, newConflict4c!), "utf8")).toBe("local conflict 2\n");
    await expectNewQuarantineAndStage(parts4c, "local conflict 2\n", "remote conflict 2\n");
    expect((await new Journal(connection(d.app)!).load()).pending).toBeDefined();
    faultMode = "";
    const review4c = await run(false);
    expect(review4c.status).toBe("approval");
    expect(review4c.approvals).toEqual([expect.objectContaining({ direction: "rollback", observed: null, paths: ["conflict.md"] })]);
    expect((await run(true)).status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "conflict.md"), "utf8")).toBe("remote conflict 2\n");
    expect(s.read("conflict.md")).toBe("remote conflict 2\n");
    expect(await fs.readFile(join(realRoot, newConflict4c!), "utf8")).toBe("local conflict 2\n");
    expect(s.read(newConflict4c!)).toBe("local conflict 2\n");
    expect((await run(false)).status).toBe("synced");
    expect(launch).toHaveBeenCalled();
    await staleAfterUpload(s, realRoot, run);
  } finally {
    Object.defineProperty(process, "platform", origPlatform);
    if (origSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = origSystemRoot;
    vi.restoreAllMocks();
    await fs.rm(realRoot, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(process.platform !== "win32")("win32 native NTFS reconcile updates, merges, conflicts, deletes and removes empty folders", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-e2e-"));
  const bin1 = Uint8Array.of(0x00, 0xff, 0x1a, 0x0d, 0x0a);
  const bin2 = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe);
  const bom1 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v1\n"));
  const bom2 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v2\n"));
  try {
    const s = await server();
    await s.put("merge.md", "one\ntwo\nthree\n");
    await s.put("conflict.md", "base line\n");
    await putBytes(s, "Dir/Sub/bin.dat", bin1);
    await putBytes(s, "bom.md", bom1);
    await putBytes(s, "Nested/Sub/old.md", bytes("remove nested"));
    await putBytes(s, "old-root.md", bytes("remove root"));

    const d = await desktop(s, root, "win32");
    expect((await d.run()).status).toBe("synced");

    await s.put("README.md", "remote updated");
    await putBytes(s, "Dir/Sub/bin.dat", bin2);
    await putBytes(s, "bom.md", bom2);
    await fs.writeFile(join(root, "merge.md"), "local one\ntwo\nthree\n");
    await s.put("merge.md", "one\ntwo\nremote three\n");
    await fs.writeFile(join(root, "conflict.md"), "local conflict\n");
    await s.put("conflict.md", "remote conflict\n");
    await putBytes(s, "Nested/Sub/old.md", null);
    await putBytes(s, "Nested", bytes("file replacing nested empty dirs"));
    await putBytes(s, "old-root.md", null);
    await fs.mkdir(join(root, "EmptyRoot"));
    await putBytes(s, "emptyroot", bytes("file replacing root empty dir"));
    await fs.mkdir(join(root, "Dir", "EmptySub"));
    await putBytes(s, "Dir/emptysub", bytes("file replacing nested empty dir"));

    expect((await d.run(true)).status).toBe("synced");
    expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("remote updated");
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(bin2);
    expect(new Uint8Array(await fs.readFile(join(root, "bom.md")))).toEqual(bom2);
    expect(await fs.readFile(join(root, "merge.md"), "utf8")).toBe("local one\ntwo\nremote three\n");
    expect(await fs.readFile(join(root, "conflict.md"), "utf8")).toBe("remote conflict\n");
    const conflictFile = (await fs.readdir(root)).find(n => n.startsWith("conflict (conflict "));
    expect(conflictFile).toBeDefined();
    expect(await fs.readFile(join(root, conflictFile!), "utf8")).toBe("local conflict\n");
    expect((await fs.lstat(join(root, "Nested"))).isFile()).toBe(true);
    expect(await fs.readFile(join(root, "Nested"), "utf8")).toBe("file replacing nested empty dirs");
    await expect(fs.lstat(join(root, "old-root.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(join(root, "emptyroot"), "utf8")).toBe("file replacing root empty dir");
    const rootEntries = await fs.readdir(root);
    expect(rootEntries).toContain("emptyroot");
    expect(rootEntries).not.toContain("EmptyRoot");
    expect(await fs.readFile(join(root, "Dir", "emptysub"), "utf8")).toBe("file replacing nested empty dir");
    const dirEntries = await fs.readdir(join(root, "Dir"));
    expect(dirEntries).toContain("emptysub");
    expect(dirEntries).not.toContain("EmptySub");
    expect((await fs.readdir(root)).filter(n => n.endsWith(".part"))).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 60000);

test("darwin simulated Manual.run round-trip: updates, deletions, precheck, quarantine rescue, and durableWrites", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-e2e-"));
  const root = join(base, "vault");
  const quarantine = join(base, "quarantine");
  const bin1 = Uint8Array.of(0x00, 0xff, 0x1a, 0x0d, 0x0a);
  const bin2 = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe);
  const bom1 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v1\n"));
  const bom2 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v2\n"));
  try {
    await fs.mkdir(root, { mode: 0o700 });
    await fs.mkdir(quarantine, { mode: 0o700 });
    const s = await server();
    await s.put("merge.md", "one\ntwo\nthree\n");
    await s.put("conflict.md", "base line\n");
    await putBytes(s, "Dir/Sub/bin.dat", bin1);
    await putBytes(s, "bom.md", bom1);
    await putBytes(s, "empty.md", bytes("non-empty"));
    await putBytes(s, "Nested/Sub/old.md", bytes("remove nested"));
    await putBytes(s, "old-root.md", bytes("remove root"));
    await putBytes(s, "rescue-upd.md", bytes("upd v1"));
    await putBytes(s, "rescue-del.md", bytes("del v1"));

    let replacerCalls = 0;
    const late = new Map<string, Uint8Array>();
    const tidied: State["pending"][] = [];
    const events: string[] = [];
    const qFiles: string[] = [];

    const makeRelease = (name: string, data: Uint8Array) => {
      const qPath = join(quarantine, name);
      qFiles.push(qPath);
      return fs.writeFile(qPath, data).then(() => async () => {
        const fh = await fs.open(qPath, fsConstants.O_RDWR);
        try { await fh.truncate(0); await fh.sync(); } finally { await fh.close(); }
        events.push("release:" + name);
      });
    };

    class SimMacVault extends Notes {
      protected override get producer() {
        return async (_r: string, path: string, _size: number, _hash: string,
          transfer: (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>,
          prepare: () => Promise<void>) => {
          const chunks: Uint8Array[] = [];
          await transfer(async chunk => { chunks.push(new Uint8Array(chunk)); });
          await prepare();
          const full = join(root, path);
          await fs.mkdir(join(full, ".."), { recursive: true });
          await fs.writeFile(full, Buffer.concat(chunks), { flag: "wx" });
        };
      }
      override async quarantine() { return "private"; }
      override async tidy(load: () => Promise<State>) { tidied.push((await load()).pending); }
      protected override get macReplacer() {
        return async (_r: string, _q: string, path: string, _expected: Uint8Array,
          next: Uint8Array | null): Promise<MacReplaceResult> => {
          replacerCalls++;
          if (next) await fs.writeFile(join(root, path), next);
          else await fs.unlink(join(root, path));
          const rescued = late.get(path);
          late.delete(path);
          return rescued ? { landed: true, rescued, releaseQuarantine: await makeRelease(path, rescued) } : { landed: true };
        };
      }
      override async removeEmptyFolder(path: string): Promise<boolean> {
        const full = join(root, path);
        await fs.rmdir(full);
        return true;
      }
    }

    const d = await device(s);
    const host = {
      ...d.host,
      adapter: {
        ...d.adapter,
        getFullPath: () => root,
        exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false),
        stat: async (p: string) => {
          try {
            const st = await fs.lstat(join(root, p));
            if (st.isSymbolicLink()) return null;
            return { type: st.isDirectory() ? "folder" : "file", size: st.size };
          } catch (error) {
            if ((error as { code?: string }).code === "ENOENT") return null;
            throw error;
          }
        },
      },
    };
    const vault = new SimMacVault(host as unknown as Vault, fs, "darwin");
    const run = async (approve = false, seenApprovals?: Approval[]) => {
      let outcome!: Outcome;
      await new Manual(d.app, s.http).run(vault, "fake", "MacBook", r => { outcome = r; }, async (_repo, changes) => {
        seenApprovals?.push(...changes);
        return approve;
      });
      return outcome;
    };

    expect(vault.durableWrites).toBe(true);
    expect(vault.canMacReplace("README.md")).toBe(true);
    expect(vault.canMacReplace("Dir/Sub/bin.dat")).toBe(true);
    expect(vault.manualPull({ kind: "replace", path: "a.md", expected: bytes("old"), bytes: bytes("new"), after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "replace", path: "Dir/a.md", expected: bytes("old"), bytes: null, after: [] })).toBe(false);
    expect(() => vault.preflight([
      { kind: "replace", path: "a.md", expected: bin1, bytes: bin2, after: [] },
      { kind: "replace", path: "Dir/old.md", expected: bytes("x"), bytes: null, after: [] },
    ])).not.toThrow();

    // 1. Initial pull.
    expect((await run()).status).toBe("synced");
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(bin1);
    // Leftovers go once per finished sync, with the journal to say what to keep.
    expect(tidied).toEqual([undefined]);

    // 2. Updates (text, binary, BOM, zero-byte), 3-way merge, conflict copy, deletions, empty folder removal.
    await s.put("README.md", "remote updated");
    await putBytes(s, "Dir/Sub/bin.dat", bin2);
    await putBytes(s, "bom.md", bom2);
    await putBytes(s, "empty.md", new Uint8Array(0));
    await fs.writeFile(join(root, "merge.md"), "local one\ntwo\nthree\n");
    await s.put("merge.md", "one\ntwo\nremote three\n");
    await fs.writeFile(join(root, "conflict.md"), "local conflict\n");
    await s.put("conflict.md", "remote conflict\n");
    await putBytes(s, "Nested/Sub/old.md", null);
    await putBytes(s, "Nested", bytes("file replacing nested empty dirs"));
    await putBytes(s, "old-root.md", null);

    const bulkApprovals: Approval[] = [];
    expect((await run()).status).toBe("approval");
    expect(tidied).toHaveLength(1);
    expect((await run(true, bulkApprovals)).status).toBe("synced");
    expect(tidied).toEqual([undefined, undefined]);
    expect(bulkApprovals.every(a => a.direction !== "rollback")).toBe(true);
    expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("remote updated");
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(bin2);
    expect(new Uint8Array(await fs.readFile(join(root, "bom.md")))).toEqual(bom2);
    expect((await fs.stat(join(root, "empty.md"))).size).toBe(0);
    expect(await fs.readFile(join(root, "merge.md"), "utf8")).toBe("local one\ntwo\nremote three\n");
    expect(await fs.readFile(join(root, "conflict.md"), "utf8")).toBe("remote conflict\n");
    expect(await fs.readFile(join(root, "Nested"), "utf8")).toBe("file replacing nested empty dirs");
    await expect(fs.lstat(join(root, "old-root.md"))).rejects.toMatchObject({ code: "ENOENT" });

    // No unnecessary rollback prompts after clean durableWrites syncs.
    const savedBefore = await new Journal(connection(d.app)!).load();
    expect(savedBefore.effects).toMatchObject([{ path: expect.stringMatching(/^conflict \(conflict /), missingOnly: true }]);

    // 3. In-process precheck catches stale/missing files before invoking macReplacer.
    const beforePrecheck = replacerCalls;
    await fs.writeFile(join(root, "README.md"), "changed locally");
    expect(await vault.replace("README.md", bytes("remote updated"), bytes("next"), "private")).toBe(false);
    expect(await vault.replace("README.md", bytes("remote updated"), null, "private")).toBe(false);
    expect(replacerCalls).toBe(beforePrecheck);
    await fs.writeFile(join(root, "README.md"), "remote updated");

    // 4. Pre-swap edit quarantine rescue on BOTH update and deletion with save-before-release ordering.
    const origSave = Journal.prototype.save;
    const updRescued = bytes("rescued update edit");
    const delRescued = bytes("rescued delete edit");
    const updSha = await blobSha(updRescued);
    const delSha = await blobSha(delRescued);
    const saveSpy = vi.spyOn(Journal.prototype, "save").mockImplementation(async function (this: Journal, state: State) {
      if (state.retained?.some(r => r.sha === updSha) && !events.includes("save:upd")) events.push("save:upd");
      if (state.retained?.some(r => r.sha === delSha) && !events.includes("save:del")) events.push("save:del");
      return origSave.call(this, state);
    });
    try {
      await s.put("rescue-upd.md", "upd v2");
      await s.put("rescue-del.md", null);
      late.set("rescue-upd.md", updRescued).set("rescue-del.md", delRescued);
      const rescuedRun = await run(false);
      expect(rescuedRun.status).toBe("synced");
      expect(rescuedRun.approvals).toEqual([]);
      expect(events.indexOf("save:upd")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("save:upd")).toBeLessThan(events.indexOf("release:rescue-upd.md"));
      expect(events.indexOf("save:del")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("save:del")).toBeLessThan(events.indexOf("release:rescue-del.md"));
      for (const qPath of qFiles) expect((await fs.stat(qPath)).size).toBe(0);
      expect(await fs.readFile(join(root, "rescue-upd.md"), "utf8")).toBe("upd v2");
      await expect(fs.lstat(join(root, "rescue-del.md"))).rejects.toMatchObject({ code: "ENOENT" });
      const entries = await fs.readdir(root);
      const updConflict = entries.find(n => n.startsWith("rescue-upd (conflict "))!;
      const delConflict = entries.find(n => n.startsWith("rescue-del (conflict "))!;
      expect(updConflict).toBeDefined();
      expect(delConflict).toBeDefined();
      expect(await fs.readFile(join(root, updConflict), "utf8")).toBe("rescued update edit");
      expect(await fs.readFile(join(root, delConflict), "utf8")).toBe("rescued delete edit");
      expect(s.read(updConflict)).toBe("rescued update edit");
      expect(s.read(delConflict)).toBe("rescued delete edit");
      const finalState = await new Journal(connection(d.app)!).load();
      expect(await new Journal(connection(d.app)!).listBackups()).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: "rescue-upd.md", sha: updSha, source: "Pre-swap edit" }),
        expect.objectContaining({ path: "rescue-del.md", sha: delSha, source: "Pre-swap edit" }),
      ]));
      expect(finalState.retained ?? []).toEqual([]);
      expect(finalState.effects).toHaveLength(3);
      expect(finalState.effects).toEqual(expect.arrayContaining([
        ...savedBefore.effects!,
        { path: updConflict, current: updSha, missingOnly: true },
        { path: delConflict, current: delSha, missingOnly: true },
      ]));
    } finally { saveSpy.mockRestore(); }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("idle main checks use the reconciled ETag, bypass unchanged main for recovery and reject stale heads", async () => {
  const s = await server();
  const http = s.http;
  s.http = vi.fn(async req => {
    if (!req.url.endsWith("/git/ref/heads/main")) return http(req);
    const etag = '"' + s.head + '"';
    if (req.headers?.["If-None-Match"] === etag) return respond(304);
    return { ...await http(req), headers: { ETag: etag } };
  });
  const d = await device(s);
  expect(await d.manual.unchanged("fake")).toBe(false);
  expect((await d.run()).status).toBe("synced");
  const journal = new Journal(connection(d.app)!);
  const state = await journal.load();
  vi.mocked(s.http).mockClear();
  expect(await d.manual.unchanged("fake")).toBe(true);
  expect(s.http).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    headers: expect.objectContaining({ "If-None-Match": '"' + s.head + '"' }),
  }));
  await journal.save({ ...state, losses: ["lost.md"] });
  expect(await d.manual.unchanged("fake")).toBe(false);
  expect(s.http).toHaveBeenCalledOnce();
  expect((await d.run()).losses).toEqual(["lost.md"]);
  await s.put("new.md", "incoming");
  expect(await d.manual.unchanged("fake")).toBe(false);
  expect(await d.manual.unchanged("fake")).toBe(false);
  expect((await d.run()).status).toBe("synced");
  expect(decode(d.files.get("new.md"))).toBe("incoming");
});

test("missing recovery flag prevents idle skips and stops sync without backfill", async () => {
  const s = await server(), d = await device(s);
  expect((await d.run()).status).toBe("synced");
  const target = connection(d.app)!;
  const journal = new Journal(target);
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("forge-vault-sync-v1", 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("journal", "readwrite");
      const records = tx.objectStore("journal");
      records.delete([target.id, target.generation, "recovery"]);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
  expect(await d.manual.unchanged("fake")).toBe(false);
  await expect(d.run()).rejects.toThrow("Unsupported journal");
  await expect(journal.load()).rejects.toThrow("Unsupported journal");
});

test.each([false, true])("refuses unanchored note bases without changing the vault (head=%s)", async head => {
  const s = await server(), d = await device(s);
  const journal = new Journal(connection(d.app)!);
  const path = "README.md", original = bytes("initial");
  const state = { tracked: [{ path, base: await blobSha(original) }],
    ...(head ? { noteHead: s.head, legacyBases: [path] } : {}) };
  await journal.save(state);
  d.files.set(path, original);
  await s.put(path, null);
  await expect(d.run()).rejects.toThrow("Unsupported journal");
  expect(d.files.get(path)).toEqual(original);
  expect(s.pushes).toBe(0);
});

test("win32 local creations and later edits upload despite a blocked path and survive subsequent passes", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-upload-"));
  try {
    const s = await server();
    await s.put("blocked.md", "target", "120000");
    await fs.writeFile(join(root, "README.md"), "initial");
    await fs.writeFile(join(root, "blocked.md"), "local");
    const d = await desktop(s, root, "win32");
    const path = join(root, "New.md");
    for (const value of ["", "written"]) {
      await fs.writeFile(path, value);
      const result = await d.run();
      expect(result.skipped).toEqual(["blocked.md"]);
      expect(syncResult(result)).toBe("skipped");
      expect(s.entries().some(e => e.path === "New.md")).toBe(true);
      expect(s.read("New.md")).toBe(value);
      expect(syncResult(await d.run())).toBe("skipped");
      expect(await fs.readFile(path, "utf8")).toBe(value);
    }
    await s.put("blocked.md", null);
    expect(syncResult(await d.run())).toBe("done");
    expect(s.read("blocked.md")).toBe("local");
    expect(await fs.readFile(path, "utf8")).toBe("written");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.each([1, 2])("single win32 client with %i local creations missing after upload", async count => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-missing-"));
  try {
    const s = await server();
    const d = await desktop(s, root, "win32");
    await fs.writeFile(join(root, "README.md"), "initial");
    const names = ["A.md", "B.md", "C.md", "D.md"];
    for (const name of names) await fs.writeFile(join(root, name), name);
    expect(syncResult(await d.run())).toBe("done");
    expect(s.entries()).toHaveLength(5);
    const missing = names.slice(0, count);
    for (const name of missing) {
      expect(s.read(name)).toBe(name);
      expect(await fs.readFile(join(root, name), "utf8")).toBe(name);
      // Inject a physical disappearance after the successful upload.
      await fs.unlink(join(root, name));
    }
    const result = await d.run();
    expect(result.skipped).toEqual([]);
    if (count === 1) {
      expect(syncResult(result)).toBe("done");
      expect(s.entries().map(e => e.path)).not.toContain("A.md");
    } else {
      expect(syncResult(result)).toBe("approval");
      expect(result.approvals).toEqual([{ direction: "push", paths: missing, head: s.head }]);
      for (const name of missing) {
        expect(s.read(name)).toBe(name);
        await fs.writeFile(join(root, name), name);
      }
      expect(syncResult(await d.run())).toBe("done");
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("single win32 client retains rollback review after uploading an edit to a download", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-downloaded-"));
  try {
    const s = await server();
    const d = await desktop(s, root, "win32");
    // Simulate only the initial Windows placement on non-NTFS hosts.
    d.vault.atomicCreate = path => path === "README.md";
    d.vault.replace = async (path, expected, next) => {
      if (expected || !next) return false;
      await fs.writeFile(join(root, path), next, { flag: "wx" });
      return true;
    };
    expect(syncResult(await d.run())).toBe("done");
    const file = join(root, "README.md");
    await fs.writeFile(file, "edited");
    expect(syncResult(await d.run())).toBe("rollback");
    expect(syncResult(await d.run(true))).toBe("done");
    expect(s.read("README.md")).toBe("edited");
    expect(await fs.readFile(file, "utf8")).toBe("edited");
    await fs.unlink(file);
    const result = await d.run();
    expect(syncResult(result)).toBe("missing");
    expect(result.approvals[0]).toMatchObject({ direction: "rollback", observed: null, paths: ["README.md"] });
    expect(s.read("README.md")).toBe("edited");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("win32 verifies a delayed main after upload and again before library work", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-lag-"));
  try {
    const s = await server(), d = await desktop(s, root, "win32");
    const parent = s.head;
    d.vault.atomicCreate = path => path === "README.md";
    d.vault.replace = async (path, expected, next) => {
      if (expected || !next) return false;
      await fs.writeFile(join(root, path), next, { flag: "wx" });
      return true;
    };
    for (const name of ["A.md", "B.md"]) await fs.writeFile(join(root, name), name);
    const http = s.http;
    let lag = 2;
    s.http = async req => {
      if (s.pushes && req.url.endsWith("/git/ref/heads/main"))
        s.staleHead = lag-- > 0 ? parent : undefined;
      return http(req);
    };
    expect(syncResult(await d.run())).toBe("done");
    expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("initial");
    for (const name of ["A.md", "B.md"]) expect(s.read(name)).toBe(name);
    const journal = new Journal(connection(d.app)!);
    expect((await journal.load()).noteHead).toBe(s.head);

    // main can also regress between successful notes and the library scan.
    const inventory = vi.spyOn(d.vault, "inventory");
    const run = (reads: number) => new Manual(d.app, s.http).run(d.vault, "fake", "PC", result => {
      expect(result.status).toBe("synced");
      lag = reads;
      inventory.mockClear();
    }, async () => false, {
      vault: d.vault, selection: { mode: "all", folders: [] },
      progress() {}, pending() {}, remove: async () => false,
    });
    await run(1);
    expect(inventory).toHaveBeenCalled();
    expect(s.staleHead).toBeUndefined();
    await expect(run(Infinity)).rejects.toThrow(/library.*main/i);
    expect(inventory).not.toHaveBeenCalled();
    expect((await journal.load()).noteHead).toBe(s.head);
    expect(s.pushes).toBe(1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("a confirmed library push protects the next run from its stale parent without skipping note checks", async () => {
  const { s, count } = await libraryServer();
  const d = await libraryDevice(s);
  const parent = s.head;
  d.files.set("Book.pdf", bytes("book"));
  await d.sync();
  expect(await d.manual.unchanged("fake")).toBe(false);
  const journal = new Journal(connection(d.app)!);
  const published = await journal.load();
  expect(published.noteHead).toBe(s.head);
  s.staleHead = parent;
  expect(syncResult(await d.run())).toBe("history");
  expect(await journal.load()).toEqual(published);
  s.staleHead = undefined;
  await d.sync();
  expect(count()).toBe(1);
  expect(s.pushes).toBe(1);
});
