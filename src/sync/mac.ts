import { makeMacDirectory } from "./macDirectory";
import { checkDirectory } from "../diagnostics/macProbe";
import { sendVerified, type Child, type Transfer } from "./publication";
import { SyncError } from "./error";

declare function require(module: "process"): { platform: string };
declare function require(module: "child_process"): {
  spawn(command: string, args: string[], options: { env: object; stdio: (string | number)[]; timeout: number }):
    Child & { stderr: { on(event: "data", callback: (data: Uint8Array) => void): void } };
};
type Directory = Parameters<typeof checkDirectory>[1] & { fd: number; close(): Promise<void> };

declare function require(module: "fs"): {
  constants: { O_DIRECTORY: number };
  promises: {
    open(path: string, flags: number): Promise<Directory>;
    realpath(path: string): Promise<string>;
  };
};

// A writer deliberately retained by bypassing the private ACL could race
// the last hash and clone. All file data goes through the original descriptor.
export const macProducerScript = String.raw`
function run(args) {
  function phase(label) { console.log("forge-" + label); }
  phase("bindings");
  function check(ok) { if (!ok) throw Error("Mac trial stopped"); }
  function bind(name, result, args) { ObjC.bindFunction(name, [result, args]); }
  var ptr = "void *", str = "char *", int = "int", word = "unsigned long";
  bind("__error", "int *", []);
  bind("access", int, [str, int]);
  bind("fchdir", int, [int]);
  bind("acl_from_text", ptr, [str]);
  bind("fgetattrlist", int, [int, ptr, ptr, word, word]);
  bind("acl_set_fd", int, [int, ptr]);
  bind("fchflags", int, [int, "unsigned int"]);
  bind("acl_get_fd", ptr, [int]);
  bind("acl_copy_ext", "long", [ptr, ptr, "long"]);
  bind("filesec_init", ptr, []);
  bind("filesec_set_property", int, [ptr, int, ptr]);
  bind("filesec_get_property", int, [ptr, int, ptr]);
  bind("calloc", ptr, [word, word]);
  bind("openx_np", int, [str, int, ptr]);
  bind("write", "long", [int, ptr, word]);
  bind("read", "long", [int, ptr, word]);
  bind("pread", "long", [int, ptr, word, "long"]);
  bind("fsync", int, [int]);
  bind("close", int, [int]);
  bind("fclonefileat", int, [int, int, str, "unsigned int"]);
  bind("CC_SHA256_Init", int, [ptr]);
  bind("CC_SHA256_Update", int, [ptr, ptr, "unsigned int"]);
  bind("CC_SHA256_Final", int, [ptr, ptr]);

  // Keep the destination and digest out of process listings.
  var header = $.calloc(1, 1), line = "";
  check(header);
  for (;;) {
    check(line.length < 4096 && Number($.read(0, header, 1)) === 1);
    if (header[0] === 10) break;
    line += String.fromCharCode(header[0]);
  }
  var meta = JSON.parse(line);
  var size = meta[0], expected = meta[1], stage = args[0], dest = decodeURIComponent(meta[2]);
  check(size > 0 && size < 2147483648 && size === Math.floor(size));
  check(/^[0-9a-f]{64}$/.test(expected) && /^\.forge-[a-f0-9-]+\.part$/.test(stage));
  check(dest && dest[0] !== "." && !/[\/\\:\x00-\x1f]/.test(dest));
  phase("vault");
  check($.fchdir(3) === 0 && $.access(".", 3) === 0 && $.fsync(3) === 0);
  check($.fchdir(4) === 0);
  var errno = $.__error();
  phase("security");
  function deny(rights) {
    var acl = $.acl_from_text("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:" + rights + "\n");
    check(acl);
    return acl;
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
  check(args[1] === "sync" || args[1] === "trial");
  if (args[1] === "sync") checkACL(4, deny("delete"));
  var acl = deny("write,append,delete");
  var sec = $.filesec_init(), address = Ref("void **");
  // Same aligned mode_t storage and independent readback as probe 0.3.4.
  var mode = $.calloc(2, 1), actual = $.calloc(2, 1);
  check(acl && sec && mode && actual);
  mode[0] = 128;
  mode[1] = 1;
  check(mode[0] === 128 && mode[1] === 1);
  check($.filesec_set_property(sec, 4, mode) === 0);
  check($.filesec_get_property(sec, 4, actual) === 0);
  check(actual[0] === 128 && actual[1] === 1);
  address[0] = acl;
  check($.filesec_set_property(sec, 5, address) === 0);
  phase("create");
  var fd = $.openx_np(stage, 0xb0a, sec);
  check(fd >= 0);
  phase("protection");
  // ATTR_CMN_ACCESSMASK | ATTR_CMN_FLAGS and ATTR_FILE_LINKCOUNT.
  var attrs = $.calloc(24, 1), result = $.calloc(16, 1);
  check(attrs && result);
  attrs[0] = 5;
  attrs[6] = 6;
  attrs[16] = 1;
  function protectedSource(appendOnly) {
    check($.fgetattrlist(fd, attrs, result, 16, 0) === 0);
    check(result[0] === 16 && result[4] === 128 && (result[5] & 15) === 1);
    check(result[8] === (appendOnly ? 4 : 0));
    for (var i = 9; i < 16; ++i) check(result[i] === (i === 12 ? 1 : 0));
    checkACL(fd, acl);
  }
  protectedSource();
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
  var edit = $.openx_np(control, 0x106, sec);
  check(edit >= 0 && $.close(edit) === 0);

  var block = 65536, buf = $.calloc(block, 1), ctx = $.calloc(256, 1), digest = $.calloc(32, 1);
  check(buf && ctx && digest);
  function ack(n) {
    buf[0] = n;
    check(Number($.write(1, buf, 1)) === 1);
  }
  function verify() {
    check($.CC_SHA256_Init(ctx) === 1);
    var pos = 0;
    while (pos < size) {
      var n = Number($.pread(fd, buf, Math.min(block, size-pos), pos));
      check(n > 0 && $.CC_SHA256_Update(ctx, buf, n) === 1);
      pos += n;
    }
    check(Number($.pread(fd, buf, 1, pos)) === 0);
    check($.CC_SHA256_Final(digest, ctx) === 1);
    var hex = "";
    for (var i = 0; i < 32; ++i) hex += ("0" + digest[i].toString(16)).slice(-2);
    check(hex === expected);
  }
  // UF_APPEND also bars hard links. Verify a single link after locking,
  // before requesting bytes. O_APPEND was set on the original descriptor.
  phase("movement");
  check($.fchflags(fd, 4) === 0);
  protectedSource(true);
  if (args[1] === "sync") checkACL(4, deny("delete"));
  phase("stream");
  ack(1);
  var remaining = size;
  while (remaining > 0) {
    var count = Number($.read(0, buf, Math.min(block, remaining)));
    check(count > 0 && Number($.write(fd, buf, count)) === count);
    remaining -= count;
  }
  // No more writes. Release only the move restrictions on our own inode
  // before cloning, retaining the deny-write ACL throughout.
  protectedSource(true);
  check($.fchflags(fd, 0) === 0);
  acl = deny("write,append");
  check($.acl_set_fd(fd, acl) === 0);
  protectedSource(false);
  phase("readback");
  check($.fsync(fd) === 0);
  verify();
  phase("journal");
  ack(2);
  check(Number($.read(0, buf, 1)) === 1 && buf[0] === 1);
  check(Number($.read(0, buf, 1)) === 0);
  phase("recheck");
  verify();
  phase("clone");
  protectedSource();
  check($.fclonefileat(fd, 3, dest, 0) === 0);
  phase("destination");
  check($.fchdir(3) === 0);
  var published = $.openx_np(dest, 0x106, sec);
  check(published >= 0 && $.close(published) === 0);
  phase("directory");
  check($.fsync(3) === 0);
}
`;

class MacFailure extends SyncError {}

export async function produce(dir: Directory, temp: Directory, confirm: () => Promise<void>,
  path: string, size: number, hash: string, transfer: Transfer, prepare: () => Promise<void>) {
  if (require("process").platform !== "darwin" || path.includes("/") || path.startsWith("."))
    throw new MacFailure("Unsupported Mac path.");
  await confirm();
  const header = new TextEncoder().encode(JSON.stringify([size, hash, encodeURIComponent(path)]) + "\n");
  const args = ["-l", "JavaScript", "-e", macProducerScript,
    ".forge-" + crypto.randomUUID() + ".part", dir === temp ? "trial" : "sync"];
  const child = require("child_process").spawn("/usr/bin/osascript", args,
    { env: {}, stdio: ["pipe", "pipe", "pipe", dir.fd, temp.fd], timeout: 600000 });
  let phase = "launch";
  child.stderr.on("data", data => {
    for (const match of new TextDecoder().decode(data).matchAll(/forge-([a-z]+)\s/g)) phase = match[1]!;
  });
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
    if (error instanceof SyncError) throw error;
    if (journalError) throw journalError;
    throw new MacFailure("Mac creation stopped during " + phase + ".");
  }
  await confirm();
}

const noFollowAny = 0x20000000;

// Pin the actual vault and a fresh private directory for this publication.
// Reopen the full physical paths at each boundary to catch ancestor swaps.
export async function publishMac(root: string, path: string, size: number, hash: string,
  transfer: Transfer, prepare: () => Promise<void>) {
  try {
    if (require("process").platform !== "darwin") throw Error();
    const { promises: disk, constants } = require("fs");
    const pin = (name: string) => disk.open(name, constants.O_DIRECTORY | noFollowAny);
    const physical = await disk.realpath(root);
    if (!root.startsWith("/") || physical !== root.replace(/\/+$/, "")) throw Error();
    const dir = await pin(physical);
    try {
      const vault = await dir.stat({ bigint: true });
      const name = await makeMacDirectory();
      // Compare identities too, since an alias can expose the same temp
      // directory under another spelling. Never stage inside the vault.
      for (let parent = name.slice(0, name.lastIndexOf("/")); ; parent = parent.slice(0, parent.lastIndexOf("/"))) {
        const ancestor = await pin(parent || "/");
        try {
          const stat = await ancestor.stat({ bigint: true });
          if (stat.dev === vault.dev && stat.ino === vault.ino) throw Error();
        } finally { await ancestor.close(); }
        if (!parent) break;
      }
      const temp = await pin(name);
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
          await check(name, stage);
          await checkDirectory(name, temp);
          await check(physical, vault);
        };
        await produce(dir, temp, confirm, path, size, hash, transfer, prepare);
      } finally { await temp.close(); }
    } finally { await dir.close(); }
  } catch (error) {
    if (error instanceof SyncError && !(error instanceof MacFailure)) throw error;
    const message = error instanceof MacFailure ? error.message : "Mac creation unconfirmed.";
    throw new SyncError(message + " Check the destination and same-volume APFS temporary storage. Preserve both versions. Retry or use Sync with manual pulls in settings.");
  }
}
