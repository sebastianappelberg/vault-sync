import "fake-indexeddb/auto";
import { expect, test, vi } from "vitest";
import type { App } from "obsidian";
import { activate, connection, Journal } from "../src/sync/store";
import { conflictSetting } from "../src/sync/conflicts";

const buttons: { label: string; click: () => Promise<void> }[] = [];
const descriptions: string[] = [];
vi.mock("obsidian", () => ({
  Modal: class {
    contentEl = { empty() { buttons.length = descriptions.length = 0; }, createEl() {} };
    setTitle() {}
    open() {}
    close() {}
  },
  Notice: class {},
  Setting: class {
    setName() { return this; }
    setDesc(text: string) { descriptions.push(text); return this; }
    addButton(build: (button: unknown) => void) {
      build({ setButtonText: (label: string) => ({
        onClick: (click: () => Promise<void>) => buttons.push({ label, click }),
      }) });
      return this;
    }
  },
}));

const pair = { path: "A.md", copy: "B.md" };
async function device() {
  let slot: unknown;
  const openFile = vi.fn();
  const files = new Map<string, { path: string }>();
  const app = {
    loadLocalStorage: () => slot,
    saveLocalStorage: (_: string, value: unknown) => { slot = value; },
    vault: { getFileByPath: (path: string) => files.get(path) },
    workspace: { getLeaf: () => ({ openFile }) },
  } as unknown as App;
  await activate(app, "me/test", 1);
  const target = connection(app)!;
  const recovery = vi.fn();
  const review = async () => {
    buttons.length = 0;
    conflictSetting({} as HTMLElement, app, target, recovery);
    await buttons[0]!.click();
  };
  return { app, openFile, files, recovery, review, journal: new Journal(target) };
}

test("replays coalesce, stale reviews spare new reports and fresh connections start empty", async () => {
  const { app, journal } = await device();
  await journal.recordConflict(pair);
  const [old] = await journal.listConflicts();
  await journal.recordConflict(pair);
  await journal.markReviewed(old!);
  await journal.recordConflict({ ...pair, copy: "C.md" });
  expect(await journal.listConflicts()).toHaveLength(2);
  await activate(app, "me/test", 1);
  expect(await new Journal(connection(app)!).listConflicts()).toEqual([]);
  expect(await journal.listConflicts()).toHaveLength(2);
});

const actions = (label: string) => buttons.filter(b => b.label === label);
test("open checks both paths again, recovery stays available and review leaves files and backups intact", async () => {
  const { files, review, journal, recovery, openFile } = await device();
  await journal.save({ tracked: [], backups: [{ path: pair.path, sha: "abc", bytes: Uint8Array.of(7), source: "Before write" }] });
  const before = await journal.load();
  await journal.recordConflict(pair);
  for (const path of Object.values(pair)) files.set(path, { path });
  await review();
  await actions("Open")[0]!.click();
  await review();
  await actions("Open")[1]!.click();
  expect(openFile.mock.calls).toEqual([[{ path: pair.path }], [{ path: pair.copy }]]);
  await review();
  files.delete(pair.copy);
  await actions("Open")[1]!.click();
  expect(openFile).toHaveBeenCalledTimes(2);
  expect(descriptions).toContainEqual(expect.stringContaining("No local file"));
  for (const button of actions("Recovery versions")) await button.click();
  expect(recovery.mock.calls).toEqual([[pair.path], [pair.copy]]);
  await actions("Mark reviewed")[0]!.click();
  expect(await journal.listConflicts()).toEqual([]);
  expect(await journal.load()).toEqual(before);
  expect(files.get(pair.path)).toEqual({ path: pair.path });
});

test("remote publication without placement offers recovery and refuses another spelling", async () => {
  const { files, review, journal, recovery } = await device();
  files.set(pair.copy, { path: "b.md" });
  await journal.recordConflict({ ...pair, publishedFirst: true });
  await review();
  expect(actions("Open")).toHaveLength(0);
  expect(descriptions).toContainEqual(expect.stringContaining("Placement may still be pending"));
  await actions("Recovery versions")[1]!.click();
  expect(recovery).toHaveBeenCalledWith(pair.copy);
});
