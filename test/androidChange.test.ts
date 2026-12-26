import * as fs from "node:fs/promises";
import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import { blobSha, type LocalAction } from "../src/engine";
import { isJournaledMacFolder } from "../src/sync/macDirectory";
import { Notes } from "../src/sync/vault";
import { AndroidHost } from "./androidHost";
import { Crashes } from "./crashes";
import { bytes, Fixture } from "./engineFixture";

const folder = ".forge-vault-sync-held";
const text = (value?: Uint8Array | void | null) => value ? new TextDecoder().decode(value) : value;
const removal = (path: string, expected: Uint8Array = bytes("base")): LocalAction =>
  ({ kind: "replace", path, expected, bytes: null, after: [] });

async function setup(path = "Dir/Note.md", value: Uint8Array | string = "base") {
  const device = new AndroidHost();
  for (let i = path.indexOf("/"); i > 0; i = path.indexOf("/", i + 1)) device.put(path.slice(0, i), null);
  device.put(path, value);
  const vault = device.open(), action = removal(path, device.bytes(path)!.slice());
  const place = (await vault.quarantine(action))!;
  const remove = () => vault.replace(path, action.expected, null, place);
  return { device, vault, action, path, place, remove };
}
const heldAs = async (place: string, value: Uint8Array | string, path = "Dir/Note.md") =>
  ({ place, path, sha: await blobSha(typeof value === "string" ? bytes(value) : value) });
async function landed(result: ReturnType<Awaited<ReturnType<typeof setup>>["remove"]>) {
  const outcome = await result;
  if (typeof outcome !== "object") throw new Error("Expected a move, got " + outcome);
  return outcome;
}
// Let a save run at one moment of the move.
function at(device: AndroidHost, when: "before" | "after", run: () => unknown) {
  device.hook = (moment, op) => {
    if (op !== "rename" || moment !== when) return;
    device.hook = null;
    return run();
  };
}

describe("Android note deletion", () => {
  it.each([["Note.md", "base"], ["Dir/Sub/Note.md", "base"], ["Dir/Image.png", Uint8Array.of(0, 255, 254, 10)],
    ["Bom.md", "\uFEFFtext"], ["Empty.md", ""]])("moves %s aside and removes it only after a restart", async (path, value) => {
    const { device, vault, place, remove, action } = await setup(path, value);
    expect(place).toMatch(/^\.forge-vault-sync-held\/\d+-[0-9a-f-]{36}\.held$/);
    expect(await device.adapter.stat(folder)).toMatchObject({ type: "folder" });
    expect(() => vault.preflight([action])).not.toThrow();
    const result = await landed(remove());
    expect(result.rescued).toBeUndefined();
    expect(device.visible()).toEqual([]);
    expect(device.bytes(place)).toEqual(action.expected);
    expect(result).toMatchObject({ landed: true, held: action.expected });
    expect(device.watching).toBe(0);
    const entry = await heldAs(place, action.expected!, path);
    expect(await vault.reclaim(entry)).toBe(false);
    expect(await device.notes().reclaim(entry)).toBe(false);
    expect(device.held()).toEqual([place]);
    expect(await device.open().reclaim(entry)).toBe(true);
    expect(device.held()).toEqual([]);
    expect(await device.notes().reclaim(entry)).toBe(true);
  });

  it("reuses one hidden folder that syncing never looks into", async () => {
    const { device, vault, remove, place } = await setup();
    await landed(remove());
    device.put("Other.md", "other");
    const next = (await vault.quarantine(removal("Other.md", bytes("other"))))!;
    expect(next).not.toBe(place);
    await landed(vault.replace("Other.md", bytes("other"), null, next));
    expect(device.ops.filter(op => op.startsWith("mkdir"))).toEqual(["mkdir " + folder]);
    const scan = await vault.scan();
    expect(scan).toContainEqual({ path: folder, kind: "unmanaged" });
    expect(scan.filter(e => e.path.startsWith(folder + "/"))).toEqual([]);
    expect((await vault.inventory()).filter(e => e.path.startsWith("."))).toEqual([]);
    expect(await vault.staged(place, 4)).toBe(false);
    expect(await vault.staged(folder, 0)).toBe(false);
  });

  it("stops before anything moves if the hidden folder cannot be made", async () => {
    const device = new AndroidHost();
    device.put("Note.md", "base");
    device.put(folder, "a file");
    await expect(device.open().quarantine(removal("Note.md"))).rejects.toThrow("hidden folder " + folder);
    device.drop(folder);
    device.put(folder.toUpperCase(), null);
    await expect(device.open().quarantine(removal("Note.md"))).rejects.toThrow("hidden folder " + folder);
    expect(device.text("Note.md")).toBe("base");
    expect(device.ops).toEqual([]);
  });

  it.each([["file", (d: AndroidHost, place: string) => d.drop(place)], ["folder", (d: AndroidHost) => d.drop(folder)]])(
    "goes on looking for a missing held %s until Obsidian restarts and no longer lists it", async (_, lose) => {
      const { device, remove, place } = await setup();
      await landed(remove());
      const entry = await heldAs(place, "base"), list = device.host.getAllLoadedFiles;
      lose(device, place);
      expect(await device.notes().reclaim(entry)).toBe(false);
      const vault = device.open();
      device.host.getAllLoadedFiles = () => [{ path: place }];
      expect(await vault.reclaim(entry)).toBe(false);
      device.host.getAllLoadedFiles = list;
      expect(await vault.reclaim(entry)).toBe(true);
    });

  describe("and Obsidian's own saves", () => {
    it("rescues a save already queued before the move", async () => {
      const { device, remove, place } = await setup();
      let done!: () => void;
      const check = device.adapter.readBinary;
      // The save starts after the note was checked, so the move waits for it.
      device.adapter.readBinary = async path => {
        const data = await check(path);
        device.adapter.readBinary = check;
        void device.save(path, "typed", new Promise<void>(resolve => { done = resolve; }));
        setTimeout(() => done(), 20);
        return data;
      };
      const result = await landed(remove());
      expect(text(result.rescued)).toBe("typed");
      expect(device.text(place)).toBe("typed");
    });

    it.each(["before", "after"] as const)("keeps a save queued during the move as a new note (%s)", async when => {
      const { device, remove, place, path, vault } = await setup();
      let save!: Promise<void>;
      at(device, when, () => { save = device.save(path, "typed"); });
      const result = await landed(remove());
      await save;
      expect(result.rescued).toBeUndefined();
      expect(device.text(place)).toBe("base");
      expect(device.text(path)).toBe("typed");
      expect(await vault.scan()).toContainEqual({ path, kind: "file", bytes: bytes("typed") });
    });

    it("never removes a held note that a slow save still has open", async () => {
      const { device, remove, place } = await setup();
      device.serial = false;
      let done!: () => void, save!: Promise<void>;
      at(device, "before", () => { save = device.save("Dir/Note.md", "typed", new Promise<void>(resolve => { done = resolve; })); });
      const result = await landed(remove());
      expect(text(result.rescued)).toBe("t");
      // Every read so far agrees, yet the save is not finished.
      expect(await device.notes().reclaim(await heldAs(place, "t"))).toBe(false);
      done();
      await save;
      const reclaimed = await device.notes().reclaim(await heldAs(place, "t"));
      expect(text(reclaimed as Uint8Array)).toBe("typed");
      expect(device.text(place)).toBe("typed");
    });

    it("waits for Obsidian to drop the note from its list", async () => {
      const { device, remove, vault } = await setup();
      device.lag = 120;
      await landed(remove());
      await expect(vault.scan()).resolves.toBeDefined();
    });

    it("keeps a note that Obsidian follows into the hidden folder while it is listed", async () => {
      const { device, remove, path, place } = await setup();
      device.follows = true;
      // A save takes the old name at any point after the move.
      at(device, "after", () => device.put(path, "new note"));
      await landed(remove());
      expect(device.text(path)).toBe("new note");
      expect(device.ops.filter(op => op.startsWith("rename"))).toEqual(["rename " + path]);
      await device.save(place, "typed");
      expect(text(await device.notes().reclaim(await heldAs(place, "base")) as Uint8Array)).toBe("typed");
      expect(device.text(place)).toBe("typed");
    });

    it("keeps a listed held note even after a restart", async () => {
      const { device, remove, place } = await setup();
      await landed(remove());
      const vault = device.open();
      device.host.getAllLoadedFiles = () => [{ path: place }];
      expect(await vault.reclaim(await heldAs(place, "base"))).toBe(false);
      expect(device.text(place)).toBe("base");
    });
  });

  it.each(["Dir/note.md", "dir/Note.md"])("leaves a note stored under another spelling alone (%s)", async stored => {
    const { device, vault, place } = await setup(stored);
    expect(await vault.replace("Dir/Note.md", bytes("base"), null, place)).toBe(false);
    expect(device.visible()).toEqual([stored]);
    expect(device.ops).toEqual(["mkdir " + folder]);
  });

  describe.each([["Dir/Note.md", "Dir/note.md"], ["Dir", "dir"]])("after the owner renames %s to %s", (from, to) => {
    it("moves nothing if that came before the move", async () => {
      const { device, remove } = await setup();
      const read = device.adapter.readBinary;
      device.adapter.readBinary = async path => { const data = await read(path); device.respell(from, to); return data; };
      expect(await remove()).toBe(false);
      expect(device.visible()).toEqual(["Dir/Note.md".replace(from, to)]);
      expect(device.ops).toEqual(["mkdir " + folder]);
      expect(device.watching).toBe(0);
    });

    it("returns the note if the move had already been asked for", async () => {
      const { device, remove } = await setup();
      at(device, "before", () => device.respell(from, to));
      expect(text((await landed(remove())).rescued)).toBe("base");
      expect(device.watching).toBe(0);
    });
  });

  it.each([["edited", (d: AndroidHost) => d.put("Dir/Note.md", "new!")], ["gone", (d: AndroidHost) => d.drop("Dir")],
    ["a folder", (d: AndroidHost) => { d.drop("Dir/Note.md"); d.put("Dir/Note.md", null); }],
    ["without its hidden folder", (d: AndroidHost) => d.drop(folder)]])("moves nothing if the note is %s", async (_, change) => {
    const { device, remove } = await setup();
    change(device);
    expect(await remove()).toBe(false);
    expect(device.ops).toEqual(["mkdir " + folder]);
  });

  describe("when something goes wrong", () => {
    it("leaves the deletion to the owner if the move is refused", async () => {
      const { device, remove, vault, path, action } = await setup();
      device.hook = () => { throw new Error("EACCES"); };
      expect(await remove()).toBe(false);
      expect(device.text(path)).toBe("base");
      expect(() => vault.preflight([action])).toThrow("Pending local removal of " + path);
      expect(() => device.open().preflight([action])).not.toThrow();
    });

    it("moves nothing if the note cannot be checked", async () => {
      const { device, remove, path } = await setup();
      const list = device.adapter.list;
      device.adapter.list = async () => { throw new Error("I/O"); };
      expect(await remove()).toBe(false);
      device.adapter.list = list;
      expect(device.text(path)).toBe("base");
    });

    it("does not settle on a held note that is still changing", async () => {
      const { device, remove, place } = await setup();
      const read = device.adapter.readBinary;
      device.adapter.readBinary = async path => path === place ? new ArrayBuffer(1) : read(path);
      await expect(remove()).rejects.toThrow(place);
    });

    it("trusts what it reads back over a move reported as failed", async () => {
      const { device, remove } = await setup();
      at(device, "after", () => { throw new Error("I/O"); });
      expect((await landed(remove())).rescued).toBeUndefined();
      expect(device.visible()).toEqual([]);
    });

    it("stops if a move reported as done left nothing to read back", async () => {
      const { device, remove, place } = await setup();
      at(device, "after", () => device.drop(place));
      await expect(remove()).rejects.toThrow(place);
    });

    it("stops and names the held note if it cannot be read back, then recovers", async () => {
      const { device, remove, place, action } = await setup();
      const read = device.adapter.readBinary;
      at(device, "before", () => device.put("Dir/Note.md", "typed"));
      device.adapter.readBinary = async path => {
        if (path === place) throw new Error("I/O");
        return read(path);
      };
      await expect(remove()).rejects.toThrow(place);
      await expect(device.open().rescue(place, action)).rejects.toThrow(place);
      device.adapter.readBinary = read;
      expect(text((await device.open().rescue(place, action))!.rescued)).toBe("typed");
    });

    it("puts back a folder that took the name", async () => {
      const { device, remove, place } = await setup();
      at(device, "before", () => {
        device.drop("Dir/Note.md");
        device.put("Dir/Note.md", null);
        device.put("Dir/Note.md/Inside.md", "inside");
      });
      expect(await remove()).toBe(false);
      expect(device.text("Dir/Note.md/Inside.md")).toBe("inside");
      expect(await device.adapter.stat(place)).toBeNull();
    });

    it("keeps that folder held while its name is taken, and finishes later", async () => {
      const { device, remove, place, action } = await setup();
      at(device, "before", () => {
        device.drop("Dir/Note.md");
        device.put("Dir/Note.md", null);
        device.put("Dir/Note.md/Inside.md", "inside");
        at(device, "after", () => device.put("Dir/Note.md", "newer"));
      });
      await expect(remove()).rejects.toThrow(place);
      await expect(device.open().rescue(place, action)).rejects.toThrow("Move anything now at Dir/Note.md aside");
      expect(device.text("Dir/Note.md")).toBe("newer");
      expect(device.text(place + "/Inside.md")).toBe("inside");
      device.drop("Dir/Note.md");
      expect(await device.open().rescue(place, action)).toEqual({});
      expect(device.text("Dir/Note.md/Inside.md")).toBe("inside");
    });

    it("keeps the held note if it changed or cannot be checked or removed", async () => {
      const { device, remove, place } = await setup();
      await landed(remove());
      const vault = device.open(), entry = await heldAs(place, "base");
      device.put(place, "other");
      expect(text(await vault.reclaim(entry) as Uint8Array)).toBe("other");
      expect(device.text(place)).toBe("other");
      device.put(place, "base");
      const read = device.adapter.readBinary;
      device.adapter.readBinary = async () => { throw new Error("I/O"); };
      await expect(vault.reclaim(entry)).rejects.toThrow(place);
      device.adapter.readBinary = read;
      device.hook = () => { throw new Error("EACCES"); };
      expect(await vault.reclaim(entry)).toBe(false);
      expect(device.text(place)).toBe("base");
      device.hook = null;
      const unlink = device.adapter.remove;
      device.adapter.remove = async () => {}; // reported as done, but still there
      expect(await vault.reclaim(entry)).toBe(false);
      device.adapter.remove = unlink;
      device.drop(place);
      device.put(place, null);
      await expect(vault.reclaim(entry)).rejects.toThrow(place);
    });
  });

  describe("recovery", () => {
    it("tells a cleared folder, an unused one, the note and an edit apart", async () => {
      const { device, vault, place, action } = await setup();
      const look = () => vault.rescue(place, action);
      expect(await look()).toEqual({});
      device.put(place, "base");
      expect(await look()).toEqual({ held: bytes("base") });
      for (const edit of ["typed", ""]) {
        device.put(place, edit);
        const found = (await look())!;
        expect([text(found.rescued), text(found.held)]).toEqual([edit, edit]);
        expect(device.text(place)).toBe(edit);
      }
      device.drop(folder);
      expect(await look()).toBeNull();
      device.put(folder, "a file");
      await expect(look()).rejects.toThrow(place);
    });

    it("never takes an unreadable folder for a cleared one", async () => {
      const { device, vault, place, action } = await setup();
      device.adapter.stat = async () => null;
      await expect(vault.rescue(place, action)).rejects.toThrow(place);
    });

    it.each(["/private/tmp/forge-sync-123e4567-e89b-12d3-a456-426614174000", "../Note.md", "Dir/Note.md", folder,
      folder + "/123e4567-e89b-12d3-a456-426614174000.held",
      folder + "/../Note.held", folder + "/1-123e4567-e89b-12d3-a456-426614174000.held/x", ".forge-vault-sync-123.part"])(
      "refuses the place %s", async place => {
        const { device, vault, path, action } = await setup();
        device.ops = [];
        await expect(vault.rescue(place, action)).rejects.toThrow("Invalid held note");
        await expect(vault.replace(path, action.expected, null, place)).rejects.toThrow("Invalid held note");
        await expect(vault.reclaim(await heldAs(place, "base"))).rejects.toThrow("Invalid held note");
        await expect(vault.replace(path, action.expected, null)).rejects.toThrow();
        expect(device.ops).toEqual([]);
        expect(device.text(path)).toBe("base");
      });

    it.each(["darwin", "linux", "win32"])("is never attempted for an Android place on %s", async platform => {
      const { device, place, action } = await setup();
      const open = vi.fn();
      const desktop = new Notes(device.host as never, { ...fs, open } as never, platform);
      await expect(async () => desktop.rescue(place, action)).rejects.toThrow("Invalid private Mac folder");
      await expect(desktop.reclaim(await heldAs(place, "base"))).rejects.toThrow("Invalid held note");
      expect(open).not.toHaveBeenCalled();
    });

    it("is refused as a Mac folder without needing a Mac home", async () => {
      const { place } = await setup();
      const home = vi.spyOn(os, "userInfo").mockReturnValue({ homedir: "C:\\Users\\runneradmin" } as never);
      try {
        expect(await isJournaledMacFolder(place)).toBe(false);
        // A plausible name is still checked against the real base.
        await expect(isJournaledMacFolder("/Users/me/Library/Application Support/forge-vault-sync/" +
          "forge-sync-0123456789abcdef-123e4567-e89b-42d3-a456-426614174000")).rejects.toThrow("Can't use the private Mac folder");
      } finally { home.mockRestore(); }
    });
  });

  it("changes nothing else about Android", async () => {
    const { vault, path } = await setup();
    const folderRemoval: LocalAction = { kind: "removeEmptyFolder", path: "Dir", expected: null, bytes: null, after: [] };
    expect(() => vault.preflight([removal(path), folderRemoval])).toThrow("Pending local removal of Dir. ");
    expect(() => vault.preflight([{ ...removal(path, Uint8Array.of(255)), bytes: bytes("new") }])).toThrow("Pending binary or BOM update");
    expect(await vault.quarantine({ ...removal(path), bytes: bytes("new") })).toBeUndefined();
    expect(vault.durableWrites).toBe(false);
  });
});

// The whole sync over the double, with the crash harness of rescue.test.ts.
class Tablet extends Crashes {
  f = new Fixture();
  host = new AndroidHost();
  race: (() => unknown) | null = null;
  constructor() {
    super();
    const { store } = this.f.ports, save = store.save;
    store.save = state => this.effect("save", () => save(state));
    this.host.wrap = (name, call) => this.effect(name, call);
  }
  async remote(path: string, value: Uint8Array | null) {
    await this.f.setRemote(path, null);
    if (value) this.f.remote.entries.push(await this.f.entry(path, value));
  }
  /** Obsidian keeps running between syncs unless it crashed. */
  sync(restart = this.dead) {
    this.f.ports.vault = restart ? this.host.open() : this.host.notes();
    return this.run(this.f.ports);
  }
  /** Nothing takes effect after a stop, even where the plugin handles the error. */
  async crash() {
    await this.sync().catch(() => {});
    expect(this.dead).toBe(true);
  }
  copies() { return this.host.visible().filter(path => path.includes("(conflict")); }
}

interface Scenario { path?: string; base?: Uint8Array; edit?: Uint8Array; when?: "before" | "after"; updates?: true }
const scenarios: Record<string, Scenario> = {
  "no edit": {},
  "an edit just before the move": { edit: bytes("typed") },
  "a note emptied just before the move": { edit: bytes("") },
  "a nested note edited just before the move": { path: "Dir/Sub/Note.md", edit: bytes("typed") },
  "a binary note": { path: "Dir/Image.png", base: Uint8Array.of(0, 255, 1) },
  "a binary note changed just before the move": { path: "Dir/Image.png", base: Uint8Array.of(0, 255, 1), edit: Uint8Array.of(0, 255, 2) },
  "a save just after the move": { edit: bytes("typed"), when: "after" },
  "updates in the same sync": { edit: bytes("typed"), updates: true },
};

describe.each(Object.entries(scenarios))("Android deletion with %s", (_, { path = "Note.md", base = bytes("base"), edit, when = "before", updates }) => {
  const begin = async (stopAt = -1) => {
    const tablet = new Tablet();
    await tablet.remote(path, base);
    await tablet.remote("A.md", bytes("a"));
    await tablet.remote("Z.md", bytes("z"));
    await tablet.sync();
    await tablet.remote(path, null);
    if (updates) {
      await tablet.remote("A.md", bytes("a2"));
      await tablet.remote("Z.md", null);
      await tablet.remote("New.md", bytes("new"));
    }
    if (edit) tablet.race = () => tablet.host.put(path, edit);
    tablet.host.hook = (moment, op, at) => {
      if (op !== "rename" || at !== path || moment !== when) return;
      tablet.race?.();
      tablet.race = null;
    };
    tablet.armed = true;
    tablet.stopAt = stopAt;
    return tablet;
  };
  const check = async (tablet: Tablet, at: string) => {
    await settled(tablet, at);
    expect((await tablet.sync(true)).status, at).toBe("synced");
    expect([tablet.host.held(), tablet.f.state?.held ?? []], at).toEqual([[], []]);
    expect((await tablet.sync()).status, at).toBe("synced");
  };
  const settled = async (tablet: Tablet, at: string) => {
    expect((await tablet.sync()).status, at).toBe("synced");
    const { host, f } = tablet;
    const all = host.visible().map(p => Buffer.from(host.bytes(p)!).toString("hex"));
    if (edit && !tablet.race) expect(all, at).toContain(Buffer.from(edit).toString("hex"));
    for (const copy of tablet.copies()) expect(tablet.reported.map(c => c.copy), at).toContain(copy);
    // Both sides agree, so an edit reached GitHub too.
    const there = f.remote.entries.map(e => e.path).sort();
    expect(there, at).toEqual(host.visible());
    for (const e of f.remote.entries) expect(e.kind === "file" && e.sha, at).toBe(await blobSha(host.bytes(e.path)!));
    if (updates) expect([host.text("A.md"), host.text("Z.md"), host.text("New.md")], at).toEqual(["a2", undefined, "new"]);
    expect(tablet.losses, at).toEqual([]);
    expect(f.state?.pending, at).toBeUndefined();
    expect(f.state?.retained ?? [], at).toEqual([]);
    expect(f.state?.reports ?? [], at).toEqual([]);
    expect(host.held().sort(), at).toEqual((f.state?.held ?? []).map(h => h.place).sort());
    expect(f.state?.backups?.map(b => Buffer.from(b.bytes).toString("hex")), at).toContain(Buffer.from(base).toString("hex"));
  };

  it("finishes without a crash", async () => {
    const tablet = await begin();
    await settled(tablet, "no stop");
    if (when === "before") expect(tablet.host.held()).toHaveLength(updates ? 2 : 1);
    await check(tablet, "restarted");
    expect(tablet.copies()).toHaveLength(edit && when === "before" ? 1 : 0);
    expect(tablet.host.bytes(path)).toEqual(when === "after" ? edit : undefined);
  });

  it("survives a stop at every save and vault change, and again during recovery", async () => {
    const probe = await begin();
    await probe.sync();
    expect(probe.trace).toContain("after rename " + path);
    for (let i = 0; i < probe.trace.length; i++) {
      const tablet = await begin(i);
      await tablet.crash();
      await check(tablet, `${i} ${probe.trace[i]}`);
    }
    const cut = probe.trace.indexOf("after rename " + path);
    const recovery = await begin(cut);
    await recovery.crash();
    const from = recovery.trace.length;
    await recovery.sync();
    const steps = recovery.trace.slice(from);
    for (let i = 0; i < steps.length; i++) {
      const tablet = await begin(cut);
      await tablet.crash();
      tablet.stopAt = from + i;
      await tablet.crash();
      await check(tablet, `recovery ${i} ${steps[i]}`);
    }
  });
});

describe("a whole Android sync", () => {
  const begin = async () => {
    const tablet = new Tablet();
    await tablet.remote("Note.md", bytes("base"));
    await tablet.sync();
    await tablet.remote("Note.md", null);
    return tablet;
  };

  // A save that opened the note before the move and is still writing.
  const slow = async () => {
    const tablet = await begin(), { host } = tablet;
    host.serial = false;
    let done!: () => void, save!: Promise<void>;
    at(host, "before", () => { save = host.save("Note.md", "typed", new Promise<void>(resolve => { done = resolve; })); });
    expect((await tablet.sync()).status).toBe("synced");
    expect(tablet.copies().map(path => host.text(path))).toEqual(["t"]);
    return { tablet, host, finish: async () => { done(); await save; } };
  };
  const bothKept = (tablet: Tablet) => {
    expect(tablet.copies().map(path => tablet.host.text(path)).sort()).toEqual(["t", "typed"]);
    expect(new Set(tablet.reported.map(c => c.copy))).toEqual(new Set(tablet.copies()));
  };

  it("keeps a slow save that finishes long after the deletion", async () => {
    const { tablet, finish } = await slow();
    expect((await tablet.sync()).status).toBe("synced");
    await finish();
    expect((await tablet.sync()).status).toBe("synced");
    bothKept(tablet);
    expect((await tablet.sync(true)).status).toBe("synced");
    expect([tablet.host.held(), tablet.f.state?.held]).toEqual([[], []]);
    bothKept(tablet);
  });

  it("keeps a slow save through a failed look, a failed journal save and a stop anywhere", async () => {
    const probe = await slow();
    await probe.finish();
    probe.tablet.armed = true;
    await probe.tablet.sync(true);
    expect(probe.tablet.trace.length).toBeGreaterThan(6);
    for (let i = 0; i < probe.tablet.trace.length; i++) {
      const { tablet, host, finish } = await slow();
      await finish();
      const { store } = tablet.f.ports, { save } = store, read = host.adapter.readBinary;
      host.adapter.readBinary = async path => { if (path.endsWith(".held")) throw new Error("I/O"); return read(path); };
      await expect(tablet.sync()).rejects.toThrow("may be held in this vault");
      host.adapter.readBinary = read;
      store.save = async () => { throw new Error("quota"); };
      await expect(tablet.sync()).rejects.toThrow("quota");
      store.save = save;
      tablet.armed = true;
      tablet.stopAt = i;
      tablet.dead = true;
      await tablet.crash();
      expect((await tablet.sync()).status).toBe("synced");
      bothKept(tablet);
      expect((await tablet.sync(true)).status).toBe("synced");
      expect(host.held()).toEqual([]);
    }
  });

  it("keeps what an editor goes on saving into a note that Obsidian followed", async () => {
    const tablet = await begin(), { host } = tablet;
    host.follows = true;
    expect((await tablet.sync()).status).toBe("synced");
    expect(host.visible()).toEqual([]);
    for (const value of ["first", "second"]) {
      await host.save(host.held()[0]!, value);
      expect((await tablet.sync()).status).toBe("synced");
    }
    await host.save(host.held()[0]!, "last");
    expect((await tablet.sync(true)).status).toBe("synced");
    expect(tablet.copies().map(path => host.text(path)).sort()).toEqual(["first", "last", "second"]);
    expect(tablet.reported.map(c => c.copy).sort()).toEqual(tablet.copies());
    expect(host.held()).toEqual([]);
  });

  it.each([["file", (h: AndroidHost) => h.drop(h.held()[0]!)], ["folder", (h: AndroidHost) => h.drop(folder)]])(
    "keeps a save that makes a missing held %s again", async (_, lose) => {
      const tablet = await begin(), { host } = tablet;
      host.follows = true;
      await tablet.sync();
      const place = host.held()[0]!;
      lose(host);
      expect((await tablet.sync()).status).toBe("synced");
      expect([tablet.reported, tablet.losses, tablet.f.state?.held?.map(h => h.place)]).toEqual([[], [], [place]]);
      if (!await host.adapter.exists(folder)) await host.adapter.mkdir(folder);
      await host.save(place, "typed");
      expect((await tablet.sync()).status).toBe("synced");
      const [copy] = tablet.copies();
      expect([host.visible(), host.text(copy!), tablet.f.get(copy!)]).toEqual([[copy], "typed", "typed"]);
      expect(tablet.reported).toEqual([{ path: "Note.md", copy }]);
      lose(host);
      expect((await tablet.sync(true)).status).toBe("synced");
      expect([tablet.f.state?.held, tablet.losses, tablet.copies()]).toEqual([[], [], [copy]]);
    });

  it.each([["Dir/Note.md", "Dir/note.md"], ["Dir", "dir"]])("keeps a note renamed from %s to %s as it was deleted", async (from, to) => {
    const tablet = new Tablet(), { host } = tablet;
    await tablet.remote("Dir/Note.md", bytes("base"));
    await tablet.sync();
    await tablet.remote("Dir/Note.md", null);
    at(host, "before", () => host.respell(from, to));
    expect((await tablet.sync()).status).toBe("synced");
    const [copy] = tablet.copies();
    expect([host.visible(), host.text(copy!), tablet.f.get(copy!)]).toEqual([[copy], "base", "base"]);
    expect(tablet.reported).toEqual([{ path: "Dir/Note.md", copy }]);
  });

  it("leaves a refused deletion pending without extra copies on each retry", async () => {
    const tablet = await begin(), { host } = tablet;
    host.hook = (_, op) => { if (op === "rename") throw new Error("EACCES"); };
    for (let i = 0; i < 2; i++) await expect(tablet.sync()).rejects.toThrow("Pending local removal of Note.md");
    expect(host.visible()).toEqual(["Note.md"]);
    expect(tablet.f.state?.pending).toBeUndefined();
    host.hook = null;
    expect((await tablet.sync()).status).toBe("synced");
    expect(host.visible()).toEqual([]);
  });

  it("waits for Obsidian to drop a deleted note, then names one that it keeps listing", async () => {
    const tablet = await begin();
    tablet.host.lag = 3000;
    expect((await tablet.sync()).status).toBe("synced");
    expect(tablet.host.visible()).toEqual([]);
    vi.useFakeTimers();
    try {
      tablet.host.host.getAllLoadedFiles = () => [{ path: "Note.md" }];
      const failed = expect(tablet.host.notes().scan()).rejects.toThrow("Obsidian still lists Note.md");
      await vi.advanceTimersByTimeAsync(11000);
      await failed;
    } finally { vi.useRealTimers(); }
    // One that storage still has was missed by the listing, so nothing waits.
    tablet.host.put("Note.md", "base");
    tablet.host.adapter.list = async () => ({ files: [], folders: [] });
    await expect(tablet.host.notes().scan()).rejects.toThrow("Incomplete vault scan");
  });

  it("finishes even if the held note cannot be removed", async () => {
    const tablet = await begin(), { host } = tablet;
    host.hook = (_, op) => { if (op === "remove") throw new Error("EACCES"); };
    expect((await tablet.sync()).status).toBe("synced");
    expect((await tablet.sync(true)).status).toBe("synced");
    expect([host.visible(), tablet.reported, host.held().map(path => host.text(path))]).toEqual([[], [], ["base"]]);
    expect(tablet.f.state?.pending).toBeUndefined();
    host.hook = null;
    expect((await tablet.sync(true)).status).toBe("synced");
    expect(host.held()).toEqual([]);
  });

  it("reports a possible loss once if the hidden folder was cleared after the move", async () => {
    for (const cleared of [(h: AndroidHost) => h.drop(folder), (h: AndroidHost) => h.held().forEach(p => h.drop(p))]) {
      const tablet = await begin();
      tablet.armed = true;
      const rename = tablet.host.adapter.rename;
      tablet.host.adapter.rename = async (...args) => { await rename(...args); tablet.dead = true; };
      await tablet.crash();
      tablet.host.adapter.rename = rename;
      cleared(tablet.host);
      expect((await tablet.sync()).status).toBe("synced");
      expect(tablet.losses).toEqual(["Note.md"]);
      await tablet.sync();
      expect(tablet.losses).toEqual(["Note.md"]);
      expect(tablet.f.state?.backups?.map(b => text(b.bytes))).toContain("base");
    }
  });

  it("still asks before removing more than a fifth of the notes", async () => {
    const tablet = new Tablet();
    for (let i = 0; i < 6; i++) await tablet.remote(i + ".md", bytes("note " + i));
    await tablet.sync();
    for (const path of ["0.md", "1.md"]) await tablet.remote(path, null);
    const result = await tablet.f.run();
    expect(result).toMatchObject({ status: "approval", approvals: [{ direction: "pull", paths: ["0.md", "1.md"] }] });
    expect(tablet.host.visible()).toHaveLength(6);
    expect((await tablet.sync()).status).toBe("synced");
    expect(tablet.host.visible()).toEqual(["2.md", "3.md", "4.md", "5.md"]);
  });
});

// The shared rules for open notes are tested in editors.test.ts. These are about Android's adapter.
describe("a note open on Android", () => {
  const NOTE = "n.md", BASE = "one\n\ntwo\n\nthree\n", REMOTE = BASE.replace("one", "one from GitHub");
  const TYPED = "typed " + BASE;
  async function opened(base = BASE) {
    const tablet = new Tablet(), { f, host } = tablet;
    await f.setRemote(NOTE, base);
    await f.setRemote("z.md", "z");
    expect((await tablet.sync()).status).toBe("synced");
    const app = host.show(NOTE), tab = await app.open();
    return { tablet, f, host, app, tab, all: () => [tab.text, host.text(NOTE), f.get(NOTE)] };
  }
  type Opened = Awaited<ReturnType<typeof opened>>;
  /** Acts once the plugin's intent is saved, as it has its turn with the note. */
  function atChange({ host, f }: Opened, act: () => unknown) {
    host.hook = (when, op, path) => {
      if (when !== "before" || op !== "process" || path !== NOTE || !f.state?.pending) return;
      host.hook = null;
      return act();
    };
  }
  const waits = { status: "retry", retryReason: "open", open: [NOTE] };
  const kept = ({ host }: Opened) => [...host.nodes.values()].flatMap(n => n.file ? [text(n.file.bytes)] : []);

  it("gets an update in every tab, next to what was typed", async () => {
    const note = await opened(), { tablet, f, app, tab, all } = note, other = await app.open();
    tab.cursor = { line: 4, ch: 5 };
    tab.type(" typed");
    await app.rest();
    await f.setRemote(NOTE, REMOTE);
    expect(await tablet.sync()).toMatchObject({ status: "synced", conflicts: [] });
    const both = REMOTE.replace("three", "three typed");
    expect([...all(), other.text]).toEqual([both, both, both, both]);
    // A tab that saves later must not undo it.
    tab.type("!");
    await app.rest();
    await tablet.sync();
    expect(all()).toEqual(Array(3).fill(both.replace("typed", "typed!")));
  });

  it.each([["an update", REMOTE], ["a deletion", null]])("holds up %s while text is unsaved, and nothing else", async (_, remote) => {
    const { tablet, f, host, app, tab } = await opened();
    tab.type("typed ");
    await f.setRemote(NOTE, remote);
    await f.setRemote("z.md", "z2");
    expect(await tablet.sync()).toMatchObject(waits);
    expect([tab.text, host.text(NOTE), host.text("z.md"), host.held()]).toEqual([TYPED, BASE, "z2", []]);
    expect(f.state!.pending).toBeUndefined();
    await app.rest();
    expect((await tablet.sync()).status).toBe("synced");
    if (remote) { // it conflicts
      expect(tablet.copies().map(path => [host.text(path), f.get(path)])).toEqual([[TYPED, TYPED]]);
      expect([tab.text, host.text(NOTE), f.get(NOTE)]).toEqual([REMOTE, REMOTE, REMOTE]);
    } else expect([tab.text, host.text(NOTE), f.get(NOTE), tablet.copies()]).toEqual([TYPED, TYPED, TYPED, []]);
  });

  it.each([["an update", REMOTE], ["a deletion", null]])("is left alone if typing starts just before %s", async (_, remote) => {
    const note = await opened(), { tablet, f, host, tab } = note;
    await f.setRemote(NOTE, remote);
    atChange(note, () => tab.type("typed "));
    expect(await tablet.sync()).toMatchObject(waits);
    expect([tab.text, host.text(NOTE), host.held()]).toEqual([TYPED, BASE, []]);
  });

  it("waits with an update for two seconds after a save, as times are whole seconds", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_900 });
    try {
      const { tablet, f, host, tab } = await opened();
      tab.type("typed ");
      await tab.save();
      await f.setRemote(NOTE, REMOTE);
      vi.setSystemTime(1_800_000_001_950); // 1.95 seconds after the time of the file, 1.05 after the save
      expect(await tablet.sync()).toMatchObject(waits);
      expect([tab.text, host.text(NOTE)]).toEqual([TYPED, TYPED]);
      vi.setSystemTime(1_800_000_003_000);
      expect((await tablet.sync()).status).toBe("synced");
      expect(host.text(NOTE)).toBe(REMOTE);
    } finally { vi.useRealTimers(); }
  });

  it("opened just before the write waits, and is then changed in its editor", async () => {
    const tablet = new Tablet(), { f, host } = tablet;
    await f.setRemote(NOTE, BASE);
    await tablet.sync();
    const app = host.show(NOTE), { process } = host.adapter;
    await f.setRemote(NOTE, REMOTE);
    host.adapter.process = async (path, change) => {
      if (!app.tabs.length) {
        const tab = await app.open();
        tab.cursor = { line: 4, ch: 5 };
        tab.type(" typed");
      }
      return process(path, change);
    };
    expect(await tablet.sync()).toMatchObject(waits);
    expect([app.tabs[0]!.text, host.text(NOTE)]).toEqual([BASE.replace("three", "three typed"), BASE]);
    await app.rest();
    expect((await tablet.sync()).status).toBe("synced");
    const both = REMOTE.replace("three", "three typed");
    expect([app.tabs[0]!.text, host.text(NOTE), f.get(NOTE)]).toEqual([both, both, both]);
  });

  it("keeps typing that goes on while Obsidian saves the update", async () => {
    const { tablet, f, app, tab, all } = await opened(), { write } = app.io;
    tab.cursor = { line: 4, ch: 5 };
    await f.setRemote(NOTE, REMOTE);
    let later: Promise<void> | undefined;
    app.io.write = async text => { await write(text); if (!later) { tab.type(" typed"); later = tab.save(); } };
    expect((await tablet.sync()).status).toBe("synced");
    await later;
    await tablet.sync();
    expect(all()).toEqual(Array(3).fill(REMOTE.replace("three", "three typed")));
  });

  it("asks nothing about the line endings that an editor saves", async () => {
    const crlf = BASE.replace(/\n/g, "\r\n"), { tablet, f, all } = await opened(crlf);
    await f.setRemote(NOTE, crlf.replace("one", "one from GitHub"));
    // run() without approvals, as automatic sync does
    tablet.f.ports.vault = tablet.host.notes();
    expect(await f.run()).toMatchObject({ status: "synced", approvals: [] });
    expect(all()).toEqual([REMOTE, REMOTE, REMOTE]);
  });

  it("still says that a note with a byte order mark can't be updated", async () => {
    const { tablet, f, host } = await opened("\uFEFFone\n");
    await f.setRemote(NOTE, "\uFEFFtwo\n");
    await expect(tablet.sync()).rejects.toThrow("Pending binary or BOM update");
    expect(host.text(NOTE)).toContain("one");
  });

  it("goes from every tab when deleted at rest, and is held as before", async () => {
    const { tablet, f, host, app } = await opened();
    await app.open();
    await f.setRemote(NOTE, null);
    expect(await tablet.sync()).toMatchObject({ status: "synced", conflicts: [] });
    expect([app.tabs, host.visible(), host.held().map(path => host.text(path)), host.watching]).toEqual([[], ["z.md"], [BASE], 0]);
    expect((await tablet.sync(true)).status).toBe("synced");
    expect(host.held()).toEqual([]);
  });

  describe("and typed in just after its deletion", () => {
    async function deleted(after: (note: Opened) => unknown) {
      const note = await opened(), { tablet, f, host, tab } = note;
      await f.setRemote(NOTE, null);
      at(host, "after", () => { tab.type("typed "); return after(note); });
      expect(await tablet.sync()).toMatchObject({ status: "synced", conflicts: [{ path: NOTE }] });
      const check = () => {
        expect(host.visible().filter(path => path !== "z.md")).toEqual(tablet.copies());
        expect(tablet.copies().map(path => [host.text(path), f.get(path)])).toEqual([[TYPED, TYPED]]);
        expect(f.get(NOTE)).toBeUndefined();
      };
      check();
      expect((await tablet.sync(true)).status).toBe("synced");
      check(); // and no second copy, once Obsidian has restarted
      expect(host.held()).toEqual([]);
    }

    it("returns as a conflict copy", () => deleted(() => {}));
    it("returns once, if Android's watcher reports the move first", () =>
      deleted(({ host }) => { queueMicrotask(() => host.dropHidden(host.held()[0]!)); }));
    it("returns once, if a save reaches the held note", () => deleted(({ tab }) => { void tab.save(); }));
    it("returns once, if a save is still on its way there as the tab closes", () => deleted(({ host, tab }) => {
      host.hook = (when, op) => { if (when === "before" && op === "append") void tab.save(); };
    }));
    it("returns if Obsidian can't be asked and only the watcher tells it", () => deleted(({ host }) => {
      host.adapter.append = async () => { throw new Error("EIO"); };
      setTimeout(() => host.dropHidden(host.held()[0]!), 100);
    }));
  });

  it("loses no saved text to a stop at any point of a conflicting update", async () => {
    const begin = async (stopAt = -1) => {
      const note = await opened();
      note.tab.type("typed ");
      await note.app.rest();
      await note.f.setRemote(NOTE, REMOTE);
      const { write } = note.app.io;
      note.app.io.write = text => note.tablet.effect("write", () => write(text));
      Object.assign(note.tablet, { armed: true, stopAt });
      return note;
    };
    const probe = await begin();
    await probe.tablet.sync();
    expect(probe.tablet.trace).toContain("after write");
    for (let i = 0; i < probe.tablet.trace.length; i++) {
      const note = await begin(i), where = `${i} ${probe.tablet.trace[i]}`;
      await note.tablet.crash();
      expect(kept(note), where).toContain(TYPED);
      expect((await note.tablet.sync(true)).status, where).toBe("synced");
      const ours = note.host.visible().map(path => [note.host.text(path), note.f.get(path)]);
      expect(ours, where).toContainEqual([TYPED, TYPED]);
      expect(ours, where).toContainEqual([REMOTE, REMOTE]);
    }
  });
});
