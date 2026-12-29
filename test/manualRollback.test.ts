import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { Vault } from "obsidian";
import { blobSha, type Outcome } from "../src/engine";
import { digest } from "../src/library/assets";
import { Manual } from "../src/sync/manual";
import { syncResult } from "../src/sync/scheduler";
import { connection, Journal } from "../src/sync/store";
import { Notes } from "../src/sync/vault";
import { bytes, decode, desktop, device, libraryDevice, libraryServer, server } from "./manualHarness";
import { newRun } from "./run";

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
  newRun();
  if (kind === "replacement") a.files.set(path, bytes("initial"));
  else a.files.delete(path);
  const result = await a.run();
  expect(result.status).toBe("approval");
  expect(result.approvals[0]?.paths).toContain(path);
  expect(s.head).toBe(before);
  expect((await a.run(true)).status).toBe("synced");
  expect(s.read(path)).toBe(kind === "replacement" ? "initial" : "");
});

test("F7 ordinary restart and remote advances sync normally, deliberate edits survive review", async () => {
  const s = await server(), a = await device(s), b = await device(s);
  await a.run();
  await b.run();
  const restart = async () => {
    newRun();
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
  newRun();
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

test("F1 durableWrites is false on manual and Android, and an unflushed vault retains rollback protection", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-durable-"));
  try {
    const { s, index } = await libraryServer(), a = await libraryDevice(s);
    a.files.set("Book.pdf", bytes("verified"));
    await a.sync();
    expect(a.vault.durableWrites).toBe(false);

    const d = await desktop(s, root, "win32");
    expect(d.vault.durableWrites).toBe(true);
    expect(new Notes(d.host as unknown as Vault, fs, "linux").durableWrites).toBe(true);
    expect(new Notes(d.host as unknown as Vault, fs, "darwin").durableWrites).toBe(true);
    expect(new Notes(d.host as unknown as Vault, fs, "manual").durableWrites).toBe(false);

    // Simulate automatic note and book placement that cannot confirm a flush.
    Object.defineProperty(d.vault, "durableWrites", { value: false });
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

    // Simulate losing the un-flushed directory entry for Book.pdf after a power cut.
    await fs.unlink(join(root, "Book.pdf"));
    const afterBookLoss = await run();
    expect(afterBookLoss.outcome.status).toBe("synced");
    expect(afterBookLoss.pending.join()).toContain("incomplete download");
    expect(index()["Book.pdf"].sha256).toBe(digest(bytes("verified")));

    // Simulate losing the un-flushed directory entry for README.md after a power cut.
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
