import { redact } from "../github/redact";
import {
  DiagnosticsRunner,
  type Checkpoint,
  type DiagnosticsHost,
  type DiagnosticsOptions,
  type DiagnosticsReport,
  type ReleaseRecord,
} from "./runner";

/**
 * The plugin's one Diagnostics run. It outlives any dialog: closing the dialog
 * doesn't stop the run, and a reopened dialog attaches to it. While a run is
 * active, nothing else (a second run, or forgetting the list of draft releases
 * it's adding to) can touch its scratch files.
 */
export class DiagnosticsSession {
  private active: Promise<DiagnosticsReport | null> | null = null;
  private forgetting = false;
  private readonly listeners = new Set<() => void>();
  /** The latest progress or outcome, for display. */
  status = "";
  /** The finished run's report, or a stopped run's partial one. */
  report: DiagnosticsReport | null = null;
  /** The checkpoint of a run that never finished, if one was found. */
  leftover: Checkpoint | null = null;
  /** The draft releases Diagnostics left on GitHub, for the owner to delete there. */
  drafts: ReleaseRecord[] = [];
  /** Why the list of drafts couldn't be read, if it couldn't. It's kept, and no new draft is made. */
  draftsUnreadable: string | null = null;

  constructor(private readonly makeHost: (progress: (text: string) => void) => DiagnosticsHost) {}

  get running(): boolean {
    return this.active !== null;
  }

  get busy(): boolean {
    return this.active !== null || this.forgetting;
  }

  /** Whether there are drafts (or an unreadable list of them) for the owner to deal with. */
  get hasDrafts(): boolean {
    return this.drafts.length > 0 || this.draftsUnreadable !== null;
  }

  /** Calls `listener` whenever the status or report changes. Returns the unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }

  private setStatus(text: string): void {
    this.status = text;
    this.changed();
  }

  private async refreshDrafts(runner: DiagnosticsRunner): Promise<void> {
    const read = await runner.loadDrafts();
    this.drafts = read.state === "found" ? read.releases : [];
    this.draftsUnreadable = read.state === "unreadable" ? read.reason : null;
  }

  /** Looks for a stopped run's checkpoint and the drafts left on GitHub. Never while a run is active. */
  async loadLeftover(): Promise<Checkpoint | null> {
    if (this.busy) return null;
    const runner = new DiagnosticsRunner(this.makeHost(() => {}));
    const checkpoint = await runner.loadCheckpoint();
    await this.refreshDrafts(runner);
    if (this.busy) return null; // a run started meanwhile
    this.leftover = checkpoint;
    if (checkpoint && !this.report) {
      this.report = checkpoint.report;
      this.status = `The last run stopped during "${checkpoint.step}". Its results are below: copy them now. Running again starts over.`;
    }
    this.changed();
    return checkpoint;
  }

  /** Starts a run, or returns the one already running. */
  start(options: DiagnosticsOptions): Promise<DiagnosticsReport | null> {
    if (this.active) return this.active;
    if (this.forgetting) return Promise.resolve(null);
    const runner = new DiagnosticsRunner(this.makeHost((text) => this.setStatus(text)));
    this.leftover = null;
    this.setStatus("Starting…");
    this.active = runner
      .run(options)
      .then((report) => {
        this.report = report;
        this.setStatus("Finished. Tap the test link, then copy the report.");
        return report;
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.setStatus(`Diagnostics stopped: ${redact(message, [options.token])}`);
        return null;
      })
      .finally(async () => {
        // The run's draft is listed next to its report straight away, not only after a reopen.
        await this.refreshDrafts(runner);
        this.active = null;
        this.changed();
      });
    return this.active;
  }

  /**
   * Drops the list of draft releases without deleting anything on GitHub: for
   * after the owner has deleted them there. Refused while a run is active.
   */
  async forgetDrafts(): Promise<boolean> {
    if (this.busy) return false;
    this.forgetting = true;
    try {
      const left = await new DiagnosticsRunner(this.makeHost(() => {})).forgetDrafts();
      if (left !== null) {
        // The list is still on disk: keep showing it, so Forget it stays offered.
        this.setStatus(`Couldn't forget the test releases: ${left}. Nothing was deleted on GitHub. Tap Forget it to try again.`);
        return false;
      }
      this.drafts = [];
      this.draftsUnreadable = null;
      this.setStatus("Forgot the test releases. Nothing was deleted on GitHub.");
      return true;
    } finally {
      this.forgetting = false;
      this.changed();
    }
  }
}
