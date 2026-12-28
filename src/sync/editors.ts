import type { App, EditorPosition, MarkdownView, TextFileView } from "obsidian";
import { diffIndices } from "node-diff3";

// An editor keeps neither the byte order mark nor the line endings.
const plain = (text: string) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
const isMarkdown = (view: TextFileView): view is MarkdownView => view.getViewType() === "markdown";

/** Whether a view holds this text. A canvas formats its JSON anew, and shows an empty file as {}. */
function holds(view: TextFileView, text: string) {
  const held = view.getViewData();
  if (held === plain(text)) return true;
  if (isMarkdown(view)) return false;
  try { return JSON.stringify(JSON.parse(held)) === JSON.stringify(JSON.parse(text || "{}")); }
  catch { return false; }
}

/** Shows a new version, moving neither the cursor nor the scroll position. */
function show(view: TextFileView, next: string) {
  if (!isMarkdown(view) || view.getMode() !== "source") return view.setViewData(next, false);
  // This is how Obsidian itself shows a changed file, but it replaces everything between the first
  // and the last difference, which can hold the cursor. So change one place at a time, from the end.
  const lines = view.getViewData().split("\n"), incoming = next.split("\n");
  const changes = diffIndices(lines, incoming);
  const cursors = view.editor.listSelections();
  for (const { buffer1: [at, removed], buffer2: [from, added] } of [...changes].reverse()) {
    lines.splice(at, removed, ...incoming.slice(from, from + added));
    view.setViewData(lines.join("\n"), false);
  }
  // It also moves a cursor on the line after an added or removed one. Put it back.
  const moved = ({ line, ch }: EditorPosition) => {
    let shift = 0;
    for (const { buffer1: [at, removed], buffer2: [, added] } of changes) {
      if (line < at) break;
      if (line < at + removed) return null; // within a change, where Obsidian knows better
      shift += added - removed;
    }
    return { line: line + shift, ch };
  };
  const wanted = cursors.flatMap(c => {
    const anchor = moved(c.anchor), head = moved(c.head);
    return anchor && head ? [{ anchor, head }] : [];
  });
  if (wanted.length === cursors.length && JSON.stringify(wanted) !== JSON.stringify(view.editor.listSelections()))
    view.editor.setSelections(wanted);
}

/**
 * Notes that are open in Obsidian. An update changes such a note in its editor, never under it:
 * Obsidian would have to read the file again, and text typed or saved meanwhile could undo the
 * update or be lost. It waits until the note is at rest, so no editor holds text that is not on
 * disk. So does a deletion, since Obsidian drops unsaved text with the file. Uses only Obsidian's
 * public API.
 */
export class Editors {
  constructor(private app: Pick<App, "workspace">) {}

  /**
   * Every tab showing the note as text, in all windows. A tab not loaded yet reads the file later.
   * The active one comes last, also to save the update: each save makes tabs that are done saving
   * read the file again, and what the owner types there meanwhile could be lost.
   */
  private views(path: string) {
    const views: TextFileView[] = [];
    const { activeEditor } = this.app.workspace;
    const typedIn = (view: TextFileView) => Number(isMarkdown(view) && view === activeEditor);
    this.app.workspace.iterateAllLeaves(({ view }) => {
      const { file, getViewData, setViewData, save } = view as Partial<TextFileView>;
      if (file?.path === path && getViewData && setViewData && save) views.push(view as TextFileView);
    });
    return views.sort((a, b) => typedIn(a) - typedIn(b));
  }

  /** An editor inside another view, such as a canvas card. The public API can't save it. */
  private embedded(path: string) {
    const active = this.app.workspace.activeEditor;
    return active?.file?.path === path && !this.views(path).includes(active as MarkdownView);
  }

  isOpen(path: string) { return this.views(path).length > 0 || this.embedded(path); }

  /**
   * Whether every editor of the note holds just this text of the file. A base is written anew in ways
   * that can't be compared, so it would hold up a deletion forever. unsaved() keeps its text instead.
   */
  agree(path: string, text: string, deleting = false) {
    return !this.embedded(path) &&
      this.views(path).every(view => holds(view, text) || deleting && view.getViewType() === "bases");
  }

  /** What a tab holds beyond this text of the file. The last one typed in counts. */
  unsaved(path: string, text: string) {
    return this.views(path).filter(view => !holds(view, text)).at(-1)?.getViewData();
  }

  /** Whether an update is sure to be shown. Other plugins' views may not take one. */
  canShow(path: string, text: string) {
    return this.views(path).every(view => {
      if (isMarkdown(view)) return true;
      try { return view.getViewType() === "canvas" && Object.keys(JSON.parse(text) as object).length > 0; }
      catch { return false; }
    });
  }

  /**
   * Shows an update in every tab and has Obsidian save it, in one synchronous step. Returns the
   * text being saved. Null, with nothing changed, if an editor can't show the update. The caller has
   * just seen that all of them hold the text before it.
   */
  update(path: string, before: string, after: string): { text: string; saved: Promise<unknown> } | null {
    const views = this.views(path);
    if (!views.length) return null;
    try { for (const view of views) show(view, plain(after)); } catch { /* checked next */ }
    if (!this.agree(path, after)) {
      // For example a canvas that is not valid. No tab may save it.
      for (const view of views) show(view, plain(before));
      return null;
    }
    const text = views.at(-1)!.getViewData();
    // Each tab must save, or it would merge the new file into text that already has the update.
    return { text, saved: Promise.all(views.map(view => view.save().catch(() => view.requestSave()))) };
  }
}
