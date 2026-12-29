import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, test } from "vitest";
import { Manual } from "../src/sync/manual";
import { onlyHeld, syncResult } from "../src/sync/scheduler";
import type { Outcome } from "../src/engine";
import { AndroidHost } from "./androidHost";
import { bytes, copy, file, Fixture } from "./engineFixture";
import { decode, desktop, device, server } from "./manualHarness";
import { newRun } from "./run";

/** Android: writes are not flushed, so a change to a pulled note first seen after a restart is reviewed. */
async function tablet(paths: string[]) {
  const f = new Fixture().tablet();
  for (const path of paths) await f.setRemote(path, "text of " + path);
  await f.run();
  f.restart();
  return f;
}
const without = (f: Fixture, path: string) => { f.local = f.local.filter(e => e.path !== path); };

describe("a file waiting for review", () => {
  it.each(["missing", "edited"])("holds back only itself when %s, and approval still applies", async kind => {
    const f = await tablet(["a.md", "b.md", "c.md"]);
    without(f, "a.md");
    if (kind === "edited") f.local.push(file("a.md", "uncertain"));
    f.local.push(file("new.md", "new here"));
    await f.setRemote("b.md", "newer");
    await f.setRemote("c.md", null);
    for (let i = 0; i < 3; i++) {
      const result = await f.run();
      expect(result).toMatchObject({ status: "approval", skipped: [], approvals: [{ paths: ["a.md"], head: f.remote.head }] });
      expect(onlyHeld(result)).toBe(true);
      expect(result.partial).toBeUndefined();
      expect(f.get("new.md")).toBe("new here");
      expect(f.get("a.md")).toBe("text of a.md");
      expect(f.local).toContainEqual(file("b.md", "newer"));
      expect(f.local.some(e => e.path === "c.md")).toBe(false);
      expect(f.local.filter(e => e.path === "a.md")).toEqual(kind === "edited" ? [file("a.md", "uncertain")] : []);
    }
    const { approvals } = await f.run();
    expect((await f.run({ approvals })).status).toBe("synced");
    expect(f.get("a.md")).toBe(kind === "edited" ? "uncertain" : undefined);
    expect((await f.run()).status).toBe("synced");
  });

  it("keeps a remote edit made meanwhile, and the restored file then receives it", async () => {
    const f = await tablet(["a.md"]);
    without(f, "a.md");
    await f.run();
    await f.setRemote("a.md", "edited on main");
    expect((await f.run()).status).toBe("approval");
    expect(f.get("a.md")).toBe("edited on main");
    expect(f.local).toEqual([]);
    f.local = [file("a.md", "text of a.md")];
    expect((await f.run()).status).toBe("synced");
    expect(f.local).toEqual([file("a.md", "edited on main")]);
  });

  it("uploads a renamed note at once and removes the old name once approved", async () => {
    const f = await tablet(["a.md"]);
    f.local = [file("b.md", "text of a.md")];
    const { approvals } = await f.run();
    expect([f.get("a.md"), f.get("b.md")]).toEqual(["text of a.md", "text of a.md"]);
    expect((await f.run({ approvals })).status).toBe("synced");
    expect([f.get("a.md"), f.get("b.md")]).toEqual([undefined, "text of a.md"]);
  });

  it("does not let a file replace the folder of a missing one", async () => {
    const f = await tablet(["d/a.md"]);
    f.local = [file("d", "now a file"), file("e.md", "other")];
    const first = await f.run();
    expect(first.status).toBe("approval");
    expect([f.get("d"), f.get("d/a.md"), f.get("e.md")]).toEqual([undefined, "text of d/a.md", "other"]);
    const { approvals } = await f.run();
    expect((await f.run({ approvals })).status).toBe("synced");
    expect([f.get("d"), f.get("d/a.md")]).toEqual(["now a file", undefined]);
  });

  it.each(["unchanged", "edited on main"])("remembers the missing siblings it holds up (%s)", async kind => {
    const f = await tablet(["d.md/a.md"]);
    // Written here, so only a.md needs a review.
    f.local.push(file("d.md/b.md", "written here"), file("d.md/sub/c.md", "also here"));
    expect((await f.run()).status).toBe("synced");
    f.local = [file("d.md", "now a file")];
    for (let i = 0; i < 2; i++) {
      expect((await f.run()).approvals.map(a => a.paths)).toEqual([["d.md/a.md"]]);
      expect(f.remote.entries.map(e => e.path).sort()).toEqual(["d.md/a.md", "d.md/b.md", "d.md/sub/c.md"]);
    }
    if (kind !== "unchanged") await f.setRemote("d.md/b.md", kind);
    const { approvals } = await f.run();
    const result = await f.run({ approvals });
    if (kind === "unchanged") {
      expect(result).toMatchObject({ status: "synced", conflicts: [] });
      expect(f.local).toEqual([file("d.md", "now a file")]);
      expect(f.remote.entries.map(e => e.path)).toEqual(["d.md"]);
    } else {
      // An edit still beats a deletion, and both versions survive.
      expect(f.get("d.md/b.md")).toBe(kind);
      expect(f.get("d.md/sub/c.md")).toBeUndefined();
      expect(result.conflicts.map(c => f.get(c.copy))).toEqual(["now a file"]);
    }
  });

  it("still asks if an unrelated change is blocked, and marks that work as unfinished", async () => {
    const f = await tablet(["a.md", "b.md"]);
    without(f, "a.md");
    await f.setRemote("b.md", null);
    f.ports.vault.preflight = actions => { if (actions.length) throw new Error("blocked"); };
    const result = await f.run();
    expect(result).toMatchObject({ status: "approval", partial: true, approvals: [{ paths: ["a.md"] }] });
    await expect(f.run({ approvals: result.approvals })).rejects.toThrow("blocked");
  });

  it("combines with a bulk review, which still stops everything", async () => {
    const names = ["0", "1", "2", "3", "4", "5"].map(n => n + ".md");
    const f = await tablet(names);
    without(f, "0.md");
    for (const path of ["1.md", "2.md", "3.md"]) await f.setRemote(path, null);
    const result = await f.run();
    expect(result.approvals.map(a => a.direction)).toEqual(["rollback", "pull"]);
    expect([syncResult(result), onlyHeld(result)]).toEqual(["approval", false]);
    expect(f.local).toHaveLength(5);
  });
});

describe("safeguards while a file waits", () => {
  it("counts a held deletion towards the bulk review", async () => {
    const f = await tablet(["a.md", "b.md", "c.md", "d.md"]);
    f.local.push(file("own.md", "written here"));
    expect((await f.run()).status).toBe("synced");
    without(f, "a.md");
    // Held files alone change nothing, so nothing else pauses for them.
    expect(onlyHeld(await f.run())).toBe(true);
    without(f, "own.md");
    const head = f.remote.head, result = await f.run();
    expect(result.approvals.map(a => [a.direction, a.paths])).toEqual([["rollback", ["a.md"]], ["push", ["a.md", "own.md"]]]);
    expect([syncResult(result), onlyHeld(result), f.remote.head]).toEqual(["approval", false, head]);
    expect((await f.run({ approvals: result.approvals })).status).toBe("synced");
    expect([f.get("a.md"), f.get("own.md"), f.get("b.md")]).toEqual([undefined, undefined, "text of b.md"]);
  });

  it("counts a held note that main replaced towards a bulk removal here", async () => {
    const f = await tablet(["a.md", "b.md", "c.md", "d.md", "e.md"]);
    without(f, "a.md");
    f.local.push(file("a.md", "uncertain"));
    await f.setRemote("a.md", "replaced");
    await f.setRemote("b.md", null);
    const result = await f.run();
    expect(result.approvals.map(a => [a.direction, a.paths])).toEqual([["rollback", ["a.md"]], ["pull", ["a.md", "b.md"]]]);
    expect(f.local).toHaveLength(5);
  });

  it.each([true, false])("does not let the conflict copy of a held note excuse a deletion now (approved: %s)", async approve => {
    const paths = ["a.bin", "b.bin", "c.bin", "d.bin", "e.bin"];
    const f = await tablet(paths);
    const before = f.local.filter(e => e.path > "c");
    without(f, "a.bin");
    without(f, "b.bin");
    f.local.push(file("a.bin", "text of c.bin"), file("b.bin", "edited here"));
    await f.setRemote("a.bin", "newer a");
    await f.setRemote("b.bin", "newer b");
    await f.setRemote("c.bin", null);
    const result = await f.run();
    expect(result.approvals.map(a => [a.direction, a.paths])).toEqual([
      ["rollback", ["a.bin"]], ["rollback", ["b.bin"]], ["pull", ["a.bin", "b.bin", "c.bin"]]]);
    expect(onlyHeld(result)).toBe(false);
    expect(f.local).toEqual(expect.arrayContaining(before));
    expect(f.local).toHaveLength(5);
    if (!approve) {
      // Approving only the two notes must not get past the bulk review either.
      const partly = await f.run({ approvals: result.approvals.filter(a => a.direction === "rollback") });
      expect(partly.approvals.map(a => a.direction)).toEqual(["pull"]);
      expect(f.local).toHaveLength(5);
      return;
    }
    expect((await f.run({ approvals: result.approvals })).status).toBe("synced");
    expect(f.local).toEqual(expect.arrayContaining([file("a.bin", "newer a"), file("b.bin", "newer b")]));
    expect(f.local.some(e => e.path === "c.bin")).toBe(false);
    const saved = f.local.filter(e => e.path.includes("(conflict")).map(e => e.kind === "file" && decode(e.bytes));
    expect(saved.sort()).toEqual(["edited here", "text of c.bin"]);
  });

  it("does not ask about a move that syncs beside held files", async () => {
    const f = await tablet(["a.md", "b.md", "c.md", "d.md", "e.md"]);
    without(f, "a.md");
    without(f, "b.md");
    await f.setRemote("c.md", null);
    await f.setRemote("moved.md", "text of c.md");
    const result = await f.run();
    expect(onlyHeld(result)).toBe(true);
    expect(f.local.map(e => e.path).sort()).toEqual(["d.md", "e.md", "moved.md"]);
  });

  it("lets one missing large note admit only one moved file, however often it syncs", async () => {
    const large = "x".repeat(20 * 1024 * 1024);
    const f = new Fixture().tablet();
    await f.setRemote("big.md", large);
    await f.run();
    f.restart();
    const moved = file("moved-1.md", large);
    f.local = [moved, { ...moved, path: "moved-2.md" }];
    for (let i = 0; i < 2; i++) expect(onlyHeld(await f.run())).toBe(true);
    expect(f.remote.entries.map(e => e.path).sort()).toEqual(["big.md", "moved-1.md"]);
    const { approvals } = await f.run();
    await f.run({ approvals });
    expect(f.remote.entries.map(e => e.path)).toEqual(["moved-1.md"]);
  }, 30000);

  it.each(["planned", "rescued"])("never gives a %s conflict copy the name of a held one", async kind => {
    const f = await tablet(["n.md", copy]);
    without(f, copy);
    await f.setRemote(copy, null);
    if (kind === "planned") {
      without(f, "n.md");
      f.local.push({ path: "n.md", kind: "file", bytes: Uint8Array.of(0, 255) });
      f.state!.effects = f.state!.effects!.filter(e => e.path === copy);
    } else {
      const replace = f.ports.vault.replace;
      f.ports.vault.replace = async (path, expected, next) => {
        const landed = await replace(path, expected, next);
        return landed && path === "n.md" ? { landed: true, rescued: bytes("typed") } : landed;
      };
    }
    await f.setRemote("n.md", "theirs");
    const result = await f.run();
    expect(result).toMatchObject({ status: "approval", approvals: [{ direction: "rollback", observed: null, paths: [copy] }] });
    expect(result.conflicts).toEqual([{ path: "n.md", copy: copy.replace(").md", ") 2.md") }]);
    expect(f.get(copy)).toBeUndefined();
    expect(f.local.some(e => e.path === copy)).toBe(false);
    expect(f.state?.tracked.find(t => t.path === copy)?.base).toBeTruthy();
  });

  it("reports manual pulls together with a held file, and pauses for them", async () => {
    const f = await tablet(["a.md", "b.md"]);
    without(f, "a.md");
    f.local.push(file("new.md", "new here"));
    await f.setRemote("b.md", "newer");
    f.ports.vault.manualPull = action => !!action.expected;
    const result = await f.run();
    expect(result).toMatchObject({ status: "approval", approvals: [{ paths: ["a.md"] }], review: { actions: [{ path: "b.md" }] } });
    expect([syncResult(result), onlyHeld(result)]).toEqual(["pulls", false]);
    expect(f.get("new.md")).toBe("new here");
    // Approving the file leaves the pull. As ever, no deletion is sent before it is placed.
    const next = await f.run({ approvals: result.approvals });
    expect(next).toMatchObject({ status: "retry", approvals: [], review: { actions: [{ path: "b.md" }] } });
    expect(f.get("a.md")).toBe("text of a.md");
    without(f, "b.md");
    f.local.push(file("b.md", "newer"));
    const placed = await f.run();
    expect(placed.approvals.map(a => a.paths)).toEqual([["a.md"]]);
    expect((await f.run({ approvals: placed.approvals })).status).toBe("synced");
    expect(f.get("a.md")).toBeUndefined();
  });
});

test("idle polls stay cheap while a file waits, and edits elsewhere keep syncing", async () => {
  const s = await server(), a = await device(s);
  await a.run();
  newRun();
  a.files.delete("README.md");
  a.files.set("Other.md", bytes("one"));
  const manual = new Manual(a.app, s.http);
  const run = async (approve = false) => {
    let outcome!: Outcome;
    await manual.run(a.vault, "fake", "Tablet", o => { outcome = o; }, async () => approve);
    return outcome;
  };
  expect(syncResult(await run())).toBe("missing");
  expect(s.read("Other.md")).toBe("one");
  expect(await manual.unchanged("fake")).toBe(true);
  await s.put("Remote.md", "from main");
  expect(await manual.unchanged("fake")).toBe(false);
  expect(syncResult(await run())).toBe("missing");
  expect(decode(a.files.get("Remote.md"))).toBe("from main");
  expect((await run(true)).status).toBe("synced");
  expect(s.read("README.md")).toBe("");
});

test("a conflict copy deleted on Windows goes away on GitHub and Android without a review", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "copy-"));
  try {
    const s = await server();
    const windows = await desktop(s, root, "win32");
    // Stands in for the native handlers, which need Windows.
    windows.vault.manualPull = () => false;
    windows.vault.preflight = () => {};
    windows.vault.replace = async (path, _, next) => {
      await (next ? fs.writeFile(join(root, path), next) : fs.unlink(join(root, path)));
      return true;
    };
    const tablet = new AndroidHost(), { app } = await device(s);
    tablet.open();
    const android = async () => {
      let outcome!: Outcome;
      await new Manual(app, s.http).run(tablet.notes(), "fake", "Tablet", o => { outcome = o; }, async () => false);
      return syncResult(outcome);
    };
    expect([syncResult(await windows.run()), await android()]).toEqual(["done", "done"]);
    await s.put("README.md", "from the workspace");
    await fs.writeFile(join(root, "README.md"), "from Windows");
    expect([syncResult(await windows.run()), await android()]).toEqual(["done", "done"]);
    const copy = (await fs.readdir(root)).find(name => name.includes("(conflict"))!;
    expect(tablet.text(copy)).toBe("from Windows");

    await fs.unlink(join(root, copy));
    await fs.writeFile(join(root, "Other.md"), "unrelated");
    expect(syncResult(await windows.run())).toBe("done");
    expect([s.entries().some(e => e.path === copy), s.read("Other.md")]).toEqual([false, "unrelated"]);
    expect([await android(), await android()]).toEqual(["done", "done"]);
    expect(tablet.visible()).toEqual(["Other.md", "README.md"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
