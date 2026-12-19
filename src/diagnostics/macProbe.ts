// Fixed JXA in the BRAT bundle. No vault paths, preferences or secrets.
// fd 3 pins the disposable directory. Never unlink anything, reopen a name
// for truncation, or write through a descriptor obtained without O_EXCL.
export const macProbeScript = String.raw`
function run() {
  var step = "bindings", results = [];
  function report(status) { return [status].concat(results).join("|"); }
  try {
    function bind(name, result, args) { ObjC.bindFunction(name, [result, args]); }
    var ptr = "void *", str = "char *", int = "int";
    bind("__error", "int *", []);
    bind("fchdir", int, [int]);
    bind("acl_from_text", ptr, [str]);
    bind("filesec_init", ptr, []);
    bind("filesec_set_property", int, [ptr, int, ptr]);
    bind("calloc", ptr, ["unsigned long", "unsigned long"]);
    bind("filesec_get_property", int, [ptr, int, ptr]);
    bind("openx_np", int, [str, int, ptr]);
    bind("write", "long", [int, str, "unsigned long"]);
    bind("fsync", int, [int]);
    bind("close", int, [int]);
    bind("renamex_np", int, [str, str, "unsigned int"]);
    bind("fclonefileat", int, [int, int, str, "unsigned int"]);
    // Non-variadic Darwin bindings for Phase 0 checks. Avoid variadic fcntl/openat
    // because ARM64 Apple Silicon passes variadic arguments on the stack.
    bind("mkdirat", int, [int, str, "unsigned short"]);
    bind("symlinkat", int, [str, int, str]);
    bind("fchflags", int, [int, "unsigned int"]);
    bind("ftruncate", int, [int, "long"]);
    bind("renameatx_np", int, [int, str, int, str, "unsigned int"]);
    bind("__fcntl", int, [int, int, ptr]);
    bind("mkdirx_np", int, [str, ptr]);
    bind("acl_get_fd", ptr, [int]);
    bind("acl_copy_ext", "long", [ptr, ptr, "long"]);
    var failed = {};
    function check(ok) { if (!ok) throw failed; }
    var errno = $.__error(); // Darwin thread-local errno, read immediately after failure
    step = "directory";
    check($.fchdir(3) === 0);
    function clone(fd, name) {
      // Capture before conversion, logging or another native call.
      try {
        errno[0] = 0;
        var rc = $.fclonefileat(fd, 3, name, 0);
        var err = errno[0];
        if (typeof rc !== "number" || typeof err !== "number") throw failed;
        results.push(rc + "," + err);
        return name === "occupied" ? rc === -1 && err === 17 : rc === 0;
      } catch (_) {
        results.push("bridge");
        return false;
      }
    }
    step = "baseline";
    var baseline = clone(4, "node-copy");
    step = "acl";
    // Darwin KAUTH_WKG_EVERYBODY. Supplying the GUID avoids name lookup.
    var acl = $.acl_from_text("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:write,append\n");
    var sec = $.filesec_init();
    check(acl && sec);
    // Darwin mode_t is uint16_t. Use aligned native byte buffers (little
    // endian on Intel and Apple silicon), including a separate readback.
    function setMode(target, low) {
      var lo = low || 128;
      var mode = $.calloc(2, 1), actual = $.calloc(2, 1);
      check(mode && actual);
      mode[0] = lo;
      mode[1] = 1;
      check(mode[0] === lo && mode[1] === 1);
      check($.filesec_set_property(target, 4, mode) === 0);
      check($.filesec_get_property(target, 4, actual) === 0);
      check(actual[0] === lo && actual[1] === 1);
    }
    step = "mode";
    setMode(sec);
    step = "security";
    // FILESEC_ACL dereferences an acl_t *, i.e. a pointer to a handle.
    var address = Ref("void **");
    address[0] = acl;
    check($.filesec_set_property(sec, 5, address) === 0);
    function write(fd, bytes) {
      check(Number($.write(fd, bytes, bytes.length)) === bytes.length && $.fsync(fd) === 0);
    }
    function create(name, security) {
      // O_RDWR | O_NOFOLLOW | O_CREAT | O_EXCL
      var fd = $.openx_np(name, 0xb02, security || sec);
      check(fd >= 0);
      return fd;
    }
    function denied(name, flags) {
      errno[0] = 0;
      var fd = $.openx_np(name, 0x100 | flags, sec);
      if (fd >= 0) $.close(fd);
      return fd === -1 && errno[0] === 13; // EACCES
    }
    step = "create";
    var source = create("stage");
    step = "birth";
    check(denied("stage", 1) && denied("stage", 9) && denied("stage", 2));
    step = "producer";
    write(source, "original");
    step = "move";
    check($.renamex_np("stage", "moved", 4) === 0); // RENAME_EXCL
    step = "swap";
    write(create("stage"), "decoy");
    step = "occupied";
    write(create("occupied"), "keep");
    check(clone(source, "occupied"));
    step = "clone";
    var primary = clone(source, "fresh");
    // Match the producer's access, mode and flush, varying ACL and move.
    step = "ordinary";
    var plain = $.filesec_init();
    check(plain);
    setMode(plain);
    var ordinary = create("ordinary", plain);
    write(ordinary, "original");
    var normal = clone(ordinary, "ordinary-copy");
    step = "unmoved";
    var unmoved = create("unmoved");
    write(unmoved, "original");
    var protectedCopy = clone(unmoved, "unmoved-copy");
    step = "controls";
    // Confirm the intended difference even when a clone failed. Never
    // use either access check as a clone source or write through it.
    function access(name, security, allow) {
      try {
        errno[0] = 0;
        var writer = $.openx_np(name, 0x101, security);
        var err = errno[0];
        if (writer >= 0) {
          check($.close(writer) === 0);
          results.push("0,0");
          return allow;
        }
        check(writer === -1 && typeof err === "number");
        results.push("-1," + err);
        return !allow && err === 13;
      } catch (_) {
        results.push("bridge");
        return false;
      }
    }
    var writable = access("ordinary", plain, true);
    var blocked = access("unmoved", sec, false);
    check(writable && blocked);
    if (!baseline || !primary || !normal || !protectedCopy) return report("clone");
    step = "independence";
    write(source, "!");
    function recordCall(fn) {
      try {
        errno[0] = 0;
        var rc = fn();
        var err = errno[0];
        if (typeof rc !== "number" || typeof err !== "number") throw failed;
        results.push(rc + "," + err);
        return { ok: true, rc: rc, err: err };
      } catch (_) {
        results.push("bridge");
        return { ok: false, rc: -1, err: 0 };
      }
    }
    var phase0Ok = true;
    step = "cloneflags";
    var pathBuf = $.calloc(1024, 1);
    check(pathBuf);
    function getPath(fd) {
      pathBuf[0] = 0;
      errno[0] = 0;
      check($.__fcntl(fd, 50, pathBuf) === 0); // F_GETPATH = 50
      var text = "";
      for (var pi = 0; pi < 1024 && pathBuf[pi] !== 0; pi++) text += String.fromCharCode(pathBuf[pi]);
      check(text.length > 0 && pi < 1024);
      return text;
    }
    var rootPath = getPath(3);
    var protectedDirs = [];
    function checkProtectedDirs() {
      check(getPath(3) === rootPath);
      for (var di = 0; di < protectedDirs.length; di++) {
        check(getPath(protectedDirs[di][0]) === rootPath + "/" + protectedDirs[di][1]);
      }
    }
    function checkACL(handle, wanted) {
      var requested = $.calloc(256, 1), observed = $.calloc(256, 1);
      check(requested && observed);
      var length = Number($.acl_copy_ext(requested, wanted, 256));
      check(length > 0 && length <= 256);
      var current = $.acl_get_fd(handle);
      check(current && Number($.acl_copy_ext(observed, current, 256)) === length);
      for (var ai = 0; ai < length; ++ai) check(observed[ai] === requested[ai]);
    }
    // Protect disposable subdirs at birth with mode 0700 and deny:delete ACL (same as src/sync/macDirectory.ts).
    var dirAcl = $.acl_from_text("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:delete\n");
    var dirSec = $.filesec_init();
    check(dirAcl && dirSec);
    setMode(dirSec, 192);
    var dirAddr = Ref("void **");
    dirAddr[0] = dirAcl;
    check($.filesec_set_property(dirSec, 5, dirAddr) === 0);
    function makeProtectedDir(parentFd, parentRel, name) {
      check(name.indexOf("/") === -1);
      check($.fchdir(parentFd) === 0);
      checkProtectedDirs();
      check($.mkdirx_np(name, dirSec) === 0);
      var fd = $.openx_np(name, 0x20100000, plain); // O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY
      check(fd >= 0);
      check($.fchdir(3) === 0);
      checkACL(fd, dirAcl);
      protectedDirs.push([fd, parentRel ? parentRel + "/" + name : name]);
      checkProtectedDirs();
      return fd;
    }
    var boxfd = makeProtectedDir(3, "", "box");
    var subfd = makeProtectedDir(boxfd, "box", "sub");
    checkProtectedDirs();
    check($.symlinkat("sub", boxfd, "sym") === 0);
    checkProtectedDirs();
    check($.symlinkat("..", boxfd, "sym-out") === 0);
    // Positive Darwin XNU allowlist per clonefile(2) and bsd/sys/errno.h:
    // ENOTCAPABLE (107) for CLONE_RESOLVE_BENEATH containment, ELOOP (62) for symlink refusal.
    // EEXIST (17) / EISDIR (21) indicate traversal reached existing parent directory ".".
    function isBeneathEscape(rc, err) {
      return rc === -1 && err === 107;
    }
    function isBeneathSymlinkEscape(rc, err) {
      return rc === -1 && (err === 107 || err === 62);
    }
    function isParentDirCollision(rc, err) {
      return rc === -1 && (err === 17 || err === 21);
    }
    function isFlagUnsupported(rc, err) {
      return rc === -1 && err === 22;
    }
    function cloneInBox(name, flags) {
      checkProtectedDirs();
      return recordCall(function () { return $.fclonefileat(unmoved, boxfd, name, flags); });
    }
    var r7 = cloneInBox("sub/nofollow", 0x0008);
    var r8 = cloneInBox("sym/nofollow-sym", 0x0008);
    // Target "../." so traversal without CLONE_RESOLVE_BENEATH hits the existing parent
    // directory (EEXIST/EISDIR) and never creates a file even if box is moved outside root.
    var r9 = cloneInBox("../.", 0x0008);
    var nofollowSupported = r7.ok && r7.rc === 0 && r8.ok && r8.rc === -1 && r8.err === 62 &&
      r9.ok && (isParentDirCollision(r9.rc, r9.err) || isBeneathSymlinkEscape(r9.rc, r9.err));
    var nofollowUnsupported = r7.ok && isFlagUnsupported(r7.rc, r7.err) &&
      r8.ok && isFlagUnsupported(r8.rc, r8.err) && r9.ok && isFlagUnsupported(r9.rc, r9.err);
    if (!nofollowSupported && !nofollowUnsupported) phase0Ok = false;
    var r10 = cloneInBox("sub/beneath", 0x0010);
    // Standalone RESOLVE_BENEATH guarantees containment, not in-tree symlink refusal; record exact (rc, errno).
    var r11 = cloneInBox("sym/beneath-sym", 0x0010);
    var r12 = cloneInBox("sym-out/.", 0x0010);
    var r13 = cloneInBox("../.", 0x0010);
    var beneathSupported = r10.ok && r10.rc === 0 &&
      r11.ok && (r11.rc === 0 || isBeneathSymlinkEscape(r11.rc, r11.err)) &&
      r12.ok && isBeneathSymlinkEscape(r12.rc, r12.err) &&
      r13.ok && isBeneathEscape(r13.rc, r13.err);
    var beneathUnsupported = r10.ok && isFlagUnsupported(r10.rc, r10.err) &&
      r11.ok && isFlagUnsupported(r11.rc, r11.err) &&
      r12.ok && isFlagUnsupported(r12.rc, r12.err) &&
      r13.ok && isFlagUnsupported(r13.rc, r13.err);
    if (!beneathSupported && !beneathUnsupported) phase0Ok = false;
    var r14 = cloneInBox("sub/both", 0x0018);
    var r15 = cloneInBox("sym/both-sym", 0x0018);
    var r16 = cloneInBox("../.", 0x0018);
    var bothSupported = r14.ok && r14.rc === 0 && r15.ok && r15.rc === -1 && r15.err === 62 &&
      r16.ok && isBeneathEscape(r16.rc, r16.err);
    var bothUnsupported = r14.ok && isFlagUnsupported(r14.rc, r14.err) &&
      r15.ok && isFlagUnsupported(r15.rc, r15.err) && r16.ok && isFlagUnsupported(r16.rc, r16.err);
    if ((!bothSupported && !bothUnsupported) || (bothSupported && (!nofollowSupported || !beneathSupported))) phase0Ok = false;
    step = "getpath";
    checkProtectedDirs();
    check($.mkdirat(3, "Sub", 448) === 0);
    var caseOpenedLower = true;
    errno[0] = 0;
    var caseFd = $.openx_np("sub", 0x20100000, plain);
    if (caseFd < 0) {
      check(errno[0] === 2);
      caseOpenedLower = false;
      caseFd = $.openx_np("Sub", 0x20100000, plain);
    }
    check(caseFd >= 0);
    pathBuf[0] = 0;
    try {
      errno[0] = 0;
      var gpRc = $.__fcntl(caseFd, 50, pathBuf); // F_GETPATH = 50
      var gpErr = errno[0];
      check($.close(caseFd) === 0);
      if (typeof gpRc !== "number" || typeof gpErr !== "number") throw failed;
      if (gpRc === 0) {
        var pathText = "";
        for (var pi = 0; pi < 1024 && pathBuf[pi] !== 0; pi++) pathText += String.fromCharCode(pathBuf[pi]);
        if (pi < 1024 && pathText.slice(-4) === "/Sub") results.push(caseOpenedLower ? "0,0" : "0,1");
        else { results.push("1,0"); phase0Ok = false; }
      } else {
        results.push(gpRc + "," + gpErr);
        phase0Ok = false;
      }
    } catch (_) {
      results.push("bridge");
      phase0Ok = false;
    }
    step = "stagedel";
    var delAcl = $.acl_from_text("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:write,append,delete\n");
    var delSec = $.filesec_init();
    check(delAcl && delSec);
    setMode(delSec);
    var delAddr = Ref("void **");
    delAddr[0] = delAcl;
    check($.filesec_set_property(delSec, 5, delAddr) === 0);
    check($.fchdir(3) === 0);
    checkProtectedDirs();
    var stageDel = $.openx_np("stage-del", 0xb0a, delSec); // O_RDWR | O_APPEND | O_NOFOLLOW | O_CREAT | O_EXCL
    check(stageDel >= 0);
    checkProtectedDirs();
    check($.fchflags(stageDel, 4) === 0); // UF_APPEND
    checkProtectedDirs();
    write(stageDel, "original");
    checkProtectedDirs();
    check($.fchflags(stageDel, 0) === 0); // Clear only UF_APPEND; deny:write,append,delete stays on ACL
    checkProtectedDirs();
    var r18 = recordCall(function () { return $.fclonefileat(stageDel, 3, "stage-del-copy", 0); });
    if (!r18.ok || r18.rc !== 0) phase0Ok = false;
    checkProtectedDirs();
    var r19 = recordCall(function () { return $.ftruncate(stageDel, 0); });
    if (!r19.ok || r19.rc !== 0) phase0Ok = false;
    else check($.fsync(stageDel) === 0);
    check($.close(stageDel) === 0);
    step = "renameatx";
    var qfd = makeProtectedDir(3, "", "quarantine");
    function createIn(dirfd, leaf, bytes) {
      check(leaf.indexOf("/") === -1);
      check($.fchdir(dirfd) === 0);
      checkProtectedDirs();
      // O_NOFOLLOW_ANY | O_RDWR | O_CREAT | O_EXCL (XNU rejects O_NOFOLLOW_ANY | O_NOFOLLOW with EINVAL)
      var fd = $.openx_np(leaf, 0x20000a02, plain);
      check(fd >= 0);
      checkProtectedDirs();
      write(fd, bytes);
      check($.close(fd) === 0);
      check($.fchdir(3) === 0);
    }
    createIn(3, "swap-live", "old-live");
    createIn(qfd, "swapped", "new-live");
    createIn(3, "excl-src", "displaced");
    createIn(3, "excl-src2", "other");
    createIn(3, "sym-src", "sym-test");
    createIn(subfd, "swap-target", "keep-sub");
    checkProtectedDirs();
    var r20 = recordCall(function () { return $.renameatx_np(qfd, "swapped", 3, "swap-live", 0x12); }); // RENAME_SWAP | RENAME_NOFOLLOW_ANY
    if (!r20.ok || r20.rc !== 0) phase0Ok = false;
    checkProtectedDirs();
    var r21 = recordCall(function () { return $.renameatx_np(3, "excl-src", qfd, "moved-q", 0x14); }); // RENAME_EXCL | RENAME_NOFOLLOW_ANY
    if (!r21.ok || r21.rc !== 0) phase0Ok = false;
    checkProtectedDirs();
    var r22 = recordCall(function () { return $.renameatx_np(3, "excl-src2", qfd, "moved-q", 0x14); });
    if (!r22.ok || r22.rc !== -1 || r22.err !== 17) phase0Ok = false;
    checkProtectedDirs();
    var r23 = recordCall(function () { return $.renameatx_np(3, "sym-src", boxfd, "sym/moved", 0x14); });
    if (!r23.ok || r23.rc !== -1 || r23.err !== 62) phase0Ok = false;
    checkProtectedDirs();
    var r24 = recordCall(function () { return $.renameatx_np(3, "sym-src", boxfd, "sym/swap-target", 0x12); });
    if (!r24.ok || r24.rc !== -1 || r24.err !== 62) phase0Ok = false;
    check($.close(subfd) === 0 && $.close(qfd) === 0 && $.close(boxfd) === 0);
    return report(phase0Ok ? "complete" : "capabilities");
  } catch (error) { return report(error === failed ? step : "bridge-" + step); }
  // The short-lived process releases all descriptors and ACL allocations.
}
`;

interface DirectoryStat {
  dev: bigint; ino: bigint; nlink: bigint; mode: bigint; uid: bigint; isDirectory(): boolean;
}
interface File {
  stat(options: { bigint: true }): Promise<DirectoryStat>;
  fd: number;
  stat(): Promise<{ mode: number; nlink: number; size: number; isFile(): boolean }>;
  read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
  writeFile(data: string): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}
interface Disk {
  lstat(path: string, options: { bigint: true }): Promise<DirectoryStat>;
  mkdtemp(prefix: string): Promise<string>;
  open(path: string, flags: number, mode?: number): Promise<File>;
}
declare function require(module: "fs"): { promises: Disk; constants: {
  O_NOFOLLOW: number; O_DIRECTORY: number; O_NONBLOCK: number;
  O_CREAT: number; O_EXCL: number; O_WRONLY: number; O_RDWR: number; O_APPEND: number;
} };
declare function require(module: "process"): { platform: string; getuid(): number };
declare function require(module: "child_process"): {
  spawn(command: string, args: string[], options: { cwd: string; env: object; stdio: (string | number)[]; timeout: number }): {
    stdout: { setEncoding(value: string): void; on(event: "data", callback: (data: string) => void): void };
    once(event: "error", callback: () => void): void;
    once(event: "close", callback: (code: number | null) => void): void;
  };
};

function invoke(fd: number, baseline: number): Promise<string> {
  return new Promise(resolve => {
    const child = require("child_process").spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", macProbeScript],
      { cwd: "/private/tmp", env: {}, stdio: ["ignore", "pipe", "ignore", fd, baseline], timeout: 15000 });
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", data => { output += data; });
    child.once("error", () => resolve("launch"));
    child.once("close", code => resolve(code === 0 ? output.trim() : "bridge"));
  });
}

const labels = [
  "Node baseline fclonefileat", "occupied fclonefileat", "moved protected fclonefileat",
  "ordinary fclonefileat", "unmoved protected fclonefileat", "ordinary write open", "unmoved protected write open",
  "CLONE_NOFOLLOW_ANY real subdir", "CLONE_NOFOLLOW_ANY internal symlink", "CLONE_NOFOLLOW_ANY .. escape",
  "CLONE_RESOLVE_BENEATH real subdir", "CLONE_RESOLVE_BENEATH internal symlink",
  "CLONE_RESOLVE_BENEATH escaping symlink", "CLONE_RESOLVE_BENEATH .. escape",
  "CLONE_NOFOLLOW_ANY|RESOLVE_BENEATH real subdir", "CLONE_NOFOLLOW_ANY|RESOLVE_BENEATH internal symlink", "CLONE_NOFOLLOW_ANY|RESOLVE_BENEATH .. escape",
  "F_GETPATH exact spelling",
  "deny:delete stage fclonefileat", "deny:delete stage ftruncate(0)",
  "renameatx_np RENAME_SWAP|NOFOLLOW_ANY", "renameatx_np RENAME_EXCL|NOFOLLOW_ANY empty",
  "renameatx_np RENAME_EXCL|NOFOLLOW_ANY occupied", "renameatx_np RENAME_EXCL|NOFOLLOW_ANY symlinked subdir",
  "renameatx_np RENAME_SWAP|NOFOLLOW_ANY symlinked subdir",
];
const expectedResults = ["0", "-1,17", "0", "0", "0", "0,0", "-1,13"];
const darwinErrors: Record<string, string> = {
  1: "EPERM", 2: "ENOENT", 5: "EIO", 9: "EBADF", 12: "ENOMEM", 13: "EACCES", 14: "EFAULT", 17: "EEXIST", 18: "EXDEV",
  20: "ENOTDIR", 21: "EISDIR", 22: "EINVAL", 28: "ENOSPC", 30: "EROFS", 45: "ENOTSUP",
  62: "ELOOP", 63: "ENAMETOOLONG", 66: "ENOTEMPTY", 102: "EOPNOTSUPP", 107: "ENOTCAPABLE",
};

function isBeneathEscapeCall(call: string): boolean {
  return call === "-1,107";
}
function isBeneathSymlinkEscapeCall(call: string): boolean {
  return call === "-1,107" || call === "-1,62";
}
function isParentDirCollisionCall(call: string): boolean {
  return call === "-1,17" || call === "-1,21";
}

export interface CloneFlagSupport {
  nofollowAny: boolean;
  resolveBeneath: boolean;
  both: boolean;
}

export function parseProbe(output: string): { complete: boolean; text: string; cloneFlags: CloneFlagSupport } {
  const [status, ...calls] = output.split("|");
  const none: CloneFlagSupport = { nofollowAny: false, resolveBeneath: false, both: false };
  const invalid = { complete: false, text: "No usable JXA bridge response.", cloneFlags: none };
  if (!status || !/^(?:bridge-)?[a-z]+$/.test(status) || calls.length > labels.length) return invalid;
  const lines: string[] = [];
  let passed = calls.length === labels.length;
  const isEinval = (c: string | undefined) => c === "-1,22";
  const isRcZero = (c: string | undefined) => typeof c === "string" && /^0,-?\d{1,10}$/.test(c);
  for (const [i, call] of calls.entries()) {
    const label = labels[i];
    if (call === "bridge") {
      lines.push(label + " · JXA bridge failure");
      passed = false;
      continue;
    }
    if (!/^-?\d{1,10},-?\d{1,10}$/.test(call)) return invalid;
    const [rc, err] = call.split(",") as [string, string];
    const code = rc === "-1" ? darwinErrors[err] : undefined;
    if ((i === 5 || i === 6) && call === "0,0") {
      lines.push(label + " · allowed");
    } else if (i >= 7 && i <= 16 && call === "-1,22") {
      lines.push(label + " · return " + rc + ", errno " + err + (code ? " " + code : "") + " (unsupported; macOS 15+)");
    } else if (i === 9) {
      const note = isParentDirCollisionCall(call) ? " (permitted without RESOLVE_BENEATH)" : isBeneathSymlinkEscapeCall(call) ? " (blocked)" : "";
      lines.push(label + " · return " + rc + ", errno " + err + (code ? " " + code : "") + note);
    } else if (i === 10) {
      const note = call === "-1,45" || call === "-1,102" ? " (unsupported)" : "";
      lines.push(label + " · return " + rc + ", errno " + err + (code ? " " + code : "") + note);
    } else if (i === 11) {
      const note = rc === "0" ? " (followed in-tree symlink; requires NOFOLLOW_ANY to block)" : isBeneathSymlinkEscapeCall(call) ? " (blocked)" : "";
      lines.push(label + " · return " + rc + ", errno " + err + (code ? " " + code : "") + note);
    } else if (i === 17) {
      if (call === "0,0") lines.push(label + ' · return 0, opened "sub", ends with /Sub');
      else if (call === "0,1") lines.push(label + ' · return 0, opened "Sub" (case-sensitive), ends with /Sub');
      else if (call === "1,0") lines.push(label + " · return 0, spelling did not end with /Sub");
      else lines.push(label + " · return " + rc + ", errno " + err + (code ? " " + code : ""));
    } else {
      lines.push(label + " · return " + rc + ", errno " + err + (code ? " " + code : ""));
    }
    // errno is meaningful only on failure.
    if (i < expectedResults.length) {
      if (expectedResults[i] === "0" ? rc !== "0" : call !== expectedResults[i]) passed = false;
    } else if (i >= 7 && i <= 16) {
      // Validated per flag group below so EINVAL (22) on an entire macOS 15+ group is informational.
    } else if (i === 18 || i === 19 || i === 20 || i === 21) {
      if (rc !== "0") passed = false;
    } else if (i === 23 || i === 24) {
      if (call !== "-1,62") passed = false;
    } else if (i === 17) {
      if (call !== "0,0" && call !== "0,1") passed = false;
    } else if (i === 22) {
      if (call !== "-1,17") passed = false;
    }
  }
  const c7 = calls[7], c8 = calls[8], c9 = calls[9];
  const c10 = calls[10], c11 = calls[11], c12 = calls[12], c13 = calls[13];
  const c14 = calls[14], c15 = calls[15], c16 = calls[16];
  const nofollowSupported = isRcZero(c7) && c8 === "-1,62" &&
    c9 !== undefined && (isParentDirCollisionCall(c9) || isBeneathSymlinkEscapeCall(c9));
  const nofollowUnsupported = isEinval(c7) && isEinval(c8) && isEinval(c9);
  const beneathSupported = isRcZero(c10) &&
    c11 !== undefined && (isRcZero(c11) || isBeneathSymlinkEscapeCall(c11)) &&
    c12 !== undefined && isBeneathSymlinkEscapeCall(c12) &&
    c13 !== undefined && isBeneathEscapeCall(c13);
  const beneathUnsupported = isEinval(c10) && isEinval(c11) && isEinval(c12) && isEinval(c13);
  const bothSupported = isRcZero(c14) && c15 === "-1,62" &&
    c16 !== undefined && isBeneathEscapeCall(c16);
  const bothUnsupported = isEinval(c14) && isEinval(c15) && isEinval(c16);
  if (calls.length === labels.length) {
    if (!nofollowSupported && !nofollowUnsupported) passed = false;
    if (!beneathSupported && !beneathUnsupported) passed = false;
    if ((!bothSupported && !bothUnsupported) || (bothSupported && (!nofollowSupported || !beneathSupported))) passed = false;
  }
  const cloneFlags: CloneFlagSupport = {
    nofollowAny: nofollowSupported,
    resolveBeneath: beneathSupported,
    both: bothSupported,
  };
  const complete = status === "complete" && passed;
  if (!complete) {
    const reason: Record<string, string> = {
      launch: "Could not start osascript.", bridge: "No usable JXA response.",
      birth: "Could not confirm EACCES for all three writable opens.", producer: "Producer write or flush failed.",
      move: "Exclusive move failed.", occupied: "Could not confirm EEXIST for occupied clone.",
      controls: "Could not verify ordinary write access and protected write denial.",
      clone: "Descriptor clone checks failed.", independence: "Producer append or flush failed.",
      cloneflags: "Could not set up clone flag checks.", getpath: "Could not set up F_GETPATH spelling check.",
      stagedel: "Could not set up deny:delete staging check.", renameatx: "Could not set up renameatx_np checks.",
      capabilities: "One or more Phase 0 capability checks failed.",
    };
    if (status === "complete") return invalid;
    lines.unshift("Stopped at " + status + ". " + (reason[status] ?? "Capability unconfirmed."));
  }
  return { complete, text: lines.join("\n"), cloneFlags };
}

const noFollowAny = 0x20000000; // Darwin O_NOFOLLOW_ANY
function errorCode(error: unknown) {
  return (error as { code?: string }).code ?? "unknown error";
}

// lstat works even when mode 0000 prevents reading. Only try writable
// opens on single-link regular files. Never truncate or write through them.
export async function measureSources(root: string) {
  const { promises: disk, constants: c } = require("fs");
  const flags = (require("process").platform === "darwin" ? noFollowAny : c.O_NOFOLLOW) | c.O_NONBLOCK;
  const lines: string[] = [];
  let passed = true;
  for (const name of ["node", "ordinary", "unmoved", "moved", "stage"]) {
    let line = name;
    try {
      const stat = await disk.lstat(root + "/" + name, { bigint: true });
      const mode = stat.mode & 0o7777n;
      line += " mode " + mode.toString(8).padStart(4, "0");
      if (mode !== 0o600n) passed = false;
      if ((stat.mode & 0o170000n) !== 0o100000n || stat.nlink !== 1n) {
        passed = false;
        line += " unexpected file";
      } else {
        const ordinary = name === "ordinary" || name === "node";
        let writer;
        try {
          writer = await disk.open(root + "/" + name, flags | c.O_WRONLY);
        } catch (error) {
          line += " write open " + errorCode(error);
          if (ordinary || errorCode(error) !== "EACCES") passed = false;
        }
        if (writer) {
          await writer.close();
          line += " write open allowed";
          if (!ordinary) passed = false;
        }
      }
    } catch (error) {
      line += " " + errorCode(error);
      passed = false;
    }
    lines.push(line);
  }
  return { passed, text: lines.join("\n") };
}

// Independent checks from the parent process. Never write via these opens.
export async function inspectProbe(root: string, options?: { cloneFlags?: CloneFlagSupport }) {
  const cloneFlags = options?.cloneFlags ?? { nofollowAny: true, resolveBeneath: true, both: true };
  const { promises: disk, constants: c } = require("fs");
  // Darwin O_NOFOLLOW_ANY also rejects substitution of the temporary
  // directory by a symlink during the independent checks.
  const flags = (require("process").platform === "darwin" ? noFollowAny : c.O_NOFOLLOW) | c.O_NONBLOCK;
  async function checkFile(name: string, expected: string) {
    const file = await disk.open(root + "/" + name, flags);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size !== expected.length)
        return "Unexpected identity, mode or length for " + name;
      if (expected.length > 0) {
        const buf = new Uint8Array(expected.length);
        const { bytesRead } = await file.read(buf, 0, buf.length, 0);
        if (bytesRead !== buf.length || new TextDecoder().decode(buf) !== expected) return "Wrong bytes for " + name;
      }
    } finally { await file.close(); }
    return null;
  }
  async function checkAbsent(name: string) {
    try {
      await disk.lstat(root + "/" + name, { bigint: true });
      return "Unexpected file present: " + name;
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
      return null;
    }
  }
  const expectedFiles: Record<string, string> = {
    moved: "original!", stage: "decoy", occupied: "keep", fresh: "original",
    node: "original", "node-copy": "original", ordinary: "original", "ordinary-copy": "original",
    unmoved: "original", "unmoved-copy": "original",
    "stage-del": "", "stage-del-copy": "original",
    "swap-live": "new-live", "quarantine/swapped": "old-live",
    "quarantine/moved-q": "displaced", "excl-src2": "other",
    "sym-src": "sym-test", "box/sub/swap-target": "keep-sub",
  };
  if (cloneFlags.nofollowAny) expectedFiles["box/sub/nofollow"] = "original";
  if (cloneFlags.resolveBeneath) expectedFiles["box/sub/beneath"] = "original";
  if (cloneFlags.both) expectedFiles["box/sub/both"] = "original";
  for (const [name, expected] of Object.entries(expectedFiles)) {
    const mismatch = await checkFile(name, expected);
    if (mismatch) return mismatch;
  }
  const subStat = await disk.lstat(root + "/Sub", { bigint: true });
  if (!subStat.isDirectory()) return "Unexpected non-directory for Sub";
  const absentFiles = ["excl-src", "box/sub/nofollow-sym", "box/sub/both-sym", "box/sub/moved"];
  if (!cloneFlags.nofollowAny) absentFiles.push("box/sub/nofollow");
  if (!cloneFlags.resolveBeneath) absentFiles.push("box/sub/beneath", "box/sub/beneath-sym");
  if (!cloneFlags.both) absentFiles.push("box/sub/both");
  for (const absent of absentFiles) {
    const mismatch = await checkAbsent(absent);
    if (mismatch) return mismatch;
  }
  if (cloneFlags.resolveBeneath) {
    try {
      const mismatch = await checkFile("box/sub/beneath-sym", "original");
      if (mismatch) return mismatch;
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
  }
  for (const [kind, access] of [["write", c.O_WRONLY], ["append", c.O_WRONLY | c.O_APPEND], ["read/write", c.O_RDWR]] as const) {
    for (const source of ["moved", "stage-del"]) {
      try {
        const writer = await disk.open(root + "/" + source, flags | access);
        await writer.close();
        return "Source accepted a second writer";
      } catch (error) {
        if ((error as { code?: string }).code !== "EACCES") return "Source denial inconclusive";
      }
    }
    for (const target of ["fresh", "stage-del-copy"]) {
      try {
        const clone = await disk.open(root + "/" + target, flags | access);
        await clone.close();
      } catch (error) {
        const code = (error as { code?: string }).code;
        return "Clone created but editability check failed for " + kind + " (" + (code ?? "unknown error") + ").";
      }
    }
  }
  return "PASS · Ordinary write, append and read/write opens blocked. Move, substitution, occupied target, bytes, independent clone, editable mode 0600, clone flags, F_GETPATH spelling, deny:delete stage truncate and renameatx_np checked.";
}

// Check the printed path against the open directory before and after inspection.
// All creation and writes in the child stay relative to the passed descriptor.
export async function checkDirectory(root: string, dir: Pick<File, "stat">) {
  const pinned = await dir.stat({ bigint: true });
  const named = await require("fs").promises.lstat(root, { bigint: true });
  if (!named.isDirectory() || named.dev !== pinned.dev || named.ino !== pinned.ino ||
      pinned.uid !== BigInt(require("process").getuid()) || (pinned.mode & 0o7777n) !== 0o700n)
    throw Error("Unexpected temporary directory");
}

export async function runMacProbe() {
  if (require("process").platform !== "darwin") return "Requires macOS.";
  const { promises: disk, constants: c } = require("fs");
  let root = "";
  let details = "";
  let step = "temporary directory";
  try {
    root = await disk.mkdtemp("/private/tmp/forge-acl-");
    const dir = await disk.open(root, c.O_DIRECTORY | c.O_NOFOLLOW);
    try {
      await checkDirectory(root, dir);
      step = "Node baseline";
      const baseline = await disk.open(root + "/node", noFollowAny | c.O_RDWR | c.O_CREAT | c.O_EXCL, 0o600);
      let report;
      try {
        await baseline.writeFile("original");
        await baseline.sync();
        await checkDirectory(root, dir);
        step = "launch";
        report = parseProbe(await invoke(dir.fd, baseline.fd));
      } finally { await baseline.close(); }
      details = "\n" + report.text;
      step = "independent file and access checks";
      await checkDirectory(root, dir);
      const measured = await measureSources(root);
      details += "\n" + measured.text;
      await checkDirectory(root, dir);
      if (!report.complete || !measured.passed)
        return (report.complete ? "Source mode or access checks failed." + details : details.trim()) + "\n" + root;
      const result = await inspectProbe(root, { cloneFlags: report.cloneFlags });
      await checkDirectory(root, dir);
      return result + details + "\n" + root;
    } finally { await dir.close(); }
  } catch { return "Inconclusive at " + step + "." + details + "\n" + root; }
}
