import { expect, it } from "vitest";
import { Fixture, file } from "./engineFixture";

it("remembers a restoration when bulk deletion review is declined", async () => {
  const f = new Fixture();
  for (const path of ["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"]) {
    f.local.push(file(path, "base"));
    await f.setRemote(path, "base");
  }
  expect((await f.run()).status).toBe("synced");
  expect(f.state?.noteHead).toBe(f.remote.head);
  const original = structuredClone(f.local);
  const tracked = f.state?.tracked;
  f.ports.git.contains = async (head, ancestor) => head.startsWith(ancestor);
  await f.setRemote("a.md", null);
  const deleted = structuredClone(f.remote);
  await f.setRemote("a.md", "base");
  await f.setRemote("b.md", null);
  await f.setRemote("c.md", null);
  const review = await f.run();
  expect(review).toMatchObject({ status: "approval", approvals: [
    { direction: "pull", head: f.remote.head, paths: ["b.md", "c.md"] },
  ] });
  expect(f.state?.tracked).toEqual(tracked);
  expect(f.local).toEqual(original);

  // Decline by starting the next sync without a grant.
  const read = f.ports.git.tree;
  f.ports.git.tree = async () => deleted;
  const stale = await f.run();
  expect(f.local).toEqual(original);
  expect(stale.status).toBe("retry");
  expect(f.state?.noteHead).toBe(f.remote.head);

  f.ports.git.tree = read;
  expect((await f.run()).status).toBe("approval");
  await f.setRemote("a.md", null);
  const next = await f.run({ approvals: review.approvals });
  expect(next).toMatchObject({ status: "approval", approvals: [
    { direction: "pull", head: f.remote.head, paths: ["a.md", "b.md", "c.md"] },
  ] });
  expect(f.local).toEqual(original);
  expect((await f.run({ approvals: next.approvals })).status).toBe("synced");
  expect(f.local).toEqual(original.slice(3));
  expect(f.commits.size).toBe(0);
});

it("remembers a restoration despite an unrelated skipped path", async () => {
  const f = new Fixture();
  f.remote.entries.push({ kind: "symlink", path: "blocked.md" });
  f.local.push(file("blocked.md", "keep"));
  await f.seed();
  await f.setRemote("n.md", null);
  const deleted = structuredClone(f.remote);
  await f.setRemote("n.md", "base");
  const restored = f.remote.head;
  const read = f.ports.git.tree;
  expect((await f.run()).skipped).toContain("blocked.md");
  // setRemote appends "r" per commit, so each ancestor is a prefix.
  f.ports.git.contains = async (head, ancestor) => head.startsWith(ancestor);
  f.ports.git.tree = async () => deleted;
  expect((await f.run()).status).toBe("retry");
  expect(f.local).toContainEqual(file("n.md", "base"));
  expect(f.state?.noteHead).toBe(restored);
  f.ports.git.tree = read;
  await f.setRemote("n.md", null);
  expect((await f.run()).status).toBe("synced");
  expect(f.local).toEqual([file("blocked.md", "keep")]);
  expect(f.commits.size).toBe(0);
});

it.each([null, "old"])("reviews a first legacy observation of %s before displacing local bytes", async old => {
  const f = new Fixture();
  await f.setRemote("n.md", old);
  const stale = structuredClone(f.remote);
  await f.seed();
  delete f.state!.noteHead;
  const read = f.ports.git.tree;
  f.ports.git.tree = async () => stale;
  for (let i = 0; i < 2; i++) {
    expect(await f.run()).toMatchObject({ status: "approval", approvals: [
      { direction: "pull", paths: ["n.md"], head: stale.head },
    ] });
    expect(f.local).toEqual([file("n.md", "base")]);
    expect(f.state?.noteHead).toBe(stale.head);
  }
  f.ports.git.tree = read;
  expect((await f.run()).status).toBe("synced");
  expect(f.state?.noteHead).toBe(f.remote.head);
  await f.setRemote("n.md", null);
  const deletion = await f.run();
  expect(deletion.status).toBe("approval");
  expect((await f.run({ approvals: deletion.approvals })).status).toBe("synced");
  expect(f.local).toEqual([]);
});

it("allows a genuine legacy deletion only with a grant for this head", async () => {
  const f = new Fixture();
  await f.seed();
  delete f.state!.noteHead;
  await f.setRemote("n.md", null);
  await f.setRemote("new.md", "new");
  const first = await f.run();
  expect(first.status).toBe("approval");
  expect((await f.run({ approvals: [
    { direction: "pull", head: f.remote.head, paths: ["other.md"] },
  ] })).status).toBe("approval");
  await f.setRemote("new.md", "updated");
  const second = await f.run({ approvals: first.approvals });
  expect(second.status).toBe("approval");
  expect(f.local).toEqual([file("n.md", "base")]);
  expect((await f.run({ approvals: second.approvals })).status).toBe("synced");
  expect(f.local).toEqual([file("new.md", "updated")]);
  expect(f.commits.size).toBe(0);
});

it("still publishes an edit over a deletion on the first legacy sync", async () => {
  const f = new Fixture();
  await f.seed();
  delete f.state!.noteHead;
  f.local = [file("n.md", "edit")];
  await f.setRemote("n.md", null);
  expect((await f.run()).status).toBe("synced");
  expect(f.get("n.md")).toBe("edit");
  expect(f.state?.noteHead).toBe(f.remote.head);
});

it.each([true, false])("a matching historical read cannot authorize a legacy deletion (prior request %s)", async prior => {
  const f = new Fixture();
  await f.setRemote("n.md", "base");
  const matching = structuredClone(f.remote);
  await f.setRemote("n.md", null);
  const deleted = structuredClone(f.remote);
  await f.seed();
  delete f.state!.noteHead;
  f.ports.git.contains = async (head, ancestor) => head.startsWith(ancestor);
  f.ports.git.tree = async () => deleted;
  if (prior) expect((await f.run()).status).toBe("approval");
  f.ports.git.tree = async () => matching;
  expect((await f.run()).status).toBe(prior ? "retry" : "synced");
  f.ports.git.tree = async () => deleted;
  expect((await f.run()).status).toBe("approval");
  expect(f.local).toEqual([file("n.md", "base")]);
});

it("remembers a matching change while another legacy pull waits for approval", async () => {
  const f = new Fixture();
  f.local.push(file("other.md", "before"));
  await f.setRemote("other.md", "before");
  await f.seed();
  delete f.state!.noteHead;
  await f.setRemote("n.md", null);
  await f.setRemote("other.md", "same edit");
  f.local = [file("n.md", "base"), file("other.md", "same edit")];
  const pending = await f.run();
  expect(pending.status).toBe("approval");
  f.local = [file("n.md", "base")];
  expect((await f.run({ approvals: pending.approvals })).status).toBe("synced");
  expect(f.local).toEqual([]);
  expect(f.get("other.md")).toBeUndefined();
});

it("keeps the legacy safeguard if main advances before the approved write", async () => {
  const f = new Fixture();
  await f.seed();
  delete f.state!.noteHead;
  await f.setRemote("n.md", null);
  const pending = await f.run();
  const read = f.ports.git.tree;
  let reads = 0;
  f.ports.git.tree = async () => {
    if (++reads === 2) await f.setRemote("n.md", "replacement");
    return read();
  };
  const changed = await f.run({ approvals: pending.approvals });
  expect(changed.status).toBe("approval");
  expect(f.local).toEqual([file("n.md", "base")]);
  expect((await f.run({ approvals: changed.approvals })).status).toBe("synced");
  await f.setRemote("n.md", null);
  expect((await f.run()).status).toBe("synced");
  expect(f.local).toEqual([]);
});

it("approving one historical deletion leaves other legacy notes protected", async () => {
  const f = new Fixture();
  // Both deletions stay below or at the 20% threshold.
  for (const name of "abcdef") {
    f.local.push(file(name + ".md", name));
    await f.setRemote(name + ".md", name);
  }
  await f.setRemote("a.md", null);
  const first = structuredClone(f.remote);
  await f.setRemote("b.md", null);
  const second = structuredClone(f.remote);
  await f.setRemote("a.md", "a");
  await f.setRemote("b.md", "b");
  await f.run();
  delete f.state!.noteHead;

  const read = f.ports.git.tree;
  f.ports.git.contains = async (head, ancestor) => head.startsWith(ancestor);
  f.ports.git.tree = async () => first;
  const grant = await f.run();
  expect(grant.approvals).toEqual([{ direction: "pull", head: first.head, paths: ["a.md"] }]);
  expect((await f.run({ approvals: grant.approvals })).status).toBe("synced");
  expect(f.local).not.toContainEqual(file("a.md", "a"));

  f.ports.git.tree = async () => second;
  expect(await f.run()).toMatchObject({ status: "approval", approvals: [
    { direction: "pull", head: second.head, paths: ["b.md"] },
  ] });
  expect(f.local).toContainEqual(file("b.md", "b"));
  f.ports.git.tree = read;
  expect((await f.run()).status).toBe("synced");
  expect(f.local).toContainEqual(file("a.md", "a"));
  expect(f.local).toContainEqual(file("b.md", "b"));
  expect(f.commits.size).toBe(0);
});

it.each(["rollback", "placement", "rescan"] as const)(
  "persists a restoration across a pending review or repeated pass (%s)", async scenario => {
    const f = new Fixture();
    await f.setRemote("d.md", "other");
    f.local.push(file("d.md", "other"));
    await f.seed();
    f.ports.git.contains = async (head, ancestor) => head.startsWith(ancestor);
    if (scenario !== "rescan") {
      f.local.shift();
      if (scenario === "rollback") {
        const current = f.state!.tracked.find(t => t.path === "d.md")!.base!;
        f.state!.effects = [{ path: "d.md", current }];
      } else {
        f.state!.notePlacements = [["d.md", null, null]];
      }
      expect((await f.run()).status).toBe("approval");
    }

    await f.setRemote("n.md", null);
    const deleted = structuredClone(f.remote);
    await f.setRemote("n.md", "base");
    const before = structuredClone(f.state);
    if (scenario === "rescan") {
      const scan = f.ports.vault.scan;
      f.ports.vault.scan = async () => {
        const snapshot = await scan();
        f.local.push({ kind: "folder", path: "new" });
        f.ports.vault.scan = scan;
        return snapshot;
      };
      expect((await f.run()).status).toBe("synced");
    } else {
      expect(await f.run()).toMatchObject({ status: "approval", approvals: [
        { direction: scenario, head: f.remote.head, paths: ["d.md"] },
      ] });
      f.local.push(file("d.md", "other"));
    }
    expect(f.state).toEqual({ ...before, noteHead: f.remote.head });
    f.ports.git.tree = async () => deleted;
    expect((await f.run()).status).toBe("retry");
    expect(f.local).toContainEqual(file("n.md", "base"));
  },
);
