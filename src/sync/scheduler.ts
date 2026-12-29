import type { Outcome } from "../engine";
import { within } from "../engine/paths";
import { key } from "../library/index";

export const historyMessage = "Could not verify that main includes the last recorded commit. GitHub may have returned an older or divergent history.";
const skippedMessage = "Paths skipped · Sync now for details";
const pauses = {
  done: "", cancelled: "", unchanged: "", retry: "", history: "", open: "", skipped: "",
  approval: "Review bulk changes · Sync now",
  rollback: "Check local changes · Sync now",
  missing: "Check missing files · Sync now",
  placement: "Check older download · Sync now",
  pulls: "Manual pulls · Sync now",
  key: "Enter sync key in settings",
  journal: "Journal missing · Sync now",
};

export type Result = keyof typeof pauses;
// Manual library work can finish or fail long after notes have reconciled.
export type NoteReport = { result: "done" | "skipped"; at: number };
/** Reason must be a controlled message. Paths are the files held for review.
 * Partial means other work is waiting as well. */
export type RunResult = Result | { schedule: Result; notes?: NoteReport; reason?: string; paths?: string[]; partial?: boolean };

// These hold back only the files they name, so automatic sync goes on.
const held = new Set<Result>(["rollback", "missing", "placement"]);

/** Only the listed files wait for the owner. Everything else is settled unless partial. */
export function onlyHeld(result: Outcome) {
  return result.status === "approval" && held.has(syncResult(result));
}

export function names(paths: string[] = []) {
  const shown = paths.slice(0, 3).join(", ");
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

export function syncResult(result: Outcome): Result {
  if (result.review) return "pulls";
  if (result.status === "approval") {
    const changes = result.approvals;
    if (changes.some(c => c.direction === "pull" || c.direction === "push")) return "approval";
    if (changes.some(c => c.direction === "rollback" && c.observed === null)) return "missing";
    if (changes.some(c => c.direction === "rollback")) return "rollback";
    if (changes.some(c => c.direction === "placement")) return "placement";
    return "approval";
  }
  if (result.status === "retry") return result.retryReason ?? "retry";
  return result.skipped.length ? "skipped" : "done";
}

export function visible(path: string, configDir?: string) {
  return !(configDir && within(path, configDir, key)) && !path.split("/").some(part => part.startsWith("."));
}

// One timer for the next edit, retry or idle poll. Consume edits before
// starting work so events during a scan (including our own) get one more pass.
export class Scheduler {
  private timer?: number;
  private running?: Promise<void>;
  private manualPending = false;
  private stopped = false;
  private enabled = false;
  private active = false;
  private online = true;
  private paused = false;
  private generation = 0;
  private due = 0;
  private checkNow = false;
  private lastRun?: number;
  private retryAt = 0;
  private delay = 0;

  private connectionId?: string;
  private attention = "";
  private activity = "";
  private lastSuccess?: number;
  private detail = "";
  private lastRetry?: { at: number; reason: string; resolved?: true };

  private nextRetry?: number;
  private readonly listeners = new Set<() => void>();

  constructor(private run: (poll: boolean) => Promise<RunResult>) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify() {
    for (const listener of [...this.listeners]) {
      if (!this.listeners.has(listener)) continue;
      try { listener(); } catch { /* ignore listener errors */ }
    }
  }

  snapshot() {
    const state = this.stopped ? "Stopped" : this.activity || (this.manualPending ? "Manual sync queued" :
      !this.enabled ? "Automatic sync off" : this.paused ? "Needs attention" :
      !this.online ? "Device reports offline" : !this.active ? "Paused in background" :
      this.retryAt ? "Waiting to retry" : this.due ? "Changes pending" : "Idle");
    return {
      state, lastSuccess: this.lastSuccess, manualPending: this.manualPending,
      nextRetry: this.nextRetry, stopped: this.stopped,
      attention: this.attention,
      lastRetry: this.lastRetry,
      detail: this.detail,
    };
  }

  enable(value: boolean, connectionId?: string) {
    if (this.connectionId !== connectionId) {
      this.connectionId = connectionId;
      this.lastSuccess = undefined;
      this.lastRun = undefined;
      this.lastRetry = undefined;
      this.attention = "";
      this.detail = "";
    }
    this.enabled = value;
    this.generation++;
    this.paused = false;
    this.wake();
  }

  foreground(value: boolean) {
    if (this.active === value) return;
    this.active = value;
    this.wake();
  }

  network(value: boolean) {
    this.online = value;
    this.wake();
  }

  check() {
    if (this.stopped || !this.enabled || !this.active || !this.online || this.paused ||
        this.running || this.manualPending || this.due || this.retryAt || this.checkNow) return;
    if (this.lastRun !== undefined && Date.now() - this.lastRun < 5000) return;
    this.checkNow = true;
    this.schedule();
  }

  private wake() {
    this.retryAt = this.delay = 0;
    this.checkNow = false;
    this.due = Date.now();
    this.schedule();
  }

  edit() {
    if (!this.enabled || this.stopped) return;
    this.checkNow = false;
    this.due = Date.now() + 2000;
    this.schedule();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.checkNow = false;
    this.cancelTimer();
    this.notify();
  }

  private cancelTimer() {
    window.clearTimeout(this.timer);
    this.nextRetry = undefined;
  }

  private schedule() {
    this.cancelTimer();
    if (!this.stopped && this.enabled && !this.running && !this.manualPending &&
        !this.paused && this.online && this.active) {
      const at = Math.max(this.retryAt, this.due || (this.checkNow ? Date.now() : Date.now() + 20000));
      if (this.retryAt) this.nextRetry = at;
      this.timer = window.setTimeout(() => {
        this.nextRetry = undefined;
        const poll = !this.due;
        let done!: () => void;
        const active = new Promise<void>(resolve => { done = resolve; });
        this.running = active;
        void this.execute(() => this.run(poll), poll).finally(() => {
          this.running = undefined;
          done();
          this.schedule();
        });
      }, Math.max(0, at - Date.now()));
    }
    this.notify();
  }

  async manual(task: () => Promise<RunResult>) {
    if (this.manualPending || this.stopped) return;
    this.manualPending = true;
    this.cancelTimer();
    try {
      this.notify();
      await this.running;
      if (!this.stopped) await this.execute(task, false);
    } finally {
      this.manualPending = false;
      this.schedule();
    }
  }

  private async execute(task: () => Promise<RunResult>, poll: boolean) {
    const generation = this.generation;
    const connectionId = this.connectionId;
    this.due = 0;
    this.checkNow = false;
    this.activity = poll ? "Checking GitHub" : "Syncing";
    this.notify();
    if (this.stopped) {
      this.activity = "";
      this.notify();
      return;
    }
    let run: RunResult;
    try { run = await task(); }
    catch { run = "retry"; }
    const schedule = typeof run === "string" ? run : run.schedule;
    const notes = typeof run === "string" ? undefined : run.notes;
    const result = notes?.result ?? schedule;
    this.activity = "";
    try {
      if (this.stopped || connectionId !== this.connectionId || result === "cancelled") return;

      // A scheduling change can cancel future work while this pass finishes.
      const finished = Date.now();
      this.lastRun = finished;
      this.detail = result === "unchanged" ? "Last check found no change on main. No full sync ran."
        : schedule === "retry" && notes ? "Manual sync stopped after checking notes. Automatic retries exclude library transfers."
        : "";
      if (result === "done") this.lastSuccess = notes?.at ?? finished;
      // A ref-only poll cannot tell whether a local obstruction cleared.
      if (result !== "unchanged") this.attention = [pauses[schedule],
        typeof run === "string" ? "" : names(run.paths),
        typeof run !== "string" && run.partial ? "Other changes blocked" : "", result === "skipped" ? skippedMessage : ""]
        .filter(Boolean).join(" · ");
      if (result === "retry" || result === "history" || result === "open") {
        this.lastRetry = {
          at: finished,
          reason: result === "history"
            ? historyMessage
            : typeof run !== "string" && run.reason || "Sync did not finish. The cause is unknown.",
        };
      } else if (this.lastRetry && (result === "done" || result === "skipped" ||
          held.has(result) && !(typeof run !== "string" && run.partial)))
        this.lastRetry = { ...this.lastRetry, resolved: true };

      if (generation !== this.generation) return;
      this.paused = !!pauses[schedule] && !held.has(schedule);
      if (schedule === "retry" || schedule === "history") {
        this.delay = Math.min(300000, this.delay * 2 || 5000);
        this.retryAt = finished + this.delay;
        this.due ||= this.retryAt;
      } else {
        this.retryAt = this.delay = 0;
        // An open note waits for a pause in typing. The sync after the last edit brings it. Look
        // again without an edit too, since a poll sees only GitHub.
        if (schedule === "open") this.due ||= finished + 20000;
      }
    } finally {
      this.notify();
    }
  }
}
