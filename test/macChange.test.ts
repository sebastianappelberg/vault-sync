import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, openSync, promises as disk, readSync, renameSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createServer } from "node:net";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { reconcile, type Approval, type State } from "../src/engine";
import { prepareMac, replaceMac, rescueMac } from "../src/sync/mac";
import { bytes, copy, Fixture, options } from "./engineFixture";
import { crash, macHost } from "./macHost";

const v1 = bytes("version 1"), v2 = bytes("version 2"), empty = new Uint8Array(0);
const directly = async (commit: () => void) => { commit(); return true; };

describe.skipIf(process.platform === "win32")("macOS note updates and deletions", () => {
  let mac: Awaited<ReturnType<typeof macHost>>;
  let quarantine: string;
  beforeEach(async () => {
    mac = await macHost();
    quarantine = await prepareMac();
  });
  afterEach(() => mac.close());

  const at = (path: string) => mac.root + "/" + path;
  const put = async (path: string, value: Uint8Array | string) => {
    await fs.mkdir(at(path).slice(0, at(path).lastIndexOf("/")), { recursive: true });
    await fs.writeFile(at(path), value);
  };
  const text = (path: string) => fs.readFile(at(path), "utf8");
  const gone = (path: string) => fs.lstat(at(path)).then(() => false, () => true);
  const change = async (path: string, expected: Uint8Array, next: Uint8Array | null, place?: string) =>
    replaceMac(mac.root, place ?? await prepareMac(), path, expected, next, directly);
  const string = (value: Uint8Array) => new TextDecoder().decode(value);
  // The displaced note stays whole until the journal has settled the change.
  const settle = async (result: Awaited<ReturnType<typeof change>>, held: Uint8Array, rescued?: Uint8Array) => {
    expect(result).toEqual({ landed: true, releaseQuarantine: expect.any(Function), ...(rescued && { rescued }) });
    expect(await mac.held()).toEqual(held.length ? { ".held": string(held) } : {});
    if (result.landed) await result.releaseQuarantine!();
    expect(await mac.held()).toEqual({});
  };
  const slots = async (folder: string) => (await fs.readdir(mac.real(folder))).filter(name => name.endsWith(".held"));

  test.each(["Root.md", "Dir/Sub/Nested.md", "Dossier/café.md"])("native Mac update and deletion of %s", async path => {
    await put(path, v1);
    await settle(await change(path, v1, v2), v1);
    expect(await text(path)).toBe("version 2");
    await settle(await change(path, v2, empty), v2);
    expect((await fs.stat(at(path))).size).toBe(0);
    await settle(await change(path, empty, v1), empty);
    expect(await text(path)).toBe("version 1");
    await fs.appendFile(at(path), " and editable");
    await settle(await change(path, bytes("version 1 and editable"), null), bytes("version 1 and editable"));
    expect(await gone(path)).toBe(true);
  }, 60000);

  test("native Mac change refuses stale, missing, misspelled and irregular notes", async () => {
    await put("Edited.md", "edited");
    await put("Dir/Note.md", v1);
    await put("Linked.md", v1);
    await fs.link(at("Linked.md"), mac.outside + "/link");
    await fs.mkdir(at("Folder.md"));
    for (const path of ["Edited.md", "Missing.md", "None/Missing.md", "Edited.md/Child.md", "dir/Note.md", "Dir/note.md", "Linked.md", "Folder.md"])
      for (const next of [v2, null]) expect(await change(path, v1, next), path).toEqual({ landed: false });
    expect(await text("Edited.md")).toBe("edited");
    expect(await text("Dir/Note.md")).toBe("version 1");
    expect(await text("Linked.md")).toBe("version 1");
    expect((await fs.stat(at("Folder.md"))).isDirectory()).toBe(true);
    expect(await mac.held()).toEqual({});
  }, 120000);

  test("native Mac change fails closed on symlinks", async () => {
    await fs.writeFile(mac.outside + "/target.md", v1);
    await fs.symlink(mac.outside + "/target.md", at("Link.md"));
    await fs.symlink(mac.outside, at("Linked"));
    for (const path of ["Link.md", "Linked/target.md"])
      for (const next of [v2, null]) await expect(change(path, v1, next)).rejects.toThrow("stopped during");
    expect(await fs.readFile(mac.outside + "/target.md", "utf8")).toBe("version 1");
    expect(await mac.held()).toEqual({});
  }, 60000);

  test.each(["vault", "parent"])("native Mac change stops when its %s moves away", async moved => {
    await put("Dir/Note.md", v1);
    const from = moved === "vault" ? mac.root : at("Dir"), to = mac.outside + "/moved";
    for (const next of [v2, null]) {
      mac.race({ move: `/bin/mv '${from}' '${to}'` });
      await expect(change("Dir/Note.md", v1, next)).rejects.toThrow("stopped during move");
      await fs.rename(to, from);
      expect(await text("Dir/Note.md")).toBe("version 1");
    }
    expect(await mac.held()).toEqual({});
  }, 60000);

  test("native Mac change is stale when the note goes just before the move", async () => {
    for (const next of [v2, null]) {
      await put("Note.md", v1);
      mac.race({ move: `/bin/mv '${at("Note.md")}' '${mac.outside}/kept'` });
      expect(await change("Note.md", v1, next)).toEqual({ landed: false });
      expect(await gone("Note.md")).toBe(true);
      expect(await fs.readFile(mac.outside + "/kept", "utf8")).toBe("version 1");
    }
    expect(await mac.held()).toEqual({});
  }, 60000);

  test("native Mac update is unconfirmed when the new note is respelled", async () => {
    await put("Note.md", v1);
    mac.race({ quarantine: `/bin/mv '${at("Note.md")}' '${at("note.md")}'` });
    await expect(change("Note.md", v1, v2, quarantine)).rejects.toThrow("stopped during destination");
    expect(await text("note.md")).toBe("version 2");
    expect(await mac.held()).toEqual({ ".held": "version 1" });
    // The journal already has these bytes, so recovery only has to reclaim them.
    expect(await rescueMac(quarantine, "Note.md", v1, v2)).toEqual({ releaseQuarantine: expect.any(Function) });
  }, 60000);

  // The edit lands after the helper verified the note and before it moved it.
  test("native Mac update rescues an edit made just before the swap", async () => {
    await put("Race.md", v1);
    mac.race({ move: `printf 'late edit' > '${at("Race.md")}'` });
    const result = await change("Race.md", v1, v2, quarantine);
    expect(await text("Race.md")).toBe("version 2");
    await settle(result, bytes("late edit"), bytes("late edit"));
  }, 60000);

  test("native Mac deletion rescues an edit made just before the move", async () => {
    await put("Dir/Race.md", v1);
    mac.race({ move: `printf 'late edit' > '${at("Dir/Race.md")}'` });
    const result = await change("Dir/Race.md", v1, null, quarantine);
    expect(await gone("Dir/Race.md")).toBe(true);
    await settle(result, bytes("late edit"), bytes("late edit"));
  }, 60000);

  test.each([["update", v2], ["deletion", null]] as const)(
    "native Mac interrupted %s recovers a note emptied just before it moved", async (_, next) => {
      await put("Race.md", v1);
      mac.race({ move: `: > '${at("Race.md")}'`, directory: crash });
      await expect(change("Race.md", v1, next, quarantine)).rejects.toThrow("stopped during directory");
      expect(await slots(quarantine)).toHaveLength(1);
      for (let i = 0; i < 2; i++)
        expect(await rescueMac(quarantine, "Race.md", v1, next)).toEqual({ rescued: empty, releaseQuarantine: expect.any(Function) });
    }, 60000);

  // Before the swap the held name is either absent or the whole clone.
  test.each(["create", "stream", "readback", "target", "clone", "move"])(
    "native Mac update interrupted at %s rescues nothing", async phase => {
      await put("Note.md", v1);
      mac.race({ [phase]: crash });
      await expect(change("Note.md", v1, v2, quarantine)).rejects.toThrow("stopped during " + phase);
      expect(await text("Note.md")).toBe("version 1");
      expect(await slots(quarantine)).toHaveLength(phase === "move" ? 1 : 0);
      expect((await rescueMac(quarantine, "Note.md", v1, v2))).not.toHaveProperty("rescued");
    }, 60000);

  test("native Mac update that stops before the swap leaves no emptied slot", async () => {
    await put("Note.md", v1);
    mac.race({ move: `/bin/mv '${at("Note.md")}' '${mac.outside}/kept'` });
    expect(await change("Note.md", v1, v2, quarantine)).toEqual({ landed: false });
    expect(await slots(quarantine)).toEqual([]);
    expect(await rescueMac(quarantine, "Note.md", v1, v2)).toEqual({});
  }, 60000);

  const takeSlot = (path: string) =>
    `/bin/mv '${at(path)}' '${mac.outside}/old' && /bin/mv '${at("Folder")}' '${at(path)}'`;

  test.each([["update", v2], ["deletion", null]] as const)(
    "native Mac %s puts back a folder moved into the slot", async (_, next) => {
      await put("Note.md", v1);
      await put("Folder/Inner.md", "inner");
      mac.race({ move: takeSlot("Note.md") });
      expect(await change("Note.md", v1, next, quarantine)).toEqual({ landed: false });
      expect(await text("Note.md/Inner.md")).toBe("inner");
      expect(await mac.held()).toEqual({});
      expect(await slots(quarantine)).toEqual([]);
    }, 60000);

  test("native Mac keeps reporting a folder it could not put back", async () => {
    await put("Note.md", v1);
    await put("Folder/Inner.md", "inner");
    mac.race({ move: takeSlot("Note.md"), rollback: `printf 'new note' > '${at("Note.md")}'` });
    await expect(change("Note.md", v1, null, quarantine)).rejects.toThrow(quarantine);
    expect(await text("Note.md")).toBe("new note");
    for (let i = 0; i < 2; i++)
      await expect(rescueMac(quarantine, "Note.md", v1, null)).rejects.toThrow(quarantine);
    const folder = mac.real(quarantine);
    const name = (await fs.readdir(folder)).find(n => n.endsWith(".held"))!;
    await fs.rename(folder + "/" + name, at("Restored"));
    expect(await text("Restored/Inner.md")).toBe("inner");
    expect(await rescueMac(quarantine, "Note.md", v1, null)).toEqual({});
  }, 60000);

  // Opening a FIFO for reading waits for a writer unless told not to. Become
  // that writer if a call does wait, so a regression fails instead of hanging.
  const promptly = async <T>(call: Promise<T>, fifo: string) => {
    let waited = false;
    const timer = setTimeout(() => {
      waited = true;
      closeSync(openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK));
    }, 5000);
    const result = await call.catch((reason: Error) => reason);
    clearTimeout(timer);
    expect(waited, "waited for a writer").toBe(false);
    return result;
  };

  test("native Mac recovery of a held FIFO fails promptly and names it", async () => {
    await put("Note.md", v1);
    execFileSync("/usr/bin/mkfifo", [mac.outside + "/odd"]);
    mac.race({
      move: `/bin/mv '${at("Note.md")}' '${mac.outside}/old' && /bin/mv '${mac.outside}/odd' '${at("Note.md")}'`,
      rollback: `printf 'in the way' > '${at("Note.md")}'`,
    });
    await expect(change("Note.md", v1, null, quarantine)).rejects.toThrow("stopped during rollback");
    expect(await slots(quarantine)).toHaveLength(1);
    const fifo = mac.real(quarantine) + "/" + (await slots(quarantine))[0];
    expect(await promptly(rescueMac(quarantine, "Note.md", v1, null), fifo))
      .toMatchObject({ message: expect.stringContaining(`Note.md may be held in ${quarantine}`) });
    expect(await slots(quarantine)).toHaveLength(1);
  }, 30000);

  test.each(["symlink", "socket", "folder", "hard link"])("native Mac recovery refuses a held %s", async kind => {
    const held = mac.real(quarantine) + "/.forge-1.part.held";
    const server = createServer();
    await fs.writeFile(mac.outside + "/other", "other");
    if (kind === "symlink") await fs.symlink(mac.outside + "/other", held);
    if (kind === "hard link") await fs.link(mac.outside + "/other", held);
    if (kind === "folder") await fs.mkdir(held);
    if (kind === "socket") await new Promise<void>(resolve => server.listen(held, resolve));
    try {
      await expect(rescueMac(quarantine, "Note.md", v1, v2)).rejects.toThrow(`Note.md may be held in ${quarantine}`);
      expect(await slots(quarantine)).toHaveLength(1);
      expect(await fs.readFile(mac.outside + "/other", "utf8")).toBe("other");
    } finally { server.close(); }
  }, 10000);

  test.each(["FIFO at the note", "FIFO just after the swap"])("native Mac change never waits for a %s", async when => {
    await put("Note.md", v1);
    execFileSync("/usr/bin/mkfifo", [mac.outside + "/odd"]);
    const swap = `/bin/mv '${at("Note.md")}' '${mac.outside}/old' && /bin/mv '${mac.outside}/odd' '${at("Note.md")}'`;
    if (when === "FIFO at the note") {
      mac.race({ target: swap });
      expect(await change("Note.md", v1, v2)).toEqual({ landed: false });
      expect(await promptly(mac.vault.localHash("Note.md", v1.length), at("Note.md")))
        .toMatchObject({ message: expect.stringContaining("Incomplete vault scan") });
    } else {
      mac.race({ quarantine: swap });
      await expect(change("Note.md", v1, v2)).rejects.toThrow("stopped during destination");
    }
  }, 30000);

  test("recovery tells an unused folder from a cleared one and rejects other paths", async () => {
    expect(await rescueMac(quarantine, "Note.md", v1, v2)).toEqual({});
    await mac.clear(quarantine);
    expect(await rescueMac(quarantine, "Note.md", v1, v2)).toBeNull();
    await expect(rescueMac(mac.outside, "Note.md", v1, v2)).rejects.toThrow("Invalid private Mac folder");
  });

  // An Obsidian save that already holds the note open would otherwise follow
  // it into quarantine and write there after the hash check.
  test.each([["update", v2], ["deletion", null]] as const)(
    "native Mac %s waits for an Obsidian save in progress", async (_, next) => {
      await put("Note.md", v1);
      let finish!: () => void, opened!: () => void;
      const gate = new Promise<void>(resolve => { finish = resolve; });
      const holding = new Promise<void>(resolve => { opened = resolve; });
      const save = mac.queue(async () => {
        const file = await fs.open(at("Note.md"), "r+");
        opened();
        await gate;
        await file.writeFile("saved in Obsidian");
        await file.close();
      });
      await holding;
      const result = mac.vault.replace("Note.md", v1, next, quarantine);
      await new Promise(resolve => setTimeout(resolve, 500));
      expect(mac.helper).not.toHaveBeenCalled();
      finish();
      await save;
      expect(await result).toBe(false);
      expect(mac.helper).toHaveBeenCalledOnce();
      expect(await text("Note.md")).toBe("saved in Obsidian");
      expect(await mac.held()).toEqual({});
    }, 60000);

  // Obsidian's own read cannot be told not to wait, so it is released instead.
  const swapIn = (path: string) => {
    renameSync(at(path), mac.outside + "/old");
    renameSync(mac.outside + "/odd", at(path));
  };
  // How each attempt to open a note's path for writing ended.
  const watchOpens = (path: string) => {
    const { mock } = vi.spyOn(disk, "open");
    return () => mock.calls.flatMap(([name, flags], i) => {
      if (name !== at(path) || !(Number(flags) & constants.O_WRONLY)) return [];
      const result = mock.settledResults[i]!;
      return [result.type === "fulfilled" ? "opened" : result.type === "rejected" ? (result.value as { code: string }).code : "waiting"];
    });
  };
  const unwatched = async () => {
    const { mock } = vi.spyOn(disk, "lstat"), before = mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(mock.calls.length).toBe(before);
  };
  const makeFifo = () => execFileSync("/usr/bin/mkfifo", [mac.outside + "/odd"]);

  test.each([["update", v2], ["deletion", null]] as const)(
    "native Mac %s releases Obsidian from a FIFO that took the note", async (_, next) => {
      await put("Note.md", v1);
      makeFifo();
      // Holding the reading end keeps anything written. It never ends the wait.
      const reader = openSync(mac.outside + "/odd", constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        mac.beforeRead(() => swapIn("Note.md"));
        const change = promptly(mac.vault.replace("Note.md", v1, next, quarantine), at("Note.md"));
        const save = mac.queue(() => fs.writeFile(at("Other.md"), "saved behind it"));
        expect(await change).toBe(false);
        await save;
        expect(await text("Other.md")).toBe("saved behind it");
        expect(mac.helper).not.toHaveBeenCalled();
        expect(readSync(reader, Buffer.alloc(1))).toBe(0);
        expect((await fs.lstat(at("Note.md"))).isFIFO()).toBe(true);
        expect(await slots(quarantine)).toEqual([]);
        await unwatched();
      } finally { closeSync(reader); }
    }, 15000);

  test("native Mac change stops watching when Obsidian finds no note", async () => {
    await put("Note.md", v1);
    mac.beforeRead(() => renameSync(at("Note.md"), mac.outside + "/old"));
    expect(await mac.vault.replace("Note.md", v1, v2, quarantine)).toBe(false);
    expect(mac.helper).not.toHaveBeenCalled();
    await unwatched();
  }, 15000);

  test("native Mac change waits out a FIFO nobody reads yet", async () => {
    await put("Note.md", v1);
    makeFifo();
    let finish!: () => void;
    // Checked while a save still holds the queue, so opening it finds no reader.
    const save = mac.queue(() => new Promise<void>(resolve => { finish = resolve; }));
    const opens = watchOpens("Note.md");
    const change = promptly(mac.vault.replace("Note.md", v1, v2, quarantine), at("Note.md"));
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(opens()).toEqual([]);
    swapIn("Note.md");
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(opens()).toContain("ENXIO");
    expect(opens()).not.toContain("opened");
    finish();
    await save;
    expect(await change).toBe(false);
    expect(opens()).toContain("opened");
    expect(mac.helper).not.toHaveBeenCalled();
  }, 15000);

  test("native Mac change stops if it cannot release a FIFO and ignores a late callback", async () => {
    await put("Note.md", v1);
    makeFifo();
    chmodSync(mac.outside + "/odd", 0o400);
    mac.beforeRead(() => swapIn("Note.md"));
    let failure: unknown;
    const change = mac.vault.replace("Note.md", v1, null, quarantine).catch((reason: Error) => { failure = reason; });
    const behind = mac.queue(async () => "ran");
    try {
      await Promise.race([change, new Promise(resolve => setTimeout(resolve, 5000))]);
      expect(failure).toMatchObject({ message: expect.stringContaining("Note.md is no longer a regular file") });
      expect(mac.helper).not.toHaveBeenCalled();
    } finally {
      chmodSync(at("Note.md"), 0o600);
      closeSync(openSync(at("Note.md"), constants.O_RDWR | constants.O_NONBLOCK));
    }
    expect(await behind).toBe("ran");
    expect(mac.helper).not.toHaveBeenCalled();
    expect((await fs.lstat(at("Note.md"))).isFIFO()).toBe(true);
  }, 15000);

  test.each([["update", v2], ["deletion", null]] as const)(
    "native Mac %s follows a slow ordinary Obsidian save", async (_, next) => {
      await put("Note.md", v1);
      let began!: () => void;
      const started = new Promise<void>(resolve => { began = resolve; });
      const opens = watchOpens("Note.md");
      const save = mac.queue(async () => {
        began();
        await new Promise(resolve => setTimeout(resolve, 1000));
        await fs.writeFile(at("Note.md"), v1);
      });
      await started;
      const result = await mac.vault.replace("Note.md", v1, next, quarantine);
      await save;
      expect(opens()).toEqual([]);
      expect(mac.helper).toHaveBeenCalledOnce();
      await settle(result as Awaited<ReturnType<typeof replaceMac>>, v1);
      if (next) expect(await text("Note.md")).toBe("version 2");
      else expect(await gone("Note.md")).toBe(true);
    }, 60000);

  test("native Mac change never starts without a journaled quarantine", async () => {
    await put("Note.md", v1);
    for (const next of [v2, null]) await expect(mac.vault.replace("Note.md", v1, next)).rejects.toThrow();
    expect(mac.helper).not.toHaveBeenCalled();
    expect(await text("Note.md")).toBe("version 1");
  });

  describe("through the engine", () => {
    const start = async () => {
      const f = new Fixture();
      f.ports.vault = mac.vault;
      await put("n.md", v1);
      expect((await reconcile(f.ports, options)).status).toBe("synced");
      return f;
    };
    const run = (f: Fixture) => reconcile(f.ports, options);

    test.each([["an update", "remote"], ["a deletion", null]] as const)(
      "an edit displaced by %s survives a failed journal save", async (_, remote) => {
        const f = await start();
        await f.setRemote("n.md", remote);
        mac.race({ move: `printf 'late edit' > '${at("n.md")}'` });
        const save = f.ports.store.save;
        let intent: State["pending"];
        f.ports.store.save = async state => {
          if (state.retained?.length) throw new Error("disk full");
          if (state.pending) intent = state.pending;
          await save(state);
        };
        await expect(run(f)).rejects.toThrow("disk full");
        // The intent named the place before the helper could use it.
        expect(intent).toMatchObject({ kind: "local", quarantine: mac.folders.at(-1) });
        expect(f.state?.pending).toEqual(intent);
        expect(await mac.held()).toEqual({ ".held": "late edit" });

        f.ports.store.save = save;
        expect(await run(f)).toMatchObject({ conflicts: [{ path: "n.md", copy }] });
        expect(await text(copy)).toBe("late edit");
        expect(f.get(copy)).toBe("late edit");
        if (remote) expect(await text("n.md")).toBe(remote);
        else expect(await gone("n.md")).toBe(true);
        expect(await mac.held()).toEqual({});
      }, 120000);

    test("an edit displaced as the note reappears is recovered", async () => {
      const f = await start();
      await f.setRemote("n.md", null);
      mac.race({ move: `printf 'late edit' > '${at("n.md")}'`, quarantine: `printf 'recreated' > '${at("n.md")}'` });
      await expect(run(f)).rejects.toThrow();
      expect(f.state?.pending).toMatchObject({ quarantine: mac.folders.at(-1) });
      await run(f);
      expect(await text("n.md")).toBe("recreated");
      expect(await text(copy)).toBe("late edit");
      expect(await mac.held()).toEqual({});
    }, 120000);

    test("a folder that replaces a note being deleted keeps its contents", async () => {
      const f = await start();
      await put("Folder/Inner.md", "inner");
      expect((await run(f)).status).toBe("synced");
      await f.setRemote("n.md", null);
      mac.race({ move: takeSlot("n.md") });
      await run(f);
      expect(await text("n.md/Inner.md")).toBe("inner");
      expect(f.state?.pending).toBeUndefined();
      expect(await mac.held()).toEqual({});
    }, 120000);

    test("a held folder keeps the sync interrupted until it is moved back", async () => {
      const f = await start();
      await put("Folder/Inner.md", "inner");
      expect((await run(f)).status).toBe("synced");
      await f.setRemote("n.md", null);
      mac.race({ move: takeSlot("n.md"), rollback: `printf 'in the way' > '${at("n.md")}'` });
      for (let i = 0; i < 2; i++) {
        const error = await run(f).catch((reason: Error) => reason);
        expect(error).toMatchObject({ message: expect.stringContaining(mac.folders.at(-1)!) });
        expect(f.state?.pending).toMatchObject({ quarantine: mac.folders.at(-1) });
        expect(f.get("Folder/Inner.md")).toBe("inner");
      }
      const folder = mac.real(mac.folders.at(-1)!);
      const name = (await fs.readdir(folder)).find(n => n.endsWith(".held"))!;
      await fs.rename(folder + "/" + name, at("Folder"));
      await run(f);
      expect(f.state?.pending).toBeUndefined();
      expect(await text("Folder/Inner.md")).toBe("inner");
      expect(await text("n.md")).toBe("in the way");
    }, 120000);

    test.each([["update", "remote"], ["deletion", null]] as const)(
      "native Mac interrupted %s returns an emptied note as a conflict copy", async (_, remote) => {
        const f = await start();
        await f.setRemote("n.md", remote);
        mac.race({ move: `: > '${at("n.md")}'`, directory: crash });
        await expect(run(f)).rejects.toThrow("stopped during directory");
        expect(await run(f)).toMatchObject({ conflicts: [{ path: "n.md", copy }] });
        expect(await text(copy)).toBe("");
        expect(f.get(copy)).toBe("");
        if (remote) expect(await text("n.md")).toBe(remote);
        else expect(await gone("n.md")).toBe(true);
      }, 120000);

    test.each([["an update", "remote"], ["a deletion", null]] as const)(
      "native Mac sync settles %s when a FIFO took the note", async (_, remote) => {
        const f = await start();
        await f.setRemote("n.md", remote);
        makeFifo();
        mac.beforeRead(() => swapIn("n.md"));
        const result = await promptly(run(f), at("n.md"));
        // As for any other obstruction: no intent left, nothing lost or pushed.
        expect(result).toMatchObject({ skipped: ["n.md"], conflicts: [] });
        expect(f.state?.pending).toBeUndefined();
        expect(f.state?.losses).toBeUndefined();
        expect(mac.helper).not.toHaveBeenCalled();
        renameSync(mac.outside + "/old", at("n.md"));
        expect((await run(f)).status).toBe("synced");
        // An obstructed note is no longer tracked, so once restored it is kept.
        expect(await text("n.md")).toBe(remote ?? "version 1");
        if (remote) expect(await text(copy)).toBe("version 1");
        else expect(f.get("n.md")).toBe("version 1");
      }, 30000);

    // The app died, but its helper is still about to move the note. Recovery
    // must not settle the journal or empty the held clone underneath it.
    test.each([
      ["an update", "remote", "move"], ["an update", "remote", "target"], ["a deletion", null, "move"],
    ] as const)("native Mac recovery of %s (main: %s) waits for a helper alive at %s", async (_, remote, phase) => {
      const f = await start();
      await f.setRemote("n.md", remote);
      const finish = mac.outlive(phase);
      await expect(run(f)).rejects.toThrow("n.md");
      const held = await mac.held(), pending = f.state?.pending;
      expect(pending).toMatchObject({ quarantine: mac.folders.at(-1) });
      for (let i = 0; i < 2; i++) {
        await expect(run(f)).rejects.toThrow("change to n.md is still running");
        expect(f.state?.pending).toEqual(pending);
        expect(await mac.held()).toEqual(held);
        expect(await text("n.md")).toBe("version 1");
      }
      await put("n.md", "late edit");
      await finish();
      const reported: string[] = [];
      let approvals: Approval[] = [], status = "";
      for (let i = 0; i < 4 && status !== "synced"; i++) {
        const result = await reconcile(f.ports, { ...options, approvals, onConflict: c => { reported.push(c.copy); } });
        status = result.status;
        approvals = [...approvals, ...result.approvals];
      }
      expect(status).toBe("synced");
      expect(f.state?.pending).toBeUndefined();
      const kept = await gone("n.md") ? [] : [await text("n.md")];
      if (!await gone(copy)) {
        kept.push(await text(copy));
        expect(reported).toContain(copy);
      }
      expect(kept.sort()).toEqual(remote ? ["late edit", remote] : ["late edit"]);
      expect(await mac.held()).toEqual({});
    }, 120000);

    for (const missing of ["folder", "files"]) test.each([
      ["an update before the move", "remote", "move", false], ["a deletion before the move", null, "move", false],
      ["an update after the move", "remote", "directory", true], ["a deletion after the move", null, "directory", true],
    ] as const)(`native Mac recovery of %s without its ${missing}`, async (_, remote, phase, lost) => {
      const f = await start();
      await f.setRemote("n.md", remote);
      mac.race({ [phase]: crash });
      await expect(run(f)).rejects.toThrow("stopped during " + phase);
      await (missing === "folder" ? mac.clear : mac.clearFiles)(mac.folders.at(-1)!);
      const said: string[] = [];
      const notify = (path: string) => { said.push(path); };
      // Not cleared until a listener has it.
      const first = await run(f);
      expect(f.state?.losses).toEqual(lost ? ["n.md"] : undefined);
      expect(first.losses).toEqual(lost ? ["n.md"] : undefined);
      let approvals = first.approvals;
      for (let i = 0; i < 3; i++)
        approvals = [...approvals, ...(await reconcile(f.ports, { ...options, approvals, onLoss: notify })).approvals];
      expect(said).toEqual(lost ? ["n.md"] : []);
      expect(f.state?.losses).toBeUndefined();
      expect(f.state?.pending).toBeUndefined();
      expect(first.conflicts).toEqual([]);
      expect(f.state?.backups?.map(b => string(b.bytes))).toEqual(expect.arrayContaining(["version 1", ...(remote ? [remote] : [])]));
      if (remote) expect(await text("n.md")).toBe(remote);
      else expect(await gone("n.md")).toBe(true);
      expect((await reconcile(f.ports, { ...options, approvals })).status).toBe("synced");
    }, 120000);
  });
});
