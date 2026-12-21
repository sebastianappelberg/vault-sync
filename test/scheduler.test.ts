import { afterEach, expect, test, vi } from "vitest";
import { Scheduler, syncResult, visible, type Result } from "../src/sync/scheduler";

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function fixture() {
  vi.useFakeTimers();
  const run = vi.fn(async (_poll: boolean): Promise<Result> => "done");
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
  await scheduler.manual(async () => "missing");
  scheduler.edit();
  await tick(30000);
  expect(scheduler.snapshot().attention).toBe("Check missing files · Sync now");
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
  expect(scheduler.snapshot().lastRetry).toEqual(retry);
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
