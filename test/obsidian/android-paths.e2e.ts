// The plugin's Android code paths, in Obsidian on a desktop with its mobile adapter. This is not
// Android: see androidPaths.ts. What Android itself does shows only on a device.
import { expect, it, vi } from "vitest";
import { ANDROID_PATHS } from "./androidPaths";
import type { Device } from "./app";
import { device, github } from "./scenario";

const TEXT = "# Diary\n\nMorning\n\nNoon\n\nTyped:";
// The calls that change an open note, after one that looks whether it is at rest.
const CALLS = { update: ["process", "write", "process"], deletion: ["process", "rename", "append"] };
const count = (text: string | null | undefined, words: string) => (text ?? "").split(words).length - 1;

/** One round for each call, for typing as it starts or during it, and for typing left alone or saved at once. */
const rounds = (change: keyof typeof CALLS) => CALLS[change].flatMap((_, call) =>
  [0, 10].flatMap(ms => [false, true].map(save => ({ call, ms, save }))))
  .map((round, n) => ({ ...round, call: round.call + 1, note: `Note ${n}.md`, words: ` words-${n}.` }));

async function writing(all: { note: string }[]) {
  const a = await device("A", ANDROID_PATHS);
  await a.connect();
  await a.run(`for (const path of ${JSON.stringify(all.map(r => r.note))}) await app.vault.create(path, ${JSON.stringify(TEXT)})`);
  await a.sync();
  for (const { note } of all) expect(github.repo.read(note)).toBe(TEXT);
  await a.run(`
    const { adapter } = app.vault;
    for (const op of ["process", "write", "rename", "append"]) {
      const call = adapter[op];
      adapter[op] = function (path, ...rest) {
        const { round } = window;
        if (round && (path === round.note || path.endsWith(".held")) && round.at++ === round.call) setTimeout(() => {
          const view = app.workspace.getLeavesOfType("markdown").map(l => l.view).find(v => v.file === round.file);
          round.typed = !!view;
          view?.editor.replaceRange(round.words, view.editor.offsetToPos(view.editor.getValue().length));
          if (round.save) void view?.save(); // as Obsidian does when the app goes to the background
        }, round.ms);
        return call.call(this, path, ...rest);
      };
    }`);
  return a;
}

/** Runs Sync now to its end. Nothing here needs a review, so one that opens is never answered and fails the test. */
async function sync(a: Device) {
  await a.startSync();
  await a.until("the sync to finish", `
    if (app.plugins.plugins["forge-vault-sync"].scheduler.snapshot().manualPending) return false;
    document.querySelectorAll(".modal-close-button").forEach(e => e.click());
    return true;`, 60000);
}

/** Syncs a change of an open note from GitHub, and types during it. */
async function type(a: Device, round: ReturnType<typeof rounds>[number], remote: string | null) {
  await a.run(`
    const file = app.vault.getFileByPath("${round.note}");
    await app.workspace.getLeaf().openFile(file, { state: { mode: "source" } });
    window.round = { ...${JSON.stringify(round)}, file, at: 0 };`);
  await github.repo.put(round.note, remote);
  await sync(a);
  expect(await a.run("const { typed } = round; window.round = null; return typed"), JSON.stringify(round)).toBe(true);
}

const saved = (a: Device, words: string) => vi.waitFor(() => {
  const holding = a.files().filter(path => count(a.read(path), words));
  expect(holding).not.toEqual([]);
  return holding;
}, { timeout: 10000, interval: 100 });

// Nothing here depends on the desktop, so one is enough.
const linux = process.platform === "linux";

it.runIf(linux)("Android code paths: automatic sync uploads edits of synced notes without asking", async () => {
  const a = await device("A", ANDROID_PATHS), DIARY = "Diary.md", GONE = "Gone.md";
  await github.repo.put(DIARY, TEXT);
  await github.repo.put(GONE, TEXT);
  await a.connect();
  await a.turnOnAutomaticSync();
  const wait = { timeout: 60000, interval: 100 };
  const arrives = (path: string, text: string) => vi.waitFor(() => expect(github.repo.read(path)).toBe(text), wait);
  const open = async (path: string) => {
    await a.knows(path);
    await a.run(`await app.workspace.getLeaf().openFile(app.vault.getFileByPath("${path}"), { state: { mode: "source" } })`);
  };
  const type = (words: string) => a.run(`const { editor } = app.workspace.activeEditor;
    editor.replaceRange("${words}", editor.offsetToPos(editor.getValue().length));`);

  // Updated from GitHub, then edited twice.
  await vi.waitFor(() => expect([a.read(DIARY), a.read(GONE)]).toEqual([TEXT, TEXT]), wait);
  const updated = TEXT.replace("Morning", "Morning from GitHub");
  await github.repo.put(DIARY, updated);
  await vi.waitFor(() => expect(a.read(DIARY)).toBe(updated), wait);
  await open(DIARY);
  await type(" one");
  await arrives(DIARY, updated + " one");
  await type(" two");
  await arrives(DIARY, updated + " one two");

  // Deleted on GitHub while typed in.
  await open(GONE);
  await type(" kept");
  await github.repo.put(GONE, null);
  await arrives(GONE, TEXT + " kept");
  expect(a.read(GONE)).toBe(TEXT + " kept");

  // Deleted here by a sync, and saved again under its name.
  await github.repo.put(DIARY, null);
  await vi.waitFor(() => expect(a.read(DIARY)).toBeNull(), wait);
  await a.until("Obsidian to drop the note", `return !app.vault.getFileByPath("${DIARY}")`);
  await a.run(`await app.vault.create("${DIARY}", "again")`);
  await arrives(DIARY, "again");

  expect(await a.run(`return [...document.querySelectorAll(".modal-title")].map(e => e.textContent)`)).toEqual([]);
  expect(a.files()).toEqual(github.paths());
  expect(a.files().filter(path => path.includes("(conflict"))).toEqual([]);
  expect(github.errors).toEqual([]);
});

it.runIf(linux)("Android code paths: words typed at any moment of an update stay, and so does the update", async () => {
  const all = rounds("update"), a = await writing(all);
  let waited = 0;
  for (const round of all) {
    const { note, words } = round, where = JSON.stringify(round);
    await type(a, round, TEXT.replace("Morning", "Morning from GitHub"));
    expect(await saved(a, words), where).toEqual([note]);
    if (!a.read(note)!.includes("from GitHub")) {
      waited++;
      expect(a.read(note), where).toBe(TEXT + words);
      await vi.waitFor(async () => {
        await sync(a);
        expect(a.read(note)).toContain("from GitHub");
      }, { timeout: 15000, interval: 500 });
    }
    const both = TEXT.replace("Morning", "Morning from GitHub") + words;
    await vi.waitFor(async () => expect([a.read(note),
      await a.run(`return app.workspace.getLeavesOfType("markdown")[0].view.editor.getValue()`)], where).toEqual([both, both]));
  }
  expect(waited).toBeGreaterThan(0);
  expect(waited).toBeLessThan(all.length);
  expect(a.files().filter(path => path.includes("(conflict"))).toEqual([]);
  expect(github.errors).toEqual([]);
});

it.runIf(linux)("Android code paths: words typed at any moment of a deletion stay, in the note or a conflict copy", async () => {
  const all = rounds("deletion"), a = await writing(all), notes: string[] = [], copies: string[] = [];
  for (const round of all) {
    const { note, words } = round, where = JSON.stringify(round);
    await type(a, round, null);
    for (const path of await saved(a, words)) {
      expect(a.read(path), where).toBe(TEXT + words);
      if (path !== note) expect(path, where).toContain(note.replace(".md", " (conflict"));
      (path === note ? notes : copies).push(path);
    }
  }
  await sync(a);
  const files = [...notes, ...copies, "README.md"].sort();
  expect([a.files(), github.paths()]).toEqual([files, files]);
  for (const path of files) expect(github.repo.read(path)).toBe(a.read(path));
  expect(notes).not.toEqual([]); // typed before the move, or saved as it ran
  expect(copies).not.toEqual([]); // typed after it
  expect(github.errors).toEqual([]);
});
