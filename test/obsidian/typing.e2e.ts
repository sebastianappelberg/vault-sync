// Automatic sync while the owner types in an open note and main changes on GitHub.
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import type { Device } from "./app";
import { device, github } from "./scenario";

const FILES = ["Diary.md", "Other.md", "README.md"];
// Linux leaves updates of existing notes to the owner.
const pullsUpdates = process.platform !== "linux";
const NOTE = "Diary.md";
const OTHER = "Other.md";
const TEXT = "# Diary\n\nMorning\n\nNoon\n\nEvening\n\nTyped:";
const VIEW = `app.workspace.getLeavesOfType("markdown").find(l => l.view.file?.path === "${NOTE}").view`;

interface Status { state: string; detail: string; attention: string; lastRetry?: { reason: string; resolved?: true } }
const status = (a: Device) => a.run<Status>(`return app.plugins.plugins["forge-vault-sync"].scheduler.snapshot()`);
const editor = (a: Device) => a.run<string>(`return ${VIEW}.editor.getValue()`);
// Automatic sync looks at GitHub every 20 seconds.
const until = (check: () => unknown) => vi.waitFor(check, { timeout: 60000, interval: 100 });

/** A device with automatic sync on, and the cursor at the end of an open note from GitHub. */
async function writing() {
  await github.repo.put(NOTE, TEXT);
  await github.repo.put(OTHER, "old\n");
  const a = await device("A");
  await a.connect();
  await a.turnOnAutomaticSync();
  await a.knows(NOTE);
  await a.knows(OTHER);
  await a.run(`
    await app.workspace.getLeaf().openFile(app.vault.getFileByPath("${NOTE}"), { state: { mode: "source" } });
    const { editor } = ${VIEW};
    editor.setCursor(editor.offsetToPos(editor.getValue().length));
    editor.focus();`);
  return a;
}

/** Types word after word until stopped. */
function typist(a: Device) {
  let typed = "", on = true;
  const done = (async () => {
    for (let n = 1; on; n++) {
      await a.type(` word${n}`);
      typed += ` word${n}`;
      await sleep(80); // between two words, as people do
    }
  })();
  done.catch(() => {}); // reported by stop()
  return {
    typed: () => typed,
    /** Resolves once GitHub has everything typed before this call. Typing goes on. */
    async reachesGitHub() {
      const before = typed;
      await until(() => expect(github.repo.read(NOTE)).toContain("Typed:" + before));
    },
    async stop() { on = false; await done; return typed; },
  };
}

/** Waits for the note to be this text in the editor, on disk and on GitHub, and for sync to find nothing more to do. */
async function settles(a: Device, text: string, files: string[]) {
  await until(async () => {
    expect(await editor(a)).toBe(text);
    expect(a.read(NOTE)).toBe(text);
    expect(github.repo.read(NOTE)).toBe(text);
  });
  const { head } = github.repo;
  // Any change still going round would start a full sync instead of this check.
  await until(async () => expect((await status(a)).detail).toContain("no change on main"));
  expect(github.repo.head).toBe(head);
  expect(await editor(a)).toBe(text);
  expect(a.files()).toEqual(files); // no conflict copies
  expect(github.paths()).toEqual(files);
  const { attention, lastRetry } = await status(a);
  expect(attention).toBe("");
  if (lastRetry) expect(lastRetry.resolved, lastRetry.reason).toBe(true);
  expect(github.errors).toEqual([]);
}

it("typed text and changes to other notes cross while typing goes on", async () => {
  const a = await writing();
  const typing = typist(a);
  await typing.reachesGitHub();

  await github.repo.put("From AI.md", "new\n");
  await until(() => expect(a.read("From AI.md")).toBe("new\n"));
  await typing.reachesGitHub();

  if (pullsUpdates) {
    await github.repo.put(OTHER, "edited\n");
    await until(() => expect(a.read(OTHER)).toBe("edited\n"));
    await typing.reachesGitHub();
    expect(github.repo.read(OTHER)).toBe("edited\n");
  }

  await settles(a, TEXT + await typing.stop(), [...FILES, "From AI.md"].sort());
});

it.runIf(pullsUpdates)("a remote edit of the note being typed in waits for a pause, and nothing else does", async () => {
  const a = await writing();
  const typing = typist(a);
  await typing.reachesGitHub();
  github.delay = 300;

  // Records the words typed so far, in the editor and on disk, whenever the plugin looks at the note.
  await a.run(`
    const { adapter } = app.vault, { process } = adapter, words = text => text.split("Typed:")[1];
    window.looks = [];
    adapter.process = function (path, change, ...rest) {
      return process.call(this, path, disk => {
        if (path === "${NOTE}") looks.push({ editor: words(${VIEW}.editor.getValue()), disk: words(disk) });
        return change(disk);
      }, ...rest);
    };`);
  await github.repo.put(NOTE, github.repo.read(NOTE).replace("Morning", "Morning from GitHub"));
  await until(async () => expect((await status(a)).lastRetry?.reason).toContain(NOTE));
  // The update did meet words that were typed and not saved.
  const [first] = await a.run<{ editor: string; disk: string }[]>("return looks");
  expect(typing.typed().startsWith(first!.editor)).toBe(true);
  expect(first!.editor.startsWith(first!.disk)).toBe(true);
  expect(first!.editor.length).toBeGreaterThan(first!.disk.length);

  // Another note's update arrives while the typing goes on.
  await github.repo.put(OTHER, "edited\n");
  await until(() => expect(a.read(OTHER)).toBe("edited\n"));
  // And a new note from here reaches GitHub, still while the first one waits.
  await a.run(`await app.vault.create("From here.md", "mine\\n")`);
  await until(() => expect(github.repo.read("From here.md")).toBe("mine\n"));
  const files = [...FILES, "From here.md"].sort();
  const before = typing.typed();
  for (const text of [await editor(a), a.read(NOTE)!]) expect(text).not.toContain("GitHub");
  expect((TEXT + before).startsWith(a.read(NOTE)!)).toBe(true);
  expect((await editor(a)).startsWith(TEXT + before)).toBe(true);
  expect(a.files()).toEqual(files);

  // It lands with the sync after the last edit: Obsidian saves within two seconds, sync follows two later.
  const text = TEXT.replace("Morning", "Morning from GitHub") + await typing.stop();
  await vi.waitFor(async () => expect(await editor(a)).toBe(text), { timeout: 10000, interval: 100 });
  await settles(a, text, files);
});

it.runIf(pullsUpdates)("a remote edit reaches every tab of the note, also in reading mode and another window", async () => {
  const a = await writing();
  await a.run(`
    const file = app.vault.getFileByPath("${NOTE}"), first = ${VIEW}.leaf;
    await app.workspace.getLeaf("split").openFile(file, { state: { mode: "source" } });
    await app.workspace.getLeaf("split").openFile(file, { state: { mode: "preview" } });
    await app.workspace.getLeaf("window").openFile(file, { state: { mode: "source" } });
    app.workspace.setActiveLeaf(first, { focus: true });`);
  await a.type(" typed");
  // Before the text is saved, so that the update meets it.
  await github.repo.put(NOTE, TEXT.replace("Morning", "Morning from GitHub"));

  const both = TEXT.replace("Morning", "Morning from GitHub") + " typed";
  await settles(a, both, FILES);
  expect(await a.run(`return app.workspace.getLeavesOfType("markdown").map(l => l.view.getViewData())`)).toEqual([both, both, both, both]);
  // The cursor is still where the typing stopped.
  await a.type(" more");
  await settles(a, both + " more", FILES);
});

it.runIf(!pullsUpdates)("on Linux, a remote edit of the note being typed in waits for the owner", async () => {
  const a = await writing();
  const typing = typist(a);
  await typing.reachesGitHub();

  const remote = github.repo.read(NOTE).replace("Morning", "Morning from GitHub");
  await github.repo.put(NOTE, remote);
  const { head } = github.repo;
  await until(async () => expect((await status(a)).attention).toBe("Manual pulls · Sync now"));

  const text = TEXT + await typing.stop();
  await until(() => expect(a.read(NOTE)).toBe(text));
  expect(await editor(a)).toBe(text);
  expect(await status(a)).toMatchObject({ state: "Needs attention", attention: "Manual pulls · Sync now" });
  expect((await status(a)).lastRetry).toBeUndefined();
  expect(github.repo.head).toBe(head);
  expect(github.repo.read(NOTE)).toBe(remote);
  expect(a.files()).toEqual(FILES);
  expect(github.errors).toEqual([]);
});
