import { sha1 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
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
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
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

export function safe(path: string) {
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
  readonly root: string;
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
    return this.withFile(path, async file => new Uint8Array(await file.readFile()));
  }

  private async withFile<T>(path: string, use: (file: Awaited<ReturnType<Disk["open"]>>) => Promise<T>) {
    if (!this.disk) throw incomplete();
    const file = await this.disk.open(this.absolute(path), "r");
    try {
      const actual = await file.stat({ bigint: true });
      const named = await this.disk.lstat(this.absolute(path), { bigint: true });
      if (!actual.isFile() || actual.nlink !== 1n || !named.isFile() || named.isSymbolicLink() ||
          !actual.ino || actual.ino !== named.ino || actual.dev !== named.dev) throw incomplete();
      await this.checkParents(path);
      return await use(file);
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

  get mobile() { return !this.disk; }
  libraryPaths = new Set<string>();

  async inventory() {
    const items: Item[] = [];
    const visit = async (dir: string) => {
      for (const item of await this.list(dir)) {
        if (item.path.split("/").at(-1)!.startsWith(".")) continue;
        items.push(item);
        if (item.kind === "folder") await visit(item.path);
      }
    };
    await visit("");
    return items;
  }

  async absent(path: string) {
    let dir = "";
    for (const part of [...parents(path), path]) {
      const matches = (await this.list(dir)).filter(i => this.pathKey(i.path) === this.pathKey(part));
      if (!matches.length) return !await this.host.adapter.exists(part, true);
      if (matches.length !== 1 || matches[0]!.kind !== "folder" || matches[0]!.path !== part) return false;
      dir = part;
    }
    return false;
  }

  async libraryBytes(path: string, size: number) {
    if (this.mobile) {
      const stat = await this.host.adapter.stat(path);
      if (!stat || stat.type !== "file" || stat.size !== size || size > 20 * 1024 * 1024) throw incomplete();
    }
    const bytes = await this.read(path);
    if (bytes.length !== size) throw incomplete();
    return bytes;
  }

  async createLibrary(path: string, bytes: Uint8Array) {
    if (this.disk || !safe(path) || !await this.absent(path)) throw incomplete();
    for (const dir of parents(path)) if (!await this.host.adapter.exists(dir, true)) await this.host.createFolder(dir);
    if (!await this.absent(path)) throw incomplete();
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

  private async syncRoot() {
    // Windows cannot open directories with fs.open. Journal evidence
    // remains active on every platform, including after directory sync.
    if (!/^(?:[a-z]:|\\)/i.test(this.root)) {
      const dir = await this.disk!.open(this.root, "r");
      try { await dir.sync(); } finally { await dir.close(); }
    }
  }

  // Android exposes no conditional rename. Stage outside the synced namespace.
  // Replay durable chunks into a new file, leaving any interrupted output alone.
  async stage(size: number, transfer: (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>,
    progress: (message: string) => void) {
    const adapter = this.host.adapter;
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
    return (await this.host.adapter.stat(path))?.size === size;
  }

  async localHash(path: string, size: number, git = false) {
    if (this.disk) {
      return this.withFile(path, async file => {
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
      });
    }
    // Only the local WebView resource handler. Never send credentials here.
    const url = new URL(this.host.adapter.getResourcePath(path));
    if (url.hostname !== "localhost" || !["http:", "https:", "capacitor:"].includes(url.protocol)) throw incomplete();
    const response = await fetch(url, { redirect: "error", credentials: "omit", cache: "no-store" });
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

  async scan(tracked: Tracked[] = []) {
    const entries: LocalEntry[] = [];
    const known = new Set(tracked.map(t => t.path));
    const large: Item[] = [];
    const visit = async (dir: string) => {
      for (const { path, kind, size } of await this.list(dir)) {
        if (kind === "symlink") entries.push({ path, kind });
        else if (!note(kind === "folder" ? path + "/child" : path, this)) entries.push({ path, kind: "unmanaged" });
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
          const bytes = await this.read(path);
          if (bytes.length !== size) throw incomplete();
          entries.push({ path, kind, bytes });
        }
      }
    };
    await visit("");
    const seen = new Set(entries.map(e => e.path));
    // Only missing tracked identities can turn oversized additions into
    // notes. Keep the planner in charge of one-to-one move allocation.
    const missing = new Set(tracked.filter(t => !seen.has(t.path))
      .map(t => t.localSha === undefined ? t.base : t.localSha).filter(Boolean));
    for (const { path, size } of large) {
      let candidate = missing.size > 0;
      if (candidate && this.mobile) {
        try { candidate = missing.has(await this.localHash(path, size, true)); }
        catch { throw new SyncError("Possible large note move. Reconcile from a computer before removing tracked notes."); }
      }
      if (candidate) {
        const bytes = await this.read(path);
        if (bytes.length !== size) throw incomplete();
        entries.push({ path, kind: "file", bytes });
      } else entries.push({ path, kind: "unmanaged" });
      seen.add(path);
    }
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
      await this.syncRoot();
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
