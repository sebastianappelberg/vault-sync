import { expect, test, vi } from "vitest";
import type VaultSyncPlugin from "../src/main";
import type { Manual } from "../src/sync/manual";
import { SyncError } from "../src/sync/error";
import { runSync } from "../src/sync/ui";

const { modal, notice } = vi.hoisted(() => ({ modal: vi.fn(), notice: vi.fn() }));
vi.mock("obsidian", () => ({
  Platform: { isAndroidApp: true },
  Modal: class { constructor() { modal(); } },
  Notice: class { constructor(text: string, duration: number) { notice(text, duration); } },
}));

test("automatic sync preserves warnings, refuses approval without a dialog and passes library only when selected", async () => {
  const run = vi.fn<Manual["run"]>(async (_vault, _key, _device, report, approve, library) => {
    report({ status: "approval", skipped: [], approvals: [], conflicts: [{ path: "note", copy: "copy" }], losses: ["lost"] });
    await library?.review?.({ path: "book.pdf", head: "h", intended: "a", local: "b", remote: "a" });
    await library?.remove(["book.pdf"]);
    return await approve("me/test", []).then(() => {});
  });
  const basePlugin = {
    manual: { exclusive: (task: () => Promise<void>) => task(), run },
    getSecret: () => "fake", autoEnabled: () => true, settings: { deviceName: "Tablet" },
    app: { vault: { configDir: ".obsidian", adapter: { getFullPath: () => "/storage/emulated/0/test" } } },
  } as unknown as VaultSyncPlugin;
  expect(await runSync(basePlugin, false, { poll: false })).toBe("approval");
  expect(run.mock.calls[0]![5]).toBeUndefined();
  expect(await run.mock.calls[0]![4]("me/test", [])).toBe(false);
  expect(modal).not.toHaveBeenCalled();
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("saved as copy"), 0);
  expect(notice).toHaveBeenCalledWith(expect.stringContaining("lost was interrupted"), 0);

  notice.mockClear();
  const selectedPlugin = {
    ...basePlugin,
    app: {
      loadLocalStorage: (slot: string) => slot.includes("library") ? { mode: "all", folders: [] } : { id: 1, generation: "g", name: "me/test" },
      vault: basePlugin.app.vault,
    },
  } as unknown as VaultSyncPlugin;
  expect(await runSync(selectedPlugin, false, { poll: false })).toBe("approval");
  const lib = run.mock.calls[1]![5];
  expect(lib?.automatic).toBe(true);
  expect(lib?.selection).toEqual({ mode: "all", folders: [] });
  expect(await lib?.review?.({ path: "book.pdf", head: "h", intended: "a", local: "b", remote: "a" })).toBe(false);
  expect(await lib?.remove(["book.pdf"])).toBe(false);
  lib?.progress("Downloading book.pdf");
  lib?.pending("Waiting");
  expect(modal).not.toHaveBeenCalled();
  // Only conflict and loss notices fire; library progress/pending never emit notices in automatic mode.
  expect(notice).toHaveBeenCalledTimes(2);
});

test("automatic sync names held files and passes on only controlled failure messages", async () => {
  const run = vi.fn<Manual["run"]>();
  const plugin = {
    manual: { exclusive: (task: () => Promise<void>) => task(), run },
    getSecret: () => "fake", autoEnabled: () => true, settings: { deviceName: "Tablet" },
    app: { vault: { configDir: ".obsidian", adapter: { getFullPath: () => "/storage/emulated/0/test" } } },
  } as unknown as VaultSyncPlugin;
  run.mockImplementationOnce(async (_vault, _key, _device, report) => {
    report({ status: "approval", skipped: [], conflicts: [],
      approvals: [{ direction: "rollback", head: "h", expected: "x", observed: null, paths: ["gone.md"] }] });
  });
  expect(await runSync(plugin, false, { poll: false })).toEqual({ schedule: "missing", paths: ["gone.md"] });
  run.mockImplementationOnce(async (_vault, _key, _device, report) => {
    report({ status: "approval", skipped: [], conflicts: [], review: { head: "h", actions: [] },
      approvals: [{ direction: "rollback", head: "h", expected: "x", observed: null, paths: ["gone.md"] }] });
  });
  expect(await runSync(plugin, false, { poll: false })).toBe("pulls");
  run.mockRejectedValueOnce(new SyncError("Pending local removal of a.md"));
  expect(await runSync(plugin, false, { poll: false })).toEqual({ schedule: "retry", reason: "Pending local removal of a.md" });
  run.mockRejectedValueOnce(new Error("https://host/?signature=secret"));
  const hidden = await runSync(plugin, false, { poll: false });
  expect(hidden).toMatchObject({ schedule: "retry", reason: expect.stringContaining("Sync stopped") });
  expect(JSON.stringify(hidden)).not.toContain("secret");
});

test("automatic sync distinguishes missing credentials, idle polls and obstructed paths", async () => {
  const run = vi.fn<Manual["run"]>(async (_vault, _key, _device, report) => {
    report({ status: "synced", skipped: ["blocked.md"], approvals: [], conflicts: [] });
  });
  const plugin = {
    manual: { exclusive: (task: () => Promise<void>) => task(), run, unchanged: async () => true },
    getSecret: vi.fn().mockReturnValueOnce(null).mockReturnValue("fake"),
    autoEnabled: () => true, settings: { deviceName: "Tablet" },
    app: { vault: { configDir: ".obsidian", adapter: { getFullPath: () => "/storage/emulated/0/test" } } },
  } as unknown as VaultSyncPlugin;
  expect(await runSync(plugin, false, { poll: false })).toBe("key");
  expect(await runSync(plugin, false, { poll: false })).toBe("skipped");
  expect(await runSync(plugin, false, { poll: true })).toBe("unchanged");
  expect(run).toHaveBeenCalledOnce();
});

test("turning off automatic sync during a poll cancels the full pass without reporting a failure", async () => {
  const plugin = {
    manual: { exclusive: (task: () => Promise<void>) => task(), unchanged: async () => false },
    getSecret: () => "fake", autoEnabled: vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
  } as unknown as VaultSyncPlugin;
  expect(await runSync(plugin, false, { poll: true })).toBe("cancelled");
});
