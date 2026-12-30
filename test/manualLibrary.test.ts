import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { Vault } from "obsidian";
import type { Http } from "../src/github/http";
import { CHUNK, digest } from "../src/library/assets";
import { Manual } from "../src/sync/manual";
import { syncResult } from "../src/sync/scheduler";
import { connection, Journal } from "../src/sync/store";
import { Notes } from "../src/sync/vault";
import { cached, bytes, decode, device, libraryDevice, libraryServer, reviewDevice } from "./manualHarness";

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

test("Android resumes after offline restart, preserves changed staging and places verified download", async () => {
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
    stat: async (p: string) => d.files.has(p) ? { type: "file", size: d.files.get(p)!.length } : null,
    writeBinary: async (p: string) => d.files.set(p, new Uint8Array()),
    appendBinary: async (p: string, buf: ArrayBuffer) => {
      if (!buf.byteLength) return;
      const old = d.files.get(p)!;
      const next = new Uint8Array(old.length + buf.byteLength);
      next.set(old);
      next.set(new Uint8Array(buf), old.length);
      d.files.set(p, next);
    },
    rename: async (from: string, to: string) => {
      if (d.files.has(to)) throw new Error("Destination file already exists!");
      d.files.set(to, d.files.get(from)!);
      d.files.delete(from);
    },
  });
  Object.assign(d.host, { getFileByPath: (p: string) => d.files.has(p) ? { path: p } : null });
  let unreadable = false;
  vi.stubGlobal("fetch", async (url: URL) => {
    if (unreadable) return new Response(null, { status: 404 });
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
    await expect(run()).rejects.toThrow("Could not reach GitHub");
    const partial = stages()[0]!;
    d.files.set(partial, bytes("owner edit"));
    offline = false;
    unreadable = true;
    await run();
    expect(starts).toEqual([0, CHUNK, 2*CHUNK, 2*CHUNK, 3*CHUNK, 4*CHUNK]);
    expect(decode(d.files.get(partial))).toBe("owner edit");
    const completed = stages()[1]!;
    expect(pending.join()).toContain(completed);
    expect(pending.join()).toContain(path);
    d.files.get(completed)![0] = 42;
    unreadable = false;
    await run();
    expect(d.files.get(completed)![0]).toBe(42);
    expect(digest(d.files.get(path)!)).toBe(sha256);
    expect(stages()).toEqual([partial, completed]);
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

test.each([true, false])("cached answers never hide an uploaded book or its index (ETag %s)", async tagged => {
  const { s, count, index } = await libraryServer();
  cached(s, tagged);
  const d = await libraryDevice(s);
  for (const name of ["One.pdf", "Two.pdf"]) {
    d.files.set(name, bytes(name));
    await d.sync();
    expect(index()[name].sha256).toBe(digest(bytes(name)));
    expect(syncResult(await d.run())).toBe("done");
  }
  expect(count()).toBe(2);
  expect(s.pushes).toBe(2);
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
