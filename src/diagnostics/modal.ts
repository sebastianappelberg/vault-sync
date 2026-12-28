import { App, Modal, Notice, Setting } from "obsidian";
import { parseRepository } from "../github/http";
import { keyTemplateUrl } from "../github/keyTemplate";
import { parseSizes } from "../settings";
import type VaultSyncPlugin from "../main";
import { describeDraft, formatReport } from "./runner";

export const PROTOCOL_ACTION = "forge-vault-sync-diagnostics";

export class DiagnosticsModal extends Modal {
  private token = "";
  private output: HTMLTextAreaElement | null = null;
  private status: HTMLElement | null = null;
  private runButton: HTMLButtonElement | null = null;
  private leftoverSetting: Setting | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(
    app: App,
    private readonly plugin: VaultSyncPlugin,
  ) {
    super(app);
    this.token = plugin.getSecret("diagnosticsKey") ?? "";
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass("forge-vault-sync-diagnostics");
    this.titleEl.setText("Forge Vault Sync diagnostics");
    contentEl.createEl("p", {
      text:
        "Tests what this device can do, using a throwaway GitHub repository (not your vault). " +
        "It uploads test files to a draft release there and downloads them back. It never deletes anything on GitHub: " +
        "delete the draft releases it lists below on the repository's Releases page, then tap Forget it.",
    });

    const settings = this.plugin.settings;
    new Setting(contentEl)
      .setName("Test repository")
      .setDesc("owner/name of an empty private repository made for this test.")
      .addText((t) =>
        t
          .setPlaceholder("owner/forge-vault-sync-test")
          .setValue(settings.diagnosticsRepo)
          .onChange(async (v) => {
            settings.diagnosticsRepo = v.trim();
            await this.plugin.saveSettings();
          }),
      );
    new Setting(contentEl)
      .setName("Test key")
      .setDesc(
        this.plugin.hasSecretStorage()
          ? "A fine-grained key for the test repository only, with Contents: read and write. Kept in Obsidian's secret storage."
          : "A fine-grained key for the test repository only, with Contents: read and write. Not saved: this Obsidian has no secret storage.",
      )
      .addButton((b) =>
        b.setButtonText("Create test key").onClick(() => {
          const repo = parseRepository(settings.diagnosticsRepo);
          window.open(
            keyTemplateUrl({
              name: "Forge Vault Sync diagnostics",
              description: `Throwaway key for Forge Vault Sync diagnostics. Under Repository access choose Only select repositories and pick ${repo?.repo ?? "the test repository"}.`,
              ...(repo ? { owner: repo.owner } : {}),
              expiresIn: 7,
              permissions: { contents: "write" },
            }),
            "_blank",
            "noopener,noreferrer",
          );
        }),
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("github_pat_…")
          .setValue(this.token)
          .onChange((v) => {
            this.token = v.trim();
            this.plugin.setSecret("diagnosticsKey", this.token);
          });
      });
    new Setting(contentEl)
      .setName("Upload sizes (MB)")
      .setDesc("Tried smallest first; stops at the first failure. If Obsidian closes during a size, the next run reports it.")
      .addText((t) =>
        t.setValue(settings.diagnosticsSizes).onChange(async (v) => {
          settings.diagnosticsSizes = v;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(contentEl).addButton((b) => {
      this.runButton = b.buttonEl;
      b.setButtonText("Run diagnostics")
        .setCta()
        .onClick(() => this.run());
    });
    this.status = contentEl.createEl("p", { cls: "forge-vault-sync-status" });
    this.leftoverSetting = new Setting(contentEl)
      .setName("Test releases to delete on GitHub")
      .addButton((b) =>
        b.setButtonText("Forget it").onClick(async () => {
          await this.plugin.diagnostics.forgetDrafts();
        }),
      );

    const link = `obsidian://${PROTOCOL_ACTION}?nonce=${Date.now()}`;
    const linkPara = contentEl.createEl("p");
    linkPara.appendText("After the run, tap this link to test the obsidian:// handler: ");
    linkPara.createEl("a", { text: "open test link", href: link });

    this.output = contentEl.createEl("textarea", { cls: "forge-vault-sync-report" });
    this.output.readOnly = true;
    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Copy report").onClick(() => void this.copy()))
      .addButton((b) => b.setButtonText("Save report as note").onClick(() => void this.saveNote()));
    // The run belongs to the plugin, not this dialog: attach to it, or look for a stopped one.
    const session = this.plugin.diagnostics;
    this.unsubscribe = session.subscribe(() => this.render());
    this.render();
    if (!session.busy) void session.loadLeftover();
  }

  /** Called by the plugin when the obsidian:// test link arrives. */
  protocolReceived(): void {
    this.render();
  }

  private render(): void {
    const session = this.plugin.diagnostics;
    if (this.output) this.output.value = session.report ? formatReport(session.report, this.plugin.protocolReceivedAt) : "";
    this.status?.setText(session.running ? `Running: ${session.status}` : session.status);
    if (this.runButton) this.runButton.disabled = session.busy;
    this.leftoverSetting?.settingEl.toggle(!session.busy && session.hasDrafts);
    if (this.leftoverSetting) {
      const list = session.draftsUnreadable
        ? `The list of test releases ${session.draftsUnreadable}. Delete every "Forge Vault Sync diagnostics" draft in the test repository's Releases page, then tap Forget it.`
        : session.drafts.map(describeDraft).join("\n");
      this.leftoverSetting.setDesc(
        `${list}\nDelete these on the test repository's Releases page, then tap Forget it. Forget it only clears this list; it deletes nothing on GitHub.`,
      );
    }
  }

  private run(): void {
    const session = this.plugin.diagnostics;
    if (session.busy) return;
    const repo = parseRepository(this.plugin.settings.diagnosticsRepo);
    if (!repo) return void new Notice("Enter the test repository as owner/name.");
    if (!this.token) return void new Notice("Enter the test key.");
    void session.start({ ...repo, token: this.token, sizesMB: parseSizes(this.plugin.settings.diagnosticsSizes) });
  }

  private async copy(): Promise<void> {
    if (!this.output?.value) return;
    try {
      await navigator.clipboard.writeText(this.output.value);
      new Notice("Report copied");
    } catch {
      this.output.select();
      new Notice("Couldn't copy; the report is selected, copy it by hand");
    }
  }

  private async saveNote(): Promise<void> {
    if (!this.output?.value) return;
    const path = `Forge Vault Sync diagnostics ${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.md`;
    await this.app.vault.create(path, this.output.value);
    new Notice(`Saved ${path}`);
  }

  override onClose(): void {
    // The run, if any, carries on; reopening the dialog shows it.
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.plugin.diagnosticsModal = null;
    this.contentEl.empty();
  }
}
