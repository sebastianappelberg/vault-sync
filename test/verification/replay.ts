import { isDeepStrictEqual } from "node:util";

export type Boundary = {
  index: number;
  phase: "before" | "after";
  operation: string;
  target: string;
  kind: "github" | "local" | "read";
  mutation: boolean;
};

export class Stop extends Error {}
export class RequestFailure extends Error {}
export type Fault = "stop" | "fail" | "lose" | "owner";
export interface Injection {
  fault: Fault;
  point: Boundary;
}

export class Schedule {
  readonly trace: Boundary[] = [];
  stopped = false;
  injected = false;
  // Synchronous interleavings only, so a port effect remains atomic.
  concurrent?: (point: Boundary) => void;
  owner?: (point: Boundary) => void;

  constructor(private readonly injection?: Injection) {}

  run<T>(operation: string, target: string, kind: Boundary["kind"], mutation: boolean, effect: () => T): T {
    const visit = (phase: Boundary["phase"]) => {
      if (this.stopped) throw new Stop();
      const point = { index: this.trace.length, operation, target, phase, kind, mutation };
      this.trace.push(point);
      this.concurrent?.(point);
      const hit = this.injection;
      if (!hit || this.injected || point.index !== hit.point.index) return;
      if (!isDeepStrictEqual(point, hit.point)) throw new Error("Replay diverged");
      this.injected = true;
      if (hit.fault === "stop") {
        this.stopped = true;
        throw new Stop();
      }
      if (hit.fault !== "owner") throw new RequestFailure(hit.fault);
      if (!this.owner) throw new Error("Missing owner action");
      this.owner(point);
    };
    visit("before");
    const result = effect();
    visit("after");
    return result;
  }

  async withoutWrites(attempt: () => Promise<void>) {
    const start = this.trace.length;
    await attempt();
    const writes = this.trace.slice(start).filter(point => point.phase === "before" && point.mutation);
    if (writes.length) throw new Error("Writes after convergence " + JSON.stringify(writes));
  }

  restart() {
    this.stopped = false;
  }
}

export function injections(trace: Boundary[]): Injection[] {
  const cases: Injection[] = [];
  for (const point of trace) {
    if (point.mutation) cases.push({ point, fault: "stop" });
    if (point.kind === "github") cases.push({ point, fault: point.phase === "before" ? "fail" : "lose" });
    cases.push({ point, fault: "owner" });
  }
  return cases;
}

// make must rebuild the durable world per case. Each call to attempt creates
// fresh engine memory. recover can run several syncs in the same durable world.
export async function replay<W>(seed: number, make: (schedule: Schedule, seed: number) => W,
  attempt: (world: W) => Promise<void>, recover: (world: W, injection?: Injection) => Promise<void>,
  select: (i: Injection) => boolean = () => true) {
  async function run(injection?: Injection) {
    const schedule = new Schedule(injection);
    try {
      const world = make(schedule, seed);
      try {
        await attempt(world);
      } catch (error) {
        if (!schedule.injected || !(error instanceof Stop || error instanceof RequestFailure)) throw error;
      }
      if (injection && !schedule.injected) throw new Error("Missed boundary");
      const baseline = schedule.trace.slice();
      schedule.restart();
      await recover(world, injection);
      return { baseline, owner: !!schedule.owner };
    } catch (cause) {
      throw new Error(JSON.stringify({ seed, injection, trace: schedule.trace }), { cause });
    }
  }
  const { baseline, owner } = await run();
  const cases = injections(baseline).filter(i => (owner || i.fault !== "owner") && select(i));
  for (const injection of cases) await run(injection);
  return cases;
}
