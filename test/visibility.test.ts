import { afterEach, beforeEach, expect, test, vi } from "vitest";
import VaultSyncPlugin from "../src/main";
import { showSyncStatus, syncNow } from "../src/sync/ui";

const { platform, settingTabs, runSyncMock, modals, El } = vi.hoisted(() => {
  class El {
    children: El[] = [];
    textContent: string;
    disabled = false;
    onclick?: () => void;
    constructor(text = "") { this.textContent = text; }
    createDiv() { return this.createEl("div"); }
    createEl(_tag: string, options?: { text?: string }) {
      const el = new El(options?.text);
      this.children.push(el);
      return el;
    }
    setText(text: string) { this.textContent = text; }
    toggle() {}
    empty() { this.children = []; }
    all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
  }
  return {
    El,
    platform: { isDesktopApp: false, isAndroidApp: false, isIosApp: false },
    settingTabs: [] as { display(): void; containerEl: InstanceType<typeof El> }[],
    runSyncMock: vi.fn(async (_plugin: unknown, _manual: boolean, automatic?: { poll: boolean }) =>
      automatic?.poll ? "unchanged" as const : "done" as const),
    modals: [] as { contentEl: InstanceType<typeof El>; onClose(): void; close(): void }[],
  };
});

vi.mock("obsidian", () => ({
  Platform: platform,
  apiVersion: "test",
  requestUrl: vi.fn(),
  Plugin: class {
    constructor(readonly app: unknown) {}
    addSettingTab(tab: { display(): void; containerEl: InstanceType<typeof El> }) {
      settingTabs.push(tab);
    }
    addCommand() {}
    register() {}
    registerObsidianProtocolHandler() {}
    async loadData() { return null; }
    async saveData() {}
  },
  PluginSettingTab: class {
    containerEl = new El();
    constructor(readonly app: unknown, readonly plugin: unknown) {}
  },
  Notice: class {},
  Modal: class {
    contentEl = new El();
    closed = false;
    constructor() { modals.push(this); }
    setTitle() {}
    open() {}
    onClose() {}
    close() {
      if (this.closed) return;
      this.closed = true;
      this.onClose();
    }
  },
  Setting: class {
    setName() { return this; }
    setDesc() { return this; }
    addButton() { return this; }
    addText() { return this; }
    addTextArea() { return this; }
    addDropdown() { return this; }
    addToggle() { return this; }
  },
}));

vi.mock("../src/sync/ui", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/sync/ui")>();
  return { ...actual, runSync: runSyncMock };
});

vi.mock("../src/device/modal", () => ({
  registerDeviceSetup: () => undefined,
}));

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

type Target = "window" | "document";

function setupPlugin(kind: "desktop" | "android" | "ios", initialHidden = false) {
  platform.isDesktopApp = kind === "desktop";
  platform.isAndroidApp = kind === "android";
  platform.isIosApp = kind === "ios";

  const doc = { hidden: initialHidden };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("navigator", { onLine: true });

  const domHandlers = new Map<string, (() => void)[]>();
  const vaultHandlers = new Map<string, ((file: { path: string }, old?: string) => void)[]>();
  const local = new Map<string, unknown>([
    ["forge-vault-sync:connection-v1", { id: 1, generation: "gen-1", name: "me/test" }],
    ["forge-vault-sync:auto", "gen-1"],
  ]);

  const app = {
    loadLocalStorage: (key: string) => local.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => {
      if (value === null) local.delete(key);
      else local.set(key, value);
    },
    vault: {
      configDir: ".obsidian",
      adapter: { getFullPath: () => kind === "ios" ? "/var/mobile/Containers/Data/Application/1234/Documents/Vault" : "/storage/emulated/0/Vault" },
      on: (event: string, handler: (file: { path: string }, old?: string) => void) => {
        const list = vaultHandlers.get(event) ?? [];
        list.push(handler);
        vaultHandlers.set(event, list);
        return {};
      },
    },
    workspace: {
      onLayoutReady: (cb: () => void) => cb(),
    },
  };

  const manualRun = vi.fn(async (_vault: unknown, _key: unknown, _device: unknown, report: (r: unknown) => void) => {
    report({ status: "synced", skipped: [], approvals: [], conflicts: [] });
  });
  const plugin = new VaultSyncPlugin(app as never, { id: "forge-vault-sync", version: "0.3.19" } as never);
  Object.assign(plugin, {
    registerEvent: vi.fn(),
    getSecret: () => "fake",
    manual: {
      exclusive: (task: () => Promise<void>) => task(),
      run: manualRun,
      expiry: { warning: () => undefined },
    },
    registerDomEvent: (target: unknown, event: string, handler: () => void) => {
      const name: Target = target === doc ? "document" : "window";
      const key = `${name}:${event}`;
      const list = domHandlers.get(key) ?? [];
      list.push(handler);
      domHandlers.set(key, list);
    },
  });

  const emitDom = (target: Target, event: string) => {
    for (const handler of domHandlers.get(`${target}:${event}`) ?? []) handler();
  };
  const emitVault = (event: string, path: string, old?: string) => {
    for (const handler of vaultHandlers.get(event) ?? []) handler({ path }, old);
  };
  const setHidden = (hidden: boolean, fire = false) => {
    doc.hidden = hidden;
    if (fire) emitDom("document", "visibilitychange");
  };

  return { plugin, doc, emitDom, emitVault, setHidden, domHandlers, manualRun };
}

beforeEach(() => {
  vi.useFakeTimers();
  runSyncMock.mockClear();
  settingTabs.length = 0;
  modals.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("desktop stays active when starting hidden or receiving visibilitychange hidden", async () => {
  const { plugin, emitVault, setHidden } = setupPlugin("desktop", true);
  try {
    await plugin.onload();
    expect(plugin.scheduler.snapshot().state).not.toBe("Paused in background");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    expect(runSyncMock.mock.calls[0]![2]).toEqual({ poll: false });

    setHidden(true, true);
    expect(plugin.scheduler.snapshot().state).not.toBe("Paused in background");

    emitVault("modify", "Notes/a.md");
    await tick(1999);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
    expect(runSyncMock.mock.calls[1]![2]).toEqual({ poll: false });

    await tick(20000);
    expect(runSyncMock).toHaveBeenCalledTimes(3);
    expect(runSyncMock.mock.calls[2]![2]).toEqual({ poll: true });

    await tick(20000);
    expect(runSyncMock).toHaveBeenCalledTimes(4);
    expect(runSyncMock.mock.calls[3]![2]).toEqual({ poll: true });
  } finally {
    plugin.scheduler.stop();
  }
});

test("desktop visibilitychange and focus trigger at most one prompt conditional check after 5s", async () => {
  const { plugin, emitDom, setHidden } = setupPlugin("desktop", true);
  try {
    await plugin.onload();
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(1);

    // Within 5s of finishing: neither event triggers an extra check.
    await tick(4999);
    setHidden(false, true);
    emitDom("window", "focus");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(1);

    // After 5s: visibilitychange followed immediately by focus produces exactly one conditional poll.
    await tick(1);
    setHidden(false, true);
    emitDom("window", "focus");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
    expect(runSyncMock.mock.calls[1]![2]).toEqual({ poll: true });

    // Focus triggers a check after 5s even if document.hidden is still stuck true.
    setHidden(true, true);
    await tick(5000);
    emitDom("window", "focus");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(3);
    expect(runSyncMock.mock.calls[2]![2]).toEqual({ poll: true });

    // Opening status on desktop does not trigger a run.
    showSyncStatus(plugin);
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(3);
  } finally {
    plugin.scheduler.stop();
  }
});

test.each(["android", "ios"] as const)("%s pauses in background when hidden and ignores edits and polls", async kind => {
  const { plugin, emitVault, setHidden } = setupPlugin(kind, false);
  try {
    await plugin.onload();
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(1);

    setHidden(true, true);
    expect(plugin.scheduler.snapshot().state).toBe("Paused in background");

    emitVault("modify", "Notes/a.md");
    await tick(60000);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
  } finally {
    plugin.scheduler.stop();
  }
});

test.each(["android", "ios"] as const)("%s recovers from missed visibilitychange on focus, edit, status, syncNow, refreshAuto and settings", async kind => {
  const { plugin, emitDom, emitVault, setHidden, manualRun } = setupPlugin(kind, false);
  try {
    await plugin.onload();
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(1);

    // 1. Focus recovers from missed visibilitychange.
    setHidden(true, true);
    expect(plugin.scheduler.snapshot().state).toBe("Paused in background");
    setHidden(false, false);
    emitDom("window", "focus");
    expect(plugin.scheduler.snapshot().state).not.toBe("Paused in background");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(2);

    // 2. Vault edit recovers from missed visibilitychange while keeping the 2s debounce.
    setHidden(true, true);
    setHidden(false, false);
    emitVault("modify", "Notes/a.md");
    expect(plugin.scheduler.snapshot().state).toBe("Changes pending");
    await tick(1999);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
    await tick(1);
    expect(runSyncMock).toHaveBeenCalledTimes(3);

    // 3. Opening showSyncStatus recovers immediately so status does not show Paused in background.
    setHidden(true, true);
    setHidden(false, false);
    showSyncStatus(plugin);
    expect(modals.at(-1)!.contentEl.all().map(el => el.textContent).join(" ")).not.toContain("Paused in background");
    expect(plugin.scheduler.snapshot().state).not.toBe("Paused in background");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(4);

    // 4. syncNow runs manual sync once and leaves automatic sync active (no extra auto run).
    setHidden(true, true);
    setHidden(false, false);
    await syncNow(plugin);
    expect(manualRun).toHaveBeenCalledTimes(1);
    expect(runSyncMock).toHaveBeenCalledTimes(4);
    expect(plugin.scheduler.snapshot().state).not.toBe("Paused in background");

    // 5. refreshAuto recovers.
    setHidden(true, true);
    setHidden(false, false);
    plugin.refreshAuto();
    expect(plugin.scheduler.snapshot().state).not.toBe("Paused in background");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(5);

    // 6. Opening settings tab recovers.
    setHidden(true, true);
    setHidden(false, false);
    settingTabs[0]!.display();
    expect(plugin.scheduler.snapshot().state).not.toBe("Paused in background");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(6);

    // 7. online event recovers.
    setHidden(true, true);
    setHidden(false, false);
    emitDom("window", "online");
    expect(plugin.scheduler.snapshot().state).not.toBe("Paused in background");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(7);
  } finally {
    plugin.scheduler.stop();
  }
});

test.each(["android", "ios"] as const)("%s stays paused when document.hidden is still true and avoids extra runs when already active", async kind => {
  const { plugin, emitDom, emitVault, setHidden } = setupPlugin(kind, true);
  try {
    await plugin.onload();
    expect(plugin.scheduler.snapshot().state).toBe("Paused in background");

    emitDom("window", "focus");
    emitVault("modify", "Notes/a.md");
    showSyncStatus(plugin);
    await tick(60000);
    expect(plugin.scheduler.snapshot().state).toBe("Paused in background");
    expect(runSyncMock).not.toHaveBeenCalled();

    // When visible and already active, status and focus do not trigger an extra sync.
    setHidden(false, true);
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    await tick(10000);
    showSyncStatus(plugin);
    emitDom("window", "focus");
    await tick(0);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
  } finally {
    plugin.scheduler.stop();
  }
});
