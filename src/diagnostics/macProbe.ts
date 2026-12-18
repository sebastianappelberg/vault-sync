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
    function setMode(target) {
      var mode = $.calloc(2, 1), actual = $.calloc(2, 1);
      check(mode && actual);
      mode[0] = 128;
      mode[1] = 1;
      check(mode[0] === 128 && mode[1] === 1);
      check($.filesec_set_property(target, 4, mode) === 0);
      check($.filesec_get_property(target, 4, actual) === 0);
      check(actual[0] === 128 && actual[1] === 1);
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
    return report("complete");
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

const labels = ["Node baseline fclonefileat", "occupied fclonefileat", "moved protected fclonefileat",
  "ordinary fclonefileat", "unmoved protected fclonefileat", "ordinary write open", "unmoved protected write open"];
const expectedResults = ["0", "-1,17", "0", "0", "0", "0,0", "-1,13"];
const darwinErrors: Record<string, string> = {
  1: "EPERM", 5: "EIO", 9: "EBADF", 13: "EACCES", 17: "EEXIST", 18: "EXDEV",
  22: "EINVAL", 28: "ENOSPC", 30: "EROFS", 45: "ENOTSUP", 102: "EOPNOTSUPP",
};

export function parseProbe(output: string) {
  const [status, ...calls] = output.split("|");
  const invalid = { complete: false, text: "No usable JXA bridge response." };
  if (!status || !/^(?:bridge-)?[a-z]+$/.test(status) || calls.length > labels.length) return invalid;
  const lines: string[] = [];
  let passed = calls.length === labels.length;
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
    if (i >= 5 && call === "0,0") lines.push(label + " · allowed");
    else lines.push(label + " · return " + rc + ", errno " + err + (code ? " " + code : ""));
    // errno is meaningful only on failure.
    if (expectedResults[i] === "0" ? rc !== "0" : call !== expectedResults[i]) passed = false;
  }
  const complete = status === "complete" && passed;
  if (!complete) {
    const reason: Record<string, string> = {
      launch: "Could not start osascript.", bridge: "No usable JXA response.",
      birth: "Could not confirm EACCES for all three writable opens.", producer: "Producer write or flush failed.",
      move: "Exclusive move failed.", occupied: "Could not confirm EEXIST for occupied clone.",
      controls: "Could not verify ordinary write access and protected write denial.",
      clone: "Descriptor clone checks failed.", independence: "Producer append or flush failed.",
    };
    if (status === "complete") return invalid;
    lines.unshift("Stopped at " + status + ". " + (reason[status] ?? "Capability unconfirmed."));
  }
  return { complete, text: lines.join("\n") };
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
export async function inspectProbe(root: string) {
  const { promises: disk, constants: c } = require("fs");
  // Darwin O_NOFOLLOW_ANY also rejects substitution of the temporary
  // directory by a symlink during the independent checks.
  const flags = (require("process").platform === "darwin" ? noFollowAny : c.O_NOFOLLOW) | c.O_NONBLOCK;
  for (const [name, expected] of Object.entries({ moved: "original!", stage: "decoy", occupied: "keep", fresh: "original",
    node: "original", "node-copy": "original", ordinary: "original", "ordinary-copy": "original", unmoved: "original", "unmoved-copy": "original" })) {
    const file = await disk.open(root + "/" + name, flags);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size !== expected.length)
        return "Unexpected identity, mode or length for " + name;
      const buf = new Uint8Array(expected.length);
      const { bytesRead } = await file.read(buf, 0, buf.length, 0);
      if (bytesRead !== buf.length || new TextDecoder().decode(buf) !== expected) return "Wrong bytes for " + name;
    } finally { await file.close(); }
  }
  for (const [kind, access] of [["write", c.O_WRONLY], ["append", c.O_WRONLY | c.O_APPEND], ["read/write", c.O_RDWR]] as const) {
    try {
      const writer = await disk.open(root + "/moved", flags | access);
      await writer.close();
      return "Source accepted a second writer";
    } catch (error) {
      if ((error as { code?: string }).code !== "EACCES") return "Source denial inconclusive";
    }
    try {
      const clone = await disk.open(root + "/fresh", flags | access);
      await clone.close();
    } catch (error) {
      const code = (error as { code?: string }).code;
      return "Clone created but editability check failed for " + kind + " (" + (code ?? "unknown error") + ").";
    }
  }
  return "PASS · Ordinary write, append and read/write opens blocked. Move, substitution, occupied target, bytes, independent clone and editable mode 0600 checked.";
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
      const result = await inspectProbe(root);
      await checkDirectory(root, dir);
      return result + details + "\n" + root;
    } finally { await dir.close(); }
  } catch { return "Inconclusive at " + step + "." + details + "\n" + root; }
}
