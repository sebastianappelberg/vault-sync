import type { App } from "obsidian";
import { Editors } from "../src/sync/editors";

interface Cursor { line: number; ch: number }

interface Files {
  /** Obsidian's queue of file operations. */
  queue<T>(call: () => Promise<T>): Promise<T>;
  known(): { mtime: number; size: number };
  read(): Promise<string>;
  write(text: string): Promise<void>;
  /** Makes the last change of the file an old one. */
  age(): void;
}

/**
 * Obsidian's tabs and file events for one note, over any files. A tab saves and reloads as TextFileView
 * does in Obsidian 1.16, and shows a changed file as its Markdown editor does.
 */
export function obsidian(path: string, { queue, known, read, write, age }: Files) {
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
  const io = { read, write };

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
      this.saving = queue(async () => { await io.write(text); look(); });
      try { await this.saving; } catch (error) { this.last = last; throw error; } finally { this.saving = undefined; }
    }
    async load() {
      this.last = await queue(io.read);
      this.text = this.last.replace(/\r\n/g, "\n");
    }
    async onModify() {
      if (this.saving) return;
      this.reloads++;
      const next = await queue(io.read), last = this.last!;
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
      age();
      look();
      await queue(async () => {});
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
