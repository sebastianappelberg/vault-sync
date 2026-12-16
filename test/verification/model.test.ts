import { describe, expect, it } from "vitest";
import { approved, bytes, expected, files, interruptedPull, type Files } from "./model";
import { devices, fixture, scenario, sequence } from "./scenarios";

const note = "n.md";
const copy = "n (conflict 2026-11-25 Tablet).md";
const one = (text?: string) => text === undefined ? new Map<string, Uint8Array>() : files({ [note]: text });

describe("independent content oracle", () => {
  it.each([
    ["old", "old", "new", "new"], ["old", "new", "old", "new"],
    ["old", undefined, "old", undefined], ["old", "old", undefined, undefined],
    ["old", undefined, "new", "new"], ["old", "new", undefined, "new"],
    ["old", "new", "new", "new"], [undefined, "new", undefined, "new"],
    ["a\nb\nc", "\uFEFFx\nb\nc", "a\nb\ny", "\uFEFFx\nb\ny"],
    ["\uFEFFa\nb\nc", "a\nb\nc", "\uFEFFa\nb\ny", "a\nb\ny"],
  ])("base %s, local %s, remote %s", (base, local, remote, result) => {
    const out = expected(fixture({ local: one(local), remote: one(remote), bases: one(base) }));
    expect(out.local).toEqual(one(result));
    expect(out.remote).toEqual(out.local);
    expect(out.bases.get(note)).toEqual(one(result).get(note) ?? null);
  });

  it.each(["unknown", "tracked", "absent", "diverged"])("keeps both with %s base", mode => {
    const bases = new Map<string, Uint8Array | null>();
    if (mode === "absent") bases.set(note, null);
    if (mode === "diverged") bases.set(note, bytes("base"));
    const out = expected(fixture({ local: one("local"), remote: one("remote"), bases,
      tracked: new Set(mode === "tracked" ? [note] : []) }));
    expect(out.local).toEqual(files({ [note]: "remote", [copy]: "local" }));
    expect(out.remote).toEqual(out.local);
  });

  it("preserves the new edit when a deleted conflict name is reused", () => {
    const first = expected(fixture({ local: one("first"), remote: one("remote") }));
    const deleted = expected(fixture({ ...first, local: one("remote") }));
    expect(deleted.bases.get(copy)).toBeNull();
    expect(deleted.remote.has(copy)).toBe(false);

    const next = expected(fixture({ ...deleted, local: one("second"), remote: one("updated") }));
    expect(next.conflicts.get(note)).toBe(copy);
    expect(next.local).toEqual(files({ [note]: "updated", [copy]: "second" }));
    expect(next.remote).toEqual(next.local);
    expect(next.bases.get(copy)).toEqual(bytes("second"));
    expect(next.tracked.has(copy)).toBe(true);
    expect(next.lastNotes.get(copy)).toEqual(bytes("second"));
  });

  it("does not merge binary, invalid UTF-8 or individually valid JSON edits producing invalid JSON", () => {
    for (const p of ["x.bin", "x.md", "x.json", "x.canvas"]) {
      const base = bytes("[\n1\n]");
      const l = bytes("[0,\n1\n]");
      const r = bytes("[\n\n]");
      if (p === "x.md") l[0] = 255;
      const out = expected(fixture({ bases: new Map([[p, base]]), local: new Map([[p, l]]), remote: new Map([[p, r]]) }));
      expect(out.local.get(p)).toEqual(r);
      expect(out.remote.get(out.conflicts.get(p)!)).toEqual(l);
    }
  });

  it("keeps an edited old path alongside a local rename", () => {
    const out = expected(fixture({ bases: one("a"), local: files({ moved: "a" }), remote: one("b") }));
    expect(out.local).toEqual(files({ moved: "a", [note]: "b" }));
    expect(out.remote).toEqual(out.local);
  });

  it("classifies growth, one identical move per missing base, and tracked notes without bases", () => {
    const local = files({ a: "large", b: "large", c: "growing", d: "new", e: "big" });
    const out = expected(fixture({ local, threshold: 3, bases: files({ old: "large", c: "x" }),
      tracked: new Set(["d"]), remote: files({ old: "large", c: "x", e: "remote", f: "another" }) }));
    expect(out.remote).toEqual(files({ a: "large", c: "growing", d: "new", e: "remote", f: "another" }));
    expect(out.local.get("e")).toEqual(bytes("big"));
    expect(out.skips).toEqual(new Set(["e"]));
  });

  it("keeps protected files private and drops disabled config bases", () => {
    const local = files({ ".Git/x": "1", ".Trash/y": "2", ".LIBRARY/index.json": "3",
      ".obsidian/plugins/Forge-Vault-Sync/x": "4", ".obsidian/workspace-mobile.json": "5", ".obsidian/a": "6" });
    const off = expected(fixture({ local, bases: local }));
    expect(off.bases.size).toBe(0);
    expect(off.remote.size).toBe(0);
    expect(expected(fixture({ local, config: true })).remote).toEqual(files({ ".obsidian/a": "6" }));
  });

  it("transfers only the annotation across two devices, including a tablet without the book", () => {
    const computer = files({ "book.pdf": "PDF", "book.epub": "EPUB", "note.md": "first" });
    const remote = files({ ".library/index.json": "index" });
    const first = expected(fixture({ local: computer, remote }));
    const tablet = expected(fixture({ remote: first.remote }));
    expect(tablet.local).toEqual(files({ "note.md": "first" }));
    tablet.local.set("note.md", bytes("edited"));
    const edited = expected(fixture(tablet));
    const back = expected(fixture({ ...first, remote: edited.remote }));
    expect(back.local).toEqual(files({ "book.pdf": "PDF", "book.epub": "EPUB", "note.md": "edited" }));
    expect(back.remote).toEqual(files({ ".library/index.json": "index", "note.md": "edited" }));
  });

  it("distinguishes ambiguous bytes from a proven edit after a remote deletion", () => {
    const old = bytes("old"), intended = bytes("pull"), edit = bytes("edit");
    for (const actual of [old, intended]) {
      expect(interruptedPull(old, intended, actual)).toEqual({ copy: actual });
      expect(interruptedPull(old, intended, actual, edit)).toEqual({ original: edit, copy: actual });
    }
    expect(interruptedPull(old, intended, edit)).toEqual({ original: edit });
  });
});

describe.each([true, false])("ignoresCase=%s", ignoresCase => {
  it("F5 vacates the matching empty folder", () => {
    const out = expected(fixture({ ignoresCase, folders: new Set(["empty"]), remote: files({ Empty: "x" }) }));
    expect(out.folders.has("empty")).toBe(!ignoresCase);
    expect(out.local).toEqual(files({ Empty: "x" }));
  });

  for (const kind of ["symlink", "submodule"] as const) {
    it.each(["dir/n", "dir", "DIR/N", "DIR"])("F15 " + kind + " at %s with known and unknown bases", path => {
      const local = files({ "dir/n": "x" });
      const special = new Map([[path, kind]]);
      const blocked = ignoresCase || path === path.toLowerCase();
      for (const bases of [local, new Map()]) {
        const out = expected(fixture({ ignoresCase, special, local, bases }));
        expect(out.skips.has("dir/n")).toBe(blocked);
        if (blocked) {
          expect(out.local).toEqual(local);
          expect(out.remote.size).toBe(0);
        }
      }
    });
  }

  it("F18 allocates past occupied remote and local slots", () => {
    const second = copy.replace(".md", " 2.md");
    const out = expected(fixture({ ignoresCase, local: files({ [note]: "l", [second]: "taken" }),
      remote: files({ [note]: "r", [copy.toUpperCase()]: "occupied" }) }));
    expect(out.conflicts.get(note)).toBe(ignoresCase ? copy.replace(".md", " 3.md") : copy);
    expect(out.remote.get(copy.toUpperCase())).toEqual(bytes("occupied"));
  });

  it("F20 retries a deferred pull at the same head after the parent goes away", () => {
    const p = "books/a.md";
    const input = fixture({ ignoresCase, folders: new Set(["Books"]), remote: files({ [p]: "x" }) });
    const out = expected(input);
    expect(out.skips.has(p)).toBe(ignoresCase);
    expect(out.bases.has(p)).toBe(!ignoresCase);
    expect(out.local.has(p)).toBe(!ignoresCase);
    const retry = expected({ ...input, ...out, folders: new Set() });
    expect(retry.local).toEqual(input.remote);
    expect(retry.remote).toEqual(input.remote);
  });
});

for (const direction of ["push", "pull"] as const) {
  it(direction + " guard checks count, strict share, one-to-one moves and approval scope", () => {
    function plan(count: number, removed: number, move = false) {
      const before: Files = new Map(), after: Files = new Map();
      for (let i = 0; i < count; i++) {
        before.set(String(i), bytes("x"));
        if (i >= removed) after.set(String(i), bytes("x"));
      }
      if (move) after.set("new", bytes("x"));
      return expected(fixture({ bases: before, local: direction === "pull" ? before : after,
        remote: direction === "pull" ? after : before })).approvals;
    }
    expect(plan(4, 4)).toEqual([]);
    expect(plan(5, 1)).toEqual([]);
    expect(plan(6, 1)).toEqual([]);
    expect(plan(5, 2, true)).toEqual([]);
    const approvals = plan(5, 3, true);
    expect(approvals).toEqual([{ direction, head: "initial", paths: ["1", "2"] }]);
    expect(approved(approvals, approvals)).toBe(true);
    for (const stale of [{ head: "next" }, { paths: ["1", "3"] }, { direction: direction === "push" ? "pull" as const : "push" as const }]) {
      expect(approved(approvals, [{ ...approvals[0]!, ...stale }])).toBe(false);
    }
  });
}

it("converges and stays stable after seeded offline edits and main changes", () => {
  for (let seed = 1; seed <= 64; seed++) {
    const trace = sequence(seed), world = scenario();
    const label = JSON.stringify({ seed, trace });
    for (const action of trace) {
      if (action.kind !== "sync") {
        world.step(action);
        continue;
      }
      // All generated edits are single-line, so divergent edits must survive
      // verbatim. Check this independently of the model's conflict decisions.
      const { local, bases } = world.vaults[action.device];
      const remote = world.remote;
      world.step(action);
      const contents = new Set([...world.remote.values()].map(data => Buffer.from(data).toString("hex")));
      for (const tree of [local, remote]) {
        for (const [path, data] of tree) {
          const hex = Buffer.from(data).toString("hex");
          const base = bases.get(path);
          if (!base || Buffer.from(base).toString("hex") !== hex) expect(contents.has(hex), label).toBe(true);
        }
      }
    }
    const final = world.remote;
    for (const device of devices) {
      expect(world.vaults[device].local, label).toEqual(final);
      const again = world.step({ kind: "sync", device })!;
      expect(again.remote, label).toEqual(final);
      expect(again.conflicts.size, label).toBe(0);
    }
  }
});

it("guards pull overwrites but allows push updates", () => {
  const base = files({ a: "1", b: "2", c: "3", d: "4", e: "5" });
  const changed = new Map(base);
  changed.set("a", bytes("a"));
  changed.set("b", bytes("b"));
  expect(expected(fixture({ bases: base, local: base, remote: changed })).approvals)
    .toEqual([{ direction: "pull", head: "initial", paths: ["a", "b"] }]);
  expect(expected(fixture({ bases: base, remote: base, local: changed })).approvals).toEqual([]);
});

it("keeps the source of a blocked move and still pulls a concurrent source edit", () => {
  const bases = files({ old: "a" });
  const local = files({ "link/new": "a" });
  const special = new Map([["link", "symlink" as const]]);
  const held = expected(fixture({ bases, local, special, remote: bases }));
  expect(held.remote).toEqual(bases);
  expect(held.local).toEqual(local);
  const updated = expected(fixture({ bases, local, special, remote: files({ old: "b" }) }));
  expect(updated.local).toEqual(files({ old: "b", "link/new": "a" }));
});

it.each([true, false])("preserves both sides of a file/folder collision, local file=%s", localFile => {
  const file = files({ x: "file" }), folder = files({ "x/y": "child" });
  const out = expected(fixture({ local: localFile ? file : folder, remote: localFile ? folder : file }));
  const label = localFile ? "Tablet" : "remote";
  expect(out.remote).toEqual(files({ "x/y": "child", ["x (conflict 2026-11-25 " + label + ")"]: "file" }));
  expect(out.local).toEqual(out.remote);
  expect(out.folders.has("x")).toBe(true);
});

it("holds an obstructed download until the unmanaged file disappears", () => {
  const input = fixture({ local: files({ x: "large" }), remote: files({ "x/y": "a", other: "b" }), threshold: 4 });
  const first = expected(input);
  expect(first.local).toEqual(files({ x: "large", other: "b" }));
  expect(first.skips.has("x/y")).toBe(true);
  first.local.delete("x");
  expect(expected({ ...input, ...first }).local).toEqual(input.remote);
});
