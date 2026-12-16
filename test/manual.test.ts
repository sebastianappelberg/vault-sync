import "fake-indexeddb/auto";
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
import { Notes } from "../src/sync/vault";
import { respond } from "./fakeHttp";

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
      expect(this.parents.get(head!)).toBe(base);
      return respond(200, { status: "ahead", base_commit: { sha: base }, merge_base_commit: { sha: base } });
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
    const swap = async (path: string, flags: string) => {
      await fs.symlink(outside, join(base, "link"));
      await fs.rename(join(base, "link"), path);
      return fs.open(path, flags);
    };
    const vault = new Notes(host as unknown as Vault, { ...fs, open: swap });
    await expect(vault.scan()).rejects.toThrow("Incomplete");
    expect((await vault.scan())[0]?.kind).toBe("symlink");
    await fs.unlink(leaf);
    await expect(vault.replace("x.md", null, bytes("new"))).rejects.toThrow();
    await expect(vault.replace("x.md", bytes("owner"), bytes("new"))).rejects.toThrow("Pending desktop");
    await expect(vault.replace("folder/x.md", null, bytes("new"))).rejects.toThrow("Pending desktop");
    expect(await fs.readFile(outside, "utf8")).toBe("owner");
    expect(a.adapter.readBinary).not.toHaveBeenCalled();
    // The injected link now occupies the private staging name. The
    // failed exclusive open must not clean up a file it never owned.
    const [stage] = await fs.readdir(root);
    expect(stage).toMatch(/^\.forge-vault-sync-/);
    expect(await fs.readlink(join(root, stage!))).toBe(outside);
    await fs.unlink(join(root, stage!));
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
    const open = async (path: string, flags: string) => {
      await fs.rename(dir, join(base, "old"));
      await fs.symlink(outside, dir);
      return fs.open(path, flags);
    };
    const vault = new Notes(host as unknown as Vault, { ...fs, open });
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

test("F6 desktop never writes through a visible destination", async () => {
  const a = await device(await server());
  const root = await fs.mkdtemp(join(tmpdir(), "publish-"));
  const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
  const path = join(root, "x.md");
  const open = async (name: string, flags: string, mode?: number) => {
    const file = await fs.open(name, flags, mode);
    if (name === path && flags.includes("w")) await fs.writeFile(path, "owner");
    return file;
  };
  const link = async (stage: string, dest: string) => {
    expect(await fs.readFile(stage, "utf8")).toBe("newer");
    await fs.writeFile(dest, "owner");
    await fs.link(stage, dest);
  };
  try {
    const vault = new Notes(host as unknown as Vault, { ...fs, open, link });
    await vault.replace("x.md", null, bytes("newer")).catch(() => false);
    expect(await fs.readFile(path, "utf8")).toBe("owner");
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

test("F6 unsupported hard links fail visibly and leave no partial file", async () => {
  const a = await device(await server());
  const root = await fs.mkdtemp(join(tmpdir(), "unsupported-"));
  const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
  try {
    const vault = new Notes(host as unknown as Vault, { ...fs, link: async () => { throw new Error("unsupported"); } });
    await expect(vault.replace("n.md", null, bytes("new"))).rejects.toThrow("hard link");
    expect(await fs.readdir(root)).toEqual([]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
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
