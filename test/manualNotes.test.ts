import * as fs from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { Vault } from "obsidian";
import { blobSha, type Approval, type Outcome, type State } from "../src/engine";
import { GitHub } from "../src/github/git";
import { Manual } from "../src/sync/manual";
import { activate, connection, Journal } from "../src/sync/store";
import { Notes } from "../src/sync/vault";
import { AndroidHost } from "./androidHost";
import { respond } from "./fakeHttp";
import { macHost } from "./macHost";
import { bytes, cached, decode, device, server, staleAfterUpload } from "./manualHarness";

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
  await expect(a.run()).rejects.toThrow("Could not reach GitHub");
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
  await expect(a.run()).rejects.toThrow("Could not reach GitHub");
  s.offline = false;
  s.lost = true;
  await expect(a.run(true)).rejects.toThrow("Could not reach GitHub");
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
  await expect(a.manual.run(a.vault, "fake", "Tablet", o => reports.push(o), async () => false)).rejects.toThrow("Could not reach GitHub");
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

test.each([true, false])("a cached answer for main never hides an upload or a remote edit (ETag %s)", async tagged => {
  const s = await server(), cache = cached(s, tagged);
  const d = await device(s);
  for (const text of ["first", "second"]) {
    d.files.set(text + ".md", bytes(text));
    expect((await d.run()).status).toBe("synced");
    expect(s.read(text + ".md")).toBe(text);
  }
  expect(s.pushes).toBe(2);
  await s.put("remote.md", "incoming");
  expect((await d.run()).status).toBe("synced");
  expect(decode(d.files.get("remote.md"))).toBe("incoming");
  expect(cache.unchanged() > 0).toBe(tagged);
  // An older main than the recorded one still stops the sync.
  s.staleHead = [...s.parents].find(([head]) => head === s.head)![1];
  expect(await d.run()).toMatchObject({ status: "retry", retryReason: "history" });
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
