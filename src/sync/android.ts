import type { Vault as Host } from "obsidian";
import type { Held, ReplaceOutcome, Rescue } from "../engine";
import { blobSha, same } from "../engine/content";
import { SyncError } from "./error";

// Android has no descriptors, locks or flushes, only Obsidian's adapter. A note
// is moved here by name and judged by what is read back. One hidden folder is
// reused, as nothing documents that removing a folder spares what is in it.
const folder = ".forge-vault-sync-held";
const name = /^\.forge-vault-sync-held\/(\d+)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.held$/;
// Differs each time Obsidian starts, but not when only the plugin does.
const session = () => String(Math.floor(performance.timeOrigin));

export interface AndroidVault {
  adapter: Pick<Host["adapter"], "exists" | "mkdir" | "readBinary" | "remove" | "rename" | "stat">;
  /** Nothing has this name, in any spelling. */
  absent(path: string): Promise<boolean>;
  /** The exact path still holds this note. */
  unchanged(path: string, expected: Uint8Array): Promise<boolean>;
  /** Obsidian lists a file or folder at this path, in any spelling. */
  indexed(path: string): boolean;
  /** Have Obsidian move the note, if it is not open or at rest just before. False if nothing was asked. */
  move(path: string, place: string, expected: Uint8Array): Promise<boolean>;
  /** Obsidian's tabs follow a moved note. Have them drop it, as they do a deleted one. */
  close(place: string): Promise<void>;
  /** Notice Obsidian giving the path or a folder above it another spelling. */
  watchSpelling(path: string): { changed(): boolean; stop(): void };
}

// Missing needs two answers that agree, since a cleared place decides recovery.
async function inspect({ adapter }: AndroidVault, path: string): Promise<Uint8Array | "folder" | null> {
  const stat = await adapter.stat(path);
  if (!stat) {
    if (await adapter.exists(path)) throw new Error("Unreadable");
    return null;
  }
  if (!await adapter.exists(path, true)) throw new Error("Wrong spelling");
  if (stat.type === "folder") return "folder";
  const bytes = new Uint8Array(await adapter.readBinary(path));
  if (stat.type !== "file" || bytes.length !== stat.size) throw new Error("Unreadable");
  return bytes;
}

/** Make sure the folder exists and name a fresh slot in it for the journal. */
export async function prepareAndroid(vault: AndroidVault): Promise<string> {
  try {
    if (!await inspect(vault, folder)) await vault.adapter.mkdir(folder);
    const held = `${folder}/${session()}-${crypto.randomUUID()}.held`;
    if (name.test(held) && await inspect(vault, folder) === "folder" && !await inspect(vault, held)) return held;
  } catch { /* reported below */ }
  throw new SyncError(`Could not prepare the hidden folder ${folder} in this vault. Check free space and that no file has this name, then sync again.`);
}

const invalid = () => new SyncError("Invalid held note in the journal. Preserve device storage for recovery.");
const uninspected = (held: string, path: string) =>
  new SyncError(`The note that was at ${path} may be held in this vault as ${held}, but could not be checked. Nothing was deleted. Restart Obsidian and sync again. If this continues, save ${path} from Recovery versions in settings, then use a file manager that shows hidden files to look at the held item.`);

// Only a folder that took the note's name, and only onto a free name. A held
// note is never moved back: no rename here refuses a name taken meanwhile.
async function putBack(vault: AndroidVault, held: string, path: string) {
  try {
    if (await vault.absent(path)) {
      await vault.adapter.rename(held, path);
      if (!await inspect(vault, held) && await inspect(vault, path)) return;
    }
  } catch { /* reported below */ }
  throw new SyncError(`An item that was at ${path} is held in this vault as ${held} and could not be put back. Move anything now at ${path} aside and make sure its folder exists, then sync again to finish.`);
}

/** Move a note aside instead of deleting it. "refused" means it stays where it
 * was and trying again this sync is pointless. */
export async function deleteAndroid(vault: AndroidVault, place: string, path: string,
  expected: Uint8Array): Promise<ReplaceOutcome | "refused"> {
  if (!name.test(place)) throw invalid();
  const spelling = vault.watchSpelling(path);
  try {
    // Until the move, any failure means nothing changed. The next scan decides.
    try {
      if (await inspect(vault, folder) !== "folder" || await inspect(vault, place) ||
          !await vault.unchanged(path, expected) || spelling.changed()) return false;
    } catch { return false; }
    // The API documents no order between a rename and Obsidian's saves. A save
    // that lands first is moved along and read back below. One that lands later
    // creates the note again at its path, where the next scan finds it. One that
    // still has the note open reaches the held file, which reclaim watches.
    let failed = false;
    try { if (!await vault.move(path, place, expected)) return false; } catch { failed = true; }
    let item: Awaited<ReturnType<typeof inspect>>;
    try {
      // Scans stop while Obsidian still lists a missing note. Give it a moment.
      for (let i = 0; !failed && i < 40 && vault.indexed(path) && await vault.absent(path); i++)
        await new Promise(resolve => window.setTimeout(resolve, 50));
      item = await inspect(vault, place);
      // A tab may save on its way out. So look only once it has gone.
      if (item && item !== "folder") {
        await vault.close(place);
        item = await inspect(vault, place);
      }
    } catch { throw uninspected(place, path); }
    if (!item) {
      if (failed) return "refused";
      throw uninspected(place, path);
    }
    if (item === "folder") {
      await putBack(vault, place, path);
      return false;
    }
    // The old name also finds a note just renamed to another case. That is the
    // owner's new note, not the deleted one, so keep it as an edit.
    const rescued = spelling.changed() || !same(item, expected);
    return { landed: true, held: item, ...(rescued && { rescued: item }) };
  } finally { spelling.stop(); }
}

/** Inspect an interrupted deletion. Null means the folder was cleared. */
export async function rescueAndroid(vault: AndroidVault, place: string, path: string,
  expected: Uint8Array | null): Promise<Partial<Rescue> | null> {
  if (!name.test(place)) throw invalid();
  let item: Awaited<ReturnType<typeof inspect>>;
  try {
    const parent = await inspect(vault, folder);
    if (!parent) return null;
    if (parent !== "folder") throw new Error("Not a folder");
    item = await inspect(vault, place);
  } catch { throw uninspected(place, path); }
  if (item === "folder") await putBack(vault, place, path);
  return item && item !== "folder" ? { held: item, ...(!same(item, expected) && { rescued: item }) } : {};
}

/** Nothing locks a held note, so a save that began before the move, or an editor
 * that followed it, can still write to it or make it again if it is missing.
 * Neither outlives Obsidian: remove it, or stop looking for it, only after a
 * restart, and not while Obsidian lists it. */
export async function reclaimAndroid(vault: AndroidVault, { place, path, sha }: Held): Promise<Uint8Array | boolean> {
  const started = name.exec(place)?.[1];
  if (!started) throw invalid();
  let item: Awaited<ReturnType<typeof inspect>>;
  try { item = await inspect(vault, place); } catch { throw uninspected(place, path); }
  if (item === "folder") throw uninspected(place, path);
  if (item && await blobSha(item) !== sha) return item;
  if (started === session() || vault.indexed(place)) return false;
  if (!item) return true;
  // Go on tracking it until it is seen to be gone.
  try {
    await vault.adapter.remove(place);
    return !await inspect(vault, place);
  } catch { return false; }
}
