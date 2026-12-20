import { describe, expect, it } from "vitest";
import { reconcile, type Approval, type Conflict, type State } from "../src/engine";
import { bytes, file, Fixture, options } from "./engineFixture";

const text = (value: Uint8Array) => new TextDecoder().decode(value);
const stop = new Error("stopped");

// A device whose replace moves the note aside, as the Mac helper does. The
// vault, the journal, GitHub and the quarantine outlive each run. Nothing else
// does, so a stop anywhere is a crash.
class Device {
  f = new Fixture();
  places = new Map<string, Uint8Array | null>();
  released: string[] = [];
  lookups = 0;
  reported: Conflict[] = [];
  losses: string[] = [];
  trace: string[] = [];
  armed = false;
  armAt: "prepare" | "intent" = "prepare";
  stopAt = -1;
  private dead = false;
  race: ((path: string) => void) | null = null;

  private async effect<T>(name: string, call: () => Promise<T>) {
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

  constructor(lookup: boolean) {
    const { vault, store } = this.f.ports;
    const replace = vault.replace, save = store.save;
    vault.buffered = true;
    vault.durableWrites = true;
    store.save = state => this.effect("save", async () => {
      await save(state);
      this.armed ||= this.armAt === "intent" && state.pending?.kind === "local" && state.pending.action.path === "n.md";
    });
    if (lookup) vault.quarantine = async action => {
      if (!action.expected) return;
      this.armed ||= this.armAt === "prepare";
      return this.effect("prepare", async () => {
        const name = "place-" + this.places.size;
        this.places.set(name, null);
        return name;
      });
    };
    if (lookup) vault.rescue = async (name, { expected, bytes: next }) => {
      this.lookups++;
      if (!this.places.has(name)) return null;
      const held = this.places.get(name)!;
      if (!held) return {};
      const releaseQuarantine = () => this.release(name);
      return [expected, next].some(b => b && text(b) === text(held)) ? { releaseQuarantine } : { rescued: held, releaseQuarantine };
    };
    vault.replace = (path, expected, next, name) => this.effect("write " + path, async () => {
      if (!expected) return replace(path, expected, next);
      this.race?.(path);
      this.race = null;
      const held = this.read(path);
      if (held === undefined) return false;
      const key = name ?? "unnamed";
      this.places.set(key, bytes(held));
      await replace(path, bytes(held), next);
      const releaseQuarantine = () => this.release(key);
      return { landed: true, releaseQuarantine, ...(held !== text(expected) && { rescued: bytes(held) }) };
    });
  }
  private release(name: string) {
    return this.effect("release", async () => {
      this.places.set(name, new Uint8Array(0));
      this.released.push(name);
    });
  }
  read(path: string) {
    const entry = this.f.local.find(e => e.path === path);
    return entry?.kind === "file" ? text(entry.bytes) : undefined;
  }
  write(path: string, value: string) {
    this.f.local = [...this.f.local.filter(e => e.path !== path), file(path, value)];
  }
  copies() { return this.f.local.map(e => e.path).filter(p => p.includes("(conflict")); }
  // The owner reviews and accepts the usual prompts after an interruption.
  restart() { this.dead = false; }
  async sync() {
    this.restart();
    let approvals: Approval[] = [];
    for (let i = 0; i < 4; i++) {
      const result = await reconcile(this.f.ports, { ...options, approvals,
        onConflict: c => { this.reported.push(c); }, onLoss: path => { this.losses.push(path); } });
      if (result.status !== "approval") return result;
      approvals = [...approvals, ...result.approvals];
    }
    throw new Error("Never settled");
  }
}

const scenarios: Record<string, { edit: string; remote: string | null; conflict?: boolean; lookup?: boolean }> = {
  "edit before an update": { edit: "late", remote: "remote" },
  "edit before a deletion": { edit: "late", remote: null },
  "emptied before an update": { edit: "", remote: "remote" },
  "emptied before a deletion": { edit: "", remote: null },
  "edit and changed conflict copy": { edit: "late", remote: "remote", conflict: true },
  "edit and changed conflict copy without lookup": { edit: "late", remote: "remote", conflict: true, lookup: false },
};
async function begin({ edit, remote, conflict, lookup }: typeof scenarios[string], stopAt = -1) {
  const device = new Device(lookup ?? true);
  // Two actions make a conflict. Stop only once the second is under way.
  if (conflict) device.armAt = "intent";
  await device.f.seed("base");
  if (conflict) device.write("n.md", "mine");
  await device.f.setRemote("n.md", remote);
  device.stopAt = stopAt;
  device.race = path => {
    device.write(path, edit);
    if (conflict) device.write(device.copies()[0]!, "changed copy");
  };
  return device;
}

describe("an edit displaced by the write itself", () => {
  describe.each(Object.keys(scenarios))("%s", name => {
    const scenario = scenarios[name]!;
    const check = async (device: Device, at: string) => {
      expect((await device.sync()).status, at).toBe("synced");
      const { f } = device;
      const contents = device.copies().map(path => device.read(path)!);
      // Before the swap the edit may still be on its way, as an ordinary edit.
      const wanted = device.race ? [] : [scenario.edit, ...(scenario.conflict ? ["mine", "changed copy"] : [])];
      for (const value of wanted) expect([...contents, device.read("n.md")], at + ": " + value).toContain(value);
      for (const path of device.copies()) {
        expect(device.reported.map(c => c.copy), at + ": report of " + path).toContain(path);
        expect(f.get(path), at).toBe(device.read(path));
      }
      for (const { copy } of device.reported) expect(copy, at).toMatch(/\(conflict/);
      expect(device.losses, at).toEqual([]);
      expect(f.state?.pending, at).toBeUndefined();
      expect(f.state?.retained ?? [], at).toEqual([]);
      expect(f.state?.reports ?? [], at).toEqual([]);
      return contents;
    };

    it("is kept and reported once without a crash", async () => {
      const device = await begin(scenario);
      const contents = await check(device, "no stop");
      expect(contents.filter(value => value === scenario.edit)).toHaveLength(1);
      expect(device.released).toHaveLength(1);
      expect(device.lookups).toBe(0);
      expect(device.reported.filter(c => device.read(c.copy) === scenario.edit)).toHaveLength(1);
    });

    it("survives a stop at every save, vault change and release", async () => {
      const device = await begin(scenario);
      await device.sync();
      const { trace } = device;
      expect(trace.filter(point => point.includes("write n.md"))).toHaveLength(2);
      expect(trace.some(point => /write .*conflict/.test(point))).toBe(true);
      for (let i = 0; i < trace.length; i++) {
        // Without a lookup, only the first save after the write can keep the edit.
        const written = trace.indexOf("after write n.md");
        if (scenario.lookup === false && (i === written || i === written + 1)) continue;
        const device = await begin(scenario, i);
        await expect(device.sync()).rejects.toBe(stop);
        await check(device, `${i} ${trace[i]}`);
      }
    });

    it("survives a second stop anywhere in the recovery", async () => {
      const first = await begin(scenario);
      await first.sync();
      const cut = first.trace.indexOf(scenario.lookup === false ? "after save" : "after write n.md",
        first.trace.indexOf("after write n.md"));
      const recovery = await begin(scenario, cut);
      await expect(recovery.sync()).rejects.toBe(stop);
      const from = recovery.trace.length;
      await recovery.sync();
      const trace = recovery.trace.slice(from);
      expect(trace.length).toBeGreaterThan(6);
      for (let i = 0; i < trace.length; i++) {
        const device = await begin(scenario, cut);
        await expect(device.sync()).rejects.toBe(stop);
        device.stopAt = from + i;
        await expect(device.sync()).rejects.toBe(stop);
        await check(device, `recovery ${i} ${trace[i]}`);
      }
    });
  });

  it("reports a copy whose creation was cut off before the final save", async () => {
    const device = await begin(scenarios["edit before an update"]!);
    const { store, vault } = device.f.ports;
    const replace = vault.replace, save = store.save;
    let created = false;
    vault.replace = async (path, ...rest) => {
      const result = await replace(path, ...rest);
      created ||= path.includes("(conflict");
      return result;
    };
    store.save = async state => { if (created) throw stop; await save(state); };
    await expect(device.sync()).rejects.toBe(stop);
    const [copy] = device.copies();
    expect(device.reported).toEqual([]);
    expect(device.f.state?.reports ?? []).toEqual([]);
    expect(device.f.state?.retained).toMatchObject([{ copy, unreported: true }]);
    store.save = save;
    expect((await device.sync()).status).toBe("synced");
    expect(device.reported).toEqual([{ path: "n.md", copy }]);
    expect(device.copies()).toEqual([copy]);
  });

  it("does not repeat a report for a copy retained by an earlier version", async () => {
    const device = await begin(scenarios["edit before an update"]!);
    await device.sync();
    const [copy] = device.copies();
    const retained: State["retained"] = [{ path: "n.md", copy: copy!, bytes: bytes("late"), sha: "unpublished" }];
    device.f.state = { ...device.f.state!, retained };
    device.reported = [];
    await device.sync();
    expect(device.reported).toEqual([]);
  });

  it("consumes the result even when the conflict copy cannot be checked", async () => {
    const device = await begin(scenarios["edit and changed conflict copy without lookup"]!);
    const { vault } = device.f.ports, scan = vault.scan, replace = vault.replace;
    let broken = false;
    vault.replace = async (path, ...rest) => {
      const result = await replace(path, ...rest);
      if (path === "n.md") broken = true;
      return result;
    };
    vault.scan = async (...args) => { if (broken) throw new Error("unreadable"); return scan(...args); };
    await expect(device.sync()).rejects.toThrow("unreadable");
    expect(device.released).toHaveLength(1);
    broken = false;
    vault.replace = replace;
    await device.sync();
    expect(device.copies().map(path => device.read(path)).sort()).toEqual(["changed copy", "late", "mine"]);
  });
});

describe.each(["place", "contents"])("a quarantine whose %s was cleared during an interruption", cleared => {
  const interrupted = async (when: "before" | "after", remote: string | null) => {
    const probe = await begin({ edit: "base", remote });
    await probe.sync();
    const device = await begin({ edit: "base", remote }, probe.trace.indexOf(when + " write n.md"));
    await expect(device.sync()).rejects.toBe(stop);
    if (cleared === "place") device.places.clear();
    else for (const name of device.places.keys()) device.places.set(name, null);
    device.restart();
    return device;
  };

  it.each(["remote", null])("is quiet while the note is unchanged (main: %s)", async remote => {
    const device = await interrupted("before", remote);
    expect((await device.sync()).status).toBe("synced");
    expect(device.losses).toEqual([]);
    expect(device.read("n.md")).toBe(remote ?? undefined);
  });

  it.each(["remote", null])("keeps both versions and one notice until delivered (main: %s)", async remote => {
    const device = await interrupted("after", remote);
    const { f } = device, save = f.ports.store.save;
    const saved: State[] = [];
    f.ports.store.save = async state => { saved.push(structuredClone(state)); await save(state); };
    expect((await f.run()).losses).toEqual(["n.md"]);
    // The save that clears the intent also owes the notice.
    expect(saved.find(state => !state.pending)?.losses).toEqual(["n.md"]);
    expect(f.state?.losses).toEqual(["n.md"]);
    for (const kept of ["base", ...(remote ? [remote] : [])])
      expect(f.state?.backups?.map(b => text(b.bytes))).toContain(kept);
    expect((await device.sync()).status).toBe("synced");
    expect(device.losses).toEqual(["n.md"]);
    expect(device.reported).toEqual([]);
    expect(f.state?.losses).toBeUndefined();
    await f.setRemote("other.md", "later");
    expect((await device.sync()).status).toBe("synced");
    expect(device.read("other.md")).toBe("later");
    expect(device.losses).toEqual(["n.md"]);
  });

  it("treats a later edit as ordinary if the place shows nothing moved", async () => {
    const device = await interrupted("before", "remote");
    device.places.set("place-0", null);
    device.write("n.md", "later edit");
    expect((await device.sync()).status).toBe("synced");
    expect(device.losses).toEqual([]);
    expect([...device.copies(), "n.md"].map(path => device.read(path))).toContain("later edit");
  });

  it("survives a stop at every step of the recovery", async () => {
    const probe = await interrupted("after", "remote");
    const from = probe.trace.length;
    await probe.sync();
    const steps = probe.trace.length - from;
    expect(steps).toBeGreaterThan(3);
    for (let i = 0; i < steps; i++) {
      const device = await interrupted("after", "remote");
      device.stopAt = from + i;
      await expect(device.sync()).rejects.toBe(stop);
      expect((await device.sync()).status).toBe("synced");
      expect(device.losses, `${i} ${probe.trace[from + i]}`).toContain("n.md");
      expect(device.f.state?.losses).toBeUndefined();
    }
  });
});
