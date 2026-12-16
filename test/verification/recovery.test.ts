import { expect, it } from "vitest";
import { device, type Device } from "./adapter";
import { quiet, settled } from "./compare";
import { bytes, expected, files, interruptedPull, same, type Files, type Snapshot } from "./model";
import { blobId } from "./ports";
import { replay, type Injection, type Schedule } from "./replay";
import { fixture } from "./scenarios";

const original = files({ "n.md": "base" });
const incoming = files({ "n.md": "incoming" });
const mine = files({ "n.md": "mine" });

async function run(d: Device) {
  expect((await d.run()).status).toBe("synced");
}

function counts(hits: Injection[]) {
  return ["stop", "fail", "lose", "owner"].map(kind => hits.filter(h => h.fault === kind).length);
}

// Observe the durable store at the instant a mutation is attempted, including
// retries and recovery. No extra reads through the scheduled ports.
function journaled(input: Snapshot, clock: Schedule) {
  const d = device(input, clock);
  clock.concurrent = point => {
    if (point.phase !== "before" || !point.mutation) return;
    if (point.operation === "publish") {
      const pending = d.store.inspect().pending;
      expect(pending).toMatchObject({ kind: "push", commit: point.target });
    }
    if (point.operation === "replace" || point.operation === "removeEmptyFolder") {
      const pending = d.store.inspect().pending;
      if (pending?.kind !== "local") throw new Error("Missing local intent");
      const { action } = pending;
      expect(action.kind).toBe(point.operation);
      expect(action.path).toBe(point.target);
      expect(pending.beforeHash).toBe(action.expected && blobId(action.expected));
      expect(pending.afterHash).toBe(action.bytes && blobId(action.bytes));
      const { local } = d.vault.inspect();
      expect(local.get(point.target) ?? null).toEqual(action.expected);
      if (action.copy) expect(local.get(action.copy)).toEqual(action.expected);
    }
  };
  return d;
}

it("restarts at every durable boundary and Git request in a conflict, folder pull and publication", async () => {
  const input = fixture({ ignoresCase: true, folders: new Set(["empty"]), bases: original,
    local: new Map(mine).set("new", bytes("addition")), remote: new Map(incoming).set("Empty", bytes("file")) });
  const want = expected(input);
  const hits = await replay(100, clock => journaled(input, clock), run, async d => {
    await run(d);
    const result = d.git.inspect().remote;
    settled(d, result);
    for (const [p, b] of want.remote) expect(result.get(p), p).toEqual(b);
    // Recovery may have copied the endangered local edit a second time.
    for (const [p, b] of result) {
      if (want.remote.has(p)) continue;
      expect(p).toMatch(/^n \(conflict 2026-11-25 Tablet\) \d+\.md$/);
      expect(b).toEqual(bytes("mine"));
    }
    await quiet(d);
  });
  expect(new Set(hits.filter(h => h.fault === "stop").map(h => h.point.operation))).toEqual(
    new Set(["save", "replace", "removeEmptyFolder", "createBlob", "createTree", "createCommit", "publish"]));
  // Includes stops immediately before and after acknowledging the conflict notice.
  expect(counts(hits)).toEqual([42, 27, 27, 0]);
}, 15000);

it("uses ancestry when a publication is interrupted and main subsequently reverts", async () => {
  const hits = await replay(101, clock => device(fixture({ bases: original, local: mine, remote: original }), clock),
    run, async (d, hit) => {
      if (!hit) return;
      const pending = d.store.inspect().pending;
      if (pending?.kind !== "push") throw new Error("Missing push intent");
      const landed = hit.point.phase === "after";
      expect(d.git.inspect().head === pending.commit).toBe(landed);
      const revert = d.git.advance(original);
      await run(d);
      settled(d, landed ? original : mine);
      if (landed) expect(d.git.inspect().head).toBe(revert);
      expect(d.clock.trace.some(p => p.operation === "ancestor")).toBe(true);
      await quiet(d);
    }, hit => hit.point.operation === "publish");
  expect(counts(hits)).toEqual([2, 1, 1, 0]);
});

it("watches an outstanding mixed push through a config change and a late publication", async () => {
  const config = ".obsidian/app.json";
  const local = new Map(mine).set(config, bytes("settings"));
  const hits = await replay(102, clock => device(fixture({ bases: original, local, remote: original, config: true }), clock),
    run, async (d, hit) => {
      if (!hit) return;
      const pending = d.store.inspect().pending;
      if (pending?.kind !== "push") throw new Error("Missing push intent");
      d.options.syncConfig = false;
      d.clock.concurrent = point => {
        if (point.operation !== "save" || point.phase !== "after" || !d.store.inspect().watch) return;
        d.clock.concurrent = undefined;
        expect(d.store.inspect().watch?.commit).toBe(pending.commit);
        // The outstanding request lands before the new note-only pass.
        expect(d.git.publish(pending.commit)).toBe(true);
        d.git.advance(new Map(original).set(config, bytes("settings")));
      };
      await run(d);
      settled(d, new Map(original).set(config, bytes("settings")));
      expect(d.store.inspect().tracked.map(t => t.path)).toEqual(["n.md"]);
      await quiet(d);
    }, h => h.fault === "stop" && h.point.operation === "publish" && h.point.phase === "before");
  expect(hits).toHaveLength(1);
});

it.each(["revert", "delete", "obstruct"])("recovers both sides of an interrupted pull before a main %s", async mode => {
  const hits = await replay(103, clock => device(fixture({ bases: original, local: original, remote: incoming,
    ignoresCase: true }), clock), run, async (d, hit) => {
    if (!hit) return;
    expect(d.store.inspect().pending?.kind).toBe("local");
    const actual = hit.point.phase === "before" ? bytes("base") : bytes("incoming");
    expect(d.vault.read("n.md")).toEqual(actual);
    const special = mode === "obstruct" ? new Map([["N.MD", "submodule" as const]]) : new Map();
    const current = mode === "revert" ? original : new Map();
    d.git.advance(current, special);
    await run(d);
    if (mode === "obstruct") {
      settled(d, new Map([["n.md", actual]]), current);
      expect(d.git.inspect().special).toEqual(special);
    } else {
      const want = interruptedPull(bytes("base"), bytes("incoming"), actual, current.get("n.md"));
      const final = new Map(current);
      if (want.copy) final.set("n (conflict 2026-11-25 Tablet).md", want.copy);
      settled(d, final);
    }
    await quiet(d);
  }, h => h.fault === "stop" && h.point.operation === "replace");
  expect(hits).toHaveLength(2);
});

it.each(["edit", "move", "delete"])("injects one owner %s at each boundary of a pull", async mode => {
  const hits = await replay(104, clock => {
    const d = device(fixture({ bases: original, local: original, remote: incoming }), clock);
    let atChange = "";
    clock.owner = () => {
      atChange = same(d.vault.read("n.md"), bytes("incoming")) ? "incoming" : "base";
      if (mode === "move") d.vault.move("n.md", "moved.md");
      else d.vault.change("n.md", mode === "edit" ? bytes("edit") : undefined);
    };
    return { d, observed: () => atChange };
  }, world => run(world.d), async ({ d, observed }, hit) => {
    await run(d);
    if (hit) {
      const local = mode === "move" ? files({ "moved.md": observed() }) :
        mode === "edit" ? files({ "n.md": "edit" }) : new Map();
      const want = expected(fixture({ local, bases: observed() === "base" ? original : incoming, remote: incoming }));
      settled(d, want.local, want.remote);
    } else settled(d, incoming);
    await quiet(d);
  }, h => h.fault === "owner");
  expect(counts(hits)).toEqual([0, 0, 0, 32]);
});

it("rescues endangered bytes when the owner edits a conflict copy during CAS", async () => {
  const copy = "n (conflict 2026-11-25 Tablet).md";
  const hits = await replay(105, clock => {
    const d = device(fixture({ bases: original, local: mine, remote: incoming }), clock);
    clock.owner = () => d.vault.change(copy, bytes("owner"));
    return d;
  }, run, async (d, hit) => {
    if (!hit) return;
    await run(d);
    settled(d, files({ "n.md": "incoming", [copy]: "owner", [copy.replace(".md", " 2.md")]: "mine" }));
    await quiet(d);
  }, h => h.fault === "owner" && h.point.operation === "replace" && h.point.target === "n.md");
  expect(hits).toHaveLength(2);
});

it("interleaves two real reconciles at publication and rescans the refused branch", async () => {
  const pc = device(fixture({ bases: original, remote: original, local: mine, device: "Computer" }));
  const tablet = device(fixture({ bases: original, local: incoming }), pc.clock, pc.git);
  const publish = pc.ports.git.publish;
  pc.ports.git.publish = async candidate => {
    pc.ports.git.publish = publish;
    await run(tablet);
    const result = await publish(candidate);
    expect(result).toBe(false);
    return result;
  };
  await run(pc);
  await run(tablet);
  const want = expected(fixture({ bases: original, local: mine, remote: incoming, device: "Computer" }));
  for (const d of [pc, tablet]) {
    settled(d, want.remote);
    await quiet(d);
  }
  expect(pc.clock.trace.filter(p => p.operation === "publish" && p.phase === "before")).toHaveLength(3);
});

it("bounds competing publications and resumes when main becomes stable", async () => {
  const d = device(fixture({ bases: original, local: mine, remote: original }));
  let advances = 0;
  d.clock.concurrent = point => {
    if (point.operation === "publish" && point.phase === "before") {
      d.git.advance(new Map(original).set("other", bytes(String(++advances))));
    }
  };
  expect((await d.run()).status).toBe("retry");
  expect(advances).toBe(5);
  d.clock.concurrent = undefined;
  await run(d);
  settled(d, new Map(mine).set("other", bytes("5")));
  expect(d.store.inspect().tracked.find(t => t.path === "other")?.base).toBe(blobId(bytes("5")));
  await quiet(d);
});

it("preserves both edits across a clean merge, a local deletion and interrupted publication", async () => {
  const bases = files({ "n.md": "one\ntwo\nthree", gone: "old" });
  const local = files({ "n.md": "mine\ntwo\nthree", gone: "old" });
  const remote = files({ "n.md": "one\ntwo\ntheirs" });
  const input = fixture({ bases, local, remote });
  const merged = bytes("mine\ntwo\ntheirs");
  const hits = await replay(106, clock => journaled(input, clock), run, async (d, hit) => {
    const pending = d.store.inspect().pending;
    const uncertain = pending?.kind === "local" ? pending.action.path : undefined;
    const before = d.vault.inspect().local;
    await run(d);
    const result = d.git.inspect().remote;
    settled(d, result);
    expect(result.has("gone")).toBe(false);
    const want: Files = new Map([["n.md", merged]]);
    if (uncertain === "gone" && before.has("gone")) {
      want.set("gone (conflict 2026-11-25 Tablet)", bytes("old"));
    }
    if (uncertain === "n.md") {
      // The unconfirmed CAS leaves no reliable merge base. The surviving
      // local version must remain accessible alongside the incoming file.
      want.set("n.md", remote.get("n.md")!);
      want.set("n (conflict 2026-11-25 Tablet).md", before.get("n.md")!);
    }
    expect(result, JSON.stringify(hit)).toEqual(want);
    await quiet(d);
  });
  expect(counts(hits)).toEqual([28, 21, 21, 0]);
});
