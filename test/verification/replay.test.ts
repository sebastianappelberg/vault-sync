import { expect, it } from "vitest";
import { bytes, expected, files, type Files } from "./model";
import { blobId, Git, Store, Vault } from "./ports";
import { replay, Schedule } from "./replay";
import { fixture } from "./scenarios";

it("isolates persisted bytes and only accepts a CAS against the stored spelling and current bytes", () => {
  const clock = new Schedule();
  const state = new Store(clock, files({ n: "x" }));
  const next = state.load();
  next.get("n")![0] = 0;
  expect(state.inspect()).toEqual(files({ n: "x" }));
  state.save(next);
  next.clear();
  expect(state.inspect().get("n")).toEqual(Uint8Array.of(0));
  const vault = new Vault(clock, true, files({ "Dir/n": "x" }), ["empty"]);
  vault.scan().local.clear();
  vault.read("dir/N")![0] = 0;
  expect(vault.replace("dir/n", bytes("x"), undefined)).toBe(false);
  expect(vault.replace("Dir/n", undefined, bytes("y"))).toBe(false);
  expect(vault.replace("Dir/n/z", undefined, bytes("y"))).toBe(false);
  expect(vault.replace("Empty", undefined, bytes("y"))).toBe(false);
  expect(vault.removeEmptyFolder("Empty")).toBe(false);
  expect(vault.removeEmptyFolder("empty")).toBe(true);
  expect(vault.removeEmptyFolder("Dir")).toBe(false);
  expect(vault.replace("dir/new", undefined, bytes("z"))).toBe(false);
  expect(vault.replace("Dir/new", undefined, bytes("z"))).toBe(true);
  expect(vault.inspect().local).toEqual(files({ "Dir/n": "x", "Dir/new": "z" }));
});

function candidate(git: Git, parent: string, p: string, text: string) {
  const tree = git.tree(parent);
  tree.set(p, { kind: "blob", id: git.createBlob(bytes(text)) });
  return git.createCommit(parent, git.createTree(tree), p);
}

it("preserves immutable history and refuses stale device publications", () => {
  const git = new Git(new Schedule());
  expect(blobId(bytes(""))).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
  const base = git.head();
  const a = candidate(git, base, "a", "one");
  const b = candidate(git, base, "b", "two");
  expect(git.publish(a)).toBe(true);
  expect(git.publish(b)).toBe(false);
  expect(git.publish(candidate(git, a, "b", "two"))).toBe(true);
  git.tree(a).clear();
  git.blob(blobId(bytes("one")))[0] = 0;
  expect(git.inspect(a).remote).toEqual(files({ a: "one" }));
  expect(git.inspect().remote).toEqual(files({ a: "one", b: "two" }));
  expect(git.ancestor(b, git.head())).toBe(false);
  expect(git.ancestor(a, git.head())).toBe(true);
  expect(git.publish(base)).toBe(false);
});

it.each(["edit", "move", "delete"])("interleaves one owner %s including between read and CAS", async kind => {
  const cases = await replay(31, schedule => {
    const vault = new Vault(schedule, false, files({ n: "old" }));
    schedule.owner = () => {
      if (kind === "move") vault.move("n", "new");
      else vault.change("n", kind === "edit" ? bytes("user") : undefined);
    };
    return vault;
  }, async vault => {
    vault.read("n");
    vault.replace("n", bytes("old"), bytes("pull"));
  }, async (vault, hit) => {
    const final = vault.inspect().local;
    if (!hit) expect(final).toEqual(files({ n: "pull" }));
    else if (kind === "move") expect(final).toEqual(files({ new: hit.point.operation === "replace" && hit.point.phase === "after" ? "pull" : "old" }));
    else expect(final).toEqual(kind === "edit" ? files({ n: "user" }) : new Map());
  }, hit => hit.fault === "owner");
  expect(cases).toHaveLength(4);
});

// A deliberately small scripted transaction exercises the simulator. The
// integration suite can substitute reconcile for attempt and recovery.
function world(clock: Schedule) {
  const vault = new Vault(clock, false, files({ n: "old" }), ["empty"]);
  const git = new Git(clock, files({ n: "pull" }));
  const store = new Store<{ endangered?: Files; candidate?: string }>(clock, {});
  return { vault, git, store, clock };
}
type World = ReturnType<typeof world>;

async function transaction({ vault, git, store }: World) {
  const head = git.head();
  const pulled = git.blob(git.tree(head).get("n")!.id);
  store.save({ endangered: vault.scan().local });
  vault.removeEmptyFolder("empty");
  vault.replace("n", bytes("old"), pulled);
  const commit = candidate(git, head, "extra", "local");
  store.save({ candidate: commit });
  git.publish(commit);
  store.save({});
}

it("cuts either side of every durable effect and fails or loses each Git answer separately", async () => {
  const cases = await replay(17, world, transaction, async ({ vault, git, store, clock }, hit) => {
    const saved = store.load();
    const local = vault.inspect().local;
    const remote = git.inspect().remote;
    expect(clock.injected).toBe(!!hit);
    const landed = (operation: string) => clock.trace.some(point =>
      point.operation === operation && point.phase === "after" && point.index <= (hit?.point.index ?? Infinity));
    expect(local.get("n")).toEqual(bytes(landed("replace") ? "pull" : "old"));
    expect(vault.inspect().folders.has("empty")).toBe(!landed("removeEmptyFolder"));
    expect(remote.has("extra")).toBe(landed("publish"));
    if (saved.endangered) expect(saved.endangered).toEqual(files({ n: "old" }));
    if (saved.candidate) expect(git.ancestor(saved.candidate, git.head())).toBe(remote.has("extra"));
    expect(remote.get("n")).toEqual(bytes("pull"));
  });
  const stops = cases.filter(hit => hit.fault === "stop");
  expect(stops.filter(hit => hit.point.phase === "before").map(hit => hit.point.operation)).toEqual([
    "save", "removeEmptyFolder", "replace", "createBlob", "createTree", "createCommit", "save", "publish", "save",
  ]);
  expect(stops).toHaveLength(18);
  expect(cases.filter(hit => hit.fault === "fail")).toHaveLength(8);
  expect(cases.filter(hit => hit.fault === "lose")).toHaveLength(8);
});

it("distinguishes a lost successful push followed by a revert from an unreferenced commit", async () => {
  const hits = await replay(19, world, transaction, async ({ git, store }, hit) => {
    if (!hit) return;
    const pending = store.load().candidate!;
    const reverted = git.advance(files({ n: "pull" }));
    expect(git.ancestor(pending, reverted)).toBe(hit.point.phase === "after");
    expect(git.inspect().remote).toEqual(files({ n: "pull" }));
  }, hit => hit.point.operation === "publish" && hit.fault !== "owner");
  expect(hits).toHaveLength(4);
});

it("allows competing main activity during a fault and keeps a stopped port inaccessible until restart", async () => {
  await replay(21, clock => {
    const instance = world(clock);
    clock.concurrent = point => {
      if (point.operation === "publish" && point.phase === "before") {
        instance.git.advance(files({ n: "concurrent" }), new Map([["dir", "symlink"]]));
      }
    };
    return instance;
  }, async instance => {
    try {
      await transaction(instance);
    } finally {
      if (instance.clock.stopped) expect(() => instance.store.save({})).toThrow();
    }
  }, async ({ git }) => {
    expect(git.inspect().special.get("dir")).toBe("symlink");
    expect(git.inspect().remote).toEqual(files({ n: "concurrent" }));
  }, hit => hit.point.operation === "publish" && hit.fault === "stop");
});

it("reports the seed, trace and exact boundary on a failed replay", async () => {
  const failure = await replay(99, world, transaction, async (_, hit) => {
    if (hit) throw new Error("intentional");
  }).catch((error: Error) => error);
  if (!(failure instanceof Error)) throw new Error("Expected replay to fail");
  const point = { operation: "head", phase: "before", index: 0 };
  expect(JSON.parse(failure.message)).toMatchObject({
    seed: 99, injection: { fault: "fail", point }, trace: [point],
  });
});

it("detects repeated write attempts even when the final inventory is unchanged", async () => {
  const clock = new Schedule();
  const { vault, git } = world(clock);
  await clock.withoutWrites(async () => { vault.scan(); git.head(); });
  await expect(clock.withoutWrites(async () => {
    vault.replace("n", bytes("old"), bytes("old"));
  })).rejects.toThrow(/replace/);
});

it.each(["symlink", "submodule"] as const)("F15 rechecks a pending removal after main gains a %s", async kind => {
  await replay(42, clock => {
    const local = files({ "folder/n": "keep" });
    return { vault: new Vault(clock, true, local), git: new Git(clock),
      store: new Store(clock, { bases: local, removing: false }) };
  }, async ({ vault, store }) => {
    store.save({ ...store.load(), removing: true });
    vault.replace("folder/n", bytes("keep"), undefined);
  }, async ({ vault, git, store }, hit) => {
    if (!hit) {
      expect(vault.inspect().local.size).toBe(0);
      return;
    }
    git.advance(new Map(), new Map([["FOLDER", kind]]));
    const saved = store.load();
    expect(saved.removing).toBe(true);
    const out = expected(fixture({ ...vault.scan(), ...git.inspect(), bases: saved.bases, ignoresCase: true }));
    expect(out.skips.has("folder/n")).toBe(true);
    expect(out.local).toEqual(files({ "folder/n": "keep" }));
    expect(out.remote.size).toBe(0);
  }, hit => hit.fault === "stop" && hit.point.operation === "replace" && hit.point.phase === "before");
});
