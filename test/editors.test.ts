import { execFileSync } from "node:child_process";
import { existsSync, promises as disk, statSync, utimesSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { App, Vault } from "obsidian";
import { reconcile } from "../src/engine";
import { Editors } from "../src/sync/editors";
import { Scheduler, syncResult } from "../src/sync/scheduler";
import { Notes } from "../src/sync/vault";
import * as windows from "../src/sync/windows";
import { bytes, copy, Fixture, options } from "./engineFixture";
import { macHost } from "./macHost";

const NOTE = "n.md";
const BASE = "one\n\ntwo\n\nthree\n";
const REMOTE = BASE.replace("one", "one from GitHub");
const AGO = new Date(Date.now() - 60000);
interface Cursor { line: number; ch: number }

/**
 * Obsidian's tabs and file events on top of macHost's queue. A tab saves and reloads as TextFileView
 * does in Obsidian 1.16, and shows a changed file as its Markdown editor does.
 */
function obsidian(mac: Awaited<ReturnType<typeof macHost>>, path = NOTE) {
  const absolute = mac.root + "/" + path;
  const known = () => { const { mtimeMs, size } = statSync(absolute); return { mtime: Math.round(mtimeMs), size }; };
  const file = { path, stat: known() };
  const tabs: Tab[] = [];
  /** Obsidian looks at the file again, and tells the tabs if it changed. */
  const look = () => {
    const now = known();
    if (now.mtime === file.stat.mtime && now.size === file.stat.size) return;
    file.stat = now;
    app.modified();
    for (const tab of tabs) void tab.onModify();
  };
  const io = { read: () => fs.readFile(absolute, "utf8"), write: (text: string) => fs.writeFile(absolute, text) };

  class Tab {
    file: typeof file | null = file;
    text = "";
    cursor: Cursor = { line: 0, ch: 0 };
    mode = "source";
    reloads = 0;
    private last: string | null = null;
    dirty = false;
    private saving?: Promise<void>;
    constructor(private kind: string) {}
    getViewType() { return this.kind; }
    getMode() { return this.mode; }
    getViewData() { return this.text; }
    requestSave() { this.dirty = true; }
    editor = {
      listSelections: () => [{ anchor: this.cursor, head: this.cursor }],
      setSelections: (all: { head: Cursor }[]) => { this.cursor = all[0]!.head; },
    };
    setViewData(next: string) {
      const lines = this.text.split("\n"), incoming = next.replace(/\r\n/g, "\n").split("\n"), { line } = this.cursor;
      let start = 0, end = 0;
      while (start < lines.length && lines[start] === incoming[start]) start++;
      while (end < lines.length - start - 1 && end < incoming.length - start - 1 && lines.at(-1 - end) === incoming.at(-1 - end)) end++;
      if (line >= lines.length - end) this.cursor = { ...this.cursor, line: line + incoming.length - lines.length };
      else if (line >= start) this.cursor = { line: start, ch: 0 };
      this.text = incoming.join("\n");
      this.dirty = true;
    }
    type(word: string) {
      const lines = this.text.split("\n"), { line, ch } = this.cursor;
      lines[line] = lines[line]!.slice(0, ch) + word + lines[line]!.slice(ch);
      this.cursor = { line, ch: ch + word.length };
      this.text = lines.join("\n");
      this.dirty = true;
    }
    async save() {
      this.dirty = false;
      while (this.saving) await this.saving.catch(() => {});
      const { text, last } = this;
      if (!this.file || last === null || last === text) return;
      this.last = text;
      this.saving = mac.queue(async () => { await io.write(text); look(); });
      try { await this.saving; } catch (error) { this.last = last; throw error; } finally { this.saving = undefined; }
    }
    async load() {
      this.last = await mac.queue(io.read);
      this.text = this.last.replace(/\r\n/g, "\n");
    }
    async onModify() {
      if (this.saving) return;
      this.reloads++;
      const next = await mac.queue(io.read), last = this.last!;
      this.last = next;
      if (last === next || this.dirty && this.text === next) return;
      // Obsidian patches typed text into the new file, even where the text already has the change.
      this.setViewData(this.dirty && this.text !== last ? next + "PATCHED:" + this.text : next);
    }
  }

  const workspace = {
    activeEditor: null as { file: { path: string } | null } | null,
    iterateAllLeaves: (use: (leaf: object) => void) => { for (const view of tabs) use({ view }); },
  };
  const app = {
    file, io, tabs, workspace, look,
    /** Tells the plugin, as Obsidian's modify event does. */
    modified: () => {},
    /** Tells the plugin, as Obsidian's delete event does, before the tabs close. */
    deleted: () => {},
    listed: (): { path: string }[] => [],
    /** Obsidian notices that the file is gone. It drops what the tabs hold. */
    gone() {
      app.deleted();
      tabs.length = 0;
    },
    /** What Obsidian does by itself after typing: save, and bring other tabs in line. Then time passes. */
    async rest() {
      for (const tab of tabs) if (tab.dirty) await tab.save();
      utimesSync(absolute, AGO, AGO);
      look();
      await mac.queue(async () => {});
    },
    editors: new Editors({ workspace } as unknown as App),
    async open(type = "markdown") {
      const tab = new Tab(type);
      tabs.push(tab);
      await tab.load();
      return tab;
    },
  };
  return app;
}

// The queue and the macOS change run on Linux too. Windows uses the same code for open notes.
describe.skipIf(process.platform === "win32")("a note open in Obsidian", () => {
  let mac: Awaited<ReturnType<typeof macHost>>;
  beforeEach(async () => { mac = await macHost(); });
  afterEach(() => mac.close());

  async function synced(base = BASE, path = NOTE) {
    const absolute = mac.root + "/" + path;
    await fs.writeFile(absolute, base);
    utimesSync(absolute, AGO, AGO);
    const app = obsidian(mac, path), f = new Fixture();
    const host = {
      ...mac.host, getFileByPath: () => app.file, getAllLoadedFiles: () => app.listed(), offref: () => {},
      on: (_: string, tell: (file: object) => void) => { app.deleted = () => tell(app.file); },
    };
    f.ports.vault = new Notes(host as unknown as Vault, disk as never, "darwin", app.editors);
    const sync = () => reconcile(f.ports, options);
    expect((await sync()).status).toBe("synced");
    return { app, f, host, sync, absolute, read: () => fs.readFile(absolute, "utf8"), base: () => f.state!.tracked.find(t => t.path === path)?.base };
  }
  /** Acts once, in the queue, just before Obsidian reads the note for the plugin to change it. */
  function atChange(f: Fixture, act: () => void) {
    const { process } = mac.host.adapter;
    mac.host.adapter.process = (path, change) => {
      if (f.state?.pending) { mac.beforeRead(act); mac.host.adapter.process = process; }
      return process(path, change);
    };
  }
  /** Everywhere the owner's text is safe if the app stops now. */
  const durable = async (f: Fixture) => [
    ...(await Promise.all((await fs.readdir(mac.root)).map(name => fs.readFile(mac.root + "/" + name, "utf8")))),
    ...f.state!.backups?.map(b => new TextDecoder().decode(b.bytes)) ?? [],
  ];
  /** Counts Obsidian's writes of the note. */
  function writes({ io }: ReturnType<typeof obsidian>) {
    const { write } = io, seen: string[] = [];
    io.write = async text => { seen.push(text); await write(text); };
    return seen;
  }
  const waits = { status: "retry", retryReason: "open", open: [NOTE], conflicts: [] };
  const clean = { status: "synced", conflicts: [], approvals: [] };

  test("typed text and an update meet in every tab of the note", async () => {
    const { app, f, sync, read } = await synced();
    const tab = await app.open(), other = await app.open();
    tab.cursor = other.cursor = { line: 4, ch: 5 };
    tab.type(" typed");
    await app.rest();
    // Lines added right above the cursor's, and a change below it.
    await f.setRemote(NOTE, BASE.replace("one", "one from GitHub\nmore"));
    expect(await sync()).toMatchObject(clean);
    const both = BASE.replace("one", "one from GitHub\nmore").replace("three", "three typed");
    for (const text of [tab.text, other.text, await read(), f.get(NOTE)]) expect(text).toBe(both);
    tab.type("!");
    expect(tab.text).toBe(both.replace("typed", "typed!"));
    expect(mac.folders).toEqual([]); // the native change was not used
  }, 60000);

  test("the cursor stays in its place when the line above it is added or removed", async () => {
    const { app, f, sync } = await synced();
    const tab = await app.open();
    tab.cursor = { line: 2, ch: 3 };
    await f.setRemote(NOTE, BASE.replace("two", "added\ntwo"));
    expect(await sync()).toMatchObject(clean);
    expect(tab.cursor).toEqual({ line: 3, ch: 3 });
    await app.rest();
    const { reloads } = tab;
    await f.setRemote(NOTE, BASE);
    expect(await sync()).toMatchObject(clean);
    expect(tab.cursor).toEqual({ line: 2, ch: 3 });
    expect(tab.reloads).toBe(reloads);
  }, 60000);

  test.each([1, 2])("%i slow reloads already under way cannot put the old text back", async reloads => {
    const { app, f, sync, absolute, read } = await synced();
    const tab = await app.open(), load = app.io.read;
    let loaded = 0;
    app.io.read = async () => {
      const text = await load();
      await new Promise(resolve => setTimeout(resolve, 50));
      loaded++;
      return text;
    };
    await f.setRemote(NOTE, REMOTE);
    // The file is touched just as the turn to change it comes, so every reload reads it right after.
    atChange(f, () => { for (let n = 1; n <= reloads; n++) { utimesSync(absolute, n, n); app.look(); } });
    expect(await sync()).toMatchObject(waits);
    expect([tab.reloads, tab.text, await read()]).toEqual([reloads, BASE, BASE]);
    expect(await sync()).toMatchObject(clean);
    expect(loaded).toBe(reloads);
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE);
  }, 60000);

  test("the saves of other tabs cause no reload where the owner types", async () => {
    const { app, f, sync, read } = await synced();
    const tab = await app.open(), other = await app.open();
    app.workspace.activeEditor = tab;
    tab.cursor = { line: 4, ch: 5 };
    // Obsidian reads a note over 64 KB from disk to reload it. Typing is saved while it does.
    const load = app.io.read, write = app.io.write;
    app.io.write = async text => { await new Promise(resolve => setTimeout(resolve, 10)); await write(text); };
    let crossing: Promise<void> | undefined;
    app.io.read = async () => {
      const text = await load();
      if (!crossing) { tab.type(" typed"); crossing = tab.save(); }
      return text;
    };
    await f.setRemote(NOTE, REMOTE);
    expect(await sync()).toMatchObject(clean);
    await crossing;
    await sync();
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE.replace("three", "three typed"));
    expect([tab.reloads, other.reloads > 0]).toEqual([0, true]);
  }, 60000);

  test("a note edited a moment ago waits", async () => {
    const { app, f, sync, read } = await synced();
    const tab = await app.open();
    tab.cursor = { line: 4, ch: 5 };
    tab.type(" typed");
    await tab.save();
    await f.setRemote(NOTE, REMOTE);
    expect(await sync()).toMatchObject(waits);
    expect([tab.text, await read()]).toEqual([BASE.replace("three", "three typed"), BASE.replace("three", "three typed")]);
    await app.rest();
    expect(await sync()).toMatchObject(clean);
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE.replace("three", "three typed"));
  }, 60000);

  test("different unsaved text in two tabs is neither saved nor changed", async () => {
    const { app, f, sync, read } = await synced();
    const tab = await app.open(), other = await app.open(), written = writes(app);
    app.workspace.activeEditor = tab;
    tab.type("first ");
    other.cursor = { line: 2, ch: 3 };
    other.type(" second");
    await f.setRemote(NOTE, REMOTE);
    expect(await sync()).toMatchObject(waits);
    expect([tab.text, other.text, await read()]).toEqual(["first " + BASE, BASE.replace("two", "two second"), BASE]);
    expect(written).toEqual([]);
    expect(f.state!.pending).toBeUndefined();
  }, 60000);

  test.each([["unsaved", "typed "], ["no unsaved", ""]])(
    "an edit by another program that Obsidian has not noticed stays, with %s text in the editor", async (_, typed) => {
      const { app, f, sync, absolute, read } = await synced();
      const tab = await app.open(), written = writes(app), outside = BASE + "outside\n";
      if (typed) tab.type(typed);
      await fs.writeFile(absolute, outside);
      utimesSync(absolute, AGO, new Date(+AGO + 5000));
      await f.setRemote(NOTE, REMOTE);
      expect(await sync()).toMatchObject(waits);
      expect([tab.text, await read()]).toEqual([typed + BASE, outside]);
      expect(written).toEqual([]);
      if (typed) return; // Obsidian merges the two in its own way
      app.look();
      expect(await sync()).toMatchObject(clean);
      for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE + "outside\n");
    }, 60000);

  test("a file touched without Obsidian noticing is waited for", async () => {
    const { app, f, sync, absolute, read } = await synced();
    const tab = await app.open();
    utimesSync(absolute, 1, 1);
    await f.setRemote(NOTE, REMOTE);
    expect(await sync()).toMatchObject(waits);
    expect(tab.text).toBe(BASE);
    app.look();
    expect(await sync()).toMatchObject(clean);
    expect([tab.text, await read()]).toEqual([REMOTE, REMOTE]);
  }, 60000);

  test("text that conflicts with the update becomes a conflict copy", async () => {
    const { app, f, sync, read } = await synced();
    const tab = await app.open();
    tab.type("typed ");
    await app.rest();
    await f.setRemote(NOTE, REMOTE);
    expect(await sync()).toMatchObject({ status: "synced", conflicts: [{ path: NOTE, copy }] });
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE);
    expect(f.get(copy)).toBe("typed " + BASE);
    expect(await fs.readFile(mac.root + "/" + copy, "utf8")).toBe("typed " + BASE);
  }, 60000);

  test("a line removed on GitHub that the owner puts back stays", async () => {
    const { app, f, sync, read } = await synced();
    const tab = await app.open();
    await f.setRemote(NOTE, "one\n\nthree\n");
    expect(await sync()).toMatchObject(clean);
    expect(tab.text).toBe("one\n\nthree\n");
    tab.setViewData(BASE);
    await app.rest();
    expect(await sync()).toMatchObject(clean);
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(BASE);
  }, 60000);

  test("an update reaches reading mode and other line endings", async () => {
    const crlf = BASE.replace(/\n/g, "\r\n");
    const { app, f, sync, read } = await synced(crlf);
    const tab = await app.open();
    tab.mode = "preview";
    await f.setRemote(NOTE, crlf.replace("one", "one from GitHub"));
    expect(await sync()).toMatchObject(clean);
    // Obsidian itself writes a note with plain line endings.
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE);
  }, 60000);

  test("a refused save of the update is not recorded as synced, and is made up for", async () => {
    const { app, f, sync, read, base } = await synced();
    const tab = await app.open(), before = base(), { write } = app.io;
    await f.setRemote(NOTE, REMOTE);
    app.io.write = async () => { app.io.write = write; throw new Error("EBUSY"); };
    expect(await sync()).toMatchObject(waits);
    expect([base(), await read()]).toEqual([before, BASE]);
    await app.rest(); // the plugin asked Obsidian to save it later
    expect(await sync()).toMatchObject(clean);
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE);
  }, 60000);

  test.each([
    ["note", NOTE, "markdown", BASE, REMOTE, BASE.replace("three", "three typed"), REMOTE.replace("three", "three typed")],
    ["canvas", "c.canvas", "canvas", ...["[],[]", "[1],[]", "[],[2]", "[1],[2]"].map(both => {
      const [nodes, edges] = both.split(",");
      return `{\n"nodes":${nodes},\n"x":1,\n"y":1,\n"edges":${edges}\n}`;
    })],
  ] as string[][])("unsaved work in a %s that Obsidian cannot save keeps the update waiting, and nothing else", async (_, path, type, base, remote, typed, both) => {
    const { app, f, sync, read } = await synced(base, path);
    const tab = await app.open(type), { write } = app.io;
    tab.setViewData(typed!);
    app.io.write = async () => { throw new Error("EBUSY"); };
    await expect(tab.save()).rejects.toThrow("EBUSY");
    await f.setRemote(path!, remote!);
    await f.setRemote("z.md", "other\n");
    expect(await sync()).toMatchObject({ ...waits, open: [path] });
    expect([tab.text, await read()]).toEqual([typed, base]);
    expect(f.state!.pending).toBeUndefined();
    expect(await fs.readFile(mac.root + "/z.md", "utf8")).toBe("other\n");
    app.io.write = write;
    tab.dirty = true;
    await app.rest();
    expect(await sync()).toMatchObject(clean);
    for (const text of [tab.text, await read(), f.get(path!)]) expect(text).toBe(both);
  }, 60000);

  test("another program's text over the save waits for the owner", async () => {
    const { app, f, sync, absolute, read } = await synced();
    await app.open();
    await f.setRemote(NOTE, REMOTE);
    const write = app.io.write, elsewhere = BASE.replace("three", "three elsewhere");
    app.io.write = async text => { await write(text); await fs.writeFile(absolute, elsewhere); };
    await expect(sync()).rejects.toThrow("changed as Obsidian saved");
    expect(await sync()).toMatchObject({ status: "approval", approvals: [{ direction: "rollback", paths: [NOTE] }] });
    expect(await read()).toBe(elsewhere);
    expect(f.get(NOTE)).toBe(REMOTE);
  }, 60000);

  test("typing goes on while the update is saved", async () => {
    const { app, f, sync, read } = await synced();
    const tab = await app.open();
    tab.cursor = { line: 4, ch: 5 };
    await f.setRemote(NOTE, REMOTE);
    const write = app.io.write;
    let later: Promise<void> | undefined;
    app.io.write = async text => { await write(text); if (!later) { tab.type(" typed"); later = tab.save(); } };
    expect(await sync()).toMatchObject(clean);
    await later;
    await sync();
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE.replace("three", "three typed"));
  }, 60000);

  test.each([["merges", { line: 4, ch: 5 }], ["conflicts", { line: 0, ch: 0 }]])(
    "with a slow GitHub, an update that %s waits for a pause in typing and holds up nothing else", async (kind, cursor) => {
      const { app, f, sync, read } = await synced();
      const tab = await app.open(), { tree } = f.ports.git;
      f.ports.git.tree = async (...args) => { await new Promise(resolve => setTimeout(resolve, 300)); return tree(...args); };
      const scheduler = new Scheduler(async () => syncResult(await sync()));
      const stops = [() => scheduler.stop()];
      try {
        app.modified = () => scheduler.edit();
        scheduler.foreground(true);
        tab.cursor = cursor;
        await f.setRemote(NOTE, REMOTE);
        await f.setRemote("z.md", "other\n");
        let typed = "", saving: ReturnType<typeof setTimeout> | undefined;
        const typing = setInterval(() => {
          typed += "word ";
          tab.type("word ");
          if (!saving) saving = setTimeout(() => { saving = undefined; void tab.save(); }, 2000); // as Obsidian does
        }, 80);
        stops.push(() => clearInterval(typing), () => clearTimeout(saving));
        scheduler.enable(true);
        await new Promise(resolve => setTimeout(resolve, 7000));
        clearInterval(typing);
        const own = kind === "merges" ? BASE.replace("three", "three" + typed) : typed + BASE;
        expect(tab.text).toBe(own);
        expect(typed.length).toBeGreaterThan(200);
        expect((await fs.readdir(mac.root)).sort()).toEqual([NOTE, "z.md"]);
        // Obsidian saves within two seconds, and sync follows two later.
        await vi.waitFor(() => expect(scheduler.snapshot()).toMatchObject({ state: "Idle", lastRetry: { resolved: true } }), { timeout: 10000 });
        const both = kind === "merges" ? REMOTE.replace("three", "three" + typed) : REMOTE;
        for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(both);
        expect((await fs.readdir(mac.root)).sort()).toEqual(kind === "merges" ? [NOTE, "z.md"] : [copy, NOTE, "z.md"]);
        if (kind !== "merges") expect(f.get(copy)).toBe(own);
      } finally { for (const stop of stops) stop(); }
    }, 60000);

  test("an edit by another program that leaves size and time as they were stays", async () => {
    const { app, f, sync, absolute, read } = await synced();
    const tab = await app.open(), written = writes(app), outside = BASE.replace("two", "TWO");
    await f.setRemote(NOTE, REMOTE);
    atChange(f, () => { writeFileSync(absolute, outside); utimesSync(absolute, AGO, AGO); });
    expect(await sync()).toMatchObject(waits);
    expect([tab.text, await read()]).toEqual([BASE, outside]);
    expect(written).toEqual([]);
  }, 60000);

  test("typing that starts just before the change is left alone", async () => {
    const { app, f, sync, read } = await synced();
    const tab = await app.open(), written = writes(app);
    await f.setRemote(NOTE, REMOTE);
    atChange(f, () => tab.type("typed "));
    expect(await sync()).toMatchObject(waits);
    expect([tab.text, await read()]).toEqual(["typed " + BASE, BASE]);
    expect(written).toEqual([]);
  }, 60000);

  describe("with typed text that conflicts", () => {
    const typed = "typed " + BASE;
    async function conflicting() {
      const note = await synced(), tab = await note.app.open();
      tab.type("typed ");
      await note.app.rest();
      await note.f.setRemote(NOTE, REMOTE);
      return { ...note, tab };
    }
    /** After the app starts again, without its tabs. */
    async function recovered({ app, f, sync }: Awaited<ReturnType<typeof conflicting>>) {
      app.tabs.length = 0;
      expect(await sync()).toMatchObject({ conflicts: [{ path: NOTE, copy }] });
      await sync();
      expect(await fs.readFile(mac.root + "/" + copy, "utf8")).toBe(typed);
      expect(f.get(copy)).toBe(typed);
      expect(f.get(NOTE)).toBe(REMOTE);
    }

    test("a crash right after the editor changed loses nothing", async () => {
      const note = await conflicting(), { app, f, sync, tab, read } = note;
      const show = tab.setViewData.bind(tab), { save } = f.ports.store;
      let safe: string[] | undefined;
      tab.setViewData = next => {
        show(next);
        // From here on nothing reaches the disk.
        app.io.write = f.ports.store.save = async () => { throw new Error("crash"); };
        app.io.read = async () => { throw new Error("crash"); };
      };
      await expect(sync()).rejects.toThrow("crash");
      safe = await durable(f);
      expect(tab.text).toBe(REMOTE);
      expect(await read()).toBe(typed);
      expect(safe.filter(text => text === typed).length).toBeGreaterThanOrEqual(3); // note, copy and journal
      f.ports.store.save = save;
      await recovered(note);
    }, 60000);

    test("a failing journal save loses nothing", async () => {
      const note = await conflicting(), { f, sync } = note, { save } = f.ports.store;
      f.ports.store.save = async state => {
        if (f.state?.pending?.kind === "local" && f.state.pending.action.path === NOTE) throw new Error("disk full");
        await save(state);
      };
      await expect(sync()).rejects.toThrow("disk full");
      expect(await durable(f)).toContain(typed);
      f.ports.store.save = save;
      await recovered(note);
    }, 60000);

    test.each(["an unexpected version on disk", "a failed flush"])("%s stays unconfirmed", async fault => {
      const note = await conflicting(), { app, f, sync, absolute, base } = note, before = base();
      if (fault.includes("flush")) {
        const open = vi.mocked(disk.open).getMockImplementation?.() ?? disk.open;
        vi.spyOn(disk, "open").mockImplementation(async (path, ...args) => {
          const file = await open(path, ...args);
          if (path === absolute) file.sync = async () => { throw new Error("EIO"); };
          return file;
        });
      } else {
        const { write } = app.io;
        app.io.write = async text => { await write(text); if (text === REMOTE) await fs.writeFile(absolute, "elsewhere\n"); };
      }
      await expect(sync()).rejects.toThrow(fault.includes("flush") ? "EIO" : "changed as Obsidian saved");
      expect(base()).toBe(before);
      expect(f.state!.pending).toMatchObject({ kind: "local", action: { path: NOTE, copy } });
      expect(await durable(f)).toContain(typed);
      await recovered(note);
    }, 60000);

    test("a refused save of the update still reports the copy", async () => {
      const { app, f, sync, tab, read } = await conflicting(), { write } = app.io;
      app.io.write = async () => { app.io.write = write; throw new Error("EBUSY"); };
      expect(await sync()).toMatchObject({ ...waits, conflicts: [{ path: NOTE, copy }] });
      expect(await sync()).toMatchObject({ open: [NOTE] }); // and makes no second one
      await app.rest();
      expect(await sync()).toMatchObject({ status: "synced" });
      for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE);
      expect(f.get(copy)).toBe(typed);
      expect((await fs.readdir(mac.root)).sort()).toEqual([copy, NOTE]);
    }, 60000);
  });

  describe("deleted on GitHub", () => {
    /** Obsidian lists a deleted note for a moment. Acts then, as the owner can. */
    function noticing({ app, absolute }: Awaited<ReturnType<typeof synced>>, act = () => {}) {
      let looks = 0;
      app.listed = () => {
        if (!app.tabs.length || existsSync(absolute)) return [];
        if (++looks === 1) act();
        if (looks < 3) return [{ path: app.file.path }];
        app.gone();
        return [];
      };
    }
    const gone = async ({ f, sync, absolute }: Awaited<ReturnType<typeof synced>>, path = NOTE) => {
      expect(await sync()).toMatchObject(clean);
      expect([existsSync(absolute), f.get(path)]).toEqual([false, undefined]);
      expect(f.state!.pending).toBeUndefined();
      expect(f.remote.entries).toEqual([]);
    };

    test("it goes once every tab is at rest", async () => {
      const note = await synced();
      await note.app.open();
      (await note.app.open()).mode = "preview";
      noticing(note);
      await note.f.setRemote(NOTE, null);
      await gone(note);
    }, 60000);

    test("unsaved text in any tab keeps it, and wins once saved", async () => {
      const { app, f, sync, read } = await synced();
      const tab = await app.open(), written = writes(app);
      await app.open();
      tab.type("typed ");
      await f.setRemote(NOTE, null);
      await f.setRemote("z.md", "other\n");
      expect(await sync()).toMatchObject(waits);
      expect([tab.text, await read(), written]).toEqual(["typed " + BASE, BASE, []]);
      expect(await fs.readFile(mac.root + "/z.md", "utf8")).toBe("other\n");
      expect(f.state!.pending).toBeUndefined();
      await tab.save();
      expect(await sync()).toMatchObject(clean);
      for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe("typed " + BASE);
    }, 60000);

    test("text typed just before the change keeps it", async () => {
      const { app, f, sync, read } = await synced(), tab = await app.open();
      await f.setRemote(NOTE, null);
      atChange(f, () => tab.type("typed "));
      expect(await sync()).toMatchObject(waits);
      expect([tab.text, await read()]).toEqual(["typed " + BASE, BASE]);
      expect(mac.helper).not.toHaveBeenCalled();
    }, 60000);

    test("a note opened just before the change is looked at anew", async () => {
      const { app, f, sync, read } = await synced();
      await f.setRemote(NOTE, null);
      const { process } = mac.host.adapter;
      mac.host.adapter.process = async (path, change) => {
        if (!app.tabs.length) (await app.open()).type("typed ");
        return process(path, change);
      };
      expect(await sync()).toMatchObject(waits);
      expect([app.tabs[0]!.text, await read()]).toEqual(["typed " + BASE, BASE]);
      expect(mac.helper).not.toHaveBeenCalled();
    }, 60000);

    test.each(["before", "during"])("text typed until Obsidian notices becomes a conflict copy, in a note opened %s the sync", async when => {
      const note = await synced(), { app, f, sync, absolute } = note;
      if (when === "before") for (let n = 0; n < 2; n++) await app.open();
      else {
        const { replace } = f.ports.vault;
        f.ports.vault.replace = (...args) => {
          const deleting = replace.apply(f.ports.vault, args); // it is still closed as this begins
          if (!app.tabs.length && !args[2]) void app.open();
          return deleting;
        };
      }
      noticing(note, () => app.tabs[0]!.type("typed "));
      await f.setRemote(NOTE, null);
      expect(await sync()).toMatchObject({ status: "synced", conflicts: [{ path: NOTE, copy }] });
      expect([existsSync(absolute), f.get(NOTE)]).toEqual([false, undefined]);
      for (const text of [await fs.readFile(mac.root + "/" + copy, "utf8"), f.get(copy)]) expect(text).toBe("typed " + BASE);
      expect(await sync()).toMatchObject({ status: "synced", approvals: [] });
      expect(await fs.readdir(mac.root)).toEqual([copy]);
    }, 60000);

    test("an editor inside another view keeps it until left", async () => {
      const note = await synced(), { app, f, sync, read } = note;
      app.workspace.activeEditor = { file: app.file };
      await f.setRemote(NOTE, null);
      expect(await sync()).toMatchObject(waits);
      expect(await read()).toBe(BASE);
      app.workspace.activeEditor = null;
      await gone(note);
    }, 60000);

    // Their views, if any, never hold the exact text of the file. That must not look like typing.
    test.each([
      ["an image", "i.png", "image", "\uFFFDPNG", null],
      ["a note with a byte order mark, other line endings and odd characters", NOTE, "markdown", "\uFEFFa\r\nb\0\uFFFD\n", "a\nb\0\uFFFD\n"],
      ["an empty canvas", "c.canvas", "canvas", "", "{}"],
      ["a formatted canvas", "c.canvas", "canvas", '{ "nodes": [] }', '{"nodes":[]}'],
    ])("%s goes although it is open", async (_, path, type, base, held) => {
      const note = await synced(base, path), tab = await note.app.open(type);
      if (held === null) Object.assign(tab, { getViewData: undefined });
      else tab.text = held;
      noticing(note);
      await note.f.setRemote(path, null);
      await gone(note, path);
    }, 60000);

    test("a base goes, and what its view alone holds is kept in a copy", async () => {
      const path = "b.base", held = "views: changed\n";
      const note = await synced("views:  [] # by hand\n", path), { app, f, sync, absolute } = note;
      (await app.open("bases")).text = held;
      noticing(note);
      await f.setRemote(path, null);
      const { conflicts, status } = await sync();
      expect([status, conflicts.length, existsSync(absolute)]).toEqual(["synced", 1, false]);
      expect(f.get(conflicts[0]!.copy)).toBe(held);
    }, 60000);

    // The other program writes after the last check. Its edit is found in quarantine.
    test.each([
      ["a note typed in", NOTE, "markdown", "typed ", "other program\n", 2],
      ["a base shown in another format", "b.base", "bases", "", "other program\n", 2],
      ["a note typed in, with the same text", NOTE, "markdown", "typed ", "typed " + BASE, 1],
    ] as const)("%s and another program's edit are both kept", async (_, path, type, word, other, copies) => {
      const note = await synced(BASE, path), { app, f, sync, absolute } = note, tab = await app.open(type);
      if (type === "bases") tab.text = "views: changed\n";
      noticing(note, () => { if (word) tab.type(word); });
      await fs.writeFile(mac.outside + "/other", other);
      mac.race({ move: `cat '${mac.outside}/other' > '${absolute}'` });
      await f.setRemote(path, null);
      const { status, conflicts } = await sync();
      expect([status, existsSync(absolute), f.get(path)]).toEqual(["synced", false, undefined]);
      const kept = [...new Set([other, word ? word + BASE : "views: changed\n"])].sort();
      expect(kept).toHaveLength(copies);
      expect(conflicts.map(c => f.get(c.copy)).sort()).toEqual(kept);
      const files = (await fs.readdir(mac.root)).map(name => fs.readFile(mac.root + "/" + name, "utf8"));
      expect((await Promise.all(files)).sort()).toEqual(kept);
      expect(await mac.held()).toEqual({});
      expect(await sync()).toMatchObject({ status: "synced", approvals: [] });
    }, 60000);

    test.each(["at rest", "typed in"])("on Windows, a note %s is checked with its file locked", async state => {
      const note = await synced(), { app, f, sync, absolute, read } = note, tab = await app.open();
      noticing(note);
      vi.spyOn(windows, "windowsPath").mockReturnValue(true);
      f.ports.vault = new Notes(note.host as unknown as Vault, disk as never, "win32", app.editors);
      vi.spyOn(windows, "deleteWindows").mockImplementation(async (_root, _path, _size, _hash, prepare) => {
        if (state === "typed in") tab.type("typed ");
        await prepare!();
        await fs.rm(absolute);
        return true;
      });
      await f.setRemote(NOTE, null);
      if (state === "at rest") return gone(note);
      expect(await sync()).toMatchObject(waits);
      expect([tab.text, await read()]).toEqual(["typed " + BASE, BASE]);
      expect(f.state!.pending).toBeUndefined();
    }, 60000);
  });

  test.each([
    ["a canvas update that is not valid", "canvas", "{ broken"],
    ["an empty canvas update", "canvas", "{}"],
    ["a view of another plugin", "kanban", '{"nodes":[1]}'],
  ])("%s never replaces the view, and piles up no copies", async (_, type, remote) => {
    const path = "c.canvas", own = '{"nodes":[],"edges":[2]}';
    const { app, f, sync, read } = await synced('{"nodes":[],"edges":[]}', path);
    const tab = await app.open(type), show = tab.setViewData.bind(tab);
    tab.setViewData = next => {
      if (Object.keys(JSON.parse(next)).length && type === "canvas" || next === own) show(next); // as Obsidian does
    };
    tab.setViewData(own);
    await app.rest();
    await f.setRemote(path, remote);
    for (let n = 0; n < 2; n++) expect(await sync()).toMatchObject({ ...waits, open: [path] });
    expect([tab.text, await read()]).toEqual([own, own]);
    expect(await fs.readdir(mac.root)).toEqual([path]);
  }, 60000);

  test("an update that a canvas does not take is undone", async () => {
    const path = "c.canvas", own = '{"nodes":[],"edges":[]}';
    const { app, f, sync, read } = await synced(own, path);
    const tab = await app.open("canvas"), other = await app.open("canvas"), show = other.setViewData.bind(other);
    other.setViewData = next => { if (next !== "{}") show(next); };
    await f.setRemote(path, "{}");
    expect(await sync()).toMatchObject({ ...waits, open: [path] });
    for (const text of [tab.text, other.text, await read()]) expect(text).toBe(own);
  }, 60000);

  test("a write-protected note that conflicts waits without making copies", async () => {
    const { app, f, sync, absolute, read } = await synced();
    const tab = await app.open();
    tab.type("typed ");
    await app.rest();
    await f.setRemote(NOTE, REMOTE);
    const open = vi.mocked(disk.open).getMockImplementation?.() ?? disk.open;
    const denied = vi.spyOn(disk, "open").mockImplementation(async (path, flags, ...args) => {
      if (path === absolute && Number(flags) & fs.constants.O_RDWR) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return open(path, flags, ...args);
    });
    for (let n = 0; n < 3; n++) expect(await sync()).toMatchObject(waits);
    expect(await fs.readdir(mac.root)).toEqual([NOTE]);
    expect(f.remote.entries.map(e => e.path)).toEqual([NOTE]);
    denied.mockImplementation(open as typeof disk.open);
    expect(await sync()).toMatchObject({ status: "synced", conflicts: [{ path: NOTE, copy }] });
    for (const text of [tab.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE);
  }, 60000);

  describe("while a note waits", () => {
    test("saving it again and again does not hold up another one's upload or deletion", async () => {
      const { app, f, sync, read } = await synced(), tab = await app.open();
      await fs.writeFile(mac.root + "/a.md", "a\n");
      await fs.writeFile(mac.root + "/b.md", "b\n");
      expect((await sync()).status).toBe("synced");
      tab.type("typed ");
      await f.setRemote(NOTE, REMOTE);
      await fs.writeFile(mac.root + "/a.md", "edited\n");
      await fs.rm(mac.root + "/b.md");
      const { prepare } = f.ports.git;
      let commits = 0;
      f.ports.git.prepare = async (...args) => { commits++; tab.type("word "); await tab.save(); return prepare(...args); };
      expect(await sync()).toMatchObject(waits);
      expect(commits).toBe(1);
      expect([f.get("a.md"), f.get("b.md"), f.get(NOTE)]).toEqual(["edited\n", undefined, REMOTE]);
      expect(await read()).toBe(tab.text);
      expect((await fs.readdir(mac.root)).sort()).toEqual(["a.md", NOTE]);
    }, 60000);

    test("moving all the text of a deleted note into it holds back that deletion", async () => {
      const { app, f, sync, read } = await synced(), tab = await app.open(), moved = "moved\n";
      await fs.writeFile(mac.root + "/b.md", moved);
      expect((await sync()).status).toBe("synced");
      tab.type("typed ");
      await f.setRemote(NOTE, REMOTE);
      await fs.rm(mac.root + "/b.md");
      const { prepare } = f.ports.git;
      f.ports.git.prepare = async (...args) => { tab.setViewData(moved); await tab.save(); return prepare(...args); };
      expect(await sync()).toMatchObject({ status: "retry", open: [NOTE] });
      expect([await read(), f.get("b.md")]).toEqual([moved, moved]);
    }, 60000);
  });

  test("a note renamed here with the same text as a waiting one is uploaded", async () => {
    const { app, f, sync } = await synced("same\n"), tab = await app.open();
    await fs.writeFile(mac.root + "/a.md", "same\n");
    expect((await sync()).status).toBe("synced");
    tab.type("typed ");
    await f.setRemote(NOTE, "from GitHub\n");
    await fs.rename(mac.root + "/a.md", mac.root + "/b.md");
    await fs.writeFile(mac.root + "/c.md", "mine\n");
    expect(await sync()).toMatchObject(waits);
    expect([f.get("a.md"), f.get("b.md"), f.get("c.md")]).toEqual([undefined, "same\n", "mine\n"]);
    expect(f.state!.pending).toBeUndefined();
  }, 60000);

  test("a link to a named pipe, there before the note is looked at, does not stall Obsidian", async () => {
    const { app, f, sync, absolute } = await synced();
    const tab = await app.open(), pipe = mac.outside + "/pipe";
    execFileSync("mkfifo", [pipe]);
    await f.setRemote(NOTE, REMOTE);
    const { scan } = f.ports.vault, { process } = mac.host.adapter;
    f.ports.vault.scan = async (...args) => {
      const found = await scan.apply(f.ports.vault, args);
      f.ports.vault.scan = scan;
      await fs.rm(absolute);
      await fs.symlink(pipe, absolute);
      return found;
    };
    // The real read would never return.
    mac.host.adapter.process = async () => { throw new Error("Obsidian read the pipe"); };
    const read = vi.spyOn(mac.host.adapter, "process");
    await sync().catch(() => {});
    expect(read).not.toHaveBeenCalled();
    expect(tab.text).toBe(BASE);
    mac.host.adapter.process = process;
  }, 20000);

  test.each(["a link", "a named pipe"])("%s in the note's place is neither followed nor waited for", async kind => {
    const { app, f, sync, absolute } = await synced();
    const tab = await app.open(), outside = mac.outside + "/other.md";
    await fs.writeFile(outside, BASE);
    await f.setRemote(NOTE, REMOTE);
    // Swapped as soon as the intent is in the journal, before the plugin opens the note.
    const { save } = f.ports.store;
    f.ports.store.save = async state => {
      await save(state);
      if (!state.pending) return;
      f.ports.store.save = save;
      await fs.rm(absolute);
      if (kind === "a link") await fs.symlink(outside, absolute);
      else execFileSync("mkfifo", [absolute]);
    };
    if (kind === "a link") expect(await sync()).toMatchObject(waits);
    else await expect(sync()).rejects.toThrow();
    expect(tab.text).toBe(BASE);
    expect(await fs.readFile(outside, "utf8")).toBe(BASE);
  }, 20000);

  test.each(["a link", "a named pipe"])("%s that takes the note's place as it is saved is not taken for the note", async kind => {
    const { app, f, sync, absolute, base } = await synced(), before = base();
    await app.open();
    await f.setRemote(NOTE, REMOTE);
    const outside = mac.outside + "/other.md", { write } = app.io;
    app.io.write = async text => {
      await write(text);
      await fs.rename(absolute, outside);
      if (kind === "a link") await fs.symlink(outside, absolute);
      else execFileSync("mkfifo", [absolute]);
    };
    await expect(sync()).rejects.toThrow();
    expect(base()).toBe(before);
    expect(f.state!.pending).toMatchObject({ action: { path: NOTE } });
  }, 20000);

  test("a save cut short is not taken for the update", async () => {
    const { app, f, sync, read, base } = await synced(), before = base();
    await app.open();
    await f.setRemote(NOTE, REMOTE);
    // It holds the whole change and an unchanged line. Merging the update into it would change nothing.
    const cut = "one from GitHub\n\ntwo\n";
    app.io.write = async () => { await fs.writeFile(mac.root + "/" + NOTE, cut); throw new Error("ENOSPC"); };
    await expect(sync()).rejects.toThrow("changed as Obsidian saved");
    expect(base()).toBe(before);
    app.tabs.length = 0;
    expect(await sync()).toMatchObject({ status: "approval", approvals: [{ direction: "rollback", paths: [NOTE] }] });
    expect(await read()).toBe(cut);
    expect(f.get(NOTE)).toBe(REMOTE);
  }, 60000);

  test.each([
    ["before Obsidian's save", BASE],
    ["during it", "one fr"],
    ["after it", REMOTE.replace("three", "three typed")],
  ])("a crash %s leaves the note to recovery", async (_, left) => {
    const { app, f, sync, read, base } = await synced();
    await app.open();
    const before = base();
    await f.setRemote(NOTE, REMOTE);
    app.io.write = async () => { await fs.writeFile(mac.root + "/" + NOTE, left); throw new Error("crash"); };
    const store = f.ports.store.save;
    f.ports.store.save = async state => {
      if (f.state?.pending && !state.pending) throw new Error("crash"); // the journal never hears of it
      await store(state);
    };
    await expect(sync()).rejects.toThrow();
    expect(base()).toBe(before);
    expect(f.state!.backups!.map(b => new TextDecoder().decode(b.bytes))).toEqual(expect.arrayContaining([BASE, REMOTE]));
    f.ports.store.save = store;
    app.tabs.length = 0;
    // A difference from the update could be a torn write, so it waits for the owner.
    expect(await sync()).toMatchObject({ status: "approval", approvals: [{ direction: "rollback", paths: [NOTE] }] });
    expect(await read()).toBe(left);
    expect(f.get(NOTE)).toBe(REMOTE);
  }, 60000);

  test("every open of an open note refuses links in its whole path", async () => {
    const { app, f, sync, absolute } = await synced();
    await app.open();
    await f.setRemote(NOTE, REMOTE);
    const flags: unknown[] = [], open = vi.mocked(disk.open).getMockImplementation?.() ?? disk.open;
    vi.spyOn(disk, "open").mockImplementation(async (path, ...args) => {
      if (path === absolute && f.state?.pending) flags.push(args[0]);
      return open(path, ...args);
    });
    expect(await sync()).toMatchObject(clean);
    expect(flags.length).toBeGreaterThan(1);
    for (const flag of flags) expect(Number(flag) & 0x20000000, String(flag)).toBeTruthy();
  }, 60000);

  test("an editor inside another view keeps its own note waiting, and nothing else", async () => {
    const { app, f, sync, read } = await synced();
    app.workspace.activeEditor = { file: app.file };
    await f.setRemote(NOTE, REMOTE);
    await f.setRemote("z.md", "other\n");
    expect(await sync()).toMatchObject(waits);
    expect(await read()).toBe(BASE);
    expect(await fs.readFile(mac.root + "/z.md", "utf8")).toBe("other\n");
    expect(f.state!.pending).toBeUndefined();
    app.workspace.activeEditor = null;
    expect(await sync()).toMatchObject(clean);
    expect(await read()).toBe(REMOTE);
  }, 60000);

  test("a note opened just before the native change is updated in its editor instead", async () => {
    const { app, f, sync, read } = await synced();
    await f.setRemote(NOTE, REMOTE);
    const process = mac.host.adapter.process;
    let tab: Awaited<ReturnType<typeof app.open>> | undefined;
    mac.host.adapter.process = async (path, change) => {
      if (!tab) { tab = await app.open(); tab.cursor = { line: 4, ch: 5 }; tab.type(" typed"); }
      return process(path, change);
    };
    expect(await sync()).toMatchObject(waits);
    expect(mac.helper).not.toHaveBeenCalled();
    expect([tab!.text, await read()]).toEqual([BASE.replace("three", "three typed"), BASE]);
    await app.rest();
    expect(await sync()).toMatchObject(clean);
    for (const text of [tab!.text, await read(), f.get(NOTE)]) expect(text).toBe(REMOTE.replace("three", "three typed"));
    expect(await mac.held()).toEqual({});
  }, 60000);
});
