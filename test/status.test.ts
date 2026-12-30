import { expect, test, vi } from "vitest";
import type VaultSyncPlugin from "../src/main";
import { Scheduler } from "../src/sync/scheduler";
import type { Manual } from "../src/sync/manual";
import { showSyncStatus, syncNow } from "../src/sync/ui";

const elements: Row[] = [];
const modals: Array<{ closed: boolean; close(): void }> = [];
class Row {
  constructor(public textContent = "") {}
  disabled = false;
  createDiv() { return new Row(); }
  createEl(_tag: string, options?: { text: string }) {
    const row = new Row(options?.text);
    elements.push(row);
    return row;
  }
  setText(text: string) { this.textContent = text; }
  toggle() {}
  onclick?: () => void;
}

vi.mock("obsidian", () => ({
  Platform: { isAndroidApp: true },
  Notice: class {},
  Modal: class {
    contentEl = new Row();
    closed = false;
    setTitle() {}
    open() {}
    onClose() {}
    close() {
      if (this.closed) return;
      this.closed = true;
      this.onClose();
    }
    constructor() { modals.push(this); }
  },
}));

test("opening status only observes live changes until Sync now is pressed", async () => {
  vi.useFakeTimers();
  try {
    const run = vi.fn(async () => "done" as const);
    const scheduler = new Scheduler(run);
    const manual = vi.spyOn(scheduler, "manual").mockResolvedValue(undefined);
    const before = elements.length;
    const text = () => elements.slice(before).map(el => el.textContent).join(" ");
    showSyncStatus({ scheduler } as VaultSyncPlugin);
    expect(vi.getTimerCount()).toBe(0);
    expect(text()).toContain("Automatic sync off");
    expect(run).not.toHaveBeenCalled();
    expect(manual).not.toHaveBeenCalled();

    run.mockRejectedValueOnce(Error("private.md"));
    scheduler.foreground(true);
    scheduler.enable(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(text()).toContain("Next retry");
    expect(text()).not.toContain("private.md");
    await vi.advanceTimersByTimeAsync(5000);
    expect(text()).not.toContain("Next retry");
    expect(text()).toContain("cause is unknown");
    expect(text()).toContain("Idle");
    scheduler.enable(false);
    elements.slice(before).find(el => el.textContent === "Sync now")!.onclick!();
    expect(manual).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

test("status updates reactively without timers and unsubscribes on close or stop", async () => {
  const scheduler = new Scheduler(async () => "done");
  const before = elements.length;
  const modalBefore = modals.length;
  const view = () => elements.slice(before);
  const text = () => view().map(el => el.textContent).join(" ");
  const syncButton = () => view().find(el => el.textContent === "Sync now")!;

  showSyncStatus({ scheduler } as VaultSyncPlugin);
  const modal = modals[modalBefore]!;
  expect(text()).toContain("Automatic sync off");
  expect(syncButton().disabled).toBe(false);

  scheduler.network(false);
  let finish!: (value: "done") => void;
  const run = scheduler.manual(() => new Promise(resolve => { finish = resolve; }));
  expect(text()).toContain("Manual sync queued");
  expect(syncButton().disabled).toBe(true);
  await Promise.resolve();
  expect(text()).toContain("Syncing");
  expect(syncButton().disabled).toBe(true);

  finish("done");
  await run;
  expect(text()).not.toContain("None yet");
  expect(text()).toContain("Last successful full note sync this session");
  expect(syncButton().disabled).toBe(false);

  scheduler.foreground(true);
  scheduler.enable(true);
  expect(text()).toContain("Device reports offline");

  modal.close();
  const snapshotAfterClose = text();
  scheduler.network(true);
  expect(text()).toBe(snapshotAfterClose);

  const beforeSecond = elements.length;
  const secondModalIndex = modals.length;
  showSyncStatus({ scheduler } as VaultSyncPlugin);
  const secondModal = modals[secondModalIndex]!;
  expect(secondModal.closed).toBe(false);
  scheduler.stop();
  expect(secondModal.closed).toBe(true);
  expect(elements.slice(beforeSecond).map(el => el.textContent).join(" ")).not.toContain("Stopped");

  const thirdModalIndex = modals.length;
  showSyncStatus({ scheduler } as VaultSyncPlugin);
  expect(modals[thirdModalIndex]!.closed).toBe(true);
});

test.each([
  { enabled: true, skipped: false },
  { enabled: true, skipped: true },
  { enabled: false, skipped: false },
])("library failure preserves note status (automatic = $enabled, skipped = $skipped)", async ({ enabled, skipped }) => {
  vi.useFakeTimers();
  try {
    const automatic = vi.fn(async () => "done" as const);
    const scheduler = new Scheduler(automatic);
    scheduler.foreground(true);
    scheduler.enable(enabled, "one");
    if (!enabled) {
      await scheduler.manual(async () => "done");
      await scheduler.manual(async () => "history");
      await vi.advanceTimersByTimeAsync(1000);
    }
    const noteTime = Date.now();
    const run: Manual["run"] = async (_vault, _key, _device, report, _approve, library) => {
      expect(library?.selection.mode).toBe("all");
      report({ status: "synced", skipped: skipped ? ["private.md"] : [], approvals: [], conflicts: [] });
      vi.setSystemTime(noteTime + 30000);
      throw Error("private library transfer payload");
    };
    const plugin = {
      scheduler, manual: { exclusive: (task: () => Promise<void>) => task(), run },
      getSecret: () => "fake", settings: { deviceName: "Tablet" },
      app: {
        loadLocalStorage: (slot: string) => slot.includes("library") ? { mode: "all" } :
          { id: 1, generation: "one", name: "me/test" },
        vault: { configDir: ".obsidian", adapter: { getFullPath: () => "/storage/emulated/0/test" } },
      },
    } as unknown as VaultSyncPlugin;
    await syncNow(plugin);
    expect(scheduler.snapshot()).toMatchObject({
      lastSuccess: skipped ? undefined : noteTime,
      attention: skipped ? expect.stringContaining("Paths skipped") : "",
      detail: "Notes synced. Library transfer did not finish.",
      lastRetry: enabled ? undefined : { at: noteTime - 1000, reason: expect.stringContaining("last recorded commit") },
      nextRetry: undefined,
      libraryRetry: { at: noteTime + 30000, reason: expect.stringContaining("Sync stopped") },
      libraryNextRetry: enabled ? noteTime + 35000 : undefined,
    });
    expect(JSON.stringify(scheduler.snapshot())).not.toContain("private");
    await vi.advanceTimersByTimeAsync(5000);
    if (enabled) expect(automatic).toHaveBeenCalledWith(false);
    else expect(automatic).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

test("manual history retry queued behind automatic sync explains the same failure", async () => {
  vi.useFakeTimers();
  try {
    let finish!: (result: "history") => void;
    const scheduler = new Scheduler(() => new Promise<"history">(resolve => { finish = resolve; }));
    scheduler.foreground(true);
    scheduler.enable(true);
    await vi.advanceTimersByTimeAsync(0);
    const run = vi.fn<Manual["run"]>(async (_vault, _key, _device, report) => {
      report({ status: "retry", retryReason: "history", approvals: [], conflicts: [], skipped: [] });
    });
    const plugin = {
      scheduler, manual: { exclusive: (task: () => Promise<void>) => task(), run },
      getSecret: () => "fake", settings: {},
      app: { loadLocalStorage: () => undefined,
        vault: { configDir: ".obsidian", adapter: { getFullPath: () => "/storage/emulated/0/test" } } },
    } as unknown as VaultSyncPlugin;
    const before = elements.length;
    const queued = syncNow(plugin);
    expect(run).not.toHaveBeenCalled();
    finish("history");
    await queued;
    expect(run).toHaveBeenCalledOnce();
    const text = elements.slice(before).map(el => el.textContent).join(" ");
    expect(text).toContain("last recorded commit");
    expect(text).toContain(scheduler.snapshot().lastRetry!.reason);
    expect(text).not.toContain("branch protection");
    expect(scheduler.snapshot().lastSuccess).toBeUndefined();
    scheduler.stop();
  } finally { vi.useRealTimers(); }
});

test("status names every library file that waits or failed, with its own reason", async () => {
  vi.useFakeTimers();
  try {
    const waiting = ["a", "b", "c", "d", "e"].map(n => `Books/${n}.pdf`);
    const failed = ["v", "w", "x", "y", "z"].map(n => ({ path: `Books/${n}.pdf`, reason: `Reason ${n}.` }));
    const results = [{ attention: waiting, failed, retrying: true, retryReason: failed[0]!.reason }, { attention: [], failed: [], ok: true }];
    const scheduler = new Scheduler(async () => ({ schedule: "done", library: results.shift() }));
    const before = elements.length;
    const text = () => elements.slice(before).map(el => el.textContent).join("\n");
    showSyncStatus({ scheduler } as VaultSyncPlugin);
    scheduler.foreground(true);
    scheduler.enable(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.snapshot().attention).toBe("Library needs Sync now");
    for (const path of waiting) expect(text()).toContain("\n" + path + "\n");
    for (const { path, reason } of failed) expect(text()).toContain("\n" + path + " · " + reason + "\n");
    scheduler.edit();
    await vi.advanceTimersByTimeAsync(2000);
    expect(text()).not.toContain("Books/");
    scheduler.stop();
  } finally {
    vi.useRealTimers();
  }
});
