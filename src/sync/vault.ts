import type { Vault as Host } from "obsidian";
import type { LocalAction, LocalEntry, Tracked, Vault } from "../engine";
import { same } from "../engine/content";
import { note, parents } from "../engine/paths";
import { SyncError } from "./error";

type Files = Pick<Host, "adapter" | "createBinary" | "createFolder" | "getAllLoadedFiles" | "configDir">;
interface Identity { dev: bigint; ino: bigint; isFile(): boolean; isSymbolicLink(): boolean; nlink: bigint }
interface Disk {
  link(source: string, target: string): Promise<void>;
  unlink(path: string): Promise<void>;
  open(path: string, flags: string, mode?: number): Promise<{
    stat(opts: { bigint: true }): Promise<Identity>;
    readFile(): Promise<Uint8Array>;
    writeFile(data: Uint8Array): Promise<void>;
    sync(): Promise<void>;
    close(): Promise<void>;
  }>;
  lstat(path: string, options: { bigint: true }): Promise<Identity>;
  readdir(path: string): Promise<string[]>;
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean; size: number; nlink: number }>;
}
interface Item { path: string; kind: "file" | "folder" | "symlink"; size: number }

function safe(path: string) {
  return path.split("/").every(p => p && p.trim() === p && !/[.]$|[<>:"\\|?*\x00-\x1f\uFFFD]|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p));
}
function text(bytes: Uint8Array) {
  try {
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!/[\0\uFFFD]/.test(value) && !value.startsWith("\uFEFF")) return value;
  } catch { /* binary */ }
  return null;
}
const incomplete = () => new SyncError("Incomplete vault scan or unsafe path. Check storage access and file names, then retry.");

export class Notes implements Vault {
  private readonly root: string;
  readonly buffered = true;
  readonly visibleOnly = true;
  constructor(private host: Files, private disk: Disk | null) {
    this.root = (host.adapter as Files["adapter"] & { getFullPath(p: string): string }).getFullPath("");
    if (!this.root) throw incomplete();
    if (host.configDir !== ".obsidian") throw new SyncError("Use the default .obsidian configuration folder.");
    // Android support is limited to emulated shared storage, without filesystem links.
    if (!disk && !/^\/storage\/emulated\/\d+\//.test(this.absolute("").replace(/^file:\/\//, ""))) throw new SyncError("Use Android internal shared storage.");
  }
  pathKey(path: string) { return path.normalize("NFC").toUpperCase().toLowerCase(); }
  private absolute(path: string) {
    return path ? this.root + "/" + path : this.root;
  }

  // Check an already-open handle before consuming any bytes. Check the
  // ancestors last, from leaf to root, so a link moved in before open is
  // visible. Later path swaps cannot redirect the handle.
  private async read(path: string) {
    if (!this.disk) return new Uint8Array(await this.host.adapter.readBinary(path));
    const file = await this.disk.open(this.absolute(path), "r");
    try {
      const actual = await file.stat({ bigint: true });
      const named = await this.disk.lstat(this.absolute(path), { bigint: true });
      if (!actual.isFile() || actual.nlink !== 1n || !named.isFile() || named.isSymbolicLink() ||
          !actual.ino || actual.ino !== named.ino || actual.dev !== named.dev) throw incomplete();
      await this.checkParents(path);
      return new Uint8Array(await file.readFile());
    } finally { await file.close(); }
  }

  private async checkParents(path: string) {
    for (const dir of ["", ...parents(path)].reverse()) {
      const stat = await this.disk!.lstat(this.absolute(dir));
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw incomplete();
    }
  }

  private desktopGuard(path: string, expected: Uint8Array | null) {
    // The open vault root is fixed. Node provides exclusive leaf creation
    // there, but no portable directory-relative create or conditional replace.
    if (this.disk && (expected || path.includes("/")))
      throw new SyncError(`Pending desktop pull of ${path}. Save your version under a separate name, then copy the GitHub version here manually and retry. Desktop cannot safely replace files or create through subfolders.`);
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
        items.push({ path, kind, size: stat.size });
      }
    } else {
      const { files, folders } = await this.host.adapter.list(dir || "/");
      for (const path of [...files, ...folders]) {
        if (!safe(path) || !path.startsWith(prefix) || path.slice(prefix.length).includes("/")) throw incomplete();
        const stat = await this.host.adapter.stat(path);
        if (!stat || stat.type !== (folders.includes(path) ? "folder" : "file")) throw incomplete();
        items.push({ path, kind: stat.type, size: stat.size });
      }
    }
    if (new Set(items.map(i => i.path)).size !== items.length) throw incomplete();
    return items;
  }

  async scan(tracked: Tracked[] = []) {
    const entries: LocalEntry[] = [];
    const visit = async (dir: string) => {
      for (const { path, kind, size } of await this.list(dir)) {
        if (kind === "symlink") entries.push({ path, kind });
        else if (!note(kind === "folder" ? path + "/child" : path, this)) entries.push({ path, kind: "unmanaged" });
        else if (kind === "folder") {
          entries.push({ path, kind });
          await visit(path);
        } else {
          const bytes = await this.read(path);
          if (bytes.length !== size) throw incomplete();
          entries.push({ path, kind, bytes });
        }
      }
    };
    await visit("");
    const seen = new Set(entries.map(e => e.path));
    // If a listing silently omitted a tracked file, never infer a deletion.
    // Avoid probing through obstructions or a missing ancestor.
    const folders = new Set(entries.filter(e => e.kind === "folder").map(e => e.path));
    for (const { path, base, localSha, uncertain } of tracked) {
      // An old, never-created reservation has no content or deletion to
      // check. Let the planner discard it without probing an invalid path.
      if (!safe(path) && base === undefined && localSha == null && !uncertain) continue;
      if (!safe(path) || !note(path, this)) throw incomplete();
      for (const part of [...parents(path), path]) {
        if (!seen.has(part)) {
          if (await this.host.adapter.exists(part, true)) throw incomplete();
          break;
        }
        if (!folders.has(part)) break;
      }
    }
    for (const { path } of this.host.getAllLoadedFiles()) {
      if (path && path !== "/" && !seen.has(path) && !parents(path).some(p => seen.has(p) && !folders.has(p)))
        throw incomplete();
    }
    return entries;
  }

  preflight(actions: LocalAction[]) {
    for (const { path, expected, bytes } of actions) {
      if (!safe(path) || !note(path, this)) throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
      if (!bytes) {
        const paths = actions.filter(a => !a.bytes).map(a => a.path);
        throw new SyncError("Pending local removal of " + paths.join(", ") +
          ". Back up and review these paths against GitHub. Move them outside the vault manually or edit notes to keep them. Run Sync now again.");
      }
      this.desktopGuard(path, expected);
      if (expected && (text(expected) === null || text(bytes) === null))
        throw new SyncError(`Pending binary or BOM update of ${path}. Back it up and reconcile manually before retrying.`);
    }
  }

  // Publication must be the last operation that can affect the contents.
  // Never open the destination for writing, even with exclusive creation.
  private async publish(path: string, bytes: Uint8Array) {
    const disk = this.disk!;
    const temp = this.absolute(".forge-vault-sync-" + crypto.randomUUID());
    try {
      const file = await disk.open(temp, "wx", 0o600);
      let identity: Identity | undefined;
      try {
        try {
          identity = await file.stat({ bigint: true });
          await file.writeFile(bytes);
          await file.sync();
        } finally { await file.close(); }
        const staged = await disk.lstat(temp, { bigint: true });
        if (!staged.isFile() || staged.nlink !== 1n || !identity.ino ||
            staged.dev !== identity.dev || staged.ino !== identity.ino) throw incomplete();
        await disk.link(temp, this.absolute(path));
      } finally {
        if (identity?.ino) {
          const left = await disk.lstat(temp, { bigint: true });
          if (left.dev === identity.dev && left.ino === identity.ino) await disk.unlink(temp);
        }
      }
      // Windows cannot open directories with fs.open. Journal evidence
      // remains active on every platform, including after directory sync.
      if (!/^(?:[a-z]:|\\)/i.test(this.root)) {
        const dir = await disk.open(this.root, "r");
        try { await dir.sync(); } finally { await dir.close(); }
      }
    } catch {
      throw new SyncError(`Desktop creation of ${path} could not be confirmed. Check for an occupied name, hard link and sync support, and hidden staging files. Review both versions before retrying.`);
    }
  }

  async replace(path: string, expected: Uint8Array | null, next: Uint8Array | null) {
    if (!next || !safe(path) || !note(path, this)) throw incomplete();
    this.desktopGuard(path, expected);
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
      await this.publish(path, next);
    } else if (!expected) {
      // Vault.createBinary rejects occupied slots, including conflict names.
      await this.host.createBinary(path, next.slice().buffer);
    } else {
      const value = text(next);
      if (text(expected) === null || value === null) throw incomplete();
      const stale = new Error("Changed during sync");
      try {
        await this.host.adapter.process(path, current => {
          if (!same(new TextEncoder().encode(current), expected)) throw stale;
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
  async removeEmptyFolder(): Promise<boolean> { throw incomplete(); }
}
