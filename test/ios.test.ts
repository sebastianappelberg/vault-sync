import "fake-indexeddb/auto";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Vault } from "obsidian";
import { registerDeviceSetup } from "../src/device/modal";
import { blobSha, type LocalAction } from "../src/engine";
import { Chunks, stableRoot } from "../src/library/chunks";
import VaultSyncPlugin from "../src/main";
import type { Manual } from "../src/sync/manual";
import { activate, connection, Journal } from "../src/sync/store";
import { runSync, setup } from "../src/sync/ui";
import { Notes } from "../src/sync/vault";
import { AndroidHost } from "./androidHost";
import { bytes } from "./engineFixture";

const { platform, notices, settings, modals, El } = vi.hoisted(() => {
  class El {
    children: El[] = [];
    text: string;
    href?: string;
    open = false;
    value = "";
    download = "";
    onclick?: () => unknown;
    ontoggle?: () => void;
    constructor(readonly tag: string, options: { text?: string; href?: string } = {}) {
      this.text = options.text ?? "";
      this.href = options.href;
    }
    get childElementCount() { return this.children.length; }
    createEl(tag: string, options?: { text?: string; href?: string }) {
      const el = new El(tag, options);
      this.children.push(el);
      return el;
    }
    createDiv() { return this.createEl("div"); }
    empty() { this.children = []; }
    all(): El[] { return [this, ...this.children.flatMap(c => c.all())]; }
    find(tag: string, text = "") { return this.all().find(e => e.tag === tag && e.text.includes(text)); }
  }
  return {
    El,
    platform: {} as { isDesktopApp?: boolean; isAndroidApp?: boolean; isIosApp?: boolean },
    notices: [] as string[],
    settings: [] as { name: string; desc: string; toggle?: (on: boolean) => void; buttons: Map<string, () => unknown> }[],
    modals: [] as { contentEl: InstanceType<typeof El>; onClose(): void }[],
  };
});

vi.mock("obsidian", () => ({
  Platform: platform,
  apiVersion: "test",
  requestUrl: vi.fn(),
  Plugin: class { constructor(readonly app: unknown) {} },
  PluginSettingTab: class {},
  Notice: class { constructor(text: string) { notices.push(text); } },
  Modal: class {
    contentEl = new El("modal");
    constructor() { modals.push(this); }
    setTitle() {}
    open() {}
    close() { this.onClose(); }
    onClose() {}
  },
  Setting: class {
    private row: (typeof settings)[number] = { name: "", desc: "", buttons: new Map() };
    constructor() { settings.push(this.row); }
    setName(name: string) { this.row.name = name; return this; }
    setDesc(desc: string) { this.row.desc = desc; return this; }
    addButton(build: (b: unknown) => void) {
      let label = "";
      const button = {
        setButtonText: (text: string) => { label = text; return button; },
        onClick: (click: () => unknown) => { this.row.buttons.set(label, click); return button; },
      };
      build(button);
      return this;
    }
    addToggle(build: (t: unknown) => void) {
      const toggle = { setValue: () => toggle, onChange: (change: (on: boolean) => void) => { this.row.toggle = change; return toggle; } };
      build(toggle);
      return this;
    }
    private field(build: (t: unknown) => void) {
      const field = { inputEl: {}, addOptions: () => field, setPlaceholder: () => field, setValue: () => field, onChange: () => field };
      build(field);
      return this;
    }
    addText(build: (t: unknown) => void) { return this.field(build); }
    addTextArea(build: (t: unknown) => void) { return this.field(build); }
    addDropdown(build: (t: unknown) => void) { return this.field(build); }
  },
}));

const containers = "/var/mobile/Containers/Data/Application/";
const one = containers + "00000000-0000-4000-8000-000000000001/Documents/";
const two = containers + "00000000-0000-4000-8000-000000000002/Documents/";

beforeEach(() => {
  for (const key of Object.keys(platform)) delete platform[key as keyof typeof platform];
  platform.isIosApp = true;
  notices.length = settings.length = modals.length = 0;
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("the iOS storage guard", () => {
  const open = (root: string, os?: string) =>
    new Notes({ configDir: ".obsidian", adapter: { getFullPath: () => root } } as unknown as Vault, null, os);

  it.each([
    one + "Vault", "/private" + one + "Vault", "file://" + one + "Vault", "file:///private" + one + "Vault",
    one + "Vault/", one + "Folder/Nested/Vault", one + "My notes..", "file://" + one + "My%20notes",
  ])("accepts %s", root => { expect(open(root, "ios").root).toBe(root); });

  it.each([
    "/var/mobile/Library/Mobile Documents/iCloud~md~obsidian/Documents/Vault",
    "/private/var/mobile/Library/Mobile Documents/iCloud~md~obsidian/Documents/Vault",
    "file:///private/var/mobile/Library/Mobile%20Documents/iCloud~md~obsidian/Documents/Vault",
    one, one.slice(0, -1), one + "/Vault", containers + "/Documents/Vault", containers + "id/Library/Vault",
    "/var/mobile/Containers/Shared/AppGroup/id/Documents/Vault", "/elsewhere" + one + "Vault",
    one + "../Library/Vault", one + "Vault/..", one + "Vault/../../Other",
    one + "Va\nult", one + "Va\0ult", one + "Vault\x1f",
    "/storage/emulated/0/Vault", "/Users/me/Vault", "Vault", "/",
  ])("refuses %j", root => {
    expect(() => open(root, "ios")).toThrow("Use an On My iPhone or On My iPad vault, not iCloud Drive.");
  });

  it("refuses an empty path", () => { expect(() => open("", "ios")).toThrow(); });

  it("leaves Android's guard as it was, and applies it to any other mobile platform", () => {
    for (const os of [undefined, "android", "other"]) {
      expect(open("/storage/emulated/0/Vault", os).root).toBe("/storage/emulated/0/Vault");
      expect(() => open(one + "Vault", os)).toThrow("Use Android internal shared storage.");
    }
  });
});

describe("note sync on iOS", () => {
  const removal = (path: string, expected: Uint8Array): LocalAction => ({ kind: "replace", path, expected, bytes: null, after: [] });
  const update = (path: string, expected: Uint8Array, next: Uint8Array): LocalAction => ({ ...removal(path, expected), bytes: next });
  function iphone() {
    const device = new AndroidHost();
    device.adapter.getFullPath = path => "file://" + one + "Vault" + (path && "/" + path);
    const notes = () => new Notes(device.host as unknown as Vault, null, "ios", device.editors);
    // open() starts a new Obsidian session. Its own Notes is Android's, so allow for that guard.
    const restart = () => {
      const { getFullPath } = device.adapter;
      device.adapter.getFullPath = () => "/storage/emulated/0/Vault";
      try { device.open(); } finally { device.adapter.getFullPath = getFullPath; }
      return notes();
    };
    return { device, notes, restart, vault: restart() };
  }

  it("creates and updates plain notes, and keeps first-edit protection", async () => {
    const { device, vault } = iphone();
    expect(vault.mobile).toBe(true);
    expect(vault.durableWrites).toBe(false);
    expect(await vault.replace("Dir/Sub/Note.md", null, bytes("één"))).toBe(true);
    expect(await vault.replace("dir/Other.md", null, bytes("x"))).toBe(false);
    const change = update("Dir/Sub/Note.md", bytes("één"), bytes("twee 🙂"));
    expect(() => vault.preflight([change])).not.toThrow();
    expect(await vault.quarantine(change)).toBeUndefined();
    expect(await vault.replace(change.path, change.expected, change.bytes)).toBe(true);
    expect(await vault.replace(change.path, change.expected, bytes("stale"))).toBe(false);
    expect(device.text("Dir/Sub/Note.md")).toBe("twee 🙂");
    expect(await vault.scan()).toContainEqual({ path: "Dir/Sub/Note.md", kind: "file", bytes: bytes("twee 🙂") });
  });

  it.each([
    ["binary", Uint8Array.of(255, 0), bytes("new")], ["to binary", bytes("old"), Uint8Array.of(255, 0)],
    ["BOM", bytes("\uFEFFold"), bytes("new")], ["to BOM", bytes("old"), bytes("\uFEFFnew")],
  ])("blocks a %s update", async (_, before, after) => {
    const { device, vault } = iphone();
    device.put("File", before);
    expect(() => vault.preflight([update("File", before, after)])).toThrow("Pending binary or BOM update of File");
    await expect(vault.replace("File", before, after)).rejects.toThrow();
    expect(device.bytes("File")).toEqual(before);
  });

  it("moves a deleted note aside, recovers it and removes it only after a restart", async () => {
    const { device, vault, notes, restart } = iphone();
    device.put("Note.md", "base");
    const action = removal("Note.md", bytes("base"));
    expect(() => vault.preflight([action])).not.toThrow();
    const place = (await vault.quarantine(action))!;
    expect(place).toMatch(/^\.forge-vault-sync-held\/\d+-[0-9a-f-]{36}\.held$/);
    expect(await vault.rescue(place, action)).toEqual({});
    expect(await vault.replace("Note.md", action.expected, null, place)).toEqual({ landed: true, held: bytes("base") });
    expect(device.visible()).toEqual([]);
    expect(device.held()).toEqual([place]);
    expect(await vault.rescue(place, action)).toEqual({ held: bytes("base") });
    const entry = { place, path: "Note.md", sha: await blobSha(bytes("base")) };
    expect(await notes().reclaim(entry)).toBe(false);
    const later = restart();
    device.put(place, "typed");
    expect(await later.rescue(place, action)).toEqual({ held: bytes("typed"), rescued: bytes("typed") });
    expect(await later.reclaim(entry)).toEqual(bytes("typed"));
    device.put(place, "base");
    expect(await later.reclaim(entry)).toBe(true);
    expect(device.held()).toEqual([]);
  });

  it("leaves a refused deletion to the owner", async () => {
    const { device, vault, notes } = iphone();
    device.put("Note.md", "base");
    const action = removal("Note.md", bytes("base")), place = (await vault.quarantine(action))!;
    device.hook = () => { throw new Error("EPERM"); };
    expect(await vault.replace("Note.md", action.expected, null, place)).toBe(false);
    expect(device.text("Note.md")).toBe("base");
    expect(() => vault.preflight([action])).toThrow("Pending local removal of Note.md");
    expect(() => notes().preflight([action])).not.toThrow();
  });

  it("updates and deletes an open note only at rest", async () => {
    const { device, notes } = iphone();
    device.put("Note.md", "one\ntwo");
    const app = device.show("Note.md"), tab = await app.open(), vault = notes();
    const change = update("Note.md", bytes("one\ntwo"), bytes("one\nTWO"));
    tab.type("typed ");
    expect(await vault.atRest(change)).toBe(false);
    expect(await vault.replace("Note.md", change.expected, change.bytes)).toBe(false);
    expect(tab.text).toBe("typed one\ntwo");
    await app.rest();
    const typed = bytes("typed one\ntwo"), next = bytes("typed one\nTWO");
    expect(await vault.atRest(update("Note.md", typed, next))).toBe(true);
    expect(await vault.replace("Note.md", typed, next)).toEqual({ landed: true, written: next });
    expect([tab.text, device.text("Note.md")]).toEqual(["typed one\nTWO", "typed one\nTWO"]);

    const action = removal("Note.md", next), place = (await vault.quarantine(action))!;
    expect(await vault.atRest(action)).toBe(false); // it changed just now
    await app.rest();
    expect(await vault.atRest(action)).toBe(true);
    expect(await vault.replace("Note.md", next, null, place)).toMatchObject({ landed: true, held: next });
    expect(app.tabs).toEqual([]);
  });

  it("stages and creates library files, with the 20 MiB limit", async () => {
    const { device, vault } = iphone(), data = Uint8Array.of(1, 2, 3);
    await vault.createLibrary("Books/A.pdf", data);
    expect(await vault.libraryBytes("Books/A.pdf", 3)).toEqual(data);
    await expect(vault.libraryBytes("Books/A.pdf", 4)).rejects.toThrow();
    device.adapter.stat = async () => ({ type: "file", size: 20 * 1024 * 1024 + 1, ctime: 0, mtime: 0 });
    await expect(vault.libraryBytes("Books/A.pdf", 20 * 1024 * 1024 + 1)).rejects.toThrow();

    const sizes = new Map<string, number>();
    const adapter = {
      getFullPath: () => one + "Vault", exists: async (p: string) => sizes.has(p),
      stat: async (p: string) => sizes.has(p) ? { type: "file", size: sizes.get(p) } : null,
      writeBinary: async (p: string) => { sizes.set(p, 0); },
      appendBinary: async (p: string, chunk: ArrayBuffer) => { sizes.set(p, sizes.get(p)! + chunk.byteLength); },
    };
    const staging = new Notes({ adapter, configDir: ".obsidian" } as unknown as Vault, null, "ios");
    const temp = await staging.stage(5, async append => { await append(new ArrayBuffer(3)); await append(new ArrayBuffer(2)); }, () => {});
    expect(await staging.staged(temp, 5)).toBe(true);
    expect(await staging.staged(temp, 4)).toBe(false);

    // Obsidian before 1.12.3 can't append. Nothing is written there.
    sizes.clear();
    const old = new Notes({ adapter: { ...adapter, appendBinary: undefined }, configDir: ".obsidian" } as unknown as Vault, null, "ios");
    await expect(old.stage(5, async () => {}, () => {})).rejects.toThrow("Update Obsidian to 1.12.3");
    expect(sizes.size).toBe(0);
  });

  it("hashes a local file over Capacitor's own scheme only", async () => {
    const data = bytes("a book");
    const sha = (algorithm: string, prefix = "") => createHash(algorithm).update(prefix).update(data).digest("hex");
    let host = "capacitor://localhost";
    const adapter = { getFullPath: () => one + "Vault", getResourcePath: (p: string) => host + "/_capacitor_file_" + one + "Vault/" + p };
    const vault = new Notes({ adapter, configDir: ".obsidian" } as unknown as Vault, null, "ios");
    const get = vi.fn(async (_url: URL, _init: RequestInit) => new Response(data));
    vi.stubGlobal("fetch", get);
    expect(await vault.localHash("A.pdf", data.length)).toBe(sha("sha256"));
    expect(await vault.localHash("A.pdf", data.length, true)).toBe(sha("sha1", "blob " + data.length + "\0"));
    expect(String(get.mock.calls[0]![0])).toBe("capacitor://localhost/_capacitor_file_" + one + "Vault/A.pdf");
    expect(get.mock.calls[0]![1]).toMatchObject({ credentials: "omit", redirect: "error" });
    await expect(vault.localHash("A.pdf", data.length - 1)).rejects.toThrow();
    host = "capacitor://example.com";
    get.mockClear();
    await expect(vault.localHash("A.pdf", data.length)).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  });
});

describe("library ranges when iOS moves the app's container", () => {
  const sha = "c".repeat(64), entry = { sha256: sha, size: 2, asset: "library-0001/" + sha + ".pdf" };
  const target = { id: 1, generation: "phone", name: "me/test" };
  const chunks = (root: string) => new Chunks(target, root, "a.pdf", entry, 2);

  it("keeps the same binding and saved ranges for the same vault", async () => {
    const before = chunks("file://" + one + "Vault");
    await before.save(0, Uint8Array.of(7, 8).buffer);
    for (const root of [two + "Vault", "/private" + two + "Vault", "file:///private" + two + "Vault"]) {
      expect(chunks(root).binding).toBe(before.binding);
      expect(await chunks(root).read(0, 2)).toEqual(Uint8Array.of(7, 8).buffer);
    }
    expect(chunks(two + "Other").binding).not.toBe(before.binding);
    expect(await chunks(two + "Other").read(0, 2)).toBeUndefined();
  });

  it("leaves every other root, and so its binding, unchanged", () => {
    expect(stableRoot(one + "A/B")).toBe("ios-local://Documents/A/B");
    for (const root of ["/storage/emulated/0/Vault", "file:///storage/emulated/0/Vault", "/Users/me/Vault", "/private/tmp/Vault",
      "C:\\Users\\me\\Vault", "/home/me/Vault", one, "/home" + one + "Vault"]) {
      expect(stableRoot(root)).toBe(root);
      const slot = JSON.stringify([target.id, target.generation, root, "a.pdf"]);
      expect(chunks(root).binding).toBe(JSON.stringify([slot, entry.asset, 2, entry.sha256, entry.size]));
    }
  });
});

describe("Platform.isIosApp", () => {
  function app(root = one + "Vault") {
    const local = new Map<string, unknown>();
    return {
      loadLocalStorage: (key: string) => local.get(key) ?? null,
      saveLocalStorage: (key: string, value: unknown) => { local.set(key, value); },
      vault: { configDir: ".obsidian", adapter: { getFullPath: () => root }, on: vi.fn(() => ({})) },
      workspace: {},
    };
  }

  describe("runSync", () => {
    async function sync(root?: string, manualPulls = false) {
      const run = vi.fn<Manual["run"]>(async (_vault, _key, _device, report) => {
        report({ status: "synced", skipped: [], approvals: [], conflicts: [] });
      });
      const plugin = {
        app: app(root), manual: { exclusive: (task: () => Promise<void>) => task(), run }, getSecret: () => "fake",
        autoEnabled: () => true, settings: { deviceName: "iPhone" },
      } as unknown as VaultSyncPlugin;
      return { result: await runSync(plugin, manualPulls, { poll: false }), run };
    }
    const canDelete = (run: Awaited<ReturnType<typeof sync>>["run"]) => () => (run.mock.calls[0]![0] as Notes)
      .preflight([{ kind: "replace", path: "Note.md", expected: bytes("a"), bytes: null, after: [] }]);

    it.each([false, true])("runs with the mobile engine (manual pulls: %s)", async manualPulls => {
      const { result, run } = await sync(undefined, manualPulls);
      expect(result).toBe("done");
      expect(run.mock.calls[0]![0]).toMatchObject({ mobile: true, durableWrites: false, root: one + "Vault" });
      expect(canDelete(run)).not.toThrow();
    });

    it("refuses an iCloud Drive vault before anything syncs", async () => {
      const { result, run } = await sync("/var/mobile/Library/Mobile Documents/iCloud~md~obsidian/Documents/Vault");
      expect(result).toEqual({ schedule: "retry", reason: "Use an On My iPhone or On My iPad vault, not iCloud Drive." });
      expect(run).not.toHaveBeenCalled();
    });

    it("still runs on Android, and refuses anything else", async () => {
      platform.isIosApp = false;
      expect((await sync()).result).toEqual({ schedule: "retry", reason: "Desktop, Android and iOS only." });
      platform.isAndroidApp = true;
      const { result, run } = await sync("/storage/emulated/0/Vault");
      expect(result).toBe("done");
      expect(canDelete(run)).not.toThrow();
    });
  });

  it.each([[true, 1], [false, 0]])("offers device setup (%s)", (ios, count) => {
    platform.isIosApp = ios;
    const plugin = { register: vi.fn(), addCommand: vi.fn(), registerObsidianProtocolHandler: vi.fn() };
    const open = registerDeviceSetup(plugin as unknown as VaultSyncPlugin);
    expect(typeof open).toBe(ios ? "function" : "undefined");
    expect(plugin.addCommand).toHaveBeenCalledTimes(count);
    expect(plugin.registerObsidianProtocolHandler).toHaveBeenCalledTimes(count);
  });

  it.each([true, false])("starts automatic sync (%s)", ios => {
    platform.isIosApp = ios;
    vi.stubGlobal("document", { hidden: false });
    vi.stubGlobal("navigator", { onLine: true });
    const host = app();
    const plugin = new VaultSyncPlugin(host as never, {} as never);
    const registerDomEvent = vi.fn();
    Object.assign(plugin, { registerEvent: vi.fn(), registerDomEvent });
    const refresh = vi.spyOn(plugin, "refreshAuto");
    try {
      plugin["startAuto"]();
      expect(host.vault.on).toHaveBeenCalledTimes(ios ? 4 : 0);
      expect(registerDomEvent.mock.calls.map(c => c[1])).toEqual(ios ? ["visibilitychange", "focus", "online", "offline"] : []);
      expect(refresh).toHaveBeenCalledTimes(ios ? 1 : 0);
    } finally { plugin.scheduler.stop(); }
  });

  async function connected() {
    const host = app();
    await activate(host as never, "me/test", 1);
    const setAuto = vi.fn();
    const plugin = {
      app: host, settings: { deviceName: "iPhone" }, manual: { expiry: { warning: () => undefined } },
      hasSecretStorage: () => true, autoEnabled: () => false, setAuto,
    } as unknown as VaultSyncPlugin;
    return { plugin, setAuto, target: connection(host as never)! };
  }

  it("shows the automatic sync toggle and names iOS in the library limit", async () => {
    const { plugin, setAuto, target } = await connected();
    const show = () => { settings.length = 0; setup(new El("div") as unknown as HTMLElement, plugin); };
    const auto = () => settings.find(s => s.name === "Automatic note sync on this device");
    show();
    auto()!.toggle!(true);
    expect(setAuto).toHaveBeenCalledWith(target.generation, true);
    expect(settings.find(s => s.name === "Library on this device")!.desc).toContain("Android and iOS upload books up to 20 MiB.");
    expect(settings.some(s => s.name === "Desktop compatibility")).toBe(false);
    platform.isIosApp = false;
    show();
    expect(auto()).toBeUndefined();
  });

  describe("saving a recovery version", () => {
    async function version(navigator: object, data = bytes("text")) {
      vi.stubGlobal("navigator", navigator);
      const { plugin, target } = await connected();
      const sha = await blobSha(data);
      await new Journal(target).save({ tracked: [], backups: [{ path: "Dir/Note.md", sha, bytes: data, source: "Before write" }] });
      setup(new El("div") as unknown as HTMLElement, plugin);
      await settings.find(s => s.name === "Recovery versions")!.buttons.get("Inspect")!();
      const modal = modals.at(-1)!, section = modal.contentEl.find("details")!;
      section.open = true;
      section.ontoggle!();
      modal.onClose();
      const share = section.find("button", "Share / Save copy");
      return { section, share, click: () => share!.onclick!(), name: sha.slice(0, 12) + "-Note.md" };
    }
    const abort = () => Object.assign(new Error("cancelled"), { name: "AbortError" });

    it.each([["with", { canShare: vi.fn(() => true) }], ["without", {}]])("shares the exact bytes (%s canShare)", async (_, extra) => {
      const share = vi.fn(async (_data: { files: File[]; title: string }) => {});
      const data = Uint8Array.of(0, 255, 7);
      const { section, click, name } = await version({ share, ...extra }, data);
      expect(section.find("a", "Download copy")).toMatchObject({ download: name });
      expect(section.find("p", "Binary version.")!.text).toContain("Share / Save copy");
      await click();
      const [{ files, title }] = share.mock.calls[0]!;
      expect(title).toBe(name);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ name, type: "application/octet-stream" });
      expect(new Uint8Array(await files[0]!.arrayBuffer())).toEqual(data);
      expect(notices).toEqual([]);
    });

    it("says nothing when the owner closes the share sheet", async () => {
      const share = vi.fn(async () => { throw abort(); });
      await (await version({ share })).click();
      expect(share).toHaveBeenCalledOnce();
      expect(notices).toEqual([]);
    });

    it("explains another way if sharing is unsupported or fails", async () => {
      const share = vi.fn(async () => { throw new Error("NotAllowed"); });
      await (await version({ share, canShare: () => false })).click();
      expect(share).not.toHaveBeenCalled();
      expect(notices).toEqual([expect.stringMatching(/text preview.*on a computer/)]);
      await (await version({ share, canShare: () => true })).click();
      expect(share).toHaveBeenCalledOnce();
      expect(notices).toHaveLength(2);
    });

    it("offers only the download link where there is no share sheet", async () => {
      const { section, share } = await version({});
      expect(share).toBeUndefined();
      expect(section.find("a", "Download copy")).toBeDefined();
    });
  });
});
