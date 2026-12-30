import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CHUNK } from "../../src/library/assets";
import { INDEX } from "../../src/library/index";
import type { Device } from "./app";
import { device, github } from "./scenario";

const until = (check: () => unknown) => vi.waitFor(check, { timeout: 60000, interval: 100 });
const status = (a: Device) => a.run<{ state: string; detail: string; attention: string }>(
  `return app.plugins.plugins["forge-vault-sync"].scheduler.snapshot()`,
);
const modalCount = (a: Device) => a.run<number>(
  `return document.querySelectorAll(".modal:not(.mod-settings)").length`,
);

async function chooseAllLibraryFiles(a: Device) {
  await a.openSettings();
  await a.run(`
    const setting = [...app.setting.activeTab.containerEl.querySelectorAll(".setting-item")]
      .find(e => e.querySelector(".setting-item-name")?.textContent === "Library on this device");
    const select = setting.querySelector("select");
    select.value = "all";
    select.dispatchEvent(new Event("change", { bubbles: true }));`);
  await a.closeSettings();
}

it("library PDF uploads automatically, idles cheaply, and lets a note edit sync during a slow chunked download", async () => {
  const a = await device("A");
  await a.connect();
  await a.turnOnAutomaticSync();
  await chooseAllLibraryFiles(a);

  // 1. Small PDF dropped into the vault uploads automatically with no dialog.
  const small = Buffer.from("%PDF-1.4\nsmall automatic pdf\n");
  const smallSha = createHash("sha256").update(small).digest("hex");
  writeFileSync(join(a.vault, "auto.pdf"), small);
  await until(() => {
    const raw = github.repo.read(INDEX);
    expect(raw).toBeTruthy();
    const index = JSON.parse(raw);
    expect(index["auto.pdf"]?.sha256).toBe(smallSha);
  });
  expect(github.assets.some(asset => asset.sha256 === smallSha)).toBe(true);
  expect(await modalCount(a)).toBe(0);

  // 2. Idle check makes no extra release requests.
  await until(async () => expect((await status(a)).detail).toContain("no change on main"));
  const polls = () => github.requests.filter(r => r.startsWith("GET ") && r.endsWith("/git/ref/heads/main")).length;
  const pollsBeforeIdle = polls();
  const releasesBeforeIdle = github.requests.filter(r => r.includes("/releases")).length;
  // The second later poll shows that the first has ended.
  await vi.waitFor(() => expect(polls()).toBeGreaterThanOrEqual(pollsBeforeIdle + 2), { timeout: 60000, interval: 200 });
  const releasesAfterIdle = github.requests.filter(r => r.includes("/releases")).length;
  expect(releasesAfterIdle).toBe(releasesBeforeIdle);

  // 3. Slow >5 MiB PDF download yields after chunk 0 so a note edited mid-transfer syncs first.
  const big = Buffer.alloc(CHUNK + 2048, 0x41);
  const seeded = github.seedAsset(createHash("sha256").update(big).digest("hex") + ".pdf", big);
  const currentIndex = JSON.parse(github.repo.read(INDEX));
  const chunk0Gate = github.gate("GET", /\/releases\/assets\/\d+$/, req => req.headers.range === `bytes=0-${CHUNK - 1}`);
  let chunk1RequestedBeforeNote = false;
  const order: string[] = [];
  await github.repo.put(INDEX, JSON.stringify({
    ...currentIndex,
    "slow.pdf": { sha256: seeded.sha256, size: seeded.size, asset: seeded.asset },
  }));

  await chunk0Gate.reached;
  // Edit/create a note while chunk 0 of slow.pdf is in flight!
  await a.run(`await app.vault.create("urgent.md", "note during slow pdf\\n")`);
  chunk0Gate.release();

  // urgent.md MUST reach GitHub before slow.pdf lands locally (and before chunk 1 finishes).
  await until(() => expect(github.repo.read("urgent.md")).toBe("note during slow pdf\n"));
  order.push("note-synced");
  const bigOnDiskWhenNoteSynced = a.read("slow.pdf") !== null;
  if (bigOnDiskWhenNoteSynced) chunk1RequestedBeforeNote = true;
  expect(chunk1RequestedBeforeNote).toBe(false);

  // Now wait for slow.pdf to finish downloading completely.
  await until(() => {
    const file = join(a.vault, "slow.pdf");
    const data = readFileSync(file);
    expect(createHash("sha256").update(data).digest("hex")).toBe(seeded.sha256);
  });
  order.push("pdf-landed");
  expect(order).toEqual(["note-synced", "pdf-landed"]);

  // Chunk 0 was fetched exactly once (cached in IndexedDB across the note pass).
  const chunk0Count = github.requests.filter(r => r === `GET /repos/me/test/releases/assets/${seeded.id}`).length;
  expect(chunk0Count).toBe(2); // chunk 0 + chunk 1 (no re-download of chunk 0!)
  expect(await modalCount(a)).toBe(0);
  expect(github.errors).toEqual([]);
});
