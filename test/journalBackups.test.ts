import "fake-indexeddb/auto";
import { expect, test, vi } from "vitest";
import { reconcile, type Backup, type State } from "../src/engine";
import { Journal, MissingJournal, type JournalState } from "../src/sync/store";
import { Fixture, file } from "./engineFixture";

const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);
const head = "a".repeat(40);

function target(id = 1, generation = crypto.randomUUID(), name = "me/test") {
  return { id, generation, name };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("forge-vault-sync-v1", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("journal");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
}

async function rawGet(key: IDBValidKey): Promise<unknown> {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("journal", "readonly");
      const req = tx.objectStore("journal").get(key);
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve(req.result);
    });
  } finally { db.close(); }
}

async function rawPut(key: IDBValidKey, value: unknown): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("journal", "readwrite");
      tx.objectStore("journal").put(value, key);
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve();
    });
  } finally { db.close(); }
}

async function rawDelete(key: IDBValidKey): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("journal", "readwrite");
      tx.objectStore("journal").delete(key);
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => resolve();
    });
  } finally { db.close(); }
}

function backup(path: string, sha: string, data: string, source: Backup["source"] = "Before write"): Backup {
  return { path, sha, bytes: bytes(data), source };
}

test("save commits main state and backups atomically in one strict transaction", async () => {
  const t = target();
  const journal = new Journal(t);
  await journal.save({ tracked: [] });

  const txCalls: { mode?: IDBTransactionMode; options?: IDBTransactionOptions }[] = [];
  const origTx = IDBDatabase.prototype.transaction;
  const txSpy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    storeNames: string | Iterable<string>,
    mode?: IDBTransactionMode,
    options?: IDBTransactionOptions,
  ) {
    txCalls.push({ mode, options });
    return origTx.call(this, storeNames, mode, options);
  });

  const b1 = backup("a.md", "111", "alpha");
  const b2 = backup("b.md", "222", "beta", "Intended write");
  const state: State = { tracked: [{ path: "a.md", base: "aaa" }], noteHead: head, backups: [b1, b2] };
  try {
    await journal.save(state);
  } finally {
    txSpy.mockRestore();
  }
  expect(txCalls).toEqual([{ mode: "readwrite", options: { durability: "strict" } }]);
  expect(await journal.load()).toEqual({ tracked: [{ path: "a.md", base: "aaa" }], noteHead: head });
  expect(await journal.listBackups()).toEqual([b1, b2]);

  // Simulate an abort while writing a backup key: neither state nor backup commits,
  // and retrying on the same Journal instance still persists the backup.
  const b3 = backup("c.md", "333", "gamma");
  const nextState: State = {
    tracked: [{ path: "c.md", base: "ccc" }],
    noteHead: head,
    backups: [b1, b2, b3],
  };
  const origPut = IDBObjectStore.prototype.put;
  let aborted = false;
  const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ) {
    if (!aborted && Array.isArray(key) && key[2] === "backup" && key[3] === "c.md") {
      aborted = true;
      this.transaction.abort();
      throw new DOMException("Simulated abort", "AbortError");
    }
    return origPut.call(this, value, key);
  });
  try {
    await expect(journal.save(nextState)).rejects.toThrow();
  } finally {
    putSpy.mockRestore();
  }
  expect(aborted).toBe(true);
  expect(await journal.load()).toEqual({ tracked: [{ path: "a.md", base: "aaa" }], noteHead: head });
  expect(await journal.listBackups()).toEqual([b1, b2]);
  expect(await rawGet([t.id, t.generation, "backup", "c.md", "333"])).toBeUndefined();

  await journal.save(nextState);
  expect(await journal.load()).toEqual({ tracked: [{ path: "c.md", base: "ccc" }], noteHead: head });
  expect(await journal.listBackups()).toEqual([b1, b2, b3]);
});

test("main record omits backups and routine saves skip rewriting persisted backup keys", async () => {
  const t = target();
  const journal = new Journal(t);
  const b1 = backup("note.md", "s1", "payload-one");
  const input: State = { tracked: [], backups: [b1] };
  await journal.save(input);
  // Caller's state object is not mutated.
  expect(input.backups).toEqual([b1]);

  const rawMain = await rawGet([t.id, t.generation]) as Record<string, unknown>;
  expect("backups" in rawMain).toBe(false);
  expect(rawMain).toEqual({ tracked: [] });

  const rawBackup = await rawGet([t.id, t.generation, "backup", "note.md", "s1"]) as Record<string, unknown>;
  expect(rawBackup).toMatchObject({ path: "note.md", sha: "s1", source: "Before write", seq: 0 });
  expect(rawBackup.bytes).toEqual(bytes("payload-one"));

  const putKeys: IDBValidKey[] = [];
  const origPut = IDBObjectStore.prototype.put;
  const putSpy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ) {
    if (key !== undefined) putKeys.push(key);
    return origPut.call(this, value, key);
  });
  try {
    await journal.save({ tracked: [{ path: "note.md", base: "s1" }], noteHead: head, backups: [b1] });
  } finally {
    putSpy.mockRestore();
  }
  expect(putKeys.some(k => Array.isArray(k) && (k[2] === "backup" || k[2] === "backupSeq"))).toBe(false);
  expect(await journal.listBackups()).toEqual([b1]);
});

test("listBackups preserves insertion order, deduplicates (path, sha) and keeps original metadata", async () => {
  const t = target();
  const j1 = new Journal(t);
  const bz = backup("z.md", "sha-1", "first", "Before write");
  const ba = backup("a.md", "sha-2", "second", "Intended write");
  const bzDup = backup("z.md", "sha-1", "first", "Pre-swap edit");
  const bzNewSha = backup("z.md", "sha-3", "third", "Observed on device");
  const bOtherPathSameSha = backup("m.md", "sha-1", "first", "Before write");

  await j1.save({ tracked: [], backups: [bz, ba, bzDup] });

  const j2 = new Journal(t);
  await j2.save({
    tracked: [],
    backups: [
      backup("z.md", "sha-1", "first", "Observed on device"),
      bzNewSha,
      bOtherPathSameSha,
    ],
  });

  const listed = await new Journal(t).listBackups();
  expect(listed).toEqual([bz, ba, bzNewSha, bOtherPathSameSha]);
  for (const item of listed) expect("seq" in item).toBe(false);

  const stored = await rawGet([t.id, t.generation, "backup", "z.md", "sha-1"]) as Record<string, unknown>;
  expect(stored.seq).toBe(0);
  expect(stored.source).toBe("Before write");
});

test("legacy inline backups appear in listBackups, migrate on save and preserve load validations", async () => {
  const t = target();
  const key = [t.id, t.generation];
  const legacy1 = backup("old-z.md", "l1", "legacy-1", "Before write");
  const legacy2 = backup("old-a.md", "l2", "legacy-2", "Intended write");
  await rawPut(key, { tracked: [], backups: [legacy1, legacy2] });
  await rawPut([...key, "recovery"], false);
  // Seed an overlapping separate backup and a new separate backup.
  await rawPut([...key, "backup", "old-a.md", "l2"], { ...legacy2, source: "Pre-swap edit", seq: 0 });
  const sep = backup("new.md", "s1", "separate", "Observed on device");
  await rawPut([...key, "backup", "new.md", "s1"], { ...sep, seq: 1 });
  await rawPut([...key, "backupSeq"], 2);

  const journal = new Journal(t);
  const expectedBeforeAndAfter = [{ ...legacy2, source: "Pre-swap edit" }, sep, legacy1];
  expect(await journal.listBackups()).toEqual(expectedBeforeAndAfter);

  // An unrelated save migrates legacy inline backups without changing order or metadata.
  await journal.save({ tracked: [] });
  const rawMain = await rawGet(key) as Record<string, unknown>;
  expect("backups" in rawMain).toBe(false);
  expect(await journal.listBackups()).toEqual(expectedBeforeAndAfter);
  expect(await rawGet([...key, "backup", "old-z.md", "l1"])).toMatchObject({ path: "old-z.md", sha: "l1" });

  const next = backup("after.md", "n1", "after", "Before write");
  await journal.save({ tracked: [], backups: [next] });
  expect(await journal.listBackups()).toEqual([...expectedBeforeAndAfter, next]);

  // Verify load() validations remain intact.
  await expect(new Journal(target()).load()).rejects.toBeInstanceOf(MissingJournal);

  const badTracked = target();
  await rawPut([badTracked.id, badTracked.generation], { tracked: "nope" });
  await rawPut([badTracked.id, badTracked.generation, "recovery"], false);
  await expect(new Journal(badTracked).load()).rejects.toThrow("Invalid journal");

  const missingFlag = target();
  await rawPut([missingFlag.id, missingFlag.generation], { tracked: [] });
  await expect(new Journal(missingFlag).load()).rejects.toThrow("Unsupported journal");

  const legacyBases = target();
  await rawPut([legacyBases.id, legacyBases.generation], { tracked: [], noteHead: head, legacyBases: ["a.md"] });
  await rawPut([legacyBases.id, legacyBases.generation, "recovery"], false);
  await expect(new Journal(legacyBases).load()).rejects.toThrow("Unsupported journal");

  // Deleting recovery flag on a valid journal still fails load().
  await rawDelete([...key, "recovery"]);
  await expect(journal.load()).rejects.toThrow("Unsupported journal");
});

test("backups are isolated by repository id and generation", async () => {
  const genA = crypto.randomUUID();
  const genB = crypto.randomUUID();
  const j1a = new Journal({ id: 1, generation: genA, name: "owner/one" });
  const j1b = new Journal({ id: 1, generation: genB, name: "owner/one" });
  const j2a = new Journal({ id: 2, generation: genA, name: "owner/two" });
  const empty = new Journal({ id: 9, generation: crypto.randomUUID(), name: "owner/empty" });
  const unused = new Journal({ id: 10, generation: crypto.randomUUID(), name: "owner/none" });

  const b1a = backup("one-a.md", "a1", "1a");
  const b1b = backup("one-b.md", "b1", "1b");
  const b2a = backup("two-a.md", "c1", "2a");

  await j1a.save({ tracked: [], backups: [b1a] });
  await j1b.save({ tracked: [], backups: [b1b] });
  await j2a.save({ tracked: [], backups: [b2a] });
  await empty.save({ tracked: [] });

  expect(await j1a.listBackups()).toEqual([b1a]);
  expect(await j1b.listBackups()).toEqual([b1b]);
  expect(await j2a.listBackups()).toEqual([b2a]);
  expect(await empty.listBackups()).toEqual([]);
  await expect(unused.listBackups()).rejects.toBeInstanceOf(MissingJournal);
});

test("listBackups rejects missing, invalid, and unsupported journals", async () => {
  // Missing main record, including when orphaned separate backup keys exist.
  const orphan = target();
  await rawPut([orphan.id, orphan.generation, "backup", "a.md", "s1"], { ...backup("a.md", "s1", "x"), seq: 0 });
  await expect(new Journal(orphan).listBackups()).rejects.toBeInstanceOf(MissingJournal);

  // Invalid main records.
  const badTracked = target();
  await rawPut([badTracked.id, badTracked.generation], { tracked: "nope" });
  await rawPut([badTracked.id, badTracked.generation, "recovery"], false);
  await expect(new Journal(badTracked).listBackups()).rejects.toThrow("Invalid journal");

  const nullMain = target();
  await rawPut([nullMain.id, nullMain.generation], null);
  await rawPut([nullMain.id, nullMain.generation, "recovery"], false);
  await expect(new Journal(nullMain).listBackups()).rejects.toThrow("Invalid journal");

  // Unsupported journals: missing/non-boolean recovery flag, legacyBases, missing noteHead with state.
  const missingFlag = target();
  await rawPut([missingFlag.id, missingFlag.generation], { tracked: [] });
  await expect(new Journal(missingFlag).listBackups()).rejects.toThrow("Unsupported journal");

  const badFlag = target();
  await rawPut([badFlag.id, badFlag.generation], { tracked: [] });
  await rawPut([badFlag.id, badFlag.generation, "recovery"], "false");
  await expect(new Journal(badFlag).listBackups()).rejects.toThrow("Unsupported journal");

  const legacyBases = target();
  await rawPut([legacyBases.id, legacyBases.generation], { tracked: [], noteHead: head, legacyBases: ["a.md"] });
  await rawPut([legacyBases.id, legacyBases.generation, "recovery"], false);
  await expect(new Journal(legacyBases).listBackups()).rejects.toThrow("Unsupported journal");

  const missingHeadCases: Partial<JournalState>[] = [
    { tracked: [{ path: "a.md", base: "b" }] },
    { tracked: [], library: [["book.pdf", "c".repeat(64)]] },
    { tracked: [], watch: { parent: head, commit: head, after: [] } },
    {
      tracked: [],
      pending: {
        kind: "local",
        beforeHash: null,
        afterHash: null,
        action: { kind: "replace", path: "a.md", expected: null, bytes: null, after: [] },
      },
    },
  ];
  for (const state of missingHeadCases) {
    const t = target();
    await rawPut([t.id, t.generation], state);
    await rawPut([t.id, t.generation, "recovery"], false);
    await expect(new Journal(t).listBackups()).rejects.toThrow("Unsupported journal");
  }
});

test("reconcile preserves library fields on JournalState through Journal load and save", async () => {
  const fixture = new Fixture();
  const journal = new Journal(target());
  const libraryFields = {
    library: [["Books/a.pdf", "1".repeat(64)]] as [string, string][],
    libraryWrites: [["Books/b.pdf", "2".repeat(64)]] as [string, string][],
    libraryProtected: [["Books/c.pdf", "3".repeat(64)]] as [string, string][],
    libraryPlacements: [["Books/d.pdf", "4".repeat(64)]] as [string, string][],
    stages: [["binding-1", ".stage-1.part"]] as [string, string][],
    libraryPushes: [{ parent: head, commit: "b".repeat(40), after: [["Books/e.pdf", "5".repeat(64)] as [string, string | null]] }],
  };
  await journal.save({ noteHead: fixture.remote.head, tracked: [], ...libraryFields });

  fixture.local.push(file("note.md", "hello"));
  const outcome = await reconcile({ ...fixture.ports, store: journal }, { device: "Laptop", date: "2026-12-23" });
  expect(outcome.status).toBe("synced");

  const after = await journal.load();
  expect(after.noteHead).toBe(fixture.remote.head);
  expect(after.tracked.map(entry => entry.path)).toEqual(["note.md"]);
  expect(after.library).toEqual(libraryFields.library);
  expect(after.libraryWrites).toEqual(libraryFields.libraryWrites);
  expect(after.libraryProtected).toEqual(libraryFields.libraryProtected);
  expect(after.libraryPlacements).toEqual(libraryFields.libraryPlacements);
  expect(after.stages).toEqual(libraryFields.stages);
  expect(after.libraryPushes).toEqual(libraryFields.libraryPushes);
});
