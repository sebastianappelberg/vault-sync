import { Modal, Notice, Platform, Setting, type TextComponent } from "obsidian";
import { parseRepository } from "../github/http";
import { syncKeyUrl } from "../github/keyTemplate";
import { replaceSyncKey } from "./connectionKey";
import type VaultSyncPlugin from "../main";
import type { Approval, Outcome, PullReview } from "../engine";
import { SyncError } from "./error";
import { node } from "./node";
import { connection, Journal, MissingJournal } from "./store";
import type { Library, LibraryReview, LibraryStepResult, Selection } from "../library/sync";
import { same } from "../engine/content";
import { historyMessage, names, onlyHeld, syncResult, type LibraryReport, type NoteReport, type Result, type RunResult } from "./scheduler";
import { conflictSetting } from "./conflicts";
import { Editors } from "./editors";
import { Notes } from "./vault";

const desktop: {
  fs(): { promises: NonNullable<ConstructorParameters<typeof Notes>[1]> };
} = node;

async function shareCopy(filename: string, bytes: Uint8Array) {
  try {
    const file = new File([bytes.slice().buffer], filename, { type: "application/octet-stream" });
    if (!navigator.canShare || navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: filename });
      return;
    }
  } catch (error) {
    if ((error as { name?: string } | null)?.name === "AbortError") return; // the owner closed the share sheet
  }
  new Notice("Couldn’t share this copy. If a text preview is shown, use Select for copying and paste it elsewhere. Otherwise save this version on a computer.", 10000);
}

function versionView(modal: Modal, urls: string[], label: string, filename: string, bytes: Uint8Array) {
  const section = modal.contentEl.createEl("details");
  section.createEl("summary", { text: label });
  section.ontoggle = () => {
    if (!section.open || section.childElementCount > 1) return;
    const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: "application/octet-stream" }));
    urls.push(url);
    const link = section.createEl("a", { text: "Download copy", href: url });
    link.download = filename;
    // iOS may ignore the download link. Its share sheet can save to Files.
    const canShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
    if (canShare) section.createEl("button", { text: "Share / Save copy" }).onclick = () => shareCopy(filename, bytes);
    try {
      const value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const preview = section.createEl("textarea");
      preview.readOnly = true;
      preview.rows = 10;
      preview.value = value;
      section.createEl("button", { text: "Select for copying" }).onclick = () => { preview.focus(); preview.select(); };
    } catch { section.createEl("p", { text: canShare ? "Binary version. Use the download link or Share / Save copy." : "Binary version. Use the download link." }); }
  };
}

function desktopReview(modal: Modal, review: PullReview) {
  const urls: string[] = [];
  modal.onClose = () => urls.forEach(url => URL.revokeObjectURL(url));
  const content = modal.contentEl;
  content.createEl("p", { text: "Snapshot of main " + review.head +
    ". Save copies outside the vault. If either side changed, close and sync again for a fresh review." });
  content.createEl("p", { text: "Back up the current files first. Place conflict copies before moving originals aside. " +
    "Check folder spellings and links. Place each proposed download only at its empty listed path, then run Sync now. " +
    "Downloads preserve exact bytes. Copying text may change line endings." });
  for (const { path, expected, bytes, incoming, copy, kind } of review.actions) {
    content.createEl("h4", { text: path });
    if (copy) content.createEl("p", { text: "Preserve your device version at " + copy + " first." });
    const show = (label: string, data: Uint8Array) =>
      versionView(modal, urls, label + " · " + data.length + " bytes", "vault-" + crypto.randomUUID() + ".bin", data);
    if (expected) show("Device at scan", expected);
    if (incoming && !same(incoming, bytes)) show("GitHub original", incoming);
    if (bytes) show(incoming ? same(incoming, bytes) ? "Place GitHub version" : "Place merged version" : "Place conflict copy", bytes);
    else content.createEl("p", { text: kind === "removeEmptyFolder" ? "Move aside only if empty." :
      "Pending removal. Move outside the vault only after checking for edits and saving a backup." });
  }
}

// Read-only and available offline. Never replace the uncertain file from
// this view. The owner can compare versions and save a separate copy.
async function recovery(plugin: VaultSyncPlugin, path?: string) {
  try {
    const target = connection(plugin.app);
    if (!target) throw new SyncError("No device journal is connected.");
    const backups = await new Journal(target).listBackups();
    const modal = new Modal(plugin.app);
    modal.setTitle("Recovery versions for " + target.name);
    const urls: string[] = [];
    modal.onClose = () => urls.forEach(url => URL.revokeObjectURL(url));
    const versions = backups.filter(b => !path || b.path === path).reverse();
    modal.contentEl.createEl("p", { text: versions.length
      ? "Save each version you need separately. Compare the intended write with your device and GitHub before editing the original. Downloads preserve exact bytes."
      : "No recorded versions for this selection." });
    for (const version of versions) {
      versionView(modal, urls, version.path + " · " + version.source + " · " + version.sha.slice(0, 12),
        version.sha.slice(0, 12) + "-" + version.path.split("/").pop(), version.bytes);
    }
    modal.open();
  } catch (error) { new Notice(failure(error), 10000); }
}

function confirmation(
  plugin: VaultSyncPlugin,
  title: string,
  approve: string,
  render: (content: HTMLElement) => void,
  cancel = "Cancel",
) {
  return new Promise<boolean>(resolve => {
    const modal = new Modal(plugin.app);
    modal.setTitle(title);
    render(modal.contentEl);
    new Setting(modal.contentEl)
      .addButton(b => b.setButtonText(cancel).onClick(() => modal.close()))
      .addButton(b => b.setButtonText(approve).setClass("mod-warning").onClick(() => {
        resolve(true);
        modal.close();
      }));
    modal.onClose = () => resolve(false);
    modal.open();
  });
}

function confirmChanges(plugin: VaultSyncPlugin, repo: string, changes: Approval[]) {
  return confirmation(plugin, "Review changes on " + repo, "Approve listed changes", content => {
    for (const change of changes) {
      content.createEl("p", { text: change.direction === "placement"
        ? change.observed === null
          ? "GitHub changed after a manual pull. Did you move this file aside? Cancel and restore the backup unless you intend to delete the GitHub version."
          : "This file matches an earlier download. GitHub has changed or deleted it. Approve only if you intend to sync this old version, which may restore a deletion. Otherwise back it up and move it aside."
        : change.direction === "rollback"
        ? "A previous sync write might be incomplete. " +
          (change.observed === null ? "The file is missing." : "Local contents differ from the last recorded version.") +
          " Approve only intentional edits or deletions. If unsure, inspect recovery versions, cancel and save separate copies before retrying."
        : change.direction === "push"
        ? "Delete on GitHub (main)" : "Replace or remove on this device" });
      for (const text of change.paths) {
        content.createDiv({ text });
        if (change.direction === "rollback" || change.direction === "placement") {
          content.createEl("small", { text: `Local ${change.observed?.slice(0, 12) ?? "missing"} · expected ${change.expected?.slice(0, 12) ?? "absent"} · main ${change.head.slice(0, 12)}` });
          new Setting(content).addButton(b => b.setButtonText("Inspect recovery versions").onClick(() => recovery(plugin, text)));
        }
      }
    }
  });
}

function confirmReset(plugin: VaultSyncPlugin, repo: string, replaced = false) {
  const title = replaced ? "Repository replaced" : "Missing device journal";
  return confirmation(plugin, title, "I checked both — start fresh", content => {
    content.createEl("p", { text: replaced
      ? `GitHub reports a different repository at ${repo}. This starts a new connection without shared history, with automatic sync off. Inspect and back up both sides before continuing.`
      : `Inspect and back up your vault and GitHub first. Interrupted work and previous bases cannot be recovered. Starting fresh with ${repo} may restore deletions or create conflict copies. Automatic sync starts off for a fresh connection.` });
  });
}

function failure(error: unknown) {
  return error instanceof SyncError ? error.message :
    "Sync stopped. Check network, storage space, file access and current Obsidian version. Retry Sync now to recover.";
}

function preferences(plugin: VaultSyncPlugin, generation?: string) {
  const slot = "forge-vault-sync:library:" + generation;
  const raw = plugin.app.loadLocalStorage(slot) as { mode?: unknown; folders?: unknown } | null;
  const selection: Selection = { mode: raw?.mode === "all" || raw?.mode === "chosen" ? raw.mode : "none",
    folders: Array.isArray(raw?.folders) ? raw.folders.filter((f: unknown): f is string => typeof f === "string") : [] };
  return { selection, save: () => plugin.app.saveLocalStorage(slot, selection) };
}

function reviewLibraryChange(plugin: VaultSyncPlugin, change: LibraryReview) {
  const approve = change.local === null ? "I deleted this file" : "I edited this file";
  return confirmation(plugin, "Review a changed library download", approve, content => {
    content.createEl("p", { text: change.path });
    content.createEl("p", { text: "A power loss can leave a partial or missing file even after a successful sync. " +
      "Approve only an intentional change. If unsure, cancel, back up your copy and compare with GitHub." });
    for (const [label, hash] of [
      ["Protected version", change.intended], ["Last synchronized", change.base], ["Device", change.local],
      ["GitHub", change.remote], ["Main commit", change.head],
    ]) content.createEl("p", { text: label + " · " + (hash === undefined ? "unknown" : hash ?? "missing") });
    content.createEl("p", { text: change.local === null
      ? "The missing file will be included in the index removal review. GitHub keeps its asset."
      : "Sync this device version. If GitHub also changed, keep both versions." });
  });
}

function confirmRemoval(plugin: VaultSyncPlugin, paths: string[]) {
  return confirmation(plugin, "Remove missing library paths from main?", "Remove entries", content => {
    content.createEl("p", { text: "Approve only intentional moves or deletions. Release assets remain on GitHub." });
    for (const text of paths) content.createDiv({ text });
  }, "Keep entries");
}

const lastWakes = new WeakMap<VaultSyncPlugin, number>();

export function syncNow(plugin: VaultSyncPlugin, manualPulls = false) {
  plugin.refreshVisibility?.();
  return plugin.scheduler.manual(() => runSync(plugin, manualPulls));
}

export async function runSync(plugin: VaultSyncPlugin, manualPulls: boolean, automatic?: { poll: boolean }): Promise<RunResult> {
  let notes: NoteReport | undefined;
  let outcome: Result = "retry";
  let reason: string | undefined;
  let paths: string[] = [], partial: true | undefined;
  let review: PullReview | undefined;
  const lib: { result?: LibraryStepResult } = {};
  const lines = new Set<string>();
  let status = "Changes not approved. Run Sync now to review again.";
  try {
    await plugin.manual.exclusive(async () => {
      const key = plugin.getSecret("syncKey") ?? "";
      const wakes = plugin.scheduler?.wakes;
      if (wakes !== undefined && lastWakes.get(plugin) !== wakes) {
        lastWakes.set(plugin, wakes);
        plugin.manual.clearLibraryBackoff?.();
      }
      if (automatic) {
        if (!plugin.autoEnabled()) { outcome = "cancelled"; return; }
        if (!key) { outcome = "key"; return; }
        if (automatic.poll && await plugin.manual.unchanged(key)) {
          outcome = "unchanged";
          return;
        }
        if (!plugin.autoEnabled()) { outcome = "cancelled"; return; }
      } else new Notice("Checking vault and GitHub…");
      if (!(Platform.isDesktopApp || Platform.isAndroidApp || Platform.isIosApp)) throw new SyncError("Desktop, Android and iOS only.");
      const platform = Platform.isDesktopApp ? manualPulls ? "manual" : undefined : Platform.isIosApp ? "ios" : "android";
      const vault = new Notes(plugin.app.vault, Platform.isDesktopApp ? desktop.fs().promises : null, platform, new Editors(plugin.app));
      const generation = typeof plugin.app.loadLocalStorage === "function" ? connection(plugin.app)?.generation : undefined;
      const chosen = (): Selection => typeof plugin.app.loadLocalStorage === "function"
        ? preferences(plugin, generation).selection
        : { mode: "none", folders: [] };
      const selection = chosen();
      const settling = automatic && plugin.scheduler?.librarySettling?.();
      const cancelled = () => {
        if (plugin.scheduler?.wantsStop?.(Boolean(automatic))) return true;
        if (JSON.stringify(chosen()) === JSON.stringify(selection)) return false;
        if (!automatic) lines.add("Library selection changed during this sync. " + (plugin.autoEnabled()
          ? "Automatic sync goes on with the new selection." : "Run Sync now again for the new selection."));
        return true;
      };
      let lastNotePassAt = Date.now();
      const emitOutcome = (result: Outcome) => {
        review = result.review;
        outcome = syncResult(result);
        paths = onlyHeld(result) || review ? [...new Set(result.approvals.flatMap(a => a.paths))] : [];
        partial = result.partial;
        if (paths.length) status = partial
          ? "Changes not approved. Some other changes are waiting too. Run Sync now to review again."
          : "Other notes synced. These files wait for your review. Run Sync now to review again.";
        else if (result.status === "approval") status = "Changes not approved. Run Sync now to review again.";
        notes = !automatic && (outcome === "done" || outcome === "skipped")
          ? { result: outcome, at: Date.now() }
          : undefined;
        for (const { path, copy, publishedFirst } of result.conflicts) {
          const message = publishedFirst
            ? `Conflict at ${path} saved on GitHub as ${copy}. Local placement may still be pending.`
            : `Conflict at ${path} saved as ${copy}`;
          // Deliver immediately, before the journal acknowledges the report.
          if (!lines.has(message)) new Notice(message, 0);
          lines.add(message);
        }
        for (const path of result.losses ?? []) {
          const message = `A sync of ${path} was interrupted and its private copy has since been cleared. Any edit made to ${path} at that moment could not be recovered. Compare the note with GitHub and your backups.`;
          if (!lines.has(message)) new Notice(message, 0);
          lines.add(message);
        }
        for (const path of result.skipped) lines.add("Skipped obstructed path " + path);
        if (result.status === "synced") status = result.skipped.length
          ? "Some paths were skipped. Check for conflicting names, file types or folder spelling on both sides. " +
            "Back up before making changes, then run Sync now again."
          : "Notes synced.";
        if (result.status === "retry") status = result.retryReason === "history"
          ? historyMessage + " Retry Sync now shortly. If this continues, check the history of main."
          : result.open ? `The change from GitHub waits for ${names(result.open)}, which is open and still being edited or saved, or in a view that can't show it. Pause typing, click outside a canvas card or close the file. Everything else synced.`
          : "Sync incomplete. Check for changes or branch protection and retry.";
        reason = result.status === "retry" && !result.review ? status : undefined;
      };

      let notice: Notice | undefined;
      try {
        const library: Library | undefined = selection.mode === "none" || settling ? undefined : automatic
          ? {
              selection,
              vault,
              automatic: true,
              progress: message => plugin.scheduler?.setActivityDetail?.(message),
              pending: () => {},
              review: () => Promise.resolve(false),
              remove: () => Promise.resolve(false),
              cancelled,
              checkpoint: () => Promise.resolve(
                cancelled() || plugin.scheduler?.notesDue?.(lastNotePassAt)
                  ? "stop" : "continue",
              ),
              onResult: res => { lib.result = res; },
            }
          : {
              selection,
              vault,
              review: change => reviewLibraryChange(plugin, change),
              remove: paths => confirmRemoval(plugin, paths),
              progress: message => {
                notice ??= new Notice("Library", 0);
                notice.setMessage(message);
                plugin.scheduler?.setActivityDetail?.(message);
              },
              cancelled,
              pending: message => lines.add(message),
              onResult: res => { lib.result = res; },
            };
        await plugin.manual.run(vault, key, plugin.settings.deviceName || "Device", result => {
          if (result.status !== "retry" || result.conflicts.length === 0 && !result.losses?.length) {
            lastNotePassAt = Date.now();
          }
          emitOutcome(result);
        }, (repo, changes) => automatic ? Promise.resolve(false) : confirmChanges(plugin, repo, changes), library,
        automatic ? undefined : async runNotes => {
          if (cancelled()) return "stop";
          if (!plugin.scheduler?.notesDue?.(lastNotePassAt, true)) return "continue";
          plugin.scheduler.clearDue();
          notes = undefined;
          const next = await runNotes();
          lastNotePassAt = Date.now();
          const nextSchedule = syncResult(next);
          const nextPaths = onlyHeld(next) || next.review ? [...new Set(next.approvals.flatMap(a => a.paths))] : [];
          const nextReason = next.status === "retry" && !next.review
            ? next.retryReason === "history"
              ? historyMessage
              : next.open ? `The change from GitHub waits for ${names(next.open)}, which is open and still being edited or saved, or in a view that can't show it. Pause typing, click outside a canvas card or close the file. Everything else synced.`
              : "Sync incomplete. Check for changes or branch protection and retry."
            : undefined;
          plugin.scheduler.recordNotePass(
            nextPaths.length && !next.review
              ? { schedule: nextSchedule, paths: nextPaths, partial: next.partial }
              : nextReason ? { schedule: nextSchedule, reason: nextReason } : nextSchedule,
          );
          return "replan";
        });
        if (notice && outcome === "done") status = lines.size ? "Review sync results and pending library files." : "Notes and library synced.";
      } finally {
        notice?.hide();
        plugin.scheduler?.setActivityDetail?.("");
      }
    });
  } catch (error) {
    status = failure(error);
    reason = status;
    paths = [];
    outcome = error instanceof MissingJournal ? "journal" : "retry";
  }
  const warning = plugin.manual.expiry?.warning(true);
  if (warning) new Notice(warning, 10000);
  // Assigned in callbacks, which the compiler does not follow.
  const schedule = outcome as Result;
  const captured = lib.result;
  const libraryReport: LibraryReport | undefined = captured
    ? {
        attention: captured.attention,
        failed: captured.failed,
        retryReason: captured.retryReason,
        ok: !captured.retrying && !captured.yielded,
        more: captured.yielded,
        nextAt: captured.nextAt,
        retrying: captured.retrying,
      }
    : undefined;
  const report: RunResult = notes ? { notes, schedule, ...(reason ? { reason } : {}), ...(libraryReport ? { library: libraryReport } : {}) }
    : (schedule === "retry" || schedule === "open") && reason ? { schedule, reason, ...(libraryReport ? { library: libraryReport } : {}) }
    : paths.length && !review ? { schedule, paths, partial, ...(libraryReport ? { library: libraryReport } : {}) }
    : libraryReport ? { schedule, library: libraryReport } : schedule;
  if (automatic) return report;
  for (const path of paths) lines.add("Waiting for review: " + path);
  if (!lines.size && status === "Notes synced.") new Notice(status);
  else {
    const modal = new Modal(plugin.app);
    modal.setTitle("Forge Vault Sync");
    if (review) status = "Desktop pulls pending. Review and place files manually.";
    for (const text of [status, ...lines]) modal.contentEl.createEl("p", { text });
    if (review) desktopReview(modal, review);
    modal.open();
  }
  return report;
}

export function setup(container: HTMLElement, plugin: VaultSyncPlugin) {
  if (typeof plugin.app.loadLocalStorage !== "function") {
    container.createEl("p", { text: "Update Obsidian to use manual sync." });
    return;
  }
  const existing = connection(plugin.app);
  let name = existing?.name ?? "", key = "";
  if (existing) {
    container.createEl("p", { text: "Connected to " + name });
    const warning = plugin.manual.expiry.warning();
    if (warning) container.createEl("p", { text: warning });
    container.createEl("p", { text: "To renew, leave the repository unchanged. Create a new key and use Verify and connect before revoking the old one. Recovery and automatic sync settings stay in place." });
  } else {
    container.createEl("p", { text: "For your first vault, back up your files. Create a disposable private GitHub repository with only a README on main. A repository without a commit won’t work." });
    container.createEl("p", { text: "To join, use the existing private repository, ideally with an empty local vault. Back up existing files first. Sync now uploads local-only files and keeps different local versions as conflict copies." });
  }
  new Setting(container).setName("Private repository")
    .setDesc("Sync now exchanges files including attachments and deletions. Dot-prefixed paths and the Obsidian configuration folder are excluded. Books require separate opt-in.")
    .addText(t => t.setPlaceholder("owner/repository").setValue(name).onChange(v => { name = v.trim(); }));
  new Setting(container).setName("Fine-grained GitHub key")
    .setDesc("The template requests Contents read and write for 366 days. Under Repository access, manually choose Only select repositories and pick just this vault repository. When GitHub reports expiry, Sync warns within 14 days.")
    .addButton(b => b.setButtonText("Create key").onClick(() => {
      const repo = parseRepository(name);
      if (!repo || /^\.+$/.test(repo.repo)) {
        new Notice("Enter owner/repository first.");
        return;
      }
      window.open(syncKeyUrl(repo.owner, repo.repo, plugin.settings.deviceName || "Device"), "_blank", "noopener,noreferrer");
    }));
  let keyInput: TextComponent | undefined;
  new Setting(container).setName(existing ? "Renew sync key" : "Separate sync key")
    .setDesc(plugin.hasSecretStorage() ? "Paste the key here. Saved in Obsidian secret storage after verification." : "Held in memory only. Re-enter after restarting.")
    .addText(t => {
      keyInput = t;
      t.inputEl.type = "password";
      t.inputEl.autocomplete = "off";
      t.onChange(v => { key = v.trim(); });
    });
  new Setting(container).setName("Verify access")
    .setDesc("Checks access with an empty Git blob without uploading vault files. New connections start with automatic sync off. Changing repositories starts with no shared history.")
    .addButton(b => b.setButtonText("Verify and connect").onClick(async () => {
      const token = key, repo = name;
      const cancelled = new Error("Cancelled");
      try {
        const connect = (generation?: string) => plugin.manual.exclusive(async () => {
          if (connection(plugin.app)?.generation !== existing?.generation)
            throw new SyncError("Connection changed. Reopen settings before continuing.");
          await plugin.manual.setup(repo, token, () => replaceSyncKey(plugin, token), generation, async () => {
            if (!await confirmReset(plugin, repo, true)) throw cancelled;
          });
        });
        try { await connect(); }
        catch (error) {
          if (!(error instanceof MissingJournal)) throw error;
          if (!await confirmReset(plugin, repo)) return;
          await connect(error.generation);
        }
        plugin.refreshAuto();
        key = "";
        keyInput?.setValue("");
        container.empty();
        setup(container, plugin);
        new Notice(plugin.autoEnabled() ? "Connected. Automatic sync enabled." : "Connected. Run Sync now when ready.");
      } catch (error) {
        if (error === cancelled) return;
        new Notice(error instanceof SyncError ? error.message :
          "Could not finish connecting. Check network and storage, then reopen settings to verify the connection.", 10000);
      }
    }));
  if (existing) {
    if (Platform.isDesktopApp || Platform.isAndroidApp || Platform.isIosApp) {
      new Setting(container).setName("Automatic note sync on this device")
        .setDesc("Starts immediately. Includes attachments, deletions and selected library files. Use Sync now below to review held files, paused changes and library items needing approval, see skipped paths or run a full check. Automatic sync resumes once reviews are resolved.")
        .addToggle(toggle => toggle.setValue(plugin.autoEnabled()).onChange(value => {
          plugin.setAuto(existing.generation, value);
          toggle.setValue(plugin.autoEnabled());
        }));
    }
    const { selection, save } = preferences(plugin, existing.generation);
    new Setting(container).setName("Library on this device")
      .setDesc("Opting in uploads existing PDFs, EPUBs and new files ≥20 MiB in scope to private GitHub releases automatically when automatic sync is on, or on Sync now. Assets are retained after deletion. Android and iOS upload books up to 20 MiB.")
      .addDropdown(d => d.addOptions({ none: "Off", chosen: "Chosen folders", all: "All files" })
        .setValue(selection.mode).onChange(mode => {
          selection.mode = mode as Selection["mode"];
          save();
          plugin.manual.resetLibraryCache?.();
          if (selection.mode === "none" || selection.mode === "chosen" && !selection.folders.length)
            plugin.scheduler?.clearLibrary?.();
          else if (plugin.autoEnabled())
            plugin.scheduler?.libraryChanged?.(0);
        }));
    new Setting(container).setName("Chosen folders")
      .setDesc("One exact vault-relative folder per line, including subfolders. Example: Books/Work")
      .addTextArea(t => t.setValue(selection.folders.join("\n")).onChange(value => {
        selection.folders = value.split("\n").map(v => v.trim()).filter(Boolean);
        save();
        plugin.manual.resetLibraryCache?.();
        if (selection.mode === "chosen" && plugin.autoEnabled()) plugin.scheduler?.libraryChanged?.(2000);
      }));
  }
  if (existing) conflictSetting(container, plugin.app, existing, path => recovery(plugin, path));
  new Setting(container).setName("Recovery versions")
    .setDesc("View saved file contents offline. Save needed copies before changing repositories or clearing device storage.")
    .addButton(b => b.setButtonText("Inspect").onClick(() => recovery(plugin)));
  if (Platform.isDesktopApp) new Setting(container).setName("Desktop compatibility")
    .setDesc("Sync and upload as usual. Review all note pulls and stage library downloads for manual placement.")
    .addButton(b => b.setButtonText("Sync with manual pulls").onClick(() => syncNow(plugin, true)));
  new Setting(container).setName("Manual sync")
    .addButton(b => b.setButtonText("Show sync status").onClick(() => showSyncStatus(plugin)))
    .addButton(b => b.setButtonText("Sync now").onClick(() => syncNow(plugin)));
}

export function showSyncStatus(plugin: VaultSyncPlugin) {
  plugin.refreshVisibility?.();
  const modal = new Modal(plugin.app);
  modal.setTitle("Note sync status");
  const content = modal.contentEl;
  const summary = content.createDiv({ attr: { "aria-live": "polite" } });
  const state = summary.createEl("strong");
  const detail = summary.createEl("p");
  const attention = summary.createEl("p");
  const libraryPaths = content.createEl("p", { cls: "forge-vault-sync-list" });
  const libraryFailures = content.createEl("p", { cls: "forge-vault-sync-list" });
  const retry = content.createEl("p");
  const lastRetry = content.createEl("p");
  const libraryNextRetry = content.createEl("p");
  const libraryRetry = content.createEl("p");
  const success = content.createEl("p");
  const button = content.createEl("button", { text: "Sync now", cls: "mod-cta" });
  button.onclick = () => {
    modal.close();
    void syncNow(plugin);
  };

  function update(el: HTMLElement, text: string) {
    if (el.textContent === text) return;
    el.setText(text);
    el.toggle(!!text);
  }
  function refresh() {
    const status = plugin.scheduler.snapshot();
    if (status.stopped) return modal.close();
    update(state, status.state);
    update(detail, status.detail);
    update(attention, status.attention);
    update(libraryPaths, status.libraryPaths.length
      ? ["Library files waiting for Sync now", ...status.libraryPaths].join("\n") : "");
    update(libraryFailures, status.libraryFailures.length
      ? ["Library files that will be tried again", ...status.libraryFailures.map(f => f.path + " · " + f.reason)].join("\n") : "");
    update(retry, status.nextRetry === undefined ? "" :
      "Next retry · " + new Date(status.nextRetry).toLocaleString());
    update(lastRetry, status.lastRetry
      ? "Last retry reason this session · " + new Date(status.lastRetry.at).toLocaleString() + " · " + status.lastRetry.reason +
        (status.lastRetry.resolved ? " Resolved by a later sync." : "")
      : "");
    update(libraryNextRetry, status.libraryNextRetry === undefined ? "" :
      "Next library retry · " + new Date(status.libraryNextRetry).toLocaleString());
    update(libraryRetry, status.libraryRetry
      ? "Last library retry reason this session · " + new Date(status.libraryRetry.at).toLocaleString() + " · " + status.libraryRetry.reason +
        (status.libraryRetry.resolved ? " Resolved by a later sync." : "")
      : "");
    update(success, "Last successful full note sync this session · " +
      (status.lastSuccess === undefined ? "None yet" : new Date(status.lastSuccess).toLocaleString()));
    button.disabled = status.manualPending;
  }
  const unsubscribe = plugin.scheduler.subscribe(refresh);
  modal.onClose = unsubscribe;
  modal.open();
  refresh();
}
