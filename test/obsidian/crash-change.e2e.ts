// Obsidian is killed while a sync changes notes that already exist.
//
// Windows and macOS, where the plugin applies GitHub's updates and deletions itself. Two moments:
// - "before": the intent is saved, and only the last look at main separates it from the change.
// - "after": the note has changed on disk, and the journal never hears of it.
// Not covered: a crash inside the helper program (PowerShell, osascript) that makes the change,
// such as between moving the original aside and placing the new text. Nothing can stop it there.
//
// Every system: the owner's own changes are being uploaded.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { blobSha } from "../../src/engine";
import { macFolderPrefix } from "../../src/sync/macDirectory";
import type { Device } from "./app";
import { device, github } from "./scenario";

const appliesChanges = process.platform !== "linux";
const SYNCED = "Notes synced.";
const REVIEW = "Review changes on me/test";
const RESULT = "Forge Vault Sync";
const JOURNAL = "forge-vault-sync-v1";
const MAIN = /\/git\/ref\/heads\/main$/;
const PUSH = /\/git\/refs\/heads\/main$/;

/** Four files: from five on, a sync may ask about bulk changes. */
async function connected() {
  for (const name of ["Edited.md", "Updated.md", "Deleted.md"]) await github.repo.put(name, name + " as first synced\n");
  const a = await device("A");
  await a.connect();
  expect(await a.sync()).toBe(SYNCED);
  expect(a.files()).toEqual(["Deleted.md", "Edited.md", "README.md", "Updated.md"]);
  // Chromium saves a new connection only after some seconds, or on a normal exit.
  await a.quit();
  await a.start();
  return a;
}

/** The unfinished work in the plugin's journal: which paths an intent names, and whether anything is left to recover. */
function work(a: Device) {
  return a.run<{ intent: string[] | null; unfinished: boolean }>(`
    const result = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await result(indexedDB.open("${JOURNAL}"));
    try {
      const records = await result(db.transaction("journal").objectStore("journal").getAll());
      const { pending } = records.find(r => r?.tracked);
      return { intent: pending ? pending.paths ?? [pending.action.path] : null, unfinished: records.includes(true) };
    } finally { db.close(); }`);
}

/**
 * What the plugin keeps out of sight: hidden files in the vault and, on macOS, this vault's folders in
 * the plugin's private folder. Their names contain a hash of the vault's path, which is new for each
 * test. Anything else there may be a developer's own, so it is not even read.
 */
function hidden(a: Device) {
  const found = readdirSync(a.vault).filter(name => name.startsWith(".") && name !== ".obsidian").map(name => join(a.vault, name));
  if (process.platform !== "darwin") return found;
  const base = join(userInfo().homedir, "Library/Application Support/forge-vault-sync");
  const folders = existsSync(base) ? readdirSync(base).filter(name => name.startsWith(macFolderPrefix(a.vault))) : [];
  return [...found, ...folders.map(name => join(base, name))];
}

/** What those hold. Empty files are only waiting for cleanup. */
function kept(a: Device) {
  return hidden(a).flatMap(path => statSync(path).isDirectory() ? readdirSync(path).map(name => join(path, name)) : [path])
    .map(file => readFileSync(file, "utf8")).filter(Boolean);
}

/** Both sides hold exactly these files with the same text, and nothing is left to do. */
async function settled(a: Device, files: string[]) {
  const { pushes } = github.repo;
  expect(await a.sync()).toBe(SYNCED);
  // macOS may put off a part of its cleanup until a later sync.
  await expect.poll(async () => {
    if (hidden(a).length) await a.sync();
    return hidden(a);
  }, { timeout: 30000 }).toEqual([]);
  expect(github.repo.pushes).toBe(pushes);
  expect(await work(a)).toEqual({ intent: null, unfinished: false });
  expect(a.files()).toEqual([...files].sort());
  expect(github.paths()).toEqual(a.files());
  for (const path of a.files()) expect(a.read(path)).toBe(github.repo.read(path));
  expect(github.errors).toEqual([]);
}

/** Kills Obsidian while a sync applies GitHub's text (null: deletion) to a note, and starts it again. */
async function crash(a: Device, moment: "before" | "after", path: string, next: string | null) {
  const original = a.read(path)!;
  await github.repo.put(path, next);
  if (moment === "before") {
    // A sync looks at main when it connects, when it compares, and right before each change,
    // once it has saved its intent.
    let looks = 0;
    const last = github.hold("GET", MAIN, false, () => ++looks === 3);
    await a.startSync();
    await last;
  } else {
    // The journal opens its database for each save. The first time after the change, let it wait forever.
    await a.run(`const fs = require("fs"), open = indexedDB.open.bind(indexedDB), file = ${JSON.stringify(join(a.vault, path))};
      indexedDB.open = (...args) => {
        const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
        if (args[0] !== "${JOURNAL}" || text !== ${JSON.stringify(next)}) return open(...args);
        window.changeUnrecorded = true;
        return {};
      };`);
    await a.startSync();
    await a.until("the change to " + path, `return window.changeUnrecorded`, 60000);
  }
  await a.kill();
  expect(a.read(path)).toBe(moment === "before" ? original : next);
  // Windows drops the original once the new name is on disk, macOS once the journal knows.
  expect(kept(a)).toEqual(process.platform === "darwin" && moment === "after" ? [original] : []);
  await a.start();
  expect(await work(a)).toEqual({ intent: [path], unfinished: true });
}

/**
 * The note is still the original, but it could just as well be the owner's edit from that moment. So
 * the plugin asks, and then keeps it as a conflict copy. Returns the copy's name.
 */
async function approve(a: Device, path: string, next: string | null) {
  const original = a.read(path)!;
  await a.startSync();
  const question = await a.dialog(REVIEW);
  expect(question).toContain("A previous sync write might be incomplete. Local contents differ from the last recorded version.");
  expect(question).toContain("If unsure, inspect recovery versions, cancel and save separate copies before retrying.");
  const short = async (text: string) => (await blobSha(new TextEncoder().encode(text))).slice(0, 12);
  expect(question).toContain(`Local ${await short(original)} · expected ${next === null ? "absent" : await short(next)} · main ${github.repo.head.slice(0, 12)}`);
  // It asks about this note only, and has not touched it.
  expect(question.match(/^.+\.md$/gm)).toEqual([path]);
  expect(a.read(path)).toBe(original);

  await a.clickInDialog(REVIEW, "Approve listed changes");
  const result = await a.dialog(RESULT);
  const copy = result.match(/^Notes synced\.\s+Conflict at (.+) saved as (.+)$/);
  expect(copy?.[1], result).toBe(path);
  expect(copy![2]).toMatch(/^\w+ \(conflict \d{4}-\d\d-\d\d .+\)\.md$/);
  expect(a.read(copy![2]!)).toBe(original);
  await a.run(`document.querySelector(".modal-bg").click()`);
  return copy![2]!;
}

it.runIf(appliesChanges).each(["before", "after"] as const)(
  "an update and a deletion from GitHub recover from a crash just %s the note changes", async moment => {
    const a = await connected();
    const copies: string[] = [];

    // The owner has also edited another note, which is not on GitHub yet.
    await a.run(`await app.vault.modify(app.vault.getFileByPath("Edited.md"), "edited on A\\n")`);
    await crash(a, moment, "Updated.md", "updated on GitHub\n");
    expect(github.repo.pushes).toBe(0);
    if (moment === "before") copies.push(await approve(a, "Updated.md", "updated on GitHub\n"));
    else expect(await a.sync()).toBe(SYNCED);
    expect(a.read("Updated.md")).toBe("updated on GitHub\n");
    expect(github.repo.read("Edited.md")).toBe("edited on A\n");
    await settled(a, ["Deleted.md", "Edited.md", "README.md", "Updated.md", ...copies]);

    await crash(a, moment, "Deleted.md", null);
    if (moment === "before") copies.push(await approve(a, "Deleted.md", null));
    else expect(await a.sync()).toBe(SYNCED);
    await settled(a, ["Edited.md", "README.md", "Updated.md", ...copies]);

    // The owner's edit and each copy were sent once.
    expect(github.repo.pushes).toBe(1 + copies.length);
    expect(a.read("Updated.md")).toBe("updated on GitHub\n");
    expect(a.read("Edited.md")).toBe("edited on A\n");
  });

it.each([
  { lost: "answer", carriedOut: true },
  { lost: "request", carriedOut: false },
])("the owner's edit and deletion reach GitHub once when a crash loses the $lost", async ({ carriedOut }) => {
  const a = await connected();
  await a.run(`await app.vault.modify(app.vault.getFileByPath("Edited.md"), "edited on A\\n");
    await app.vault.delete(app.vault.getFileByPath("Deleted.md"))`);
  const push = github.hold("PATCH", PUSH, carriedOut);
  await a.startSync();
  await push;
  await a.kill();
  expect(github.repo.pushes).toBe(carriedOut ? 1 : 0);
  expect(github.paths().includes("Deleted.md")).toBe(!carriedOut);

  await a.start();
  expect(await work(a)).toEqual({ intent: ["Deleted.md", "Edited.md"], unfinished: true });
  expect(await a.sync()).toBe(SYNCED);
  expect(github.repo.pushes).toBe(1);
  expect(github.requests.filter(r => r.startsWith("PATCH "))).toHaveLength(carriedOut ? 1 : 2);
  expect(a.read("Edited.md")).toBe("edited on A\n");
  expect(a.read("Updated.md")).toBe("Updated.md as first synced\n");
  await settled(a, ["Edited.md", "README.md", "Updated.md"]);
});
