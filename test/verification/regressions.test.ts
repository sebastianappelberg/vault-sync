import { expect, it } from "vitest";
import { bytes, expected, files, same, sync, vaultKey, type Files } from "./model";
import { Vault } from "./ports";
import { Schedule } from "./replay";
import { fixture } from "./scenarios";

it("resolves aliases component by component while retaining stored spellings for CAS", () => {
  const stored = "Straße. /Dir ./n.md. ";
  const alias = "STRASSE/DIR/N.MD";
  expect(vaultKey(stored, true)).toBe(alias);
  expect(vaultKey(stored, false)).toBe(stored);
  const local = files({ [stored]: "original" });
  const vault = new Vault(new Schedule(), true, local);
  expect(vault.read(alias)).toEqual(bytes("original"));
  expect(vault.replace(alias, bytes("original"), undefined)).toBe(false);
  expect(vault.replace(alias, undefined, bytes("new"))).toBe(false);
  const out = expected(fixture({ ...vault.scan(), ignoresCase: true, remote: files({ [alias]: "other" }) }));
  expect(out.skips).toEqual(new Set([stored, alias]));
  expect(out.local).toEqual(local);
  expect(out.remote).toEqual(files({ [alias]: "other" }));
});

it.each([true, false])("protects workspace and book aliases on both sides with syncConfig=%s", config => {
  const protectedPaths = [".obsidian/workspace.json.", ".Obsidian. /workspace-mobile.JSON. ",
    "a.pdf.", "a.epub "];
  const local: Files = files({ ".obsidian/app.json": "settings" });
  const remote: Files = new Map(), bases: Files = new Map();
  for (const p of protectedPaths) {
    local.set(p, bytes("private"));
    remote.set(p, bytes("untouched"));
    bases.set(p, bytes("previous"));
  }
  const input = fixture({ config, ignoresCase: true, local, remote, bases, tracked: new Set(bases.keys()) });
  const allowed = config ? files({ ".obsidian/app.json": "settings" }) : new Map<string, Uint8Array>();
  for (const snapshot of [input, { ...input, local: new Map() }, { ...input, remote: new Map() }]) {
    const out = expected(snapshot);
    expect(out.local).toEqual(snapshot.local);
    expect(out.remote).toEqual(new Map([...snapshot.remote, ...(snapshot.local.size ? allowed : [])]));
    expect(out.conflicts.size).toBe(0);
    for (const p of protectedPaths) {
      expect(out.bases.has(p)).toBe(false);
      expect(out.tracked.has(p)).toBe(false);
    }
  }
});

it("forgets config bases during a pending mass deletion before config sync resumes", () => {
  const configPath = ".obsidian/app.json";
  const notes = files({ a: "1", b: "2", c: "3", d: "4", e: "5" });
  const remote = new Map(notes);
  remote.set(configPath, bytes("settings"));
  const start = sync(fixture({ config: true, local: remote, remote }));
  expect(start.bases.get(configPath)).toEqual(bytes("settings"));

  const local = files({ [configPath]: "settings" });
  const pending = sync({ ...start, local });
  const approval = [{ direction: "push", head: start.head, paths: [...notes.keys()] }];
  expect(pending.approvals).toEqual(approval);
  expect(pending.bases.has(configPath)).toBe(true);
  const disabled = sync({ ...pending, config: false });
  expect(disabled.approvals).toEqual(approval);
  expect(disabled.remote).toEqual(remote);
  expect(disabled.local).toEqual(local);
  expect(disabled.bases).toEqual(notes);
  expect(disabled.tracked.has(configPath)).toBe(false);
  expect(disabled.lastNotes?.has(configPath)).toBe(false);

  // Local config was removed while disabled. No intervening sync or head change.
  const resumed = sync({ ...disabled, local: notes, config: true });
  expect(resumed.approvals).toEqual([]);
  expect(resumed.remote).toEqual(remote);
  expect(resumed.local).toEqual(remote);
  expect(resumed.bases).toEqual(remote);
});

it("publishes a grown 20 MiB note after an obstructed move and a second move", () => {
  const initial = files({ "start.md": "small" });
  const start = expected(fixture({ local: initial, remote: initial }));
  const large = new Uint8Array(20 * 1024 * 1024).fill(97);
  const fresh = expected(fixture({ local: new Map([["book", large], ["below.md", large.subarray(1)]]) }));
  expect([...fresh.remote.keys()]).toEqual(["below.md"]);
  const grown = expected(fixture({ ...start, local: new Map([["start.md", large]]) }));
  expect(same(grown.remote.get("start.md"), large)).toBe(true);
  const special = new Map([["blocked.md", "symlink" as const]]);
  const blocked = expected(fixture({ ...grown, special, local: new Map([["blocked.md", large]]) }));
  expect(blocked.skips).toEqual(new Set(["start.md", "blocked.md"]));
  expect(blocked.tracked.has("blocked.md")).toBe(true);
  expect(blocked.bases.has("blocked.md")).toBe(false);
  expect([...blocked.remote.keys()]).toEqual(["start.md"]);
  expect(same(blocked.remote.get("start.md"), large)).toBe(true);

  // While blocked, another identical file cannot borrow the held source.
  const duplicate = expected(fixture({ ...blocked, special,
    local: new Map([["blocked.md", large], ["duplicate.md", large]]) }));
  expect(duplicate.tracked.has("duplicate.md")).toBe(false);
  expect([...duplicate.remote.keys()]).toEqual(["start.md"]);

  const moved = expected(fixture({ ...blocked, special, local: new Map([["free.md", large.slice()]]) }));
  expect([...moved.remote.keys()]).toEqual(["free.md"]);
  expect(moved.tracked).toEqual(new Set(["free.md"]));
  expect(same(moved.remote.get("free.md"), large)).toBe(true);
  expect(same(moved.bases.get("free.md") ?? undefined, large)).toBe(true);
  expect(moved.skips.has("free.md")).toBe(false);
});

it("matches each missing baseless note once, even when the old remote source has changed", () => {
  const special = new Map([["dir", "symlink" as const]]);
  const local = files({ "dir/a": "large" });
  const blocked = expected(fixture({ local, special, threshold: 5, tracked: new Set(["dir/a"]),
    bases: files({ old: "large" }), remote: files({ old: "changed" }) }));
  expect(blocked.local.get("old")).toEqual(bytes("changed"));
  expect(blocked.bases.has("dir/a")).toBe(false);
  const next = expected(fixture({ ...blocked, special, threshold: 5,
    local: files({ old: "changed", a: "large", b: "large", c: "other" }) }));
  expect(next.remote).toEqual(files({ old: "changed", a: "large" }));
  expect(next.tracked.has("b")).toBe(false);
  expect(next.tracked.has("c")).toBe(false);
});
