import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import type { Vault } from "obsidian";
import { afterEach, expect, test, vi, type Mock } from "vitest";
import { blobSha, type Git } from "../src/engine";
import { Assets, CHUNK, digest } from "../src/library/assets";
import { Chunks } from "../src/library/chunks";
import { INDEX, LIMIT } from "../src/library/index";
import { LibraryCache } from "../src/library/auto";
import { syncLibrary, type Library, type LibraryStepResult, type Selection } from "../src/library/sync";
import type { JournalState } from "../src/sync/store";
import { Notes } from "../src/sync/vault";
import { respond } from "./fakeHttp";

const ANDROID_ROOT = "/storage/emulated/0/Vault";
const IOS_ROOT = "/var/mobile/Containers/Data/Application/11111111-2222-3333-4444-555555555555/Documents/Vault";
const RELEASE = { id: 1, tag_name: "library-0001", draft: false };

const keyOf = (path: string) => path.normalize("NFC").toUpperCase().toLowerCase();

function makeData(size: number, seed = 1) {
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += CHUNK) {
    bytes.fill((seed + Math.floor(offset / CHUNK)) % 251, offset, Math.min(size, offset + CHUNK));
  }
  return bytes;
}

function shaChunks(chunks: Uint8Array[]) {
  const h = createHash("sha256");
  for (const c of chunks) h.update(c);
  return h.digest("hex");
}

function lenChunks(chunks: Uint8Array[]) {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  return total;
}

function concatChunks(chunks: Uint8Array[]) {
  const out = new Uint8Array(lenChunks(chunks));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function clearRangeDb() {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("forge-vault-sync-ranges", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("chunks");
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction("chunks", "readwrite");
    tx.objectStore("chunks").clear();
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

function createMobileHarness(platform: "android" | "ios", insensitive = true) {
  const root = platform === "ios" ? IOS_ROOT : ANDROID_ROOT;
  // Store file contents as chunk lists to avoid quadratic copies on 20+ MiB appends.
  const files = new Map<string, Uint8Array[]>();
  const folders = new Set<string>();
  const indexed = new Set<string>();
  const calls = {
    rename: [] as [string, string][],
    appendBinary: [] as [string, number][],
    createFolder: [] as string[],
    createBinary: [] as string[],
    remove: [] as string[],
  };
  let readable = true;
  let onBeforeSave: ((state: JournalState) => Promise<void> | void) | undefined;
  let onAfterSave: ((state: JournalState) => Promise<void> | void) | undefined;
  let onRename: ((from: string, to: string) => Promise<void> | void) | undefined;
  let onCreateFolder: ((path: string) => Promise<void> | void) | undefined;
  // Runs after the answer is ready: the owner's change is queued right behind this check.
  let onStat: ((path: string) => void) | undefined;
  let onAppendBinary: ((path: string, size: number) => Promise<void> | void) | undefined;
  let onLocalHash: ((path: string, size: number) => Promise<string | undefined> | undefined) | undefined;
  let indexOnRename = false;
  let corruptAfterRename = false;
  let keepStageAfterRename = false;

  const setFile = (path: string, data: Uint8Array) => files.set(path, [data]);
  const getSha = (path: string) => shaChunks(files.get(path)!);

  const findExact = (path: string) => {
    if (files.has(path)) return { path, kind: "file" as const };
    if (folders.has(path)) return { path, kind: "folder" as const };
    return undefined;
  };
  const findAnyCase = (path: string) => {
    const exact = findExact(path);
    if (exact) return exact;
    const k = keyOf(path);
    for (const p of files.keys()) if (keyOf(p) === k) return { path: p, kind: "file" as const };
    for (const p of folders) if (keyOf(p) === k) return { path: p, kind: "folder" as const };
    return undefined;
  };

  const adapter = {
    getFullPath: (p: string) => p ? root + "/" + p : root,
    getResourcePath: (p: string) => (platform === "ios" ? "capacitor://localhost/" : "https://localhost/") + encodeURI(p),
    exists: async (p: string, sensitive?: boolean) => {
      if (sensitive || !insensitive) return Boolean(findExact(p));
      return Boolean(findAnyCase(p));
    },
    stat: async (p: string) => {
      const hit = insensitive ? findAnyCase(p) : findExact(p);
      if (!hit) return null;
      return hit.kind === "folder"
        ? { type: "folder", size: 0, ctime: 0, mtime: 0 }
        : { type: "file", size: lenChunks(files.get(hit.path)!), ctime: 0, mtime: 0 };
    },
    list: async (dir: string) => {
      const norm = dir === "/" ? "" : dir;
      const prefix = norm ? norm + "/" : "";
      const outFiles: string[] = [];
      const outFolders: string[] = [];
      for (const p of files.keys()) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) outFiles.push(p);
      }
      for (const p of folders) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) outFolders.push(p);
      }
      return { files: outFiles, folders: outFolders };
    },
    readBinary: vi.fn(async (p: string) => {
      const hit = insensitive ? findAnyCase(p) : findExact(p);
      if (!hit || hit.kind !== "file") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return concatChunks(files.get(hit.path)!).buffer;
    }),
    writeBinary: vi.fn(async (p: string, data: ArrayBuffer) => {
      files.set(p, data.byteLength ? [new Uint8Array(data)] : []);
      if (!p.split("/").some(seg => seg.startsWith("."))) indexed.add(p);
    }),
    appendBinary: vi.fn(async (p: string, data: ArrayBuffer) => {
      calls.appendBinary.push([p, data.byteLength]);
      await onAppendBinary?.(p, data.byteLength);
      const list = files.get(p) ?? [];
      if (data.byteLength) list.push(new Uint8Array(data));
      files.set(p, list);
      // Mirrors CapacitorAdapter.appendBinary finally -> reconcileInternalFile(p).
      if (!p.split("/").some(seg => seg.startsWith("."))) indexed.add(p);
    }),
    rename: vi.fn(async (from: string, to: string) => {
      calls.rename.push([from, to]);
      await onRename?.(from, to);
      const src = findExact(from);
      if (!src) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      const dest = insensitive ? findAnyCase(to) : findExact(to);
      if (dest && !(insensitive && from.toLowerCase() === to.toLowerCase())) {
        throw new Error("Destination file already exists!");
      }
      const chunks = files.get(from)!;
      if (!keepStageAfterRename) files.delete(from);
      const stored = corruptAfterRename && chunks.length
        ? [(() => { const first = chunks[0]!.slice(); first[0] = (first[0]! + 1) % 256; return first; })(), ...chunks.slice(1)]
        : chunks;
      files.set(to, stored);
      // Mirrors CapacitorAdapter: renaming a hidden dot-file does not index destination.
      const srcHidden = from.split("/").some(seg => seg.startsWith("."));
      if (indexOnRename || !srcHidden) {
        indexed.delete(from);
        indexed.add(to);
      }
    }),
    remove: vi.fn(async (p: string) => {
      calls.remove.push(p);
      files.delete(p);
      indexed.delete(p);
    }),
  };

  // Mirrors CapacitorAdapter: one operation at a time, in the order they were asked for.
  let queue: Promise<unknown> = Promise.resolve();
  for (const name of ["exists", "stat", "list", "readBinary", "writeBinary", "appendBinary", "rename", "remove"] as const) {
    const spy = adapter[name] as unknown as Mock<(...args: unknown[]) => Promise<unknown>>;
    const act = vi.isMockFunction(spy) ? spy.getMockImplementation()! : spy;
    const queued = (...args: unknown[]) => {
      const run = async () => {
        const result = await act(...args);
        if (name === "stat") onStat?.(args[0] as string);
        return result;
      };
      const next = queue.then(run, run);
      queue = next;
      return next;
    };
    if (vi.isMockFunction(spy)) spy.mockImplementation(queued);
    else Object.assign(adapter, { [name]: queued });
  }

  const host = {
    configDir: ".obsidian",
    adapter,
    getAllLoadedFiles: () => [...indexed].map(path => ({ path })),
    getFileByPath: (path: string) => indexed.has(path) ? { path } : null,
    createFolder: vi.fn(async (path: string) => {
      calls.createFolder.push(path);
      await onCreateFolder?.(path);
      const existing = insensitive ? findAnyCase(path) : findExact(path);
      if (existing) throw new Error("Folder already exists.");
      const parts = path.split("/");
      for (let i = 1; i <= parts.length; i++) folders.add(parts.slice(0, i).join("/"));
    }),
    createBinary: vi.fn(async (path: string, data: ArrayBuffer) => {
      calls.createBinary.push(path);
      const existing = insensitive ? findAnyCase(path) : findExact(path);
      if (existing) throw new Error("File already exists.");
      files.set(path, data.byteLength ? [new Uint8Array(data)] : []);
      indexed.add(path);
    }),
    on: () => ({}),
    offref: () => {},
  };

  const createVault = () => {
    const vault = new Notes(host as unknown as Vault, null, platform);
    const origLocalHash = vault.localHash.bind(vault);
    vault.localHash = async (p: string, size: number, git?: boolean) => {
      const override = await onLocalHash?.(p, size);
      if (override !== undefined) return override;
      return origLocalHash(p, size, git);
    };
    return vault;
  };

  vi.stubGlobal("fetch", async (url: URL) => {
    if (!readable) return new Response(null, { status: 404 });
    const rel = decodeURI(url.pathname.slice(1));
    const hit = files.get(rel);
    if (!hit) return new Response(null, { status: 404 });
    let i = 0;
    return new Response(new ReadableStream({
      pull(controller) {
        if (i >= hit.length) controller.close();
        else controller.enqueue(hit[i++]!);
      },
    }));
  });

  const makeRemote = async (entries: Record<string, Uint8Array>) => {
    let head = "h1";
    const indexObj: Record<string, { sha256: string; size: number; asset: string }> = {};
    const assetsByName = new Map<string, { id: number; data: Uint8Array }>();
    let nextId = 10;
    const setEntries = async (next: Record<string, Uint8Array>, newHead: string) => {
      head = newHead;
      for (const k of Object.keys(indexObj)) delete indexObj[k];
      for (const [p, data] of Object.entries(next)) {
        const sha = digest(data);
        const ext = p.includes(".") ? p.slice(p.lastIndexOf(".") + 1).toLowerCase() : "bin";
        const name = sha + "." + ext;
        if (!assetsByName.has(name)) assetsByName.set(name, { id: nextId++, data });
        indexObj[p] = { sha256: sha, size: data.length, asset: "library-0001/" + name };
      }
    };
    await setEntries(entries, head);
    const rangeRequests: string[] = [];
    const git = {
      tree: async () => {
        const bytes = new TextEncoder().encode(JSON.stringify(indexObj));
        return { head, entries: [{ path: INDEX, kind: "file", sha: await blobSha(bytes) }] };
      },
      blob: async () => new TextEncoder().encode(JSON.stringify(indexObj)),
      contains: async () => true,
      prepare: async () => "h-prepared",
      publish: async () => true,
    } as unknown as Git;
    const makeAssets = (failRangeAt?: number) => new Assets(async req => {
      const range = req.headers?.Range;
      if (!range) {
        if (req.url.includes("/assets")) {
          return respond(200, [...assetsByName].map(([name, { id, data }]) => ({
            id, name, state: "uploaded", size: data.length, digest: "sha256:" + name.split(".")[0],
          })));
        }
        return respond(200, [RELEASE]);
      }
      rangeRequests.push(range);
      const id = Number(req.url.split("/").pop());
      const entry = [...assetsByName.values()].find(v => v.id === id)!;
      const start = Number(range.slice(6).split("-")[0]);
      if (failRangeAt !== undefined && start >= failRangeAt) throw new Error("network dropped");
      const end = Math.min(entry.data.length, start + CHUNK) - 1;
      const slice = entry.data.slice(start, end + 1);
      return {
        status: 206,
        text: "",
        arrayBuffer: slice.buffer,
        headers: { "content-range": `bytes ${start}-${end}/${entry.data.length}` },
      };
    }, "me/test", "", async () => {}, () => {});

    return {
      git,
      indexObj,
      assetsByName,
      rangeRequests,
      makeAssets,
      setEntries,
      setHead: (h: string) => { head = h; },
    };
  };

  let state: JournalState = { noteHead: "h1", tracked: [] };
  const target = { id: 42, generation: platform + "-gen", name: "me/test" };
  const pending: string[] = [];
  const progress: string[] = [];
  const saveLog: JournalState[] = [];

  const runSync = async (
    remote: Awaited<ReturnType<typeof makeRemote>>,
    opts: { failRangeAt?: number; selection?: Selection; library?: Partial<Library> } = {},
  ) => {
    pending.length = 0;
    progress.length = 0;
    const vault = createVault();
    const save = async (next: JournalState) => {
      await onBeforeSave?.(next);
      state = structuredClone(next);
      saveLog.push(structuredClone(next));
      await onAfterSave?.(next);
    };
    await syncLibrary(
      remote.git,
      remote.makeAssets(opts.failRangeAt),
      structuredClone(state),
      save,
      platform,
      {
        vault,
        selection: opts.selection ?? { mode: "all", folders: [] },
        progress: m => progress.push(m),
        pending: m => pending.push(m),
        remove: async () => true,
        ...opts.library,
      },
      target,
      state.noteHead,
    );
    return vault;
  };

  const parts = () => [...files.keys()].filter(p => p.endsWith(".part"));

  return {
    root,
    target,
    files,
    setFile,
    getSha,
    folders,
    indexed,
    calls,
    pending,
    progress,
    saveLog,
    parts,
    getState: () => state,
    setState: (s: JournalState) => { state = structuredClone(s); },
    setReadable: (v: boolean) => { readable = v; },
    setIndexOnRename: (v: boolean) => { indexOnRename = v; },
    setCorruptAfterRename: (v: boolean) => { corruptAfterRename = v; },
    setKeepStageAfterRename: (v: boolean) => { keepStageAfterRename = v; },
    setHooks: (hooks: {
      onBeforeSave?: typeof onBeforeSave;
      onAfterSave?: typeof onAfterSave;
      onRename?: typeof onRename;
      onCreateFolder?: typeof onCreateFolder;
      onAppendBinary?: typeof onAppendBinary;
      onStat?: typeof onStat;
      onLocalHash?: typeof onLocalHash;
    }) => {
      onBeforeSave = hooks.onBeforeSave;
      onAfterSave = hooks.onAfterSave;
      onRename = hooks.onRename;
      onCreateFolder = hooks.onCreateFolder;
      onAppendBinary = hooks.onAppendBinary;
      onStat = hooks.onStat;
      onLocalHash = hooks.onLocalHash;
    },
    host,
    adapter,
    createVault,
    makeRemote,
    runSync,
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await clearRangeDb();
});

test.each(["android", "ios"] as const)(
  "%s places verified nested PDF over 20 MiB, indexes it, settles journal, and clears cache",
  async platform => {
    const h = createMobileHarness(platform);
    const path = "Books/Work/Atlas.pdf";
    const data = makeData(LIMIT + 4096, 3);
    const sha = digest(data);
    const remote = await h.makeRemote({ [path]: data });
    const events: string[] = [];

    h.setHooks({
      onBeforeSave: s => {
        if (s.libraryWrites?.some(([p, hash]) => p === path && hash === sha)) {
          events.push("saved-intent");
        }
      },
      onRename: (from, to) => {
        events.push(`rename:${from.endsWith(".part") ? "stage" : from}->${to}`);
      },
      onAppendBinary: (p, size) => {
        if (p === path && size === 0) events.push("index-append");
      },
    });

    await h.runSync(remote);

    expect(h.pending).toEqual([]);
    expect(h.parts()).toEqual([]);
    expect(h.getSha(path)).toBe(sha);
    expect(h.host.getFileByPath(path)).toEqual({ path });
    expect(events.indexOf("saved-intent")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("rename:stage->" + path)).toBeGreaterThan(events.indexOf("saved-intent"));
    expect(events.indexOf("index-append")).toBeGreaterThan(events.indexOf("rename:stage->" + path));

    const state = h.getState();
    expect(state.library).toEqual([[path, sha]]);
    expect(state.libraryWrites).toEqual([]);
    expect(state.stages).toEqual([]);
    expect(state.libraryProtected).toEqual([[path, sha]]);

    const assetId = [...remote.assetsByName.values()][0]!.id;
    const cache = new Chunks(h.target, h.root, path, remote.indexObj[path]!, assetId);
    expect(await cache.read(0, CHUNK)).toBeUndefined();

    // Next sync does not re-download.
    remote.rangeRequests.length = 0;
    await h.runSync(remote);
    expect(remote.rangeRequests).toEqual([]);
    expect(h.pending).toEqual([]);
  },
  20000,
);

test("mobile places attachments over 20 MiB automatically and keeps 20 MiB direct create", async () => {
  const h = createMobileHarness("android");
  const bigPath = "Assets/archive.bin";
  const bigData = makeData(LIMIT + 123, 7);
  const exactPath = "Assets/exact.pdf";
  const exactData = makeData(LIMIT, 9);
  const remote = await h.makeRemote({ [bigPath]: bigData, [exactPath]: exactData });

  await h.runSync(remote);

  expect(h.pending).toEqual([]);
  expect(h.parts()).toEqual([]);
  expect(h.getSha(bigPath)).toBe(digest(bigData));
  expect(h.getSha(exactPath)).toBe(digest(exactData));
  expect(h.host.createBinary).toHaveBeenCalledWith(exactPath, expect.any(ArrayBuffer));
  expect(h.host.createBinary).not.toHaveBeenCalledWith(bigPath, expect.any(ArrayBuffer));
  expect(h.host.getFileByPath(bigPath)).toEqual({ path: bigPath });
  expect(new Map(h.getState().library).get(bigPath)).toBe(digest(bigData));
  expect(new Map(h.getState().library).get(exactPath)).toBe(digest(exactData));
}, 20000);

test("indexing guard skips appendBinary when already indexed and never appends to missing/wrong file", async () => {
  const h = createMobileHarness("android");
  const path = "Books/AlreadyIndexed.pdf";
  const data = makeData(LIMIT + 512, 11);
  const remote = await h.makeRemote({ [path]: data });
  h.setIndexOnRename(true);

  await h.runSync(remote);

  expect(h.pending).toEqual([]);
  expect(h.getSha(path)).toBe(digest(data));
  expect(h.calls.appendBinary.filter(([p, size]) => p === path && size === 0)).toEqual([]);

  // Never call appendBinary if destination disappears before indexing step.
  const h2 = createMobileHarness("android");
  const vault2 = h2.createVault();
  const stage = ".forge-vault-sync-11111111-2222-3333-4444-555555555555.part";
  const payload = makeData(LIMIT + 64, 13);
  h2.setFile(stage, payload);
  h2.adapter.rename.mockImplementationOnce(async (from: string) => {
    h2.files.delete(from);
  });
  await expect(vault2.placeStage(stage, "Missing.pdf", payload.length, digest(payload), async () => {})).rejects.toThrow();
  expect(h2.calls.appendBinary.filter(([p]) => p === "Missing.pdf")).toEqual([]);
}, 20000);

test("unreadable stage is never moved, keeps cache and stage, and places on next sync without re-downloading", async () => {
  const h = createMobileHarness("android");
  const path = "Books/Unreadable.pdf";
  const data = makeData(LIMIT + 2048, 17);
  const sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });
  h.setReadable(false);

  await h.runSync(remote);

  expect(h.parts()).toHaveLength(1);
  const stage = h.parts()[0]!;
  expect(h.files.has(path)).toBe(false);
  expect(h.calls.rename).toEqual([]);
  expect(h.getState().libraryWrites ?? []).toEqual([]);
  expect(h.getState().stages).toHaveLength(1);
  expect(h.pending.join(" ")).toContain("Cannot verify " + stage + " for " + path + " on this device, so it was not moved into place");
  expect(h.pending.join(" ")).toContain(sha);

  const assetId = [...remote.assetsByName.values()][0]!.id;
  const cache = new Chunks(h.target, h.root, path, remote.indexObj[path]!, assetId);
  expect(await cache.read(0, CHUNK)).toBeDefined();

  // Once readable, places the exact same stage with zero range fetches.
  remote.rangeRequests.length = 0;
  h.setReadable(true);
  await h.runSync(remote);

  expect(remote.rangeRequests).toEqual([]);
  expect(h.pending).toEqual([]);
  expect(h.parts()).toEqual([]);
  expect(h.getSha(path)).toBe(sha);
  expect(h.getState().library).toEqual([[path, sha]]);
  expect(h.getState().stages).toEqual([]);
  expect(await cache.read(0, CHUNK)).toBeUndefined();
}, 20000);

test("verified stage left by older version is placed automatically with zero range requests", async () => {
  const h = createMobileHarness("android");
  const path = "Books/Legacy.pdf";
  const data = makeData(LIMIT + 1024, 19);
  const sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });
  const assetId = [...remote.assetsByName.values()][0]!.id;
  const cache = new Chunks(h.target, h.root, path, remote.indexObj[path]!, assetId);
  const oldStage = ".forge-vault-sync-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.part";
  h.setFile(oldStage, data);
  h.setState({
    noteHead: "h1",
    tracked: [],
    stages: [[cache.binding, oldStage]],
    libraryPlacements: [[path, sha]],
  });

  await h.runSync(remote);

  expect(remote.rangeRequests).toEqual([]);
  expect(h.pending).toEqual([]);
  expect(h.parts()).toEqual([]);
  expect(h.getSha(path)).toBe(sha);
  expect(h.getState().library).toEqual([[path, sha]]);
  expect(h.getState().stages).toEqual([]);
}, 20000);

test("unknown .part files are never read, renamed, or removed", async () => {
  const h = createMobileHarness("android");
  const path = "Books/New.pdf";
  const data = makeData(LIMIT + 512, 23);
  const unknownPart = ".forge-vault-sync-99999999-8888-7777-6666-555555555555.part";
  const unknownBytes = new TextEncoder().encode("owner temp data");
  h.setFile(unknownPart, unknownBytes);
  const remote = await h.makeRemote({ [path]: data });

  await h.runSync(remote);

  expect(concatChunks(h.files.get(unknownPart)!)).toEqual(unknownBytes);
  expect(h.adapter.readBinary).not.toHaveBeenCalledWith(unknownPart);
  expect(h.calls.rename.some(([from]) => from === unknownPart)).toBe(false);
  expect(h.calls.remove).not.toContain(unknownPart);
  expect(h.getSha(path)).toBe(digest(data));
}, 20000);

test.each(["file", "folder", "wrong-case-file", "wrong-case-parent", "file-at-parent"] as const)(
  "occupied destination (%s) before placeStage is left untouched, keeps stage, and places once cleared",
  async mode => {
    const h = createMobileHarness("android");
    const path = "Books/Atlas.pdf";
    const data = makeData(LIMIT + 512, 29);
    const sha = digest(data);
    const remote = await h.makeRemote({ [path]: data });
    const assetId = [...remote.assetsByName.values()][0]!.id;
    const cache = new Chunks(h.target, h.root, path, remote.indexObj[path]!, assetId);
    const stage = ".forge-vault-sync-12345678-1234-1234-1234-1234567890ab.part";
    const blocker = new TextEncoder().encode("existing");
    h.setFile(stage, data);
    h.setState({ noteHead: "h1", tracked: [], stages: [[cache.binding, stage]] });

    const plant = () => {
      if (mode === "file") {
        h.folders.add("Books");
        h.setFile(path, blocker);
      } else if (mode === "folder") {
        h.folders.add("Books");
        h.folders.add(path);
      } else if (mode === "wrong-case-file") {
        h.folders.add("Books");
        h.setFile("Books/atlas.pdf", blocker);
      } else if (mode === "wrong-case-parent") {
        h.folders.add("BOOKS");
      } else if (mode === "file-at-parent") {
        h.setFile("Books", blocker);
      }
    };
    const vault = h.createVault();
    plant();
    expect(await vault.placeStage(stage, path, data.length, sha, async () => {
      throw new Error("must not save intent when occupied");
    })).toBe("occupied");
    expect(h.parts()).toEqual([stage]);
    expect(h.calls.rename).toEqual([]);

    // Also test via syncLibrary when the blocker appears just after verification.
    h.files.delete(path);
    h.files.delete("Books/atlas.pdf");
    h.files.delete("Books");
    h.folders.delete(path);
    h.folders.delete("BOOKS");
    h.folders.delete("Books");
    h.setHooks({
      onLocalHash: async p => {
        if (p === stage) {
          plant();
          return sha;
        }
        return undefined;
      },
    });
    await h.runSync(remote);
    expect(h.parts()).toEqual([stage]);
    expect(h.calls.rename).toEqual([]);
    expect(h.getState().libraryWrites ?? []).toEqual([]);
    expect(h.getState().stages).toEqual([[cache.binding, stage]]);
    expect(h.pending.join(" ")).toContain("Destination already exists: " + path);
    expect(h.pending.join(" ")).toContain(stage);

    // Clear obstruction and sync again: places kept stage with zero range requests.
    h.files.delete(path);
    h.files.delete("Books/atlas.pdf");
    h.files.delete("Books");
    h.folders.delete(path);
    h.folders.delete("BOOKS");
    h.folders.delete("Books");
    h.setHooks({});
    remote.rangeRequests.length = 0;

    await h.runSync(remote);

    expect(remote.rangeRequests).toEqual([]);
    expect(h.pending).toEqual([]);
    expect(h.parts()).toEqual([]);
    expect(h.getSha(path)).toBe(sha);
    expect(h.getState().library).toEqual([[path, sha]]);
  },
  20000,
);

test("destination occupied during rename restores journal intent and keeps stage for retry", async () => {
  const h = createMobileHarness("android");
  const path = "Books/Race.pdf";
  const data = makeData(LIMIT + 512, 31);
  const sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });
  const outsider = new TextEncoder().encode("arrived just before rename");

  h.setHooks({
    onRename: async (_from, to) => {
      if (to === path && !h.files.has(path)) {
        h.folders.add("Books");
        h.setFile(path, outsider);
      }
    },
  });

  await h.runSync(remote);

  expect(concatChunks(h.files.get(path)!)).toEqual(outsider);
  expect(h.parts()).toHaveLength(1);
  const stage = h.parts()[0]!;
  expect(h.getState().libraryWrites).toEqual([]);
  expect(h.getState().libraryProtected).toEqual([]);
  expect(h.getState().stages).toHaveLength(1);
  expect(h.pending.join(" ")).toContain("Destination already exists: " + path);
  expect(h.pending.join(" ")).toContain(stage);

  // Clear and retry without re-downloading.
  h.files.delete(path);
  remote.rangeRequests.length = 0;
  h.setHooks({});

  await h.runSync(remote);

  expect(remote.rangeRequests).toEqual([]);
  expect(h.pending).toEqual([]);
  expect(h.getSha(path)).toBe(sha);
  expect(h.getState().library).toEqual([[path, sha]]);
}, 20000);

test("rename error when stage disappeared is not treated as occupied and keeps journal intent", async () => {
  const h = createMobileHarness("android");
  const path = "Books/LostStage.pdf";
  const data = makeData(LIMIT + 512, 37);
  const sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });

  h.setHooks({
    onRename: async from => {
      h.files.delete(from);
      throw new Error("disk error during rename");
    },
  });

  await expect(h.runSync(remote)).rejects.toThrow();
  expect(h.getState().libraryWrites).toEqual([[path, sha]]);
  expect(h.getState().libraryProtected).toEqual([[path, sha]]);
}, 20000);

test("crash recovery: mid-download resumes only remaining ranges and places automatically", async () => {
  const h = createMobileHarness("android");
  const path = "Books/MidDownload.pdf";
  const data = makeData(LIMIT + 2048, 41);
  const remote = await h.makeRemote({ [path]: data });

  await expect(h.runSync(remote, { failRangeAt: 2 * CHUNK })).rejects.toThrow("Could not reach GitHub");
  const before = [...remote.rangeRequests];
  expect(before).toHaveLength(3); // 0, 1*CHUNK, 2*CHUNK (failed)

  remote.rangeRequests.length = 0;
  await h.runSync(remote);

  expect(remote.rangeRequests.map(r => Number(r.slice(6).split("-")[0]))).toEqual([2 * CHUNK, 3 * CHUNK, 4 * CHUNK]);
  expect(h.getSha(path)).toBe(digest(data));
  expect(h.getState().library).toEqual([[path, digest(data)]]);
  expect(h.getState().stages).toEqual([]);
}, 20000);

test("crash recovery: after staging completes before saving stages rebuilds from cache with zero range requests", async () => {
  const h = createMobileHarness("android");
  const path = "Books/BeforeSaveStage.pdf";
  const data = makeData(LIMIT + 2048, 43);
  const remote = await h.makeRemote({ [path]: data });
  let crashed = false;
  h.setHooks({
    onBeforeSave: s => {
      if (!crashed && s.stages?.length) {
        crashed = true;
        throw new Error("crash before saving stages");
      }
    },
  });

  await expect(h.runSync(remote)).rejects.toThrow("crash before saving stages");
  expect(h.getState().stages).toBeUndefined();
  remote.rangeRequests.length = 0;
  h.setHooks({});

  await h.runSync(remote);

  expect(remote.rangeRequests).toEqual([]);
  expect(h.getSha(path)).toBe(digest(data));
  expect(h.getState().library).toEqual([[path, digest(data)]]);
}, 20000);

test("crash recovery: after saving stages, after mkdir, and after saving intent all recover with zero range requests", async () => {
  for (const mode of ["after-stages", "after-mkdir", "after-intent"] as const) {
    const h = createMobileHarness("android");
    const path = "Books/Sub/Recover.pdf";
    const data = makeData(LIMIT + 1024, 47);
    const sha = digest(data);
    const remote = await h.makeRemote({ [path]: data });
    let crashed = false;
    h.setHooks({
      onAfterSave: s => {
        if (!crashed && mode === "after-stages" && s.stages?.length) {
          crashed = true;
          throw new Error("crash after stages");
        }
        if (!crashed && mode === "after-intent" && s.libraryWrites?.length) {
          crashed = true;
          throw new Error("crash after intent");
        }
      },
      onCreateFolder: p => {
        if (!crashed && mode === "after-mkdir" && p === "Books/Sub") {
          crashed = true;
          throw new Error("crash after mkdir");
        }
      },
    });

    await expect(h.runSync(remote)).rejects.toThrow("crash");
    expect(h.files.has(path)).toBe(false);
    expect(h.getState().stages).toHaveLength(1);
    remote.rangeRequests.length = 0;
    h.setHooks({});

    await h.runSync(remote);

    expect(remote.rangeRequests).toEqual([]);
    expect(h.pending).toEqual([]);
    expect(h.parts()).toEqual([]);
    expect(h.getSha(path)).toBe(sha);
    expect(h.getState().library).toEqual([[path, sha]]);
    expect(h.getState().libraryWrites).toEqual([]);
    expect(h.getState().stages).toEqual([]);
    await clearRangeDb();
  }
}, 20000);

test("crash recovery: after rename before settleDownload settles base and clears stages/cache", async () => {
  const h = createMobileHarness("android");
  const path = "Books/AfterRename.pdf";
  const data = makeData(LIMIT + 1024, 53);
  const sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });
  let crashed = false;
  h.setHooks({
    onBeforeSave: s => {
      if (!crashed && s.library?.some(([p]) => p === path)) {
        crashed = true;
        throw new Error("crash before settle");
      }
    },
  });

  await expect(h.runSync(remote)).rejects.toThrow("crash before settle");
  expect(h.getSha(path)).toBe(sha);
  expect(h.getState().library ?? []).toEqual([]);
  expect(h.getState().libraryWrites).toEqual([[path, sha]]);
  expect(h.getState().stages).toHaveLength(1);

  remote.rangeRequests.length = 0;
  h.setHooks({});
  await h.runSync(remote);

  expect(remote.rangeRequests).toEqual([]);
  expect(h.pending).toEqual([]);
  expect(h.getState().library).toEqual([[path, sha]]);
  expect(h.getState().libraryWrites).toEqual([]);
  expect(h.getState().stages).toEqual([]);
  const assetId = [...remote.assetsByName.values()][0]!.id;
  const cache = new Chunks(h.target, h.root, path, remote.indexObj[path]!, assetId);
  expect(await cache.read(0, CHUNK)).toBeUndefined();
}, 20000);

test.each(["removed", "updated"] as const)(
  "crash recovery: after rename when main %s path settles base without overwriting",
  async change => {
    const h = createMobileHarness("android");
    const path = "Books/AfterRenameChanged.pdf";
    const v1 = makeData(LIMIT + 1024, 59);
    const v2 = makeData(LIMIT + 1024, 61);
    const sha1 = digest(v1);
    const remote = await h.makeRemote({ [path]: v1 });
    // Interrupted between the move and settling, with the cached ranges still there.
    const clear = vi.spyOn(Chunks.prototype, "clear").mockRejectedValueOnce(new Error("crash before settle"));
    try { await expect(h.runSync(remote)).rejects.toThrow("crash before settle"); }
    finally { clear.mockRestore(); }
    expect(await rangesLeft(h, path, v1)).toBe(true);
    if (change === "removed") await remote.setEntries({}, "h2");
    else await remote.setEntries({ [path]: v2 }, "h2");

    await h.runSync(remote);

    expect(h.getSha(path)).toBe(sha1);
    expect(h.getState().library).toEqual([[path, sha1]]);
    expect(h.getState().libraryWrites).toEqual([]);
    expect(h.pending.join(" ")).toContain(change === "removed" ? "Removed remotely" : "Remote update");
    expect(await rangesLeft(h, path, v1)).toBe(false);
  },
  20000,
);

test("main moving before move retries cleanly and does not place removed file", async () => {
  const h = createMobileHarness("android");
  const path = "Books/MainMoved.pdf";
  const data = makeData(LIMIT + 1024, 67);
  const remote = await h.makeRemote({ [path]: data });
  let moved = false;
  h.setHooks({
    onCreateFolder: async () => {
      if (!moved) {
        moved = true;
        await remote.setEntries({}, "h2");
      }
    },
  });

  await h.runSync(remote);

  expect(moved).toBe(true);
  expect(h.files.has(path)).toBe(false);
  expect(h.calls.rename).toEqual([]);
  expect(h.getState().libraryWrites).toEqual([]);
  expect(h.getState().library ?? []).toEqual([]);
}, 20000);

test.each(["corrupt", "stage-remains"] as const)(
  "post-rename verification failure (%s) throws and never settles in library",
  async failure => {
    const h = createMobileHarness("android");
    const path = "Books/PostFail.pdf";
    const data = makeData(LIMIT + 1024, 71);
    const sha = digest(data);
    const remote = await h.makeRemote({ [path]: data });
    if (failure === "corrupt") h.setCorruptAfterRename(true);
    else h.setKeepStageAfterRename(true);

    await expect(h.runSync(remote)).rejects.toThrow();
    expect(h.getState().library ?? []).toEqual([]);
    expect(h.getState().libraryWrites).toEqual([[path, sha]]);
    expect(h.getState().libraryProtected).toEqual([[path, sha]]);
  },
  20000,
);

test("tampered stage in journal is left untouched and replaced with a fresh verified download", async () => {
  const h = createMobileHarness("android");
  const path = "Books/Tampered.pdf";
  const data = makeData(LIMIT + 1024, 73);
  const sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });
  const assetId = [...remote.assetsByName.values()][0]!.id;
  const cache = new Chunks(h.target, h.root, path, remote.indexObj[path]!, assetId);
  const oldStage = ".forge-vault-sync-00000000-0000-0000-0000-000000000001.part";
  const tampered = data.slice();
  tampered[0] = (tampered[0]! + 1) % 256;
  h.setFile(oldStage, tampered);
  h.setState({ noteHead: "h1", tracked: [], stages: [[cache.binding, oldStage]] });

  await h.runSync(remote);

  expect(h.getSha(oldStage)).toBe(digest(tampered));
  expect(h.getSha(path)).toBe(sha);
  expect(h.pending.join(" ")).toContain("Changed or missing staging file " + oldStage);
  expect(h.getState().library).toEqual([[path, sha]]);
  expect(h.getState().stages).toEqual([]);
}, 20000);

test("desktop staging path remains manual and never calls placeStage", async () => {
  const h = createMobileHarness("android");
  const path = "Books/Desktop.pdf";
  const data = makeData(LIMIT + 512, 79);
  const sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });
  const stageName = ".forge-vault-sync-dddddddd-eeee-ffff-0000-111111111111.part";
  const vault = h.createVault();
  Object.defineProperty(vault, "mobile", { value: false });
  vault.canPublish = () => false;
  vault.staged = async () => false;
  vault.stageDesktop = async transfer => {
    const chunks: Uint8Array[] = [];
    await transfer(async c => { chunks.push(new Uint8Array(c)); });
    h.files.set(stageName, chunks);
    return stageName;
  };
  const placeSpy = vi.fn(async () => "placed" as const);
  (vault as unknown as { placeStage: typeof placeSpy }).placeStage = placeSpy;

  const pending: string[] = [];
  let state: JournalState = { noteHead: "h1", tracked: [] };
  await syncLibrary(
    remote.git,
    remote.makeAssets(),
    structuredClone(state),
    async next => { state = structuredClone(next); },
    "desktop",
    {
      vault,
      selection: { mode: "all", folders: [] },
      progress() {},
      pending: m => pending.push(m),
      remove: async () => true,
    },
    h.target,
    "h1",
  );

  expect(placeSpy).not.toHaveBeenCalled();
  expect(h.files.has(path)).toBe(false);
  expect(pending.join(" ")).toContain("Verified " + stageName + " (SHA-256 " + sha + "). Move manually to an empty destination only: " + path);
  expect(state.libraryPlacements).toEqual([[path, sha]]);
  expect(h.getSha(stageName)).toBe(sha);
}, 20000);

const rangesLeft = async (h: ReturnType<typeof createMobileHarness>, path: string, data: Uint8Array) =>
  await new Chunks(h.target, h.root, path, { sha256: digest(data), size: data.length, asset: "library-0001/" + digest(data) + ".pdf" }, 10)
    .read(0, CHUNK) !== undefined;

test.each(["append-fails", "rename-reports-error"] as const)(
  "a placed book that Obsidian does not list stays unsettled and is listed by a later sync (%s)",
  async mode => {
    const h = createMobileHarness("android");
    const path = "Books/Unlisted.pdf", data = makeData(LIMIT + 1024, 83), sha = digest(data);
    const remote = await h.makeRemote({ [path]: data });
    const failAppend = { onAppendBinary: (p: string) => { if (p === path) throw new Error("EIO"); } };
    if (mode === "append-fails") {
      h.setHooks(failAppend);
      await h.runSync(remote);
      expect(h.pending.join(" ")).toContain("Obsidian does not list it yet");
      // The same failure again on the existing file must not settle it either.
      await h.runSync(remote);
      expect(h.pending.join(" ")).toContain("Obsidian does not list it yet");
    } else {
      const rename = h.adapter.rename.getMockImplementation()!;
      h.adapter.rename.mockImplementationOnce(async (from, to) => {
        await rename(from, to);
        throw new Error("answer lost");
      });
      await expect(h.runSync(remote)).rejects.toThrow("answer lost");
    }
    expect(h.getSha(path)).toBe(sha);
    expect(h.host.getFileByPath(path)).toBeNull();
    expect(h.getState().libraryWrites).toEqual([[path, sha]]);
    expect(h.getState().library ?? []).toEqual([]);

    h.setHooks({});
    remote.rangeRequests.length = 0;
    await h.runSync(remote);
    expect(h.host.getFileByPath(path)).toEqual({ path });
    expect(h.pending).toEqual([]);
    expect(remote.rangeRequests).toEqual([]);
    expect(h.getState().library).toEqual([[path, sha]]);
    expect(h.getState().libraryWrites).toEqual([]);
    expect(await rangesLeft(h, path, data)).toBe(false);
  },
  20000,
);

test.each(["journal save", "destination check"] as const)(
  "a stage replaced with same-size bytes during the last %s is never moved",
  async when => {
    const h = createMobileHarness("android");
    const path = "Books/Swapped.pdf", data = makeData(LIMIT + 1024, 89), other = makeData(LIMIT + 1024, 97);
    const remote = await h.makeRemote({ [path]: data });
    let hashes = 0, swapped = "";
    const swap = () => { swapped = h.parts()[0]!; h.setFile(swapped, other); };
    const stat = h.adapter.stat;
    h.adapter.stat = async p => {
      const found = await stat(p);
      return found && p === swapped ? { ...found, mtime: 1 } : found;
    };
    h.setHooks({
      onAfterSave: s => { if (when === "journal save" && s.libraryWrites?.length && !swapped) swap(); },
      onLocalHash: async p => {
        if (when === "journal save" || !p.endsWith(".part") || ++hashes !== 2) return undefined;
        const sha = h.getSha(p);
        swap(); // right behind the last hash
        return sha;
      },
    });

    await expect(h.runSync(remote)).rejects.toThrow();
    expect(swapped).not.toBe("");
    expect(h.calls.rename).toEqual([]);
    expect(h.files.has(path)).toBe(false);

    h.setHooks({});
    remote.rangeRequests.length = 0;
    await h.runSync(remote);
    expect(remote.rangeRequests).toEqual([]);
    expect(h.getSha(path)).toBe(digest(data));
    expect(h.getSha(swapped)).toBe(digest(other));
    expect(h.getState().library).toEqual([[path, digest(data)]]);
  },
  20000,
);

test.each(["settling", "clearing"] as const)("an interruption at %s never strands cached ranges", async when => {
  const h = createMobileHarness("android");
  const path = "Books/Ranges.pdf", data = makeData(LIMIT + 1024, 101), sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });
  const clear = vi.spyOn(Chunks.prototype, "clear");
  if (when === "clearing") clear.mockRejectedValueOnce(new Error("interrupted"));
  else h.setHooks({ onAfterSave: s => { if (s.library?.length) throw new Error("interrupted"); } });
  try {
    await expect(h.runSync(remote)).rejects.toThrow("interrupted");
    // Either the ranges are gone, or the journal still leads the next sync to them.
    expect(await rangesLeft(h, path, data)).toBe(when === "clearing");
    if (when === "clearing") expect(h.getState().libraryWrites).toEqual([[path, sha]]);
    h.setHooks({});
    await h.runSync(remote);
    expect(await rangesLeft(h, path, data)).toBe(false);
    expect(h.getState().library).toEqual([[path, sha]]);
    expect(h.pending).toEqual([]);
  } finally { clear.mockRestore(); }
}, 20000);

test.each(["deleted", "moved"] as const)("a book the owner just %s is not left behind as an empty file by the indexing append", async how => {
  const h = createMobileHarness("android");
  const path = "Books/Gone.pdf", data = makeData(LIMIT + 1024, 103), sha = digest(data);
  const remote = await h.makeRemote({ [path]: data });
  h.setHooks({
    onStat: p => {
      if (p !== path || !lenChunks(h.files.get(path) ?? [])) return;
      if (how === "moved") h.files.set("Kept.pdf", h.files.get(path)!);
      h.files.delete(path);
    },
  });

  await expect(h.runSync(remote)).rejects.toThrow();
  expect(h.files.has(path)).toBe(false);
  expect(h.host.getFileByPath(path)).toBeNull();
  expect(h.parts()).toEqual([]);
  if (how === "moved") expect(h.getSha("Kept.pdf")).toBe(sha);

  h.setHooks({});
  remote.rangeRequests.length = 0;
  await h.runSync(remote);
  expect(remote.rangeRequests).toEqual([]);
  expect(h.getSha(path)).toBe(sha);
  expect(h.getState().library).toEqual([[path, sha]]);
}, 20000);

test.each([["other content", new TextEncoder().encode("saved just now")], ["an empty file", new Uint8Array(0)]])(
  "%s that takes the name before the created file is taken away is put back", async (_what, saved) => {
    const h = createMobileHarness("android");
    const vault = h.createVault(), path = "Gone.pdf", stat = h.adapter.stat;
    let replaced = false;
    h.adapter.stat = async p => {
      const found = await stat(p);
      return found && replaced ? { ...found, mtime: 5000 } : found;
    };
    h.setFile(path, makeData(LIMIT + 1, 107));
    h.setHooks({
      onStat: p => { if (p === path && lenChunks(h.files.get(path) ?? [])) h.files.delete(path); },
      onRename: from => { if (from === path) { h.setFile(path, saved); replaced = true; } },
    });
    expect(await vault.indexFile(path, LIMIT + 1)).toBe(false);
    expect(replaced).toBe(true);
    expect(concatChunks(h.files.get(path)!)).toEqual(saved);
    expect(h.parts()).toEqual([]);
    expect(h.calls.remove).toEqual([]);
  },
);

test.each(["before the append", "as the append fails"] as const)(
  "an empty file the owner puts in place of the book %s is left alone", async when => {
    const h = createMobileHarness("android");
    const path = "Books/Emptied.pdf", data = makeData(LIMIT + 1024, 109);
    const remote = await h.makeRemote({ [path]: data });
    const empty = () => h.setFile(path, new Uint8Array(0));
    h.setHooks(when === "before the append"
      ? { onStat: p => { if (p === path && h.files.has(path)) empty(); } }
      : { onAppendBinary: p => { if (p === path) { empty(); throw new Error("EIO"); } } });

    await expect(h.runSync(remote)).rejects.toThrow();
    expect(lenChunks(h.files.get(path)!)).toBe(0);
    expect(h.calls.rename.filter(([from]) => from === path)).toEqual([]);
    expect(h.calls.remove).toEqual([]);
    expect(h.getState().library ?? []).toEqual([]);
  },
  20000,
);

test.each(["unchanged", "removed"] as const)(
  "recovery never settles a book replaced while it is being indexed (main %s)", async main => {
    const h = createMobileHarness("android");
    const path = "Books/Replaced.pdf", data = makeData(LIMIT + 1024, 113), sha = digest(data);
    const other = makeData(LIMIT + 1024, 127);
    const remote = await h.makeRemote({ [path]: data });
    h.setHooks({ onAppendBinary: p => { if (p === path) throw new Error("EIO"); } });
    await h.runSync(remote);
    expect(h.host.getFileByPath(path)).toBeNull();
    if (main === "removed") await remote.setEntries({}, "h2");

    let replaced = false;
    h.setHooks({ onAppendBinary: p => { if (p === path) { h.setFile(path, other); replaced = true; } } });
    await h.runSync(remote);
    expect(replaced).toBe(true);
    expect(h.getSha(path)).toBe(digest(other));
    expect(h.getState().library ?? []).toEqual([]);
    expect(h.getState().libraryWrites).toEqual([[path, sha]]);
    expect(await rangesLeft(h, path, data)).toBe(true);
    expect(h.pending.join(" ")).toContain(path);
  },
  20000,
);

/** Automatic passes that share a cache and a clock. */
function automatic(h: ReturnType<typeof createMobileHarness>, remote: Awaited<ReturnType<ReturnType<typeof createMobileHarness>["makeRemote"]>>) {
  const cache = new LibraryCache(), clock = { now: 10_000 };
  let result!: LibraryStepResult;
  const pass = async (library: Partial<Library> = {}) => {
    await h.runSync(remote, { library: { automatic: true, cache, now: () => clock.now,
      checkpoint: async () => "continue", onResult: r => { result = r; }, ...library } });
    return result;
  };
  return { pass, clock };
}

test("an automatic pass places a large download, making way between its ranges without loading any twice", async () => {
  const h = createMobileHarness("android");
  const path = "Books/Auto.pdf", data = makeData(LIMIT + 2048, 61);
  const remote = await h.makeRemote({ [path]: data });
  const { pass } = automatic(h, remote);
  expect(await pass({ checkpoint: async () => "stop" })).toMatchObject({ yielded: true });
  expect(remote.rangeRequests).toHaveLength(1);
  expect(h.parts()).toEqual([]);
  expect(await pass()).toMatchObject({ yielded: false, attention: [], failed: [] });
  expect(remote.rangeRequests).toHaveLength(5);
  expect(h.getSha(path)).toBe(digest(data));
  expect(h.getState()).toMatchObject({ library: [[path, digest(data)]], libraryWrites: [], stages: [] });
}, 20000);

test("main moving during an automatic placement starts it again at once, without another download", async () => {
  const h = createMobileHarness("android");
  const path = "Moved.pdf", data = makeData(LIMIT + 2048, 62);
  const remote = await h.makeRemote({ [path]: data });
  const { pass } = automatic(h, remote);
  h.setHooks({ onAfterSave: s => { if (s.stages?.length) remote.setHead("h2"); } });
  expect(await pass()).toMatchObject({ retrying: false, attention: [] });
  expect(remote.rangeRequests).toHaveLength(5);
  expect(h.getSha(path)).toBe(digest(data));
}, 20000);

test("an automatic placement Obsidian doesn't list yet backs off with its reason and finishes by itself", async () => {
  const h = createMobileHarness("android");
  const path = "Unlisted.pdf", data = makeData(LIMIT + 2048, 63);
  const remote = await h.makeRemote({ [path]: data });
  const { pass, clock } = automatic(h, remote);
  const getFile = h.host.getFileByPath;
  h.host.getFileByPath = () => null;
  const failed = await pass();
  expect(failed.failed).toEqual([{ path, reason: expect.stringContaining("Obsidian does not list it yet") }]);
  expect(failed.nextAt).toBe(clock.now + 5000);
  expect(h.getState().libraryWrites).toEqual([[path, digest(data)]]);
  const appends = h.calls.appendBinary.length;
  await pass();
  expect(h.calls.appendBinary).toHaveLength(appends);
  h.host.getFileByPath = getFile;
  clock.now += 5000;
  expect(await pass()).toMatchObject({ failed: [], attention: [] });
  expect(h.getState()).toMatchObject({ library: [[path, digest(data)]], libraryWrites: [] });
  expect(remote.rangeRequests).toHaveLength(5);
}, 20000);

test("automatic passes name a changed stage instead of adding another large file each time", async () => {
  const h = createMobileHarness("android");
  const path = "Changed.pdf", data = makeData(LIMIT + 2048, 64);
  const remote = await h.makeRemote({ [path]: data });
  // A new cache each time, so that no pass can skip its check.
  const pass = () => automatic(h, remote).pass();
  h.setReadable(false);
  expect((await pass()).attention).toEqual([path]);
  const [stage] = h.parts();
  h.setReadable(true);
  h.setFile(stage!, makeData(data.length, 65));
  for (let i = 0; i < 2; i++) expect((await pass()).attention).toEqual([path]);
  expect(h.parts()).toEqual([stage]);
  await h.runSync(remote);
  expect(h.getSha(path)).toBe(digest(data));
}, 20000);

test("a selection dropped before the move leaves the vault and the journal's intents alone", async () => {
  const h = createMobileHarness("android");
  const path = "Dropped.pdf", data = makeData(LIMIT + 2048, 66);
  const remote = await h.makeRemote({ [path]: data });
  const { pass } = automatic(h, remote);
  expect(await pass({ cancelled: () => h.parts().length > 0 && Boolean(h.getState().stages?.length) })).toMatchObject({ yielded: true });
  expect(h.files.has(path)).toBe(false);
  expect(h.getState().libraryWrites ?? []).toEqual([]);
  await pass();
  expect(h.getSha(path)).toBe(digest(data));
  expect(remote.rangeRequests).toHaveLength(5);
}, 20000);

test.each([
  ["large", "the intent is saved", LIMIT + 2048],
  ["large", "the stage is hashed for the last time", LIMIT + 2048],
  ["large", "the first folder is made", LIMIT + 2048],
  ["small", "the intent is saved", 2048],
  ["small", "the first folder is made", 2048],
] as const)("a %s download is not placed when the run is cancelled as %s", async (_size, when, size) => {
  const h = createMobileHarness("android");
  const path = "Books/Sub/Late.pdf", data = makeData(size, 67);
  const remote = await h.makeRemote({ [path]: data });
  const { pass } = automatic(h, remote);
  let cancelled = false;
  const intent = () => Boolean(h.getState().libraryWrites?.length);
  h.setHooks({
    onAfterSave: () => { if (when === "the intent is saved" && intent()) cancelled = true; },
    onLocalHash: async () => { if (when.startsWith("the stage") && intent()) cancelled = true; return undefined; },
    onCreateFolder: () => { if (when.startsWith("the first")) cancelled = true; },
  });
  expect(await pass({ cancelled: () => cancelled })).toMatchObject({ yielded: true });
  expect(cancelled).toBe(true);
  expect(h.files.has(path)).toBe(false);
  expect(h.calls.rename).toEqual([]);
  expect(h.calls.createBinary).toEqual([]);
  expect(h.folders.has("Books/Sub")).toBe(size > LIMIT && !when.startsWith("the first"));
  expect(h.getState().libraryWrites ?? []).toEqual([]);
  expect(h.getState().libraryProtected ?? []).toEqual([]);
  h.setHooks({});
  await pass();
  expect(h.getSha(path)).toBe(digest(data));
  expect(remote.rangeRequests).toHaveLength(size > LIMIT ? 5 : 1);
}, 20000);
