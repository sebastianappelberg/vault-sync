import { afterEach, expect, test, vi } from "vitest";
import { Scheduler, syncResult, visible, type Result, type RunResult } from "../src/sync/scheduler";

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function fixture() {
  vi.useFakeTimers();
  const run = vi.fn(async (_poll: boolean): Promise<RunResult> => "done");
  const scheduler = new Scheduler(run);
  scheduler.foreground(true);
  return { scheduler, run };
}
afterEach(() => { vi.useRealTimers(); });

test("opt in, startup, idle debounce and visible-only polling", async () => {
  const { scheduler, run } = fixture();
  scheduler.edit();
  await tick(30000);
  expect(run).not.toHaveBeenCalled();
  scheduler.enable(true);
  await tick(0);
  expect(run.mock.calls).toEqual([[false]]);
  await tick(19000);
  scheduler.edit();
  await tick(1500);
  scheduler.edit();
  await tick(1999);
  expect(run).toHaveBeenCalledTimes(1);
  await tick(20001);
  expect(run.mock.calls).toEqual([[false], [false], [true]]);
  scheduler.foreground(false);
  scheduler.edit();
  await tick(60000);
  expect(run).toHaveBeenCalledTimes(3);
  scheduler.foreground(true);
  await tick(0);
  expect(run.mock.calls[3]).toEqual([false]);
  expect(visible("Folder/.hidden/file")).toBe(false);
  expect(visible("Folder/file.md")).toBe(true);
});

test("changes during a run get one follow-up, manual waits and consumes pending edits", async () => {
  const { scheduler, run } = fixture();
  let finish!: (value: Result) => void;
  run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  scheduler.enable(true);
  await tick(0);
  scheduler.edit();
  scheduler.edit();
  await tick(3000);
  expect(run).toHaveBeenCalledTimes(1);
  finish("done");
  await tick(1);
  await tick(10000);
  expect(run.mock.calls).toEqual([[false], [false]]);
  run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await tick(10000);
  const manual = vi.fn(async () => { scheduler.edit(); return "done" as const; });
  const queued = scheduler.manual(manual);
  scheduler.edit();
  expect(manual).not.toHaveBeenCalled();
  finish("approval");
  await queued;
  expect(manual).toHaveBeenCalledOnce();
  await tick(10000);
  expect(run.mock.calls).toEqual([[false], [false], [true], [false]]);
});

test("review survives edits, reconnect and cancellation until a successful manual run", async () => {
  const { scheduler, run } = fixture();
  run.mockResolvedValueOnce("approval");
  scheduler.enable(true);
  await tick(0);
  scheduler.edit();
  scheduler.network(true);
  await scheduler.manual(async () => "approval");
  await tick(90000);
  expect(run).toHaveBeenCalledOnce();
  expect(scheduler.snapshot().attention).toBe("Review bulk changes · Sync now");
  await scheduler.manual(async () => "done");
  await tick(20000);
  expect(run.mock.calls[1]).toEqual([true]);
});

test("failures retry full passes with backoff, reconnect wakes up, disable and unload cancel", async () => {
  const { scheduler, run } = fixture();
  run.mockRejectedValueOnce(Error()).mockResolvedValueOnce("retry");
  scheduler.enable(true);
  await tick(5000);
  scheduler.edit();
  await tick(9999);
  expect(run).toHaveBeenCalledTimes(2);
  scheduler.network(false);
  await tick(60000);
  scheduler.network(true);
  await tick(0);
  expect(run.mock.calls).toEqual([[false], [false], [false]]);
  scheduler.edit();
  scheduler.enable(false);
  await tick(60000);
  expect(run).toHaveBeenCalledTimes(3);
  run.mockImplementationOnce(async () => { scheduler.stop(); return "retry"; });
  scheduler.enable(true);
  await tick(60000);
  expect(run).toHaveBeenCalledTimes(4);
});

test("skips stay visible through idle checks without blocking edits or manual resumption", async () => {
  const { scheduler, run } = fixture();
  run.mockResolvedValueOnce("skipped").mockResolvedValueOnce("unchanged");
  scheduler.enable(true);
  await tick(20000);
  expect(run.mock.calls).toEqual([[false], [true]]);
  expect(scheduler.snapshot().attention).toBe("Paths skipped · Sync now for details");
  await scheduler.manual(async () => "pulls");
  scheduler.edit();
  await tick(30000);
  expect(scheduler.snapshot().attention).toBe("Manual pulls · Sync now");
  expect(run).toHaveBeenCalledTimes(2);
  await scheduler.manual(async () => "skipped");
  scheduler.edit();
  await tick(2000);
  expect(run.mock.calls[2]).toEqual([false]);
  expect(scheduler.snapshot()).toMatchObject({ state: "Idle", attention: "" });
});

test("only full success advances the session time and a new connection clears it", async () => {
  const { scheduler, run } = fixture();
  scheduler.enable(true, "one");
  await tick(0);
  const first = Date.now();
  run.mockResolvedValueOnce("unchanged");
  await tick(20000);
  expect(scheduler.snapshot()).toMatchObject({ lastSuccess: first, detail: expect.stringContaining("no change on main") });
  await scheduler.manual(async () => "skipped");
  run.mockResolvedValueOnce("unchanged");
  await tick(20000);
  expect(scheduler.snapshot()).toMatchObject({ lastSuccess: first, attention: expect.stringContaining("skipped") });
  await scheduler.manual(async () => "approval");
  expect(scheduler.snapshot().attention).toContain("Review bulk");
  scheduler.enable(false, "one");
  expect(scheduler.snapshot().lastSuccess).toBe(first);
  await scheduler.manual(async () => "done");
  expect(scheduler.snapshot().lastSuccess).toBe(Date.now());
  scheduler.enable(false, "two");
  expect(scheduler.snapshot().lastSuccess).toBeUndefined();
});

test.each(["missing", "rollback", "placement"] as const)("files held as %s are named while automatic sync goes on", async held => {
  const { scheduler, run } = fixture();
  run.mockResolvedValueOnce({ schedule: held, paths: ["a.md", "b.md", "c.md", "d.md", "e.md"] }).mockResolvedValueOnce("unchanged");
  scheduler.enable(true);
  await tick(20000);
  expect(run.mock.calls).toEqual([[false], [true]]);
  expect(scheduler.snapshot()).toMatchObject({ state: "Idle", lastSuccess: undefined,
    attention: expect.stringContaining("Sync now · a.md, b.md, c.md and 2 more") });
  scheduler.edit();
  await tick(2000);
  expect(run).toHaveBeenCalledTimes(3);
  expect(scheduler.snapshot().attention).toBe("");
});

test("a controlled retry reason is shown and marked resolved after success", async () => {
  const { scheduler, run } = fixture();
  run.mockResolvedValueOnce({ schedule: "retry", reason: "Could not reach GitHub." });
  scheduler.enable(true);
  await tick(0);
  const at = Date.now();
  expect(scheduler.snapshot().lastRetry).toEqual({ at, reason: "Could not reach GitHub." });
  await scheduler.manual(async () => ({ schedule: "missing", paths: ["a.md"], partial: true }));
  expect(scheduler.snapshot().lastRetry?.resolved).toBeUndefined();
  expect(scheduler.snapshot().attention).toBe("Check missing files · Sync now · a.md · Other changes blocked");
  scheduler.edit();
  await tick(5000);
  expect(scheduler.snapshot().lastRetry).toEqual({ at, reason: "Could not reach GitHub.", resolved: true });
});

test("history retry follows edit debounce and generic failures never expose payloads", async () => {
  const { scheduler, run } = fixture();
  run.mockResolvedValueOnce(syncResult({ status: "retry", retryReason: "history",
    skipped: [], approvals: [], conflicts: [] })).mockRejectedValueOnce(Error("private.md https://host/?signature=secret"));
  scheduler.enable(true);
  await tick(0);
  expect(scheduler.snapshot()).toMatchObject({
    nextRetry: Date.now() + 5000, lastRetry: { at: Date.now(), reason: expect.stringContaining("last recorded commit") },
  });
  await tick(4500);
  scheduler.edit();
  expect(scheduler.snapshot().nextRetry).toBe(Date.now() + 2000);
  await tick(2000);
  expect(scheduler.snapshot()).toMatchObject({
    nextRetry: Date.now() + 10000, lastRetry: { at: Date.now(), reason: "Sync did not finish. The cause is unknown." },
  });
  expect(JSON.stringify(scheduler.snapshot())).not.toMatch(/private|signature|secret|history|network/i);
  scheduler.network(false);
  expect(scheduler.snapshot().nextRetry).toBeUndefined();
  scheduler.network(true);
  await tick(0);
  expect(scheduler.snapshot()).toMatchObject({ detail: "", lastSuccess: Date.now(), nextRetry: undefined });
  scheduler.enable(false);
  await scheduler.manual(async () => "retry");
  expect(scheduler.snapshot().nextRetry).toBeUndefined();
});

test("the most recent retry survives recovery and idle checks only for the same connection", async () => {
  const { scheduler, run } = fixture();
  run.mockResolvedValueOnce("history").mockResolvedValueOnce("done").mockResolvedValueOnce("unchanged");
  scheduler.enable(true, "one");
  await tick(0);
  const retry = { at: Date.now(), reason: expect.stringContaining("last recorded commit") };
  await tick(5000);
  expect(scheduler.snapshot()).toMatchObject({
    state: "Idle", lastSuccess: Date.now(), lastRetry: retry, nextRetry: undefined,
  });
  await tick(20000);
  expect(scheduler.snapshot()).toMatchObject({ lastRetry: retry, detail: expect.stringContaining("no change") });
  scheduler.enable(false, "one");
  expect(scheduler.snapshot().lastRetry).toEqual({ ...retry, resolved: true });
  scheduler.enable(false, "two");
  expect(scheduler.snapshot().lastRetry).toBeUndefined();
});

test.each(["done", "history", "approval", "skipped", "cancelled"] as const)(
  "disabling during %s keeps completed results without scheduling another run", async result => {
    const { scheduler, run } = fixture();
    let finish!: (result: Result) => void;
    run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    scheduler.enable(true, "one");
    await tick(0);
    scheduler.enable(false, "one");
    finish(result);
    await tick(0);
    expect(scheduler.snapshot()).toMatchObject({
      state: "Automatic sync off", nextRetry: undefined,
      lastSuccess: result === "done" ? Date.now() : undefined,
      lastRetry: result === "history" ? { at: Date.now(), reason: expect.stringContaining("last recorded commit") } : undefined,
      attention: result === "approval" ? "Review bulk changes · Sync now" :
        result === "skipped" ? "Paths skipped · Sync now for details" : "",
    });
    await tick(60000);
    expect(run).toHaveBeenCalledOnce();
  });

test.each(["approval", "skipped"] as const)("disabling preserves an existing %s until rechecked", async result => {
  const { scheduler, run } = fixture();
  run.mockResolvedValueOnce(result);
  scheduler.enable(true, "one");
  await tick(0);
  const attention = scheduler.snapshot().attention;
  expect(attention).toBeTruthy();
  scheduler.enable(false, "one");
  expect(scheduler.snapshot().attention).toBe(attention);
  scheduler.enable(true, "one");
  await tick(0);
  expect(run).toHaveBeenCalledTimes(2);
  expect(scheduler.snapshot().attention).toBe("");
});

test.each(["done", "history", "approval", "skipped"] as const)(
  "a late %s result cannot cross connections", async result => {
    const { scheduler, run } = fixture();
    run.mockImplementationOnce(async () => {
      scheduler.enable(false, "two");
      return result;
    });
    scheduler.enable(true, "one");
    await tick(0);
    expect(scheduler.snapshot()).toMatchObject({
      lastSuccess: undefined, lastRetry: undefined, nextRetry: undefined, attention: "",
    });
  });

test("subscribe notifies on snapshot transitions and respects unsubscribe", async () => {
  const { scheduler, run } = fixture();
  const seen: string[] = [];
  const nextRetries: Array<number | undefined> = [];
  const manualPending: boolean[] = [];
  const unsubscribe = scheduler.subscribe(() => {
    const snap = scheduler.snapshot();
    seen.push(snap.state);
    nextRetries.push(snap.nextRetry);
    manualPending.push(snap.manualPending);
  });

  // foreground(true) is a no-op because fixture already set it
  scheduler.foreground(true);
  expect(seen).toEqual([]);

  // edit while disabled does not notify
  scheduler.edit();
  expect(seen).toEqual([]);

  // enable -> Changes pending -> timer fires -> Syncing -> Idle
  scheduler.enable(true);
  expect(seen.at(-1)).toBe("Changes pending");
  await tick(0);
  expect(seen).toContain("Syncing");
  expect(seen.at(-1)).toBe("Idle");

  // edit while enabled schedules debounced run
  const afterEnable = seen.length;
  scheduler.edit();
  expect(seen.slice(afterEnable)).toEqual(["Changes pending"]);

  // poll timer fires -> Checking GitHub -> Idle
  await tick(2000);
  await tick(20000);
  expect(seen).toContain("Checking GitHub");
  expect(seen.at(-1)).toBe("Idle");

  // retry sets nextRetry and notifies
  run.mockResolvedValueOnce("retry");
  scheduler.edit();
  await tick(2000);
  expect(seen).toContain("Waiting to retry");
  expect(nextRetries.some(value => typeof value === "number")).toBe(true);

  // network toggles notify
  const beforeNetwork = seen.length;
  scheduler.network(false);
  expect(seen.slice(beforeNetwork)).toEqual(["Device reports offline"]);
  scheduler.network(true);
  expect(seen.at(-1)).toBe("Changes pending");
  await tick(0);
  expect(seen.at(-1)).toBe("Idle");

  // manual start/finish notify with manualPending toggling
  let finishManual!: (result: Result) => void;
  manualPending.length = 0;
  const manualRun = scheduler.manual(() => new Promise(resolve => { finishManual = resolve; }));
  expect(manualPending[0]).toBe(true);
  expect(seen.at(-1)).toBe("Manual sync queued");
  await Promise.resolve();
  expect(seen.at(-1)).toBe("Syncing");
  finishManual("done");
  await manualRun;
  expect(manualPending.at(-1)).toBe(false);
  expect(seen.at(-1)).toBe("Idle");

  // stop notifies once
  const beforeStop = seen.length;
  scheduler.stop();
  expect(seen.slice(beforeStop)).toEqual(["Stopped"]);
  scheduler.stop();
  expect(seen.slice(beforeStop)).toEqual(["Stopped"]);

  // edit after stop does not notify
  scheduler.edit();
  expect(seen.slice(beforeStop)).toEqual(["Stopped"]);

  // unsubscribed listener stops receiving notifications
  const { scheduler: s2 } = fixture();
  const a: string[] = [];
  const b: string[] = [];
  const offA = s2.subscribe(() => a.push(s2.snapshot().state));
  s2.subscribe(() => b.push(s2.snapshot().state));
  s2.network(false);
  offA();
  s2.network(true);
  expect(a).toHaveLength(1);
  expect(b).toHaveLength(2);
  unsubscribe();
});

test("subscribe handles listener errors, re-entrant unsubscribe, and re-entrant edit on timer fire", async () => {
  const { scheduler, run } = fixture();
  const calls: string[] = [];
  let offSibling: () => void = () => {};
  const offSelf = scheduler.subscribe(() => {
    calls.push("self");
    offSelf();
    offSibling();
  });
  offSibling = scheduler.subscribe(() => {
    calls.push("sibling");
  });
  scheduler.subscribe(() => {
    calls.push("throws");
    throw new Error("listener boom");
  });
  scheduler.subscribe(() => {
    calls.push("after");
  });

  scheduler.network(false);
  expect(calls).toEqual(["self", "throws", "after"]);

  calls.length = 0;
  scheduler.network(true);
  expect(calls).toEqual(["throws", "after"]);

  // re-entrant edit synchronously during execute start must not cause a concurrent run
  let finish!: (result: Result) => void;
  run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  let editedDuringStart = false;
  const offEdit = scheduler.subscribe(() => {
    if (!editedDuringStart && scheduler.snapshot().state === "Syncing") {
      editedDuringStart = true;
      scheduler.edit();
    }
  });
  scheduler.enable(true);
  await tick(0);
  expect(editedDuringStart).toBe(true);
  expect(run).toHaveBeenCalledTimes(1);
  // keep the first run pending past the 2s edit debounce to catch missing running guard
  await tick(5000);
  expect(run).toHaveBeenCalledTimes(1);
  finish("done");
  await tick(0);
  expect(run).toHaveBeenCalledTimes(2);
  offEdit();

  // re-entrant manual() synchronously during execute start must wait for the active run
  let finishSecond!: (result: Result) => void;
  run.mockImplementationOnce(() => new Promise(resolve => { finishSecond = resolve; }));
  const manualTask = vi.fn(async (): Promise<Result> => "done");
  let manualTriggered = false;
  let manualPromise: Promise<void> | undefined;
  const offManual = scheduler.subscribe(() => {
    if (!manualTriggered && scheduler.snapshot().state === "Syncing") {
      manualTriggered = true;
      manualPromise = scheduler.manual(manualTask);
    }
  });
  scheduler.edit();
  await tick(2000);
  expect(manualTriggered).toBe(true);
  expect(manualPromise).toBeDefined();
  expect(run).toHaveBeenCalledTimes(3);
  await tick(5000);
  expect(manualTask).not.toHaveBeenCalled();
  finishSecond("done");
  await manualPromise;
  expect(manualTask).toHaveBeenCalledOnce();
  offManual();
});

test("an open note that waits is looked at after the next edit, or as often as GitHub, and says why", async () => {
  const { scheduler, run } = fixture();
  run.mockResolvedValue({ schedule: "open", reason: "Waits for a.md" });
  scheduler.enable(true);
  await tick(0);
  await tick(20000 * 3);
  expect(run).toHaveBeenCalledTimes(4);
  expect(run).toHaveBeenLastCalledWith(false); // a poll would see only GitHub
  expect(scheduler.snapshot()).toMatchObject({ state: "Changes pending", attention: "", lastRetry: { reason: "Waits for a.md" } });
  run.mockResolvedValue("done");
  scheduler.edit();
  await tick(2000);
  expect(run).toHaveBeenCalledTimes(5);
  expect(scheduler.snapshot()).toMatchObject({ state: "Idle", lastRetry: { resolved: true } });
});

test("check() runs one conditional poll after 5s and resets the 20s idle cadence", async () => {
  const { scheduler, run } = fixture();
  scheduler.enable(true);
  await tick(0);
  expect(run.mock.calls).toEqual([[false]]);

  // Idle cadence remains strictly every 20s (conditional poll = true).
  await tick(60000);
  expect(run.mock.calls).toEqual([[false], [true], [true], [true]]);

  // check() within 5s of the last run does nothing.
  await tick(4999);
  scheduler.check();
  await tick(0);
  expect(run).toHaveBeenCalledTimes(4);

  // check() at 5s triggers one conditional poll immediately and pushes the next idle poll 20s out.
  await tick(1);
  scheduler.check();
  scheduler.check(); // duplicate queued check is ignored
  await tick(0);
  expect(run).toHaveBeenCalledTimes(5);
  expect(run.mock.calls[4]).toEqual([true]);

  await tick(19999);
  expect(run).toHaveBeenCalledTimes(5);
  await tick(1);
  expect(run).toHaveBeenCalledTimes(6);
  expect(run.mock.calls[5]).toEqual([true]);

  // Also suppressed within 5s of a manual run.
  await scheduler.manual(async () => "done");
  await tick(4999);
  scheduler.check();
  await tick(0);
  expect(run).toHaveBeenCalledTimes(6);
});

test("check() is ignored while busy, waiting on edit/open/retry, paused, offline, disabled, inactive or stopped", async () => {
  const { scheduler, run } = fixture();
  // Disabled
  scheduler.check();
  await tick(0);
  expect(run).not.toHaveBeenCalled();

  // In progress
  let finish!: (value: Result) => void;
  run.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  scheduler.enable(true);
  await tick(0);
  scheduler.check();
  finish("done");
  await tick(0);
  expect(run).toHaveBeenCalledTimes(1);

  // Edit debounce pending (due != 0)
  await tick(6000);
  scheduler.edit();
  scheduler.check();
  await tick(0);
  expect(run).toHaveBeenCalledTimes(1);
  await tick(2000);
  expect(run).toHaveBeenCalledTimes(2);

  // Open note waiting (due != 0)
  run.mockResolvedValueOnce({ schedule: "open", reason: "Waits for a.md" });
  await tick(20000);
  await tick(6000);
  scheduler.check();
  await tick(0);
  expect(run).toHaveBeenCalledTimes(3);

  // Retry backoff (retryAt != 0): second consecutive retry backs off to 10s,
  // so advancing past the 5s check cooldown leaves retryAt still in the future.
  run.mockResolvedValueOnce("retry");
  await tick(14000);
  await tick(5000);
  expect(scheduler.snapshot().state).toBe("Idle");
  run.mockResolvedValueOnce("retry").mockResolvedValueOnce("retry");
  scheduler.edit();
  await tick(2000);
  expect(scheduler.snapshot().nextRetry).toBe(Date.now() + 5000);
  await tick(5000);
  const nextRetry = Date.now() + 10000;
  expect(scheduler.snapshot().nextRetry).toBe(nextRetry);
  const countBeforeRetryCheck = run.mock.calls.length;
  await tick(6000);
  scheduler.check();
  expect(scheduler.snapshot().nextRetry).toBe(nextRetry);
  await tick(0);
  expect(run).toHaveBeenCalledTimes(countBeforeRetryCheck);

  // Paused for approval
  scheduler.enable(true);
  run.mockResolvedValueOnce("approval");
  await tick(0);
  await tick(6000);
  const countBeforeApprovalCheck = run.mock.calls.length;
  scheduler.check();
  await tick(0);
  expect(run).toHaveBeenCalledTimes(countBeforeApprovalCheck);

  // Offline / inactive / stopped
  scheduler.enable(true);
  await tick(0);
  await tick(6000);
  scheduler.network(false);
  const countBeforeOfflineCheck = run.mock.calls.length;
  scheduler.check();
  await tick(0);
  expect(run).toHaveBeenCalledTimes(countBeforeOfflineCheck);

  scheduler.network(true);
  await tick(0);
  await tick(6000);
  scheduler.foreground(false);
  const countBeforeInactiveCheck = run.mock.calls.length;
  scheduler.check();
  await tick(0);
  expect(run).toHaveBeenCalledTimes(countBeforeInactiveCheck);

  scheduler.foreground(true);
  await tick(0);
  await tick(6000);
  scheduler.stop();
  const countBeforeStoppedCheck = run.mock.calls.length;
  scheduler.check();
  await tick(0);
  expect(run).toHaveBeenCalledTimes(countBeforeStoppedCheck);
});

test("throttled timers in hidden windows never cause catch-up bursts", async () => {
  vi.useFakeTimers();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; fireAt: number }>();
  const run = vi.fn(async (_poll: boolean): Promise<RunResult> => "done");

  try {
    // Wrap timers so we can simulate Chromium delaying a 20s timer to 60s.
    globalThis.setTimeout = ((fn: () => void, ms = 0) => {
      const id = nextId++;
      scheduled.set(id, { fn, fireAt: Date.now() + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
      if (id !== undefined) scheduled.delete(Number(id));
    }) as typeof clearTimeout;

    const fireDue = async (now: number) => {
      vi.setSystemTime(now);
      for (const [id, entry] of [...scheduled]) {
        if (entry.fireAt <= now && scheduled.has(id)) {
          scheduled.delete(id);
          entry.fn();
          await Promise.resolve();
          await Promise.resolve();
        }
      }
    };

    const scheduler = new Scheduler(run);
    scheduler.foreground(true);
    scheduler.enable(true);
    await fireDue(Date.now());
    expect(run).toHaveBeenCalledTimes(1);

    // Case A: The 20s poll timer is delayed to +60s. Only ONE poll fires (no 3x catch-up burst).
    const base = Date.now();
    await fireDue(base + 60000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]).toEqual([true]);

    // Immediate check() calls right after completion do not trigger another run.
    scheduler.check();
    scheduler.check();
    expect(scheduled.size).toBe(1);
    expect([...scheduled.values()][0]!.fireAt).toBe(base + 80000);
    await fireDue(base + 60000);
    expect(run).toHaveBeenCalledTimes(2);

    // Case B: At +105s (45s after last run), check() cancels the delayed +80s timer (suppose throttled to +120s)
    // and runs ONCE; the cancelled timer cannot fire afterwards.
    const delayed = [...scheduled.values()][0]!;
    delayed.fireAt = base + 120000;
    vi.setSystemTime(base + 105000);
    scheduler.check();
    await fireDue(base + 105000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[2]).toEqual([true]);
    await fireDue(base + 120000);
    expect(run).toHaveBeenCalledTimes(3);
    expect([...scheduled.values()][0]!.fireAt).toBe(base + 125000);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    vi.useRealTimers();
  }
});
