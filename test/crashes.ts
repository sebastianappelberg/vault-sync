import { reconcile, type Approval, type Conflict, type Ports } from "../src/engine";
import { options } from "./engineFixture";

export const stop = new Error("stopped");

// Stops a run before or after any numbered effect. Whatever the effects changed
// outlives the stop. Nothing else does, so a stop anywhere is a crash.
export class Crashes {
  reported: Conflict[] = [];
  losses: string[] = [];
  trace: string[] = [];
  armed = false;
  stopAt = -1;
  dead = false;
  async effect<T>(name: string, call: () => Promise<T>) {
    if (this.dead) throw stop; // even where the engine tolerates an error
    const boundary = (when: string) => {
      if (!this.armed) return;
      this.trace.push(when + " " + name);
      if (this.trace.length - 1 === this.stopAt) {
        this.stopAt = -1;
        this.dead = true;
        throw stop;
      }
    };
    boundary("before");
    const result = await call();
    boundary("after");
    return result;
  }

  // The owner reviews and accepts the usual prompts after an interruption.
  restart() { this.dead = false; }
  async run(ports: Ports) {
    this.restart();
    let approvals: Approval[] = [];
    for (let i = 0; i < 4; i++) {
      const result = await reconcile(ports, { ...options, approvals,
        onConflict: c => { this.reported.push(c); }, onLoss: path => { this.losses.push(path); } });
      if (result.status !== "approval") return result;
      approvals = [...approvals, ...result.approvals];
    }
    throw new Error("Never settled");
  }
}
