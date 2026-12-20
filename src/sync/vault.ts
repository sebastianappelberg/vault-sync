import { MacOccupiedError, noFollowAny, prepareMac, publishMac, replaceMac, rescueMac, tidyMac, validMacPath } from "./mac";
import { deleteAndroid, prepareAndroid, reclaimAndroid, rescueAndroid, type AndroidVault } from "./android";
import { sha1 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { Vault as Host } from "obsidian";
import type { Held, LocalAction, LocalEntry, ReplaceOutcome, Rescue, State, Tracked, Vault } from "../engine";
import { blobSha, same } from "../engine/content";
import { note, parents } from "../engine/paths";
import { deleteWindows, publishWindows, removeEmptyFolderWindows, replaceWindows, windowsPath } from "./windows";
import { SyncError } from "./error";

declare function require(module: "child_process"): {
  spawn(command: string, args: string[], options: { env: Record<string, string>; stdio: (number | "ignore" | "pipe")[]; timeout?: number }): {
    stdin: { on(event: "error", callback: () => void): void; end(data: Uint8Array): void } | null;
    stdout: { on(event: "data", callback: (data: Uint8Array) => void): void } | null;
    once(event: "error", callback: (error: Error) => void): void;
    once(event: "close", callback: (code: number | null) => void): void;
  };
};
declare function require(module: "fs"): { constants: { O_RDONLY: number; O_WRONLY: number; O_DIRECTORY: number; O_RDWR: number; O_NOFOLLOW: number; O_NONBLOCK?: number } };
declare function require(module: "process"): { platform: string };

type Files = Pick<Host, "adapter" | "createBinary" | "createFolder" | "getAllLoadedFiles" | "configDir" | "on" | "offref">;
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

const LINK_SCRIPT =
  'import os,sys\nd=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\ntry: os.link("/proc/self/fd/3",sys.argv[2],dst_dir_fd=d,follow_symlinks=True)\nfinally: os.close(d)';

const RMDIR_LINUX_SCRIPT = String.raw`
import ctypes, errno, fcntl, os, struct, sys
name = sys.argv[1]
if not name or name[0] == "." or any(c in "/\\:" or ord(c) < 32 for c in name):
  sys.exit(1)
buf = ctypes.create_string_buffer(256)
libc = ctypes.CDLL(None, use_errno=True)
libc.fstatfs.argtypes = [ctypes.c_int, ctypes.c_void_p]
libc.fstatfs.restype = ctypes.c_int
if libc.fstatfs(3, buf) != 0:
  sys.exit(1)
fstype = struct.unpack_from("L", buf, 0)[0]
# Allow only Linux filesystems whose case-sensitivity on fd 3 can be verified:
# ext2/3/4 (0xef53), f2fs (0xf2f52010), btrfs (0x9123683e), tmpfs (0x01021994).
if fstype not in (0xef53, 0xf2f52010, 0x9123683e, 0x01021994):
  sys.exit(1)
w = struct.calcsize("l")
res = fcntl.ioctl(3, (2 << 30) | (w << 16) | (ord("f") << 8) | 1, bytes(w))
if struct.unpack_from("I", res, 0)[0] & 0x40000000:
  sys.exit(1)
if fstype == 0x01021994:
  with open("/proc/self/fdinfo/3") as f:
    mnt = next((l.split(":", 1)[1].strip() for l in f if l.startswith("mnt_id:")), "")
  with open("/proc/self/mountinfo") as f:
    line = next((l.rstrip("\n") for l in f if l.split(" ", 1)[0] == mnt and " - " in l), "")
  if not mnt or not line:
    sys.exit(1)
  pre, post = line.split(" - ", 1)
  p, q = pre.split(" "), post.split(" ")
  if len(p) < 6 or len(q) < 3 or q[0] != "tmpfs" or any(
    o == "casefold" or o.startswith("casefold=") for o in (p[5] + "," + q[-1]).split(",")
  ):
    sys.exit(1)
try:
  os.rmdir(name, dir_fd=3)
except OSError as e:
  if e.errno in (errno.ENOENT, errno.ENOTEMPTY, errno.ENOTDIR, errno.EEXIST):
    print("stale")
    sys.exit(0)
  raise
os.fsync(3)
print("ok")
`;

export const RMDIR_MAC_SCRIPT = String.raw`
function run() {
  function check(ok) { if (!ok) throw Error("Mac rmdir stopped"); }
  var ptr = "void *", str = "char *", int = "int", word = "unsigned long";
  ObjC.bindFunction("__error", ["int *", []]);
  ObjC.bindFunction("calloc", [ptr, [word, word]]);
  ObjC.bindFunction("read", ["long", [int, ptr, word]]);
  ObjC.bindFunction("fchdir", [int, [int]]);
  ObjC.bindFunction("filesec_init", [ptr, []]);
  ObjC.bindFunction("openx_np", [int, [str, int, ptr]]);
  ObjC.bindFunction("__fcntl", [int, [int, int, ptr]]);
  ObjC.bindFunction("unlinkat", [int, [int, str, int]]);
  ObjC.bindFunction("fsync", [int, [int]]);
  ObjC.bindFunction("close", [int, [int]]);
  var header = $.calloc(1, 1), line = "";
  check(header);
  for (;;) {
    check(line.length < 16384 && Number($.read(0, header, 1)) === 1);
    if (header[0] === 10) break;
    line += String.fromCharCode(header[0]);
  }
  var meta = JSON.parse(line);
  check(meta.length === 2);
  var vaultPhysical = decodeURIComponent(meta[0]);
  var relPath = decodeURIComponent(meta[1]);
  check(typeof vaultPhysical === "string" && vaultPhysical.length > 1 && vaultPhysical[0] === "/" && vaultPhysical.slice(-1) !== "/");
  check(typeof relPath === "string" && relPath.length > 0);
  var parts = relPath.split("/");
  for (var pi = 0; pi < parts.length; ++pi) {
    var seg = parts[pi];
    check(seg && seg[0] !== "." && !/[\/\\:\x00-\x1f]/.test(seg));
  }
  var plain = $.filesec_init();
  var pathBuf = $.calloc(1024, 1);
  var errno = $.__error();
  check(plain && pathBuf);
  function getPath(handle) {
    pathBuf[0] = 0;
    errno[0] = 0;
    if ($.__fcntl(handle, 50, pathBuf) !== 0) return null; // F_GETPATH = 50
    var encoded = "";
    for (var i = 0; i < 1024 && pathBuf[i] !== 0; ++i) {
      encoded += "%" + ("0" + (pathBuf[i] & 255).toString(16)).slice(-2);
    }
    if (i === 0 || i >= 1024) return null;
    try { return decodeURIComponent(encoded); } catch (_) { return null; }
  }
  var opened = [];
  try {
    check(getPath(3) === vaultPhysical);
    var cur = 3, prefix = "";
    for (var di = 0; di < parts.length - 1; ++di) {
      var dirSeg = parts[di];
      var expectedCur = prefix ? vaultPhysical + "/" + prefix : vaultPhysical;
      check(getPath(cur) === expectedCur && $.fchdir(cur) === 0);
      errno[0] = 0;
      var sub = $.openx_np(dirSeg, 0x20100000, plain); // O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY
      if (sub < 0) {
        var se = errno[0];
        if (se === 2 || se === 20 || se === 62) return "stale";
        throw Error("openx_np parent failed: " + se);
      }
      opened.push(sub);
      prefix = prefix ? prefix + "/" + dirSeg : dirSeg;
      var subPath = getPath(sub);
      check(subPath !== null);
      if (subPath !== vaultPhysical + "/" + prefix) return "stale";
      cur = sub;
    }
    var expectedParent = prefix ? vaultPhysical + "/" + prefix : vaultPhysical;
    check(getPath(cur) === expectedParent && $.fchdir(cur) === 0);
    var leaf = parts[parts.length - 1];
    errno[0] = 0;
    var target = $.openx_np(leaf, 0x20100000, plain); // O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY
    if (target < 0) {
      var te = errno[0];
      if (te === 2 || te === 20 || te === 62) return "stale";
      throw Error("openx_np target failed: " + te);
    }
    opened.push(target);
    var targetPath = getPath(target);
    check(targetPath !== null);
    // Exact-spelling check (F5/F20) works on both case-insensitive and case-sensitive APFS.
    if (targetPath !== vaultPhysical + "/" + relPath) return "stale";
    check(getPath(cur) === expectedParent);
    if (getPath(target) !== vaultPhysical + "/" + relPath) return "stale";
    errno[0] = 0;
    if ($.unlinkat(cur, leaf, 0x80) !== 0) { // AT_REMOVEDIR
      var e = errno[0];
      if (e === 2 || e === 17 || e === 20 || e === 62 || e === 66) return "stale";
      throw Error("unlinkat failed: " + e);
    }
    check($.fsync(cur) === 0);
    return "ok";
  } finally {
    for (var ci = opened.length - 1; ci >= 0; --ci) {
      try { $.close(opened[ci]); } catch (_) {}
    }
  }
}
`;

function runUnlinkDir(command: string, args: string[], fd: number, stdin?: Uint8Array): Promise<"ok" | "stale" | "failed"> {
  return new Promise(resolve => {
    const child = require("child_process").spawn(command, args, {
      env: {}, stdio: [stdin ? "pipe" : "ignore", "pipe", "ignore", fd], timeout: 30000,
    });
    if (stdin && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(stdin);
    }
    let out = "";
    child.stdout?.on("data", data => {
      if (out.length < 64) out += new TextDecoder().decode(data).slice(0, 64 - out.length);
    });
    let done = false;
    const finish = (result: "ok" | "stale" | "failed") => {
      if (done) return;
      done = true;
      resolve(result);
    };
    child.once("error", () => finish("failed"));
    child.once("close", code => {
      if (code !== 0) return finish("failed");
      const trimmed = out.trim();
      finish(trimmed === "ok" ? "ok" : trimmed === "stale" ? "stale" : "failed");
    });
  });
}

export type LinkHelper = readonly [command: string, args: string[]];

export function linkHelpers(root: string, path: string): LinkHelper[] {
  const dest = root + "/" + path;
  return [
    ["/usr/bin/gnuln", ["-LT", "--", "/proc/self/fd/3", dest]],
    ["/usr/bin/python3", ["-I", "-c", LINK_SCRIPT, root, path]],
    ["/usr/bin/ln", ["-LT", "--", "/proc/self/fd/3", dest]],
  ];
}

function runLink(command: string, args: string[], fd: number): Promise<"ok" | "missing" | "failed"> {
  return new Promise(resolve => {
    const child = require("child_process").spawn(command, args, { env: {}, stdio: ["ignore", "ignore", "ignore", fd] });
    let done = false;
    const finish = (result: "ok" | "missing" | "failed") => {
      if (done) return;
      done = true;
      resolve(result);
    };
    child.once("error", error => {
      const code = (error as { code?: string }).code;
      finish(code === "ENOENT" || code === "EACCES" ? "missing" : "failed");
    });
    child.once("close", code => finish(code === 0 ? "ok" : "failed"));
  });
}

export async function linkUnnamed(root: string, path: string, fd: number, helpers = linkHelpers(root, path)) {
  for (const [command, args] of helpers) {
    const outcome = await runLink(command, args, fd);
    if (outcome === "ok") return;
    if (outcome === "failed") throw new Error("Link failed");
  }
  throw new Error("No link helper available");
}

export class Notes implements Vault {
  readonly root: string;
  readonly buffered = true;
  readonly visibleOnly = true;
  constructor(private host: Files, private disk: Disk | null,
    private platform = disk ? require("process").platform : "android") {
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
    // Don't wait for a writer if a FIFO took the name. Windows has no such flag.
    const { O_RDONLY, O_NONBLOCK = 0 } = require("fs").constants;
    const file = await this.disk.open(this.absolute(path), O_RDONLY | O_NONBLOCK);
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

  private canWindowsReplace(path: string) {
    return !!this.disk && this.platform === "win32" && safe(path) && note(path, this) && windowsPath(this.root, path);
  }

  protected get macReplacer(): typeof replaceMac | undefined {
    return this.platform === "darwin" && require("process").platform === "darwin" ? replaceMac : undefined;
  }

  canMacReplace(path: string) {
    return !!this.disk && this.platform === "darwin" && !!this.macReplacer &&
      safe(path) && validMacPath(path) && note(path, this);
  }

  private canAutoReplace(path: string) {
    return this.canWindowsReplace(path) || this.canMacReplace(path);
  }

  // Notes whose move Android refused this sync. They wait for the owner.
  private refused = new Set<string>();

  private canAndroidDelete(path: string) {
    return !this.disk && this.platform === "android" && safe(path) && note(path, this) && !this.refused.has(path);
  }

  private get android(): AndroidVault {
    return {
      adapter: this.host.adapter,
      absent: path => this.absent(path),
      unchanged: (path, expected) => this.unchanged(path, expected),
      indexed: path => this.host.getAllLoadedFiles().some(f => this.pathKey(f.path) === this.pathKey(path)),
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
    if (expected && !bytes && this.canAndroidDelete(path)) return prepareAndroid(this.android);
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
  // Throwing from the callback makes process skip its own write.
  // Its read waits forever if a FIFO took the name, so watch until it returns.
  private async exclusively(path: string, commit: () => void) {
    const done = new Error("Committed"), refused = new Error("Refused");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ran = false, fifo = false, over = false;
    const stop = () => { over = true; clearTimeout(timer); };
    const watch = new Promise<never>((_, reject) => {
      const next = () => {
        timer = setTimeout(() => this.releaseFifo(path, () => {
          // The callback has begun or the call has ended. Leave the path alone.
          if (over) return false;
          return fifo = true;
        }).then(() => { if (!over) next(); }, reject), 50);
      };
      next();
    });
    try {
      await Promise.race([watch, this.host.adapter.process(path, () => {
        stop();
        if (fifo) throw refused;
        ran = true;
        commit();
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
    const { O_WRONLY, O_NONBLOCK = 0 } = require("fs").constants;
    try { await (await disk.open(name, O_WRONLY | O_NONBLOCK | noFollowAny)).close(); }
    catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "ENXIO" || code === "ENOENT") return;
      throw new SyncError(`${path} is no longer a regular file, and Obsidian may still be waiting to read it. Quit Obsidian, move that item out of the vault, then reopen Obsidian and sync again.`);
    }
  }

  private async unchanged(path: string, expected: Uint8Array): Promise<boolean> {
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
      if (item.kind === "symlink") throw incomplete();
      if (part === path) {
        if (item.kind !== "file" || item.size !== expected.length) return false;
      } else {
        if (item.kind !== "folder") return false;
        dir = part;
      }
    }
    if (typeof this.host.adapter.stat === "function") {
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
      if (!safe(path) || !note(path + "/child", this))
        throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
      return !this.canRemoveEmptyFolder(path);
    }
    if (!safe(path) || !note(path, this)) throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
    if (expected && this.canAutoReplace(path)) return false;
    return !bytes || !!expected || !this.atomicCreate(path, bytes);
  }

  canRemoveEmptyFolder(path: string) {
    return !!this.disk && safe(path) && note(path + "/child", this) && (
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
    if (this.platform === "darwin" && require("process").platform === "darwin") return publishMac;
    return this.platform === "win32" ? publishWindows : undefined;
  }

  canPublish(path: string) {
    return !!this.disk && safe(path) && !path.split("/").some(p => p.startsWith(".")) &&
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
  get durableWrites() {
    return this.disk !== null && (this.platform === "linux" || this.platform === "darwin");
  }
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

  // Native deletes can finish before Obsidian drops the old name. Only
  // wait on stale host observations. Any disk obstruction fails immediately.
  private async verifyDesktopDeletion(path: string) {
    const key = this.pathKey(path);
    for (let attempt = 0; ; attempt++) {
      const result = await this.checkAbsence(path);
      if (result === "occupied") throw incomplete();
      if (result === "absent" && !this.host.getAllLoadedFiles().some(f => this.pathKey(f.path) === key)) return;
      if (attempt === 20) throw incomplete();
      await new Promise(resolve => setTimeout(resolve, 50));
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

  async publishBook(path: string, size: number, hash: string,
    transfer: (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>,
    beforeLink: () => Promise<void>) {
    if (!this.canPublish(path) || !/\.(pdf|epub)$/i.test(path)) throw incomplete();
    if (this.producer) {
      await this.producer(this.root, path, size, hash, transfer, async () => {
        if (!await this.absent(path)) throw incomplete();
        await beforeLink();
      });
    } else await this.publish(path, async file => {
      await transfer(chunk => file.writeFile(new Uint8Array(chunk)));
      if (await this.hashFile(file, size) !== hash || !await this.absent(path)) throw incomplete();
      await beforeLink();
    });
    if (await this.localHash(path, size) !== hash) throw incomplete();
  }

  async localHash(path: string, size: number, git = false) {
    if (this.disk) {
      return this.withFile(path, file => this.hashFile(file, size));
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

  async scan(tracked: Tracked[] = [], placements: State["notePlacements"] = []) {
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
        const bytes = await this.read(path);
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
    const canRemove = (a: LocalAction) => a.kind === "removeEmptyFolder"
      ? this.canRemoveEmptyFolder(a.path)
      : !!a.expected && (this.canAutoReplace(a.path) || this.canAndroidDelete(a.path));
    const pendingRemovals = () => actions.filter(a => !a.bytes && !canRemove(a)).map(a => a.path);
    for (const { kind, path, expected, bytes } of actions) {
      if (kind === "removeEmptyFolder") {
        if (!safe(path) || !note(path + "/child", this))
          throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
        if (this.canRemoveEmptyFolder(path)) continue;
        throw new SyncError("Pending local removal of " + pendingRemovals().join(", ") +
          ". Back up and review these paths against GitHub. Move them outside the vault manually or edit notes to keep them. Run Sync now again.");
      }
      if (!safe(path) || !note(path, this)) throw new SyncError(`Unsupported vault path ${path}. Review its spelling on GitHub.`);
      if (!bytes) {
        if (expected && (this.canAutoReplace(path) || this.canAndroidDelete(path))) continue;
        throw new SyncError("Pending local removal of " + pendingRemovals().join(", ") +
          ". Back up and review these paths against GitHub. Move them outside the vault manually or edit notes to keep them. Run Sync now again.");
      }
      this.desktopGuard(path, expected, bytes);
      if (!this.disk && expected && (text(expected) === null || text(bytes) === null))
        throw new SyncError(`Pending binary or BOM update of ${path}. Back it up and reconcile manually before retrying.`);
    }
  }

  // Even a private named stage can be replaced by the same user between
  // lstat and link/unlink. An unnamed inode needs no pathname cleanup.
  private async publish(path: string, write: (file: Awaited<ReturnType<Disk["open"]>>) => Promise<void>) {
    const disk = this.disk!;
    try {
      const { O_DIRECTORY, O_RDWR, O_NOFOLLOW } = require("fs").constants;
      // Linux O_TMPFILE includes O_DIRECTORY. Node omits the high bit.
      const file = await disk.open(this.root, 0o20000000 | O_DIRECTORY | O_RDWR | O_NOFOLLOW, 0o600);
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile() || stat.nlink !== 0n) throw incomplete();
        await write(file);
        await file.sync();
        // Node's link cannot dereference a proc fd. Pass the pinned inode
        // as fd 3. Prefer GNU ln or python3 os.link(follow_symlinks=True)
        // because Rust uutils ln canonicalizes -L sources and fails on O_TMPFILE.
        // No shell, force, or further writes after publication.
        await linkUnnamed(this.root, path, file.fd);
      } finally { await file.close(); }
      const dir = await disk.open(this.root, "r");
      try { await dir.sync(); } finally { await dir.close(); }
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError(`Desktop creation of ${path} could not be confirmed. Check for an occupied name, Linux unnamed file and hard link support, /proc and /usr/bin/gnuln, /usr/bin/python3 or GNU /usr/bin/ln. Review both versions. For manual placement use Sync with manual pulls in settings.`);
    }
  }

  async replace(path: string, expected: Uint8Array | null, next: Uint8Array | null, quarantine?: string): Promise<ReplaceOutcome> {
    if (!safe(path) || !note(path, this)) throw incomplete();
    if (expected && this.canMacReplace(path)) {
      // Only a journaled location may receive the displaced note.
      if (!quarantine) throw incomplete();
      if (!await this.unchanged(path, expected)) return false;
      const result = await this.macReplacer!(this.root, quarantine, path, expected, next,
        commit => this.exclusively(path, commit));
      if (result.landed) {
        if (!next) await this.verifyDesktopDeletion(path);
        else if (!same(await this.read(path), next)) throw incomplete();
      }
      return result.landed && result;
    }
    if (expected && !next && this.canAndroidDelete(path)) {
      if (!quarantine) throw incomplete();
      const result = await deleteAndroid(this.android, quarantine, path, expected);
      if (result !== "refused") return result;
      this.refused.add(path);
      return false;
    }
    if (!next) {
      if (!expected || !this.canAutoReplace(path)) throw incomplete();
      const removed = await deleteWindows(this.root, path, expected.length, bytesToHex(sha256(expected)));
      if (!removed) return false;
      await this.verifyDesktopDeletion(path);
      return true;
    }
    this.desktopGuard(path, expected, next);
    if (expected && this.canWindowsReplace(path)) {
      const replaced = await replaceWindows(this.root, path, expected.length, bytesToHex(sha256(expected)),
        next.length, bytesToHex(sha256(next)), append => append(next.slice().buffer));
      if (!replaced) return false;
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
        await this.producer(this.root, path, next.length, bytesToHex(sha256(next)),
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
      await this.publish(path, file => file.writeFile(next));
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
    const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = require("fs").constants;
    const flags = this.platform === "darwin" ? O_RDONLY | O_DIRECTORY | 0x20000000 : O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
    const failure = this.platform === "darwin"
      ? `Desktop folder removal of ${path} could not be confirmed. Remove the empty folder manually and retry.`
      : `Desktop folder removal of ${path} could not be confirmed. Verify a case-sensitive volume or remove the empty folder manually and retry.`;
    let outcome: "ok" | "stale" | "failed";
    try {
      const physical = this.platform === "darwin" ? await this.disk!.realpath?.(this.root) : undefined;
      if (this.platform === "darwin" && (!physical || !this.root.startsWith("/") || physical !== this.root.replace(/\/+$/, "")))
        throw new SyncError(failure);
      const dir = await this.disk!.open(this.root, flags);
      try {
        outcome = this.platform === "darwin"
          ? await runUnlinkDir(
            "/usr/bin/osascript",
            ["-l", "JavaScript", "-e", RMDIR_MAC_SCRIPT],
            dir.fd,
            new TextEncoder().encode(JSON.stringify([encodeURIComponent(physical!), encodeURIComponent(path)]) + "\n"),
          )
          : await runUnlinkDir("/usr/bin/python3", ["-I", "-c", RMDIR_LINUX_SCRIPT, path], dir.fd);
      } finally { await dir.close(); }
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError(failure);
    }
    if (outcome === "ok") return true;
    if (outcome === "stale") return false;
    throw new SyncError(failure);
  }
}
