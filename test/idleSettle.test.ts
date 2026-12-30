import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { App } from "obsidian";
import type VaultSyncPlugin from "../src/main";
import { blobSha } from "../src/engine";
import { SETTLED_AFTER } from "../src/engine/settle";
import { Scheduler } from "../src/sync/scheduler";
import { connection, Journal } from "../src/sync/store";
import { runSync } from "../src/sync/ui";
import { bytes, device, server } from "./manualHarness";
import { newRun } from "./run";

vi.mock("obsidian", () => ({
  Platform: { isAndroidApp: true },
  Modal: class {}, Notice: class {}, Setting: class {},
}));

// A write on Android or iOS settles when a scan finds it intact 5 minutes later. An idle poll scans
// nothing, so it has to ask for that scan.
const NOTE = "n.md", POLL = 20000, asks = { status: "approval", approvals: [{ direction: "rollback", paths: [NOTE] }] };
let passed = 0;
beforeEach(() => {
  passed = 0;
  const wall = Date.now.bind(Date), up = performance.now.bind(performance);
  vi.spyOn(Date, "now").mockImplementation(() => wall() + passed);
  vi.spyOn(performance, "now").mockImplementation(() => up() + passed);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

/** A tablet that has just written a note from GitHub. */
async function pulled() {
  const s = await server(), d = await device(s);
  await s.put(NOTE, "from GitHub");
  expect((await d.run()).status).toBe("synced");
  const journal = new Journal(connection(d.app as unknown as App)!);
  /** Idle polls only. Returns how many of them ran a full pass. */
  const idle = async (ms: number) => {
    let passes = 0;
    for (const end = passed + ms; passed < end;) {
      passed += POLL;
      if (await d.manual.unchanged("fake")) continue;
      passes++;
      await d.run();
    }
    return passes;
  };
  const effects = async () => (await journal.load()).effects ?? [];
  const change = async (to: (effect: Awaited<ReturnType<typeof effects>>[number]) => object) => {
    const state = await journal.load();
    await journal.save({ ...state, effects: state.effects!.map(e => ({ ...e, ...to(e) })) });
  };
  return { s, d, journal, idle, effects, change };
}

it.each(["this", "an older"])("settles while idle, with one pass, what %s version wrote", async version => {
  const { s, d, idle, effects, change } = await pulled();
  if (version === "an older") {
    await change(() => ({ run: undefined, since: undefined }));
    await d.run();
  }
  expect(await idle(SETTLED_AFTER - 2 * POLL)).toBe(0);
  expect(await effects()).not.toEqual([]);
  expect(await idle(4 * SETTLED_AFTER)).toBe(1);
  expect(await effects()).toEqual([]);
  // The first look after a restart finds an edit, as after a power cut.
  newRun();
  d.files.set(NOTE, bytes("edited"));
  expect((await d.run()).status).toBe("synced");
  expect(s.read(NOTE)).toBe("edited");
});

it.each([false, true])("keeps the original deadline across an unchanged pass (restart: %s)", async restart => {
  const { d, idle, effects } = await pulled();
  passed += SETTLED_AFTER - 3 * POLL;
  if (restart) newRun();
  expect((await d.run()).status).toBe("synced");
  expect(await idle(2 * POLL)).toBe(0);
  expect(await idle(POLL)).toBe(1);
  expect(await effects()).toEqual([]);
  expect(await idle(SETTLED_AFTER)).toBe(0);
});

it.each([false, true])("scans once even with an unreadable note (due during a pass: %s)", async during => {
  const { d, idle, effects } = await pulled();
  const scan = d.vault.scan.bind(d.vault);
  vi.spyOn(d.vault, "scan").mockImplementation(async (...args) =>
    (await scan(...args)).map(entry => entry.path === NOTE ? { path: NOTE, kind: "unmanaged" } : entry));
  if (during) {
    passed += SETTLED_AFTER - POLL;
    // README.md was intact at the scan but reaches five minutes before the pass finishes.
    vi.spyOn(d.vault, "tidy").mockImplementationOnce(async () => { passed += 2 * POLL; });
    await d.run();
    expect(await effects()).toHaveLength(2);
  } else {
    expect(await idle(SETTLED_AFTER - POLL)).toBe(0);
  }
  expect(await idle(POLL)).toBe(1);
  expect(await effects()).toMatchObject([{ path: NOTE }]);
  expect(await idle(2 * SETTLED_AFTER)).toBe(0);
});

it("does not keep retrying an unreadable record with no usable start time", async () => {
  const { d, idle, change } = await pulled();
  await change(e => ({ since: e.path === NOTE ? undefined :
    { run: "previous", wall: Date.now() + 10 * SETTLED_AFTER, up: 0 } }));
  const scan = d.vault.scan.bind(d.vault);
  vi.spyOn(d.vault, "scan").mockImplementation(async (...args) =>
    (await scan(...args)).map(({ path }) => ({ path, kind: "unmanaged" })));
  await d.run();
  expect(await idle(3 * SETTLED_AFTER)).toBe(0);
});

it("makes no pass for what time can't settle", async () => {
  const unknown = await pulled();
  await unknown.change(() => ({ run: null, since: undefined }));
  await unknown.d.run();
  expect(await unknown.idle(4 * SETTLED_AFTER)).toBe(0);
  expect(await unknown.effects()).not.toEqual([]);

  const placed = await pulled(), sha = await blobSha(bytes("from GitHub"));
  await placed.change(e => e.path === NOTE ? {} : { run: null });
  await placed.journal.save({ ...await placed.journal.load(), notePlacements: [[NOTE, sha, sha]] });
  await placed.d.run();
  expect(await placed.idle(4 * SETTLED_AFTER)).toBe(0);

  // The owner's change is on GitHub already, so there is nothing to publish or to wait for.
  const same = await pulled();
  same.d.files.set(NOTE, bytes("same"));
  await same.s.put(NOTE, "same");
  await same.change(e => e.path === NOTE ? {} : { run: null });
  await same.d.run();
  expect(await same.effects()).toContainEqual(expect.objectContaining({ path: NOTE, seen: await blobSha(bytes("same")) }));
  expect(await same.idle(4 * SETTLED_AFTER)).toBe(0);

  const desktop = await pulled();
  Object.defineProperty(desktop.d.vault, "run", { value: undefined });
  await desktop.d.run();
  expect(await desktop.idle(4 * SETTLED_AFTER)).toBe(0);
});

it("settles others next to a file under review, which causes no passes and keeps its question", async () => {
  const { s, d, idle, effects } = await pulled();
  newRun();
  Object.defineProperty(d.vault, "run", { value: "another run" });
  d.files.set(NOTE, bytes("torn"));
  expect(await d.run()).toMatchObject(asks);
  expect(await idle(4 * SETTLED_AFTER)).toBe(1); // for README.md
  expect(await effects()).toMatchObject([{ path: NOTE }]);
  expect(await d.run()).toMatchObject(asks);
  expect(s.read(NOTE)).toBe("from GitHub");
});

it("settles through automatic sync, without an edit or a change on GitHub", async () => {
  const { d, effects } = await pulled();
  // Obsidian has locks, Node only since version 24. Without them every sync fails.
  vi.stubGlobal("navigator", { locks: { request: (_name: string, _options: unknown, task: (lock: object) => unknown) => task({}) } });
  const plugin = { manual: d.manual, getSecret: () => "fake", autoEnabled: () => true, settings: { deviceName: "Tablet" },
    app: { ...d.app, vault: d.host, workspace: { iterateAllLeaves: () => {} } } } as unknown as VaultSyncPlugin;
  const results: unknown[] = [];
  const run = vi.fn(async (poll: boolean) => {
    const result = await runSync(plugin, false, { poll });
    results.push(result);
    return result;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const scheduler = new Scheduler(run);
  try {
    scheduler.foreground(true);
    scheduler.network(true);
    scheduler.enable(true, "test");
    for (let i = 0; i < 40; i++) {
      const before = results.length;
      passed += POLL;
      vi.advanceTimersByTime(2 * POLL);
      await vi.waitFor(() => expect(results.length).toBeGreaterThan(before));
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally { scheduler.stop(); }
  expect(await effects()).toEqual([]);
  // The one that starts automatic sync, and the one that settles.
  expect(results.filter(r => r !== "unchanged")).toEqual(["done", "done"]);
});
