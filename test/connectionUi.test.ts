import { expect, test, vi } from "vitest";
import type VaultSyncPlugin from "../src/main";
import { setup } from "../src/sync/ui";

const copy: string[] = [], notices: string[] = [];
const buttons = new Map<string, () => Promise<void>>();
const fields = new Map<string, (value: string) => void>();
const settingNames: string[] = [];
const nestedSettings: string[] = [];
const setValues: Array<{ name: string; value: string }> = [];
let insideAddText = false;
vi.mock("obsidian", () => ({
  Platform: {},
  Notice: class { constructor(message: string) { notices.push(message); } },
  Setting: class {
    name = "";
    inputEl = {};
    setName(name: string) {
      this.name = name;
      settingNames.push(name);
      if (insideAddText) nestedSettings.push(name);
      return this;
    }
    setDesc(text: string) { copy.push(text); return this; }
    setButtonText(text: string) { this.name = text; return this; }
    setPlaceholder() { return this; }
    setValue(value: string) { setValues.push({ name: this.name, value }); return this; }
    addText(fn: (field: this) => void) {
      insideAddText = true;
      try { fn(this); } finally { insideAddText = false; }
      return this;
    }
    addButton(fn: (button: this) => void) { fn(this); return this; }
    onChange(fn: (value: string) => void) { fields.set(this.name, fn); }
    onClick(fn: () => Promise<void>) { buttons.set(this.name, fn); }
  },
}));

test("guided setup opens a scoped template only on request and keeps credentials out of notices and URLs", async () => {
  const open = vi.fn();
  const token = "synthetic-secret";
  const verify = vi.fn<() => Promise<void>>(async () => { throw Error(token); });
  const empty = vi.fn();
  const refreshAuto = vi.fn();
  const plugin = {
    settings: { deviceName: "Tablet" }, app: { loadLocalStorage: () => null },
    manual: { exclusive: (task: () => Promise<void>) => task(), setup: verify },
    hasSecretStorage: () => false,
    refreshAuto,
    autoEnabled: () => false,
  } as unknown as VaultSyncPlugin;
  const container = { createEl: (_tag: string, opts: { text: string }) => copy.push(opts.text), empty };
  vi.stubGlobal("window", { open });
  try {
    settingNames.length = 0;
    nestedSettings.length = 0;
    setValues.length = 0;
    setup(container as unknown as HTMLElement, plugin);
    expect(copy.join(" ")).toMatch(/first vault.*README on main.*To join.*local-only.*Only select repositories/);
    expect(nestedSettings).toEqual([]);
    const keyIndex = settingNames.indexOf("Separate sync key");
    expect(keyIndex).toBeGreaterThanOrEqual(0);
    expect(settingNames[keyIndex + 1]).toBe("Verify access");
    fields.get("Separate sync key")!(token);
    await buttons.get("Create key")!();
    expect(open).not.toHaveBeenCalled();
    fields.get("Private repository")!("me/test");
    await buttons.get("Create key")!();
    expect(verify).not.toHaveBeenCalled();
    const url = new URL(open.mock.calls[0]![0]);
    expect(url.origin).toBe("https://github.com");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      target_name: "me", expires_in: "366", contents: "write",
      description: expect.stringContaining("pick test"),
    });
    await buttons.get("Verify and connect")!();
    expect(verify).toHaveBeenCalledOnce();
    expect(notices.at(-1)).toContain("Could not finish connecting");
    expect(JSON.stringify([open.mock.calls, notices, plugin.settings])).not.toContain(token);

    verify.mockResolvedValueOnce(undefined);
    await buttons.get("Verify and connect")!();
    expect(verify).toHaveBeenCalledTimes(2);
    expect(refreshAuto).toHaveBeenCalledOnce();
    expect(setValues).toContainEqual({ name: "Separate sync key", value: "" });
    expect(empty).toHaveBeenCalledOnce();
    expect(notices.at(-1)).toContain("Connected. Run Sync now when ready.");
  } finally { vi.unstubAllGlobals(); }
});
