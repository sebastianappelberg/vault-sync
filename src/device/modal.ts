import { Modal, Notice, Platform } from "obsidian";
import qrcode from "qrcode-generator";
import type VaultSyncPlugin from "../main";
import { replaceSyncKey } from "../sync/connectionKey";
import { connection } from "../sync/store";
import { action, createSetup, setupLink, unlock, type Credentials } from "./link";

export function registerDeviceSetup(plugin: VaultSyncPlugin) {
  if (!(Platform.isDesktopApp || Platform.isAndroidApp || Platform.isIosApp)) return;
  let active: DeviceModal | undefined;
  plugin.register(() => active?.close());
  function open(link?: string, onConnected?: () => void) {
    try {
      if (active) return void new Notice("Close the current device setup first.");
      const target = connection(plugin.app);
      if (link && target) return void new Notice("Open the setup link in a disconnected vault.");
      active = new DeviceModal(plugin, () => { active = undefined; }, onConnected);
      active.open();
      if (target) active.share(target.name, target.id);
      else active.receive(link);
    } catch {
      active?.close();
      new Notice("Cannot open device setup. Check Obsidian and your connection settings.");
    }
  }
  plugin.addCommand({ id: "add-device", name: "Add a device", callback: () => open() });
  try {
    plugin.registerObsidianProtocolHandler(action, data => {
      try {
        if (Object.keys(data).some(k => k !== "action" && k !== "setup")) throw Error();
        open(setupLink(data.setup));
      } catch { new Notice("Invalid or unsupported device setup link."); }
    });
  } catch { new Notice("Setup links unavailable. Paste the link in Add a device."); }
  return (onConnected: () => void) => open(undefined, onConnected);
}

class DeviceModal extends Modal {
  private closed = false;

  constructor(private plugin: VaultSyncPlugin, private release: () => void, private onConnected?: () => void) {
    super(plugin.app);
    this.setTitle("Add a device");
  }

  override onClose() {
    this.closed = true;
    this.contentEl.empty();
    this.release();
  }

  private line(text: string) { this.contentEl.createEl("p", { text }); }

  private field(label: string, limit: number, password = false) {
    const row = this.contentEl.createEl("label", { text: label });
    const input = row.createEl("input", { cls: "forge-vault-sync-field" });
    input.type = password ? "password" : "text";
    input.maxLength = limit;
    input.autocomplete = "off";
    input.autocapitalize = "none";
    input.spellcheck = false;
    return input;
  }

  private button(text: string, click: () => void | Promise<void>) {
    const button = this.contentEl.createEl("button", { text });
    button.onclick = click;
    return button;
  }

  share(name: string, id: number) {
    this.line("Share access to " + name + " (ID " + id + ") only with a device you control.");
    this.line("Anyone with both the link and code can use your GitHub key, including any other permissions it has. Use a key limited to this repository. Revoking it affects every device using it.");
    const generate = this.button("Create setup link", async () => {
      generate.disabled = true;
      try {
        const key = this.plugin.getSecret("syncKey");
        const current = connection(this.plugin.app);
        if (!key || current?.name !== name || current.id !== id) throw Error();
        const { link, code } = await createSetup({ name, id, key });
        if (this.closed) return;
        const qr = qrcode(0, "M");
        qr.addData(link);
        qr.make();
        const image = this.contentEl.createEl("img", { cls: "forge-vault-sync-qr" });
        image.alt = "Encrypted setup link";
        image.src = qr.createDataURL(5);
        this.line("Scan with the new device or copy this link. If it doesn’t open, paste it into Add a device there.");
        const output = this.field("Encrypted setup link", 700);
        output.readOnly = true;
        output.value = link;
        output.onclick = () => output.select();
        this.button("Show separate code", () => {
          this.contentEl.empty();
          this.line("Enter this code on the new device or send it through a different private channel. Never send it with the link. Both remain usable until the key is expired or revoked.");
          const secret = this.field("Setup code", 22);
          secret.readOnly = true;
          secret.value = code;
          secret.onclick = () => secret.select();
          this.button("Done", () => this.close());
        });
      } catch {
        new Notice("Cannot create setup link. Verify the repository and sync key in settings first.");
        generate.disabled = false;
      }
    });
  }

  receive(link = "") {
    this.line("Only use a link you created on your own device. Enter the code shown separately there.");
    const source = this.field("Encrypted setup link", 700);
    source.value = link;
    const secret = this.field("Setup code", 23, true);
    this.button("Cancel", () => this.close());
    const review = this.button("Review setup", async () => {
      review.disabled = true;
      try {
        const credentials = await unlock(source.value, secret.value);
        if (!this.closed) this.confirm(credentials);
      } catch {
        new Notice("Cannot unlock setup. Check the code or create a new link from a verified connection.");
        review.disabled = false;
      } finally { secret.value = ""; }
    });
  }

  private confirm({ name, id, key }: Credentials) {
    const plugin = this.plugin;
    this.contentEl.empty();
    this.line("Connect vault “" + plugin.app.vault.getName() + "” to GitHub repository " + name + " (ID " + id + ")?");
    this.line("Check the owner and repository on your other device. Verification writes an empty Git blob. Back up first. Sync now can upload local files and download changes. Automatic sync starts off.");
    this.line(plugin.hasSecretStorage() ? "The shared key will be saved in Obsidian secret storage." :
      "The shared key stays in memory. Re-enter it after restarting.");
    const device = this.field("Device name for commits and conflict copies", 64);
    this.button("Cancel", () => this.close());
    const confirm = this.button("Verify and connect", async () => {
      const label = device.value.trim();
      if (!/^[\p{L}\p{N} _.-]{1,64}$/u.test(label) || !/[\p{L}\p{N}]/u.test(label) || label.includes(key))
        return void new Notice("Enter a device name using letters, numbers, spaces, dots, underscores or dashes.");
      confirm.disabled = true;
      device.disabled = true;
      try {
        await plugin.manual.exclusive(async () => {
          if (this.closed || connection(plugin.app)) throw Error();
          await plugin.manual.setup(name, key, () => {
            // Activation rolls back the new connection if cancelled or key storage fails.
            if (this.closed) throw Error();
            replaceSyncKey(plugin, key);
          }, undefined, undefined, id);
          this.contentEl.empty();
          this.line("Saving the connection…");
          plugin.settings.deviceName = label;
          await plugin.saveSettings();
          plugin.refreshAuto();
        });
        new Notice("Connected. Run Sync now when ready.");
      } catch {
        if (!this.closed) new Notice("Setup failed. A repository with the same name may have a different ID. Verify the original repository and key before retrying.");
        return;
      } finally { if (!this.closed) this.close(); }
      this.onConnected?.();
    });
  }
}
