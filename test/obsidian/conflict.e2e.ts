import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ANDROID_PATHS } from "./androidPaths";
import { REPOSITORY } from "./github";
import type { Device } from "./app";
import { device, github } from "./scenario";

const SYNCED = "Notes synced.";
const RESULTS_DIALOG = "Forge Vault Sync";
const REPORTS_DIALOG = "Note conflicts for " + REPOSITORY;

const edit = async (d: Device, path: string, text: string) => {
  await d.knows(path);
  await d.run(`await app.vault.modify(app.vault.getFileByPath(${JSON.stringify(path)}), ${JSON.stringify(text)})`);
};

/** The report survives a restart, and marking it reviewed removes the report but no file. */
async function reviewAfterRestart(d: Device, path: string, copy: string) {
  const files = () => d.files().map(file => [file, d.read(file)]);
  const before = files();
  await d.quit();
  await d.start();
  await d.clickSetting("Note conflicts", "Review");
  const report = await d.dialog(REPORTS_DIALOG);
  expect(report).toContain("Original · " + path);
  expect(report).toContain("Copy · " + copy);
  expect(report.match(/Mark reviewed/g)).toHaveLength(1);

  const none = "No conflicts awaiting review on this device.";
  await d.clickInDialog(REPORTS_DIALOG, "Mark reviewed");
  await expect.poll(() => d.dialog(REPORTS_DIALOG), { timeout: 30000 }).toBe(none);
  await d.closeSettings();
  await d.clickSetting("Note conflicts", "Review");
  expect(await d.dialog(REPORTS_DIALOG)).toBe(none);
  await d.closeSettings();
  expect(files()).toEqual(before);
}

/**
 * What the sync results offer for manual placement, as [heading, label, exact text of the download].
 * Closes the results.
 */
async function offered(d: Device) {
  await d.dialog(RESULTS_DIALOG);
  const find = `const modal = [...document.querySelectorAll(".modal")]
    .findLast(e => e.querySelector(".modal-title")?.textContent === "${RESULTS_DIALOG}");
    const versions = [...modal.querySelectorAll("details")];`;
  await d.run(find + `versions.forEach(e => { e.open = true; })`);
  await d.until("the downloads", find + `return versions.every(e => e.querySelector("a"))`);
  const versions = await d.run<string[][]>(find + `
    return Promise.all(versions.map(async e => {
      let heading = e;
      while (heading.tagName !== "H4") heading = heading.previousElementSibling;
      return [heading.textContent, e.querySelector("summary").textContent.split(" · ")[0],
        await (await fetch(e.querySelector("a").href)).text()];
    }))`);
  await d.run(find + `modal.querySelector(".modal-header-button").click()`);
  await d.until("the results to close", `return !document.querySelector(".modal")`);
  return versions;
}

it("the same line edited on two devices keeps both versions", async () => {
  const path = "Plan.md";
  const text = (line: string) => `# Plan\n\n${line}\n\nLast line, no newline`;
  const fromA = text("Leave on Monday, said A"), fromB = text("Leave on Friday, said B");
  const [a, b] = await Promise.all([device("A"), device("B")]);
  await a.connect();
  await b.connect();
  await a.run(`await app.vault.create("${path}", ${JSON.stringify(text("Leave some day"))})`);
  expect(await a.sync()).toBe(SYNCED);
  expect(await b.sync()).toBe(SYNCED);
  expect(b.read(path)).toBe(text("Leave some day"));

  await edit(a, path, fromA);
  await edit(b, path, fromB);
  expect(await a.sync()).toBe(SYNCED);
  expect(github.repo.read(path)).toBe(fromA);

  const told = await b.sync();
  let copy: string;
  if (process.platform === "linux") {
    // Linux can't replace a note safely, so the owner places the versions (docs/manual-sync.md).
    // Until then nothing changes on either side, however often B syncs.
    const { head } = github.repo;
    expect(told).toContain("Desktop pulls pending. Review and place files manually.");
    const versions = await offered(b);
    copy = versions[0]![0]!;
    expect(told).toContain(`Preserve your device version at ${copy} first.`);
    expect(versions).toEqual([
      [copy, "Place conflict copy", fromB],
      [path, "Device at scan", fromB],
      [path, "Place GitHub version", fromA],
    ]);
    await b.sync();
    expect(await offered(b)).toEqual(versions);
    expect(b.files()).toEqual([path, "README.md"]);
    expect(b.read(path)).toBe(fromB);
    expect(github.repo.head).toBe(head);
    expect(github.repo.read(path)).toBe(fromA);

    // The documented order: the copy, then the original out of the vault, then GitHub's version.
    writeFileSync(join(b.vault, copy), versions[0]![2]!, { flag: "wx" });
    const aside = join(b.vault, ".obsidian", "aside.md"); // not in the synced part of the vault
    renameSync(join(b.vault, path), aside);
    writeFileSync(join(b.vault, path), versions[2]![2]!, { flag: "wx" });
    // The owner made this copy, so there is no conflict left to report.
    expect(await b.sync()).toBe(SYNCED);
  } else {
    copy = b.files().find(file => file !== path && file !== "README.md")!;
    expect(told).toContain(`Conflict at ${path} saved as ${copy}`);
  }

  expect(copy).toMatch(/^Plan \(conflict \d{4}-\d\d-\d\d .+\)\.md$/);
  const bothKept = (d: Device) => {
    expect(d.files()).toEqual([copy, path, "README.md"].sort());
    expect(d.read(path)).toBe(fromA);
    expect(d.read(copy)).toBe(fromB);
  };
  bothKept(b);
  expect(github.paths()).toEqual(b.files());
  expect(github.repo.read(path)).toBe(fromA);
  expect(github.repo.read(copy)).toBe(fromB);
  if (process.platform !== "linux") await reviewAfterRestart(b, path, copy);

  // A gets the copy too, and then everything is settled.
  const { head } = github.repo;
  expect(await a.sync()).toBe(SYNCED);
  bothKept(a);
  expect(await b.sync()).toBe(SYNCED);
  expect(await a.sync()).toBe(SYNCED);
  bothKept(a);
  bothKept(b);
  expect(github.repo.head).toBe(head);
  expect(github.errors).toEqual([]);
});

it("neighbouring lines edited on this device and on GitHub end up in one note", async () => {
  const path = "Short.md";
  // Linux desktops leave updates to the owner. There, the Android code paths place the merged note.
  const a = await device("A", process.platform === "linux" ? ANDROID_PATHS : undefined);
  await a.connect();
  await a.run(`await app.vault.create("${path}", "first\\nlast")`);
  expect(await a.sync()).toBe(SYNCED);
  expect(github.repo.read(path)).toBe("first\nlast");

  await edit(a, path, "first\nlast my words");
  await github.repo.put(path, "NEW\nlast");
  expect(await a.sync()).toBe(SYNCED);
  const both = "NEW\nlast my words";
  expect(a.read(path)).toBe(both);
  expect(github.repo.read(path)).toBe(both);
  expect(a.files()).toEqual(["README.md", path]);
  expect(github.paths()).toEqual(["README.md", path]);
  await a.clickSetting("Note conflicts", "Review");
  expect(await a.dialog(REPORTS_DIALOG)).toBe("No conflicts awaiting review on this device.");
  await a.closeSettings();

  const { head } = github.repo;
  expect(await a.sync()).toBe(SYNCED);
  expect(github.repo.head).toBe(head);
  expect(github.errors).toEqual([]);
});

// The one conflict that every desktop, Linux included, settles and reports by itself.
it("a conflict report stays until it is reviewed", async () => {
  const a = await device("A");
  await a.connect();
  expect(await a.sync()).toBe(SYNCED);

  // The same name: a folder here, a file on GitHub.
  await a.run(`await app.vault.createFolder("Ideas"); await app.vault.create("Ideas/One.md", "from A\\n")`);
  await github.repo.put("Ideas", "from GitHub\n");
  const told = await a.sync();
  const copy = a.files().find(file => file.startsWith("Ideas ("))!;
  expect(copy).toMatch(/^Ideas \(conflict \d{4}-\d\d-\d\d remote\)$/);
  expect(told).toContain(`Conflict at Ideas saved on GitHub as ${copy}.`);
  expect(a.files()).toEqual([copy, "Ideas/One.md", "README.md"]);
  expect(a.read(copy)).toBe("from GitHub\n");
  expect(a.read("Ideas/One.md")).toBe("from A\n");
  expect(github.paths()).toEqual(a.files());
  for (const file of a.files()) expect(github.repo.read(file)).toBe(a.read(file));

  await reviewAfterRestart(a, "Ideas", copy);
  const { head } = github.repo;
  expect(await a.sync()).toBe(SYNCED);
  expect(github.repo.head).toBe(head);
  expect(github.errors).toEqual([]);
});
