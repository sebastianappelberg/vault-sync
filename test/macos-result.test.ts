import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const { macosState, selectRun, waitForMacos } = await import(pathToFileURL(join(import.meta.dirname, "../scripts/macos-result.mjs")).href);

const MINUTE = 60_000;
const queued = { run: { status: "queued" }, jobs: [{ status: "queued", runner_id: 0, steps: [] }] };
const running = { run: { status: "in_progress" }, jobs: [{ status: "in_progress", runner_id: 5, steps: [] }] };
const passed = { run: { status: "completed", conclusion: "success" }, jobs: [{ status: "completed", conclusion: "success", runner_id: 5, steps: [{}] }] };
const failed = { run: { status: "completed", conclusion: "failure" }, jobs: [{ status: "completed", conclusion: "failure", runner_id: 5, steps: [{}] }] };
// What GitHub reports when it gives up finding a runner: the run fails, its job is cancelled.
const neverAcquired = {
  run: { status: "completed", conclusion: "failure" },
  jobs: [{ status: "completed", conclusion: "cancelled", started_at: "2026-12-23T21:17:22Z", runner_id: 0, steps: [] }],
};

/** Runs the wait on a simulated clock; `answer` gets the minutes passed, and takes `readMs`. */
async function wait(answer: (minutes: number) => unknown, readMs = 0): Promise<{ result: string; minutes: number }> {
  let time = 0;
  const result = await waitForMacos({
    read: async () => {
      const now = time / MINUTE;
      time += readMs;
      return answer(now);
    },
    now: () => time,
    sleep: async (ms: number) => { time += ms; },
  });
  return { result, minutes: time / MINUTE };
}

describe("macOS test result", () => {
  it("tells tests that never started from tests that failed", () => {
    expect(macosState(undefined, [])).toBe("waiting");
    expect(macosState(queued.run, queued.jobs)).toBe("waiting");
    expect(macosState(running.run, running.jobs)).toBe("running");
    expect(macosState(passed.run, passed.jobs)).toBe("passed");
    expect(macosState(failed.run, failed.jobs)).toBe("failed");
    expect(macosState(neverAcquired.run, neverAcquired.jobs)).toBe("untested");
    // Started, then cancelled or timed out.
    expect(macosState(failed.run, [{ status: "completed", conclusion: "cancelled", runner_id: 5, steps: [{}] }])).toBe("failed");
    // The workflow itself is broken, so there are no jobs.
    expect(macosState({ status: "completed", conclusion: "startup_failure" }, [])).toBe("failed");
  });

  it("stops waiting after 5 minutes if no Mac started the tests", async () => {
    expect(await wait(() => queued)).toEqual({ result: "untested", minutes: 5 });
    expect(await wait(() => ({ run: undefined, jobs: [] }))).toEqual({ result: "untested", minutes: 5 });
  });

  it("counts the wait from when the macOS run was queued", async () => {
    const run = { status: "queued", run_started_at: new Date(-3 * MINUTE).toISOString() };
    expect(await wait(() => ({ run, jobs: queued.jobs }))).toEqual({ result: "untested", minutes: 2 });
  });

  it("waits for tests that started in time, however long they take", async () => {
    const until = (end: unknown) => (minutes: number) => minutes < 4 ? queued : minutes < 12 ? running : end;
    expect(await wait(until(passed))).toEqual({ result: "passed", minutes: 12 });
    expect(await wait(until(failed))).toEqual({ result: "failed", minutes: 12 });
  });

  it("doesn't wait for or fail on tests that started too late, even between two looks", async () => {
    // Each look takes a second, so they fall at 4:48 and 5:04, with the deadline in between.
    const run = (startSecond: number, endSecond: number) => {
      const started = { started_at: new Date(startSecond * 1000).toISOString() };
      return wait(minutes => {
        const second = Math.round(minutes * 60);
        if (second < startSecond) return queued;
        const state = second < endSecond ? running : failed;
        return { run: state.run, jobs: [{ ...state.jobs[0], ...started }] };
      }, 1000);
    };
    // Seen running, and seen only once it had failed.
    for (const end of [401, 303]) {
      const late = await run(301, end);
      expect(late.result).toBe("untested");
      expect(late.minutes * 60).toBeCloseTo(305);
    }
    // Started at 4:59 but seen after the deadline: in time, so the failure counts.
    expect((await run(299, 401)).result).toBe("failed");
  });

  it("picks the macOS run of the same event and pull request", () => {
    const title = (pr: number, base: string) => `Test macOS for pull request ${pr} into ${base}`;
    const runs = [
      { id: 1, event: "workflow_dispatch", display_title: "Test macOS on main" },
      { id: 2, event: "pull_request", display_title: title(8, "bbb") },
      { id: 3, event: "pull_request", display_title: title(7, "aaa") },
      { id: 4, event: "push", display_title: "Test macOS on main" },
    ];
    expect(selectRun(runs, "push", "Test macOS on main").id).toBe(4);
    expect(selectRun(runs, "workflow_run", undefined).id).toBe(4);
    expect(selectRun(runs, "pull_request", title(7, "aaa")).id).toBe(3);
    expect(selectRun(runs, "pull_request", title(8, "bbb")).id).toBe(2);
    expect(selectRun(runs, "pull_request", title(9, "aaa"))).toBeUndefined();
  });

  it("asks again after a failed answer, but never takes silence for a pass", async () => {
    expect((await wait(minutes => { if (minutes < 1) throw new Error("502"); return passed; })).result).toBe("passed");
    await expect(wait(() => { throw new Error("502"); })).rejects.toThrow("502");
  });
});
