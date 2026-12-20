import { Manual } from "./sync/manual";
import { Scheduler, visible } from "./sync/scheduler";
import { connection } from "./sync/store";
import { runSync, setup, syncNow } from "./sync/ui";
import { apiVersion, Platform, Plugin, PluginSettingTab, requestUrl, Setting, type App } from "obsidian";
import { httpOver, type Http } from "./github/http";
import { DiagnosticsModal, PROTOCOL_ACTION } from "./diagnostics/modal";
import type { DiagnosticsHost, DiagnosticsSecrets } from "./diagnostics/runner";
import { runMacTrial } from "./sync/macTrial";
import { runMacProbe } from "./diagnostics/macProbe";
import { DiagnosticsSession } from "./diagnostics/session";
import { DEFAULT_SETTINGS, SECRET_IDS, type VaultSyncSettings } from "./settings";

/** `requestUrl` as the GitHub code's Http: never throws on an HTTP status. */
export const obsidianHttp: Http = httpOver(requestUrl);

function defaultDeviceName(): string {
  if (Platform.isAndroidApp) return Platform.isTablet ? "Android tablet" : "Android phone";
  if (Platform.isIosApp) return Platform.isTablet ? "iPad" : "iPhone";
  if (Platform.isMacOS) return "Mac";
  if (Platform.isWin) return "Windows PC";
  return "Computer";
}

export default class VaultSyncPlugin extends Plugin {
  private status?: HTMLElement;
  private disposed = false;
  private readonly autoSlot = "forge-vault-sync:auto";
  readonly scheduler = new Scheduler(poll => runSync(this, false, { poll }), text => {
    this.status?.setText(text ? "Notes · " + text : "");
    this.status?.toggle(text !== "");
  });

  autoEnabled() {
    if (this.disposed || typeof this.app.loadLocalStorage !== "function") return false;
    const generation = connection(this.app)?.generation;
    return !!generation && this.app.loadLocalStorage(this.autoSlot) === generation;
  }

  setAuto(generation: string, value: boolean) {
    this.app.saveLocalStorage(this.autoSlot, value ? generation : null);
    this.refreshAuto();
  }

  refreshAuto() {
    this.scheduler.enable(this.autoEnabled());
  }

  private startAuto() {
    if (this.disposed || !(Platform.isDesktopApp || Platform.isAndroidApp)) return;
    this.status = Platform.isDesktopApp ? this.addStatusBarItem() :
      document.body.createDiv({ cls: "forge-mobile-sync" });
    this.status.hide();
    this.register(() => this.status?.remove());
    const changed = (file: { path: string }, old?: string) => {
      if (visible(file.path) || (old && visible(old))) this.scheduler.edit();
    };
    const vault = this.app.vault;
    this.registerEvent(vault.on("create", changed));
    this.registerEvent(vault.on("modify", changed));
    this.registerEvent(vault.on("delete", changed));
    this.registerEvent(vault.on("rename", changed));
    const foreground = () => this.scheduler.foreground(!document.hidden);
    this.registerDomEvent(document, "visibilitychange", foreground);
    this.registerDomEvent(window, "online", () => this.scheduler.network(true));
    this.registerDomEvent(window, "offline", () => this.scheduler.network(false));
    this.scheduler.network(navigator.onLine);
    foreground();
    this.refreshAuto();
  }

  readonly manual = new Manual(this.app, obsidianHttp);
  override settings: VaultSyncSettings = { ...DEFAULT_SETTINGS };
  diagnosticsModal: DiagnosticsModal | null = null;
  /** Lives as long as the plugin, so a run outlasts its dialog and there is never more than one. */
  readonly diagnostics = new DiagnosticsSession((progress) => this.diagnosticsHost(progress));
  protocolReceivedAt: string | null = null;
  private protocolRegistered = false;
  /** Keys typed this session, used when secret storage is missing. */
  private readonly memorySecrets = new Map<string, string>();

  override async onload(): Promise<void> {
    this.register(() => {
      this.disposed = true;
      this.scheduler.stop();
    });
    await this.loadSettings();
    if (this.disposed) return;
    this.app.workspace.onLayoutReady(() => this.startAuto());
    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => void syncNow(this) });
    if (!this.settings.deviceName) this.settings.deviceName = defaultDeviceName();

    this.addCommand({
      id: "run-diagnostics",
      name: "Run diagnostics",
      callback: () => this.openDiagnostics(),
    });

    try {
      this.registerObsidianProtocolHandler(PROTOCOL_ACTION, () => {
        this.protocolReceivedAt = new Date().toISOString();
        if (this.diagnosticsModal) this.diagnosticsModal.protocolReceived();
        else this.openDiagnostics();
      });
      this.protocolRegistered = true;
    } catch (error) {
      console.error("Forge Vault Sync: couldn't register the obsidian:// handler", error);
    }

    this.addSettingTab(new VaultSyncSettingTab(this.app, this));
  }

  openDiagnostics(): void {
    if (this.diagnosticsModal) return;
    this.diagnosticsModal = new DiagnosticsModal(this.app, this);
    this.diagnosticsModal.open();
  }

  async loadSettings(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<VaultSyncSettings> | null) };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private secretStorage(): DiagnosticsSecrets | null {
    const storage = (this.app as App & { secretStorage?: DiagnosticsSecrets }).secretStorage;
    return storage && typeof storage.getSecret === "function" ? storage : null;
  }

  hasSecretStorage(): boolean {
    return this.secretStorage() !== null;
  }

  /** Secrets never go into data.json: secret storage if Obsidian has it, otherwise memory only. */
  getSecret(key: keyof typeof SECRET_IDS): string | null {
    const id = SECRET_IDS[key];
    return this.secretStorage()?.getSecret(id) || this.memorySecrets.get(id) || null;
  }

  setSecret(key: keyof typeof SECRET_IDS, value: string): void {
    const id = SECRET_IDS[key];
    this.memorySecrets.set(id, value);
    this.secretStorage()?.setSecret(id, value);
  }

  diagnosticsHost(progress: (text: string) => void): DiagnosticsHost {
    const adapter = this.app.vault.adapter;
    const memory = (performance as Performance & { memory?: { jsHeapSizeLimit: number } }).memory;
    const nav = navigator as Navigator & { deviceMemory?: number };
    const platform = [
      Platform.isAndroidApp && "Android",
      Platform.isIosApp && "iOS",
      Platform.isDesktopApp && "desktop",
      Platform.isTablet && "tablet",
      Platform.isPhone && "phone",
    ].filter(Boolean);
    return {
      http: obsidianHttp,
      fetch: typeof fetch === "function" ? fetch.bind(window) : undefined,
      files: {
        exists: (p) => adapter.exists(p),
        read: (p) => adapter.read(p),
        write: (p, t) => adapter.write(p, t),
        readBinary: (p) => adapter.readBinary(p),
        writeBinary: (p, d) => adapter.writeBinary(p, d),
        appendBinary: typeof adapter.appendBinary === "function" ? (p, d) => adapter.appendBinary(p, d) : undefined,
        remove: (p) => adapter.remove(p),
        mkdir: (p) => adapter.mkdir(p),
      },
      secrets: this.secretStorage(),
      scratchDir: `${this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`}/diagnostics`,
      environment: {
        Platform: platform.join(", ") || "unknown",
        "Obsidian API": apiVersion,
        "Plugin version": this.manifest.version,
        "User agent": navigator.userAgent,
        "Device memory": nav.deviceMemory ? `${nav.deviceMemory} GB (approximate)` : "not reported",
        "JS heap limit": memory ? `${Math.round(memory.jsHeapSizeLimit / 1024 / 1024)} MB` : "not reported",
      },
      protocolRegistered: this.protocolRegistered,
      now: () => Date.now(),
      progress,
    };
  }
}

class VaultSyncSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: VaultSyncPlugin,
  ) {
    super(app, plugin);
  }

  override display(): void {
    const { containerEl } = this;
    containerEl.empty();
    setup(containerEl.createDiv(), this.plugin);
    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Used in commit messages and in the names of conflict copies.")
      .addText((t) =>
        t.setValue(this.plugin.settings.deviceName).onChange(async (v) => {
          this.plugin.settings.deviceName = v.trim();
          await this.plugin.saveSettings();
        }),
      );
    new Setting(containerEl)
      .setName("Diagnostics")
      .setDesc("Tests uploads, downloads, files, links and secret storage on this device.")
      .addButton((b) => b.setButtonText("Open").onClick(() => this.plugin.openDiagnostics()));
    if (Platform.isDesktopApp && Platform.isMacOS) {
      const probe = new Setting(containerEl)
        .setName("Mac file creation probe")
        .setDesc("Local only. Leaves a small test folder in /private/tmp. No key, network or vault files. Does not enable sync.");
      const result = containerEl.createDiv({ cls: "forge-vault-sync-probe" });
      probe.addButton(button => button.setButtonText("Run local probe").onClick(async () => {
        button.setDisabled(true);
        result.setText("Testing file creation…");
        try {
          result.setText(await runMacProbe() + "\nOwner ACL changes can still allow edits. Sync is unchanged.");
        } catch { result.setText("Local probe unavailable."); }
        finally { button.setDisabled(false); }
      }));
      const trial = new Setting(containerEl)
        .setName("Disposable Mac placement trial")
        .setDesc("Local only. Leaves about 10–21 MiB of synthetic files in a new /private/tmp folder. No key, network or vault files. Does not enable automatic placement.");
      const trialResult = containerEl.createDiv({ cls: "forge-vault-sync-probe" });
      trial.addButton(button => button.setButtonText("Run placement trial").onClick(async () => {
        button.setDisabled(true);
        trialResult.setText("Testing disposable files…");
        try { trialResult.setText(await runMacTrial()); }
        catch { trialResult.setText("Could not start the disposable trial."); }
        finally { button.setDisabled(false); }
      }));
    }
  }
}
