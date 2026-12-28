// The plugin's iOS code paths, in Obsidian on a desktop with its mobile adapter. This is NOT real
// iOS: see iosPaths.ts. What iOS itself does shows only on a device.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { Device } from "./app";
import { REPOSITORY } from "./github";
import { IOS_ICLOUD_PATHS, IOS_PATHS } from "./iosPaths";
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
  const a = await device("A", IOS_PATHS);
  await a.connect();
  // Made here, so that no later edit has to be confirmed first.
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

/** Runs Sync now to its end. Approves a note that a save made again as it was deleted. */
async function sync(a: Device) {
  await a.startSync();
  const review = "Review changes on " + REPOSITORY;
  await a.until("the sync to finish", `
    const dialog = [...document.querySelectorAll(".modal")].find(e => e.querySelector(".modal-title")?.textContent === "${review}");
    [...dialog?.querySelectorAll("button") ?? []].find(e => e.textContent === "Approve listed changes")?.click();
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

/** What the hidden folder for deleted notes holds. */
const held = (a: Device) => {
  const folder = join(a.vault, ".forge-vault-sync-held");
  return existsSync(folder) ? readdirSync(folder).map(name => readFileSync(join(folder, name), "utf8")) : [];
};

it.runIf(linux)("iOS code paths: syncs notes, holds remote deletions in .forge-vault-sync-held, and reclaims after restart", async () => {
  const a = await device("A", IOS_PATHS);
  await a.connect();
  await a.openSettings();
  expect(await a.run(`
    const setting = name => [...app.setting.activeTab.containerEl.querySelectorAll(".setting-item")]
      .find(e => e.querySelector(".setting-item-name")?.textContent === name);
    return [setting("Device name")?.querySelector("input").value,
      !!setting("Automatic note sync on this device")?.querySelector(".checkbox-container")];`)).toEqual(["iPhone", true]);
  await a.closeSettings();

  await a.run(`await app.vault.create("Root.md", "root\\n");
    await app.vault.createFolder("Trips/2026");
    await app.vault.create("Trips/2026/Nested.md", "nested\\n");`);
  expect(await a.sync()).toBe("Notes synced.");
  expect(github.paths()).toEqual(["README.md", "Root.md", "Trips/2026/Nested.md"]);
  expect([github.repo.read("Root.md"), github.repo.read("Trips/2026/Nested.md")]).toEqual(["root\n", "nested\n"]);

  await github.repo.put("Trips/2026/Nested.md", "nested, from GitHub\n");
  await github.repo.put("Root.md", null);
  expect(await a.sync()).toBe("Notes synced.");
  expect(a.files()).toEqual(["README.md", "Trips/2026/Nested.md"]);
  expect(a.read("Trips/2026/Nested.md")).toBe("nested, from GitHub\n");
  expect(held(a)).toEqual(["root\n"]);
  // Another sync before a restart leaves it there.
  expect(await a.sync()).toBe("Notes synced.");
  expect(held(a)).toEqual(["root\n"]);

  await a.quit();
  await a.start();
  expect(held(a)).toEqual(["root\n"]);
  expect(await a.sync()).toBe("Notes synced.");
  expect(held(a)).toEqual([]);
  expect(a.files()).toEqual(["README.md", "Trips/2026/Nested.md"]);
  expect(github.paths()).toEqual(a.files());
  expect(github.errors).toEqual([]);
});

it.runIf(linux)("iOS code paths: words typed at any moment of an update stay, and so does the update", async () => {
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
  // Some words came before the update and made it wait, and some after it.
  expect(waited).toBeGreaterThan(0);
  expect(waited).toBeLessThan(all.length);
  expect(a.files().filter(path => path.includes("(conflict"))).toEqual([]);
  expect(github.errors).toEqual([]);
});

it.runIf(linux)("iOS code paths: words typed at any moment of a deletion stay, in the note or a conflict copy", async () => {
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

it.runIf(linux)("iOS code paths: refuses an iCloud Drive vault before syncing", async () => {
  const a = await device("A", IOS_ICLOUD_PATHS);
  await a.run(`await app.vault.create("Local.md", "only here\\n")`);
  await a.connect();
  const before = github.paths();
  await a.startSync();
  expect(await a.dialog("Forge Vault Sync")).toBe("Use an On My iPhone or On My iPad vault, not iCloud Drive.");
  expect(github.paths()).toEqual(before);
  expect(github.paths()).not.toContain("Local.md");
  expect(a.read("Local.md")).toBe("only here\n");
  expect(a.files()).toEqual(["Local.md"]);
  expect(github.errors).toEqual([]);
});
