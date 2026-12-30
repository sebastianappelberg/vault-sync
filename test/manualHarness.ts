import "fake-indexeddb/auto";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import type { Vault } from "obsidian";
import { blobSha, type Outcome } from "../src/engine";
import type { Http, HttpResponse } from "../src/github/http";
import { digest } from "../src/library/assets";
import type { Library, LibraryReview, Selection } from "../src/library/sync";
import { Manual } from "../src/sync/manual";
import { Notes } from "../src/sync/vault";
import { respond } from "./fakeHttp";

export const bytes = (s: string) => new TextEncoder().encode(s);
export const decode = (b?: Uint8Array) => new TextDecoder().decode(b);
export type Entry = { path: string; type: string; sha: string; mode: string };

export class Server {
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

export async function device(server: Server) {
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

export async function server() {
  const s = new Server();
  await s.put("README.md", "initial", "100755");
  return s;
}

// Electron's network layer reuses a GET answer for GitHub's 60 seconds.
// Measured in Electron: no-cache and an explicit If-None-Match reach the
// server, no-store doesn't. Only a tagged server can answer 304.
export function cached(s: Server, tagged: boolean) {
  const http = s.http, saved = new Map<string, HttpResponse>();
  let reused = 0, unchanged = 0;
  s.http = async req => {
    if ((req.method ?? "GET") !== "GET" || req.headers?.Range) return http(req);
    const known = req.headers?.["If-None-Match"];
    const hit = saved.get(req.url);
    if (hit && !known && req.headers?.["Cache-Control"] !== "no-cache") { reused++; return hit; }
    let response = await http(req);
    if (tagged && response.status === 200 && req.url.endsWith("/git/ref/heads/main")) {
      const etag = '"' + JSON.parse(response.text).object.sha + '"';
      if (known === etag) { unchanged++; return respond(304); }
      response = { ...response, headers: { ...response.headers, ETag: etag } };
    }
    saved.set(req.url, response);
    return response;
  };
  return { reused: () => reused, unchanged: () => unchanged };
}

export async function staleAfterUpload(s: Server, root: string, run: () => Promise<Outcome>) {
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

export async function libraryServer() {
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

export async function libraryDevice(s: Server) {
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

export async function reviewDevice(s: Server, desktop = false) {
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

export async function desktop(s: Server, root: string, platform: string, configDir = ".obsidian") {
  const d = await device(s);
  const host = { ...d.host, configDir, adapter: { ...d.adapter, getFullPath: () => root,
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
  const run = async (approve = false, library = false, extra: Partial<Library> = {}) => {
    let result!: Outcome;
    const pending: string[] = [];
    await new Manual(d.app, s.http).run(vault, "fake", "Computer", r => { result = r; }, async () => approve,
      library ? { vault, selection: { mode: "all", folders: [] }, pending: m => pending.push(m),
        progress() {}, remove: async () => false, ...extra } : undefined);
    return { ...result, pending };
  };
  return { ...d, vault, run };
}

export async function putBytes(s: Server, path: string, value: Uint8Array | null, mode = "100644") {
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
