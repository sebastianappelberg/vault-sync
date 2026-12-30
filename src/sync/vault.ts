import { MacOccupiedError, noFollowAny, prepareMac, publishMac, removeEmptyFolderMac, replaceMac, rescueMac, tidyMac, validMacPath } from "./mac";
import { publishLinux, removeEmptyFolderLinux } from "./linux";
import { deleteAndroid, prepareAndroid, reclaimAndroid, rescueAndroid, type AndroidVault } from "./android";
import { sha1 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { DataAdapter, Vault as Host } from "obsidian";
import type { Held, LocalAction, LocalEntry, ReplaceOutcome, Rescue, State, Tracked, Vault } from "../engine";
import { blobSha, same } from "../engine/content";
import { note, noteFolder, obstructsConfig, parents, within } from "../engine/paths";
import { deleteWindows, publishWindows, removeEmptyFolderWindows, replaceWindows, windowsPath } from "./windows";
import { sha256Hex } from "./hash";
import { isSafePath } from "./pathSafety";
import { SyncError } from "./error";
import { node } from "./node";
import { obsidianRun } from "./run";
import type { Editors } from "./editors";

export { linkHelpers, linkUnnamed } from "./linux";
export { RMDIR_MAC_SCRIPT } from "./mac";

const desktop: {
  fs(): {
    constants: { O_RDONLY: number; O_WRONLY: number; O_RDWR: number; O_NONBLOCK?: number };
    lstatSync(path: string): { isFile(): boolean; nlink: number; size: number; mtimeMs: number };
  };
  process(): { platform: string };
} = node;

type Files = Pick<Host, "adapter" | "createBinary" | "createFolder" | "getAllLoadedFiles" | "getFileByPath" | "configDir" | "on" | "offref">;
interface Identity { dev: bigint; ino: bigint; isFile(): boolean; isFIFO(): boolean; isSymbolicLink(): boolean; nlink: bigint }
interface Disk {
  open(path: string, flags: string | number, mode?: number): Promise<{
    fd: number;
    stat(opts: { bigint: true }): Promise<Identity>;
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
    readFile(): Promise<Uint8Array>;
    writeFile(data: Uint8Array): Promise<void>;
    sync(): Promise<void>;
    close(): Promise<void>;
  }>;
  lstat(path: string, options: { bigint: true }): Promise<Identity>;
  realpath?(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean; size: number; nlink: number; mtimeMs?: number }>;
}
interface Item { path: string; kind: "file" | "folder" | "symlink"; size: number; mtime?: number }

// Obsidian's adapters have it on desktop and on mobile, but only the desktop one declares it.
function hasFullPath(adapter: DataAdapter): adapter is DataAdapter & { getFullPath(path: string): string } {
  return typeof (adapter as { getFullPath?: unknown }).getFullPath === "function";
}
export function safe(path: string) {
  return isSafePath(path);
}
function text(bytes: Uint8Array) {
  try {
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!/[\0\uFFFD]/.test(value) && !value.startsWith("\uFEFF")) return value;
  } catch { /* binary */ }
  return null;
}
// As Obsidian reads any file.
const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
const incomplete = () => new SyncError("Incomplete vault scan or unsafe path. Check storage access and file names, then retry.");

export class Notes implements Vault {
  readonly root: string;
  readonly buffered = true;
  readonly visibleOnly = true;
  readonly configDir: string;
  constructor(private host: Files, private disk: Disk | null,
    private platform = disk ? desktop.process().platform : "android",
    private editors?: Editors) {
    this.root = hasFullPath(host.adapter) ? host.adapter.getFullPath("") : "";
    if (!this.root) throw incomplete();
    // Without a path to compare with, nothing could keep this folder out of sync. Nor can it be
    // where the plugin puts notes it deletes, or files it downloads.
    if (!isSafePath(host.configDir, { requireUtf8RoundTrip: true }) ||
        this.pathKey(host.configDir).startsWith(".forge-vault-sync-"))
      throw new SyncError("Unsupported Obsidian configuration folder. Choose a folder inside the vault with a plain name in Obsidian's settings, then restart Obsidian.");
    this.configDir = host.configDir;
    if (disk) return;
    const raw = this.absolute("").replace(/^file:\/\//, "");
    if (this.platform === "ios") {
      // Only the app's own Documents folder. iCloud Drive syncs and evicts files by itself.
      // eslint-disable-next-line no-control-regex -- control characters are refused on purpose
      if (/(^|\/)\.\.(\/|$)/.test(raw) || /[\x00-\x1f]/.test(raw) ||
          !/^(?:\/private)?\/var\/mobile\/Containers\/Data\/Application\/[^/]+\/Documents\/[^/]/.test(raw))
        throw new SyncError("Use an On My iPhone or On My iPad vault, not iCloud Drive.");
    } else if (!/^\/storage\/emulated\/\d+\//.test(raw)) {
      // Android support is limited to emulated shared storage, without filesystem links.
      throw new SyncError("Use Android internal shared storage.");
    }
  }
  pathKey(path: string) { return path.normalize("NFC").toUpperCase().toLowerCase(); }
  private absolute(path: string) {
    return path ? this.root + "/" + path : this.root;
  }

  // Check an already-open handle before consuming any bytes. Check the
  // ancestors last, from leaf to root, so a link moved in before open is
  // visible. Later path swaps cannot redirect the handle.
  private async read(path: string, flags = this.noFollow) {
    if (!this.disk) return new Uint8Array(await this.host.adapter.readBinary(path));
    return this.withFile(path, async file => new Uint8Array(await file.readFile()), flags);
  }

  // Refuses a link anywhere in the path. Without it, a vault opened through a link can
  // still be scanned and pushed. Changes there are refused with a message of their own.
  private get noFollow() { return this.platform === "darwin" ? noFollowAny : 0; }

  // The check can be repeated, to see that the path still names this file.
  private async withFile<T>(path: string, use: (file: Awaited<ReturnType<Disk["open"]>>, check: () => Promise<void>) => Promise<T>,
    flags = 0) {
    const disk = this.disk;
    if (!disk) throw incomplete();
    // Don't wait for a writer if a FIFO took the name. Windows has no such flag.
    const { O_RDONLY, O_NONBLOCK = 0 } = desktop.fs().constants;
    const file = await disk.open(this.absolute(path), O_RDONLY | O_NONBLOCK | flags);
    const check = async () => {
      const actual = await file.stat({ bigint: true });
      const named = await disk.lstat(this.absolute(path), { bigint: true });
      if (!actual.isFile() || actual.nlink !== 1n || !named.isFile() || named.isSymbolicLink() ||
          !actual.ino || actual.ino !== named.ino || actual.dev !== named.dev) throw incomplete();
      await this.checkParents(path);
    };
    try {
      await check();
      return await use(file, check);
    } finally { await file.close(); }
  }

  private async checkParents(path: string) {
    for (const dir of ["", ...parents(path)].reverse()) {
      const stat = await this.disk!.lstat(this.absolute(dir));
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw incomplete();
    }
  }

  private canWindowsReplace(path: string) {
    return !!this.disk && this.platform === "win32" && safe(path) && note(path, this) && windowsPath(this.root, path);
  }

  protected get macReplacer(): typeof replaceMac | undefined {
    return this.platform === "darwin" && desktop.process().platform === "darwin" ? replaceMac : undefined;
  }

  canMacReplace(path: string) {
    return !!this.disk && this.platform === "darwin" && !!this.macReplacer &&
      safe(path) && validMacPath(path) && note(path, this);
  }

  private canAutoReplace(path: string) {
    return this.canWindowsReplace(path) || this.canMacReplace(path);
  }

  // Notes whose move Android or iOS refused this sync. They wait for the owner.
  private refused = new Set<string>();

  private canMobileDelete(path: string) {
    return !this.disk && (this.platform === "android" || this.platform === "ios") && safe(path) && note(path, this) && !this.refused.has(path);
  }

  private get android(): AndroidVault {
    return {
      adapter: this.host.adapter,
      absent: path => this.absent(path),
      unchanged: (path, expected) => this.unchanged(path, expected),
      indexed: path => this.host.getAllLoadedFiles().some(f => this.pathKey(f.path) === this.pathKey(path)),
      move: async (path, place, expected) => {
        const rename = () => this.host.adapter.rename(path, place);
        if (this.editors?.isOpen(path)) {
          let moving: Promise<void> | undefined;
          try {
            // Joins Obsidian's queue in the step that sees the note at rest, right behind it.
            await this.whileAtRest(path, decode(expected), () => { moving = rename(); }, true);
          } catch { /* nothing was asked unless moving is set */ }
          if (!moving) return false;
          await moving;
        } else await rename();
        return true;
      },
      close: async place => {
        const open = () => !!this.editors?.isOpen(place);
        if (!open()) return;
        // Adding nothing changes nothing, but Obsidian looks at the file afterwards.
        try { await this.host.adapter.append(place, ""); } catch { /* its file watcher may tell it too */ }
        for (let i = 0; i < 40 && open(); i++) await new Promise(resolve => window.setTimeout(resolve, 50));
      },
      watchSpelling: path => {
        const names = [...parents(path), path], keys = new Set(names.map(p => this.pathKey(p)));
        let changed = false;
        const ref = this.host.on("rename", ({ path: now }) => {
          if (keys.has(this.pathKey(now)) && !names.includes(now)) changed = true;
        });
        return { changed: () => changed, stop: () => this.host.offref(ref) };
      },
    };
  }

  async quarantine({ path, expected, bytes }: LocalAction) {
    if (expected && !bytes && this.canMobileDelete(path)) return prepareAndroid(this.android);
    // Nothing moves when an open note changes in its editor.
    if (bytes && this.editors?.isOpen(path)) return undefined;
    return expected && this.canMacReplace(path) ? prepareMac(this.root) : undefined;
  }

  rescue(quarantine: string, { path, expected, bytes }: LocalAction): Promise<Partial<Rescue> | null> {
    if (!this.disk) return rescueAndroid(this.android, quarantine, path, expected);
    return rescueMac(quarantine, path, expected, bytes);
  }

  async reclaim(item: Held) {
    if (this.disk) throw new SyncError("Invalid held note in the journal. Preserve device storage for recovery.");
    return reclaimAndroid(this.android, item);
  }

  async tidy(load: () => Promise<State>) {
    if (!this.disk || !this.macReplacer) return;
    try {
      const { pending } = await load();
      await tidyMac(this.root, pending?.kind === "local" ? pending.quarantine : undefined);
    } catch { /* leftovers cost only space */ }
  }

  // Obsidian runs its file operations one at a time, and process is the public
  // way to join that queue. Its callback is synchronous, so a commit inside it
  // starts after any save already writing and finishes before the next begins.
  // It gets the file as it is then.
  // Throwing from the callback makes process skip its own write.
  // Its read waits forever if a FIFO took the name, so watch until it returns.
  private async exclusively(path: string, commit: (text: string) => void) {
    const done = new Error("Committed"), refused = new Error("Refused");
    let timer: number | undefined;
    let ran = false, fifo = false, over = false;
    const stop = () => { over = true; window.clearTimeout(timer); };
    const watch = new Promise<never>((_, reject) => {
      const next = () => {
        timer = window.setTimeout(() => this.releaseFifo(path, () => {
          // The callback has begun or the call has ended. Leave the path alone.
          if (over) return false;
          return fifo = true;
        }).then(() => { if (!over) next(); }, reject), 50);
      };
      if (this.disk) next(); // neither Android's shared storage nor an iOS vault has FIFOs
    });
    try {
      await Promise.race([watch, this.host.adapter.process(path, text => {
        stop();
        if (fifo) throw refused;
        ran = true;
        commit(text);
        throw done;
      })]);
    } catch (error) {
      if (error === done) return true;
      if (error === refused || !ran && (error as { code?: string })?.code === "ENOENT") return false;
      throw error;
    } finally { stop(); }
    throw incomplete();
  }

  // Opening a FIFO for writing lets a waiting reader go on, and closing it
  // unwritten ends that read empty. Without a reader yet, look again later.
  private async releaseFifo(path: string, found: () => boolean) {
    const disk = this.disk!, name = this.absolute(path);
    let stat: Identity;
    try { stat = await disk.lstat(name, { bigint: true }); }
    catch { return; } // the pending read reports this itself
    if (!stat.isFIFO() || !found()) return;
    const { O_WRONLY, O_NONBLOCK = 0 } = desktop.fs().constants;
    try { await (await disk.open(name, O_WRONLY | O_NONBLOCK | noFollowAny)).close(); }
    catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "ENXIO" || code === "ENOENT") return;
      throw new SyncError(`${path} is no longer a regular file, and Obsidian may still be waiting to read it. Quit Obsidian, move that item out of the vault, then reopen Obsidian and sync again.`);
    }
  }

  async holds(path: string, expected: Uint8Array): Promise<boolean> {
    if (!safe(path) || !note(path, this)) return false;
    return this.unchanged(path, expected, { checkAdapter: !this.disk, rejectSymlink: false });
  }

  private async unchanged(
    path: string,
    expected: Uint8Array,
    { checkAdapter = true, rejectSymlink = true } = {},
  ): Promise<boolean> {
    let dir = "";
    for (const part of [...parents(path), path]) {
      let items: Item[];
      try { items = await this.list(dir); }
      catch (error) {
        const code = (error as { code?: string })?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return false;
        throw error;
      }
      const matches = items.filter(i => this.pathKey(i.path) === this.pathKey(part));
      if (matches.length !== 1 || matches[0]!.path !== part) return false;
      const item = matches[0]!;
      if (item.kind === "symlink") {
        if (rejectSymlink) throw incomplete();
        return false;
      }
      if (part === path) {
        if (item.kind !== "file" || item.size !== expected.length) return false;
      } else {
        if (item.kind !== "folder") return false;
        dir = part;
      }
    }
    if (checkAdapter && typeof this.host.adapter.stat === "function") {
      const stat = await this.host.adapter.stat(path);
      if (!stat || stat.type !== "file" || stat.size !== expected.length) return false;
    }
    try {
      return same(await this.read(path), expected);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return false;
      throw error;
    }
  }

  manualPull({ kind, path, expected, bytes }: LocalAction) {
    if (!this.disk) return false;
    if (kind === "removeEmptyFolder") {
      if (!safe(path) || !noteFolder(path, this))
        throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
      return !this.canRemoveEmptyFolder(path);
    }
    if (!safe(path) || !note(path, this)) throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
    if (expected && this.canAutoReplace(path)) return false;
    return !bytes || !!expected || !this.atomicCreate(path, bytes);
  }

  canRemoveEmptyFolder(path: string) {
    return !!this.disk && safe(path) && noteFolder(path, this) && (
      this.platform === "linux" && !path.includes("/") ||
      this.platform === "darwin" ||
      this.platform === "win32" && windowsPath(this.root, path)
    );
  }

  atomicCreate(path: string, bytes: Uint8Array) {
    return this.canPublish(path) || (!!this.disk && this.platform === "darwin" &&
      bytes.length === 0 && !path.includes("/") && safe(path) && note(path, this));
  }

  protected get producer(): typeof publishWindows | undefined {
    if (this.platform === "darwin" && desktop.process().platform === "darwin") return publishMac;
    return this.platform === "win32" ? publishWindows : undefined;
  }

  private obstructsConfig(path: string) {
    return obstructsConfig(path, this.configDir, p => this.pathKey(p));
  }

  canPublish(path: string) {
    return !!this.disk && isSafePath(path, { rejectDotPrefix: true }) && !this.obstructsConfig(path) &&
      (this.platform === "linux" && !path.includes("/") ||
       this.platform === "darwin" && !!this.producer ||
       this.platform === "win32" && windowsPath(this.root, path));
  }

  private desktopGuard(path: string, expected: Uint8Array | null, bytes: Uint8Array) {
    // Only the open vault root is fixed.
    if (this.disk && !expected && this.atomicCreate(path, bytes)) return;
    if (this.disk && expected && this.canAutoReplace(path)) return;
    if (this.disk && (expected || path.includes("/")))
      throw new SyncError(`Pending desktop pull of ${path}. Save your version under a separate name, then copy the GitHub version here manually and retry. Desktop cannot safely replace files or create through subfolders.`);
    if (this.disk && this.platform !== "linux")
      throw new SyncError(`Pending desktop pull of ${path}. Automatic creation unavailable here. Copy the GitHub version to an empty name manually and retry.`);
  }

  // The configuration folder may be in the vault under another name too, and would sync as notes
  // there: as the target of a link, or as the long form of a Windows short name (OBSIDI~1). So
  // compare where it really is. Hidden folders never sync.
  private async checkConfig() {
    if (!this.disk) return; // no links on mobile
    let linked = false, missing = false;
    for (const dir of [...parents(this.configDir), this.configDir]) {
      try { linked ||= (await this.disk.lstat(this.absolute(dir))).isSymbolicLink(); }
      catch (error) {
        const code = (error as { code?: string })?.code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        missing = true;
        break;
      }
    }
    if (missing && !linked) return;
    const physical = async (path: string) =>
      this.pathKey(await this.disk!.realpath!(path)).replace(/\\/g, "/").replace(/\/*$/, "/");
    try {
      const root = await physical(this.root), config = await physical(this.absolute(this.configDir));
      const inside = config.startsWith(root) ? config.slice(root.length) : undefined;
      if (inside === undefined ? !root.startsWith(config)
        : inside === this.pathKey(this.configDir) + "/" || inside.split("/").some(p => p.startsWith("."))) return;
    } catch { /* it can't be told where it is */ }
    throw new SyncError(`The Obsidian configuration folder ${this.configDir} is a link or short name for another folder in this vault, or its location cannot be checked. Its settings could sync as notes. Choose the folder by its full name in Obsidian's settings, or replace the link with the folder itself, then sync again.`);
  }

  private async list(dir: string): Promise<Item[]> {
    const prefix = dir ? dir + "/" : "";
    const items: Item[] = [];
    if (this.disk) {
      const directory = await this.disk.lstat(this.absolute(dir));
      if (!directory.isDirectory() || directory.isSymbolicLink()) throw incomplete();
      // Adapter listings can hide symlinks. Enumerate without following them.
      const names = await this.disk.readdir(this.absolute(dir));
      await this.checkParents(dir ? dir + "/child" : "child");
      for (const name of names) {
        const path = prefix + name;
        if (!safe(path)) throw incomplete();
        const stat = await this.disk.lstat(this.absolute(path));
        const kind = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "folder"
          : stat.isFile() && stat.nlink === 1 ? "file" : "symlink";
        items.push({ path, kind, size: stat.size, mtime: stat.mtimeMs });
      }
    } else {
      const { files, folders } = await this.host.adapter.list(dir || "/");
      for (const path of [...files, ...folders]) {
        if (!safe(path) || !path.startsWith(prefix) || path.slice(prefix.length).includes("/")) throw incomplete();
        const stat = await this.host.adapter.stat(path);
        if (!stat || stat.type !== (folders.includes(path) ? "folder" : "file")) throw incomplete();
        items.push({ path, kind: stat.type, size: stat.size, mtime: stat.mtime });
      }
    }
    if (new Set(items.map(i => i.path)).size !== items.length) throw incomplete();
    return items;
  }

  get mobile() { return !this.disk; }
  get durableWrites() {
    return this.disk !== null && ["linux", "darwin", "win32"].includes(this.platform);
  }
  // Android and iOS only, where nothing confirms a flush.
  get run() { return this.mobile ? obsidianRun() : undefined; }
  clock() { return { wall: Date.now(), up: performance.now() }; }
  libraryPaths = new Set<string>();

  async inventory() {
    await this.checkConfig();
    const items: Item[] = [];
    const visit = async (dir: string) => {
      for (const item of await this.list(dir)) {
        if (item.path.split("/").at(-1)!.startsWith(".") || within(item.path, this.configDir, p => this.pathKey(p))) continue;
        items.push(item);
        if (item.kind === "folder") await visit(item.path);
      }
    };
    await visit("");
    return items;
  }

  // Native deletes can finish before Obsidian drops the old name. Only
  // wait on stale host observations. Any disk obstruction fails immediately.
  private async verifyDesktopDeletion(path: string) {
    const key = this.pathKey(path);
    for (let attempt = 0; ; attempt++) {
      const result = await this.checkAbsence(path);
      if (result === "occupied") throw incomplete();
      if (result === "absent" && !this.host.getAllLoadedFiles().some(f => this.pathKey(f.path) === key)) return;
      if (attempt === 20) throw incomplete();
      await new Promise(resolve => window.setTimeout(resolve, 50));
    }
  }

  async absent(path: string) {
    return await this.checkAbsence(path) === "absent";
  }

  private async checkAbsence(path: string) {
    let dir = "";
    for (const part of [...parents(path), path]) {
      const matches = (await this.list(dir)).filter(i => this.pathKey(i.path) === this.pathKey(part));
      if (!matches.length) return await this.host.adapter.exists(part, true) ? "unconfirmed" : "absent";
      if (matches.length !== 1 || matches[0]!.kind !== "folder" || matches[0]!.path !== part) return "occupied";
      dir = part;
    }
    return "occupied";
  }

  async libraryBytes(path: string, size: number) {
    if (this.mobile) {
      const stat = await this.host.adapter.stat(path);
      if (!stat || stat.type !== "file" || stat.size !== size || size > 20 * 1024 * 1024) throw incomplete();
    }
    const bytes = await this.read(path, 0);
    if (bytes.length !== size) throw incomplete();
    return bytes;
  }

  async libraryStat(path: string) {
    if (this.disk) {
      const { size, mtimeMs } = await this.disk.lstat(this.absolute(path));
      return { size, mtime: mtimeMs };
    }
    const stat = await this.host.adapter.stat(path);
    if (!stat) throw incomplete();
    return { size: stat.size, mtime: stat.mtime };
  }

  /** `start` can refuse right before anything is created. */
  async createLibrary(path: string, bytes: Uint8Array, start?: () => void) {
    if (this.disk || !safe(path) || this.obstructsConfig(path) || !await this.absent(path)) throw incomplete();
    for (const dir of parents(path)) {
      if (await this.host.adapter.exists(dir, true)) continue;
      start?.();
      await this.host.createFolder(dir);
    }
    if (!await this.absent(path)) throw incomplete();
    start?.();
    await this.host.createBinary(path, bytes.slice().buffer);
    if (!same(await this.read(path), bytes)) throw incomplete();
  }

  async stageDesktop(transfer: (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>) {
    const temp = ".forge-vault-sync-" + crypto.randomUUID() + ".part";
    const file = await this.disk!.open(this.absolute(temp), "wx", 0o600);
    try {
      await transfer(chunk => file.writeFile(new Uint8Array(chunk)));
      await file.sync();
    } finally { await file.close(); }
    return temp;
  }

  // Stage outside the synced namespace before verifying and placing the file.
  // Replay durable chunks into a new file, leaving any interrupted output alone.
  async stage(size: number, transfer: (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>,
    progress: (message: string) => void) {
    const adapter = this.host.adapter;
    if (typeof adapter.appendBinary !== "function") throw new SyncError("Update Obsidian to 1.12.3 or later to download library files.");
    const temp = ".forge-vault-sync-" + crypto.randomUUID() + ".part";
    progress("Staging " + temp);
    if (await adapter.exists(temp, true)) throw incomplete();
    await adapter.writeBinary(temp, new ArrayBuffer(0));
    let offset = 0;
    await transfer(async chunk => {
      if ((await adapter.stat(temp))?.size !== offset) throw incomplete();
      await adapter.appendBinary(temp, chunk);
      offset += chunk.byteLength;
      if ((await adapter.stat(temp))?.size !== offset) throw incomplete();
    });
    if (offset !== size) throw incomplete();

    return temp;
  }

  async staged(path: string, size: number) {
    if (!/^\.forge-vault-sync-[a-f0-9-]+\.part$/.test(path)) return false;
    if (this.disk) return (await this.list("")).some(i => i.path === path && i.kind === "file" && i.size === size);
    const stat = await this.host.adapter.stat(path);
    return stat?.type === "file" && stat.size === size && await this.host.adapter.exists(path, true);
  }

  // CapacitorAdapter.rename skips indexing when the source is a hidden dot-file.
  // An append of nothing has Obsidian look at the path. Returns whether it lists the file.
  async indexFile(path: string, size: number) {
    const listed = () => !!this.host.getFileByPath(path);
    if (listed()) return true;
    const { adapter } = this.host;
    if (typeof adapter.appendBinary !== "function") return false;
    const stat = await adapter.stat(path);
    if (stat?.type !== "file" || stat.size !== size) return false;
    // Asked for in one step, these run back to back in Obsidian's queue. So an empty
    // file with nothing there before came from the append: the owner had just moved or
    // deleted the book. Any other file is the owner's.
    const [before, , after] = await Promise.all([
      adapter.stat(path),
      adapter.appendBinary(path, new ArrayBuffer(0)).catch(() => { /* checked below */ }),
      adapter.stat(path),
    ]);
    if (!before) {
      if (after?.type === "file" && !after.size) await this.removeEmpty(path, after.mtime);
      return false;
    }
    for (let i = 0; i < 40 && !listed(); i++) await new Promise(resolve => window.setTimeout(resolve, 50));
    return listed();
  }

  // By a move, in case something else took the name since.
  private async removeEmpty(path: string, mtime: number) {
    const { adapter } = this.host;
    const aside = ".forge-vault-sync-" + crypto.randomUUID() + ".part";
    await adapter.rename(path, aside);
    const moved = await adapter.stat(aside);
    if (moved?.size === 0 && moved.mtime === mtime) await adapter.remove(aside);
    else await adapter.rename(aside, path);
  }

  private async verifyPlacedFile(temp: string, path: string, size: number, sha256: string) {
    if (await this.host.adapter.exists(temp, true)) throw incomplete();
    let dir = "";
    for (const part of [...parents(path), path]) {
      const matches = (await this.list(dir)).filter(i => this.pathKey(i.path) === this.pathKey(part));
      if (matches.length !== 1 || matches[0]!.path !== part) throw incomplete();
      const item = matches[0]!;
      if (part === path) {
        if (item.kind !== "file" || item.size !== size) throw incomplete();
      } else {
        if (item.kind !== "folder") throw incomplete();
        dir = part;
      }
    }
    const stat = await this.host.adapter.stat(path);
    if (!stat || stat.type !== "file" || stat.size !== size) throw incomplete();
    if (await this.localHash(path, size) !== sha256) throw incomplete();
  }

  /** `start` can refuse right before anything is created or moved. */
  async placeStage(
    temp: string,
    path: string,
    size: number,
    sha256: string,
    beforeMove: () => Promise<void>,
    start?: () => void,
  ): Promise<"placed" | "occupied" | "unlisted"> {
    if (this.disk || !safe(path) || this.obstructsConfig(path) ||
        !/^\.forge-vault-sync-[a-f0-9-]+\.part$/.test(temp)) throw incomplete();
    if (!await this.staged(temp, size)) throw incomplete();
    if (!await this.absent(path)) return "occupied";
    for (const dir of parents(path)) {
      if (await this.host.adapter.exists(dir, true)) continue;
      start?.();
      try {
        await this.host.createFolder(dir);
      } catch (error) {
        if (!await this.absent(path)) return "occupied";
        if (!await this.host.adapter.exists(dir, true)) throw error;
      }
    }
    if (!await this.absent(path)) return "occupied";
    if (!await this.staged(temp, size)) throw incomplete();
    await beforeMove();
    // Nothing slow may follow this last look at the bytes. The times show a change
    // during the listing, and rename itself refuses an occupied destination.
    const before = await this.host.adapter.stat(temp);
    if (await this.localHash(temp, size) !== sha256) throw incomplete();
    if (!await this.absent(path)) return "occupied";
    const now = await this.host.adapter.stat(temp);
    if (now?.type !== "file" || now.size !== size || now.mtime !== before?.mtime || now.ctime !== before.ctime) throw incomplete();
    start?.();
    try {
      await this.host.adapter.rename(temp, path);
    } catch (error) {
      if (await this.staged(temp, size) && !await this.absent(path)) return "occupied";
      throw error;
    }
    const listed = await this.indexFile(path, size);
    await this.verifyPlacedFile(temp, path, size, sha256);
    return listed ? "placed" : "unlisted";
  }

  private async hashFile(file: Awaited<ReturnType<Disk["open"]>>, size: number) {
    const buffer = new Uint8Array(1024 * 1024), hash = sha256.create();
    let offset = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      if (offset > size) throw incomplete();
      hash.update(buffer.subarray(0, bytesRead));
    }
    if (offset !== size) throw incomplete();
    return bytesToHex(hash.digest());
  }

  /** `start` can refuse right before the book is asked to appear at its path. */
  async publishBook(path: string, size: number, hash: string,
    transfer: (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>,
    beforeLink: () => Promise<void>, start?: () => void) {
    if (!this.canPublish(path) || !/\.(pdf|epub)$/i.test(path)) throw incomplete();
    if (this.producer) {
      await this.producer(this.root, path, size, hash, transfer, async () => {
        if (!await this.absent(path)) throw incomplete();
        await beforeLink();
      }, start);
    } else await publishLinux(this.root, path, this.disk!, async file => {
      await transfer(chunk => file.writeFile(new Uint8Array(chunk)));
      if (await this.hashFile(file, size) !== hash || !await this.absent(path)) throw incomplete();
      await beforeLink();
    }, start);
    if (await this.localHash(path, size) !== hash) throw incomplete();
  }

  async localHash(path: string, size: number, git = false) {
    if (this.disk) {
      return this.withFile(path, file => this.hashFile(file, size));
    }
    // Only the local WebView resource handler. Never send credentials here. Not requestUrl, which
    // would hold the whole file in memory: this reads it as a stream.
    const url = new URL(this.host.adapter.getResourcePath(path));
    if (url.hostname !== "localhost" || !["http:", "https:", "capacitor:"].includes(url.protocol)) throw incomplete();
    const response = await window.fetch(url, { redirect: "error", credentials: "omit", cache: "no-store" });
    if (response.status !== 200 || !response.body) throw incomplete();
    const reader = response.body.getReader();
    const hash = git ? sha1.create().update(new TextEncoder().encode("blob " + size + "\0")) : sha256.create();
    let count = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        count += value.length;
        if (count > size) throw incomplete();
        hash.update(value);
      }
      if (count !== size) throw incomplete();
      return bytesToHex(hash.digest());
    } finally { await reader.cancel(); }
  }

  async scan(tracked: Tracked[] = [], placements: State["notePlacements"] = []) {
    await this.checkConfig();
    const entries: LocalEntry[] = [];
    const known = new Set(tracked.map(t => t.path));
    const large: Item[] = [];
    const visit = async (dir: string) => {
      for (const { path, kind, size } of await this.list(dir)) {
        if (kind === "symlink") entries.push({ path, kind });
        else if (!(kind === "folder" ? noteFolder(path, this) : note(path, this))) entries.push({ path, kind: "unmanaged" });
        else if (kind === "folder") {
          entries.push({ path, kind });
          await visit(path);
        } else {
          if (!known.has(path) && this.libraryPaths.has(path)) {
            entries.push({ path, kind: "unmanaged" });
            continue;
          }
          if (size >= 20 * 1024 * 1024 && !known.has(path)) {
            large.push({ path, size, kind });
            continue;
          }
          const bytes = await this.read(path, 0);
          if (bytes.length !== size) throw incomplete();
          entries.push({ path, kind, bytes });
        }
      }
    };
    await visit("");
    const seen = new Set(entries.map(e => e.path));
    // Check an offered oversized download even without a missing move
    // source. A matching name alone must never admit a library attachment.
    const missing = new Set(tracked.filter(t => !seen.has(t.path))
      .map(t => t.localSha === undefined ? t.base : t.localSha).filter(Boolean));
    for (const { path, size } of large) {
      let candidate = missing.size > 0;
      if (candidate && this.mobile) {
        try { candidate = missing.has(await this.localHash(path, size, true)); }
        catch { throw new SyncError("Possible large note move. Reconcile from a computer before removing tracked notes."); }
      }
      const offered = placements.filter(([p, sha]) => p === path && sha);
      if (candidate || offered.length) {
        const bytes = await this.read(path, 0);
        if (bytes.length !== size) throw incomplete();
        const sha = candidate ? null : await blobSha(bytes);
        if (candidate || offered.some(([, hash]) => hash === sha)) {
          entries.push({ path, kind: "file", bytes });
          seen.add(path);
          continue;
        }
      }
      entries.push({ path, kind: "unmanaged" });
      seen.add(path);
    }
    // If a listing silently omitted a tracked file, never infer a deletion.
    // Avoid probing through obstructions or a missing ancestor.
    const folders = new Set(entries.filter(e => e.kind === "folder").map(e => e.path));
    for (const { path } of tracked) {
      if (!safe(path) || !note(path, this)) throw incomplete();
      for (const part of [...parents(path), path]) {
        if (!seen.has(part)) {
          if (await this.host.adapter.exists(part, true)) throw incomplete();
          break;
        }
        if (!folders.has(part)) break;
      }
    }
    const unseen = () => this.host.getAllLoadedFiles().map(f => f.path).filter(path =>
      path && path !== "/" && !seen.has(path) && !parents(path).some(p => seen.has(p) && !folders.has(p)));
    // Android can go on listing a deleted note for seconds. Wait while the
    // storage itself says the item is gone, but never for one that is there.
    for (let attempt = 0; ; attempt++) {
      const stale = unseen();
      if (!stale.length) return entries;
      if (this.disk) throw incomplete();
      for (const path of stale) if (await this.host.adapter.exists(path)) throw incomplete();
      if (attempt === 40) throw new SyncError(`Obsidian still lists ${stale[0]}, which is no longer in the vault's storage. Sync will try again. If this continues, restart Obsidian.`);
      await new Promise(resolve => window.setTimeout(resolve, 250));
    }
  }

  preflight(actions: LocalAction[]) {
    const canRemove = (a: LocalAction) => a.kind === "removeEmptyFolder"
      ? this.canRemoveEmptyFolder(a.path)
      : !!a.expected && (this.canAutoReplace(a.path) || this.canMobileDelete(a.path));
    const pendingRemovals = () => actions.filter(a => !a.bytes && !canRemove(a)).map(a => a.path);
    for (const { kind, path, expected, bytes } of actions) {
      if (kind === "removeEmptyFolder") {
        if (!safe(path) || !noteFolder(path, this))
          throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
        if (this.canRemoveEmptyFolder(path)) continue;
        throw new SyncError("Pending local removal of " + pendingRemovals().join(", ") +
          ". Back up and review these paths against GitHub. Move them outside the vault manually or edit notes to keep them. Run Sync now again.");
      }
      if (!safe(path) || !note(path, this)) throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
      if (!bytes) {
        if (expected && (this.canAutoReplace(path) || this.canMobileDelete(path))) continue;
        throw new SyncError("Pending local removal of " + pendingRemovals().join(", ") +
          ". Back up and review these paths against GitHub. Move them outside the vault manually or edit notes to keep them. Run Sync now again.");
      }
      this.desktopGuard(path, expected, bytes);
      if (!this.disk && expected && (text(expected) === null || text(bytes) === null))
        throw new SyncError(`Pending binary or BOM update of ${path}. Back it up and reconcile manually before retrying.`);
    }
  }

  // Nothing is written or saved here. Obsidian saves what was typed and brings its tabs in line itself.
  async atRest({ path, expected, bytes, copy }: LocalAction) {
    if (!expected || !(bytes ? this.canUpdateOpen(path) : this.canAutoReplace(path) || this.canMobileDelete(path)) ||
        !this.editors?.isOpen(path)) return undefined;
    const before = bytes ? text(expected) : decode(expected), next = bytes ? text(bytes) : "";
    // Mobile can't make such an update at all. Preflight says so.
    if (!this.disk && (before === null || next === null)) return undefined;
    // Each attempt at a conflict leaves a copy. So make one only if it can work.
    if (before === null || next === null || bytes && copy && !this.editors.canShow(path, next)) return false;
    try { return await this.withOpenNote(path, () => this.whileAtRest(path, before, () => {}, !bytes)); }
    catch (error) {
      if (error instanceof SyncError) throw error;
      return false; // a link, or locked or read-only for now
    }
  }

  // Obsidian reads the note by its name, so see first that it is one, with no link in its path. It
  // must be writable, for the flush after an update. The native deletion needs that too. Android
  // has neither links nor a flush.
  private withOpenNote<T>(path: string, use: (confirm: () => Promise<void>) => Promise<T>) {
    if (!this.disk) return use(async () => {});
    return this.withFile(path, (file, check) => use(async () => { await file.sync(); await check(); }),
      desktop.fs().constants.O_RDWR | this.noFollow);
  }

  private canUpdateOpen(path: string) {
    return this.canAutoReplace(path) || !this.disk && safe(path) && note(path, this);
  }

  // Whether an open note is at rest: the disk and every editor hold this text, Obsidian knows the
  // file as it is on disk, and it last changed a while ago. Obsidian saves typing after two seconds,
  // so then nothing was typed since either. Acts in the same synchronous step, in Obsidian's queue.
  // Android can't look at the disk in that step, beyond the text it has just read. Its times may be
  // whole seconds, and Obsidian misses a change that keeps both time and size, so wait longer there.
  private async whileAtRest(path: string, before: string, act = () => {}, deleting = false) {
    const known = () => this.host.getFileByPath(path)?.stat ?? { mtime: NaN, size: NaN };
    // Known since before our turn: any reload begun earlier has read the file ahead of us, so
    // none can put the old text back into the editor.
    const { mtime, size } = known(), pause = this.disk ? 1000 : 2000;
    const noticed = () => {
      if (!this.disk) return true;
      const item = desktop.fs().lstatSync(this.absolute(path));
      return item.isFile() && item.nlink === 1 && item.size === size && Math.round(item.mtimeMs) === mtime;
    };
    let rest = false;
    await this.exclusively(path, now => {
      const seen = noticed(), stat = known(), age = Date.now() - mtime;
      rest = now === before && seen && stat.size === size && stat.mtime === mtime &&
        !(age >= 0 && age < pause) && this.editors!.agree(path, before, deleting);
      if (rest) act();
    });
    return rest;
  }

  // Change an open note in its editor and let Obsidian save it. The checks of the
  // file and the editors and the change are one synchronous step.
  private async updateOpen(path: string, expected: Uint8Array, next: Uint8Array): Promise<ReplaceOutcome> {
    const before = text(expected), after = text(next);
    if (before === null || after === null) return false;
    let edit: ReturnType<Editors["update"]> = null;
    let found: string | undefined;
    const look = () => this.exclusively(path, now => { found = now; });
    try {
      // Open the file before the change, and see after it that it is still the note.
      return await this.withOpenNote(path, async confirm => {
        if (!await this.unchanged(path, expected)) return false;
        let looked: Promise<boolean> | undefined;
        await this.whileAtRest(path, before, () => {
          edit = this.editors!.update(path, before, after);
          // Joins the queue in this same step, right behind the editor's save and before any later one.
          if (edit) looked = look();
        });
        if (!edit) return false;
        await looked;
        const { text: shown, saved } = edit;
        // A failed save can have left anything. Look again once none is under way.
        if (found !== shown) { await saved; await look(); }
        // Obsidian refused to save, so nothing was made. The text stays in the editor.
        if (found === before && found !== shown) return false;
        await confirm();
        if (found !== shown)
          throw new SyncError(`${path} changed as Obsidian saved its update from GitHub. Sync will check it again.`);
        return { landed: true, written: new TextEncoder().encode(shown) };
      });
    } catch (error) {
      if (edit || error instanceof SyncError) throw error;
      return false; // nothing was made
    }
  }

  async replace(path: string, expected: Uint8Array | null, next: Uint8Array | null, quarantine?: string): Promise<ReplaceOutcome> {
    if (!expected || next || !this.editors || !this.canAutoReplace(path) && !this.canMobileDelete(path))
      return this.change(path, expected, next, quarantine);
    // Obsidian notices a deletion a moment later. Then it empties the note's tabs, with whatever was
    // typed until then. As it tells us first, keep that next to any edit the deletion displaced. On
    // Android the tabs have followed the note into quarantine by then.
    let typed: string | undefined;
    const ref = this.host.on("delete", file => {
      if (file.path === path || file.path === quarantine) typed = this.editors!.unsaved(file.path, decode(expected));
    });
    try {
      const result = await this.change(path, expected, next, quarantine);
      if (!result || typed === undefined) return result;
      return { ...(result === true ? { landed: true } : result), typed: new TextEncoder().encode(typed) };
    } finally { this.host.offref(ref); }
  }

  private async change(path: string, expected: Uint8Array | null, next: Uint8Array | null, quarantine?: string): Promise<ReplaceOutcome> {
    if (!safe(path) || !note(path, this)) throw incomplete();
    if (expected && next && this.canUpdateOpen(path) && this.editors?.isOpen(path))
      return !quarantine && this.updateOpen(path, expected, next);
    // The native change needs a note that stays closed until it is made. A deletion may also find it at rest.
    const opened = () => !!this.editors?.isOpen(path);
    const deleteAtRest = (act?: () => void) => this.whileAtRest(path, decode(expected!), act, true);
    if (expected && this.canMacReplace(path)) {
      // Only a journaled location may receive the displaced note. Without one,
      // the note was open a moment ago.
      if (!quarantine && next && this.editors) return false;
      if (!quarantine) throw incomplete();
      if (!await this.unchanged(path, expected)) return false;
      const result = await this.macReplacer!(this.root, quarantine, path, expected, next, async commit => {
        if (!next && opened()) return deleteAtRest(commit);
        let refused = false;
        const ran = await this.exclusively(path, () => {
          if (opened()) refused = true;
          else commit();
        });
        return ran && !refused;
      });
      if (result.landed) {
        if (!next) await this.verifyDesktopDeletion(path);
        else if (!same(await this.read(path), next)) throw incomplete();
      }
      return result.landed && result;
    }
    if (expected && !next && this.canMobileDelete(path)) {
      if (!quarantine) throw incomplete();
      const result = await deleteAndroid(this.android, quarantine, path, expected);
      if (result !== "refused") return result;
      this.refused.add(path);
      return false;
    }
    if (!next) {
      if (!expected || !this.canAutoReplace(path)) throw incomplete();
      let refused = false;
      try {
        // The file is locked by now, so nothing can save over it until it is gone.
        const removed = await deleteWindows(this.root, path, expected.length, sha256Hex(expected), async () => {
          refused = true;
          if (opened() && !await deleteAtRest()) throw incomplete();
          refused = false;
        });
        if (!removed) return false;
      } catch (error) {
        if (refused) return false;
        throw error;
      }
      await this.verifyDesktopDeletion(path);
      return true;
    }
    this.desktopGuard(path, expected, next);
    if (expected && this.canWindowsReplace(path)) {
      let refused = false;
      try {
        const replaced = await replaceWindows(this.root, path, expected.length, sha256Hex(expected),
          next.length, sha256Hex(next), append => append(next.slice().buffer), async () => {
            refused = opened();
            if (refused) throw incomplete();
          });
        if (!replaced) return false;
      } catch (error) {
        if (refused) return false;
        throw error;
      }
      if (!same(await this.read(path), next)) throw incomplete();
      return true;
    }
    if (this.disk && this.platform === "darwin" && !next.length && !path.includes("/")) {
      // Only a zero-byte root note is complete at the instant of O_EXCL.
      // No subsequent writes, metadata changes or cleanup by name.
      if (!await this.absent(path)) return false;
      try {
        const file = await this.disk.open(this.absolute(path), "wx", 0o600);
        try { await file.sync(); } finally { await file.close(); }
        const dir = await this.disk.open(this.root, "r");
        try { await dir.sync(); } finally { await dir.close(); }
      } catch (error) {
        if ((error as { code?: string })?.code === "EEXIST") return false;
        throw new SyncError(`Could not confirm creation of ${path}. Retry sync.`);
      }
      if (!same(await this.read(path), next)) throw incomplete();
      return true;
    }
    if (this.disk && this.producer) {
      if (!await this.absent(path)) return false;
      try {
        await this.producer(this.root, path, next.length, sha256Hex(next),
          next.length ? append => append(next.slice().buffer) : async () => {}, async () => {
            if (!await this.absent(path))
              throw this.platform === "darwin" ? new MacOccupiedError("Mac destination occupied.") : incomplete();
          });
      } catch (error) {
        if (error instanceof MacOccupiedError) return false;
        throw error;
      }
      if (!same(await this.read(path), next)) throw incomplete();
      return true;
    }
    let dir = "";
    for (const part of [...parents(path), path]) {
      const matches = (await this.list(dir)).filter(i => this.pathKey(i.path) === this.pathKey(part));
      const item = matches[0];
      if (matches.length > 1 || item && item.path !== part) return false;
      if (part === path) {
        if (expected ? item?.kind !== "file" : item) return false;
        break;
      }
      if (!item) await this.host.createFolder(part);
      else if (item.kind !== "folder") return false;
      dir = part;
    }
    if (this.disk) {
      await publishLinux(this.root, path, this.disk, file => file.writeFile(next));
    } else if (!expected) {
      // Vault.createBinary rejects occupied slots, including conflict names.
      await this.host.createBinary(path, next.slice().buffer);
    } else {
      const value = text(next);
      if (text(expected) === null || value === null) throw incomplete();
      const stale = new Error("Changed during sync");
      try {
        await this.host.adapter.process(path, current => {
          // Opened since: the next pass changes it in its editor.
          if (this.editors?.isOpen(path) || !same(new TextEncoder().encode(current), expected)) throw stale;
          return value;
        });
      } catch (error) {
        if (error === stale) return false;
        throw error;
      }
    }
    if (!same(await this.read(path), next)) throw incomplete();
    return true;
  }
  async removeEmptyFolder(path: string): Promise<boolean> {
    if (!this.canRemoveEmptyFolder(path)) throw incomplete();
    if (this.platform === "win32") return removeEmptyFolderWindows(this.root, path);
    let dirName = "";
    for (const part of [...parents(path), path]) {
      let items: Item[];
      try { items = await this.list(dirName); }
      catch (error) {
        if ((error as { code?: string })?.code === "ENOENT") return false;
        throw error;
      }
      const matches = items.filter(i => this.pathKey(i.path) === this.pathKey(part));
      if (matches.length !== 1 || matches[0]!.path !== part || matches[0]!.kind !== "folder") return false;
      dirName = part;
    }
    return this.platform === "darwin"
      ? removeEmptyFolderMac(this.root, path, this.disk!)
      : removeEmptyFolderLinux(this.root, path, this.disk!);
  }
}
