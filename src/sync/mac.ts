import { checkDirectory, isJournaledMacFolder, isMacFolder, macBase, macFolderPrefix, macPlace, macStorageError, makeMacDirectory, uuid } from "./macDirectory";
import { runUnlinkDir } from "./linux";
import { sendVerified, type Child, type Transfer } from "./publication";
import { SyncError } from "./error";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { same } from "../engine/content";

declare function require(module: "process"): { platform: string };
declare function require(module: "child_process"): {
  spawn(command: string, args: string[], options: { env: object; stdio: (string | number)[]; timeout: number }):
    Child & { stderr: { on(event: "data", callback: (data: Uint8Array) => void): void } };
  spawn(command: string, args: string[], options: { env: object; stdio: (string | number)[]; timeout: number }):
    { once(event: "error" | "close", callback: () => void): void };
  spawnSync(command: string, args: string[], options: {
    env: object; input: Uint8Array; stdio: (string | number)[]; timeout: number;
  }): { status: number | null; stderr: Uint8Array | null };
};
interface MacFileHandle {
  stat(opts: { bigint: true }): Promise<{
    dev: bigint; ino: bigint; nlink: bigint; isFile(): boolean; isDirectory(): boolean;
  }>;
  readFile(): Promise<Uint8Array>;
  truncate(len: number): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}
type Directory = Parameters<typeof checkDirectory>[1] & { fd: number; sync(): Promise<void>; close(): Promise<void> };

declare function require(module: "fs"): {
  constants: { O_RDONLY: number; O_RDWR: number; O_DIRECTORY: number; O_NONBLOCK: number };
  promises: {
    open(path: string, flags: number): Promise<Directory>;
    realpath(path: string): Promise<string>;
    readdir(path: string): Promise<string[]>;
    readdir(path: string, options: { withFileTypes: true }): Promise<{ name: string; isDirectory(): boolean }[]>;
    mkdir(path: string, mode: number): Promise<void>;
  };
};

interface MacRescue { rescued: Uint8Array; releaseQuarantine(): Promise<void> }
export type MacReplaceResult = { landed: false } | { landed: true } & Partial<MacRescue>;
/** Runs the synchronous commit while no Obsidian file operation is in
 * progress. False, without running it, if the note is gone. */
type Exclusively = (commit: () => void) => Promise<boolean>;

export function createStderrPhaseTracker(onPhase: (phase: string) => void) {
  const decoder = new TextDecoder();
  let pending = "";
  const scan = (text: string) => {
    for (const match of text.matchAll(/forge-([a-z]+)(?:\s|$)/g)) onPhase(match[1]!);
  };
  return {
    push(data: Uint8Array) {
      pending += decoder.decode(data, { stream: true });
      const nl = pending.lastIndexOf("\n");
      if (nl >= 0) {
        scan(pending.slice(0, nl + 1));
        pending = pending.slice(nl + 1);
      } else if (pending.length > 4096) {
        pending = pending.slice(-64);
      }
    },
    flush() {
      const rest = pending + decoder.decode();
      pending = "";
      if (rest) scan(rest);
    },
  };
}

// Base JXA helpers shared by macLibrary and RMDIR_MAC_SCRIPT.
const macCommon = String.raw`
var errno, plain, pathBuf;
var F_GETPATH = 50, O_DIR_NOFOLLOW = 0x20100000;
function check(ok) { if (!ok) throw Error("Mac helper stopped"); }
function bind(name, result, args) { ObjC.bindFunction(name, [result, args]); }
function bindBase() {
  var ptr = "void *", str = "char *", int = "int", word = "unsigned long";
  bind("__error", "int *", []);
  bind("calloc", ptr, [word, word]);
  bind("fchdir", int, [int]);
  bind("filesec_init", ptr, []);
  bind("openx_np", int, [str, int, ptr]);
  bind("__fcntl", int, [int, int, ptr]);
  bind("close", int, [int]);
}
function checkPhysical(path) {
  check(typeof path === "string" && path.length > 1 && path[0] === "/" && path.slice(-1) !== "/");
}
function checkSegments(rel) {
  check(typeof rel === "string" && rel.length > 0);
  var segs = rel.split("/");
  for (var i = 0; i < segs.length; ++i) {
    var seg = segs[i];
    check(seg && seg[0] !== "." && !/[\/\\:\x00-\x1f]/.test(seg));
  }
  return segs;
}
function readHeader(fields) {
  var header = $.calloc(1, 1), line = "";
  check(header);
  for (;;) {
    check(line.length < 16384 && Number($.read(0, header, 1)) === 1);
    if (header[0] === 10) break;
    line += String.fromCharCode(header[0]);
  }
  var meta = JSON.parse(line);
  check(meta.length === fields);
  return meta;
}
function getPath(handle) {
  pathBuf[0] = 0;
  errno[0] = 0;
  if ($.__fcntl(handle, F_GETPATH, pathBuf) !== 0) return null;
  var encoded = "";
  for (var i = 0; i < 1024 && pathBuf[i] !== 0; ++i) {
    encoded += "%" + ("0" + (pathBuf[i] & 255).toString(16)).slice(-2);
  }
  if (i === 0 || i >= 1024) return null;
  try { return decodeURIComponent(encoded); } catch (_) { return null; }
}
function openDir(name) {
  errno[0] = 0;
  return $.openx_np(name, O_DIR_NOFOLLOW, plain);
}
`;

// Shared by every Mac helper, so each descriptor, protection, casing and hash
// check has one definition. A writer deliberately retained by bypassing the
// private ACL could race the last hash and clone. All file data goes through
// the original descriptor. fd 3 is the vault root, fd 4 the private directory.
const macLibrary = macCommon + String.raw`
var acl, attrs, result, buf, ctx, digest;
var stage, dest, parts, vaultPhysical, tempPhysical;
var fd = -1, clone = -1, slot = null, openedDirs = [], block = 65536;
function phase(label) { console.log("forge-" + label); }
function checkContent(size, hash) {
  check(size >= 0 && size < 2147483648 && size === Math.floor(size));
  check(/^[0-9a-f]{64}$/.test(hash));
}
function checkRoots() { check(getPath(3) === vaultPhysical && getPath(4) === tempPhysical); }
function deny(rights) {
  var made = $.acl_from_text("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:" + rights + "\n");
  check(made);
  return made;
}
function checkACL(handle, wanted) {
  var requested = $.calloc(256, 1), observed = $.calloc(256, 1);
  check(requested && observed);
  var length = Number($.acl_copy_ext(requested, wanted, 256));
  check(length > 0 && length <= 256);
  var current = $.acl_get_fd(handle);
  check(current && Number($.acl_copy_ext(observed, current, 256)) === length);
  for (var i = 0; i < length; ++i) check(observed[i] === requested[i]);
}
// The synthetic diagnostic uses one disposable directory for both roles.
// Normal sync requires a private parent that cannot itself be renamed.
function checkTemp() { checkACL(4, deny("delete")); }

// Bind the native calls, read the header and verify both pinned directories.
// The header's last three fields are always the note, vault and private paths.
function start(args, fields) {
  phase("bindings");
  var ptr = "void *", str = "char *", int = "int", word = "unsigned long";
  bindBase();
  bind("access", int, [str, int]);
  bind("acl_from_text", ptr, [str]);
  bind("fgetattrlist", int, [int, ptr, ptr, word, word]);
  bind("fchflags", int, [int, "unsigned int"]);
  bind("ftruncate", int, [int, "long"]);
  bind("mkdirat", int, [int, str, "unsigned short"]);
  bind("renameatx_np", int, [int, str, int, str, "unsigned int"]);
  bind("acl_get_fd", ptr, [int]);
  bind("acl_copy_ext", "long", [ptr, ptr, "long"]);
  bind("filesec_set_property", int, [ptr, int, ptr]);
  bind("filesec_get_property", int, [ptr, int, ptr]);
  bind("write", "long", [int, ptr, word]);
  bind("read", "long", [int, ptr, word]);
  bind("pread", "long", [int, ptr, word, "long"]);
  bind("fsync", int, [int]);
  bind("fclonefileat", int, [int, int, str, "unsigned int"]);
  bind("CC_SHA256_Init", int, [ptr]);
  bind("CC_SHA256_Update", int, [ptr, ptr, "unsigned int"]);
  bind("CC_SHA256_Final", int, [ptr, ptr]);

  // Keep paths and digests out of process listings.
  var meta = readHeader(fields);
  dest = decodeURIComponent(meta[fields - 3]);
  vaultPhysical = decodeURIComponent(meta[fields - 2]);
  tempPhysical = decodeURIComponent(meta[fields - 1]);
  stage = args[0];
  check(args[1] === "sync");
  check(/^\.forge-[a-f0-9-]+\.part$/.test(stage));
  checkPhysical(vaultPhysical);
  checkPhysical(tempPhysical);
  parts = checkSegments(dest);
  errno = $.__error();
  pathBuf = $.calloc(1024, 1);
  attrs = $.calloc(24, 1);
  result = $.calloc(16, 1);
  buf = $.calloc(block, 1);
  ctx = $.calloc(256, 1);
  digest = $.calloc(32, 1);
  plain = $.filesec_init();
  check(pathBuf && attrs && result && buf && ctx && digest && plain);
  phase("vault");
  check($.fchdir(3) === 0 && $.access(".", 3) === 0 && $.fsync(3) === 0);
  check(getPath(3) === vaultPhysical);
  check($.fchdir(4) === 0);
  check(getPath(4) === tempPhysical);
  phase("security");
  checkTemp();
  return meta;
}

// fgetattrlist with one common attribute and ATTR_FILE_LINKCOUNT.
function readAttrs(handle, common, offset) {
  for (var i = 0; i < 24; ++i) attrs[i] = 0;
  for (i = 0; i < 16; ++i) result[i] = 0;
  attrs[0] = 5;
  attrs[offset] = common;
  attrs[16] = 1;
  return $.fgetattrlist(handle, attrs, result, 16, 0) === 0;
}
function protectedSource(appendOnly) {
  check(readAttrs(fd, 6, 6)); // ATTR_CMN_ACCESSMASK | ATTR_CMN_FLAGS
  check(result[0] === 16 && result[4] === 128 && (result[5] & 15) === 1);
  check(result[8] === (appendOnly ? 4 : 0));
  for (var i = 9; i < 16; ++i) check(result[i] === (i === 12 ? 1 : 0));
  checkACL(fd, acl);
}
function isRegularSingleLink(handle) {
  if (!readAttrs(handle, 8, 4) || result[0] !== 12) return false; // ATTR_CMN_OBJTYPE
  for (var i = 1; i < 12; ++i) if (result[i] !== (i === 4 || i === 8 ? 1 : 0)) return false;
  return true;
}
// O_RDWR | O_NONBLOCK | O_NOFOLLOW_ANY, never with O_NOFOLLOW, which XNU
// refuses. Whatever took this name, opening it must not wait for a FIFO peer.
function openNote(name) { return $.openx_np(name, 0x20000006, plain); }
function matches(handle, size, expected) {
  check($.CC_SHA256_Init(ctx) === 1);
  var pos = 0;
  while (pos < size) {
    var n = Number($.pread(handle, buf, Math.min(block, size - pos), pos));
    check(n >= 0);
    if (n === 0) return false;
    check($.CC_SHA256_Update(ctx, buf, n) === 1);
    pos += n;
  }
  var extra = Number($.pread(handle, buf, 1, pos));
  check(extra >= 0);
  if (extra !== 0) return false;
  check($.CC_SHA256_Final(digest, ctx) === 1);
  var hex = "";
  for (var i = 0; i < 32; ++i) hex += ("0" + digest[i].toString(16)).slice(-2);
  return hex === expected;
}

// Create the protected stage and prove its protections before any content.
function openStage() {
  acl = deny("write,append,delete");
  var sec = $.filesec_init(), address = Ref("void **");
  // Use aligned mode_t storage and verify the mode independently.
  var mode = $.calloc(2, 1), actual = $.calloc(2, 1);
  check(sec && mode && actual);
  mode[0] = 128;
  mode[1] = 1;
  check(mode[0] === 128 && mode[1] === 1);
  check($.filesec_set_property(sec, 4, mode) === 0);
  check($.filesec_get_property(sec, 4, actual) === 0);
  check(actual[0] === 128 && actual[1] === 1);
  address[0] = acl;
  check($.filesec_set_property(sec, 5, address) === 0);
  phase("create");
  fd = $.openx_np(stage, 0xb0a, sec); // O_RDWR | O_APPEND | O_NOFOLLOW | O_CREAT | O_EXCL
  check(fd >= 0);
  phase("protection");
  protectedSource(false);
  function denied(flags) {
    errno[0] = 0;
    var writer = $.openx_np(stage, 0x104 | flags, sec);
    check(writer === -1 && errno[0] === 13);
  }
  phase("access");
  denied(1); denied(9); denied(2);
  // Exercise no-replace and a writable clone on this very directory.
  // Leave the empty control and any abandoned source untouched by name.
  errno[0] = 0;
  phase("control");
  check($.fclonefileat(fd, 4, stage, 0) === -1 && errno[0] === 17);
  var control = stage + ".control";
  check($.fclonefileat(fd, 4, control, 0) === 0);
  var edit = openNote(control);
  check(edit >= 0 && $.close(edit) === 0);
  // UF_APPEND also bars hard links. Verify a single link after locking,
  // before requesting bytes. O_APPEND was set on the original descriptor.
  phase("movement");
  check($.fchflags(fd, 4) === 0);
  protectedSource(true);
  checkTemp();
}
function fillStage(size, expected) {
  var remaining = size;
  while (remaining > 0) {
    var count = Number($.read(0, buf, Math.min(block, remaining)));
    check(count > 0 && Number($.write(fd, buf, count)) === count);
    remaining -= count;
  }
  // No more writes. Clear only UF_APPEND so fclonefileat and ftruncate(0)
  // succeed while retaining the deny:write,append,delete ACL throughout.
  protectedSource(true);
  check($.fchflags(fd, 0) === 0);
  protectedSource(false);
  phase("readback");
  check($.fsync(fd) === 0);
  check(matches(fd, size, expected));
}

// Walk to the note's parent with exact spellings (F20), even on
// case-insensitive APFS. Without create, null means missing or misspelled.
function openParent(create) {
  phase("parents");
  var cur = 3, path = vaultPhysical;
  for (var di = 0; di < parts.length - 1; ++di) {
    check(getPath(cur) === path && $.fchdir(cur) === 0);
    var sub = openDir(parts[di]); // O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY
    if (sub < 0) {
      if (!create) {
        check(errno[0] === 2 || errno[0] === 20); // ENOENT, ENOTDIR
        return null;
      }
      check(errno[0] === 2); // ENOENT only; fail closed on ELOOP, ENOTDIR, etc.
      check(getPath(cur) === path);
      errno[0] = 0;
      if ($.mkdirat(cur, parts[di], 448) !== 0) check(errno[0] === 17);
      else check($.fsync(cur) === 0);
      check(getPath(cur) === path && $.fchdir(cur) === 0);
      sub = openDir(parts[di]);
      check(sub >= 0);
    }
    openedDirs.push(sub);
    path += "/" + parts[di];
    var actual = getPath(sub);
    check(actual !== null);
    if (actual !== path) { check(!create); return null; }
    cur = sub;
  }
  return { fd: cur, path: path };
}
function cloneStage(leaf, parent) {
  phase("clone");
  protectedSource(false);
  checkRoots();
  check(getPath(parent.fd) === parent.path && $.fchdir(4) === 0);
  check($.fclonefileat(fd, 4, leaf, 0) === 0);
  clone = openNote(leaf);
  check(clone >= 0);
  checkRoots();
  check(getPath(clone) === tempPhysical + "/" + leaf && getPath(parent.fd) === parent.path);
}
// An unused clone leaves its slot before it is emptied. Recovery reads the slot
// as either the whole clone or the displaced note, so it must never be partial.
function discardClone() {
  if (slot) check($.renameatx_np(4, slot, 4, stage + ".spare", 0x14) === 0 && $.fsync(4) === 0);
  reclaim(clone);
  closeClone();
}
// Never truncate the clone once published: it is now the live note.
function closeClone() {
  var handle = clone;
  clone = -1;
  check($.close(handle) === 0);
}
function checkPublished(parent) {
  phase("destination");
  check($.fchdir(parent.fd) === 0 && getPath(parent.fd) === parent.path);
  var live = openNote(parts[parts.length - 1]);
  check(live >= 0 && isRegularSingleLink(live));
  var livePath = getPath(live);
  check($.close(live) === 0);
  check(livePath === vaultPhysical + "/" + dest);
}

// Reclaim private bytes by descriptor only, never by name.
function reclaim(handle) { check($.ftruncate(handle, 0) === 0 && $.fsync(handle) === 0); }
function closeParents() {
  while (openedDirs.length) check($.close(openedDirs.pop()) === 0);
}
function abandon() {
  function quietly(action) { try { action(); } catch (_) {} }
  if (clone >= 0) {
    quietly(discardClone);
    if (clone >= 0) quietly(closeClone);
  }
  if (fd >= 0) {
    quietly(function () { $.fchflags(fd, 0); });
    quietly(function () { reclaim(fd); });
  }
  while (openedDirs.length) quietly(function () { $.close(openedDirs.pop()); });
}
`;

export const macProducerScript = macLibrary + String.raw`
function run(args) {
  var meta = start(args, 5), size = meta[0], expected = meta[1];
  checkContent(size, expected);
  function ack(n) {
    buf[0] = n;
    check(Number($.write(1, buf, 1)) === 1);
  }
  function occupied() {
    if (errno[0] === 17) { phase("occupied"); throw Error("Mac destination occupied"); }
    check(false);
  }
  try {
    openStage();
    phase("stream");
    ack(1);
    fillStage(size, expected);
    phase("journal");
    ack(2);
    check(Number($.read(0, buf, 1)) === 1 && buf[0] === 1);
    check(Number($.read(0, buf, 1)) === 0);
    phase("recheck");
    check(matches(fd, size, expected));
    protectedSource(false);
    checkRoots();
    if (parts.length === 1) {
      phase("clone");
      errno[0] = 0;
      if ($.fclonefileat(fd, 3, dest, 0) !== 0) occupied();
      phase("destination");
      check($.fchdir(3) === 0 && getPath(3) === vaultPhysical);
      var published = openNote(dest);
      check(published >= 0 && isRegularSingleLink(published) && $.close(published) === 0);
      phase("directory");
      check($.fsync(3) === 0);
    } else {
      var parent = openParent(true), leaf = stage + ".pub";
      cloneStage(leaf, parent);
      phase("publish");
      errno[0] = 0;
      if ($.renameatx_np(4, leaf, 3, dest, 0x14) !== 0) occupied(); // RENAME_EXCL | RENAME_NOFOLLOW_ANY
      closeClone();
      phase("directory");
      check($.fsync(parent.fd) === 0);
      checkPublished(parent);
    }
    phase("reclaim");
    reclaim(fd);
    closeParents();
  } catch (error) {
    abandon();
    throw error;
  }
}
`;

// Replace or, with a null next size, delete one verified note. The displaced
// note lands in the private directory under the held name, which nothing else
// ever uses but a complete clone about to be swapped. The helper leaves it
// intact: only Node reclaims it, once the journal has settled the change.
const macChangeScript = macLibrary + String.raw`
function run(args) {
  var meta = start(args, 7), size = meta[0], expected = meta[1], nextSize = meta[2], nextHash = meta[3];
  var removing = nextSize === null, held = stage + ".held", displaced = -1;
  checkContent(size, expected);
  if (removing) check(nextHash === null);
  else checkContent(nextSize, nextHash);
  function finish(label) {
    if (clone >= 0) discardClone();
    if (fd >= 0) reclaim(fd);
    closeParents();
    phase(label);
  }
  function openHeld() {
    check($.fchdir(4) === 0 && getPath(4) === tempPhysical);
    return openNote(held);
  }
  function isHeld(handle) {
    return handle >= 0 && isRegularSingleLink(handle) && getPath(handle) === tempPhysical + "/" + held;
  }
  try {
    if (!removing) {
      openStage();
      phase("stream");
      fillStage(nextSize, nextHash);
    }
    check(Number($.read(0, buf, 1)) === 0);
    var parent = openParent(false);
    if (!parent) return finish("stale");
    phase("target");
    check(getPath(parent.fd) === parent.path && $.fchdir(parent.fd) === 0);
    errno[0] = 0;
    // Read and write access now means the displaced note can be reclaimed.
    var target = openNote(parts[parts.length - 1]);
    if (target < 0) {
      check(errno[0] === 2 || errno[0] === 21); // ENOENT, EISDIR
      return finish("stale");
    }
    var current = isRegularSingleLink(target) && getPath(target) === vaultPhysical + "/" + dest &&
      matches(target, size, expected);
    check($.close(target) === 0);
    if (!current) return finish("stale");

    if (!removing) {
      slot = held;
      cloneStage(held, parent);
    }
    phase("move");
    checkRoots();
    check(getPath(parent.fd) === parent.path);
    // RENAME_NOFOLLOW_ANY with RENAME_EXCL, or RENAME_SWAP for an update.
    var flags = removing ? 0x14 : 0x12;
    errno[0] = 0;
    if ($.renameatx_np(3, dest, 4, held, flags) !== 0) {
      check(errno[0] === 2); // ENOENT
      return finish("stale");
    }
    if (!removing) closeClone();
    phase("directory");
    check($.fsync(parent.fd) === 0 && $.fsync(4) === 0);

    phase("quarantine");
    displaced = openHeld();
    if (!isHeld(displaced)) {
      // Something other than a note took the slot after the check, such as a
      // folder the owner just moved there. Put it straight back.
      phase("rollback");
      check($.renameatx_np(4, held, 3, dest, flags) === 0);
      check($.fsync(parent.fd) === 0 && $.fsync(4) === 0);
      if (!removing) {
        var returned = openHeld();
        check(isHeld(returned) && matches(returned, nextSize, nextHash));
        clone = returned;
      }
      return finish("stale");
    }
    check($.fsync(displaced) === 0 && $.close(displaced) === 0);
    if (!removing) checkPublished(parent);
    finish("done");
  } catch (error) {
    abandon();
    throw error;
  }
}
`;

// Remove settled folders from the base on fd 3. A name is unlinked only relative
// to its locked folder and just after its open descriptor proved to be there,
// this user's, empty, regular and singly linked. Every file is verified before
// any goes, and again before it loses its protection. The folder must be this
// user's, private and hold exactly the files left to remove before each change,
// so one that gained an entry keeps it and its protection. Stopping anywhere
// leaves only empty files for the next pass.
const macTidyScript = macLibrary + String.raw`
function run(args) {
  var ptr = "void *", str = "char *", int = "int", word = "unsigned long";
  bindBase();
  bind("fgetattrlist", int, [int, ptr, ptr, word, word]);
  bind("pread", "long", [int, ptr, word, "long"]);
  bind("fchflags", int, [int, "unsigned int"]);
  bind("geteuid", "unsigned int", []);
  bind("acl_init", ptr, [int]);
  bind("acl_set_fd", int, [int, ptr]);
  bind("unlinkat", int, [int, str, int]);
  errno = $.__error();
  pathBuf = $.calloc(1024, 1);
  attrs = $.calloc(24, 1);
  result = $.calloc(16, 1);
  buf = $.calloc(1, 1);
  plain = $.filesec_init();
  var none = $.acl_init(1), user = Number($.geteuid());
  check(errno && pathBuf && attrs && result && buf && plain && none);
  function number(at) {
    return result[at] + 256 * result[at + 1] + 65536 * result[at + 2] + 16777216 * result[at + 3];
  }
  function tidy(folder, names) {
    var handles = [];
    function open(dir, name, flags) {
      check($.fchdir(dir) === 0);
      var handle = $.openx_np(name, flags, plain);
      check(handle >= 0);
      handles.push(handle);
      return handle;
    }
    function verify(dir, name, handle) {
      var parent = getPath(dir);
      check(parent !== null && getPath(handle) === parent + "/" + name);
    }
    function verifyFile(name, handle) {
      check(readAttrs(handle, 128, 5) && result[0] === 12 && number(4) === user); // ATTR_CMN_OWNERID
      check(isRegularSingleLink(handle) && Number($.pread(handle, buf, 1, 0)) === 0);
      verify(dir, name, handle);
    }
    // ATTR_CMN_OWNERID, ATTR_CMN_ACCESSMASK and ATTR_DIR_ENTRYCOUNT of the
    // locked folder itself.
    function verifyFolder(entries) {
      for (var i = 0; i < 24; ++i) attrs[i] = 0;
      for (i = 0; i < 16; ++i) result[i] = 0;
      attrs[0] = 5;
      attrs[5] = 128;
      attrs[6] = 2;
      attrs[12] = 2;
      check($.fgetattrlist(dir, attrs, result, 16, 0) === 0 && result[0] === 16);
      check(number(4) === user && number(12) === entries);
      check(result[8] === 192 && (result[9] & 15) === 1); // 0700
      verify(3, folder, dir);
    }
    try {
      // O_RDONLY | O_DIRECTORY | O_NONBLOCK | O_EXLOCK | O_NOFOLLOW_ANY. A live
      // helper holds this lock until it exits, so this fails at once.
      var dir = open(3, folder, 0x20100024);
      // O_RDONLY | O_NONBLOCK | O_NOFOLLOW_ANY. The stage denies writing.
      var files = names.map(function (name) { return open(dir, name, 0x20000004); });
      names.forEach(function (name, i) { verifyFile(name, files[i]); });
      names.forEach(function (name, i) {
        phase("unlink");
        verifyFolder(names.length - i);
        verifyFile(name, files[i]);
        // Only the stage was created with a deny-delete ACL, and a stopped
        // helper can leave it append-only.
        if (/\.part$/.test(name)) {
          check($.fchflags(files[i], 0) === 0 && $.acl_set_fd(files[i], none) === 0);
          verifyFile(name, files[i]);
        }
        check($.unlinkat(dir, name, 0) === 0);
      });
      phase("folder");
      verifyFolder(0);
      check($.acl_set_fd(dir, none) === 0);
      verifyFolder(0);
      check($.unlinkat(3, folder, 0x80) === 0); // AT_REMOVEDIR
    } finally {
      while (handles.length) $.close(handles.pop());
    }
  }
  JSON.parse(args[0]).forEach(function (entry) {
    try { tidy(entry[0], entry[1]); } catch (_) { /* uncertain, so it stays */ }
  });
}
`;

export const RMDIR_MAC_SCRIPT = macCommon + String.raw`
function run() {
  var int = "int", str = "char *", word = "unsigned long";
  bindBase();
  bind("read", "long", [int, "void *", word]);
  bind("unlinkat", int, [int, str, int]);
  bind("fsync", int, [int]);
  var meta = readHeader(2);
  var vaultPhysical = decodeURIComponent(meta[0]);
  var relPath = decodeURIComponent(meta[1]);
  checkPhysical(vaultPhysical);
  var parts = checkSegments(relPath);
  plain = $.filesec_init();
  pathBuf = $.calloc(1024, 1);
  errno = $.__error();
  check(plain && pathBuf);
  var opened = [];
  try {
    check(getPath(3) === vaultPhysical);
    var cur = 3, prefix = "";
    for (var di = 0; di < parts.length - 1; ++di) {
      var dirSeg = parts[di];
      var expectedCur = prefix ? vaultPhysical + "/" + prefix : vaultPhysical;
      check(getPath(cur) === expectedCur && $.fchdir(cur) === 0);
      var sub = openDir(dirSeg);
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
    var target = openDir(leaf);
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

export interface MacRmdirDisk {
  realpath?(path: string): Promise<string>;
  open(path: string, flags: number): Promise<{ fd: number; close(): Promise<void> }>;
}

export async function removeEmptyFolderMac(root: string, path: string, disk: MacRmdirDisk): Promise<boolean> {
  const failure = `Desktop folder removal of ${path} could not be confirmed. Remove the empty folder manually and retry.`;
  let outcome: "ok" | "stale" | "failed";
  try {
    const physical = await disk.realpath?.(root);
    if (!physical || !root.startsWith("/") || physical !== root.replace(/\/+$/, ""))
      throw new SyncError(failure);
    const { O_RDONLY, O_DIRECTORY } = require("fs").constants;
    const dir = await disk.open(root, O_RDONLY | O_DIRECTORY | noFollowAny);
    try {
      outcome = await runUnlinkDir(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", RMDIR_MAC_SCRIPT],
        dir.fd,
        new TextEncoder().encode(JSON.stringify([encodeURIComponent(physical), encodeURIComponent(path)]) + "\n"),
      );
    } finally { await dir.close(); }
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(failure);
  }
  if (outcome === "ok") return true;
  if (outcome === "stale") return false;
  throw new SyncError(failure);
}

class MacFailure extends SyncError {}
export class MacOccupiedError extends MacFailure {}

export function validMacPath(path: string) {
  return !!path && path.split("/").every(p => p && !p.startsWith(".") && p.trim() === p &&
    !/[.]$|[<>:"\\|?*\x00-\x1f\uFFFD]|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p));
}

export async function produce(dir: Omit<Directory, "sync">, temp: Omit<Directory, "sync">, confirm: () => Promise<void>,
  path: string, size: number, hash: string, transfer: Transfer, prepare: () => Promise<void>,
  vaultPhysical: string, tempPhysical: string) {
  if (require("process").platform !== "darwin" || !validMacPath(path) ||
      !vaultPhysical.startsWith("/") || vaultPhysical.length <= 1 || vaultPhysical.endsWith("/") ||
      !tempPhysical.startsWith("/") || tempPhysical.length <= 1 || tempPhysical.endsWith("/"))
    throw new MacFailure("Unsupported Mac path.");
  await confirm();
  const header = new TextEncoder().encode(JSON.stringify([
    size, hash, encodeURIComponent(path), encodeURIComponent(vaultPhysical), encodeURIComponent(tempPhysical),
  ]) + "\n");
  const args = ["-l", "JavaScript", "-e", macProducerScript,
    ".forge-" + crypto.randomUUID() + ".part", "sync"];
  const child = require("child_process").spawn("/usr/bin/osascript", args,
    { env: {}, stdio: ["pipe", "pipe", "pipe", dir.fd, temp.fd], timeout: 600000 });
  let phase = "launch";
  const tracker = createStderrPhaseTracker(p => { phase = p; });
  child.stderr.on("data", data => tracker.push(data));
  let journalError: unknown;
  try {
    await sendVerified(child, size, hash, async append => {
      await confirm();
      await transfer(append);
    }, async () => {
      await confirm();
      try { await prepare(); } catch (error) { journalError = error; throw error; }
      await confirm();
    }, header);
  } catch (error) {
    tracker.flush();
    if (error instanceof SyncError) throw error;
    if (journalError) throw journalError;
    if (phase === "occupied") throw new MacOccupiedError("Mac destination occupied.");
    throw new MacFailure("Mac creation stopped during " + phase + ".");
  }
  tracker.flush();
  await confirm();
}

export const noFollowAny = 0x20000000;
// O_EXLOCK, taken as the private directory opens. A helper inherits that open
// descriptor, so the lock outlives a crashed app for as long as its helper runs.
const exclusiveLock = 0x20;

// Open the base for this user's private folders, or null if there is none.
// Another owner, looser mode, link or other file type there is refused, never
// repaired.
async function openMacBase(base: string): Promise<Directory | null> {
  const { promises: disk, constants } = require("fs");
  let dir: Directory;
  try { dir = await disk.open(base, constants.O_DIRECTORY | constants.O_NONBLOCK | noFollowAny); }
  catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "ENOENT") return null;
    throw macStorageError(code === "ELOOP" || code === "ENOTDIR" ? "it is a link or not a folder" : "it could not be opened", error);
  }
  try { await checkDirectory(base, dir); }
  catch {
    await dir.close();
    throw macStorageError("it must be a folder that belongs to you and that only you can open (mode 0700)");
  }
  return dir;
}

// Check the base again just before using a folder that was made in it earlier.
async function confirmMacBase() {
  const dir = await openMacBase(await macBase());
  await dir?.close();
  return !!dir;
}

// Create a fresh folder for one change by this vault.
async function makeMacFolder(root: string, base: string) {
  try { return await makeMacDirectory(base + "/" + macFolderPrefix(root) + crypto.randomUUID()); }
  catch { throw macStorageError("macOS could not create a folder in it. Check its free space and access, and that osascript may run"); }
}

// Pin the vault, the base and one private folder in it, the given one or else a
// fresh one. The base is created on first use.
async function withPinnedMacDirs<T>(
  root: string,
  folder: string | null,
  action: (ctx: {
    dir: Directory;
    temp: Directory;
    vaultPhysical: string;
    tempPhysical: string;
    confirm(): Promise<void>;
  }) => Promise<T>,
  lock = 0,
): Promise<T> {
  if (require("process").platform !== "darwin") throw Error();
  const { promises: disk, constants } = require("fs");
  const pin = (name: string, flags = 0) => disk.open(name, constants.O_DIRECTORY | noFollowAny | flags);
  const physical = await disk.realpath(root);
  if (!root.startsWith("/") || physical !== root.replace(/\/+$/, ""))
    throw new MacFailure("This vault is open through a link or alias. Open its real folder in Obsidian.");
  const dir = await pin(physical);
  try {
    const vault = await dir.stat({ bigint: true });
    // Compare identities too, since an alias can expose the same temp
    // directory under another spelling. Never stage inside the vault.
    const checkPlace = async (start: string) => {
      for (let parent = start; ; parent = parent.slice(0, parent.lastIndexOf("/"))) {
        const ancestor = await pin(parent || "/");
        try {
          const stat = await ancestor.stat({ bigint: true });
          if (stat.dev === vault.dev && stat.ino === vault.ino) throw macStorageError("it is inside this vault");
          if (parent === start && stat.dev !== vault.dev) throw macStorageError("it is on a different volume than this vault");
        } finally { await ancestor.close(); }
        if (!parent) break;
      }
    };
    const base = await macBase();
    if (!folder) {
      await checkPlace(base.slice(0, base.lastIndexOf("/")));
      try { await disk.mkdir(base, 0o700); }
      catch (error) {
        if ((error as { code?: string })?.code !== "EEXIST") throw macStorageError("it could not be created", error);
      }
    }
    const parent = await openMacBase(base);
    if (!parent) throw macStorageError("it is missing");
    try {
      const name = folder ?? await makeMacFolder(physical, base);
      const tempPhysical = await disk.realpath(name);
      if (tempPhysical !== name) throw Error();
      await checkPlace(base);
      const temp = await pin(name, lock && lock | constants.O_NONBLOCK);
      try {
        const stage = await temp.stat({ bigint: true });
        if (!vault.ino || !stage.ino || vault.dev !== stage.dev || vault.ino === stage.ino) throw Error();
        const check = async (path: string, expected: typeof vault) => {
          const current = await pin(path);
          try {
            const stat = await current.stat({ bigint: true });
            if (!stat.isDirectory() || stat.dev !== expected.dev || stat.ino !== expected.ino) throw Error();
          } finally { await current.close(); }
        };
        const confirm = async () => {
          await checkDirectory(base, parent);
          await check(name, stage);
          await checkDirectory(name, temp);
          await check(physical, vault);
        };
        return await action({ dir, temp, vaultPhysical: physical, tempPhysical, confirm });
      } finally { await temp.close(); }
    } finally { await parent.close(); }
  } finally { await dir.close(); }
}

// Create the private directory for one change and flush it with its parents, so
// once its name is journaled a missing directory can only mean it was cleared.
export async function prepareMac(root: string): Promise<string> {
  const { promises: disk, constants } = require("fs");
  try {
    return await withPinnedMacDirs(root, null, async ({ temp, tempPhysical: name, confirm }) => {
      await confirm();
      await temp.sync();
      // Flush the base's own entry every time. The sync that first created it
      // may have stopped before doing so.
      for (let path = name, i = 0; i < 2; i++) {
        path = path.slice(0, path.lastIndexOf("/"));
        const dir = await disk.open(path, constants.O_DIRECTORY | noFollowAny);
        try { await dir.sync(); } finally { await dir.close(); }
      }
      return name;
    });
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw macStorageError("a new folder in it could not be verified and saved", error);
  }
}

// The only names a helper gives its files.
const helperFile = RegExp(`^\\.forge-${uuid}\\.part(\\.(control|pub|held|spare))?$`);

// Remove this vault's settled folders, now that macOS won't. A folder the
// journal still names stays, and so does another vault's. The helper decides
// about the rest. After two seconds no further folder is read and no helper
// starts, so the sync never waits long. Anything left here costs only space.
export async function tidyMac(root: string, pending?: string) {
  if (require("process").platform !== "darwin") return;
  const { promises: disk } = require("fs");
  const base = await macBase();
  const dir = await openMacBase(base);
  if (!dir) return;
  try {
    const started = Date.now(), prefix = macFolderPrefix(root);
    const late = () => Date.now() - started > 2000;
    let batch: [string, string[]][] = [];
    const flush = async () => {
      if (late()) return;
      const args = ["-l", "JavaScript", "-e", macTidyScript, JSON.stringify(batch)];
      batch = [];
      await new Promise<void>(resolve => {
        const child = require("child_process").spawn("/usr/bin/osascript", args,
          { env: {}, stdio: ["ignore", "ignore", "ignore", dir.fd], timeout: 5000 });
        child.once("error", () => resolve());
        child.once("close", () => resolve());
      });
    };
    for (const entry of await disk.readdir(base, { withFileTypes: true })) {
      if (late()) return;
      const { name } = entry, path = base + "/" + name;
      // Reading a link would list a folder elsewhere.
      if (!entry.isDirectory() || !name.startsWith(prefix) || !isMacFolder(base, path) || path === pending) continue;
      const files = await disk.readdir(path).catch(() => null);
      if (!files?.every(file => helperFile.test(file))) continue;
      batch.push([name, files]);
      if (batch.length === 50) await flush();
    }
    if (batch.length) await flush();
  } finally { await dir.close(); }
}

// Open what a helper displaced, if anything, and verify one regular note by
// descriptor. Never wait on another file type, and reclaim only by descriptor.
async function readHeld(quarantine: string, dir: Directory): Promise<Partial<MacRescue>> {
  const { promises: disk, constants } = require("fs");
  await checkDirectory(quarantine, dir);
  const names = (await disk.readdir(quarantine)).filter(name => name.endsWith(".held"));
  if (!names.length) return {};
  if (names.length > 1) throw Error();
  const { dev } = await dir.stat({ bigint: true });
  const open = async (flags: number, ino?: bigint) => {
    const file = await disk.open(quarantine + "/" + names[0], flags | constants.O_NONBLOCK | noFollowAny) as unknown as MacFileHandle;
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== dev || !stat.ino || ino && ino !== stat.ino) throw Error();
      return { file, ino: stat.ino };
    } catch (error) {
      await file.close();
      throw error;
    }
  };
  const { file, ino } = await open(constants.O_RDONLY);
  let rescued: Uint8Array;
  try { rescued = Uint8Array.from(await file.readFile()); }
  finally { await file.close(); }
  return { rescued, releaseQuarantine: async () => {
    if (!await confirmMacBase()) throw Error();
    const held = await open(constants.O_RDWR, ino);
    try {
      await held.file.truncate(0);
      await held.file.sync();
    } finally { await held.file.close(); }
  } };
}

// Find an edit a change displaced. The journal already has the expected and next
// bytes. Anything else held is an edit, even if empty, since nothing is
// reclaimed before the journal settles. Empty means nothing is held.
async function findEdit(quarantine: string, dir: Directory, path: string, expected: Uint8Array | null,
  next: Uint8Array | null): Promise<Partial<MacRescue>> {
  try {
    const { rescued, ...held } = await readHeld(quarantine, dir);
    return !rescued || [expected, next].some(known => known && same(rescued, known)) ? held : { ...held, rescued };
  } catch { throw uninspected(quarantine, path); }
}
const uninspected = (quarantine: string, path: string) =>
  new SyncError(`An item that was at ${path} may be held in ${quarantine}. In Finder choose Go → Go to Folder, inspect the item ending in .held and move it back into the vault. Then sync again.`);

// Inspect an interrupted change. Its helper may have outlived the app and still
// be about to move the note, so nothing is decided before its lock is gone. No
// other helper ever uses this directory. Null means the directory was cleared,
// which only a base that is gone or still private can show.
export async function rescueMac(quarantine: string, path: string, expected: Uint8Array | null,
  next: Uint8Array | null): Promise<Partial<MacRescue> | null> {
  if (!await isJournaledMacFolder(quarantine)) throw new SyncError("Invalid private Mac folder in the journal. Preserve device storage for recovery.");
  const { promises: disk, constants } = require("fs");
  try { if (!await confirmMacBase()) return null; }
  catch (error) {
    throw error instanceof SyncError
      ? new SyncError(`${error.message} Keep that folder: an item that was at ${path} may be held in ${quarantine}.`) : error;
  }
  let dir: Directory;
  try { dir = await disk.open(quarantine, constants.O_DIRECTORY | constants.O_NONBLOCK | exclusiveLock | noFollowAny); }
  catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "ENOENT") return null;
    if (code === "EAGAIN") throw new SyncError(`An interrupted change to ${path} is still running on this Mac. Wait a moment, then sync again. If this continues, quit osascript in Activity Monitor and sync again.`);
    throw uninspected(quarantine, path);
  }
  try { return await findEdit(quarantine, dir, path, expected, next); }
  finally { await dir.close(); }
}

// Pin the actual vault and a fresh private directory for this publication.
// Reopen the full physical paths at each boundary to catch ancestor swaps.
export async function publishMac(root: string, path: string, size: number, hash: string,
  transfer: Transfer, prepare: () => Promise<void>) {
  try {
    await withPinnedMacDirs(root, null, ({ dir, temp, vaultPhysical, tempPhysical, confirm }) =>
      produce(dir, temp, confirm, path, size, hash, transfer, prepare, vaultPhysical, tempPhysical), exclusiveLock);
  } catch (error) {
    if (error instanceof SyncError && !(error instanceof MacFailure)) throw error;
    const message = error instanceof MacFailure ? error.message : "Mac creation unconfirmed.";
    const full = `${message} Check the destination and the private folder ${macPlace}. Preserve both versions. Retry or use Sync with manual pulls in settings.`;
    if (error instanceof MacOccupiedError) throw new MacOccupiedError(full);
    throw new SyncError(full);
  }
}

// Replace a note, or delete it when next is null. The journal must already
// name the quarantine, so an interrupted change never strands what it moved.
// The helper runs synchronously inside the exclusive section: Obsidian cannot
// hold the note open when it moves, or write to it before it is verified.
export async function replaceMac(root: string, quarantine: string, path: string, expected: Uint8Array,
  next: Uint8Array | null, exclusively: Exclusively): Promise<MacReplaceResult> {
  const verb = next ? "replacement" : "deletion";
  try {
    if (!validMacPath(path) || !isMacFolder(await macBase(), quarantine)) throw new MacFailure("Unsupported Mac path.");
    return await withPinnedMacDirs(root, quarantine, async ({ dir, temp, vaultPhysical, tempPhysical, confirm }) => {
      const header = new TextEncoder().encode(JSON.stringify([
        expected.length, bytesToHex(sha256(expected)), next && next.length, next && bytesToHex(sha256(next)),
        encodeURIComponent(path), encodeURIComponent(vaultPhysical), encodeURIComponent(tempPhysical),
      ]) + "\n");
      const input = new Uint8Array(header.length + (next?.length ?? 0));
      input.set(header);
      if (next) input.set(next, header.length);
      const args = ["-l", "JavaScript", "-e", macChangeScript, ".forge-" + crypto.randomUUID() + ".part", "sync"];
      let phase = "launch";
      await confirm();
      const ran = await exclusively(() => {
        const { status, stderr } = require("child_process").spawnSync("/usr/bin/osascript", args,
          { env: {}, input, stdio: ["pipe", "ignore", "pipe", dir.fd, temp.fd], timeout: 60000 });
        const tracker = createStderrPhaseTracker(p => { phase = p; });
        if (stderr) tracker.push(stderr);
        tracker.flush();
        if (status !== 0) throw new MacFailure(`Mac ${verb} stopped during ${phase}.`);
      });
      if (!ran) return { landed: false };
      await confirm();
      if (phase === "stale") return { landed: false };
      const held = phase === "done" ? await findEdit(quarantine, temp, path, expected, next) : null;
      if (!held?.releaseQuarantine) throw new MacFailure(`Mac ${verb} stopped during ${phase}.`);
      return { landed: true, ...held };
    }, exclusiveLock);
  } catch (error) {
    if (error instanceof SyncError && !(error instanceof MacFailure)) throw error;
    const message = error instanceof MacFailure ? error.message : `Mac ${verb} unconfirmed.`;
    throw new SyncError(`${message} Check ${path} and the private folder ${quarantine}. Preserve both versions. Retry or use Sync with manual pulls in settings.`);
  }
}
