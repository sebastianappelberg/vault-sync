import "fake-indexeddb/auto";
import { afterEach, expect, test, vi } from "vitest";
import type { Vault } from "obsidian";
import type VaultSyncPlugin from "../src/main";
import { blobSha, type Git, type Outcome } from "../src/engine";
import { respond } from "./fakeHttp";
import { CHUNK, digest, Assets } from "../src/library/assets";
import { Chunks } from "../src/library/chunks";
import { LibraryCache, SETTLE_MS, isGlobalLibraryError } from "../src/library/auto";
import { SETTLED_AFTER } from "../src/engine/settle";
import { INDEX, type RecordEntry } from "../src/library/index";
import { syncLibrary, type Library, type LibraryStepResult, type Selection } from "../src/library/sync";
import { SyncError } from "../src/sync/error";
import { Manual } from "../src/sync/manual";
import { Scheduler, type RunResult } from "../src/sync/scheduler";
import { connection, Journal, type JournalState } from "../src/sync/store";
import { Notes } from "../src/sync/vault";
import { bytes, decode, device, libraryServer, putBytes, type Server } from "./manualHarness";

const settingControls: Array<{
  name: string;
  desc: string;
  onDropdown?: (v: string) => void;
  onTextArea?: (v: string) => void;
}> = [];
const modalSpy = vi.fn();
const noticeSpy = vi.fn();

vi.mock("obsidian", () => ({
  Platform: { isDesktopApp: true, isAndroidApp: false, isIosApp: false },
  Modal: class {
    contentEl = { createDiv: () => ({ createEl: () => ({ setText() {}, toggle() {} }) }), createEl: () => ({ setText() {}, toggle() {} }) };
    setTitle() {}
    open() { modalSpy(); }
    onClose() {}
    close() {}
  },
  Notice: class {
    constructor(public text: string, public duration?: number) { noticeSpy(text, duration); }
    setMessage(text: string) { this.text = text; }
    hide() {}
  },
  Setting: class {
    record = { name: "", desc: "" } as (typeof settingControls)[number];
    constructor() { settingControls.push(this.record); }
    setName(name: string) { this.record.name = name; return this; }
    setDesc(desc: string) { this.record.desc = desc; return this; }
    addText(fn: (t: unknown) => void) {
      const t = { inputEl: {}, setPlaceholder() { return this; }, setValue() { return this; }, onChange() { return this; } };
      fn(t);
      return this;
    }
    addButton(fn: (b: unknown) => void) {
      const b = { setButtonText() { return this; }, onClick() { return this; } };
      fn(b);
      return this;
    }
    addToggle(fn: (t: unknown) => void) {
      const t = { setValue() { return this; }, onChange() { return this; } };
      fn(t);
      return this;
    }
    addDropdown(fn: (d: unknown) => void) {
      const d = {
        addOptions() { return this; },
        setValue() { return this; },
        onChange: (cb: (v: string) => void) => { this.record.onDropdown = cb; return d; },
      };
      fn(d);
      return this;
    }
    addTextArea(fn: (t: unknown) => void) {
      const t = {
        setValue() { return this; },
        onChange: (cb: (v: string) => void) => { this.record.onTextArea = cb; return t; },
      };
      fn(t);
      return this;
    }
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  settingControls.length = 0;
});

function createAutoVault(files: Map<string, Uint8Array>, mtimes: Map<string, number>, opts?: {
  mobile?: boolean;
  canPublish?: (path: string) => boolean;
}) {
  const mobile = opts?.mobile ?? true;
  const readSpy = vi.fn(async (path: string, size: number) => {
    const data = files.get(path);
    if (!data || data.length !== size) throw new Error("missing or size mismatch");
    return data.slice();
  });
  const hashSpy = vi.fn(async (path: string, size: number) => {
    const data = files.get(path);
    if (!data || data.length !== size) throw new Error("missing or size mismatch");
    return digest(data);
  });
  const vault = {
    configDir: ".obsidian",
    root: mobile ? "/storage/emulated/0/vault" : "/tmp/vault",
    mobile,
    durableWrites: !mobile,
    canPublish: opts?.canPublish ?? (() => false),
    inventory: vi.fn(async () => [...files.entries()].map(([path, data]) => ({
      path, kind: "file" as const, size: data.length, mtime: mtimes.get(path),
    }))),
    libraryBytes: readSpy,
    libraryStat: async (path: string) => ({ size: files.get(path)!.length, mtime: mtimes.get(path)! }),
    localHash: hashSpy,
    absent: async (path: string) => !files.has(path),
    createLibrary: async (path: string, data: Uint8Array) => { files.set(path, data); mtimes.set(path, 1000); },
    publishBook: async (path: string, _size: number, _hash: string, transfer: (append: (c: ArrayBuffer) => Promise<void>) => Promise<void>, beforeLink: () => Promise<void>, start?: () => void) => {
      const parts: Uint8Array[] = [];
      await transfer(async c => { parts.push(new Uint8Array(c)); });
      await beforeLink();
      start?.();
      const total = parts.reduce((n, p) => n + p.length, 0);
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) { out.set(p, off); off += p.length; }
      files.set(path, out);
      mtimes.set(path, 1000);
    },
    stage: vi.fn(async () => { throw new Error("should not stage automatically"); }),
    stageDesktop: vi.fn<Library["vault"]["stageDesktop"]>(async () => { throw new Error("should not stage desktop automatically"); }),
    staged: vi.fn<Library["vault"]["staged"]>(async () => false),
    placeStage: vi.fn<Library["vault"]["placeStage"]>(async () => { throw new Error("should not place"); }),
    indexFile: async () => true,
  };
  return { vault, readSpy, hashSpy };
}

test("automatic library uploads and downloads in scope without dialogs, and skips when mode is none", async () => {
  const { s, index, count } = await libraryServer();
  const a = await device(s);
  const b = await device(s);
  const mtimesA = new Map<string, number>([["a.pdf", 1000]]);
  a.files.set("a.pdf", bytes("alpha"));
  const mtimesB = new Map<string, number>();

  let now = 10_000;
  const va = createAutoVault(a.files, mtimesA);
  const vb = createAutoVault(b.files, mtimesB);
  const runAuto = async (
    dev: Awaited<ReturnType<typeof device>>,
    vault: ReturnType<typeof createAutoVault>["vault"],
    selection: Selection,
  ) => {
    let result: LibraryStepResult | undefined;
    const review = vi.fn(async () => { throw new Error("no dialog"); });
    const remove = vi.fn(async () => { throw new Error("no removal"); });
    await dev.manual.run(dev.vault, "fake", "Device", () => {}, async () => false, {
      selection, vault, automatic: true, now: () => now,
      progress: () => {}, pending: () => {}, review, remove,
      onResult: r => { result = r; },
    });
    expect(review).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    return result!;
  };

  // mode: none does nothing.
  await runAuto(a, va.vault, { mode: "none", folders: [] });
  expect(count()).toBe(0);

  // chosen mode excluding a.pdf does nothing.
  await runAuto(a, va.vault, { mode: "chosen", folders: ["Other"] });
  expect(count()).toBe(0);

  // First observation in scope settles for SETTLE_MS before uploading.
  const first = await runAuto(a, va.vault, { mode: "all", folders: [] });
  expect(count()).toBe(0);
  expect(first.nextAt).toBe(now + SETTLE_MS);

  // After settling, a.pdf uploads.
  now += SETTLE_MS;
  const second = await runAuto(a, va.vault, { mode: "all", folders: [] });
  expect(second.didWork).toBe(true);
  expect(count()).toBe(1);
  expect(Object.keys(index())).toEqual(["a.pdf"]);

  // Device B downloads a.pdf automatically in "all" mode.
  const dl = await runAuto(b, vb.vault, { mode: "all", folders: [] });
  expect(dl.didWork).toBe(true);
  expect(decode(b.files.get("a.pdf"))).toBe("alpha");
  expect(dl.attention).toEqual([]);
});

test("automatic uploads wait until size and mtime settle (including preserved old mtime)", async () => {
  const { s, index, count } = await libraryServer();
  const a = await device(s);
  const mtimes = new Map<string, number>();
  let now = 50_000;
  // Old mtime (as when Finder/Explorer preserves timestamps during a copy).
  a.files.set("copy.pdf", bytes("part1"));
  mtimes.set("copy.pdf", 1_000);
  const { vault } = createAutoVault(a.files, mtimes);
  const results: LibraryStepResult[] = [];
  const tick = async () => {
    await a.manual.run(a.vault, "fake", "PC", () => {}, async () => false, {
      selection: { mode: "all", folders: [] }, vault, automatic: true, now: () => now,
      progress: () => {}, pending: () => {}, remove: async () => false,
      onResult: r => results.push(r),
    });
  };

  // First sight: starts settling window, must NOT upload.
  await tick();
  expect(count()).toBe(0);
  expect(results.at(-1)!.nextAt).toBe(now + SETTLE_MS);

  // Size grows after 1s while mtime stays old: resets settling window.
  now += 1000;
  a.files.set("copy.pdf", bytes("part1-part2"));
  await tick();
  expect(count()).toBe(0);
  expect(results.at(-1)!.nextAt).toBe(now + SETTLE_MS);

  // Still only 1s after new size: waits.
  now += 1500;
  await tick();
  expect(count()).toBe(0);

  // Fresh mtime right as it settles: must also wait until now - mtime >= SETTLE_MS.
  now += 500;
  mtimes.set("copy.pdf", now - 500);
  await tick();
  expect(count()).toBe(0);
  expect(results.at(-1)!.nextAt).toBe(now + SETTLE_MS);

  // Now both firstSeenAt and mtime are >= SETTLE_MS old.
  now += SETTLE_MS;
  await tick();
  expect(count()).toBe(1);
  expect(index()["copy.pdf"].sha256).toBe(digest(bytes("part1-part2")));
});

test("owner actions (removal, protected edit, replacement, conflict, manual placement) wait for Sync now and don't block other files", async () => {
  const { s, index, assets, count } = await libraryServer();
  const seed = await device(s);
  const seedFiles = new Map<string, Uint8Array>([
    ["remove.pdf", bytes("r1")],
    ["replace.pdf", bytes("rep1")],
    ["conflict.pdf", bytes("c1")],
  ]);
  const seedMtimes = new Map<string, number>([
    ["remove.pdf", 1000], ["replace.pdf", 1000], ["conflict.pdf", 1000],
  ]);
  const seedVault = createAutoVault(seedFiles, seedMtimes, { mobile: false, canPublish: () => true });
  await seed.manual.run(seed.vault, "fake", "Seed", () => {}, async () => true, {
    selection: { mode: "all", folders: [] }, vault: seedVault.vault,
    progress: () => {}, pending: () => {}, remove: async () => true,
  });

  // Device under test syncs the baseline via manual Sync now.
  const d = await device(s);
  const mtimes = new Map<string, number>([
    ["remove.pdf", 1000], ["replace.pdf", 1000], ["conflict.pdf", 1000],
  ]);
  // The baseline arrives by itself. After that, this computer can't place books.
  let placing = true;
  const dv = createAutoVault(d.files, mtimes, { mobile: false, canPublish: () => placing });
  await d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => true, {
    selection: { mode: "all", folders: [] }, vault: dv.vault,
    progress: () => {}, pending: () => {}, remove: async () => true,
  });

  placing = false;

  // Create every owner-action condition at once, PLUS one normal upload (good.pdf).
  d.files.delete("remove.pdf");
  // Mark replace.pdf with a remote update, conflict.pdf with both remote & local edits.
  const rep2 = bytes("rep2");
  const c2Remote = bytes("c2-remote");
  assets.set(digest(rep2) + ".pdf", rep2);
  assets.set(digest(c2Remote) + ".pdf", c2Remote);
  // An over-20MiB remote file requires manual placement on this computer.
  const big = new Uint8Array(20 * 1024 * 1024 + 10);
  const bigHash = digest(big);
  assets.set(bigHash + ".pdf", big);
  // Protected write that changed locally.
  const protOrig = bytes("prot-orig");
  assets.set(digest(protOrig) + ".pdf", protOrig);
  d.files.set("protected.pdf", bytes("prot-edited"));
  mtimes.set("protected.pdf", 1000);
  const journal = new Journal(connection(d.app)!);
  const st = await journal.load();
  await journal.save({
    ...st,
    library: [...(st.library ?? []), ["protected.pdf", digest(protOrig)]],
    libraryProtected: [["protected.pdf", digest(protOrig)]],
  });

  const nextIndex = {
    ...index(),
    "replace.pdf": { sha256: digest(rep2), size: rep2.length, asset: "library-0001/" + digest(rep2) + ".pdf" },
    "conflict.pdf": { sha256: digest(c2Remote), size: c2Remote.length, asset: "library-0001/" + digest(c2Remote) + ".pdf" },
    "manual-big.pdf": { sha256: bigHash, size: big.length, asset: "library-0001/" + bigHash + ".pdf" },
    "protected.pdf": { sha256: digest(protOrig), size: protOrig.length, asset: "library-0001/" + digest(protOrig) + ".pdf" },
  };
  await s.put(INDEX, JSON.stringify(nextIndex));
  d.files.set("conflict.pdf", bytes("c2-local"));
  mtimes.set("conflict.pdf", 1000);
  d.files.set("good.pdf", bytes("good"));
  mtimes.set("good.pdf", 1000);
  d.files.set("note.md", bytes("hello"));

  let now = 10_000;
  let result: LibraryStepResult | undefined;
  const runAuto = async () => {
    await d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => false, {
      selection: { mode: "all", folders: [] }, vault: dv.vault, automatic: true, now: () => now,
      progress: () => {}, pending: () => {},
      review: async () => { throw new Error("must not review automatically"); },
      remove: async () => { throw new Error("must not remove automatically"); },
      onResult: r => { result = r; },
    });
  };
  await runAuto();
  now += SETTLE_MS;
  await runAuto();

  // Normal note and good.pdf synced!
  expect(s.read("note.md")).toBe("hello");
  expect(index()["good.pdf"]?.sha256).toBe(digest(bytes("good")));
  // None of the owner actions happened automatically:
  expect(index()["remove.pdf"]).toBeDefined(); // not removed
  expect(Object.keys(index()).some(k => k.includes("(conflict"))).toBe(false); // no conflict copy uploaded
  expect(dv.vault.stageDesktop).not.toHaveBeenCalled(); // no .part stage created
  expect(decode(d.files.get("replace.pdf"))).toBe("rep1"); // untouched
  expect(decode(d.files.get("protected.pdf"))).toBe("prot-edited"); // untouched
  // All 5 are named in attention.
  expect(result!.attention!.sort()).toEqual([
    "conflict.pdf", "manual-big.pdf", "protected.pdf", "remove.pdf", "replace.pdf",
  ]);
  expect(count()).toBe(4); // 3 seed + 1 good.pdf
});

test("per-file failure does not block other files and backs off without tight looping, while global failure backs off exponentially", async () => {
  const { s, index } = await libraryServer();
  const baseHttp = s.http;
  let badAttempts = 0;
  let rateLimited = false;
  s.http = async req => {
    if (rateLimited && req.url.includes("/releases")) return respond(429, "rate limit secret");
    if (req.method === "POST" && req.url.includes("/assets") && req.url.includes(digest(bytes("bad")))) {
      badAttempts++;
      return respond(413, "too big raw body");
    }
    return baseHttp(req);
  };
  const d = await device(s);
  const mtimes = new Map<string, number>([["bad.pdf", 1000], ["good.pdf", 1000]]);
  d.files.set("bad.pdf", bytes("bad"));
  d.files.set("good.pdf", bytes("good"));
  const dv = createAutoVault(d.files, mtimes);
  let now = 10_000;
  let last: LibraryStepResult | undefined;
  const runAuto = () => d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => false, {
    selection: { mode: "all", folders: [] }, vault: dv.vault, automatic: true, now: () => now,
    progress: () => {}, pending: () => {}, remove: async () => false,
    onResult: r => { last = r; },
  });

  await runAuto(); // settle
  now += SETTLE_MS;
  await runAuto(); // bad.pdf fails 413, good.pdf succeeds!
  expect(index()["good.pdf"]?.sha256).toBe(digest(bytes("good")));
  expect(index()["bad.pdf"]).toBeUndefined();
  expect(badAttempts).toBe(1);
  expect(last!.retrying).toBe(true);
  expect(last!.retryReason).toContain("HTTP 413");
  expect(last!.retryReason).not.toContain("too big raw body");
  expect(last!.nextAt).toBe(now + 5000);

  // Repeating before backoff elapses does NOT retry bad.pdf.
  now += 2000;
  await runAuto();
  expect(badAttempts).toBe(1);

  // After 5s, retries once and doubles backoff to 10s.
  now += 3000;
  await runAuto();
  expect(badAttempts).toBe(2);
  expect(last!.nextAt).toBe(now + 10_000);

  // Global failure (HTTP 429) backs off 5s -> 10s and does not stop note sync.
  d.files.set("note.md", bytes("synced during rate limit"));
  rateLimited = true;
  d.manual.clearLibraryBackoff();
  await runAuto();
  expect(s.read("note.md")).toBe("synced during rate limit");
  expect(last!.retrying).toBe(true);
  expect(last!.retryReason).toContain("HTTP 429");
  expect(last!.retryReason).not.toContain("rate limit secret");
  expect(last!.nextAt).toBe(now + 5000);

  // During global backoff, no release requests happen.
  const callsBefore = badAttempts;
  now += 1000;
  await runAuto();
  expect(badAttempts).toBe(callsBefore);
  now += 4000;
  await runAuto();
  expect(last!.nextAt).toBe(now + 10_000);

  expect(isGlobalLibraryError(new Error("boom"))).toBe(false);
});

test("notes come first between files and between 5 MiB download chunks without double transfers", async () => {
  const { s, index, assets, count } = await libraryServer();
  const baseHttp = s.http;
  const rangeStarts: number[] = [];
  const uploadCalls: string[] = [];
  s.http = async req => {
    if (req.method === "POST" && req.url.includes("/assets")) {
      uploadCalls.push(new URL(req.url).searchParams.get("name") ?? "");
    }
    if (req.headers?.Range && req.url.endsWith("/assets/2")) {
      rangeStarts.push(Number(req.headers.Range.slice(6).split("-")[0]));
    }
    return baseHttp(req);
  };
  const seed = await device(s);
  const big = new Uint8Array(2 * CHUNK + 100).fill(7);
  const bigHash = digest(big);
  const bigName = bigHash + ".pdf";
  const small = bytes("small");
  const smallHash = digest(small);
  const smallName = smallHash + ".pdf";
  const entryBig: RecordEntry = { sha256: bigHash, size: big.length, asset: "library-0001/" + bigName };
  const entrySmall: RecordEntry = { sha256: smallHash, size: small.length, asset: "library-0001/" + smallName };
  seed.files.set("seed.pdf", small);
  const seedVault = createAutoVault(seed.files, new Map([["seed.pdf", 1000]]), { mobile: false, canPublish: () => true });
  await seed.manual.run(seed.vault, "fake", "Seed", () => {}, async () => true, {
    selection: { mode: "all", folders: [] }, vault: seedVault.vault,
    progress: () => {}, pending: () => {}, remove: async () => true,
  });
  assets.set(bigName, big);
  await s.put(INDEX, JSON.stringify({
    "big.pdf": entryBig,
    "small.pdf": entrySmall,
  }));

  // Manual Sync now with interleaved note pass right after chunk 0 of big.pdf.
  const d = await device(s);
  const dv = createAutoVault(d.files, new Map(), { mobile: false, canPublish: () => true });
  let noteSynced = false;
  let interleavedCount = 0;
  await d.manual.run(
    d.vault, "fake", "PC", () => {}, async () => true,
    {
      selection: { mode: "all", folders: [] }, vault: dv.vault,
      progress: () => {}, pending: () => {}, remove: async () => true,
    },
    async runNotes => {
      if (!noteSynced) {
        noteSynced = true;
        // Edit a note right after chunk 0!
        d.files.set("urgent.md", bytes("urgent edit"));
        const outcome: Outcome = await runNotes();
        expect(outcome.status).toBe("synced");
        expect(s.read("urgent.md")).toBe("urgent edit");
        interleavedCount++;
        return "replan";
      }
      return "continue";
    },
  );
  expect(interleavedCount).toBe(1);
  // Chunk 0 of big.pdf was fetched ONLY ONCE (reused from IndexedDB after replan)!
  expect(rangeStarts.filter(start => start === 0)).toHaveLength(1);
  expect(rangeStarts).toEqual([0, CHUNK, 2 * CHUNK]);
  expect(digest(d.files.get("big.pdf")!)).toBe(bigHash);
  expect(decode(d.files.get("small.pdf"))).toBe("small");
  // Journal tracked urgent.md from the interleaved note pass (never clobbered by library save!).
  const saved = await new Journal(connection(d.app)!).load();
  expect(saved.tracked.some(t => t.path === "urgent.md")).toBe(true);
  expect(count()).toBe(1); // seed only
  expect(index()["big.pdf"].sha256).toBe(bigHash);
  expect(uploadCalls).toEqual([smallName]);
});

test("idle efficiency: unchanged books make zero index blob reads, zero release requests, zero hashing; Sync now runs full check", async () => {
  const { s, index } = await libraryServer();
  let releaseCalls = 0;
  let indexBlobReads = 0;
  let indexBlobSha = "";
  const baseHttp = s.http;
  s.http = async req => {
    if (req.url.includes("/releases")) releaseCalls++;
    if (req.url.includes("/git/blobs/" + indexBlobSha) && indexBlobSha) indexBlobReads++;
    return baseHttp(req);
  };
  const d = await device(s);
  d.files.set("one.pdf", bytes("one"));
  d.files.set("two.pdf", bytes("two"));
  const mtimes = new Map<string, number>([["one.pdf", 1000], ["two.pdf", 1000]]);
  const dv = createAutoVault(d.files, mtimes);
  let now = 10_000;
  const runAuto = () => d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => false, {
    selection: { mode: "all", folders: [] }, vault: dv.vault, automatic: true, now: () => now,
    progress: () => {}, pending: () => {}, remove: async () => false,
  });

  await runAuto();
  now += SETTLE_MS;
  await runAuto();
  indexBlobSha = await blobSha(bytes(s.read(INDEX) + ""));
  expect(index()["one.pdf"]).toBeDefined();

  // Note-only edit: 0 release calls, 0 index blob reads, 0 hashing!
  releaseCalls = 0;
  indexBlobReads = 0;
  dv.readSpy.mockClear();
  dv.hashSpy.mockClear();
  d.files.set("note.md", bytes("new note"));
  await runAuto();
  expect(s.read("note.md")).toBe("new note");
  expect(releaseCalls).toBe(0);
  expect(indexBlobReads).toBe(0);
  expect(dv.readSpy).not.toHaveBeenCalled();
  expect(dv.hashSpy).not.toHaveBeenCalled();

  // Editing ONE book hashes only that one book.
  d.files.set("one.pdf", bytes("one-edited"));
  mtimes.set("one.pdf", now - SETTLE_MS);
  await runAuto();
  now += SETTLE_MS;
  await runAuto();
  expect(dv.readSpy.mock.calls.every(([p]) => p === "one.pdf")).toBe(true);
  expect(index()["one.pdf"].sha256).toBe(digest(bytes("one-edited")));

  // Same-size, same-mtime stealth edit is missed by idle auto check, caught by manual Sync now!
  d.files.set("two.pdf", bytes("TWO"));
  dv.readSpy.mockClear();
  await runAuto();
  expect(index()["two.pdf"].sha256).toBe(digest(bytes("two")));
  expect(dv.readSpy).not.toHaveBeenCalled();

  await d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => true, {
    selection: { mode: "all", folders: [] }, vault: dv.vault,
    progress: () => {}, pending: () => {}, remove: async () => true,
  });
  expect(index()["two.pdf"].sha256).toBe(digest(bytes("TWO")));
});

test("settings dropdown triggers immediate run, chosen folders debounces, copy mentions automatic upload", async () => {
  vi.useFakeTimers();
  const { setup } = await import("../src/sync/ui");
  const storage = new Map<string, unknown>([
    ["forge-vault-sync:connection-v1", { id: 1, generation: "gen1", name: "me/test" }],
  ]);
  const run = vi.fn(async (): Promise<RunResult> => "done");
  const scheduler = new Scheduler(run);
  scheduler.foreground(true);
  scheduler.enable(true, "gen1");
  await vi.advanceTimersByTimeAsync(0);
  run.mockClear();

  const resetLibraryCache = vi.fn();
  const plugin = {
    scheduler,
    manual: { resetLibraryCache, expiry: { warning: () => undefined } },
    hasSecretStorage: () => false,
    autoEnabled: () => true,
    setAuto: () => {},
    app: {
      loadLocalStorage: (k: string) => storage.get(k),
      saveLocalStorage: (k: string, v: unknown) => storage.set(k, v),
    },
  } as unknown as VaultSyncPlugin;
  const container = { createEl: () => ({}), empty: () => {} } as unknown as HTMLElement;
  setup(container, plugin);

  const librarySetting = settingControls.find(s => s.name === "Library on this device")!;
  expect(librarySetting.desc).toContain("automatically when automatic sync is on");
  expect(librarySetting.desc).toContain("Android and iOS upload books up to 20 MiB.");

  // Selecting All files triggers run soon (0ms).
  run.mockResolvedValueOnce({ schedule: "done", library: { attention: ["a.pdf"], retrying: true, retryReason: "why",
    failed: [{ path: "b.pdf", reason: "why" }], nextAt: Date.now() + 300_000 } });
  librarySetting.onDropdown!("all");
  expect(resetLibraryCache).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledWith(false);
  expect(scheduler.snapshot()).toMatchObject({ libraryPaths: ["a.pdf"], libraryFailures: [{ path: "b.pdf" }] });

  // Switching to chosen folders and typing debounces for 2s.
  run.mockClear();
  librarySetting.onDropdown!("chosen");
  // Without a folder, nothing is selected, so nothing that was listed applies any more.
  expect(scheduler.snapshot()).toMatchObject({ attention: "", libraryPaths: [], libraryFailures: [],
    libraryRetry: undefined, libraryNextRetry: undefined });
  await vi.advanceTimersByTimeAsync(500);
  expect(run).not.toHaveBeenCalled();
  const foldersSetting = settingControls.find(s => s.name === "Chosen folders")!;
  foldersSetting.onTextArea!("Books\nPapers");
  await vi.advanceTimersByTimeAsync(1999);
  expect(run).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(run).toHaveBeenCalledWith(false);

  // Switching to off clears library attention/retry.
  scheduler.recordNotePass("done");
  librarySetting.onDropdown!("none");
  expect(resetLibraryCache).toHaveBeenCalledTimes(4);
});

test("LibraryCache stat/index snapshot resets on scope change and refuses missing mtime", () => {
  const cache = new LibraryCache();
  const state: JournalState = { tracked: [] };
  cache.syncScope("g1", { mode: "all", folders: [] });
  cache.saveSnapshot("sha1", state, { mode: "all", folders: [] },
    [{ path: "a.pdf", kind: "file", size: 5, mtime: undefined }], new Set(), new Set(), []);
  expect(cache.canSkipIdle("sha1", state, { mode: "all", folders: [] },
    [{ path: "a.pdf", kind: "file", size: 5, mtime: undefined }], new Set(), 1000)).toBeUndefined();

  cache.saveSnapshot("sha1", state, { mode: "all", folders: [] },
    [{ path: "a.pdf", kind: "file", size: 5, mtime: 1000 }], new Set(), new Set(), ["x.pdf"]);
  expect(cache.canSkipIdle("sha1", state, { mode: "all", folders: [] },
    [{ path: "a.pdf", kind: "file", size: 5, mtime: 1000 }], new Set(), 5000)?.attention).toEqual(["x.pdf"]);

  // Changing selection invalidates snapshot.
  cache.syncScope("g1", { mode: "chosen", folders: ["Books"] });
  expect(cache.canSkipIdle("sha1", state, { mode: "chosen", folders: ["Books"] },
    [{ path: "a.pdf", kind: "file", size: 5, mtime: 1000 }], new Set(), 5000)).toBeUndefined();
});

test("manual.exclusive refuses overlapping calls while running", async () => {
  const { s } = await libraryServer();
  const d = await device(s);
  // Node 22 has no navigator.locks.
  vi.stubGlobal("navigator", { locks: { request: (_key: string, _opts: unknown, run: (lock: object) => unknown) => run({}) } });
  try {
    let release!: () => void;
    const first = d.manual.exclusive(() => new Promise<void>(r => { release = r; }));
    await expect(d.manual.exclusive(async () => {})).rejects.toThrow("Sync already running.");
    release();
    await first;
    await expect(d.manual.exclusive(async () => {})).resolves.toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});

test("automatic sync yields between files so scheduler runs pending notes before next file", async () => {
  const { s, index } = await libraryServer();
  let notePending = false;
  let yieldedOnce = false;
  const origHttp = s.http;
  s.http = async req => {
    const response = await origHttp(req);
    if (req.method === "PATCH" && !yieldedOnce) {
      yieldedOnce = true;
      notePending = true;
    }
    return response;
  };
  const d = await device(s);
  d.files.set("a.pdf", bytes("aaa"));
  d.files.set("b.pdf", bytes("bbb"));
  const mtimes = new Map<string, number>([["a.pdf", 1000], ["b.pdf", 1000]]);
  const dv = createAutoVault(d.files, mtimes);
  let now = 10_000;
  let res: LibraryStepResult | undefined;

  // Settle both files first.
  const runAuto = () => d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => false, {
    selection: { mode: "all", folders: [] }, vault: dv.vault, automatic: true, now: () => now,
    progress: () => {}, pending: () => {}, remove: async () => false,
    checkpoint: async () => notePending ? "stop" : "continue",
    onResult: r => { res = r; },
  });
  await runAuto();
  now += SETTLE_MS;

  // Right after a.pdf uploads, a note edit arrives -> yields before b.pdf!
  await runAuto();
  expect(res!.yielded).toBe(true);
  expect(Object.keys(index())).toEqual(["a.pdf"]);

  // Next automatic run syncs the note AND finishes b.pdf without re-uploading a.pdf.
  notePending = false;
  d.files.set("mid.md", bytes("mid note"));
  await runAuto();
  expect(s.read("mid.md")).toBe("mid note");
  expect(Object.keys(index()).sort()).toEqual(["a.pdf", "b.pdf"]);
  expect(res!.yielded).toBe(false);
});

import { runSync } from "../src/sync/ui";

test("F1: concurrent descendant push after per-file publish forces tree and asset refresh instead of overwriting index", async () => {
  const { s, index, assets } = await libraryServer();
  const baseHttp = s.http;
  const remoteBytes = bytes("from-other-device");
  const remoteHash = digest(remoteBytes);
  const remoteName = remoteHash + ".pdf";
  const remoteEntry: RecordEntry = { sha256: remoteHash, size: remoteBytes.length, asset: "library-0001/" + remoteName };
  let injected = false;
  s.http = async req => {
    const res = await baseHttp(req);
    if (!injected && req.method === "PATCH" && req.url.endsWith("/git/refs/heads/main") && res.status === 200) {
      injected = true;
      // Simulate another device pushing H2 on top of our published H1 (a.pdf)
      // with a new remote book asset and a colliding Git file at b.pdf.
      assets.set(remoteName, remoteBytes);
      const current = JSON.parse(s.read(INDEX) || "{}");
      await s.put(INDEX, JSON.stringify({ ...current, "remote.pdf": remoteEntry }));
      await s.put("b.pdf", "git note collision");
    }
    return res;
  };
  const d = await device(s);
  d.files.set("a.pdf", bytes("alpha"));
  d.files.set("b.pdf", bytes("beta"));
  d.files.set("c.pdf", bytes("gamma"));
  const mtimes = new Map<string, number>([["a.pdf", 1000], ["b.pdf", 1000], ["c.pdf", 1000]]);
  const dv = createAutoVault(d.files, mtimes, { mobile: false, canPublish: () => true });
  let now = 10_000;
  let result: LibraryStepResult | undefined;
  const runAuto = () => d.manual.run(d.vault, "fake", "PC", () => {}, async () => false, {
    selection: { mode: "all", folders: [] }, vault: dv.vault, automatic: true, now: () => now,
    progress: () => {}, pending: () => {}, remove: async () => false,
    onResult: r => { result = r; },
  });

  await runAuto(); // settle
  now += SETTLE_MS;
  await runAuto();

  expect(injected).toBe(true);
  expect(index()["a.pdf"]?.sha256).toBe(digest(bytes("alpha")));
  expect(index()["remote.pdf"]?.sha256).toBe(remoteHash);
  expect(index()["c.pdf"]?.sha256).toBe(digest(bytes("gamma")));
  expect(index()["b.pdf"]).toBeUndefined();
  expect(decode(d.files.get("remote.pdf"))).toBe("from-other-device");
  expect(result!.attention).toContain("b.pdf");
});

test("F2: manual Sync now reuses an already-staged >5 MiB file without re-downloading chunks", async () => {
  const { s, assets } = await libraryServer();
  const seed = await device(s);
  seed.files.set("seed.pdf", bytes("seed"));
  const seedVault = createAutoVault(seed.files, new Map([["seed.pdf", 1000]]), { mobile: false, canPublish: () => true });
  await seed.manual.run(seed.vault, "fake", "Seed", () => {}, async () => true, {
    selection: { mode: "all", folders: [] }, vault: seedVault.vault,
    progress: () => {}, pending: () => {}, remove: async () => true,
  });
  const baseHttp = s.http;
  const rangeStarts: number[] = [];
  s.http = async req => {
    if (req.headers?.Range) rangeStarts.push(Number(req.headers.Range.slice(6).split("-")[0]));
    return baseHttp(req);
  };
  const big = new Uint8Array(CHUNK + 128).fill(9);
  const bigHash = digest(big);
  const bigName = bigHash + ".pdf";
  assets.set(bigName, big);
  await s.put(INDEX, JSON.stringify({
    "big.pdf": { sha256: bigHash, size: big.length, asset: "library-0001/" + bigName },
  }));

  const d = await device(s);
  const stages = new Map<string, Uint8Array>();
  let stageCounter = 0;
  const dv = createAutoVault(d.files, new Map(), { mobile: false, canPublish: () => false });
  dv.vault.stageDesktop = vi.fn(async (transfer: (append: (c: ArrayBuffer) => Promise<void>) => Promise<void>) => {
    const parts: Uint8Array[] = [];
    await transfer(async c => { parts.push(new Uint8Array(c)); });
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    const name = `.stage-${++stageCounter}.part`;
    stages.set(name, out);
    return name;
  });
  dv.vault.staged = vi.fn(async (file: string, size: number) => stages.get(file)?.length === size);
  const origHash = dv.vault.localHash;
  dv.vault.localHash = vi.fn(async (file: string, size: number) => {
    const staged = stages.get(file);
    if (staged && staged.length === size) return digest(staged);
    return origHash(file, size);
  });

  let interleaveCalls = 0;
  const runManual = () => d.manual.run(
    d.vault, "fake", "PC", () => {}, async () => true,
    {
      selection: { mode: "all", folders: [] }, vault: dv.vault,
      progress: () => {}, pending: () => {}, remove: async () => true,
    },
    async () => {
      interleaveCalls++;
      return "continue";
    },
  );

  await runManual();
  expect(rangeStarts).toEqual([0, CHUNK]);
  expect(interleaveCalls).toBeGreaterThan(0);

  // Second run reuses the verified staged copy: zero Range requests. Notes
  // still get their turn after the copy is hashed again.
  rangeStarts.length = 0;
  interleaveCalls = 0;
  await runManual();
  expect(rangeStarts).toEqual([]);
  expect(interleaveCalls).toBe(1);
  expect(dv.vault.stageDesktop).toHaveBeenCalledTimes(1);

  // Tampering with the staged copy triggers a fresh download and stage.
  const firstStage = [...stages.keys()][0]!;
  const copy = stages.get(firstStage)!;
  copy[0] = (copy[0] ?? 0) ^ 0xff;
  await runManual();
  expect(rangeStarts).toEqual([0, CHUNK]);
  expect(dv.vault.stageDesktop).toHaveBeenCalledTimes(2);
});

test("F3: Assets transport rejections and HTTP 429 during listing or downloads enter global backoff immediately", async () => {
  // 1. Transport rejection during /releases listing.
  {
    const { s } = await libraryServer();
    const baseHttp = s.http;
    let releaseCalls = 0;
    s.http = async req => {
      if (req.url.includes("/releases")) {
        releaseCalls++;
        throw new Error("raw secret network detail");
      }
      return baseHttp(req);
    };
    const d = await device(s);
    d.files.set("a.pdf", bytes("a"));
    d.files.set("b.pdf", bytes("b"));
    const dv = createAutoVault(d.files, new Map([["a.pdf", 1000], ["b.pdf", 1000]]));
    let now = 10_000;
    let res: LibraryStepResult | undefined;
    const runAuto = () => d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => false, {
      selection: { mode: "all", folders: [] }, vault: dv.vault, automatic: true, now: () => now,
      progress: () => {}, pending: () => {}, remove: async () => false,
      onResult: r => { res = r; },
    });
    await runAuto(); // settle files first
    now += SETTLE_MS;
    await runAuto();
    expect(releaseCalls).toBe(1);
    expect(res!.retrying).toBe(true);
    expect(res!.retryReason).toContain("Could not reach GitHub");
    expect(res!.retryReason).not.toContain("raw secret");
    expect(res!.nextAt).toBe(now + 5000);
  }

  // 2. HTTP 429 and transport rejection during download() (<= CHUNK) and cacheRanges() (> CHUNK).
  for (const mode of ["small-429", "small-net", "big-429", "big-net"] as const) {
    const { s, assets } = await libraryServer();
    const seed = await device(s);
    seed.files.set("seed.pdf", bytes("seed"));
    const seedVault = createAutoVault(seed.files, new Map([["seed.pdf", 1000]]), { mobile: false, canPublish: () => true });
    await seed.manual.run(seed.vault, "fake", "Seed", () => {}, async () => true, {
      selection: { mode: "all", folders: [] }, vault: seedVault.vault,
      progress: () => {}, pending: () => {}, remove: async () => true,
    });
    const isBig = mode.startsWith("big");
    const is429 = mode.endsWith("429");
    const payloadA = isBig ? new Uint8Array(CHUNK + 64).fill(1) : bytes("alpha");
    const payloadB = isBig ? new Uint8Array(CHUNK + 64).fill(2) : bytes("beta");
    const hashA = digest(payloadA), hashB = digest(payloadB);
    assets.set(hashA + ".pdf", payloadA);
    assets.set(hashB + ".pdf", payloadB);
    await s.put(INDEX, JSON.stringify({
      "a.pdf": { sha256: hashA, size: payloadA.length, asset: "library-0001/" + hashA + ".pdf" },
      "b.pdf": { sha256: hashB, size: payloadB.length, asset: "library-0001/" + hashB + ".pdf" },
    }));
    const baseHttp = s.http;
    let assetDownloadCalls = 0;
    s.http = async req => {
      if (/\/releases\/assets\/\d+$/.test(req.url)) {
        assetDownloadCalls++;
        if (is429) return respond(429, "rate limit secret");
        throw new Error("socket secret");
      }
      return baseHttp(req);
    };
    const d = await device(s);
    const dv = createAutoVault(d.files, new Map(), { mobile: false, canPublish: () => true });
    let now = 10_000;
    let res: LibraryStepResult | undefined;
    await d.manual.run(d.vault, "fake", "PC", () => {}, async () => false, {
      selection: { mode: "all", folders: [] }, vault: dv.vault, automatic: true, now: () => now,
      progress: () => {}, pending: () => {}, remove: async () => false,
      onResult: r => { res = r; },
    });
    expect(assetDownloadCalls).toBe(1);
    expect(res!.failed).toEqual([]);
    expect(res!.retrying).toBe(true);
    expect(res!.retryReason).toContain(is429 ? "GitHub HTTP 429" : "Could not reach GitHub");
    expect(res!.retryReason).not.toContain("ignored byte range");
    expect(res!.retryReason).not.toContain("secret");
    expect(res!.nextAt).toBe(now + 5000);
  }
});

test("F4: manual runSync + Scheduler keep outer status accurate across interleaved note outcomes", async () => {
  const makeFixture = (
    interleavedOutcomes: Outcome[],
    onRun?: (runNotes: () => Promise<Outcome>) => Promise<void>,
  ) => {
    const scheduler = new Scheduler(async () => "done");
    scheduler.foreground(true);
    scheduler.enable(true, "gen1");
    const run = vi.fn<Manual["run"]>(async (_vault, _key, _device, report, _approve, library, interleave) => {
      report({ status: "synced", skipped: [], approvals: [], conflicts: [] });
      scheduler.edit();
      await interleave?.(async () => {
        for (const o of interleavedOutcomes) {
          if (o.status === "retry" && o.conflicts.length) report(o);
        }
        const final = interleavedOutcomes.at(-1)!;
        report(final);
        return final;
      });
      await onRun?.(async () => interleavedOutcomes.at(-1)!);
      library?.onResult?.({ attention: [], failed: [], retrying: false, didWork: true, yielded: false });
    });
    const plugin = {
      scheduler,
      manual: { exclusive: (task: () => Promise<void>) => task(), run, expiry: { warning: () => undefined } },
      getSecret: () => "fake",
      autoEnabled: () => true,
      settings: { deviceName: "PC" },
      app: {
        loadLocalStorage: (slot: string) => slot.includes("library")
          ? { mode: "all", folders: [] }
          : { id: 1, generation: "gen1", name: "me/test" },
        vault: { configDir: ".obsidian", adapter: { getFullPath: () => "/tmp/vault" } },
      },
    } as unknown as VaultSyncPlugin;
    return { scheduler, plugin };
  };

  // 1. Interleaved pass fires onConflict (retry) then finishes synced -> no bogus libraryRetry or detail.
  {
    const { scheduler, plugin } = makeFixture([
      { status: "retry", skipped: [], approvals: [], conflicts: [{ path: "n.md", copy: "n-copy.md" }] },
      { status: "synced", skipped: [], approvals: [], conflicts: [] },
    ]);
    scheduler.edit();
    await scheduler.manual(() => runSync(plugin, false));
    const snap = scheduler.snapshot();
    expect(snap.detail).toBe("");
    expect(snap.libraryRetry).toBeUndefined();
    expect(snap.lastSuccess).toBeDefined();
    scheduler.stop();
  }

  // 2. Interleaved pass finishes with bulk approval -> Scheduler pauses and shows attention.
  {
    const { scheduler, plugin } = makeFixture([
      { status: "approval", skipped: [], conflicts: [], approvals: [{ direction: "push", head: "h", paths: ["a.md", "b.md"] }] },
    ]);
    scheduler.edit();
    await scheduler.manual(() => runSync(plugin, false));
    const snap = scheduler.snapshot();
    expect(snap.state).toBe("Needs attention");
    expect(snap.attention).toContain("Review bulk changes");
    expect(snap.lastSuccess).toBeUndefined();
    expect(snap.libraryRetry).toBeUndefined();
    scheduler.stop();
  }

  // 3. Interleaved pass finishes with retry/open -> unresolved lastRetry, no bogus libraryRetry.
  {
    const { scheduler, plugin } = makeFixture([
      { status: "retry", retryReason: "open", open: ["open.md"], skipped: [], approvals: [], conflicts: [] },
    ]);
    scheduler.edit();
    await scheduler.manual(() => runSync(plugin, false));
    const snap = scheduler.snapshot();
    expect(snap.detail).toBe("");
    expect(snap.lastRetry?.reason).toContain("open.md");
    expect(snap.lastRetry?.resolved).toBeUndefined();
    expect(snap.libraryRetry).toBeUndefined();
    scheduler.stop();
  }

  // 4. Interleaved pass finishes with held missing file -> attention names held file.
  {
    const { scheduler, plugin } = makeFixture([
      { status: "approval", skipped: [], conflicts: [], approvals: [{ direction: "rollback", head: "h", expected: "x", observed: null, paths: ["held.md"] }] },
    ]);
    scheduler.edit();
    await scheduler.manual(() => runSync(plugin, false));
    const snap = scheduler.snapshot();
    expect(snap.attention).toContain("Check missing files");
    expect(snap.attention).toContain("held.md");
    expect(snap.libraryRetry).toBeUndefined();
    scheduler.stop();
  }
});

test("F4: Manual.run clears checked ref when an interleaved note pass finishes non-synced", async () => {
  const { s, assets } = await libraryServer();
  const d = await device(s);
  // Seed 5 tracked notes (bulk guard applies at size >= 5) and library folder.
  for (let i = 1; i <= 5; i++) d.files.set(`n${i}.md`, bytes(`v${i}`));
  d.files.set("seed.pdf", bytes("seed"));
  const dv = createAutoVault(d.files, new Map([["seed.pdf", 1000]]), { mobile: false, canPublish: () => true });
  await d.manual.run(d.vault, "fake", "PC", () => {}, async () => true, {
    selection: { mode: "all", folders: [] }, vault: dv.vault,
    progress: () => {}, pending: () => {}, remove: async () => true,
  });

  const big = new Uint8Array(CHUNK + 64).fill(5);
  const bigHash = digest(big);
  const bigName = bigHash + ".pdf";
  assets.set(bigName, big);
  await s.put(INDEX, JSON.stringify({
    "big.pdf": { sha256: bigHash, size: big.length, asset: "library-0001/" + bigName },
  }));

  const reported: Outcome[] = [];
  let triggered = false;
  await d.manual.run(
    d.vault, "fake", "PC", o => reported.push(o), async () => false,
    {
      selection: { mode: "all", folders: [] }, vault: dv.vault,
      progress: () => {}, pending: () => {}, remove: async () => true,
    },
    async runNotes => {
      if (!triggered) {
        triggered = true;
        // Deleting 2 of 5 tracked notes (>20%) requires bulk-deletion approval (non-synced).
        d.files.delete("n1.md");
        d.files.delete("n2.md");
        const next = await runNotes();
        expect(next.status).toBe("approval");
        return "replan";
      }
      return "continue";
    },
  );
  expect(triggered).toBe(true);
  expect(reported.at(-1)?.status).toBe("approval");
  expect(await d.manual.unchanged("fake")).toBe(false);
});

test("automatic sync checks checkpoint after second and later files (not just the first)", async () => {
  const { s, index } = await libraryServer();
  let notePending = false;
  let patches = 0;
  const origHttp = s.http;
  s.http = async req => {
    const response = await origHttp(req);
    if (req.method === "PATCH") {
      patches++;
      if (patches === 2) notePending = true;
    }
    return response;
  };
  const d = await device(s);
  d.files.set("a.pdf", bytes("aaa"));
  d.files.set("b.pdf", bytes("bbb"));
  d.files.set("c.pdf", bytes("ccc"));
  const mtimes = new Map<string, number>([["a.pdf", 1000], ["b.pdf", 1000], ["c.pdf", 1000]]);
  const dv = createAutoVault(d.files, mtimes);
  let now = 10_000;
  let res: LibraryStepResult | undefined;

  const runAuto = () => d.manual.run(d.vault, "fake", "Tablet", () => {}, async () => false, {
    selection: { mode: "all", folders: [] }, vault: dv.vault, automatic: true, now: () => now,
    progress: () => {}, pending: () => {}, remove: async () => false,
    checkpoint: async () => notePending ? "stop" : "continue",
    onResult: r => { res = r; },
  });
  await runAuto();
  now += SETTLE_MS;

  // Yields right after b.pdf (2nd file), before c.pdf (3rd file)!
  await runAuto();
  expect(res!.yielded).toBe(true);
  expect(Object.keys(index()).sort()).toEqual(["a.pdf", "b.pdf"]);

  notePending = false;
  d.files.set("after-b.md", bytes("after second file"));
  await runAuto();
  expect(s.read("after-b.md")).toBe("after second file");
  expect(Object.keys(index()).sort()).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
  expect(res!.yielded).toBe(false);
});

const all: Selection = { mode: "all", folders: [] };

/** A device whose automatic and manual library runs share a clock. */
async function runner(s: Server, books: Record<string, string>, opts?: Parameters<typeof createAutoVault>[2]) {
  const d = await device(s);
  const mtimes = new Map<string, number>();
  for (const [path, text] of Object.entries(books)) {
    d.files.set(path, bytes(text));
    mtimes.set(path, 1000);
  }
  const v = createAutoVault(d.files, mtimes, opts);
  const clock = { now: 10_000 };
  let result!: LibraryStepResult;
  const auto = async (extra: Partial<Library> = {}) => {
    await d.manual.run(d.vault, "fake", "PC", () => {}, async () => false, {
      selection: all, vault: v.vault, automatic: true, now: () => clock.now,
      progress: () => {}, pending: () => {}, remove: async () => false,
      onResult: r => { result = r; }, ...extra,
    });
    return result;
  };
  const manual = (interleave?: Parameters<Manual["run"]>[6], extra: Partial<Library> = {}) =>
    d.manual.run(d.vault, "fake", "PC", () => {}, async () => true, {
      selection: all, vault: v.vault, now: () => clock.now,
      progress: () => {}, pending: () => {}, remove: async () => true, ...extra,
    }, interleave);
  return { ...d, ...v, manualSync: d.manual, noteVault: d.vault, libraryVault: v.vault, mtimes, clock, auto, manual };
}

test("a book or edit that arrives while a pass finishes is not taken for reconciled", async () => {
  const { s, index } = await libraryServer();
  const http = s.http;
  let arrived = false;
  s.http = async req => {
    const response = await http(req);
    // After the last file has been published.
    if (!arrived && req.method === "PATCH" && index()["b.pdf"]) {
      arrived = true;
      d.files.set("late.pdf", bytes("late"));
      d.files.set("a.pdf", bytes("alpha edited"));
      d.mtimes.set("late.pdf", 1000).set("a.pdf", 2000);
    }
    return response;
  };
  const d = await runner(s, { "a.pdf": "alpha", "b.pdf": "beta" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  await d.auto();
  expect(arrived).toBe(true);
  expect(index()["late.pdf"]).toBeUndefined();
  expect((await d.auto()).nextAt).toBe(d.clock.now + SETTLE_MS);
  d.clock.now += SETTLE_MS;
  await d.auto();
  expect(index()["late.pdf"].sha256).toBe(digest(bytes("late")));
  expect(index()["a.pdf"].sha256).toBe(digest(bytes("alpha edited")));
});

test("a modification time in the future has to pass before an automatic upload, and Sync now does not wait", async () => {
  const { s, index, count } = await libraryServer();
  const d = await runner(s, { "ahead.pdf": "ahead" });
  d.mtimes.set("ahead.pdf", 30_000);
  expect(await d.auto()).toMatchObject({ nextAt: 32_000, attention: ["ahead.pdf"] });
  for (const now of [12_000, 30_000, 31_999]) {
    d.clock.now = now;
    expect((await d.auto()).nextAt).toBe(32_000);
    expect(count()).toBe(0);
  }
  d.clock.now = 32_000;
  expect((await d.auto()).attention).toEqual([]);
  expect(index()["ahead.pdf"]).toBeDefined();

  d.files.set("next.pdf", bytes("next"));
  d.mtimes.set("next.pdf", 90_000);
  await d.manual();
  expect(index()["next.pdf"]).toBeDefined();
});

test("an indexed book with a missing asset does not hold back a healthy upload", async () => {
  const { s, index } = await libraryServer();
  const lost = digest(bytes("lost"));
  await putBytes(s, INDEX, bytes(JSON.stringify({
    "broken.pdf": { sha256: lost, size: 4, asset: "library-0001/" + lost + ".pdf" },
  })));
  const d = await runner(s, { "good.pdf": "good" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const result = await d.auto();
  expect(result.failed!.map(f => f.path)).toEqual(["broken.pdf"]);
  expect(Object.keys(index()).sort()).toEqual(["broken.pdf", "good.pdf"]);
});

test("a file's backoff starts when its transfer fails, however long that took", async () => {
  const { s } = await libraryServer();
  const http = s.http;
  let attempts = 0;
  s.http = async req => {
    if (req.method !== "POST" || !req.url.includes("/assets?")) return http(req);
    attempts++;
    d.clock.now += 10_000;
    return respond(413);
  };
  const d = await runner(s, { "slow.pdf": "slow" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect((await d.auto()).nextAt).toBe(d.clock.now + 5000);
  d.clock.now += 4999;
  await d.auto();
  expect(attempts).toBe(1);
  d.clock.now += 1;
  expect((await d.auto()).nextAt).toBe(d.clock.now + 10_000);
  expect(attempts).toBe(2);
});

test("Sync now makes way for notes while checking existing books, and checks each book once", async () => {
  const { s } = await libraryServer();
  const books = Object.fromEntries(["a", "b", "c", "d"].map(n => [n + ".pdf", "book " + n]));
  const d = await runner(s, books, { mobile: false });
  await d.manual();
  d.hashSpy.mockClear();
  let passes = 0;
  // Every check takes long enough for notes to be due again.
  await d.manual(async runNotes => {
    d.files.set("note.md", bytes("edit " + ++passes));
    await runNotes();
    expect(s.read("note.md")).toBe("edit " + passes);
    return "replan";
  });
  expect(passes).toBe(4);
  expect(d.hashSpy.mock.calls.map(([path]) => path).sort()).toEqual(Object.keys(books));
});

test("steady note edits neither starve automatic library checks nor wait for all of them", async () => {
  const { s, index } = await libraryServer();
  const books = Object.fromEntries(["a", "b", "c", "d"].map(n => [n + ".pdf", "book " + n]));
  const d = await runner(s, books, { mobile: false });
  await d.manual();
  d.files.set("z.pdf", bytes("new"));
  d.mtimes.set("z.pdf", 1000);
  d.hashSpy.mockClear();
  let passes = 0;
  while (!index()["z.pdf"]) {
    await d.auto({ checkpoint: async () => "stop" });
    d.clock.now += SETTLE_MS;
    expect(++passes).toBeLessThan(10);
  }
  expect(passes).toBeGreaterThan(4);
  expect(d.hashSpy).toHaveBeenCalledTimes(4);
});

test("a failed transfer makes way for notes before the next file", async () => {
  const { s, index } = await libraryServer();
  const http = s.http;
  s.http = async req => req.method === "POST" && req.url.includes(digest(bytes("bad"))) ? respond(413) : http(req);
  const d = await runner(s, { "bad.pdf": "bad", "good.pdf": "good" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect((await d.auto({ checkpoint: async () => "stop" })).yielded).toBe(true);
  expect(s.read(INDEX)).toBe("");
  await d.auto();
  expect(Object.keys(index())).toEqual(["good.pdf"]);
});

test("making way for notes does not ask again about a book that was reviewed or approved for removal", async () => {
  const { s, index } = await libraryServer();
  const d = await runner(s, { "gone.pdf": "gone", "held.pdf": "held", "ok.pdf": "ok" });
  await d.manual();
  const journal = new Journal(connection(d.app)!);
  const state = await journal.load();
  await journal.save({ ...state, libraryProtected: ["gone", "held"].map(n => [n + ".pdf", digest(bytes(n))]) });
  d.files.delete("gone.pdf");
  d.files.set("held.pdf", bytes("HELD"));
  const review = vi.fn(async (change: { path: string }) => change.path === "gone.pdf");
  const remove = vi.fn(async () => true);
  await d.manual(async runNotes => { await runNotes(); return "replan"; }, { review, remove });
  expect(review.mock.calls.map(([change]) => change.path)).toEqual(["held.pdf", "gone.pdf"]);
  // The book still held for review could be the other half of a move.
  expect(remove).not.toHaveBeenCalled();
  expect(index()["gone.pdf"]).toBeDefined();
});

/** runSync on a real scheduler, with the transfer under the test's control. */
function syncing(auto: boolean, run: Manual["run"]) {
  const storage = new Map<string, unknown>([
    ["forge-vault-sync:connection-v1", { id: 1, generation: "gen1", name: "me/test" }],
    ["forge-vault-sync:library:gen1", { mode: "chosen", folders: ["Old"] }],
  ]);
  const plugin = {
    manual: {
      exclusive: (task: () => Promise<void>) => task(), unchanged: async () => true, run,
      resetLibraryCache: () => {}, expiry: { warning: () => undefined },
    },
    getSecret: () => "fake", hasSecretStorage: () => false, autoEnabled: () => auto, setAuto: () => {},
    settings: { deviceName: "PC" },
    app: {
      loadLocalStorage: (k: string) => structuredClone(storage.get(k)),
      saveLocalStorage: (k: string, v: unknown) => { storage.set(k, structuredClone(v)); },
      vault: { configDir: ".obsidian", adapter: { getFullPath: () => "/tmp/vault" } },
    },
  } as unknown as VaultSyncPlugin;
  const scheduler = new Scheduler(poll => runSync(plugin, false, { poll }));
  Object.assign(plugin, { scheduler });
  scheduler.foreground(true);
  return { plugin, scheduler };
}
const synced: Outcome = { status: "synced", skipped: [], approvals: [], conflicts: [] };
const finished: LibraryStepResult = { attention: ["Old/x.pdf"], failed: [], retrying: false, didWork: true, yielded: false };

test.each(["automatic", "manual"] as const)("a selection changed during an %s library run stops it and gets its own pass", async kind => {
  vi.useFakeTimers();
  const { setup } = await import("../src/sync/ui");
  const selections: Selection[] = [];
  const signals: string[] = [];
  let release!: () => void;
  const { plugin, scheduler } = syncing(true, async (_v, _k, _d, report, _a, library, interleave) => {
    report(synced);
    selections.push(structuredClone(library!.selection));
    const signal = () => interleave ? interleave(async () => synced) : library!.checkpoint!();
    if (selections.length === 1) {
      signals.push(await signal());
      await new Promise<void>(resolve => { release = resolve; });
      signals.push(await signal());
    }
    // Even a run past its last checkpoint must not cancel the new pass.
    library!.onResult!(finished);
  });
  if (kind === "automatic") scheduler.enable(true, "gen1");
  else {
    scheduler.foreground(false);
    scheduler.enable(true, "gen1");
    void scheduler.manual(() => runSync(plugin, false));
    scheduler.foreground(true);
    scheduler.clearDue();
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(selections).toHaveLength(1);

  setup({ createEl: () => ({}), empty: () => {} } as unknown as HTMLElement, plugin);
  settingControls.find(c => c.name === "Chosen folders")!.onTextArea!("New");
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(signals).toEqual(["continue", "stop"]);
  expect(scheduler.snapshot().attention).toBe("");
  await vi.advanceTimersByTimeAsync(2000);
  expect(selections.map(x => x.folders)).toEqual([["Old"], ["New"]]);

  scheduler.stop();
});

test("turning the library off during a run discards that run's library status", async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const scheduler = new Scheduler(async () => {
    await new Promise<void>(resolve => { release = resolve; });
    return { schedule: "done", library: { attention: ["Old/x.pdf"], retryReason: "late", nextAt: Date.now() + 5000 } };
  });
  scheduler.foreground(true);
  scheduler.enable(true, "gen1");
  await vi.advanceTimersByTimeAsync(0);
  scheduler.clearLibrary();
  release();
  await vi.advanceTimersByTimeAsync(0);
  expect(scheduler.snapshot()).toMatchObject({ attention: "", libraryRetry: undefined, libraryNextRetry: undefined });
  scheduler.stop();
});

test("Sync now makes way for notes with automatic sync off", async () => {
  vi.useFakeTimers();
  const actions: string[] = [];
  const runNotes = vi.fn(async () => synced);
  const { plugin, scheduler } = syncing(false, async (_v, _k, _d, report, _a, library, interleave) => {
    report(synced);
    for (const wait of [19_999, 1, 19_999, 1]) {
      await vi.advanceTimersByTimeAsync(wait);
      actions.push(await interleave!(runNotes));
    }
    library!.onResult!(finished);
  });
  scheduler.enable(false, "gen1");
  await scheduler.manual(() => runSync(plugin, false));
  expect(actions).toEqual(["continue", "replan", "continue", "replan"]);
  expect(runNotes).toHaveBeenCalledTimes(2);
});

test("Sync now makes way for notes while automatic sync is paused", async () => {
  vi.useFakeTimers();
  const scheduler = new Scheduler(async () => "approval");
  scheduler.foreground(true);
  scheduler.enable(true, "gen1");
  await vi.advanceTimersByTimeAsync(0);
  expect(scheduler.snapshot().state).toBe("Needs attention");
  scheduler.edit();
  expect(scheduler.notesDue()).toBe(false);
  expect(scheduler.notesDue(undefined, true)).toBe(true);
  scheduler.stop();
  expect(scheduler.notesDue(undefined, true)).toBe(false);
});

test("a same-size edit after the listing settles again before it uploads", async () => {
  const { s, index, count } = await libraryServer();
  const d = await runner(s, { "a.pdf": "one" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const listed = d.vault.inventory.getMockImplementation()!;
  d.vault.inventory.mockImplementationOnce(async () => {
    const items = await listed();
    d.files.set("a.pdf", bytes("two"));
    d.mtimes.set("a.pdf", d.clock.now);
    return items;
  });
  expect((await d.auto()).nextAt).toBe(d.clock.now + SETTLE_MS);
  expect(count()).toBe(0);
  d.clock.now += SETTLE_MS;
  await d.auto();
  expect(index()["a.pdf"].sha256).toBe(digest(bytes("two")));
  expect(count()).toBe(1);
});

test.each(["Books", "books/other.md"])("a book blocked by %s downloads once nothing is in the way", async blocker => {
  const { s, assets } = await libraryServer();
  const seed = await runner(s, { "seed.pdf": "seed" });
  await seed.manual();
  const book = bytes("book"), hash = digest(book);
  assets.set(hash + ".pdf", book);
  await s.put(INDEX, JSON.stringify({ "Books/a.pdf": { sha256: hash, size: 4, asset: "library-0001/" + hash + ".pdf" } }));
  const d = await runner(s, {});
  // Only the library's own listing has the blocker, so notes neither sync nor track it.
  const listed = d.vault.inventory.getMockImplementation()!;
  let blocked = true;
  d.vault.inventory.mockImplementation(async () => [...await listed(),
    ...blocked ? [{ path: blocker, kind: "file" as const, size: 5, mtime: 1000 }] : []]);
  for (let pass = 0; pass < 2; pass++) expect((await d.auto()).attention).toEqual(["Books/a.pdf"]);
  blocked = false;
  expect((await d.auto()).attention).toEqual([]);
  expect(decode(d.files.get("Books/a.pdf"))).toBe("book");
});

test("a file name never decides whether a failure is global", async () => {
  const { s, index } = await libraryServer();
  const http = s.http;
  s.http = async req => req.method === "POST" && req.url.includes(digest(bytes("bad"))) ? respond(413) : http(req);
  const name = "a journal IndexedDB rate limit GitHub HTTP 403.pdf";
  const d = await runner(s, { [name]: "bad", "good.pdf": "good" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const result = await d.auto();
  expect(result.failed).toEqual([{ path: name, reason: expect.stringContaining("GitHub HTTP 413") }]);
  expect(Object.keys(index())).toEqual(["good.pdf"]);
});

test("upload failures that concern every file stay global", async () => {
  for (const status of [401, 403, 404, 429, 503, undefined]) {
    const { s } = await libraryServer();
    const http = s.http;
    let uploads = 0;
    s.http = async req => {
      if (req.method !== "POST" || !req.url.includes("/assets?")) return http(req);
      uploads++;
      if (status === undefined) throw new Error("offline");
      return respond(status);
    };
    const d = await runner(s, { "a.pdf": "a", "b.pdf": "b" });
    await d.auto();
    d.clock.now += SETTLE_MS;
    const result = await d.auto();
    expect(result).toMatchObject({ failed: [], retrying: true, nextAt: d.clock.now + 5000 });
    const tried = uploads;
    d.clock.now += 1000;
    await d.auto();
    expect(uploads).toBe(tried);
  }
});

test("a failed local read of an indexed book is tried again by itself", async () => {
  const { s } = await libraryServer();
  const d = await runner(s, { "a.pdf": "a", "b.pdf": "b" }, { mobile: false });
  await d.manual();
  const read = d.hashSpy.getMockImplementation()!;
  let locked = true;
  d.hashSpy.mockImplementation(async (path, size) => {
    if (locked && path === "a.pdf") throw new Error("EBUSY");
    return read(path, size);
  });
  expect(await d.auto()).toMatchObject({ attention: [], nextAt: d.clock.now + 5000,
    failed: [{ path: "a.pdf", reason: expect.stringContaining("Check file access") }] });
  locked = false;
  d.clock.now += 5000;
  expect(await d.auto()).toMatchObject({ attention: [], failed: [], retrying: false, nextAt: undefined });
});

test("an absence that can't be confirmed is tried again by itself", async () => {
  const { s } = await libraryServer();
  const d = await runner(s, { "a.pdf": "a" });
  await d.manual();
  const b = await runner(s, {});
  const absent = vi.spyOn(b.vault, "absent").mockResolvedValueOnce(false);
  expect(await b.auto()).toMatchObject({ nextAt: b.clock.now + 5000, failed: [{ path: "a.pdf" }] });
  b.clock.now += 5000;
  expect((await b.auto()).failed).toEqual([]);
  expect(absent).toHaveBeenCalled();
  expect(decode(b.files.get("a.pdf"))).toBe("a");
});

test("failed files stay listed while a later pass stops early or hits a global failure", async () => {
  const { s } = await libraryServer();
  const http = s.http;
  let offline = false;
  s.http = async req => {
    if (offline && req.url.includes("/releases")) return respond(503);
    return req.method === "POST" && req.url.includes(digest(bytes("bad"))) ? respond(413) : http(req);
  };
  const d = await runner(s, { "bad.pdf": "bad" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const failed = [{ path: "bad.pdf", reason: expect.stringContaining("HTTP 413") }];
  expect((await d.auto({ checkpoint: async () => "stop" }))).toMatchObject({ yielded: true, failed });
  d.files.set("next.pdf", bytes("next"));
  d.mtimes.set("next.pdf", 1000);
  await d.auto();
  d.clock.now += SETTLE_MS;
  offline = true;
  expect(await d.auto()).toMatchObject({ retryReason: expect.stringContaining("503"), failed });
});

test("runSync passes every waiting and failed library file on to the status", async () => {
  const attention = ["a", "b", "c", "d"].map(n => n + ".pdf");
  const failed = ["w", "x"].map(n => ({ path: n + ".pdf", reason: "Reason " + n }));
  const { plugin, scheduler } = syncing(true, async (_v, _k, _d, report, _a, library) => {
    report(synced);
    library!.onResult!({ ...finished, attention, failed, retrying: true, retryReason: "Reason w" });
  });
  await scheduler.manual(() => runSync(plugin, false, { poll: false }));
  expect(scheduler.snapshot()).toMatchObject({ libraryPaths: attention, libraryFailures: failed });
  scheduler.stop();
});

test.each([429, 503])("a push GitHub answers with %i is sent once, reported and tried again after the backoff", async status => {
  const { s, index, count } = await libraryServer();
  const http = s.http;
  let refuse = true, pushes = 0;
  s.http = async req => {
    if (req.method !== "PATCH") return http(req);
    pushes++;
    return refuse ? respond(status) : http(req);
  };
  const d = await runner(s, { "a.pdf": "alpha" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const failed = await d.auto();
  expect(pushes).toBe(1);
  expect(failed).toMatchObject({ retrying: true, nextAt: d.clock.now + 5000 });
  expect(failed.retryReason).toContain("GitHub HTTP " + status);
  await d.auto();
  expect(pushes).toBe(1);
  refuse = false;
  d.clock.now += 5000;
  await d.auto();
  expect(pushes).toBe(2);
  expect(Object.keys(index())).toEqual(["a.pdf"]);
  // The file itself was uploaded only once.
  expect(count()).toBe(1);
});

test("a book left undecided in Sync now stays in the library status", async () => {
  const { s, index } = await libraryServer();
  const d = await runner(s, { "gone.pdf": "gone", "held.pdf": "held", "ok.pdf": "ok" });
  await d.manual();
  let result!: LibraryStepResult;
  const onResult = (r: LibraryStepResult) => { result = r; };
  d.files.delete("gone.pdf");
  await d.manual(undefined, { onResult, remove: async () => false });
  expect(result.attention).toEqual(["gone.pdf"]);
  expect(index()["gone.pdf"]).toBeDefined();

  const journal = new Journal(connection(d.app)!);
  await journal.save({ ...await journal.load(), libraryProtected: [["held.pdf", digest(bytes("held"))]] });
  d.files.set("held.pdf", bytes("HELD"));
  await d.manual(undefined, { onResult, review: async () => false });
  expect(result.attention!.sort()).toEqual(["gone.pdf", "held.pdf"]);
});

test("a library pass that ends early does not clear what waits for the owner", async () => {
  const { s } = await libraryServer();
  const d = await runner(s, { "a.pdf": "alpha", "b.pdf": "beta" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const early = await d.auto({ checkpoint: async () => "stop" });
  expect(early.yielded).toBe(true);
  // An offline pass can't tell either.
  const failed = await d.auto({ checkpoint: async () => { throw new SyncError("Could not reach GitHub."); } });
  expect(failed.retrying).toBe(true);

  vi.useFakeTimers();
  const reports = [{ attention: ["gone.pdf"] }, { attention: early.attention }, { attention: failed.attention }];
  const scheduler = new Scheduler(async () => ({ schedule: "done", library: reports.shift() }));
  scheduler.foreground(true);
  scheduler.enable(true, "gen1");
  await vi.advanceTimersByTimeAsync(0);
  for (let pass = 0; pass < 2; pass++) {
    scheduler.edit();
    await vi.advanceTimersByTimeAsync(2000);
  }
  expect(reports).toEqual([]);
  expect(scheduler.snapshot().libraryPaths).toEqual(["gone.pdf"]);
  scheduler.stop();
});

test.each(["an edit", "focus"] as const)("a note pass from %s while folders are being typed leaves the library alone", async wake => {
  vi.useFakeTimers();
  const { setup } = await import("../src/sync/ui");
  const passes: (string[] | undefined)[] = [];
  const { plugin, scheduler } = syncing(true, async (_v, _k, _d, report, _a, library) => {
    report(synced);
    passes.push(library && [...library.selection.folders]);
    library?.onResult!(finished);
  });
  scheduler.enable(true, "gen1");
  await vi.advanceTimersByTimeAsync(0);
  expect(passes).toEqual([["Old"]]);

  setup({ createEl: () => ({}), empty: () => {} } as unknown as HTMLElement, plugin);
  const type = settingControls.find(c => c.name === "Chosen folders")!.onTextArea!;
  if (wake === "an edit") {
    scheduler.edit();
    await vi.advanceTimersByTimeAsync(1000);
  }
  type("Books");
  if (wake === "focus") {
    scheduler.foreground(false);
    scheduler.foreground(true);
  }
  await vi.advanceTimersByTimeAsync(1000);
  expect(passes).toEqual([["Old"], undefined]);
  type("Books/Work");
  await vi.advanceTimersByTimeAsync(1999);
  expect(passes).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(passes).toEqual([["Old"], undefined, ["Books/Work"]]);
  scheduler.stop();
});

test.each(["HTTP 503", "a lost answer", "HTTP 503 and a leftover starter"])("an automatic upload that ends in %s is sent once per backoff", async fault => {
  const { s, index } = await libraryServer();
  const http = s.http;
  let failing = true, uploads = 0, releases = 1;
  s.http = async req => {
    const url = new URL(req.url), starter = fault.includes("starter") && uploads > 0;
    if (url.hostname === "uploads.github.com") {
      uploads++;
      if (failing && fault === "a lost answer") throw new Error("lost");
      if (failing) return respond(503);
      return http({ ...req, url: req.url.replace("/2/assets", "/1/assets") });
    }
    if (starter && url.pathname.endsWith("/releases")) {
      if (req.method === "POST") releases++;
      return respond(200, [1, 2].slice(0, releases).map(id => ({ id, tag_name: "library-000" + id, draft: false })));
    }
    if (starter && url.pathname.endsWith("/1/assets")) return respond(200, [{ id: 99, name: digest(bytes("alpha")) + ".pdf", state: "starter", size: 0 }]);
    if (starter && url.pathname.endsWith("/2/assets")) return http({ ...req, url: req.url.replace("/2/assets", "/1/assets") });
    return http(req);
  };
  const d = await runner(s, { "a.pdf": "alpha" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect(await d.auto()).toMatchObject({ retrying: true, nextAt: d.clock.now + 5000 });
  expect(uploads).toBe(1);
  d.clock.now += 5000;
  await d.auto();
  expect(uploads).toBe(2);
  failing = false;
  d.clock.now += 10_000;
  await d.auto();
  expect(uploads).toBe(3);
  expect(Object.keys(index())).toEqual(["a.pdf"]);
});

test("an automatic run does not repeat a release creation GitHub fails", async () => {
  const { s } = await libraryServer();
  const http = s.http;
  let creations = 0;
  s.http = async req => {
    if (req.method !== "POST" || !req.url.endsWith("/releases")) return http(req);
    creations++;
    return respond(503);
  };
  const d = await runner(s, { "a.pdf": "alpha" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect((await d.auto()).retryReason).toContain("HTTP 503");
  expect(creations).toBe(1);
});

/** Counts release creations and answers them with `status` until told otherwise. */
function refuseReleases(s: Server, status: number) {
  const http = s.http, state = { refuse: true, creations: 0 };
  s.http = async req => {
    if (req.method !== "POST" || !req.url.endsWith("/releases")) return http(req);
    state.creations++;
    return state.refuse ? respond(status) : http(req);
  };
  return state;
}

test.each([422, 503])("a release GitHub refuses with %i is asked for once per backoff, for all books that need it", async status => {
  const { s, index } = await libraryServer();
  const releases = refuseReleases(s, status);
  const d = await runner(s, { "a.pdf": "a", "b.pdf": "b", "c.pdf": "c" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const reason = "Library release creation unconfirmed. GitHub HTTP " + status;
  const listed = ["a.pdf", "b.pdf", "c.pdf"].map(path => ({ path, reason: expect.stringContaining(reason) }));
  // Reading the books takes longer than the first wait, which doesn't allow another request in this pass.
  const read = d.readSpy.getMockImplementation()!;
  d.readSpy.mockImplementation(async (path, size) => { d.clock.now += 6000; return read(path, size); });
  const first = await d.auto();
  expect(releases.creations).toBe(1);
  expect(first).toMatchObject({ retrying: true, failed: listed, retryReason: expect.stringContaining(reason) });
  expect(first.nextAt).toBeDefined();
  d.readSpy.mockImplementation(read);

  // The wait doubles, and only one book is read to find out.
  d.clock.now += 5000;
  d.readSpy.mockClear();
  expect(await d.auto()).toMatchObject({ failed: listed, nextAt: d.clock.now + 10_000 });
  expect(releases.creations).toBe(2);
  expect(d.readSpy).toHaveBeenCalledTimes(1);

  // A book that arrives meanwhile waits for the same moment.
  d.files.set("d.pdf", bytes("d"));
  d.mtimes.set("d.pdf", 1000);
  const until = d.clock.now + 10_000;
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect(await d.auto()).toMatchObject({ failed: [...listed, { path: "d.pdf" }], nextAt: until });
  expect(releases.creations).toBe(2);

  releases.refuse = false;
  d.clock.now = until;
  expect(await d.auto()).toMatchObject({ failed: [], retrying: false });
  expect(releases.creations).toBe(3);
  expect(Object.keys(index()).sort()).toEqual(["a.pdf", "b.pdf", "c.pdf", "d.pdf"]);
});

const same = ["a.pdf", "b.pdf", "c.pdf"];

test("an upload GitHub refuses is sent once per backoff, for all books with that content", async () => {
  const { s, index, count } = await libraryServer();
  const http = s.http;
  let refuse = true, uploads = 0;
  s.http = async req => {
    if (req.method !== "POST" || !req.url.includes(digest(bytes("same")))) return http(req);
    uploads++;
    return refuse ? respond(422) : http(req);
  };
  const d = await runner(s, { "a.pdf": "same", "b.pdf": "same", "c.pdf": "same", "other.pdf": "other" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  // It says why, without naming the book that happened to ask.
  const reason = expect.stringMatching(/^Library upload unconfirmed\. GitHub HTTP 422/);
  const failed = same.map(path => ({ path, reason }));
  // Reading the books takes longer than the first wait, which doesn't allow another request in this pass.
  const read = d.readSpy.getMockImplementation()!;
  d.readSpy.mockImplementation(async (path, size) => { d.clock.now += 6000; return read(path, size); });
  expect(await d.auto()).toMatchObject({ failed, retrying: true });
  d.readSpy.mockImplementation(read);
  expect(uploads).toBe(1);
  expect(Object.keys(index())).toEqual(["other.pdf"]);

  d.clock.now += 5000;
  d.readSpy.mockClear();
  expect(await d.auto()).toMatchObject({ failed, nextAt: d.clock.now + 10_000 });
  expect(uploads).toBe(2);
  expect(d.readSpy).toHaveBeenCalledTimes(1);

  refuse = false;
  d.clock.now += 10_000;
  expect(await d.auto()).toMatchObject({ failed: [], retrying: false });
  expect(uploads).toBe(3);
  expect(count()).toBe(2);
  expect(Object.keys(index()).sort()).toEqual([...same, "other.pdf"]);
});

test("a refused upload that leaves its name taken asks for no new release for its duplicates", async () => {
  const { s } = await libraryServer();
  await (await runner(s, { "z.pdf": "z" })).manual();
  const http = s.http;
  let uploads = 0, creations = 0;
  s.http = async req => {
    if (req.method === "POST" && req.url.endsWith("/releases")) { creations++; return respond(422); }
    if (req.method === "POST" && req.url.includes("/assets?")) { uploads++; return respond(422); }
    const answer = await http(req);
    if (!uploads || !new URL(req.url).pathname.endsWith("/1/assets")) return answer;
    return respond(200, [...JSON.parse(answer.text) as object[],
      { id: 90, name: digest(bytes("same")) + ".pdf", state: "starter", size: 0 }]);
  };
  const d = await runner(s, { "a.pdf": "same", "b.pdf": "same", "c.pdf": "same" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect((await d.auto()).failed!.map(f => f.path)).toEqual(same);
  expect([uploads, creations]).toEqual([1, 0]);
});

test.each([
  ["mobile", { mobile: true }],
  ["desktop", { mobile: false, canPublish: () => true }],
] as const)("a download GitHub refuses is asked for once per backoff, for all books with that content (%s)", async (_name, opts) => {
  const { s, assets } = await libraryServer();
  await (await runner(s, { "a.pdf": "same", "b.pdf": "same", "c.pdf": "same", "other.pdf": "other" })).manual();
  const http = s.http, wanted = String([...assets.keys()].indexOf(digest(bytes("same")) + ".pdf") + 1);
  let refuse = true, asked = 0;
  s.http = async req => {
    if (!req.url.endsWith("/releases/assets/" + wanted)) return http(req);
    asked++;
    return refuse ? respond(404) : http(req);
  };
  const d = await runner(s, {}, opts);
  const failed = same.map(path => ({ path, reason: expect.stringContaining("GitHub HTTP 404") }));
  expect(await d.auto()).toMatchObject({ failed, retrying: true, nextAt: d.clock.now + 5000 });
  expect(asked).toBe(1);
  expect([...d.files.keys()].filter(f => f.endsWith(".pdf"))).toEqual(["other.pdf"]);

  d.clock.now += 5000;
  expect(await d.auto()).toMatchObject({ failed, nextAt: d.clock.now + 10_000 });
  expect(asked).toBe(2);

  // One successful retry ends the wait for all. Each path then fetches its own copy.
  refuse = false;
  d.clock.now += 10_000;
  expect(await d.auto()).toMatchObject({ failed: [], retrying: false });
  for (const path of same) expect(decode(d.files.get(path))).toBe("same");
});

test("Sync now and a change of selection don't wait for a refused asset, and a local failure isn't shared", async () => {
  const { s } = await libraryServer();
  await (await runner(s, { "a.pdf": "same", "b.pdf": "same" })).manual();
  const http = s.http;
  let refuse = true, asked = 0;
  s.http = async req => {
    if (!req.url.includes("/releases/assets/")) return http(req);
    asked++;
    return refuse ? respond(404) : http(req);
  };
  const d = await runner(s, {});
  await d.auto();
  expect(asked).toBe(1);
  await d.auto({ selection: { mode: "chosen", folders: ["Books"] } });
  await d.auto();
  expect(asked).toBe(2);
  await expect(d.manual()).rejects.toThrow("GitHub HTTP 404");
  expect(asked).toBe(3);

  refuse = false;
  const create = d.libraryVault.createLibrary;
  d.libraryVault.createLibrary = async (path, data) => {
    if (path === "a.pdf") throw new Error("disk");
    return create(path, data);
  };
  expect((await d.auto()).failed!.map(f => f.path)).toEqual(["a.pdf"]);
  expect(decode(d.files.get("b.pdf"))).toBe("same");
});

test.each([422, 503])("books that need no new release sync after one is refused with %i", async status => {
  const { s, index } = await libraryServer();
  await (await runner(s, { "z.pdf": "z" })).manual();
  // Failed uploads hold these two names in the release, so each needs the next one.
  const http = s.http;
  s.http = async req => {
    const answer = await http(req);
    if (req.method === "POST" || !new URL(req.url).pathname.endsWith("/1/assets")) return answer;
    return respond(200, [...JSON.parse(answer.text) as object[], ...["a", "b"].map((text, i) =>
      ({ id: 90 + i, name: digest(bytes(text)) + ".pdf", state: "starter", size: 0 }))]);
  };
  const releases = refuseReleases(s, status);
  const d = await runner(s, { "a.pdf": "a", "b.pdf": "b", "c.pdf": "c" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect((await d.auto()).failed!.map(f => f.path)).toEqual(["a.pdf", "b.pdf"]);
  expect(releases.creations).toBe(1);
  expect(Object.keys(index()).sort()).toEqual(["c.pdf", "z.pdf"]);
  expect(decode(d.files.get("z.pdf"))).toBe("z");
});

test("a refused release makes way for notes, and the pass after them does not ask for it again", async () => {
  const { s } = await libraryServer();
  const releases = refuseReleases(s, 422);
  const d = await runner(s, { "a.pdf": "a", "b.pdf": "b", "c.pdf": "c" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  for (const failed of [["a.pdf"], ["a.pdf", "b.pdf"], ["a.pdf", "b.pdf", "c.pdf"]]) {
    const result = await d.auto({ checkpoint: async () => "stop" });
    expect(result.yielded).toBe(true);
    expect(result.failed!.map(f => f.path)).toEqual(failed);
  }
  expect(releases.creations).toBe(1);
  // Sync now, focus and a network change allow an immediate try.
  d.manualSync.clearLibraryBackoff();
  await d.auto();
  expect(releases.creations).toBe(2);
});

test("a device store that can't be opened ends the pass instead of failing each download", async () => {
  const { s } = await libraryServer();
  await (await runner(s, { "a.pdf": "a", "b.pdf": "b" })).manual();
  const d = await runner(s, {});
  const open = indexedDB.open.bind(indexedDB);
  let tries = 0;
  const spy = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
    if (name !== "forge-vault-sync-ranges") return open(name, version);
    tries++;
    const request = { error: new DOMException("full", "QuotaExceededError") } as unknown as IDBOpenDBRequest;
    queueMicrotask(() => request.onerror!(new Event("error")));
    return request;
  });
  try {
    expect(await d.auto()).toMatchObject({ failed: [], retrying: true, nextAt: d.clock.now + 5000,
      retryReason: "Cannot open library ranges. Check device storage and retry." });
  } finally { spy.mockRestore(); }
  expect(tries).toBe(1);
});

test("the idle scan that settles a note starts no library work", async () => {
  const { s } = await libraryServer();
  await s.put("n.md", "from GitHub");
  const d = await runner(s, { "a.pdf": "alpha" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  await d.auto();
  await d.auto();
  const effects = async () => (await new Journal(connection(d.app)!).load()).effects ?? [];
  expect(await effects()).not.toEqual([]);
  expect(await d.manualSync.unchanged("fake")).toBe(true);
  const wall = Date.now.bind(Date), up = performance.now.bind(performance);
  const spies = [vi.spyOn(Date, "now").mockImplementation(() => wall() + SETTLED_AFTER),
    vi.spyOn(performance, "now").mockImplementation(() => up() + SETTLED_AFTER)];
  try {
    expect(await d.manualSync.unchanged("fake")).toBe(false);
    const http = s.http, asked: string[] = [];
    s.http = async req => {
      if (req.url.includes("/releases")) asked.push(req.url);
      return http(req);
    };
    d.readSpy.mockClear();
    d.hashSpy.mockClear();
    expect(await d.auto()).toMatchObject({ didWork: false, retrying: false });
    expect(await effects()).toEqual([]);
    expect(asked).toEqual([]);
    expect(d.readSpy).not.toHaveBeenCalled();
    expect(d.hashSpy).not.toHaveBeenCalled();
    expect(await d.manualSync.unchanged("fake")).toBe(true);
  } finally { for (const spy of spies) spy.mockRestore(); }
});

test("a book edited here but removed on main waits for Sync now, which uploads the edit", async () => {
  const { s, index, count } = await libraryServer();
  const d = await runner(s, { "a.pdf": "alpha", "b.pdf": "beta" });
  await d.manual();
  const { "b.pdf": kept } = index();
  await s.put(INDEX, JSON.stringify({ "b.pdf": kept }));
  d.files.set("a.pdf", bytes("edited"));
  d.files.set("b.pdf", bytes("beta edited"));
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect((await d.auto()).attention).toEqual(["a.pdf"]);
  // An ordinary edit still uploads by itself.
  expect(index()).toEqual({ "b.pdf": expect.objectContaining({ sha256: digest(bytes("beta edited")) }) });
  expect((await d.auto()).attention).toEqual(["a.pdf"]);
  expect(count()).toBe(3);
  await d.manual();
  expect(index()["a.pdf"].sha256).toBe(digest(bytes("edited")));
  expect((await d.auto()).attention).toEqual([]);
});

test("a book deleted right after its automatic download is named for Sync now", async () => {
  const { s } = await libraryServer();
  await (await runner(s, { "a.pdf": "alpha" })).manual();
  const d = await runner(s, {});
  expect((await d.auto()).attention).toEqual([]);
  expect(decode(d.files.get("a.pdf"))).toBe("alpha");
  d.files.delete("a.pdf");
  expect((await d.auto()).attention).toEqual(["a.pdf"]);
  expect((await d.auto()).attention).toEqual(["a.pdf"]);
});

test("a journal that fails right after a push keeps the intent, so a later removal on main is not undone", async () => {
  const { s, index, count } = await libraryServer();
  const d = await runner(s, { "a.pdf": "alpha" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const save = Journal.prototype.save;
  const spy = vi.spyOn(Journal.prototype, "save").mockImplementation(async function (this: Journal, state) {
    if (state.noteHead === s.head && s.read(INDEX)) {
      spy.mockRestore();
      throw new DOMException("quota", "AbortError");
    }
    return save.call(this, state);
  });
  const failed = await d.auto();
  expect(failed).toMatchObject({ failed: [], retrying: true, nextAt: d.clock.now + 5000,
    retryReason: "Could not save the device journal. Check device storage." });
  expect(index()["a.pdf"]).toBeDefined();
  const journal = new Journal(connection(d.app)!);
  expect((await journal.load()).libraryPushes).toHaveLength(1);

  await s.put(INDEX, "{}");
  d.clock.now += 5000;
  expect((await d.auto()).attention).toEqual(["a.pdf"]);
  expect(index()).toEqual({});
  expect((await journal.load()).libraryPushes).toBeUndefined();
  expect(count()).toBe(1);
});

test("an error after a push was recorded does not forget the upload", async () => {
  const { s, index } = await libraryServer();
  const http = s.http;
  let gone = false;
  s.http = async req => {
    if (gone && req.url.includes("/git/ref/")) { gone = false; return respond(404); }
    const response = await http(req);
    if (req.method === "PATCH") gone = Boolean(s.read(INDEX));
    return response;
  };
  const d = await runner(s, { "a.pdf": "alpha" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect((await d.auto()).retryReason).toContain("GitHub HTTP 404");
  await s.put(INDEX, "{}");
  d.clock.now += 5000;
  expect((await d.auto()).attention).toEqual(["a.pdf"]);
  expect(index()).toEqual({});
});

test("an error after a finished download does not forget the download", async () => {
  const { s, index } = await libraryServer();
  await (await runner(s, { "a.pdf": "alpha" })).manual();
  const d = await runner(s, {}, { mobile: false, canPublish: () => true });
  const clear = vi.spyOn(Chunks.prototype, "clear").mockRejectedValueOnce(new Error("storage"));
  expect((await d.auto()).failed!.map(f => f.path)).toEqual(["a.pdf"]);
  clear.mockRestore();
  await s.put(INDEX, "{}");
  d.clock.now += 5000;
  expect((await d.auto()).attention).toEqual(["a.pdf"]);
  d.clock.now += SETTLE_MS;
  await d.auto();
  expect(index()).toEqual({});
});

test.each([409, 422])("a push refused with %i while main stands still is sent once, for all files, with its reason", async status => {
  const { s, index } = await libraryServer();
  const http = s.http;
  let refuse = true, pushes = 0;
  s.http = async req => {
    if (req.method !== "PATCH") return http(req);
    pushes++;
    return refuse ? respond(status) : http(req);
  };
  const d = await runner(s, { "a.pdf": "alpha", "b.pdf": "beta" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  const failed = await d.auto();
  expect(pushes).toBe(1);
  expect(failed).toMatchObject({ failed: [], retrying: true, nextAt: d.clock.now + 5000 });
  expect(failed.retryReason).toContain("GitHub HTTP " + status + ". GitHub refused to update main");
  expect((await new Journal(connection(d.app)!).load()).libraryPushes).toBeUndefined();
  await expect(d.manual()).rejects.toThrow("GitHub HTTP " + status);
  expect(pushes).toBe(2);
  refuse = false;
  await d.auto();
  d.clock.now += SETTLE_MS;
  await d.auto();
  expect(Object.keys(index()).sort()).toEqual(["a.pdf", "b.pdf"]);
});

test("a push refused because main moved is replanned at once", async () => {
  const { s, index, count } = await libraryServer();
  const d = await runner(s, { "a.pdf": "alpha" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  s.refused = true;
  expect((await d.auto()).retrying).toBe(false);
  expect(Object.keys(index())).toEqual(["a.pdf"]);
  expect(count()).toBe(1);
});

test("a listing GitHub fails is asked for once, not once per file", async () => {
  const { s } = await libraryServer();
  const http = s.http;
  let listings = 0;
  s.http = async req => {
    if (!req.url.includes("/releases")) return http(req);
    listings++;
    return respond(404);
  };
  const d = await runner(s, { "a.pdf": "alpha", "b.pdf": "beta" });
  await d.auto();
  d.clock.now += SETTLE_MS;
  expect((await d.auto()).retryReason).toContain("GitHub HTTP 404");
  expect(listings).toBe(1);
});

test("the pass after Sync now does not go back to what was known before it", async () => {
  const { s } = await libraryServer();
  const d = await runner(s, { "a.pdf": "alpha", "gone.pdf": "gone" });
  await d.manual();
  await d.auto();
  await d.auto();
  // An edit that keeps size and time is seen only by a full check.
  d.files.set("a.pdf", bytes("ALPHA"));
  const { "gone.pdf": gone } = JSON.parse(s.read(INDEX)) as Record<string, RecordEntry>;
  await s.put(INDEX, JSON.stringify({ "gone.pdf": gone }));
  await d.auto();
  d.files.set("a.pdf", bytes("alpha"));
  let manual!: LibraryStepResult;
  await d.manual(undefined, { onResult: r => { manual = r; } });
  expect(manual.attention).toEqual(["a.pdf"]);
  d.vault.localHash.mockClear();
  d.readSpy.mockClear();
  expect((await d.auto()).attention).toEqual(["a.pdf"]);
  expect(d.readSpy).toHaveBeenCalled();
});

/** runSync, the scheduler and Manual.run as in production, on a vault under the test's control. */
async function production(s: Server, books: Record<string, string>, automatic: boolean) {
  const d = await runner(s, books, { mobile: false, canPublish: () => true });
  const results: LibraryStepResult[] = [];
  const wired = syncing(automatic, (_v, _k, _d, report, approve, library, interleave) =>
    d.manualSync.run(d.noteVault, "fake", "PC", report, approve, library && { ...library, vault: d.libraryVault,
      onResult: r => { results.push(r); library.onResult!(r); } }, interleave));
  const run = async () => {
    const { runSync } = await import("../src/sync/ui");
    return automatic ? runSync(wired.plugin, false, { poll: false }) : runSync(wired.plugin, false);
  };
  const choose = (selection: Selection) => wired.plugin.app.saveLocalStorage("forge-vault-sync:library:gen1", selection);
  choose(all);
  wired.scheduler.enable(automatic, "gen1");
  return { ...d, ...wired, run, choose, results };
}

for (const automatic of [true, false]) {
  const kind = automatic ? "an automatic run" : "Sync now";
  test.each([
    ["the notes sync", (url: string) => url.includes("/git/ref/"), 0],
    ["the release listing", (url: string) => url.includes("/releases?"), 0],
    ["the transfer", (url: string) => url.includes("/releases/assets/"), 1],
  ] as const)(kind + " places nothing for a selection dropped during %s", async (_name, when, ranges) => {
    const { s } = await libraryServer();
    await (await runner(s, { "a.pdf": "alpha", "b.pdf": "beta" })).manual();
    const http = s.http;
    const requests: string[] = [];
    let armed = false, chosen = false;
    s.http = async req => {
      if (armed && !chosen && when(req.url)) { chosen = true; p.choose({ mode: "none", folders: [] }); }
      if (req.headers?.Range) requests.push(req.url);
      return http(req);
    };
    const p = await production(s, {}, automatic);
    armed = true;
    await p.run();
    expect(chosen).toBe(true);
    expect(requests).toHaveLength(ranges);
    expect([...p.files.keys()].filter(f => f.endsWith(".pdf"))).toEqual([]);
    expect(p.results.at(-1)).toMatchObject({ yielded: true });
    p.scheduler.stop();
  });
}

test("a selection dropped during an upload is not published, and leaves no intent behind", async () => {
  const { s, count } = await libraryServer();
  const http = s.http;
  s.http = async req => {
    if (req.url.includes("uploads.github.com")) p.choose({ mode: "none", folders: [] });
    return http(req);
  };
  const p = await production(s, { "a.pdf": "alpha" }, false);
  await p.run();
  expect(count()).toBe(1);
  expect(s.read(INDEX)).toBe("");
  expect((await new Journal(connection(p.app)!).load()).libraryPushes).toBeUndefined();
  p.scheduler.stop();
});

test.each([
  ["the release listing", (url: string, method?: string) => method !== "POST" && url.includes("/releases?")],
  ["the creation of its release", (url: string, method?: string) => method === "POST" && url.endsWith("/releases")],
] as const)("a selection dropped during %s uploads nothing", async (_name, when) => {
  const { s, count } = await libraryServer();
  const http = s.http;
  let dropped = false;
  s.http = async req => {
    if (!dropped && when(req.url, req.method)) { dropped = true; p.choose({ mode: "none", folders: [] }); }
    return http(req);
  };
  const p = await production(s, { "a.pdf": "alpha" }, false);
  await p.run();
  expect(dropped).toBe(true);
  expect(count()).toBe(0);
  expect(s.read(INDEX)).toBe("");
  expect(p.results.at(-1)).toMatchObject({ yielded: true });
  p.scheduler.stop();
});

test.each([
  ["the selection is dropped", true, (p: Awaited<ReturnType<typeof production>>) => p.choose({ mode: "none", folders: [] })],
  ["automatic sync is turned off", true, (p: Awaited<ReturnType<typeof production>>) => p.scheduler.enable(false, "gen1")],
  ["the selection is dropped", false, (p: Awaited<ReturnType<typeof production>>) => p.choose({ mode: "none", folders: [] })],
] as const)("an index is not published when %s during the last request before it (automatic: %s)", async (_name, automatic, change) => {
  // The scheduler's own runs stay out of the way.
  vi.useFakeTimers({ now: 1_000_000, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const { s, count } = await libraryServer();
  const http = s.http;
  let checks = 0, patches = 0;
  s.http = async req => {
    const { pathname } = new URL(req.url);
    if (req.method === "PATCH") patches++;
    // After the upload, one identity check precedes the commit and one the update of main.
    if (count() && /^\/repos\/[^/]+\/[^/]+$/.test(pathname) && ++checks === 2) change(p);
    return http(req);
  };
  const p = await production(s, { "a.pdf": "alpha" }, automatic);
  await p.run();
  if (automatic) {
    expect(count()).toBe(0);
    vi.setSystemTime(1_000_000 + SETTLE_MS);
    await p.run();
  }
  expect(checks).toBe(2);
  expect(patches).toBe(0);
  expect(s.read(INDEX)).toBe("");
  expect((await new Journal(connection(p.app)!).load()).libraryPushes).toBeUndefined();
  p.scheduler.stop();
});

test("a run cancelled while a desktop download's intent is saved places nothing and drops the intent", async () => {
  const { s } = await libraryServer();
  await (await runner(s, { "a.pdf": "alpha" })).manual();
  const d = await runner(s, {}, { mobile: false, canPublish: () => true });
  const save = Journal.prototype.save;
  let dropped = false;
  const spy = vi.spyOn(Journal.prototype, "save").mockImplementation(async function (this: Journal, state) {
    await save.call(this, state);
    if (state.libraryWrites?.length) dropped = true;
  });
  try {
    expect(await d.auto({ cancelled: () => dropped })).toMatchObject({ yielded: true });
  } finally { spy.mockRestore(); }
  expect(dropped).toBe(true);
  expect(d.files.has("a.pdf")).toBe(false);
  const state = await new Journal(connection(d.app)!).load();
  expect(state.libraryWrites ?? []).toEqual([]);
  expect(state.libraryProtected ?? []).toEqual([]);
  await d.auto();
  expect(decode(d.files.get("a.pdf")!)).toBe("alpha");
});

const names = ["a.pdf", "b.pdf", "c.pdf", "d.pdf"];

test("same-size edits make way for notes after each check, and none is checked again before it settles", async () => {
  const { s, index } = await libraryServer();
  const d = await runner(s, Object.fromEntries(names.map(n => [n, "old " + n])), { mobile: false });
  await d.manual();
  for (const name of names) {
    d.files.set(name, bytes("new " + name));
    d.mtimes.set(name, 9_000);
  }
  d.hashSpy.mockClear();
  for (let i = 1; i <= names.length; i++) {
    expect(await d.auto({ checkpoint: async () => "stop" })).toMatchObject({ yielded: true });
    expect(d.hashSpy).toHaveBeenCalledTimes(i);
  }
  expect(await d.auto({ checkpoint: async () => "stop" })).toMatchObject({ yielded: false, nextAt: 12_000 });
  expect(d.hashSpy).toHaveBeenCalledTimes(4);
  d.clock.now = 12_000;
  await d.auto();
  for (const name of names) expect(index()[name].sha256).toBe(digest(bytes("new " + name)));
});

test("a book that keeps changing does not hold up the others while notes are due", async () => {
  const { s, index } = await libraryServer();
  const d = await runner(s, Object.fromEntries(names.map(n => [n, "old " + n])), { mobile: false });
  await d.manual();
  d.files.set("d.pdf", bytes("new d.pdf"));
  d.mtimes.set("d.pdf", 9_000);
  for (let i = 0; index()["d.pdf"].sha256 !== digest(bytes("new d.pdf")); i++) {
    expect(i).toBeLessThan(12);
    d.files.set("a.pdf", bytes("a v " + String(i).padStart(5, "0")));
    d.mtimes.set("a.pdf", d.clock.now);
    await d.auto({ checkpoint: async () => "stop" });
    d.clock.now += 1000;
  }
});

test("books touched just now make way for notes, and a same-time edit after their check is still found", async () => {
  const { s, index } = await libraryServer();
  const d = await runner(s, Object.fromEntries(names.map(n => [n, "old " + n])), { mobile: false });
  await d.manual();
  for (const name of names) d.mtimes.set(name, 10_000);
  d.hashSpy.mockClear();
  for (let i = 1; i <= names.length; i++) {
    expect(await d.auto({ checkpoint: async () => "stop" })).toMatchObject({ yielded: true });
    expect(d.hashSpy).toHaveBeenCalledTimes(i);
  }
  d.files.set("a.pdf", bytes("new a.pdf"));
  await d.auto();
  for (let i = 0; i < 2; i++) {
    d.clock.now += SETTLE_MS;
    await d.auto();
  }
  expect(index()["a.pdf"].sha256).toBe(digest(bytes("new a.pdf")));
});
