import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { Device, download, RESULTS } from "./app";
import { startGitHub, type FakeGitHub } from "./github";

// Linux leaves pulled updates, deletions and nested notes to the owner.
const pullsEverything = process.platform !== "linux";
const SYNCED = "Notes synced.";

let github: FakeGitHub;
let devices: Device[];

async function device(name: string) {
  const d = new Device(name, github);
  devices.push(d);
  await d.start();
  return d;
}

beforeAll(async () => {
  rmSync(RESULTS, { recursive: true, force: true });
  await download();
}, 600000);

beforeEach(async () => {
  devices = [];
  github = await startGitHub();
});

afterEach(async ({ task }) => {
  try {
    if (task.result?.state === "fail") {
      mkdirSync(RESULTS, { recursive: true });
      const name = task.name.replace(/\W+/g, "-");
      writeFileSync(join(RESULTS, name + ".txt"), [...github.requests, ...github.errors].join("\n"));
      for (const d of devices) await d.screenshot(name + "-" + d.name);
    }
  } finally {
    // One device that can't be cleaned up must not leave the others running.
    const results = await Promise.allSettled(devices.map(d => d.dispose()));
    await github.close();
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
});

it("two devices connect in settings and sync notes both ways", async () => {
  await github.repo.put("From GitHub.md", "remote\n");
  const [a, b] = await Promise.all([device("A"), device("B")]);
  await a.connect();
  await b.connect();

  expect(await a.sync()).toBe(SYNCED);
  expect(a.files()).toEqual(["From GitHub.md", "README.md"]);

  await a.run(`await app.vault.create("From A.md", "one\\n")`);
  if (pullsEverything) {
    await a.run(`await app.vault.createFolder("Trips/2026");
      await app.vault.create("Trips/2026/Nested.md", "nested\\n")`);
  }
  expect(await a.sync()).toBe(SYNCED);
  expect(github.repo.read("From A.md")).toBe("one\n");
  expect(await b.sync()).toBe(SYNCED);
  expect(b.files()).toEqual(a.files());
  expect(b.read("From A.md")).toBe("one\n");

  await b.run(`await app.vault.create("From B.md", "two\\n")`);
  if (pullsEverything) {
    await b.knows("Trips/2026/Nested.md");
    await b.knows("From GitHub.md");
    await b.run(`await app.vault.modify(app.vault.getFileByPath("Trips/2026/Nested.md"), "edited on B\\n");
      await app.vault.delete(app.vault.getFileByPath("From GitHub.md"))`);
  }
  expect(await b.sync()).toBe(SYNCED);
  expect(await a.sync()).toBe(SYNCED);
  expect(a.read("From B.md")).toBe("two\n");
  if (pullsEverything) {
    expect(a.read("Trips/2026/Nested.md")).toBe("edited on B\n");
    expect(a.read("From GitHub.md")).toBeNull();
  }
  expect(a.files()).toEqual(b.files());
  expect(github.paths()).toEqual(a.files());
  expect(github.errors).toEqual([]);
});

it("a sync interrupted by a crash recovers after a restart", async () => {
  // Counts refused attempts too.
  const pushAttempts = () => github.requests.filter(r => r.startsWith("PATCH ")).length;
  const a = await device("A");
  await a.connect();
  expect(await a.sync()).toBe(SYNCED);
  // The connection and key survive a normal restart.
  await a.quit();
  await a.start();

  // Upload: main has moved, but the crash comes before the device hears of it.
  await a.run(`await app.vault.create("Uploaded.md", "from A\\n")`);
  const pushed = github.hold("PATCH", /\/git\/refs\/heads\/main$/, true);
  await a.startSync();
  await pushed;
  await a.kill();
  expect(github.repo.read("Uploaded.md")).toBe("from A\n");
  await a.start();
  expect(await a.sync()).toBe(SYNCED);
  expect(pushAttempts()).toBe(1);
  expect(a.files()).toEqual(["README.md", "Uploaded.md"]);
  expect(a.read("Uploaded.md")).toBe("from A\n");

  // Download: between two notes. The engine saves its intent for a note, then checks main
  // once more before it writes. So the first check after a note has landed is the next one's.
  const names = ["One.md", "Two.md", "Three.md"];
  for (const name of names) await github.repo.put(name, name + "\n");
  const landed = () => names.filter(name => a.read(name) !== null);
  const between = github.hold("GET", /\/git\/ref\/heads\/main$/, false, () => landed().length > 0);
  await a.startSync();
  await between;
  await a.kill();
  expect(landed()).toHaveLength(1);
  await a.start();
  expect(await a.sync()).toBe(SYNCED);
  for (const name of names) expect(a.read(name)).toBe(name + "\n");

  // Nothing was lost, changed, copied or sent twice.
  expect(a.files()).toEqual(["One.md", "README.md", "Three.md", "Two.md", "Uploaded.md"]);
  expect(github.paths()).toEqual(a.files());
  for (const path of a.files()) expect(a.read(path)).toBe(github.repo.read(path));
  expect(github.repo.read("Uploaded.md")).toBe("from A\n");
  expect(pushAttempts()).toBe(1);
  expect(github.errors).toEqual([]);
});
