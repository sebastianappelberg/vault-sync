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
export interface LibraryReport {
  attention?: string[];
  failed?: { path: string; reason: string }[];
  retryReason?: string;
  ok?: boolean;
  more?: boolean;
  nextAt?: number;
  retrying?: boolean;
}
/** Reason must be a controlled message. Paths are the files held for review.
 * Partial means other work is waiting as well. */
export type RunResult = Result | {
  schedule: Result;
  notes?: NoteReport;
  reason?: string;
  paths?: string[];
  partial?: boolean;
  library?: LibraryReport;
};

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
  private noteAttention = "";
  // Shown in full, one per line. The notes line is shortened.
  private libraryPaths: string[] = [];
  private libraryFailures: { path: string; reason: string }[] = [];
  private libraryDue = 0;
  private librarySelection = 0;
  private librarySettlesAt = 0;
  private libraryRetry?: { at: number; reason: string; resolved?: true };
  private libraryNextRetry?: number;
  private activity = "";
  private activityDetail = "";
  private lastSuccess?: number;
  private lastNotePassAt = 0;
  private detail = "";
  private lastRetry?: { at: number; reason: string; resolved?: true };
  wakes = 0;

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

  private combinedAttention() {
    return [this.noteAttention, this.libraryPaths.length ? "Library needs Sync now" : ""].filter(Boolean).join(" · ");
  }

  snapshot() {
    const state = this.stopped ? "Stopped" : this.activity || (this.manualPending ? "Manual sync queued" :
      !this.enabled ? "Automatic sync off" : this.paused ? "Needs attention" :
      !this.online ? "Device reports offline" : !this.active ? "Paused in background" :
      this.retryAt ? "Waiting to retry" : this.due ? "Changes pending" : "Idle");
    return {
      state, lastSuccess: this.lastSuccess, manualPending: this.manualPending,
      nextRetry: this.nextRetry, stopped: this.stopped,
      attention: this.combinedAttention(),
      lastRetry: this.lastRetry,
      detail: this.activity && this.activityDetail ? this.activityDetail : this.detail,
      libraryPaths: this.libraryPaths,
      libraryFailures: this.libraryFailures,
      libraryRetry: this.libraryRetry,
      libraryNextRetry: this.libraryNextRetry,
    };
  }

  setActivityDetail(text: string) {
    if (this.activityDetail === text) return;
    this.activityDetail = text;
    this.notify();
  }

  wantsStop(automatic: boolean) {
    return this.stopped || automatic && (!this.enabled || !this.online || !this.active || this.manualPending);
  }

  /** Sync now makes way for notes too when automatic sync is off or paused. */
  notesDue(since = this.lastNotePassAt, manual = false) {
    return !this.stopped && (manual || this.enabled && this.online && this.active && !this.paused) &&
      (this.due > 0 || Date.now() - since >= 20000);
  }

  clearDue() {
    this.due = 0;
    this.lastNotePassAt = Date.now();
  }

  libraryChanged(delayMs: number) {
    this.librarySelection++;
    this.libraryNextRetry = undefined;
    this.librarySettlesAt = Date.now() + Math.max(0, delayMs);
    if (!this.enabled || this.stopped) return;
    this.libraryDue = this.librarySettlesAt;
    this.schedule();
  }

  /** The folders are still being typed. Automatic runs leave the library to the pass that follows. */
  librarySettling() {
    return Date.now() < this.librarySettlesAt;
  }

  clearLibrary() {
    this.librarySelection++;
    this.libraryDue = this.librarySettlesAt = 0;
    this.libraryPaths = [];
    this.libraryFailures = [];
    this.libraryRetry = undefined;
    this.libraryNextRetry = undefined;
    this.notify();
  }

  recordNotePass(run: RunResult) {
    if (this.stopped) return;
    const schedule = typeof run === "string" ? run : run.schedule;
    if (schedule === "cancelled" || schedule === "unchanged") return;
    const finished = Date.now();
    this.lastNotePassAt = finished;
    if (schedule === "done") this.lastSuccess = finished;
    this.noteAttention = [pauses[schedule],
      typeof run === "string" ? "" : names(run.paths),
      typeof run !== "string" && run.partial ? "Other changes blocked" : "",
      schedule === "skipped" ? skippedMessage : ""]
      .filter(Boolean).join(" · ");
    if (schedule === "retry" || schedule === "history" || schedule === "open") {
      this.lastRetry = {
        at: finished,
        reason: schedule === "history"
          ? historyMessage
          : typeof run !== "string" && run.reason || "Sync did not finish. The cause is unknown.",
      };
    } else if (this.lastRetry && (schedule === "done" || schedule === "skipped" ||
        held.has(schedule) && !(typeof run !== "string" && run.partial))) {
      this.lastRetry = { ...this.lastRetry, resolved: true };
    }
    this.notify();
  }

  enable(value: boolean, connectionId?: string) {
    if (this.connectionId !== connectionId) {
      this.connectionId = connectionId;
      this.lastSuccess = undefined;
      this.lastRun = undefined;
      this.lastRetry = undefined;
      this.noteAttention = "";
      this.libraryPaths = [];
      this.libraryFailures = [];
      this.libraryDue = this.librarySettlesAt = 0;
      this.libraryRetry = undefined;
      this.libraryNextRetry = undefined;
      this.activityDetail = "";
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
    this.wakes++;
    this.retryAt = this.delay = 0;
    this.libraryDue = this.librarySettling() ? this.librarySettlesAt : 0;
    this.libraryNextRetry = undefined;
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
      const noteAt = Math.max(this.retryAt, this.due || (this.checkNow ? Date.now() : Date.now() + 20000));
      const at = this.retryAt ? noteAt : this.libraryDue ? Math.min(noteAt, this.libraryDue) : noteAt;
      if (this.retryAt) this.nextRetry = at;
      this.timer = window.setTimeout(() => {
        this.nextRetry = undefined;
        const libReady = this.libraryDue > 0 && Date.now() >= this.libraryDue;
        const poll = !this.due && !libReady;
        if (libReady) {
          this.libraryDue = 0;
          this.libraryNextRetry = undefined;
        }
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
    const librarySelection = this.librarySelection;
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
    // After a change of selection, this result is about the old one. Keep the pass the change asked for.
    const sameSelection = librarySelection === this.librarySelection;
    const library = typeof run === "string" || !sameSelection ? undefined : run.library;
    const result = notes?.result ?? schedule;
    this.activity = "";
    this.activityDetail = "";
    try {
      if (this.stopped || connectionId !== this.connectionId || result === "cancelled") return;

      // A scheduling change can cancel future work while this pass finishes.
      const finished = Date.now();
      this.lastRun = finished;
      if (result !== "unchanged") this.lastNotePassAt = finished;
      this.detail = result === "unchanged" ? "Last check found no change on main. No full sync ran."
        : schedule === "retry" && notes ? "Notes synced. Library transfer did not finish."
        : "";
      if (result === "done") this.lastSuccess = notes?.at ?? finished;
      // A ref-only poll cannot tell whether a local obstruction cleared.
      if (result !== "unchanged") this.noteAttention = [pauses[schedule],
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

      if (library) {
        this.libraryPaths = library.attention ?? this.libraryPaths;
        this.libraryFailures = library.failed ?? this.libraryFailures;
        if (library.retryReason) {
          this.libraryRetry = { at: finished, reason: library.retryReason };
          this.libraryNextRetry = library.nextAt;
        } else if (library.ok && this.libraryRetry) {
          this.libraryRetry = { ...this.libraryRetry, resolved: true };
          this.libraryNextRetry = undefined;
        } else if (!library.retrying) {
          this.libraryNextRetry = undefined;
        }
      } else if (sameSelection && schedule === "retry" && notes) {
        this.libraryRetry = {
          at: finished,
          reason: typeof run !== "string" && run.reason || "Library sync did not finish.",
        };
        this.libraryNextRetry = generation === this.generation && this.enabled ? finished + 5000 : undefined;
      }

      if (generation !== this.generation) return;
      if (library) {
        if (library.more) {
          this.libraryDue = finished;
          if (this.due > finished) this.due = finished;
        } else if (library.nextAt) {
          this.libraryDue = library.nextAt;
        } else {
          this.libraryDue = 0;
        }
      } else if (sameSelection && schedule === "retry" && notes && this.enabled) {
        this.libraryDue = finished + 5000;
      }
      if (schedule === "retry" && notes) {
        this.paused = false;
        this.retryAt = this.delay = 0;
      } else {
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
      }
    } finally {
      this.notify();
    }
  }
}
