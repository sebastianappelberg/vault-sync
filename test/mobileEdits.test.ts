import { describe, expect, it, test } from "vitest";
import type { Vault } from "obsidian";
import { blobSha } from "../src/engine";
import { SETTLED_AFTER } from "../src/engine/settle";
import { Notes } from "../src/sync/vault";
import { AndroidHost } from "./androidHost";
import { bytes, copy, file, Fixture } from "./engineFixture";
import { newRun } from "./run";

// Android and iOS confirm no flush. So a write of the plugin may turn out torn, but only after a
// power cut, which ends Obsidian.
const clean = { status: "synced", approvals: [], conflicts: [] };
const asks = { status: "approval", approvals: [{ direction: "rollback", paths: ["n.md"] }] };
const write = (f: Fixture, text: string | null, path = "n.md") => {
  f.local = [...f.local.filter(e => e.path !== path), ...text === null ? [] : [file(path, text)]];
};
/** The tablet has just written a note from GitHub, over one it had uploaded. */
async function pulled(text = "from GitHub") {
  const f = new Fixture().tablet();
  await f.seed("mine");
  await f.setRemote("n.md", text);
  expect(await f.run()).toMatchObject(clean);
  expect(f.state!.effects).toHaveLength(1);
  return f;
}

describe("in the run that wrote a note", () => {
  it("syncs every edit without a review, and settles with the first", async () => {
    const f = await pulled();
    for (const text of ["first edit", "", "second edit"]) {
      write(f, text);
      expect(await f.run()).toMatchObject(clean);
      expect(f.get("n.md")).toBe(text);
      expect(f.state!.effects).toEqual([]);
    }
  });

  it("syncs a deletion", async () => {
    const f = await pulled();
    write(f, null);
    expect(await f.run()).toMatchObject(clean);
    expect(f.get("n.md")).toBeUndefined();
    expect(f.state!.effects).toEqual([]);
  });

  it("syncs a note saved again after it was deleted here", async () => {
    const f = await pulled();
    await f.setRemote("n.md", null);
    expect(await f.run()).toMatchObject(clean);
    expect(f.local).toEqual([]);
    write(f, "typed meanwhile");
    expect(await f.run()).toMatchObject(clean);
    expect(f.get("n.md")).toBe("typed meanwhile");
  });

  it("syncs edits of a conflict copy, and its deletion", async () => {
    const f = await pulled();
    write(f, "here");
    await f.setRemote("n.md", "there");
    expect((await f.run({ onConflict: () => {} })).conflicts).toHaveLength(1);
    for (const text of ["edited", null]) {
      write(f, text, copy);
      expect(await f.run()).toMatchObject(clean);
      expect(f.get(copy)).toBe(text ?? undefined);
    }
  });

  it("remembers an edit it saw but could not publish, and nothing else, after a restart", async () => {
    for (const [left, result] of [["edited", clean], ["edi", asks], ["", asks], [null, asks]] as const) {
      const f = await pulled(), { publish } = f.ports.git;
      write(f, "edited");
      f.ports.git.publish = async () => { throw new Error("offline"); };
      await expect(f.run()).rejects.toThrow("offline");
      f.ports.git.publish = publish;
      await f.setRemote("other.md", "so that the first request is settled");
      f.restart();
      write(f, left);
      expect(await f.run()).toMatchObject(result);
      expect(f.get("n.md")).toBe(left === "edited" ? left : "from GitHub");
      expect(f.state!.backups).toContainEqual(expect.objectContaining({ path: "n.md", bytes: bytes("edited") }));
    }
  });

  it.each([true, false])("asks if the write failed or was interrupted (landed: %s)", async landed => {
    const f = await pulled(), { replace } = f.ports.vault;
    await f.setRemote("n.md", "newer");
    f.ports.vault.replace = async (...args) => { if (landed) await replace(...args); throw new Error("stop"); };
    await expect(f.run()).rejects.toThrow("stop");
    f.ports.vault.replace = replace;
    write(f, "new");
    for (let i = 0; i < 2; i++) {
      expect(await f.run()).toMatchObject(asks);
      expect(f.get("n.md")).toBe("newer");
    }
  });
});

describe("in a later run", () => {
  it.each([null, "", "from Git", "unfamiliar"])("asks about %j until it is approved, then never again", async left => {
    const f = await pulled();
    f.restart();
    write(f, left);
    for (let i = 0; i < 2; i++) expect(await f.run()).toMatchObject(asks);
    expect(f.get("n.md")).toBe("from GitHub");
    const { approvals } = await f.run();
    expect(await f.run({ approvals })).toMatchObject(clean);
    expect(f.get("n.md")).toBe(left ?? undefined);
    for (const text of ["next edit", "and another", null]) {
      f.restart();
      write(f, text);
      expect(await f.run()).toMatchObject(clean);
      expect(f.get("n.md")).toBe(text ?? undefined);
    }
  });

  it("asks even if it has seen the note intact in that run", async () => {
    const f = await pulled();
    f.restart();
    expect(await f.run()).toMatchObject(clean);
    write(f, "unfamiliar");
    expect(await f.run()).toMatchObject(asks);
  });

  it("asks about a merge it wrote and published itself", async () => {
    const f = new Fixture().tablet();
    await f.seed("a\nb\nc\n");
    write(f, "a here\nb\nc\n");
    await f.setRemote("n.md", "a\nb\nc there\n");
    expect(await f.run()).toMatchObject(clean);
    expect(f.get("n.md")).toBe("a here\nb\nc there\n");
    f.restart();
    write(f, "a here\nb");
    expect(await f.run()).toMatchObject(asks);
  });
});

// Owner decision, 2026-12-29. See src/engine/settle.ts.
describe("settled by time", () => {
  /** What sync says when the note is gone after another restart. */
  const lost = async (f: Fixture) => { f.restart(); write(f, null); return f.run(); };

  it.each(["the same run", "a later run"])("a note found intact 5 minutes later, in %s, counts as stored", async when => {
    const f = await pulled();
    if (when === "a later run") f.restart(SETTLED_AFTER); else f.wait(SETTLED_AFTER);
    expect(await f.run()).toMatchObject(clean);
    expect(f.state!.effects).toEqual([]);
    expect(await lost(f)).toMatchObject(clean);
  });

  it("does not count time without a scan, a shorter time or a damaged note", async () => {
    const unseen = await pulled();
    unseen.wait(2 * SETTLED_AFTER);
    expect(await lost(unseen)).toMatchObject(asks);

    const early = await pulled();
    early.wait(SETTLED_AFTER - 1);
    await early.run();
    expect(await lost(early)).toMatchObject(asks);

    const damaged = await pulled();
    damaged.restart(2 * SETTLED_AFTER);
    write(damaged, "from");
    expect(await damaged.run()).toMatchObject(asks);
  });

  it("is not fooled by a clock that jumps", async () => {
    const ahead = await pulled();
    ahead.now.wall += 10 * SETTLED_AFTER;
    await ahead.run();
    expect(ahead.state!.effects).toHaveLength(1);

    const back = await pulled();
    back.restart(-10 * SETTLED_AFTER);
    await back.run();
    back.restart(SETTLED_AFTER - 1);
    await back.run();
    expect(back.state!.effects).toHaveLength(1);
    back.restart(1);
    await back.run();
    expect(back.state!.effects).toEqual([]);

    // The clock that never jumps starts again with each run, and must not be compared between them.
    const long = await pulled();
    long.restart(1000);
    long.now.up = 10 * SETTLED_AFTER;
    await long.run();
    expect(long.state!.effects).toHaveLength(1);
  });

  it("starts for a record of an older version once its note is found intact", async () => {
    const older = async () => {
      const f = await pulled();
      f.state!.effects = f.state!.effects!.map(({ path, current }) => ({ path, current }));
      return f;
    };
    // The run that wrote it is unknown.
    const edited = await older();
    write(edited, "edited");
    expect(await edited.run()).toMatchObject(asks);

    const f = await older();
    f.wait(2 * SETTLED_AFTER);
    await f.run();
    expect(f.state!.effects).toHaveLength(1);
    write(f, "edited");
    expect(await f.run()).toMatchObject(asks);
    write(f, "from GitHub");
    f.restart(SETTLED_AFTER);
    await f.run();
    expect(f.state!.effects).toEqual([]);
  });

  it("never settles a write whose outcome is unknown", async () => {
    const f = await pulled(), { replace } = f.ports.vault;
    await f.setRemote("n.md", "newer");
    f.ports.vault.replace = async (...args) => { await replace(...args); throw new Error("stop"); };
    await expect(f.run()).rejects.toThrow("stop");
    f.ports.vault.replace = replace;
    for (let i = 0; i < 3; i++) {
      expect(await f.run()).toMatchObject(clean);
      f.wait(SETTLED_AFTER);
    }
    write(f, "edited");
    expect(await f.run()).toMatchObject(asks);
  });

  it.each(["new", "older"])("never settles a note the owner placed (%s record)", async record => {
    const f = new Fixture().tablet(), sha = await blobSha(bytes("offered"));
    await f.setRemote("n.md", "offered");
    f.state = { tracked: [], notePlacements: [["n.md", sha, sha]], ...record === "older" && { effects: [{ path: "n.md", current: sha }] } };
    write(f, "offered");
    for (let i = 0; i < 2; i++) { // a third scan would record it afresh
      expect(await f.run()).toMatchObject(clean);
      f.wait(SETTLED_AFTER);
    }
    write(f, "changed");
    expect(await f.run()).toMatchObject(asks);
  });
});

test("an old download placed in the run that wrote the note is still reviewed", async () => {
  const f = await pulled("first");
  const [first, second] = await Promise.all(["first", "second"].map(text => blobSha(bytes(text))));
  f.state!.notePlacements = [["n.md", second!, second!]];
  await f.setRemote("n.md", "third");
  write(f, "second");
  expect(await f.run()).toMatchObject({ status: "approval", approvals: [{ direction: "placement", observed: second }] });
  expect(f.state!.effects).toMatchObject([{ current: first }]);
  expect(f.get("n.md")).toBe("third");
});

test("a run is named alike for every load of the plugin, never like another run, and only on mobile", () => {
  const host = new AndroidHost(), { run } = host.notes();
  expect(run).toBeTruthy();
  expect(host.notes().run).toBe(run);
  const seen = new Set([run]);
  for (let i = 0; i < 3; i++) {
    newRun(); // at the same time of day
    seen.add(host.notes().run);
  }
  expect(seen.size).toBe(4);
  for (const platform of ["darwin", "win32", "linux", "manual"])
    expect(new Notes(host.host as unknown as Vault, {} as never, platform).run).toBeUndefined();
});
