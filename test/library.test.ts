import "fake-indexeddb/auto";
import { Chunks } from "../src/library/chunks";
import { expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import type { Vault } from "obsidian";
import { Assets, CHUNK, digest } from "../src/library/assets";
import { filename, INDEX, LIMIT, readIndex, validate } from "../src/library/index";
import { selected, syncLibrary } from "../src/library/sync";
import type { JournalState } from "../src/sync/store";
import { blobSha, type Git } from "../src/engine";
import { Notes } from "../src/sync/vault";
import { respond } from "./fakeHttp";

const hash = "c".repeat(64);
const record = { sha256: hash, size: 2, asset: "library-0001/" + hash + ".pdf" };
const release = { id: 1, tag_name: "library-0001", draft: false };
const metadata = { id: 2, name: hash + ".pdf", state: "uploaded", digest: "sha256:" + hash, size: 2 };

test("library paths, selection boundaries, provenance and duplicate keys", async () => {
  const selection = { mode: "chosen" as const, folders: ["Books"] };
  expect(selected(selection, "Bookshelf/a.pdf")).toBe(false);
  expect(selected(selection, "Books/Work/a.pdf")).toBe(true);
  for (const p of ["../a.pdf", "a/.x/b.pdf", "a\\b.pdf", "CON.pdf", "a.md", "a.pdf ", "x:/a.pdf"])
    expect(() => validate(new Map([[p, record]]))).toThrow();
  for (const p of ["a.pdf", "A.pdf/b.pdf", "a.PDF/b.pdf"])
    expect(() => validate(new Map([["A.pdf", record], [p, record]]))).toThrow();
  for (const asset of ["https://other.invalid", "library-0000/" + hash + ".pdf", "library-0001/" + hash + ".epub"])
    expect(() => validate(new Map([["x.pdf", { ...record, asset }]]))).toThrow();
  const field = '"x.pdf":' + JSON.stringify(record);
  const bytes = new TextEncoder().encode("{" + field + "," + field + "}");
  await expect(readIndex({ blob: async () => bytes } as unknown as Git, {
    head: "", entries: [{ path: INDEX, kind: "file", sha: await blobSha(bytes) }],
  })).rejects.toThrow();
});

test("reject starter, wrong size, wrong digest and foreign release", async () => {
  for (const change of [{ state: "starter" }, { size: 9 }, { digest: undefined }, { digest: "sha256:no" }]) {
    const assets = new Assets(async req => respond(200, req.url.includes("/assets") ?
      [{ ...metadata, ...change }] : [release]), "me/test", "", async () => {}, () => {});
    await expect(assets.verify(record)).rejects.toThrow();
    await expect(assets.verify({ ...record, asset: record.asset.replace("0001","0002") })).rejects.toThrow();
  }
});

test("page through 1000 assets and roll over", async () => {
  const releases = [release], data = Uint8Array.of(1,2), sha = digest(data);
  let uploaded = false;
  const assets = new Assets(async req => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/releases")) {
      if (req.method === "POST") releases.push({ ...release, id: 2, tag_name: JSON.parse(String(req.body)).tag_name });
      return respond(200, releases);
    }
    if (url.pathname.endsWith("/1/assets")) {
      const page = Number(url.searchParams.get("page"));
      return respond(200, page > 10 ? [] : Array.from({length: 100}, (_,i) => ({ id: page*100+i, name: "other"+i })));
    }
    if (req.method === "POST") uploaded = true;
    return respond(200, uploaded ? [{ ...metadata, name: filename("x.pdf", sha), digest: "sha256:" + sha }] : []);
  }, "me/test", "", async () => {}, () => {});
  expect((await assets.ensure("x.pdf", data, sha)).asset).toBe("library-0002/" + sha + ".pdf");
});

test("ignored, misaligned, short and corrupt ranges cannot publish", async () => {
  for (const [status, range, data] of [
    [200, "bytes 0-1/2", [1,2]], [206, "bytes 1-2/3", [1,2]], [206, "bytes 0-1/2", [1]],
    [206, "bytes 0-1/3", [1,2]], [206, "bytes 0-1/2", [1,2]],
  ] as const) {
    const assets = new Assets(async req => req.headers?.Range ?
      respond(status, Uint8Array.from(data), { "Content-Range": range }) :
      respond(200, req.url.includes("/assets") ? [metadata] : [release]), "me/test", "", async () => {}, () => {});
    const append = vi.fn(async () => {});
    const cache = new Chunks({ id: 9, generation: "tablet", name: "me/test" }, "/vault", "bad.pdf", record, 2);
    await expect(assets.download(record, true, append, cache)).rejects.toThrow();
    expect(await cache.read(0, 2)).toBeUndefined();
    if (status !== 206 || range !== "bytes 0-1/2" || data.length !== 2) expect(append).not.toHaveBeenCalled();
  }
});

test("65 MiB plus tail, crash after append, resume with fresh objects, bounded local readback", async () => {
  const size = 13 * CHUNK + 417;
  const chunks = (i: number) => new Uint8Array(Math.min(CHUNK, size - i*CHUNK)).fill(i);
  const h = createHash("sha256");
  for (let i=0; i<14; i++) h.update(chunks(i));
  const sha = h.digest("hex");
  const entry = { sha256: sha, size, asset: "library-0001/" + sha + ".pdf" };
  const starts: number[] = [];
  let peak = 0;
  const client = () => new Assets(async req => {
    if (!req.headers?.Range) return respond(200, req.url.includes("/assets") ?
      [{ ...metadata, name: sha + ".pdf", size, digest: "sha256:" + sha }] : [release]);
    const start = Number(req.headers.Range.slice(6).split("-")[0]);
    starts.push(start);
    const data = chunks(start / CHUNK);
    // Each previous range must reach the stage before requesting another.
    expect([...sizes.values()].at(-1)).toBe(start);
    return { status: 206, headers: { "content-range": "bytes " + start + "-" + (start + data.length - 1) + "/" + size },
      arrayBuffer: data.buffer, text: "" };
  }, "me/test", "", async () => {}, () => {});
  const sizes = new Map<string, number>();
  let stop = true;
  const adapter = {
    getFullPath: () => "/storage/emulated/0/test", getResourcePath: () => "https://localhost/local",
    exists: async (p: string) => sizes.has(p), stat: async (p: string) => ({ size: sizes.get(p) }),
    writeBinary: async (p: string) => sizes.set(p, 0),
    appendBinary: async (p: string, data: ArrayBuffer) => {
      peak = Math.max(peak, data.byteLength);
      sizes.set(p, sizes.get(p)! + data.byteLength);
      if (stop && sizes.get(p)! > CHUNK) { stop = false; throw new Error("crash"); }
    },
  };
  const vault = new Notes({ adapter, configDir: ".obsidian" } as unknown as Vault, null);
  const run = () => {
    const cache = new Chunks({ id: 1, generation: "tablet", name: "me/test" }, vault.root, "large.pdf", entry, 2);
    const fresh = new Notes({ adapter, configDir: ".obsidian" } as unknown as Vault, null);
    return fresh.stage(size, append => client().download(entry, true, append, cache), () => {});
  };
  await expect(run()).rejects.toThrow("crash");
  let i = 0;
  vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
    pull(controller) { if (i === 14) controller.close(); else controller.enqueue(chunks(i++)); },
  })));
  const before = performance.now(), rss = process.resourceUsage().maxRSS;
  try {
    const path = await run();
    expect(sizes.get(path)).toBe(size);
    expect(await vault.localHash(path, size)).toBe(sha);
    console.log("Simulated range transfer + readback", Math.round(performance.now()-before), "ms, max RSS increase",
      process.resourceUsage().maxRSS - rss, "KiB, largest append", peak);
    expect(starts.slice(0,4)).toEqual([0, CHUNK, 2*CHUNK, 3*CHUNK]);
    expect(starts.at(-1)).toBe(13*CHUNK);
    expect(peak).toBe(CHUNK);
    expect([...sizes.values()]).toEqual([2*CHUNK,size]);
  } finally { vi.unstubAllGlobals(); }
}, 15000);

test("ranges are isolated by repository, device, vault, path, asset identity, digest and size", async () => {
  const target = { name: "me/test", id: 1, generation: "A" };
  const make = (repo = target, root = "/a", path = "a.pdf", entry = record, id = 2) =>
    new Chunks(repo, root, path, entry, id);
  await make().save(0, Uint8Array.of(7,8).buffer);
  for (const other of [make({ ...target, id: 3 }), make({ ...target, generation: "B" }), make(target, "/b"),
    make(target, "/a", "b.pdf"), make(target, "/a", "a.pdf", record, 4),
    ...[{ size: 3 }, { sha256: "a".repeat(64) }, { asset: "library-0002/" + metadata.name }]
      .map(change => make(target, "/a", "a.pdf", { ...record, ...change }))]) {
    expect(await other.read(0,2)).toBeUndefined();
  }
  expect(await make().read(0,2)).toEqual(Uint8Array.of(7,8).buffer);
  expect(await make().read(0,1)).toBeUndefined();
  await make().clear();
  expect(await make().read(0,2)).toBeUndefined();
});

test("corrupt cached range or changed GitHub asset ID fetches fresh bytes", async () => {
  const data = Uint8Array.of(7,8), sha = digest(data);
  const target = { name: "me/test", id: 8, generation: "tablet" };
  const entry = { ...record, sha256: sha, asset: "library-0001/" + sha + ".pdf" };
  const cache = (id: number) => new Chunks(target, "/vault", "a.pdf", entry, id);
  await cache(2).save(0, data.buffer);
  const db = await new Promise<IDBDatabase>(resolve => {
    const open = indexedDB.open("forge-vault-sync-ranges");
    open.onsuccess = () => resolve(open.result);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("chunks", "readwrite");
    const store = tx.objectStore("chunks");
    const key = [JSON.stringify([8, "tablet", "/vault", "a.pdf"]), 0];
    const get = store.get(key);
    get.onsuccess = () => store.put({ ...get.result, data: Uint8Array.of(9,9).buffer }, key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  const requests: string[] = [];
  for (const id of [2,2,3]) {
    const assets = new Assets(async req => {
      if (!req.headers?.Range) return respond(200, req.url.includes("/assets") ?
        [{ ...metadata, id, name: sha + ".pdf", digest: "sha256:" + sha }] : [release]);
      requests.push(req.url.split("/").pop()!);
      return respond(206, data, { "content-range": "bytes 0-1/2" });
    }, "me/test", "", async () => {}, () => {});
    await assets.download(entry, true, async bytes => { expect(bytes).toEqual(data.buffer); }, cache(id));
  }
  expect(requests).toEqual(["2","3"]);
});

test.each([502, 422])("upload HTTP %i with a starter retries on a new release and reuses only the verified asset", async status => {
  const releases = [release], data = Uint8Array.of(1,2), sha = digest(data);
  const uploads: number[] = [];
  const client = () => new Assets(async req => {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/releases")) {
      if (req.method === "POST") releases.push({ ...release, id: 2, tag_name: JSON.parse(String(req.body)).tag_name });
      return respond(200, releases);
    }
    const id = Number(url.pathname.split("/").at(-2));
    if (req.method === "POST") {
      uploads.push(id);
      return respond(id === 1 ? status : 201);
    }
    if (req.method && req.method !== "GET") throw new Error("unexpected mutation");
    return respond(200, uploads.includes(id) ? [{ ...metadata, id, name: sha + ".pdf",
      state: id === 1 ? "starter" : "uploaded", digest: id === 1 ? null : "sha256:" + sha }] : []);
  }, "me/test", "", async () => {}, () => {});
  for (let pass = 0; pass < 2; pass++)
    expect((await client().ensure("book.pdf", data, sha)).asset).toBe("library-0002/" + sha + ".pdf");
  expect(uploads).toEqual([1,2]);
});

test("confirms an upload accepted on the final attempt despite a lost response", async () => {
  let posts = 0;
  const assets = new Assets(async req => {
    if (req.method === "POST") {
      posts++;
      throw new Error("private transport details");
    }
    if (!req.url.includes("/assets")) return respond(200, [release]);
    return respond(200, posts === 6 ? [metadata] : []);
  }, "me/test", "", async () => {}, () => {});
  expect(await assets.ensure("book.pdf", Uint8Array.of(1,2), hash)).toEqual(record);
  expect(posts).toBe(6);
});

test.each([true, false])("identifies rejected library operation without leaking response data (create=%s)", async create => {
  let posts = 0;
  const assets = new Assets(async req => {
    if (req.method === "POST") {
      posts++;
      return respond(403, "private transport details");
    }
    return respond(200, create || req.url.includes("/assets") ? [] : [release]);
  }, "me/test", "", async () => {}, () => {});
  const result = assets.ensure("book.pdf", Uint8Array.of(1,2), hash);
  await expect(result).rejects.toThrow(create ? /release creation unconfirmed\. GitHub HTTP 403/ : /upload.*book.pdf.*HTTP 403/);
  await expect(result).rejects.not.toThrow(/private transport details/);
  expect(posts).toBe(1);
});

test.each([201, 422])("reports a pending upload when the final release is listed after HTTP %i", async status => {
  const posts: string[] = [];
  const assets = new Assets(async req => {
    const upload = req.url.includes("/assets");
    if (req.method === "POST") {
      posts.push(upload ? "upload" : "create");
      return respond(posts.length < 6 ? 502 : upload ? 201 : status);
    }
    if (upload) return respond(200, posts.includes("upload") ? [metadata] : []);
    return respond(200, posts.length >= 6 ? [release] : []);
  }, "me/test", "", async () => {}, () => {});
  const ensure = () => assets.ensure("book.pdf", Uint8Array.of(1,2), hash);
  await expect(ensure()).rejects.toThrow(/Library upload pending for book\.pdf.*safe to retry Sync now/i);
  expect(posts).toEqual(Array(6).fill("create"));
  await expect(ensure()).resolves.toEqual(record);
  expect(posts.slice(6)).toEqual(["upload"]);
});

test("selected EPUB resumes a saved final range and places automatically once verifiable", async () => {
  const path = "Books/Work/atlas.epub", sibling = "Bookshelf/atlas.epub";
  const size = 4 * CHUNK + 37;
  const block = (start: number) => new Uint8Array(Math.min(CHUNK, size - start)).fill(start / CHUNK + 1);
  const hash = createHash("sha256");
  for (let start = 0; start < size; start += CHUNK) hash.update(block(start));
  const sha256 = hash.digest("hex"), name = sha256 + ".epub";
  const entry = { size, sha256, asset: "library-0001/" + name };
  const index = new TextEncoder().encode(JSON.stringify({ [path]: entry, [sibling]: entry }));
  const sha = await blobSha(index);
  const git = {
    tree: async () => ({ head: "main", entries: [{ path: INDEX, kind: "file", sha }] }),
    blob: async () => index,
  } as unknown as Git;
  const target = { id: 17, generation: "tablet", name: "me/test" };
  const ranges: string[] = [], pending: string[] = [];
  let state: JournalState = { tracked: [] };
  // Keep the actual appends as separate buffers so readback detects wrong order or bytes.
  const files = new Map<string, ArrayBuffer[]>();
  const folders = new Set<string>();
  const indexed = new Set<string>();
  let interrupt = true;
  const adapter = {
    getFullPath: () => "/storage/emulated/0/tablet", getResourcePath: (p: string) => "https://localhost/" + p,
    exists: async (p: string) => files.has(p) || folders.has(p),
    list: async (dir: string) => {
      const prefix = dir && dir !== "/" ? dir + "/" : "";
      return {
        files: [...files.keys()].filter(p => p.startsWith(prefix) && !p.slice(prefix.length).includes("/")),
        folders: [...folders].filter(p => p.startsWith(prefix) && !p.slice(prefix.length).includes("/")),
      };
    },
    stat: async (p: string) => {
      if (folders.has(p)) return { type: "folder", size: 0 };
      const chunks = files.get(p);
      return chunks ? { type: "file", size: chunks.reduce((n, b) => n + b.byteLength, 0) } : null;
    },
    writeBinary: async (p: string, data: ArrayBuffer) => {
      expect(data.byteLength).toBe(0);
      files.set(p, []);
    },
    appendBinary: async (p: string, data: ArrayBuffer) => {
      expect(data.byteLength).toBeLessThanOrEqual(CHUNK);
      if (interrupt && data.byteLength === 37) throw new Error("interrupted before tail append");
      if (data.byteLength) files.get(p)!.push(data);
      if (!p.startsWith(".")) indexed.add(p);
    },
    rename: async (from: string, to: string) => {
      if (files.has(to) || folders.has(to)) throw new Error("Destination file already exists!");
      files.set(to, files.get(from)!);
      files.delete(from);
    },
  };
  const createFolder = async (dir: string) => {
    const parts = dir.split("/");
    for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join("/"));
  };
  const getFileByPath = (p: string) => indexed.has(p) ? { path: p } : null;
  const run = (folder = "Books") => {
    pending.length = 0;
    const vault = new Notes({ adapter, configDir: ".obsidian", createFolder, getFileByPath } as unknown as Vault, null);
    vault.inventory = async () => files.has(path) ? [{ path, kind: "file", size }] : [];
    vault.absent = async p => !files.has(p) && !folders.has(p);
    const assets = new Assets(async req => {
      const range = req.headers?.Range;
      if (!range) return respond(200, req.url.includes("/assets") ?
        [{ ...metadata, name, size, digest: "sha256:" + sha256 }] : [release]);
      ranges.push(range);
      const start = Number(range.slice(6).split("-")[0]);
      const data = block(start);
      return { status: 206, text: "", arrayBuffer: data.buffer,
        headers: { "content-range": `bytes ${start}-${start + data.length - 1}/${size}` } };
    }, target.name, "", async () => {}, () => {});
    return syncLibrary(git, assets, structuredClone(state), async next => { state = structuredClone(next); },
      "tablet", { vault, selection: { mode: "chosen", folders: [folder] }, progress() {},
        pending: message => pending.push(message), remove: async () => { throw new Error("unexpected removal"); } }, target);
  };
  let readable = false;
  vi.stubGlobal("fetch", async (url: URL) => {
    if (!readable) return new Response(null, { status: 404 });
    const chunks = files.get(url.pathname.slice(1))!;
    let i = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (i === chunks.length) controller.close();
        else controller.enqueue(new Uint8Array(chunks[i++]!));
      },
    }));
  });
  try {
    await expect(run()).rejects.toThrow("interrupted before tail append");
    interrupt = false;
    expect(state.stages).toBeUndefined();
    const [partial] = files.values();
    await run("Other");
    expect(files.size).toBe(1);
    expect(pending).toContain("Outside library selection: " + path);
    await run();
    expect(pending.join()).toContain("Cannot verify");
    expect(pending.join()).toContain("not moved into place");
    expect(state.libraryPlacements).toBeUndefined();
    const stage = state.stages![0]![1];
    expect(files.get(stage)?.map(b => b.byteLength)).toEqual([CHUNK, CHUNK, CHUNK, CHUNK, 37]);
    expect(partial).toHaveLength(4);
    const cache = new Chunks(target, "/storage/emulated/0/tablet", path, entry, 2);
    expect(await cache.read(4 * CHUNK, 37)).toEqual(block(4 * CHUNK).buffer);

    readable = true;
    await run();
    expect(files.has(stage)).toBe(false);
    expect(files.has(path)).toBe(true);
    expect(indexed.has(path)).toBe(true);
    expect(state.library).toEqual([[path, sha256]]);
    expect(state.stages).toEqual([]);
    expect(await cache.read(4 * CHUNK, 37)).toBeUndefined();
    expect(pending).toEqual(["Outside library selection: " + sibling]);
    await run();
    expect(state.library).toEqual([[path, sha256]]);
    expect(state.stages).toEqual([]);
    expect(pending).toEqual(["Outside library selection: " + sibling]);
    expect(ranges).toEqual([0, 1, 2, 3, 4].map(i =>
      `bytes=${i * CHUNK}-${Math.min(size, (i + 1) * CHUNK) - 1}`));
  } finally { vi.unstubAllGlobals(); }
}, 15000);

test("processRemovals preserves ui receiver binding for ui.remove", async () => {
  const path = "Books/old.pdf";
  const entry = { sha256: hash, size: 2, asset: "library-0001/" + hash + ".pdf" };
  const indexBytes = new TextEncoder().encode(JSON.stringify({ [path]: entry }));
  const indexSha = await blobSha(indexBytes);
  let publishedIndex: Uint8Array | undefined;
  const git = {
    tree: async () => ({ head: "h1", entries: [{ path: INDEX, kind: "file", sha: indexSha }] }),
    blob: async () => indexBytes,
    prepare: async (_head: string, changes: { path: string; bytes: Uint8Array }[]) => {
      publishedIndex = changes[0]?.bytes;
      return "h2";
    },
    publish: async () => true,
  } as unknown as Git;
  const assets = new Assets(
    async req => respond(200, req.url.includes("/assets") ? [metadata] : [release]),
    "me/test",
    "",
    async () => {},
    () => {},
  );
  const vault = new Notes({
    adapter: { getFullPath: () => "/storage/emulated/0/vault" },
    configDir: ".obsidian",
  } as unknown as Vault, null);
  vault.inventory = async () => [];
  vault.absent = async () => true;

  let observedSelection: unknown;
  let removedPaths: string[] = [];
  const ui = {
    vault,
    selection: { mode: "chosen" as const, folders: ["Books"] },
    progress() {},
    pending() {},
    async remove(paths: string[]) {
      observedSelection = this.selection;
      removedPaths = paths;
      return this.selection.mode === "chosen" && paths.every(p => p.startsWith(this.selection.folders[0] + "/"));
    },
  };

  let state: JournalState = { noteHead: "h1", tracked: [], library: [[path, hash]] };
  await syncLibrary(
    git,
    assets,
    structuredClone(state),
    async next => { state = structuredClone(next); },
    "laptop",
    ui,
    { id: 1, generation: "laptop", name: "me/test" },
  );

  expect(observedSelection).toBe(ui.selection);
  expect(removedPaths).toEqual([path]);
  expect(publishedIndex).toBeDefined();
  expect(JSON.parse(new TextDecoder().decode(publishedIndex!))).toEqual({});
  expect(state.library).toEqual([]);
  expect(state.noteHead).toBe("h2");
});

test("syncLibrary preserves ui receiver binding for progress and pending", async () => {
  const path = "Books/remote.pdf";
  const skippedPath = "Other/unselected.pdf";
  const size = LIMIT + 1;
  const sha256 = hash;
  const name = sha256 + ".pdf";
  const entry = { sha256, size, asset: "library-0001/" + name };
  const indexBytes = new TextEncoder().encode(JSON.stringify({ [path]: entry, [skippedPath]: entry }));
  const indexSha = await blobSha(indexBytes);
  const target = { id: 23, generation: "tablet-ui", name: "me/test" };
  const git = {
    tree: async () => ({ head: "h1", entries: [{ path: INDEX, kind: "file", sha: indexSha }] }),
    blob: async () => indexBytes,
  } as unknown as Git;
  const assets = new Assets(
    async req => respond(200, req.url.includes("/assets")
      ? [{ ...metadata, name, size, digest: "sha256:" + sha256 }]
      : [release]),
    target.name,
    "",
    async () => {},
    () => {},
  );
  const stageFile = ".forge-vault-sync-new.part";
  const vault = new Notes({
    adapter: { getFullPath: () => "/storage/emulated/0/vault" },
    configDir: ".obsidian",
  } as unknown as Vault, null);
  vault.inventory = async () => [];
  vault.absent = async () => true;
  vault.canPublish = () => false;
  vault.staged = async () => false;
  vault.localHash = async file => file === stageFile ? sha256 : "0".repeat(64);
  vault.stage = async (_size, _transfer, progress) => {
    progress("Staging chunk");
    return stageFile;
  };
  vault.placeStage = async () => "occupied";

  const progressCalls: [unknown, string][] = [];
  const pendingCalls: [unknown, string][] = [];
  const ui = {
    vault,
    selection: { mode: "chosen" as const, folders: ["Books"] },
    progress(message: string) {
      expect(this.selection).toBe(ui.selection);
      progressCalls.push([this.selection, message]);
    },
    pending(message: string) {
      expect(this.selection).toBe(ui.selection);
      pendingCalls.push([this.selection, message]);
    },
    remove: async () => true,
  };

  const cache = new Chunks(target, vault.root, path, entry, metadata.id);
  let state: JournalState = { noteHead: "h1", tracked: [], stages: [[cache.binding, ".stale.part"]] };
  await syncLibrary(
    git,
    assets,
    structuredClone(state),
    async next => { state = structuredClone(next); },
    "tablet",
    ui,
    target,
  );

  expect(progressCalls.map(([, m]) => m)).toEqual([
    "Checking " + path,
    "Downloading " + path,
    "Staging chunk",
  ]);
  expect(pendingCalls.map(([, m]) => m)).toEqual([
    "Changed or missing staging file .stale.part. Check any remaining copy separately.",
    "Destination already exists: " + path + ". Move the existing file aside and retry sync. Verified download kept as " + stageFile + ".",
    "Outside library selection: " + skippedPath,
  ]);
  for (const [selection] of [...progressCalls, ...pendingCalls]) {
    expect(selection).toBe(ui.selection);
  }
});
