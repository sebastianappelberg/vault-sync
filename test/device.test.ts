import { expect, test, vi } from "vitest";
import "fake-indexeddb/auto";
import { Manual } from "../src/sync/manual";
import { connection, Journal } from "../src/sync/store";
import { blobSha } from "../src/engine/content";
import { respond } from "./fakeHttp";
import VaultSyncPlugin from "../src/main";
import { action, createSetup, unlock } from "../src/device/link";
import { registerDeviceSetup } from "../src/device/modal";

const credentials = () => ({ name: "synthetic/test", id: 1, key: crypto.randomUUID() });

test("independent encrypted links authenticate the code, version and ciphertext", async () => {
  const input = credentials();
  const { link, code } = await createSetup(input);
  const other = await createSetup(input);
  expect(link).not.toContain(input.key);
  expect(link).not.toContain(code);
  expect(link).not.toContain(input.name);
  expect(await unlock(link, code)).toEqual(input);
  await expect(unlock(link, other.code)).rejects.toThrow();
  const changed = link.slice(0, -8) + (link.at(-8) === "A" ? "B" : "A") + link.slice(-7);
  for (const bad of [changed, link.replace("setup=1.", "setup=2."), link + "&extra", link + "a".repeat(700)])
    await expect(unlock(bad, code)).rejects.toThrow();
  for (const id of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    await expect(createSetup({ ...input, id })).rejects.toThrow();
  for (const name of ["a/..", "a/b/c", "https://github.com/a/b", "a/b.git"])
    await expect(createSetup({ ...input, name })).rejects.toThrow();
});

const rows = new Map<string, Row>();
class Row {
  value = "";
  style = {};
  src = "";
  onclick?: () => Promise<void>;
  constructor(private label = "") {}
  empty() { rows.clear(); }
  createEl(tag: string, options?: { text: string }) {
    const label = options?.text ?? this.label;
    const row = new Row(label);
    rows.set(label || tag, row);
    return row;
  }
}
const buttons = new Map<string, () => void>();
const values = new Map<string, string>();
vi.mock("../src/sync/ui", () => ({ setup: vi.fn() }));
vi.mock("obsidian", () => ({
  requestUrl: vi.fn(),
  Plugin: class {},
  PluginSettingTab: class {
    containerEl = {
      empty() { buttons.clear(); values.clear(); },
      createDiv() { return {}; },
    };
  },
  Setting: class {
    name = "";
    setName(name: string) { this.name = name; return this; }
    setDesc() { return this; }
    addButton(build: (button: unknown) => void) {
      build({ setButtonText: (label: string) => ({
        onClick: (click: () => void) => buttons.set(label, click),
      }) });
      return this;
    }
    addText(build: (text: unknown) => void) {
      build({ setValue: (value: string) => {
        values.set(this.name, value);
        return { onChange() {} };
      } });
      return this;
    }
  },
  Platform: { isAndroidApp: true },
  Notice: class {},
  Modal: class {
    contentEl = new Row();
    setTitle() {}
    open() {}
    onClose() {}
    close() { this.onClose(); }
  },
}));

function mockPlugin() {
  rows.clear();
  let open!: (data: { action: string; setup: string }) => void;
  let command!: () => void;
  const local = vi.fn<() => object | null>(() => null);
  let memory = "";
  const plugin = {
    app: { loadLocalStorage: local, secretStorage: { getSecret: vi.fn() }, vault: { getName: () => "Trial" } },
    register: vi.fn(),
    addCommand: ({ callback }: { callback: () => void }) => { command = callback; },
    registerObsidianProtocolHandler: (_: string, handler: typeof open) => { open = handler; },
    hasSecretStorage: () => false, getSecret: vi.fn(() => memory), setSecret: vi.fn((_: string, value: string) => { memory = value; }),
    settings: { deviceName: "" }, saveSettings: vi.fn(), refreshAuto: vi.fn(),
    manual: {
      exclusive: (task: () => Promise<void>) => task(),
      setup: vi.fn(async (_name: string, _key: string, save: () => void) => save()),
    },
  };
  return { plugin, local, get command() { return command; }, get open() { return open; } };
}

function host() {
  const h = mockPlugin();
  registerDeviceSetup(h.plugin as unknown as VaultSyncPlugin);
  return h;
}

const click = (label: string) => rows.get(label)!.onclick!();
const connected = { name: "synthetic/test", generation: "old", id: 1 };

async function review(input = credentials()) {
  const h = host();
  const { link, code } = await createSetup(input);
  h.open({ action, setup: link.split("=")[1]! });
  rows.get("Setup code")!.value = code;
  await click("Review setup");
  expect(h.plugin.manual.setup).not.toHaveBeenCalled();
  expect([...rows.keys()].join(" ")).toContain(input.name);
  rows.get("Device name for commits and conflict copies")!.value = "Tablet";
  return { ...h, input };
}

test("the settings button shares the command guard and refreshes after import", async () => {
  const h = mockPlugin();
  let tab!: { display(): void };
  const plugin = {
    ...h.plugin,
    app: { ...h.plugin.app, workspace: { onLayoutReady: vi.fn() } },
    loadSettings: vi.fn(),
    refreshVisibility: vi.fn(),
    addSettingTab(value: typeof tab) { tab = value; },
  };
  plugin.manual.setup.mockImplementation(async (_name, _key, save) => {
    save();
    h.local.mockReturnValue(connected);
  });
  await VaultSyncPlugin.prototype.onload.call(plugin as unknown as VaultSyncPlugin);
  tab.display();
  expect(values.get("Device name")).toBe("Android phone");
  buttons.get("Add a device")!();
  const field = rows.get("Encrypted setup link")!;
  expect(field.value).toBe("");
  h.command();
  expect(rows.get("Encrypted setup link")).toBe(field);

  const { link, code } = await createSetup(credentials());
  field.value = link;
  rows.get("Setup code")!.value = code;
  await click("Review setup");
  rows.get("Device name for commits and conflict copies")!.value = "Tablet";
  await click("Verify and connect");

  expect(plugin.manual.setup).toHaveBeenCalledOnce();
  expect(values.get("Device name")).toBe("Tablet");
  plugin.getSecret.mockClear();
  buttons.get("Add a device")!();
  expect(rows.has("Create setup link")).toBe(true);
  expect(plugin.getSecret).not.toHaveBeenCalled();
});

test("connected command generates a local QR and reveals the code separately", async () => {
  const { plugin, local, command } = host();
  const input = credentials();
  local.mockReturnValue(connected);
  plugin.getSecret.mockReturnValue(input.key);
  command();
  await click("Create setup link");
  expect(rows.get("img")!.src).toMatch(/^data:image\//);
  const link = rows.get("Encrypted setup link")!.value;
  expect(rows.has("Setup code")).toBe(false);
  await click("Show separate code");
  expect(rows.has("img")).toBe(false);
  expect(await unlock(link, rows.get("Setup code")!.value)).toEqual(input);
});

test("cancel before confirmation leaves setup and settings untouched", async () => {
  const { plugin } = await review();
  await click("Cancel");
  expect(plugin.manual.setup).not.toHaveBeenCalled();
  expect(plugin.saveSettings).not.toHaveBeenCalled();
  expect(plugin.setSecret).not.toHaveBeenCalled();
});

test("closing during verification rolls back activation without saving the key", async () => {
  const { plugin, app } = await importDevice();
  const verify = click("Verify and connect");
  await click("Cancel");
  await verify;
  expect(connection(app)).toBeNull();
  expect(plugin.setSecret).not.toHaveBeenCalled();
  expect(plugin.saveSettings).not.toHaveBeenCalled();
});

test("a connection established during review blocks import", async () => {
  const { plugin, local } = await review();
  local.mockReturnValue(connected);
  await click("Verify and connect");
  expect(plugin.manual.setup).not.toHaveBeenCalled();
});

test("only explicit confirmation with a name hands credentials to manual setup", async () => {
  const { plugin, input } = await review();
  const field = rows.get("Device name for commits and conflict copies")!;
  field.value = "";
  await click("Verify and connect");
  expect(plugin.manual.setup).not.toHaveBeenCalled();
  field.value = "Tablet";
  await click("Verify and connect");
  expect(plugin.manual.setup).toHaveBeenCalledWith(input.name, input.key, expect.any(Function), undefined, undefined, input.id);
  expect(plugin.setSecret).toHaveBeenCalledWith("syncKey", input.key);
  expect(plugin.settings).toEqual({ deviceName: "Tablet" });
  expect(plugin.saveSettings).toHaveBeenCalledOnce();
});

async function importDevice(id = 1) {
  const { plugin, input, local } = await review();
  const app = { loadLocalStorage: local, saveLocalStorage: vi.fn((_: string, value: object | null) => { local.mockReturnValue(value); }) };
  const sha = "a".repeat(40);
  const requests: string[] = [];
  const manual = new Manual(app, async req => {
    const path = req.url.split("/repos/" + input.name)[1]!;
    requests.push(path);
    if (!path) return respond(200, { full_name: input.name, id, private: true, archived: false, permissions: { push: true } });
    if (path === "/git/blobs") return respond(201, { sha: await blobSha(new Uint8Array()) });
    if (path === "/git/ref/heads/main") return respond(200, { ref: "refs/heads/main", object: { type: "commit", sha } });
    if (path.startsWith("/git/commits/")) return respond(200, { sha, tree: { sha } });
    return respond(200, { sha, tree: [], truncated: false });
  });
  plugin.manual.setup.mockImplementation(manual.setup.bind(manual));
  return { plugin, input, app, requests };
}

test("the same repository name must still have the encrypted ID before setup can write", async () => {
  const { plugin, app, requests } = await importDevice(2);
  const save = vi.spyOn(Journal.prototype, "save");
  try {
    await click("Verify and connect");
    expect(requests).toEqual([""]);
    expect(plugin.setSecret).not.toHaveBeenCalled();
    expect(plugin.saveSettings).not.toHaveBeenCalled();
    expect(app.saveLocalStorage).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  } finally { save.mockRestore(); }

  const retry = await importDevice();
  await click("Verify and connect");
  expect(retry.plugin.getSecret()).toBe(retry.input.key);
  expect(connection(retry.app)).toMatchObject({ name: retry.input.name, id: retry.input.id });
  expect(retry.plugin.saveSettings).toHaveBeenCalledOnce();
});

test.each(["journal", "connection"])("failed %s save never writes the imported key", async fault => {
  const { plugin, app } = await importDevice();
  const save = vi.spyOn(Journal.prototype, "save");
  try {
    if (fault === "journal") save.mockRejectedValueOnce(Error());
    else app.saveLocalStorage.mockImplementationOnce(() => {});
    await click("Verify and connect");
    expect(save).toHaveBeenCalledOnce();
    expect(connection(app)).toBeNull();
    expect(plugin.setSecret).not.toHaveBeenCalled();
    expect(plugin.saveSettings).not.toHaveBeenCalled();
  } finally { save.mockRestore(); }
});

test.each(["silent", "throw"])("a %s key storage failure restores the old key and disconnects", async fault => {
  const { plugin, app, input } = await importDevice();
  const prior = crypto.randomUUID();
  let memory: string = prior;
  plugin.hasSecretStorage = () => true;
  plugin.app.secretStorage.getSecret.mockReturnValue(prior);
  plugin.getSecret.mockImplementation(() => memory);
  plugin.setSecret.mockImplementation((_, value) => {
    memory = value;
    if (value === input.key && fault === "throw") throw Error();
  });
  await click("Verify and connect");
  expect(plugin.setSecret).toHaveBeenCalledWith("syncKey", input.key);
  expect(plugin.setSecret).toHaveBeenLastCalledWith("syncKey", prior);
  expect(memory).toBe(prior);
  expect(connection(app)).toBeNull();
  expect(plugin.saveSettings).not.toHaveBeenCalled();
});

test("a connection appearing during journal creation is preserved", async () => {
  const { plugin, app } = await importDevice();
  const save = vi.spyOn(Journal.prototype, "save").mockImplementationOnce(async () => {
    app.loadLocalStorage.mockReturnValue(connected);
  });
  try {
    await click("Verify and connect");
    expect(connection(app)).toEqual(connected);
    expect(app.saveLocalStorage).not.toHaveBeenCalled();
    expect(plugin.setSecret).not.toHaveBeenCalled();
  } finally { save.mockRestore(); }
});
