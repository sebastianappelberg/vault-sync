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
