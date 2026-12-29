import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Vault } from "obsidian";
import { Notes } from "../src/sync/vault";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { blobSha, plan } from "../src/engine";
import { runBounded, sameTracked } from "../src/engine/reconcile";
import { note } from "../src/engine/paths";
import type { Snapshot } from "../src/engine";
import { bytes, copy, file, Fixture, options } from "./engineFixture";

describe("note reconciliation", () => {
  it("uses Git blob hashes and verifies the whole pull before changing anything", async () => {
    expect(await blobSha(bytes(""))).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    const f = new Fixture();
    await f.setRemote("a", "first");
    await f.setRemote("b", "second");
    f.blobs.set(await blobSha(bytes("second")), bytes("corrupt"));
    await expect(f.run()).rejects.toThrow("SHA mismatch");
    expect(f.writes).toBe(0);
  });

  it("merges independent lines, preserves BOM and CRLF, and settles without writes", async () => {
    const f = new Fixture();
    await f.seed("a\r\nb\r\nc");
    f.local = [file("n.md", "\uFEFFx\r\nb\r\nc")];
    await f.setRemote("n.md", "a\r\nb\r\nz");
    expect((await f.run()).status).toBe("synced");
    expect(f.local).toEqual([file("n.md", "\uFEFFx\r\nb\r\nz")]);
    const n = f.writes;
    await f.run();
    expect(f.writes).toBe(n);
  });

  it("keeps the original and a numbered copy when edits conflict (F18)", async () => {
    const f = new Fixture();
    f.ports.vault.pathKey = path => path.toUpperCase();
    await f.seed();
    f.local = [file("n.md", "mine")];
    await f.setRemote("n.md", "theirs");
    await f.setRemote(copy.toUpperCase(), "occupied");
    const name = copy.replace(".md", " 2.md");
    expect((await f.run()).conflicts).toEqual([{ path: "n.md", copy: name }]);
    expect(f.get(name)).toBe("mine");
    expect(f.get(copy.toUpperCase())).toBe("occupied");
    expect(f.local).toContainEqual(file("n.md", "theirs"));
  });

  it("preserves invalid UTF-8 rather than decoding replacement characters", async () => {
    const f = new Fixture();
    await f.seed("a\nb\nc");
    const invalid = Uint8Array.of(255, 10, 98, 10, 99);
    f.local = [{ kind: "file", path: "n.md", bytes: invalid }];
    await f.setRemote("n.md", "a\nb\nz");
    await f.run();
    expect(f.local).toContainEqual({ kind: "file", path: copy, bytes: invalid });
  });

  it("lets edits on either side beat deletion, including moves", async () => {
    const f = new Fixture();
    await f.seed();
    f.local = [file("new.md", "base")];
    await f.setRemote("n.md", "remote edit");
    await f.run();
    expect(f.local).toContainEqual(file("n.md", "remote edit"));
    expect(f.get("new.md")).toBe("base");
    await f.setRemote("new.md", null);
    f.local = [file("new.md", "my edit"), file("n.md", "remote edit")];
    await f.run();
    expect(f.get("new.md")).toBe("my edit");
  });

  it("syncs annotations independently and ignores protected paths", async () => {
    const f = new Fixture();
    const protectedPaths = [".LiBrArY/index.json", ".GiT/config", ".Trash/x", ".obsidian/workspace-mobile.json",
      ".OBSIDIAN/Plugins/Forge-Vault-Sync/x", "book.PDF", "book.epub", "../x", "/x", "bad\\name"];
    f.local = [...protectedPaths.map(p => file(p, "untouched")), file("book.md", "annotation")];
    await f.run({ syncConfig: true });
    expect(f.remote.entries.map(e => e.path)).toEqual(["book.md"]);
    expect(f.local).toHaveLength(protectedPaths.length + 1);
  });

  it("uses stored empty folder spelling (F5) and defers mismatched parents (F20)", async () => {
    const f = new Fixture();
    f.ports.vault.pathKey = path => path.toUpperCase();
    f.local = [{ kind: "folder", path: "empty" }, { kind: "folder", path: "Notes" }];
    await f.setRemote("Empty", "text");
    await f.setRemote("notes/n.md", "later");
    expect((await f.run()).skipped).toContain("notes/n.md");
    expect(f.local).toContainEqual(file("Empty", "text"));
    expect(f.state?.tracked.some(t => t.path === "notes/n.md")).toBe(false);
    f.local = f.local.filter(e => e.path !== "Notes");
    await f.run();
    expect(f.local).toContainEqual(file("notes/n.md", "later"));
    expect(f.commits.size).toBe(0);
  });

  it.each(["symlink", "submodule"] as const)("holds notes under a case-variant %s (F15)", async kind => {
    const f = new Fixture();
    f.ports.vault.pathKey = path => path.toUpperCase();
    f.local = [{ kind: "folder", path: "dir" }, file("dir/n.md", "keep")];
    await f.run();
    f.remote = { head: "blocked", entries: [{ path: "DIR", kind }] };
    const n = f.writes;
    expect((await f.run()).skipped).toContain("dir/n.md");
    expect(f.local).toContainEqual(file("dir/n.md", "keep"));
    expect(f.writes).toBe(n);
  });
});

describe("approval sets", () => {
  it.each(["pull", "push"] as const)("checks share, moves, head and displayed paths for %s", async direction => {
    const sha = await blobSha(bytes("equal"));
    const paths = ["a","b","c","d","e"];
    const snapshot = (deleted: number, moves = 0): Snapshot => {
      const remaining = [...paths.slice(deleted), ...["x","y"].slice(0, moves)];
      return { ...options, pathKey: path => path, blobs: new Map([[sha, bytes("equal")]]),
        tracked: paths.map(path => ({ path, base: sha })),
        local: (direction === "pull" ? paths : remaining).map(p => file(p, "equal")),
        remote: { head: "head", entries: (direction === "pull" ? remaining : paths)
          .map(path => ({ kind: "file", path, sha })) } };
    };
    expect((await plan(snapshot(1))).approvals).toEqual([]);
    expect((await plan(snapshot(3, 2))).approvals).toEqual([]);
    const approvals = (await plan(snapshot(3, 1))).approvals;
    expect(approvals).toEqual([{ direction, head: "head", paths: ["b", "c"] }]);
    expect((await plan({ ...snapshot(3, 1), approvals })).approvals).toEqual([]);
    expect((await plan({ ...snapshot(3), approvals })).approvals).toHaveLength(1);
    expect((await plan({ ...snapshot(3, 1), approvals: [{ direction, head: "old", paths }] })).approvals).toHaveLength(1);
  });
});

describe("recovery", () => {
  it("checks ancestry after a lost reply and pulls a subsequent revert", async () => {
    const f = new Fixture();
    await f.seed();
    f.local = [file("n.md", "change")];
    const publish = f.ports.git.publish;
    f.ports.git.publish = async id => { await publish(id); throw Error("offline"); };
    await expect(f.run()).rejects.toThrow("offline");
    expect(f.state?.pending?.kind).toBe("push");
    await f.setRemote("n.md", "base");
    const contains = f.ports.git.contains;
    f.ports.git.contains = async () => { throw Error("unknown"); };
    await expect(f.run()).rejects.toThrow("unknown");
    expect(f.state?.pending?.kind).toBe("push");
    f.ports.git.contains = contains;
    await f.run();
    expect(f.local).toEqual([file("n.md", "base")]);
    expect(f.commits.size).toBe(1);
  });

  it.each([true, false])("preserves uncertain bytes across a remote revert (landed=%s)", async landed => {
    const f = new Fixture();
    await f.seed();
    await f.setRemote("n.md", "change");
    const replace = f.ports.vault.replace;
    f.ports.vault.replace = async (...args) => {
      if (landed) await replace(...args);
      throw Error("stop");
    };
    await expect(f.run()).rejects.toThrow("stop");
    f.ports.vault.replace = replace;
    await f.setRemote("n.md", "base");
    await f.run();
    expect(f.get("n.md")).toBe("base");
    if (landed) expect(f.get(copy)).toBe("change");
  });

  it("rescans after a refused CAS and a moving branch", async () => {
    const f = new Fixture();
    await f.seed();
    await f.setRemote("n.md", "theirs");
    const replace = f.ports.vault.replace;
    f.ports.vault.replace = vi.fn(replace).mockImplementationOnce(async () => {
      f.local = [file("n.md", "mine")];
      return false;
    });
    const publish = f.ports.git.publish;
    f.ports.git.publish = vi.fn(publish).mockImplementationOnce(async id => {
      await f.setRemote("other", "concurrent");
      return publish(id);
    });
    expect((await f.run()).status).toBe("synced");
    expect(f.get(copy)).toBe("mine");
    expect(f.get("other")).toBe("concurrent");
    expect(f.get("n.md")).toBe("theirs");
  });
});

describe("file and folder collisions", () => {
  it.each(["clean deletion", "conflict"])("reviews a blocked nested create after a %s (F1)", async mode => {
    const f = new Fixture();
    await f.seed();
    if (mode === "conflict") f.local = [file("n.md", "edited")];
    f.local.push({ kind: "folder", path: "other" });
    await f.setRemote("n.md", null);
    await f.setRemote("n.md/sub/readme.md", "child");
    await f.setRemote("other/free.md", "independent");
    const vault = f.ports.vault;
    vault.manualPull = action => !!action.expected || !action.bytes;
    const replace = vi.spyOn(vault, "replace");
    const { review } = await f.run();
    expect(replace.mock.calls.map(([path]) => path)).toEqual(["other/free.md"]);
    expect(review?.actions).toContainEqual(expect.objectContaining({ path: "n.md", bytes: null }));
    expect(review?.actions).toContainEqual(expect.objectContaining({ path: "n.md/sub/readme.md", bytes: bytes("child") }));
    if (mode === "conflict") expect(review?.actions).toContainEqual(expect.objectContaining({ path: copy, bytes: bytes("edited") }));
  });

  it.each([true, false])("holds the entire conversion if a book blocks it (local folder=%s)", async folder => {
    const f = new Fixture();
    if (folder) {
      f.local = [{ path: "x", kind: "folder" }, file("x/a", "a"), file("x/b.pdf", "book")];
      await f.setRemote("x", "remote");
    } else {
      f.local = [file("x", "local")];
      await f.setRemote("x/a", "a");
      await f.setRemote("x/b.pdf", "book");
    }
    const before = structuredClone(f.local);
    const outcome = await f.run();
    expect(outcome.status).toBe("synced");
    expect(outcome.skipped).toContain("x/a");
    expect(f.local).toEqual(before);
    expect(f.commits.size).toBe(0);
  });

  it.each([true, false])("keeps a populated folder and relocates the file (local folder=%s)", async folder => {
    const f = new Fixture();
    if (folder) {
      f.local = [{ path: "x", kind: "folder" }, file("x/a", "child")];
      await f.setRemote("x", "contents");
    } else {
      f.local = [file("x", "contents")];
      await f.setRemote("x/a", "child");
    }
    const result = await f.run();
    expect(result.status).toBe("synced");
    expect(f.get("x/a")).toBe("child");
    expect(f.get(result.conflicts[0]!.copy)).toBe("contents");
    expect(f.local).toContainEqual(file(result.conflicts[0]!.copy, "contents"));
  });
});

describe("additional safety boundaries", () => {
  it("uses a conflict copy for an invalid combined JSON document", async () => {
    const f = new Fixture();
    const base = '[\n1,\n2,\n3\n]';
    f.local = [file("n.json", base)];
    await f.run();
    f.local = [file("n.json", base.replace("1,", "1"))];
    await f.setRemote("n.json", base.replace("3", "4"));
    const outcome = await f.run();
    expect(outcome.conflicts).toHaveLength(1);
    expect(f.get(outcome.conflicts[0]!.copy)).toBe(base.replace("1,", "1"));
  });

  it.each(["move", "edit", "delete"])(
    "replans before replacing the original after a conflict copy %s while main advances",
    async operation => {
      const f = new Fixture();
      await f.seed();
      f.local = [file("n.md", "mine")];
      await f.setRemote("n.md", "first remote edit");
      const tree = f.ports.git.tree;
      let interrupted = false;
      f.ports.git.tree = async () => {
        const observed = await tree();
        const pending = f.state?.pending;
        if (!interrupted && pending?.kind === "local" && pending.action.copy === copy) {
          interrupted = true;
          expect(f.local).toContainEqual(file(copy, "mine"));
          // The head response is in flight. One owner operation, plus ordinary Git changes.
          f.local = f.local.filter(e => e.path !== copy);
          if (operation === "move") f.local.push(file("moved.md", "mine"));
          if (operation === "edit") f.local.push(file(copy, "owner edit"));
          await f.setRemote("n.md", "latest remote edit");
          await f.setRemote(copy, "another device");
        }
        return observed;
      };
      const replace = f.ports.vault.replace;
      const originals: (Uint8Array | null)[] = [];
      f.ports.vault.replace = async (path, expected, next) => {
        if (path === "n.md") originals.push(next);
        return replace(path, expected, next);
      };

      const result = await f.run();
      expect(interrupted).toBe(true);
      expect(originals).toEqual([bytes("latest remote edit")]);
      expect(result.status).toBe("synced");
      expect(f.get("n.md")).toBe("latest remote edit");
      expect(f.get(copy)).toBe("another device");
      const saved = result.conflicts.filter(c => c.path === "n.md");
      expect(saved).toHaveLength(1);
      expect(f.get(saved[0]!.copy)).toBe("mine");
      if (operation === "move") expect(f.get("moved.md")).toBe("mine");
      if (operation === "edit") {
        const edited = result.conflicts.find(c => c.path === copy);
        expect(f.get(edited!.copy)).toBe("owner edit");
      }
      const writes = f.writes;
      await f.run();
      expect(f.writes).toBe(writes);
    },
  );

  it("rescues the original if the owner edits its copy during the CAS", async () => {
    const f = new Fixture();
    await f.seed();
    f.local = [file("n.md", "mine")];
    await f.setRemote("n.md", "theirs");
    const replace = f.ports.vault.replace;
    f.ports.vault.replace = async (...args) => {
      if (args[0] === "n.md") f.local = f.local.map(e => e.path === copy ? file(copy, "edited copy") : e);
      return replace(...args);
    };
    expect((await f.run()).status).toBe("synced");
    expect(f.get("n.md")).toBe("theirs");
    expect(f.get(copy)).toBe("edited copy");
    expect(f.get(copy.replace(".md", " 2.md"))).toBe("mine");
  });

  it("does not mistake an interrupted removal for permission to remove under a submodule", async () => {
    const f = new Fixture();
    f.ports.vault.pathKey = path => path.toUpperCase();
    await f.seed();
    await f.setRemote("n.md", null);
    const replace = f.ports.vault.replace;
    f.ports.vault.replace = async () => { throw Error("stop"); };
    await expect(f.run()).rejects.toThrow("stop");
    f.ports.vault.replace = replace;
    f.remote = { head: "later", entries: [{ path: "N.md", kind: "submodule" }] };
    expect((await f.run()).skipped).toContain("n.md");
    expect(f.local).toEqual([file("n.md", "base")]);
    expect(f.commits.size).toBe(0);
  });

  it("does not apply even unrelated additions until the owner approves", async () => {
    const f = new Fixture();
    for (const p of ["a","b","c","d","e"]) await f.setRemote(p, p);
    await f.run();
    await f.setRemote("a", null);
    await f.setRemote("b", "new");
    await f.setRemote("f", "added");
    const before = structuredClone(f.state);
    const local = structuredClone(f.local);
    const outcome = await f.run();
    expect(outcome.status).toBe("approval");
    expect(f.state).toEqual({ ...before, noteHead: f.remote.head });
    expect(f.local).toEqual(local);
    expect((await f.run({ approvals: outcome.approvals })).status).toBe("synced");
    expect(f.local).toContainEqual(file("f", "added"));
  });

  it("moves a large tracked note once and leaves an extra untracked copy alone", async () => {
    const data = new Uint8Array(20 * 1024 * 1024);
    const base = await blobSha(data);
    const snapshot: Snapshot = {
      ...options, pathKey: path => path, blobs: new Map([[base, data]]),
      tracked: [{ path: "old", base }],
      local: ["new","other"].map(path => ({ path, kind: "file", bytes: data })),
      remote: { head: "one", entries: [{ path: "old", kind: "file", sha: base }] },
    };
    const work = await plan(snapshot);
    expect(work.remote.filter(c => c.bytes).map(c => c.path)).toEqual(["new"]);
    expect(work.initial.some(t => t.path === "other")).toBe(false);
    expect(work.remote).toContainEqual({ path: "old", bytes: null });
    // Restart immediately after saving initial, before publication.
    const restarted = await plan({ ...snapshot, local: [...snapshot.local].reverse(), tracked: work.initial });
    expect(restarted.remote.filter(c => c.bytes).map(c => c.path)).toEqual(["new"]);
    expect(restarted.initial).toEqual(work.initial);
  });
});

it("holds an old path until the moved note can be published past a symlink", async () => {
  const f = new Fixture();
  await f.seed();
  f.local = [file("new.md", "base")];
  f.remote.entries.push({ kind: "symlink", path: "new.md" });
  expect((await f.run()).skipped.sort()).toEqual(["n.md", "new.md"]);
  const n = f.writes;
  await f.run();
  expect(f.writes).toBe(n);
  expect(f.get("n.md")).toBe("base");
  await f.setRemote("new.md", null);
  await f.run();
  expect(f.get("new.md")).toBe("base");
  expect(f.get("n.md")).toBeUndefined();
});

describe("publication and path safety", () => {
  it("retains intent when a timed-out update lands and is reverted after a negative ancestry check", async () => {
    const f = new Fixture();
    await f.seed();
    f.local = [file("n.md", "mine")];
    const { publish, contains } = f.ports.git;
    f.ports.git.publish = vi.fn(publish).mockRejectedValueOnce(Error("timeout"));
    await expect(f.run()).rejects.toThrow("timeout");
    f.ports.git.contains = vi.fn(contains).mockImplementationOnce(async (head, commit) => {
      const observed = await contains(head, commit);
      expect(observed).toBe(false);
      expect(await publish(commit)).toBe(true);
      await f.setRemote("n.md", "base");
      return observed;
    });
    expect((await f.run()).status).toBe("synced");
    expect(f.ports.git.contains).toHaveBeenCalled();
    expect(f.get("n.md")).toBe("base");
    expect(f.local).toEqual([file("n.md", "base")]);
    expect(f.commits.size).toBe(1);
    expect(f.state?.pending).toBeUndefined();
  });

  it("reuses the original candidate when the timed-out request never arrived", async () => {
    const f = new Fixture();
    await f.seed();
    f.local = [file("n.md", "mine")];
    const publish = vi.fn(f.ports.git.publish).mockRejectedValueOnce(Error("timeout"));
    f.ports.git.publish = publish;
    await expect(f.run()).rejects.toThrow("timeout");
    expect((await f.run()).status).toBe("synced");
    expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);
    expect(f.get("n.md")).toBe("mine");
    expect(f.commits.size).toBe(1);
  });

  it("keeps the folder if a remote descendant was edited during replacement", async () => {
    const f = new Fixture();
    f.local = [{ kind: "folder", path: "x" }, file("x/a", "a"), file("x/b", "b")];
    await f.run();
    f.local = [file("x", "replacement")];
    await f.setRemote("x/b", "edited");
    const result = await f.run();
    expect(result.status).toBe("synced");
    expect(f.get("x/a")).toBeUndefined();
    expect(f.get("x/b")).toBe("edited");
    expect(f.get(result.conflicts[0]!.copy)).toBe("replacement");
    expect(f.local).toContainEqual(file("x/b", "edited"));
  });

  it("publishes a one-sided folder replacement when all remote descendants will be deleted", async () => {
    const f = new Fixture();
    f.local = [{ kind: "folder", path: "x" }, file("x/a", "a"), file("x/b/c", "c")];
    await f.run();
    f.local = [file("x", "replacement")];
    const outcome = await f.run();
    expect(outcome.status).toBe("synced");
    expect(outcome.conflicts).toEqual([]);
    expect(f.local).toEqual([file("x", "replacement")]);
    expect(f.remote.entries.map(e => e.path)).toEqual(["x"]);
    expect(f.get("x")).toBe("replacement");
  });

  it("protects a note when a Greek final sigma alias becomes a symlink", async () => {
    const f = new Fixture();
    f.ports.vault.pathKey = path => path.toUpperCase();
    f.local = [file("ΟΣ.md", "keep")];
    await f.run();
    f.remote = { head: "blocked", entries: [{ kind: "symlink", path: "ος.md" }] };
    expect((await f.run()).skipped).toContain("ΟΣ.md");
    expect(f.local).toEqual([file("ΟΣ.md", "keep")]);
  });

  it("reserves equivalent conflict slots using the vault's comparison rule", async () => {
    const f = new Fixture();
    f.ports.vault.pathKey = path => path.toUpperCase();
    f.local = [file("ΟΣ.md", "local")];
    await f.setRemote("ΟΣ.md", "remote");
    await f.setRemote("οσ (conflict 2026-01-02 Tablet).md", "occupied");
    const result = await f.run();
    expect(result.conflicts[0]?.copy).toBe("ΟΣ (conflict 2026-01-02 Tablet) 2.md");
  });
});

describe("exclusions during planning and recovery", () => {
  const config = ".obsidian/app.json";

  it("forgets excluded config before an offline tree request can interrupt sync", async () => {
    const f = new Fixture();
    f.local = [file(config, "{}"), file("n.md", "base")];
    await f.run({ syncConfig: true });
    const tree = f.ports.git.tree;
    f.ports.git.tree = vi.fn(tree).mockRejectedValueOnce(Error("offline"));
    await expect(f.run({ syncConfig: false })).rejects.toThrow("offline");
    const savedPaths = f.state!.tracked.map(t => t.path);

    f.local = [file("n.md", "base")];
    expect((await f.run({ syncConfig: true })).status).toBe("synced");
    expect(f.get(config)).toBe("{}");
    expect(f.local).toContainEqual(file(config, "{}"));
    expect(savedPaths).toEqual(["n.md"]);
    expect(f.commits.size).toBe(1);
  });

  async function timeoutDeletion(withNote: boolean) {
    const f = new Fixture();
    f.local = [file(config, "{}"), file("n.md", "base")];
    await f.run({ syncConfig: true });
    f.local = [file("n.md", withNote ? "mine" : "base")];
    const publish = f.ports.git.publish;
    f.ports.git.publish = vi.fn(publish).mockRejectedValueOnce(Error("timeout"));
    await expect(f.run({ syncConfig: true })).rejects.toThrow("timeout");
    expect(f.get(config)).toBe("{}");
    return { f, publish };
  }

  it.each([false, true])("never retries excluded config deletions (mixed commit=%s)", async mixed => {
    const { f } = await timeoutDeletion(mixed);
    const pending = f.state!.pending!;
    if (pending.kind !== "push") throw Error("missing candidate");
    expect((await f.run()).status).toBe("synced");
    expect(f.get(config)).toBe("{}");
    expect(f.get("n.md")).toBe(mixed ? "mine" : "base");
    expect(f.history.has(pending.commit)).toBe(false);
    expect(f.state?.tracked.some(t => t.path === config)).toBe(false);
    await f.run({ syncConfig: true });
    expect(f.local).toContainEqual(file(config, "{}"));
  });

  it("recognizes a late mixed push followed by a note revert without retrying config", async () => {
    const { f, publish } = await timeoutDeletion(true);
    const contains = f.ports.git.contains;
    f.ports.git.contains = vi.fn(contains).mockImplementationOnce(async (head, commit) => {
      const observed = await contains(head, commit);
      await publish(commit);
      await f.setRemote("n.md", "base");
      return observed;
    });
    expect((await f.run()).status).toBe("synced");
    expect(f.ports.git.publish).toHaveBeenCalledTimes(1);
    expect(f.get("n.md")).toBe("base");
    expect(f.local).toEqual([file("n.md", "base")]);
  });

  it("protects vault-equivalent reserved spellings on both sides before fetching blobs", async () => {
    const f = new Fixture();
    f.ports.vault.pathKey = path => path.toUpperCase();
    const plugin = ".obsidian/plugins/forge-vault-ſync/data.json";
    const library = ".lıbrary/index.json";
    f.local = [file(plugin, "device state"), file(".obsidian/workſpace-mobile.json", "layout")];
    await f.setRemote(library, "index");
    await f.setRemote(".gıt/config", "private");
    const before = structuredClone(f.local);
    f.ports.git.blob = vi.fn(f.ports.git.blob);
    expect((await f.run({ syncConfig: true })).status).toBe("synced");
    expect(f.local).toEqual(before);
    expect(f.ports.git.blob).not.toHaveBeenCalled();
    expect(f.commits.size).toBe(0);
    expect(f.writes).toBe(0);
  });
});

describe("protected slots and tracking across interrupted plans", () => {
  it("checks complete filenames using the vault's trailing-dot and space rules", async () => {
    const f = new Fixture();
    f.ports.vault.pathKey = path => path.toUpperCase().split("/").map(part => part.replace(/[. ]+$/, "")).join("/");
    for (const path of [".obsidian/workspace.json.", "a.pdf.", "a.epub "]) {
      await f.setRemote(path, "protected");
    }
    f.local = [file(".obsidian/workspace-mobile.json ", "layout"), file("b.pdf. ", "book"),
      file("b.epub...", "book"), file("b.pdf.md", "annotation")];
    const before = structuredClone(f.local);
    f.ports.git.blob = vi.fn(f.ports.git.blob);
    expect((await f.run({ syncConfig: true })).status).toBe("synced");
    expect(f.ports.git.blob).not.toHaveBeenCalled();
    expect(f.local).toEqual(before);
    expect(f.remote.entries.map(e => e.path)).toEqual([
      ".obsidian/workspace.json.", "a.pdf.", "a.epub ", "b.pdf.md",
    ]);
  });

  async function awaitingApproval() {
    const f = new Fixture();
    f.local = ["a","b","c","d","e",".obsidian/app.json"].map(p => file(p, p));
    await f.run({ syncConfig: true });
    await f.setRemote("a", null);
    await f.setRemote("b", null);
    return f;
  }

  it("drops excluded bases even if an unrelated pull needs approval", async () => {
    const f = await awaitingApproval();
    const config = ".obsidian/app.json";
    const pending = await f.run({ syncConfig: false });
    expect(pending.status).toBe("approval");
    expect(f.local).toContainEqual(file("a", "a"));
    f.local = f.local.filter(e => e.path !== config);
    expect((await f.run({ syncConfig: true, approvals: pending.approvals })).status).toBe("synced");
    expect(f.get(config)).toBe(config);
    expect(f.local).toContainEqual(file(config, config));
  });

  it("drops config bases when a pending push is abandoned by restoring deleted notes", async () => {
    const f = new Fixture();
    const config = ".obsidian/app.json";
    const notes = ["a", "b", "c", "d", "e"].map(path => file(path, path));
    f.local = [...notes, file(config, "{}")];
    await f.run({ syncConfig: true });
    f.local = f.local.slice(2);
    const pending = await f.run({ syncConfig: false });
    expect(pending.status).toBe("approval");
    expect(pending.approvals).toEqual([{ direction: "push", head: f.remote.head, paths: ["a", "b"] }]);
    expect(f.state?.tracked.some(t => t.path === config)).toBe(false);

    // Remove config locally and restore the notes instead of approving the push.
    f.local = notes;
    expect((await f.run({ syncConfig: true })).status).toBe("synced");
    expect(f.get(config)).toBe("{}");
    expect(f.local).toContainEqual(file(config, "{}"));
    expect(f.commits.size).toBe(1);
  });

  it("remembers a new note that grows past the threshold while awaiting approval", async () => {
    const f = await awaitingApproval();
    f.local.push(file("new.md", "small"));
    const pending = await f.run({ syncConfig: true });
    expect(pending.status).toBe("approval");
    expect(f.get("new.md")).toBeUndefined();
    const data = new Uint8Array(20 * 1024 * 1024);
    f.local = f.local.filter(e => e.path !== "new.md");
    f.local.push({ path: "new.md", kind: "file", bytes: data });
    expect((await f.run({ syncConfig: true, approvals: pending.approvals })).status).toBe("synced");
    expect(f.remote.entries).toContainEqual({ path: "new.md", kind: "file", sha: await blobSha(data) });
  });

  it("transfers one oversized move after the first destination is vacated", async () => {
    const f = new Fixture();
    await f.seed();
    const data = new Uint8Array(20 * 1024 * 1024);
    const base = await blobSha(data);
    f.local = [{ kind: "file", path: "n.md", bytes: data }];
    expect((await f.run()).status).toBe("synced");
    expect(f.remote.entries).toEqual([{ kind: "file", path: "n.md", sha: base }]);

    f.remote = { head: "obstructed", entries: [...f.remote.entries, { kind: "symlink", path: "blocked" }] };
    f.local = [{ kind: "file", path: "blocked", bytes: data }];
    expect((await f.run()).skipped.sort()).toEqual(["blocked", "n.md"]);
    expect(f.remote.head).toBe("obstructed");
    f.local = [{ kind: "file", path: "ok.md", bytes: data }];
    expect((await f.run()).status).toBe("synced");
    expect(f.remote.entries).toEqual([
      { kind: "symlink", path: "blocked" }, { kind: "file", path: "ok.md", sha: base },
    ]);
    const writes = f.writes;
    expect((await f.run()).status).toBe("synced");
    expect(f.writes).toBe(writes);
  }, 20000);
});

describe("local note identity across blocked moves", () => {
  it("publishes the blocked bytes at a clear path after pulling a remote edit at the source", async () => {
    const f = new Fixture();
    const data = new Uint8Array(20 * 1024 * 1024);
    const sha = await blobSha(data);
    f.state = { tracked: [{ path: "old.md", base: sha }] };
    await f.setRemote("old.md", "remote edit");
    f.remote.entries.push({ kind: "symlink", path: "blocked.md" });
    f.local = [{ kind: "file", path: "blocked.md", bytes: data }];
    expect((await f.run()).skipped).toContain("blocked.md");
    expect(f.local).toContainEqual(file("old.md", "remote edit"));
    f.local = f.local.map(e => e.path === "blocked.md" ? { ...e, path: "clear.md" } : e);
    expect((await f.run()).status).toBe("synced");
    expect(f.get("old.md")).toBe("remote edit");
    expect(f.remote.entries).toContainEqual({ kind: "file", path: "clear.md", sha });
    expect(f.remote.entries).toContainEqual({ kind: "symlink", path: "blocked.md" });
    const writes = f.writes;
    await f.run();
    expect(f.writes).toBe(writes);
  });

  it("matches a new note that grew while blocked to only one destination across restarts", async () => {
    const data = new Uint8Array(20 * 1024 * 1024);
    const snapshot: Snapshot = {
      ...options, pathKey: path => path, blobs: new Map(), tracked: [],
      local: [file("blocked", "small")],
      remote: { head: "one", entries: [{ kind: "submodule", path: "blocked" }] },
    };
    const first = await plan(snapshot);
    const grown = await plan({ ...snapshot, tracked: first.initial,
      local: [{ kind: "file", path: "blocked", bytes: data }] });
    expect(grown.remote).toEqual([]);
    expect(grown.initial).toEqual([{ path: "blocked", localSha: await blobSha(data) }]);
    const moved: Snapshot = { ...snapshot, tracked: grown.initial,
      local: ["new", "other"].map(path => ({ kind: "file", path, bytes: data })) };
    const work = await plan(moved);
    expect(work.remote.map(c => c.path)).toEqual(["new"]);
    const restarted = await plan({ ...moved, tracked: work.initial, local: [...moved.local].reverse() });
    expect(restarted.remote.map(c => c.path)).toEqual(["new"]);
  });

  it.each(["k.md", "z.md"])(
    "consumes a blocked move returning to a tracked path before considering duplicate %s", async duplicate => {
      const data = new Uint8Array(20 * 1024 * 1024);
      const base = await blobSha(data);
      const inventory = (path: string) => [duplicate, path].map(name =>
        ({ kind: "file" as const, path: name, bytes: data }));
      const snapshot: Snapshot = {
        ...options, pathKey: path => path, blobs: new Map([[base, data]]),
        tracked: [{ path: "n.md", base }], local: inventory("n.md"),
        remote: { head: "one", entries: [{ kind: "file", path: "n.md", sha: base },
          { kind: "symlink", path: "blocked.md" }] },
      };
      const before = await plan(snapshot);
      expect(before.remote).toEqual([]);
      const held = await plan({ ...snapshot, tracked: before.initial, local: inventory("blocked.md") });
      expect(held.skipped.sort()).toEqual(["blocked.md", "n.md"]);
      const returned = await plan({ ...snapshot, tracked: held.initial });
      expect(returned.remote.map(c => c.path)).toEqual([]);
      expect(returned.initial).toEqual(before.initial);
    });

  it("does not multiply move matches when both the source and blocked destination disappear", async () => {
    const data = new Uint8Array(20 * 1024 * 1024);
    const base = await blobSha(data);
    const snapshot: Snapshot = {
      ...options, pathKey: path => path, blobs: new Map([[base, data]]), tracked: [{ path: "old", base }],
      local: [{ kind: "file", path: "blocked", bytes: data }],
      remote: { head: "one", entries: [{ kind: "file", path: "old", sha: base },
        { kind: "symlink", path: "blocked" }] },
    };
    const held = await plan(snapshot);
    const moved = await plan({ ...snapshot, tracked: held.initial,
      local: ["new", "other"].map(path => ({ kind: "file", path, bytes: data })) });
    expect(moved.remote.map(c => c.path)).toEqual(["old", "new"]);
    expect(moved.remote[0]!.bytes).toBeNull();
  });

  it.each([".trash/copy.md", ".library/cache", "book.pdf"])(
    "propagates a note deletion despite identical preexisting bytes at %s", async path => {
      const f = new Fixture();
      f.local = [file(path, "same"), file("n.md", "same")];
      await f.run();
      expect(f.get("n.md")).toBe("same");
      f.local = [file(path, "same")];
      const result = await f.run();
      expect(result.skipped).toEqual([]);
      expect(f.get("n.md")).toBeUndefined();
      expect(f.local).toEqual([file(path, "same")]);
      expect(f.state?.tracked).toEqual([]);
      const writes = f.writes;
      await f.run();
      expect(f.writes).toBe(writes);
    });
});

describe("one-to-one oversized move allocation", () => {
  it("returns a blocked note over a remote edit without publishing its preexisting duplicate", async () => {
    const f = new Fixture();
    await f.seed();
    const data = new Uint8Array(20 * 1024 * 1024);
    const sha = await blobSha(data);
    const note = { kind: "file" as const, path: "n.md", bytes: data };
    const duplicate = { ...note, path: "z.md" };
    f.local = [note, duplicate];
    expect((await f.run()).status).toBe("synced");
    expect(f.remote.entries).toEqual([{ kind: "file", path: "n.md", sha }]);

    f.local = [{ ...note, path: "blocked.md" }, duplicate];
    await f.setRemote("n.md", "remote edit");
    const link = { kind: "symlink" as const, path: "blocked.md" };
    f.remote.entries.push(link);
    expect((await f.run()).skipped).toEqual(["blocked.md"]);
    expect(f.local).toContainEqual(file("n.md", "remote edit"));
    expect(f.get("n.md")).toBe("remote edit");

    f.local = [duplicate, note];
    expect((await f.run()).status).toBe("synced");
    expect(f.remote.entries).toEqual([link, { kind: "file", path: "n.md", sha }]);
    const writes = f.writes;
    expect((await f.run()).status).toBe("synced");
    expect(f.writes).toBe(writes);
    expect(f.state?.tracked.map(t => t.path)).toEqual(["n.md"]);
    expect([...f.commits.values()].map(c => c.changes.map(change => change.path)))
      .toEqual([["n.md"], ["n.md"]]);
  }, 20000);

  it.each([
    { missing: 1, previous: ["different"], admitted: [] },
    { missing: 1, previous: ["unchanged"], admitted: ["a"] },
    { missing: 2, previous: ["empty", "different"], admitted: [] },
    { missing: 3, previous: ["different", "unchanged", "empty"], admitted: ["a"] },
    { missing: 3, previous: ["different"], admitted: ["a", "y"] },
    { missing: 1, previous: ["different", "different"], admitted: [] },
  ])("matches $missing missing sources against $previous before excess duplicates", async ({ missing, previous, admitted }) => {
    const data = new Uint8Array(20 * 1024 * 1024);
    const sha = await blobSha(data);
    const other = await blobSha(bytes("other"));
    const sources = Array.from({ length: missing }, (_, i) => ({ path: "source" + i, localSha: sha }));
    const slots = previous.map((state, i) => ({
      path: "m" + i,
      localSha: state === "empty" ? null : state === "unchanged" ? sha : other,
    }));
    const candidates = ["z", "a", "y"];
    const local = [...candidates, ...slots.map(t => t.path)].map(path =>
      ({ kind: "file" as const, path, bytes: data }));
    const snapshot: Snapshot = {
      ...options, pathKey: path => path, blobs: new Map(), remote: { head: "one", entries: [] },
      tracked: [...slots, ...sources], local,
    };
    for (const reverse of [false, true]) {
      const work = await plan(reverse ? { ...snapshot, local: [...local].reverse(),
        tracked: [...snapshot.tracked].reverse() } : snapshot);
      expect(work.remote.map(c => c.path)).toEqual([...slots.map(t => t.path), ...admitted].sort());
    }
  });

  it("reserves tracked arrivals only against missing sources with the same bytes", async () => {
    const a = new Uint8Array(20 * 1024 * 1024);
    const b = a.slice();
    b[0] = 1;
    const shaA = await blobSha(a);
    const shaB = await blobSha(b);
    const work = await plan({
      ...options, pathKey: path => path, blobs: new Map(), remote: { head: "one", entries: [] },
      tracked: [
        { path: "missing-a", localSha: shaA }, { path: "missing-b", localSha: shaB },
        { path: "destination", localSha: shaB }, { path: "unchanged", localSha: shaB },
      ],
      local: [
        { kind: "file", path: "candidate-a", bytes: a }, { kind: "file", path: "candidate-b", bytes: b },
        { kind: "file", path: "extra-b", bytes: b },
        { kind: "file", path: "destination", bytes: a }, { kind: "file", path: "unchanged", bytes: b },
      ],
    });
    expect(work.remote.map(c => c.path)).toEqual(["candidate-b", "destination", "unchanged"]);
  });

  it("excludes the plugin folder matching manifest.json id", () => {
    const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as { id: string };
    const pluginPath = `.obsidian/plugins/${manifest.id}/data.json`;
    expect(note(pluginPath, { syncConfig: true, visibleOnly: false, pathKey: p => p })).toBe(false);
    expect(note(pluginPath.toUpperCase(), { syncConfig: true, visibleOnly: false, pathKey: p => p.toUpperCase() })).toBe(false);
  });
});

it.each(["new", "conflict"])("F2 recognizes an oversized %s note placed from desktop review", async kind => {
  const root = await fs.mkdtemp(join(tmpdir(), "oversized-"));
  try {
    const f = new Fixture();
    const host = { configDir: ".obsidian", getAllLoadedFiles: () => [],
      adapter: { getFullPath: () => root, exists: async () => false } };
    f.ports.vault = new Notes(host as unknown as Vault, fs, "manual");
    const big = new Uint8Array(20 * 1024 * 1024 + 1).fill(97);
    const file = join(root, "README.md");
    if (kind === "conflict") {
      await f.setRemote("README.md", "initial");
      await fs.writeFile(file, "initial");
      await f.run();
      await fs.writeFile(file, big);
      await f.setRemote("README.md", "remote edit");
    } else f.remote.entries.push(await f.entry("README.md", big));
    const review = (await f.run()).review!;
    const placed = review.actions.find(a => a.bytes?.length === big.length)!;
    for (const action of review.actions) await fs.writeFile(join(root, action.path), action.bytes!);
    const result = await f.run();
    expect(result.status).toBe("synced");
    expect(result.skipped).toEqual([]);
    const sha = await blobSha(big);
    expect(f.remote.entries).toContainEqual({ path: placed.path, kind: "file", sha });
    expect(f.state!.tracked.find(t => t.path === placed.path)?.base).toBe(sha);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 20000);

describe("durableWrites rollback policy", () => {
  it("allows editing or deleting a cleanly synced note on durableWrites vaults without rollback approval", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.setRemote("n.md", "first");
    expect((await f.run()).status).toBe("synced");
    expect(f.state?.effects ?? []).toEqual([]);
    // Also clear any stale effects entry for the path on a subsequent clean replace.
    f.state = { ...f.state!, effects: [{ path: "n.md", current: await blobSha(bytes("first")) }] };
    await f.setRemote("n.md", "second");
    expect((await f.run()).status).toBe("synced");
    expect(f.state?.effects ?? []).toEqual([]);
    expect(f.state?.backups?.length).toBeGreaterThan(0);

    // Owner edits the note -> pushes cleanly without rollback prompt.
    f.local = [file("n.md", "owner edit")];
    const edited = await f.run();
    expect(edited.status).toBe("synced");
    expect(edited.approvals).toEqual([]);
    expect(f.get("n.md")).toBe("owner edit");

    // Owner deletes the note -> pushes deletion cleanly without rollback prompt.
    f.local = [];
    const deleted = await f.run();
    expect(deleted.status).toBe("synced");
    expect(deleted.approvals).toEqual([]);
    expect(f.get("n.md")).toBeUndefined();
  });

  it("allows deleting a pulled conflict copy from another device without rollback review", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    const path = "n (conflict 2026-12-01 Android).md";
    await f.setRemote(path, "other device");
    expect((await f.run()).status).toBe("synced");
    expect(f.local).toEqual([file(path, "other device")]);
    f.local = [];
    expect((await f.run()).status).toBe("synced");
    expect(f.get(path)).toBeUndefined();
  });

  it("syncs edits and the deletion of a published durable conflict copy without review", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    f.local = [file("n.md", "mine")];
    await f.setRemote("n.md", "theirs");
    const result = await f.run();
    expect(result.status).toBe("synced");
    expect(f.state?.effects ?? []).toEqual([]);
    expect(f.state?.backups?.length).toBeGreaterThan(0);
    expect(result.conflicts[0]!.copy).toBe(copy);
    expect(f.get(copy)).toBe("mine");
    f.local = [file("n.md", "theirs"), file(copy, "edited")];
    expect((await f.run()).status).toBe("synced");
    expect(f.get(copy)).toBe("edited");
    f.local = [file("n.md", "theirs")];
    expect((await f.run()).status).toBe("synced");
    expect(f.get(copy)).toBeUndefined();
    expect(f.get("n.md")).toBe("theirs");
    expect(f.state?.backups).toContainEqual(expect.objectContaining({ path: copy, bytes: bytes("mine") }));
  });

  it("deletes an unchanged copy, also one that an earlier version marked for review", async () => {
    for (const marked of [false, true]) {
      const f = new Fixture();
      f.ports.vault.buffered = f.ports.vault.durableWrites = true;
      await f.seed("base");
      f.local = [file("n.md", "mine")];
      await f.setRemote("n.md", "theirs");
      await f.run();
      if (marked) f.state!.effects = [{ path: copy, current: await blobSha(bytes("mine")), missingOnly: true }];
      f.local = [file("n.md", "theirs")];
      expect((await f.run()).status).toBe("synced");
      expect(f.get(copy)).toBeUndefined();
      expect(f.state?.effects ?? []).toEqual([]);
    }
  });

  it.each([false, true])("still requires rollback approval after an interrupted write on durableWrites vaults (landed=%s)", async landed => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.setRemote("n.md", "first");
    const replace = f.ports.vault.replace;
    f.ports.vault.replace = async (...args) => {
      if (landed) await replace(...args);
      throw Error("crash");
    };
    await expect(f.run()).rejects.toThrow("crash");
    expect(f.state?.pending?.kind).toBe("local");
    f.ports.vault.replace = replace;
    f.local = [file("n.md", "damaged")];
    const head = f.remote.head;
    const outcome = await f.run();
    expect(outcome.status).toBe("approval");
    expect(outcome.approvals[0]?.direction).toBe("rollback");
    expect(f.remote.head).toBe(head);
    expect(f.state?.backups?.length).toBeGreaterThan(0);
  });

  it.each(["n.md edited", null])("asks once about a write recorded before flushing was confirmed (%s)", async next => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    await f.setRemote("n.md", "first");
    expect((await f.run()).status).toBe("synced");
    expect(f.state?.effects).toHaveLength(1);
    // The upgraded plugin flushes its writes but still holds the old record.
    f.ports.vault.durableWrites = true;
    f.local = next === null ? [] : [file("n.md", next)];
    const { approvals, status } = await f.run();
    expect(status).toBe("approval");
    expect(approvals[0]?.direction).toBe("rollback");
    expect(f.get("n.md")).toBe("first");
    expect((await f.run({ approvals })).status).toBe("synced");
    expect(f.get("n.md")).toBe(next ?? undefined);
    expect(f.state?.effects).toEqual([]);
    f.local = [file("n.md", "later edit")];
    expect((await f.run()).status).toBe("synced");
    expect(f.get("n.md")).toBe("later edit");
  });

  describe.each(["older", "interrupted"])("an %s write whose change GitHub already has", origin => {
    it.each([
      { change: "edit", next: "same edit", on: "desktop" },
      { change: "deletion", next: null, on: "desktop" },
      { change: "edit", next: "same edit", on: "tablet" },
      { change: "deletion", next: null, on: "tablet" },
      { change: "edit", next: "same edit", on: "desktop with manual pulls" },
      { change: "deletion", next: null, on: "desktop with manual pulls" },
    ])("settles an approved $change without publishing ($on)", async ({ next, on }) => {
      const setUp = (f: Fixture) => on === "tablet" ? f.tablet()
        : Object.assign(f.ports.vault, { buffered: true, durableWrites: on === "desktop" });
      let f = new Fixture();
      f.ports.vault.buffered = true;
      await f.setRemote("n.md", "first");
      if (origin === "older") expect((await f.run()).status).toBe("synced");
      else {
        setUp(f);
        const replace = f.ports.vault.replace;
        f.ports.vault.replace = async (...args) => { await replace(...args); throw Error("crash"); };
        await expect(f.run()).rejects.toThrow("crash");
        expect(f.state?.pending?.kind).toBe("local");
      }
      // Only what is on disk, in the journal and on GitHub survives a restart.
      const restart = () => {
        const { local, remote, blobs, history, state } = f;
        f = Object.assign(new Fixture(), { local, remote, blobs, history, state: structuredClone(state) });
        setUp(f);
      };
      restart();
      f.local = next === null ? [] : [file("n.md", next)];
      await f.setRemote("n.md", next);

      const { approvals, status } = await f.run();
      expect(status).toBe("approval");
      expect(approvals).toEqual([expect.objectContaining({ direction: "rollback", paths: ["n.md"] })]);

      // Stop right after the approval is saved. It must not be asked again.
      const save = f.ports.store.save;
      f.ports.store.save = async state => { await save(state); throw Error("stopped"); };
      await expect(f.run({ approvals })).rejects.toThrow("stopped");
      const current = next === null ? null : await blobSha(bytes(next));
      const asks = on === "desktop with manual pulls";
      expect(f.state?.effects).toEqual(asks ? [{ path: "n.md", current }] : []);
      restart();
      expect((await f.run()).status).toBe("synced");
      expect(f.commits.size).toBe(0);
      expect(f.get("n.md")).toBe(next ?? undefined);

      restart();
      f.local = [file("n.md", "later edit")];
      const later = await f.run();
      if (!asks) {
        expect(later.status).toBe("synced");
        expect(f.get("n.md")).toBe("later edit");
      } else {
        // It neither flushes nor names its runs, so it keeps asking.
        expect(later.approvals[0]?.direction).toBe("rollback");
        expect(f.get("n.md")).toBe(next ?? undefined);
      }
    });
  });

  it("still requires rollback approval on non-durableWrites buffered vaults (Android, after a restart)", async () => {
    const f = new Fixture().tablet();
    await f.setRemote("n.md", "first");
    expect((await f.run()).status).toBe("synced");
    f.restart();
    f.local = [file("n.md", "owner edit")];
    const edited = await f.run();
    expect(edited.status).toBe("approval");
    expect(edited.approvals[0]?.direction).toBe("rollback");
    f.local = [];
    const deleted = await f.run();
    expect(deleted.status).toBe("approval");
    expect(deleted.approvals[0]?.direction).toBe("rollback");
  });

  it("still requires rollback approval after manual placement on durableWrites vaults", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.setRemote("n.md", "offered");
    const sha = await blobSha(bytes("offered"));
    f.state = { tracked: [], notePlacements: [["n.md", sha, sha]] };
    f.local = [file("n.md", "offered")];
    expect((await f.run()).status).toBe("synced");
    f.local = [file("n.md", "changed")];
    const outcome = await f.run();
    expect(outcome.status).toBe("approval");
    expect(outcome.approvals[0]?.direction).toBe("rollback");
  });
});

describe("quarantine rescue ReplaceOutcome", () => {
  it("archives, saves state before releasing quarantine, writes conflict copy, and pushes it on update", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    await f.setRemote("n.md", "remote v2");

    const order: string[] = [];
    const rescuedBytes = bytes("pre-swap local edit");
    const rescuedSha = await blobSha(rescuedBytes);
    const origSave = f.ports.store.save;
    const origReplace = f.ports.vault.replace;
    let injected = false;
    let savedHadRetained = false;
    let savedHadBackup = false;
    let savedClearedPending = false;
    let released = false;

    f.ports.store.save = async state => {
      if (released === false && state.retained?.some(r => r.path === "n.md" && r.sha === rescuedSha)) {
        order.push("save-retained");
        savedHadRetained = true;
        savedHadBackup = !!state.backups?.some(b => b.path === "n.md" && b.sha === rescuedSha && b.source === "Pre-swap edit");
        savedClearedPending = !state.pending;
      }
      await origSave(state);
    };
    f.ports.vault.replace = async (path, expected, next) => {
      if (!injected && path === "n.md" && expected !== null && next !== null) {
        injected = true;
        await origReplace(path, expected, next);
        return {
          landed: true,
          rescued: rescuedBytes,
          releaseQuarantine: async () => {
            order.push("release");
            released = true;
          },
        };
      }
      return origReplace(path, expected, next);
    };

    const result = await f.run();
    expect(result.status).toBe("synced");
    expect(released).toBe(true);
    expect(savedHadRetained).toBe(true);
    expect(savedHadBackup).toBe(true);
    expect(savedClearedPending).toBe(true);
    expect(order.indexOf("save-retained")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("save-retained")).toBeLessThan(order.indexOf("release"));
    expect(f.get("n.md")).toBe("remote v2");
    expect(f.get(copy)).toBe("pre-swap local edit");
    expect(f.local).toContainEqual(file("n.md", "remote v2"));
    expect(f.local).toContainEqual(file(copy, "pre-swap local edit"));
    expect(result.conflicts).toContainEqual({ path: "n.md", copy });
    expect(f.state?.retained ?? []).toEqual([]);
    f.local = [file("n.md", "remote v2")];
    expect((await f.run()).status).toBe("synced");
    expect(f.get(copy)).toBeUndefined();
    expect(f.state?.backups).toContainEqual(expect.objectContaining({ path: "n.md", sha: rescuedSha, source: "Pre-swap edit" }));
  });

  it("keeps deletion at path and rescues pre-move edit into a pushed conflict copy", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    await f.setRemote("n.md", null);

    const rescuedBytes = bytes("pre-delete local edit");
    const origReplace = f.ports.vault.replace;
    let released = false;
    let injected = false;
    f.ports.vault.replace = async (path, expected, next) => {
      if (!injected && path === "n.md" && expected !== null && next === null) {
        injected = true;
        await origReplace(path, expected, next);
        return {
          landed: true,
          rescued: rescuedBytes,
          releaseQuarantine: async () => { released = true; },
        };
      }
      return origReplace(path, expected, next);
    };

    const result = await f.run();
    expect(result.status).toBe("synced");
    expect(released).toBe(true);
    expect(f.get("n.md")).toBeUndefined();
    expect(f.local.some(e => e.path === "n.md")).toBe(false);
    expect(f.get(copy)).toBe("pre-delete local edit");
    expect(f.local).toContainEqual(file(copy, "pre-delete local edit"));
    expect(result.conflicts).toContainEqual({ path: "n.md", copy });
    expect(f.state?.retained ?? []).toEqual([]);
  });

  it("rescues zero-byte pre-swap edits cleanly", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    await f.setRemote("n.md", "remote v2");

    const origReplace = f.ports.vault.replace;
    let injected = false;
    f.ports.vault.replace = async (path, expected, next) => {
      if (!injected && path === "n.md" && expected !== null && next !== null) {
        injected = true;
        await origReplace(path, expected, next);
        return { landed: true, rescued: new Uint8Array(0) };
      }
      return origReplace(path, expected, next);
    };

    const result = await f.run();
    expect(result.status).toBe("synced");
    expect(f.get("n.md")).toBe("remote v2");
    expect(f.get(copy)).toBe("");
    const emptySha = await blobSha(new Uint8Array(0));
    expect(f.state?.backups).toContainEqual(expect.objectContaining({ path: "n.md", sha: emptySha, source: "Pre-swap edit" }));
  });

  it("never releases quarantine when store.save fails", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    await f.setRemote("n.md", "remote v2");

    const origSave = f.ports.store.save;
    const origReplace = f.ports.vault.replace;
    let failNextSave = false;
    let released = false;
    f.ports.store.save = async state => {
      if (failNextSave) {
        failNextSave = false;
        throw new Error("disk full");
      }
      await origSave(state);
    };
    f.ports.vault.replace = async (path, expected, next) => {
      if (path === "n.md" && expected !== null && next !== null) {
        await origReplace(path, expected, next);
        failNextSave = true;
        return {
          landed: true,
          rescued: bytes("pre-swap edit"),
          releaseQuarantine: async () => { released = true; },
        };
      }
      return origReplace(path, expected, next);
    };

    await expect(f.run()).rejects.toThrow("disk full");
    expect(released).toBe(false);
  });

  it("completes rescue when releaseQuarantine throws after durable save", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    await f.setRemote("n.md", "remote v2");

    const origReplace = f.ports.vault.replace;
    let injected = false;
    f.ports.vault.replace = async (path, expected, next) => {
      if (!injected && path === "n.md" && expected !== null && next !== null) {
        injected = true;
        await origReplace(path, expected, next);
        return {
          landed: true,
          rescued: bytes("saved anyway"),
          releaseQuarantine: async () => { throw new Error("quarantine close failed"); },
        };
      }
      return origReplace(path, expected, next);
    };

    const result = await f.run();
    expect(result.status).toBe("synced");
    expect(f.get("n.md")).toBe("remote v2");
    expect(f.get(copy)).toBe("saved anyway");
  });

  it("recovers rescued edit via restore() after crash between durable save and conflict copy write", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    await f.setRemote("n.md", "remote v2");

    const origReplace = f.ports.vault.replace;
    let released = false;
    let crashCopy = true;
    f.ports.vault.replace = async (path, expected, next) => {
      if (path === "n.md" && expected !== null && next !== null) {
        await origReplace(path, expected, next);
        return {
          landed: true,
          rescued: bytes("survives crash"),
          releaseQuarantine: async () => { released = true; },
        };
      }
      if (crashCopy && path === copy) {
        crashCopy = false;
        throw new Error("crash writing copy");
      }
      return origReplace(path, expected, next);
    };

    await expect(f.run()).rejects.toThrow("crash writing copy");
    expect(released).toBe(true);
    expect(f.state?.retained).toHaveLength(1);
    const second = await f.run();
    expect(second.status).toBe("synced");
    expect(f.get(copy)).toBe("survives crash");
    expect(f.local).toContainEqual(file(copy, "survives crash"));
    expect(f.state?.retained ?? []).toEqual([]);
  });

  it("recovers the displaced edit through the journaled quarantine when the conflict copy vanishes too", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    await f.setRemote("n.md", "remote");
    f.local = [file("n.md", "local")];

    const late = { rescued: bytes("late"), releaseQuarantine: async () => { released = true; } };
    let released = false, held = false;
    f.ports.vault.quarantine = async action => action.expected ? "held-here" : undefined;
    f.ports.vault.rescue = async (quarantine, action) => {
      expect([quarantine, action.path]).toEqual(["held-here", "n.md"]);
      expect(released).toBe(false);
      return held ? late : null;
    };
    const replace = f.ports.vault.replace;
    f.ports.vault.replace = async (path, expected, next, quarantine) => {
      expect(quarantine).toBe(expected ? "held-here" : undefined);
      if (!expected || held) return replace(path, expected, next);
      expect(f.state?.pending).toMatchObject({ quarantine: "held-here" });
      held = await replace(path, expected, next) === true;
      f.local = f.local.filter(e => e.path !== copy);
      return { landed: true, ...late };
    };

    expect((await f.run()).status).toBe("synced");
    expect(released).toBe(true);
    expect(f.get("n.md")).toBe("remote");
    const copies = f.local.filter(e => e.path !== "n.md").map(e => e.kind === "file" && new TextDecoder().decode(e.bytes));
    expect(copies.sort()).toEqual(["late", "local"]);
  });

  it("calls releaseQuarantine after store.save even when rescued is absent", async () => {
    const f = new Fixture();
    f.ports.vault.buffered = true;
    f.ports.vault.durableWrites = true;
    await f.seed("base");
    await f.setRemote("n.md", "remote v2");

    const order: string[] = [];
    const origSave = f.ports.store.save;
    const origReplace = f.ports.vault.replace;
    let replaceDone = false;
    f.ports.store.save = async state => {
      if (replaceDone) order.push("save");
      await origSave(state);
    };
    f.ports.vault.replace = async (path, expected, next) => {
      if (path === "n.md" && expected !== null && next !== null) {
        await origReplace(path, expected, next);
        replaceDone = true;
        return {
          landed: true,
          releaseQuarantine: async () => { order.push("release"); },
        };
      }
      return origReplace(path, expected, next);
    };

    expect((await f.run()).status).toBe("synced");
    expect(order.slice(0, 2)).toEqual(["save", "release"]);
  });
});

describe("engine performance and correctness helpers", () => {
  it("compares tracked arrays structurally without relying on order or JSON serialization", () => {
    const a = { path: "a.md", base: "aaa", localSha: "bbb", uncertain: ["ccc", "ddd"] };
    const aReordered = { uncertain: ["ccc", "ddd"], localSha: "bbb", base: "aaa", path: "a.md" };
    const b = { path: "b.md", base: undefined, localSha: null };
    const bExplicit = { path: "b.md" as string, localSha: null };

    expect(sameTracked([], [])).toBe(true);
    expect(sameTracked([a, b], [bExplicit, aReordered])).toBe(true);
    expect(sameTracked([{ path: "x.md", base: undefined }], [{ path: "x.md" }])).toBe(true);

    // Length, path, and duplicate differences.
    expect(sameTracked([a], [a, b])).toBe(false);
    expect(sameTracked([a], [{ ...a, path: "other.md" }])).toBe(false);
    expect(sameTracked([a, a], [a, b])).toBe(false);
    expect(sameTracked([a, b], [a, a])).toBe(false);

    // base differences: undefined vs null vs SHA.
    expect(sameTracked([{ path: "x.md" }], [{ path: "x.md", base: null }])).toBe(false);
    expect(sameTracked([{ path: "x.md", base: null }], [{ path: "x.md", base: "aaa" }])).toBe(false);
    expect(sameTracked([{ path: "x.md", base: "aaa" }], [{ path: "x.md", base: "bbb" }])).toBe(false);

    // localSha differences: undefined vs null vs SHA.
    expect(sameTracked([{ path: "x.md" }], [{ path: "x.md", localSha: null }])).toBe(false);
    expect(sameTracked([{ path: "x.md", localSha: null }], [{ path: "x.md", localSha: "aaa" }])).toBe(false);
    expect(sameTracked([{ path: "x.md", localSha: "aaa" }], [{ path: "x.md", localSha: "bbb" }])).toBe(false);

    // uncertain differences: undefined vs [], values, length, order.
    expect(sameTracked([{ path: "x.md" }], [{ path: "x.md", uncertain: [] }])).toBe(false);
    expect(sameTracked([a], [{ ...a, uncertain: ["ccc", "eee"] }])).toBe(false);
    expect(sameTracked([a], [{ ...a, uncertain: ["ccc"] }])).toBe(false);
    expect(sameTracked([a], [{ ...a, uncertain: ["ddd", "ccc"] }])).toBe(false);
  });

  it("reuses localHashes in plan() and avoids double-hashing in reconcile()", async () => {
    const aBytes = bytes("alpha");
    const bBytes = bytes("beta");
    const aSha = await blobSha(aBytes);
    const bSha = await blobSha(bBytes);
    const baseSnapshot: Snapshot = {
      ...options,
      pathKey: path => path,
      local: [file("a.md", "alpha"), file("b.md", "beta")],
      tracked: [{ path: "a.md", base: aSha }, { path: "b.md", base: bSha }],
      remote: {
        head: "h1",
        entries: [{ kind: "file", path: "a.md", sha: aSha }, { kind: "file", path: "b.md", sha: bSha }],
      },
      blobs: new Map([[aSha, aBytes], [bSha, bBytes]]),
    };

    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const full = await plan({ ...baseSnapshot, localHashes: new Map([["a.md", aSha], ["b.md", bSha]]) });
      expect(digest).toHaveBeenCalledTimes(0);
      expect(full.local).toEqual([]);
      expect(full.remote).toEqual([]);
      expect(full.initial).toEqual([{ path: "a.md", base: aSha }, { path: "b.md", base: bSha }]);

      digest.mockClear();
      await plan({ ...baseSnapshot, localHashes: new Map([["a.md", aSha]]) });
      expect(digest).toHaveBeenCalledTimes(1);

      digest.mockClear();
      await plan(baseSnapshot);
      expect(digest).toHaveBeenCalledTimes(2);

      const f = new Fixture();
      f.local = [file("a.md", "alpha"), file("b.md", "beta")];
      await f.setRemote("a.md", "alpha");
      await f.setRemote("b.md", "beta");
      await f.run();
      digest.mockClear();
      expect((await f.run()).status).toBe("synced");
      expect(digest).toHaveBeenCalledTimes(2);
    } finally {
      digest.mockRestore();
    }
  });

  it("uses vault.holds in covered() instead of extra full scans and falls back when absent", async () => {
    const setupConflict = async () => {
      const f = new Fixture();
      await f.seed();
      f.local = [file("n.md", "mine")];
      await f.setRemote("n.md", "theirs");
      return f;
    };

    const withHolds = await setupConflict();
    const scanWithHolds = vi.spyOn(withHolds.ports.vault, "scan");
    const holdsSpy = vi.fn(async (path: string, expected: Uint8Array) =>
      withHolds.local.some(e => e.path === path && e.kind === "file" &&
        e.bytes.length === expected.length && e.bytes.every((byte, i) => byte === expected[i])));
    withHolds.ports.vault.holds = holdsSpy;

    expect((await withHolds.run()).status).toBe("synced");
    expect(withHolds.get("n.md")).toBe("theirs");
    expect(withHolds.get(copy)).toBe("mine");
    expect(holdsSpy).toHaveBeenCalledTimes(2);
    expect(holdsSpy).toHaveBeenNthCalledWith(1, copy, bytes("mine"));
    expect(holdsSpy).toHaveBeenNthCalledWith(2, copy, bytes("mine"));

    const withoutHolds = await setupConflict();
    const scanWithoutHolds = vi.spyOn(withoutHolds.ports.vault, "scan");
    expect((await withoutHolds.run()).status).toBe("synced");
    expect(withoutHolds.get("n.md")).toBe("theirs");
    expect(withoutHolds.get(copy)).toBe("mine");
    expect(scanWithoutHolds.mock.calls.length).toBe(scanWithHolds.mock.calls.length + 2);
  });

  it.each(["pre-replace", "post-replace"] as const)(
    "replans or recovers safely when vault.holds returns false (%s)", async phase => {
      const f = new Fixture();
      await f.seed();
      f.local = [file("n.md", "mine")];
      await f.setRemote("n.md", "theirs");

      let injected = false;
      f.ports.vault.holds = async (path, expected) => {
        if (!injected && path === copy) {
          if (phase === "pre-replace") {
            injected = true;
            f.local = f.local.map(e => e.path === copy ? file(copy, "edited copy") : e);
            return false;
          }
          if (f.local.some(e => e.path === "n.md" && e.kind === "file" &&
              new TextDecoder().decode(e.bytes) === "theirs")) {
            injected = true;
            f.local = f.local.filter(e => e.path !== copy);
            return false;
          }
        }
        return f.local.some(e => e.path === path && e.kind === "file" &&
          e.bytes.length === expected.length && e.bytes.every((byte, i) => byte === expected[i]));
      };

      const result = await f.run();
      expect(injected).toBe(true);
      expect(result.status).toBe("synced");
      expect(f.get("n.md")).toBe("theirs");
      if (phase === "pre-replace") {
        expect(f.get(copy)).toBe("edited copy");
        expect(f.get(copy.replace(".md", " 2.md"))).toBe("mine");
      } else {
        const copies = f.local.filter(e => e.path !== "n.md").map(e =>
          e.kind === "file" ? new TextDecoder().decode(e.bytes) : "");
        expect(copies).toContain("mine");
      }
    },
  );
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

describe("bounded parallel blob downloads", () => {
  it("fetches distinct remote blobs with max 5 in flight and writes all files accurately", async () => {
    const f = new Fixture();
    const total = 12;
    const expected = new Map<string, string>();
    for (let i = 0; i < total; i++) {
      const path = `note-${i.toString().padStart(2, "0")}.md`;
      const content = `remote-content-${i}`;
      await f.setRemote(path, content);
      expected.set(path, content);
    }

    const origBlob = f.ports.git.blob;
    const fetched: string[] = [];
    const waiting: ReturnType<typeof deferred>[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;

    f.ports.git.blob = async sha => {
      fetched.push(sha);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      started++;
      const gate = deferred();
      waiting.push(gate);
      if (waiting.length === 5 || started === total) {
        const batch = waiting.splice(0);
        for (const item of batch.reverse()) item.resolve();
      }
      try {
        await gate.promise;
        return await origBlob(sha);
      } finally {
        inFlight--;
      }
    };

    try {
      expect((await f.run()).status).toBe("synced");
    } finally {
      for (const item of waiting.splice(0)) item.resolve();
    }

    expect(maxInFlight).toBe(5);
    expect(fetched).toHaveLength(total);
    expect(new Set(fetched).size).toBe(total);
    for (const [path, content] of expected) {
      expect(f.local).toContainEqual(file(path, content));
    }
  });

  it("deduplicates remote, locally present, and shared merge-base blob fetches", async () => {
    const f = new Fixture();
    const sharedBase = "line-a\nline-b\nline-c";
    const baseSha = await blobSha(bytes(sharedBase));
    const sharedRemote = "shared remote body";
    const sharedRemoteSha = await blobSha(bytes(sharedRemote));
    const localContent = "already on device";
    const localSha = await blobSha(bytes(localContent));

    f.blobs.set(baseSha, bytes(sharedBase));
    f.state = {
      tracked: [
        { path: "m1.md", base: baseSha },
        { path: "m2.md", base: baseSha },
      ],
    };
    f.local = [
      file("local-only.md", localContent),
      file("m1.md", "local-1\nline-b\nline-c"),
      file("m2.md", "local-2\nline-b\nline-c"),
    ];
    await f.setRemote("dup1.md", sharedRemote);
    await f.setRemote("dup2.md", sharedRemote);
    await f.setRemote("copy-of-local.md", localContent);
    await f.setRemote("m1.md", "line-a\nline-b\nremote-1");
    await f.setRemote("m2.md", "line-a\nline-b\nremote-2");

    const fetched: string[] = [];
    const origBlob = f.ports.git.blob;
    f.ports.git.blob = async sha => {
      fetched.push(sha);
      return origBlob(sha);
    };

    expect((await f.run()).status).toBe("synced");

    const expectedRemote1 = await blobSha(bytes("line-a\nline-b\nremote-1"));
    const expectedRemote2 = await blobSha(bytes("line-a\nline-b\nremote-2"));
    expect(new Set(fetched).size).toBe(fetched.length);
    expect(fetched).not.toContain(localSha);
    expect(fetched.filter(s => s === sharedRemoteSha)).toHaveLength(1);
    expect(fetched.filter(s => s === baseSha)).toHaveLength(1);
    expect(fetched.sort()).toEqual([sharedRemoteSha, baseSha, expectedRemote1, expectedRemote2].sort());
    expect(f.local).toContainEqual(file("m1.md", "local-1\nline-b\nremote-1"));
    expect(f.local).toContainEqual(file("m2.md", "local-2\nline-b\nremote-2"));
  });

  it("rejects on SHA mismatch after in-flight siblings settle, without writing or exceeding retry concurrency", async () => {
    const f = new Fixture();
    const total = 10;
    for (let i = 0; i < total; i++) {
      await f.setRemote(`p-${i}.md`, `payload-${i}`);
    }
    const corruptSha = await blobSha(bytes("payload-0"));
    f.blobs.set(corruptSha, bytes("tampered"));

    const origBlob = f.ports.git.blob;
    const firstBatch = new Map<string, ReturnType<typeof deferred>>();
    const retryWaiting: ReturnType<typeof deferred>[] = [];
    const batchFull = deferred();
    let mode: "fail" | "retry" = "fail";
    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    let retryStarted = 0;

    f.ports.git.blob = async sha => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = deferred();
      if (mode === "fail") {
        started++;
        firstBatch.set(sha, gate);
        if (firstBatch.size === 5) batchFull.resolve();
      } else {
        retryStarted++;
        retryWaiting.push(gate);
        if (retryWaiting.length === 5 || retryStarted === total) {
          const batch = retryWaiting.splice(0);
          for (const item of batch.reverse()) item.resolve();
        }
      }
      try {
        await gate.promise;
        return await origBlob(sha);
      } finally {
        inFlight--;
      }
    };

    let settled = false;
    let inFlightAtReject = -1;
    const attempt = f.run().then(
      () => {
        settled = true;
        return null;
      },
      err => {
        settled = true;
        inFlightAtReject = inFlight;
        return err as unknown;
      },
    );

    try {
      await batchFull.promise;
      expect(inFlight).toBe(5);
      // Release only the corrupt blob; the 4 siblings stay in flight.
      const corruptGate = firstBatch.get(corruptSha);
      expect(corruptGate).toBeDefined();
      corruptGate!.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(inFlight).toBe(4);

      for (const [sha, gate] of firstBatch) {
        if (sha !== corruptSha) gate.resolve();
      }
      const error = await attempt;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("Git blob SHA mismatch");
      expect(inFlightAtReject).toBe(0);
      expect(inFlight).toBe(0);
      expect(started).toBe(5);
      expect(f.writes).toBe(0);

      // Immediate retry after repairing the blob must stay bounded to 5 in flight.
      f.blobs.set(corruptSha, bytes("payload-0"));
      mode = "retry";
      expect((await f.run()).status).toBe("synced");
      expect(maxInFlight).toBe(5);
      for (let i = 0; i < total; i++) {
        expect(f.local).toContainEqual(file(`p-${i}.md`, `payload-${i}`));
      }
    } finally {
      for (const gate of firstBatch.values()) gate.resolve();
      for (const item of retryWaiting.splice(0)) item.resolve();
    }
  });

  it("runBounded waits for all in-flight failures to settle and rethrows the first error", async () => {
    const items = [0, 1, 2, 3, 4, 5, 6];
    const gates = items.map(() => deferred());
    const started: number[] = [];
    const batchFull = deferred();
    const firstErr = new Error("first failure");
    const secondErr = new Error("second failure");
    let inFlight = 0;
    let settled = false;
    let inFlightAtReject = -1;

    const task = runBounded(items, 3, async item => {
      started.push(item);
      inFlight++;
      if (started.length === 3) batchFull.resolve();
      try {
        await gates[item]!.promise;
        if (item === 0) throw firstErr;
        if (item === 1) throw secondErr;
      } finally {
        inFlight--;
      }
    }).then(
      () => {
        settled = true;
        return null;
      },
      err => {
        settled = true;
        inFlightAtReject = inFlight;
        return err as unknown;
      },
    );

    try {
      await batchFull.promise;
      gates[0]!.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(inFlight).toBe(2);

      gates[1]!.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(inFlight).toBe(1);

      gates[2]!.resolve();
      const error = await task;
      expect(error).toBe(firstErr);
      expect(inFlightAtReject).toBe(0);
      expect(started).toEqual([0, 1, 2]);
    } finally {
      for (const gate of gates) gate.resolve();
    }
  });
});
