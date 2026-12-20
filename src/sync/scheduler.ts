export type Result = "done" | "review" | "retry";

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

  constructor(private run: (poll: boolean) => Promise<Result>, private show: (text: string) => void) {}

  enable(value: boolean) {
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
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private schedule() {
    clearTimeout(this.timer);
    if (this.stopped) return;
    if (!this.enabled) return this.show("");
    if (this.running || this.manualPending) return;
    if (this.paused) return this.show("Review · Sync now");
    if (!this.online) return this.show("Offline");
    if (!this.active) return this.show("Paused");
    this.show(this.retryAt ? "Retrying · Sync now" : this.due ? "Pending" : "Synced");
    const at = Math.max(this.retryAt, this.due || Date.now() + 20000);
    this.timer = setTimeout(() => {
      const poll = !this.due;
      this.running = this.execute(() => this.run(poll), poll).finally(() => {
        this.running = undefined;
        this.schedule();
      });
    }, Math.max(0, at - Date.now()));
  }

  async manual(task: () => Promise<Result>) {
    if (this.manualPending || this.stopped) return;
    this.manualPending = true;
    clearTimeout(this.timer);
    try {
      await this.running;
      if (!this.stopped) await this.execute(task, false);
    } finally {
      this.manualPending = false;
      this.schedule();
    }
  }

  private async execute(task: () => Promise<Result>, poll: boolean) {
    const generation = this.generation;
    this.due = 0;
    if (this.enabled) this.show(poll ? "Checking" : "Syncing");
    let result: Result;
    try { result = await task(); }
    catch { result = "retry"; }
    if (this.stopped || generation !== this.generation) return;
    this.paused = result === "review";
    if (result === "retry") {
      this.delay = Math.min(300000, this.delay * 2 || 5000);
      this.retryAt = Date.now() + this.delay;
      this.due ||= this.retryAt;
    } else this.retryAt = this.delay = 0;
  }
}
