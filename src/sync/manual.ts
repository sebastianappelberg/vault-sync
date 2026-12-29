import { KeyExpiry } from "../github/keyExpiry";
import { Assets } from "../library/assets";
import { syncLibrary, type Library } from "../library/sync";
import { due, reconcile, type Approval, type Outcome, type Vault } from "../engine";
import { GitHub, type MainRef } from "../github/git";
import type { Http } from "../github/http";
import { SyncError } from "./error";
import { onlyHeld } from "./scheduler";
import { activate, connection, Journal, MissingJournal, type JournalState } from "./store";
import type { App } from "obsidian";

export class Manual {
  expiry = new KeyExpiry();
  private checked?: { generation: string; ref: MainRef; due?: number };

  async unchanged(key: string) {
    const target = connection(this.app);
    const last = this.checked;
    if (!target || !last || last.generation !== target.generation ||
        last.due !== undefined && performance.now() >= last.due ||
        await new Journal(target).needsRecovery()) return false;
    const ref = await GitHub.poll(this.expiry.observe(this.http), target.name, key, last.ref);
    if (ref.head !== last.ref.head) return false;
    last.ref = ref;
    return true;
  }

  private busy = false;
  constructor(private app: Pick<App, "loadLocalStorage" | "saveLocalStorage">, private http: Http) {}

  async exclusive(task: () => Promise<void>) {
    if (this.busy) throw new SyncError("Sync already running.");
    this.busy = true;
    try {
      await navigator.locks.request("forge-vault-sync-manual", { ifAvailable: true }, async lock => {
        if (!lock) throw new SyncError("Sync already running.");
        await task();
      });
    } finally { this.busy = false; }
  }

  async setup(name: string, key: string, saveKey: () => void, resetMissing?: string,
    confirmReplacement?: () => Promise<void>, expectedId?: number) {
    const candidate = new KeyExpiry();
    const git = await GitHub.connect(candidate.observe(this.http), name, key, expectedId);
    const previous = connection(this.app);
    if (resetMissing !== undefined && resetMissing !== previous?.generation)
      throw new SyncError("Device journal missing or connection changed. Review the current connection again.");
    if (expectedId !== undefined && previous)
      throw new SyncError("Open the setup link in a disconnected vault.");
    if (previous) {
      const sameName = previous.name.toLowerCase() === git.name.toLowerCase();
      try {
        const state = await new Journal(previous).load();
        if (sameName && previous.id === git.repositoryId) {
          saveKey();
          this.expiry = candidate;
          return;
        }
        if (state.pending || state.retained?.length || state.reports?.length || state.losses?.length)
          throw new SyncError("Finish the interrupted sync before switching repositories.");
      } catch (error) {
        if (!(error instanceof MissingJournal) || resetMissing !== previous.generation) throw error;
      }
      if (sameName && previous.id !== git.repositoryId) await confirmReplacement?.();
    }
    await activate(this.app, git.name, git.repositoryId, saveKey, expectedId !== undefined);
    this.expiry = candidate;
  }

  async run(vault: Vault, key: string, device: string, report: (outcome: Outcome) => void,
    approve: (repository: string, changes: Approval[]) => Promise<boolean>, library?: Library) {
    this.checked = undefined;
    const target = connection(this.app);
    if (!target || !key) throw new SyncError("Open Forge Vault Sync settings to connect a repository and enter your sync key.");
    const git = await GitHub.connect(this.expiry.observe(this.http), target.name, key, target.id);
    const store = new Journal(target);
    if ("libraryPaths" in vault) {
      const { library = [], libraryWrites = [] } = await store.load();
      vault.libraryPaths = new Set([...library, ...libraryWrites].map(([path]) => path));
    }
    const date = new Date().toISOString().slice(0, 10);
    let approvals: Approval[] = [];
    while (true) {
      const started = vault.run && vault.clock?.();
      const result = await reconcile({ git, vault, store }, { device, date, approvals, visibleOnly: true, configDir: vault.configDir,
        onConflict: async conflict => {
          // Deliver the notice even if storage fails. Reconcile awaits both
          // before acknowledging, and can replay after either interruption.
          report({ status: "retry", conflicts: [conflict], skipped: [], approvals: [] });
          await store.recordConflict(conflict);
        },
        onLoss: path => report({ status: "retry", conflicts: [], losses: [path], skipped: [], approvals: [] }),
      });
      const verified = git.main;
      report(result);
      try {
        if (result.status === "synced" && library && library.selection.mode !== "none") {
          const assets = new Assets(this.http, git.name, key, () => git.identity(), message => library.progress(message));
          await syncLibrary(git, assets, await store.load(), (next: JournalState) => store.save(next), device, library, target, verified?.head);
        }
      } finally {
        if (result.status !== "approval" || onlyHeld(result)) await vault.tidy?.(() => store.load());
      }
      // Use the ref verified by reconcile, never a later, unprocessed head.
      if ((result.status === "synced" || onlyHeld(result) && !result.partial) && verified)
        this.checked = { generation: target.generation, ref: verified,
          due: started ? due(vault, await store.load(), started, result.approvals.flatMap(a => a.paths)) : undefined };
      if (result.status !== "approval") return;
      if (!await approve(target.name, result.approvals)) return;
      approvals = [...approvals, ...result.approvals];
    }
  }
}
