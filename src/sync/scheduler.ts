import type { Outcome } from "../engine";

export const historyMessage = "Could not verify that main includes the last recorded commit. GitHub may have returned an older or divergent history.";
const skippedMessage = "Paths skipped · Sync now for details";
const pauses = {
  done: "", cancelled: "", unchanged: "", retry: "", history: "", skipped: "",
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
export type RunResult = Result | { notes: NoteReport; schedule: Result };

export function syncResult(result: Outcome): Result {
  if (result.review) return "pulls";
  if (result.status === "approval") {
    const changes = result.approvals;
    if (changes.some(c => c.direction === "rollback" && c.observed === null)) return "missing";
    if (changes.some(c => c.direction === "rollback")) return "rollback";
    if (changes.some(c => c.direction === "placement")) return "placement";
    return "approval";
  }
  if (result.status === "retry") return result.retryReason ?? "retry";
  return result.skipped.length ? "skipped" : "done";
}

export function visible(path: string) {
  return !path.split("/").some(part => part.startsWith("."));
}

// One timer for the next edit, retry or idle poll. Consume edits before
// starting work so events during a scan (including our own) get one more pass.
export class Scheduler {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private manualPending = false;
  private stopped = false;
  private enabled = false;
  private active = false;
  private online = true;
  private paused = false;
  private generation = 0;
  private due = 0;
  private retryAt = 0;
  private delay = 0;

  private connectionId?: string;
  private attention = "";
  private activity = "";
  private lastSuccess?: number;
  private detail = "";
  private lastRetry?: { at: number; reason: string };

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

  private wake() {
    this.retryAt = this.delay = 0;
    this.due = Date.now();
    this.schedule();
  }

  edit() {
    if (!this.enabled || this.stopped) return;
    this.due = Date.now() + 2000;
    this.schedule();
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelTimer();
    this.notify();
  }

  private cancelTimer() {
    clearTimeout(this.timer);
    this.nextRetry = undefined;
  }

  private schedule() {
    this.cancelTimer();
    if (!this.stopped && this.enabled && !this.running && !this.manualPending &&
        !this.paused && this.online && this.active) {
      const at = Math.max(this.retryAt, this.due || Date.now() + 20000);
      if (this.retryAt) this.nextRetry = at;
      this.timer = setTimeout(() => {
        this.nextRetry = undefined;
        const poll = !this.due;
        let done!: () => void;
        const active = new Promise<void>(resolve => { done = resolve; });
        this.running = active;
        this.execute(() => this.run(poll), poll).finally(() => {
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
    const result = typeof run === "string" ? run : run.notes.result;
    this.activity = "";
    try {
      if (this.stopped || connectionId !== this.connectionId || result === "cancelled") return;

      // A scheduling change can cancel future work while this pass finishes.
      const finished = Date.now();
      this.detail = result === "unchanged" ? "Last check found no change on main. No full sync ran."
        : schedule === "retry" && typeof run !== "string" ? "Manual sync stopped after checking notes. Automatic retries exclude library transfers."
        : "";
      if (result === "done") this.lastSuccess = typeof run === "string" ? finished : run.notes.at;
      // A ref-only poll cannot tell whether a local obstruction cleared.
      if (result !== "unchanged") this.attention = [pauses[schedule], result === "skipped" ? skippedMessage : ""]
        .filter(Boolean).join(" · ");
      if (result === "retry" || result === "history") {
        this.lastRetry = {
          at: finished,
          reason: result === "history"
            ? historyMessage
            : "Sync did not finish. The cause is unknown.",
        };
      }

      if (generation !== this.generation) return;
      this.paused = !!pauses[schedule];
      if (schedule === "retry" || schedule === "history") {
        this.delay = Math.min(300000, this.delay * 2 || 5000);
        this.retryAt = finished + this.delay;
        this.due ||= this.retryAt;
      } else this.retryAt = this.delay = 0;
    } finally {
      this.notify();
    }
  }
}
