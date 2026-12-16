import { expect, it } from "vitest";
import { device } from "./adapter";
import { compare, quiet, settled } from "./compare";
import { bytes, files, type Files } from "./model";
import { blobId } from "./ports";
import { change, devices, fixture, scenario, sequence } from "./scenarios";

it("matches each planned and reconciled sync across 64 seeded two-device histories", async () => {
  for (let seed = 1; seed <= 64; seed++) {
    const model = scenario();
    const start = fixture({ local: model.remote, remote: model.remote, bases: model.remote });
    const computer = device({ ...start, device: "Computer" });
    const tablet = device(start, computer.clock, computer.git);
    const clients = { Computer: computer, Tablet: tablet };
    const trace = sequence(seed);
    for (const [i, action] of trace.entries()) {
      try {
        if (action.kind === "sync") {
          await compare(clients[action.device], fixture({ ...model.vaults[action.device],
            remote: model.remote, device: action.device }));
        } else if (action.device === "main") {
          const { remote } = computer.git.inspect();
          change(remote, action);
          computer.git.advance(remote);
        } else {
          const { vault } = clients[action.device];
          if (action.kind === "write") vault.change(action.path, action.value === undefined ? undefined : bytes(action.value));
          else if (vault.read(action.path)) vault.move(action.path, action.to);
        }
        model.step(action);
      } catch (cause) {
        throw new Error(JSON.stringify({ seed, trace: trace.slice(0, i + 1) }), { cause });
      }
    }
    for (const name of devices) {
      settled(clients[name], model.remote);
      await quiet(clients[name]);
    }
  }
}, 30000);

it("reuses a deleted conflict name on the same device and date", async () => {
  const copy = "n (conflict 2026-11-25 Tablet).md";
  const input = fixture({ local: files({ "n.md": "first" }), remote: files({ "n.md": "remote" }) });
  const d = device(input);
  const first = await compare(d, input);
  d.vault.change(copy);
  const deleted = await compare(d, fixture({ ...first, local: input.remote }));
  const local = files({ "n.md": "second" }), remote = files({ "n.md": "updated" });
  d.vault.change("n.md", bytes("second"));
  d.git.advance(remote);
  await compare(d, fixture({ ...deleted, local, remote }));
  settled(d, files({ "n.md": "updated", [copy]: "second" }));
  await quiet(d);
});

it("compares compatible text, BOM, binary, invalid UTF-8 and conflicting structured edits", async () => {
  const bases = files({ "n.md": "a\nb\nc", "bad.md": "base", "x.bin": "a\nb\nc", "n.json": "[\n1\n]" });
  const local = files({ "n.md": "\uFEFFx\nb\nc", "x.bin": "x\nb\nc", "n.json": "[0,\n1\n]" });
  local.set("bad.md", Uint8Array.of(255));
  const remote = files({ "n.md": "a\nb\ny", "bad.md": "other", "x.bin": "a\nb\ny", "n.json": "[\n\n]" });
  const input = fixture({ bases, local, remote });
  const d = device(input);
  await compare(d, input);
  await quiet(d);
});

it.each([true, false])("checks F5, F18 and F20 with ignoresCase=%s and retries at unchanged head", async ignoresCase => {
  const slot = "n (conflict 2026-11-25 Tablet).md";
  const input = fixture({ ignoresCase, folders: new Set(["empty", "Books"]),
    local: files({ "n.md": "local", [slot.replace(".md", " 2.md")]: "busy" }),
    remote: files({ "n.md": "remote", [slot.toUpperCase()]: "occupied", Empty: "file", "books/a": "book" }) });
  const d = device(input);
  const want = await compare(d, input);
  expect(d.vault.inspect().folders.has("empty")).toBe(!ignoresCase);
  expect(d.store.inspect().tracked.some(t => t.path === "books/a")).toBe(!ignoresCase);
  if (ignoresCase) {
    const head = d.git.inspect().head;
    expect(d.vault.removeEmptyFolder("Books")).toBe(true);
    expect((await d.run()).status).toBe("synced");
    expect(d.git.inspect().head).toBe(head);
    expect(d.vault.read("books/a")).toEqual(want.remote.get("books/a"));
  }
  await quiet(d);
});

for (const kind of ["symlink", "submodule"] as const) {
  it.each([true, false])("F15 protects notes at and beneath " + kind + " with ignoresCase=%s", async ignoresCase => {
    const local = files({ a: "one", "dir/n": "two", b: "three", "sub/n": "four" });
    const special = new Map(["a", "dir", "B", "SUB"].map(p => [p, kind]));
    const input = fixture({ local, bases: local, special, ignoresCase });
    const d = device(input);
    await compare(d, input);
    expect(d.git.inspect().special).toEqual(special);
    await quiet(d);
  });
}

it.each(["pull", "push"] as const)("checks %s approvals, stale grants and move discounts", async direction => {
  const before = files({ a: "x", b: "x", c: "x", d: "x", e: "x" });
  for (const after of [files({ c: "x", d: "x", e: "x", moved: "x" }), files({ d: "x", e: "x", moved: "x" })]) {
    const input = fixture({ bases: before, local: direction === "pull" ? before : after,
      remote: direction === "pull" ? after : before });
    const d = device(input);
    const approvals = (await d.preview()).approvals;
    if (after.size === 3) {
      expect(approvals).toEqual([{ direction, paths: ["b", "c"], head: d.git.inspect().head }]);
      for (const grant of [[], [{ ...approvals[0]!, paths: ["a", "b"] }], [{ ...approvals[0]!, head: "old" }]]) {
        const start = d.clock.trace.length;
        expect((await d.run(grant)).status).toBe("approval");
        expect(d.clock.trace.slice(start).filter(p => p.mutation && p.operation !== "save")).toEqual([]);
        settled(d, input.local, input.remote);
      }
    } else expect(approvals).toEqual([]);
    await compare(d, input);
    await quiet(d);
  }
});

it("drops config bases while awaiting approval and restores config from main", async () => {
  const notes = files({ a: "1", b: "2", c: "3", d: "4", e: "5" });
  const config = ".obsidian/app.json";
  const remote = new Map(notes).set(config, bytes("settings"));
  const d = device(fixture({ config: true, local: remote, remote }));
  await d.run();
  for (const path of notes.keys()) d.vault.change(path);
  expect((await d.run()).status).toBe("approval");
  d.options.syncConfig = false;
  expect((await d.run()).status).toBe("approval");
  expect(d.store.inspect().tracked.some(t => t.path === config)).toBe(false);
  d.vault.change(config);
  for (const [path, data] of notes) d.vault.change(path, data);
  d.options.syncConfig = true;
  expect((await d.run()).status).toBe("synced");
  settled(d, remote);
  await quiet(d);
});

it("syncs only annotations between devices without touching books, config aliases or the index", async () => {
  const protectedFiles = files({ "a.pdf.": "pdf", "a.epub ": "epub", ".obsidian/workspace.json.": "private",
    "b.pdf": "real pdf", "b.epub": "real epub", ".obsidian/plugins/forge-vault-sync/data.json": "secret" });
  const input = fixture({ ignoresCase: true, config: true, local: new Map(protectedFiles).set("note.md", bytes("first")),
    remote: files({ ".library/index.json": "index", ".obsidian/workspace.json.": "other" }) });
  const pc = device(input);
  const first = await compare(pc, input);
  const tablet = device(fixture({ ignoresCase: true, config: true }), pc.clock, pc.git);
  await tablet.run();
  const annotation = files({ "note.md": "first" });
  settled(tablet, annotation, first.remote);
  tablet.vault.change("note.md", bytes("edited"));
  const start = pc.clock.trace.length;
  await tablet.run();
  await pc.run();
  const edited = bytes("edited");
  settled(pc, new Map(protectedFiles).set("note.md", edited), new Map(first.remote).set("note.md", edited));
  expect(pc.clock.trace.slice(start).filter(p => ["blob", "createBlob"].includes(p.operation) &&
    p.phase === "before").map(p => p.target)).toEqual([blobId(edited), blobId(edited)]);
  await quiet(pc);
  await quiet(tablet);
});

it("moves one grown 20 MiB note through a blocked slot, reserving tracked arrivals first", async () => {
  const initial = files({ "n.md": "small" });
  const d = device(fixture({ local: initial, bases: initial, remote: initial }));
  const large = new Uint8Array(20 * 1024 * 1024).fill(97);
  const grown: Files = new Map([["n.md", large]]);
  d.vault.change("n.md", large);
  expect((await d.run()).status).toBe("synced");
  settled(d, grown);
  d.vault.move("n.md", "blocked");
  const special = new Map([["blocked", "symlink" as const]]);
  d.git.advance(grown, special);
  const blocked = await compare(d, fixture({ local: new Map([["blocked", large]]), remote: grown, bases: grown, special }));
  const records = d.store.inspect().tracked;
  expect(records.find(t => t.path === "blocked")?.localSha).toBe(blobId(large));
  expect(records.find(t => t.path === "n.md")?.localSha).toBeNull();
  d.vault.move("blocked", "free");
  d.vault.change("z", large);
  const moved = await compare(d, fixture({ ...blocked, special, local: new Map([["free", large], ["z", large]]) }));
  expect([...moved.remote.keys()]).toEqual(["free"]);
  expect(d.git.inspect().special).toEqual(special);
  await quiet(d);
}, 30000);

it("counts a changed tracked destination before an identical oversized candidate", async () => {
  const large = new Uint8Array(20 * 1024 * 1024);
  const old = files({ destination: "previous" });
  const input = fixture({
    remote: old, bases: old, tracked: new Set(["blocked", "destination"]),
    lastNotes: new Map(old).set("blocked", large),
    local: new Map([["a", large], ["destination", large]]),
  });
  const d = device(input);
  const want = await compare(d, input);
  expect([...want.remote.keys()]).toEqual(["destination"]);
  await quiet(d);
}, 30000);
