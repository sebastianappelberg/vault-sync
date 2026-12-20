import { afterEach, expect, test, vi } from "vitest";
import { Scheduler, visible, type Result } from "../src/sync/scheduler";

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function fixture() {
  vi.useFakeTimers();
  const run = vi.fn(async (_poll: boolean): Promise<Result> => "done");
  const show = vi.fn();
  const scheduler = new Scheduler(run, show);
  scheduler.foreground(true);
  return { scheduler, run, show };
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
  const { scheduler, run, show } = fixture();
  run.mockResolvedValueOnce("approval");
  scheduler.enable(true);
  await tick(0);
  scheduler.edit();
  scheduler.network(true);
  await scheduler.manual(async () => "approval");
  await tick(90000);
  expect(run).toHaveBeenCalledOnce();
  expect(show).toHaveBeenLastCalledWith("Review bulk changes · Sync now");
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
  const { scheduler, run, show } = fixture();
  run.mockResolvedValueOnce("skipped").mockResolvedValueOnce("unchanged");
  scheduler.enable(true);
  await tick(20000);
  expect(run.mock.calls).toEqual([[false], [true]]);
  expect(show).toHaveBeenLastCalledWith("Paths skipped · Sync now for details");
  await scheduler.manual(async () => "missing");
  scheduler.edit();
  await tick(30000);
  expect(show).toHaveBeenLastCalledWith("Check missing files · Sync now");
  expect(run).toHaveBeenCalledTimes(2);
  await scheduler.manual(async () => "skipped");
  scheduler.edit();
  await tick(2000);
  expect(run.mock.calls[2]).toEqual([false]);
  expect(show).toHaveBeenLastCalledWith("Synced");
});
