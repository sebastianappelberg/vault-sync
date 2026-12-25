import { expect, it } from "vitest";
import type { Device } from "./app";
import { device, github } from "./scenario";

// Linux leaves pulled deletions to the owner.
const pullsDeletions = process.platform !== "linux";

const STALE = ["Stale 1.md", "Stale 2.md", "Stale 3.md", "Stale 4.md"];
const KEPT = ["Kept 1.md", "Kept 2.md", "Kept 3.md", "Kept 4.md", "Kept 5.md", "README.md"];
const ALL = [...KEPT, ...STALE];

const REVIEW = "Review changes on me/test";
const APPROVE = "Approve listed changes";
const NOT_APPROVED = "Changes not approved. Run Sync now to review again.";
const PUSH = "Delete on GitHub (main)";
const PULL = "Replace or remove on this device";

/** A connected device with every note, each with its own text and in sync with GitHub. */
async function synced() {
  await github.repo.put("README.md", "README.md\n");
  const d = await device("A");
  await d.connect();
  // Uploaded from here, as each download starts a slow helper process on Windows.
  await d.run(`for (const path of ${JSON.stringify(ALL.filter(path => path !== "README.md"))})
    await app.vault.create(path, path + "\\n")`);
  expect(await d.sync()).toBe("Notes synced.");
  expectBoth(d, ALL);
  // So that expectSynced can't take this sync's notice for a later one's.
  await d.run(`document.querySelectorAll(".notice").forEach(e => e.remove())`);
  return d;
}

/** The owner deletes notes in Obsidian. */
async function deleteHere(d: Device, paths: string[]) {
  await d.run(`for (const path of ${JSON.stringify(paths)}) await app.vault.delete(app.vault.getFileByPath(path))`);
}

/** Without any I/O in between, so a device sees all of it or nothing. */
async function deleteOnGitHub(paths: string[]) {
  for (const path of paths) await github.repo.put(path, null);
}

/** Waits for the review, which must show exactly this and leave the choice to the owner. */
async function expectReview(d: Device, heading: string, paths: string[]) {
  expect((await d.dialog(REVIEW)).split(/\n+/)).toEqual([heading, ...paths, "Cancel", APPROVE]);
}

/** The titles of all open dialogs. */
const dialogs = (d: Device) =>
  d.run<string[]>(`return [...document.querySelectorAll(".modal-title")].map(e => e.textContent)`);

/** Waits for the dialog with the result of a sync and closes it. Returns its text. */
async function result(d: Device) {
  const text = await d.dialog("Forge Vault Sync");
  await d.run(`document.querySelector(".modal-header-button").click()`);
  expect(await dialogs(d)).toEqual([]);
  return text;
}

/** Waits for the notice of a complete sync, which opens no dialog. */
async function expectSynced(d: Device) {
  await d.until("the notice of a complete sync",
    `return [...document.querySelectorAll(".notice")].some(e => e.innerText.trim() === "Notes synced.")`, 60000);
  expect(await dialogs(d)).toEqual([]);
}

/** Both sides have exactly these notes. Those not named in `edited` have their first text. */
function expectBoth(d: Device, paths: string[], edited: Record<string, string> = {}) {
  expect(d.files()).toEqual(paths);
  expect(github.paths()).toEqual(paths);
  for (const path of paths) {
    expect(d.read(path)).toBe(edited[path] ?? path + "\n");
    expect(github.repo.read(path)).toBe(edited[path] ?? path + "\n");
  }
  expect(github.errors).toEqual([]);
}

it("deleting many notes here removes them from GitHub only once approved", async () => {
  const d = await synced();
  const { head } = github.repo;
  await deleteHere(d, STALE);

  await d.startSync();
  await expectReview(d, PUSH, STALE);
  await d.clickInDialog(REVIEW, "Cancel");
  expect(await result(d)).toBe(NOT_APPROVED);
  expect(github.repo.head).toBe(head);

  await d.startSync();
  await expectReview(d, PUSH, STALE);
  expect(github.repo.head).toBe(head);
  await d.clickInDialog(REVIEW, APPROVE);
  await expectSynced(d);
  expectBoth(d, KEPT);
});

it("an edit during the review beats the deletion", async () => {
  const d = await synced();
  const [editedThere, writtenHere, ...rest] = STALE as [string, string, ...string[]];
  await deleteHere(d, STALE);
  await d.startSync();
  await expectReview(d, PUSH, STALE);

  // The approval was for another state of main, so the rest needs a new one.
  await github.repo.put(editedThere, "edited on GitHub\n");
  await d.clickInDialog(REVIEW, APPROVE);
  await expectReview(d, PUSH, [writtenHere, ...rest]);
  expect(github.paths()).toEqual(ALL);

  await d.run(`await app.vault.create(${JSON.stringify(writtenHere)}, "written again here\\n")`);
  await d.clickInDialog(REVIEW, APPROVE);
  await expectSynced(d);
  expectBoth(d, [...KEPT, editedThere, writtenHere],
    { [editedThere]: "edited on GitHub\n", [writtenHere]: "written again here\n" });
});

it("deleting many notes on GitHub removes them here only once approved", async () => {
  const d = await synced();
  await deleteOnGitHub(STALE);
  const { head } = github.repo;
  const expectUntouched = () => {
    expect(d.files()).toEqual(ALL);
    for (const path of ALL) expect(d.read(path)).toBe(path + "\n");
    expect(github.repo.head).toBe(head);
  };

  await d.startSync();
  await expectReview(d, PULL, STALE);
  await d.clickInDialog(REVIEW, "Cancel");
  expect(await result(d)).toBe(NOT_APPROVED);
  expectUntouched();

  await d.startSync();
  await expectReview(d, PULL, STALE);
  if (pullsDeletions) {
    const edited = STALE[0]!;
    await d.run(`await app.vault.modify(app.vault.getFileByPath(${JSON.stringify(edited)}), "edited here\\n")`);
    await d.clickInDialog(REVIEW, APPROVE);
    await expectSynced(d);
    expectBoth(d, [...KEPT, edited], { [edited]: "edited here\n" });
  } else {
    await d.clickInDialog(REVIEW, APPROVE);
    const text = await result(d);
    expect(text).toContain("Desktop pulls pending. Review and place files manually.");
    expect(text.split("\n").filter(line => ALL.includes(line))).toEqual(STALE);
    expect(text.match(/Pending removal\./g)).toHaveLength(STALE.length);
    expectUntouched();
    expect(github.errors).toEqual([]);
  }
});

it("automatic sync leaves bulk deletions to the owner", async () => {
  const STATUS = "Note sync status";
  const d = await synced();
  const showStatus = () => d.run(`app.commands.executeCommandById("forge-vault-sync:sync-status")`);
  // The status is a live view.
  const expectStatus = async (...lines: string[]) => {
    await d.until("the status " + lines.join(", "), `
      const status = [...document.querySelectorAll(".modal")].find(e => e.querySelector(".modal-title")?.textContent === "${STATUS}");
      const lines = status?.innerText.split("\\n") ?? [];
      return ${JSON.stringify(lines)}.every(line => lines.includes(line))`, 60000);
    // A review would be open by now, and would have kept the sync from ending.
    expect(await dialogs(d)).toEqual([STATUS]);
  };
  const needsReview = ["Needs attention", "Review bulk changes · Sync now"];
  await d.turnOnAutomaticSync();
  await showStatus();
  await expectStatus("Idle");

  const { head } = github.repo;
  await deleteHere(d, STALE);
  await expectStatus(...needsReview);
  expect(github.repo.head).toBe(head);

  // Once the owner has approved, automatic sync goes on by itself.
  await d.clickInDialog(STATUS, "Sync now");
  await expectReview(d, PUSH, STALE);
  await d.clickInDialog(REVIEW, APPROVE);
  await expectSynced(d);
  expectBoth(d, KEPT);
  await showStatus();
  await expectStatus("Idle");

  await deleteOnGitHub(KEPT.slice(0, 2));
  await expectStatus(...needsReview);
  expect(d.files()).toEqual(KEPT);
  expect(github.paths()).toEqual(KEPT.slice(2));
  expect(github.errors).toEqual([]);
});
