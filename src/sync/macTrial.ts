import { checkDirectory } from "../diagnostics/macProbe";
import { sendVerified, type Child, type Transfer } from "./publication";
import { Notes, safe } from "./vault";
import { SyncError } from "./error";
import type { Vault } from "obsidian";

declare function require(module: "process"): { platform: string };
declare function require(module: "child_process"): {
  spawn(command: string, args: string[], options: { env: object; stdio: (string | number)[]; timeout: number }):
    Child & { stderr: { on(event: "data", callback: (data: Uint8Array) => void): void } };
};
type Directory = Parameters<typeof checkDirectory>[1] & { fd: number; close(): Promise<void> };
type Disk = NonNullable<ConstructorParameters<typeof Notes>[1]>;
declare function require(module: "fs"): {
  constants: { O_DIRECTORY: number };
  promises: {
    mkdtemp(prefix: string): Promise<string>;
    open(path: string, flags: number): Promise<Directory>;
  } & Disk;
};

// Disposable only. A writer retained after removing the ACL could still race
// the last hash and clone. All file data goes through the original descriptor.
export const macProducerScript = String.raw`
function run(args) {
  function phase(label) { console.log("forge-" + label); }
  phase("bindings");
  function check(ok) { if (!ok) throw Error("Mac trial stopped"); }
  function bind(name, result, args) { ObjC.bindFunction(name, [result, args]); }
  var ptr = "void *", str = "char *", int = "int", word = "unsigned long";
  bind("__error", "int *", []);
  bind("fchdir", int, [int]);
  bind("acl_from_text", ptr, [str]);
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

  var size = Number(args[0]), expected = args[1], stage = args[2], dest = args[3];
  check(size > 0 && size < 2147483648 && size === Math.floor(size));
  check(/^[0-9a-f]{64}$/.test(expected) && /^\.forge-[a-f0-9-]+\.part$/.test(stage));
  check(dest && dest[0] !== "." && !/[\/\\:\x00-\x1f]/.test(dest));
  check($.fchdir(3) === 0);
  var errno = $.__error();
  phase("security");
  var acl = $.acl_from_text("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:write,append\n");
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
  var fd = $.openx_np(stage, 0xb02, sec);
  check(fd >= 0);
  // A replacement at the stage name could pass all name-based probes.
  // Compare Darwin's serialized ACL on the pinned inode, including flags.
  phase("protection");
  var requested = $.calloc(256, 1), observed = $.calloc(256, 1);
  check(requested && observed);
  var length = Number($.acl_copy_ext(requested, acl, 256));
  check(length > 0 && length <= 256);
  function protectedSource() {
    var current = $.acl_get_fd(fd);
    check(current && Number($.acl_copy_ext(observed, current, 256)) === length);
    for (var i = 0; i < length; ++i) check(observed[i] === requested[i]);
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
  check($.fclonefileat(fd, 3, stage, 0) === -1 && errno[0] === 17);
  var control = stage + ".control";
  check($.fclonefileat(fd, 3, control, 0) === 0);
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
  protectedSource();
  phase("stream");
  ack(1);
  var remaining = size;
  while (remaining > 0) {
    var count = Number($.read(0, buf, Math.min(block, remaining)));
    check(count > 0 && Number($.write(fd, buf, count)) === count);
    remaining -= count;
  }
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
  var published = $.openx_np(dest, 0x106, sec);
  check(published >= 0 && $.close(published) === 0);
  phase("directory");
  check($.fsync(3) === 0);
}
`;

async function produce(dir: Directory, root: string, path: string, size: number, hash: string, transfer: Transfer,
  prepare: () => Promise<void>) {
  if (require("process").platform !== "darwin" || !safe(path) || path.includes("/") || path.startsWith("."))
    throw new SyncError("Unsupported Mac trial path.");
  await checkDirectory(root, dir);
  const args = ["-l", "JavaScript", "-e", macProducerScript, String(size), hash,
    ".forge-" + crypto.randomUUID() + ".part", path];
  const child = require("child_process").spawn("/usr/bin/osascript", args,
    { env: {}, stdio: ["pipe", "pipe", "pipe", dir.fd], timeout: 120000 });
  let phase = "launch";
  child.stderr.on("data", data => {
    for (const match of new TextDecoder().decode(data).matchAll(/forge-([a-z]+)\s/g)) phase = match[1]!;
  });
  let journalError: unknown;
  try {
    await sendVerified(child, size, hash, transfer, async () => {
      await checkDirectory(root, dir);
      try { await prepare(); } catch (error) { journalError = error; throw error; }
      await checkDirectory(root, dir);
    });
  } catch {
    if (journalError) throw journalError;
    throw new SyncError("Mac trial stopped during " + phase + ".");
  }
  await checkDirectory(root, dir);
}

// No production Notes instance opts in. Only a newly created disposable
// directory can obtain the experimental producer.
export async function disposableMacVault(parent: string) {
  if (require("process").platform !== "darwin") throw new Error("Requires macOS");
  const { promises: disk, constants } = require("fs");
  const root = await disk.mkdtemp(parent + "/forge-trial-");
  // Pin once for the entire trial. A new directory at the printed name
  // must never become the destination of the next file.
  const dir = await disk.open(root, constants.O_DIRECTORY | 0x20000000); // O_NOFOLLOW_ANY
  class Trial extends Notes {
    protected override get producer() { return produce.bind(null, dir); }
    confirmRoot() { return checkDirectory(root, dir); }
    close() { return dir.close(); }
  }
  const host = { configDir: ".obsidian", getAllLoadedFiles: () => [], adapter: {
    getFullPath: () => root, exists: async (path: string) => {
      try { await disk.lstat(root + "/" + path); return true; }
      catch (error) { if ((error as { code?: string }).code === "ENOENT") return false; throw error; }
    },
  } };
  try {
    await checkDirectory(root, dir);
    if ((await disk.readdir(root)).length) throw new SyncError("Expected an empty trial directory.");
    await checkDirectory(root, dir);
    return new Trial(host as unknown as Vault, disk, "darwin");
  } catch (error) {
    await dir.close();
    throw error;
  }
}

// Independent known answers for byte i = (i + seed) % 251. Generate a
// full library range and a non-aligned tail separately, with no disk input.
export const trialBooks = [
  ["Trial.pdf", 17, "aa107b3cd94a34e694bb633ecee77b17128f1c99451e31925cc11ebafb205646"],
  ["Trial.epub", 113, "1613b84d292b781d2592454b7517304a931c6efdfa1897288752eeebc6ee7c30"],
] as const;
const range = 5 * 1024 * 1024;
export const trialSize = range + 517;
export function syntheticTransfer(seed: number): Transfer {
  return async append => {
    for (let start = 0; start < trialSize; start += range) {
      const chunk = new Uint8Array(Math.min(range, trialSize - start));
      for (let i = 0; i < chunk.length; i++) chunk[i] = (start + i + seed) % 251;
      await append(chunk.buffer);
    }
  };
}

// Exercise the actual Notes entry points with generated binary chunks only.
// The test journal callback simulates the durable boundary without touching
// the owner's IndexedDB. No probe result is persisted as a capability.
export async function runMacTrial() {
  const vault = await disposableMacVault("/private/tmp");
  let phase = "note";
  try {
    const note = new TextEncoder().encode("Disposable note\r\nα\n");
    if (!await vault.replace("Trial.md", null, note)) throw Error();
    for (const [name, seed, hash] of trialBooks) {
      phase = name;
      let prepared = false;
      await vault.publishBook(name, trialSize, hash, syntheticTransfer(seed), async () => { prepared = true; });
      if (!prepared) throw Error();
    }
    await vault.confirmRoot();
    return "PASS · Verified the note and both 5,243,397-byte binary fixtures. Journal callback simulated.\n" + vault.root;
  } catch (error) {
    const reason = error instanceof SyncError ? error.message : "Check the resulting bytes.";
    return "Unconfirmed at " + phase + ". " + reason + " Preserve the disposable folder.\n" + vault.root;
  } finally { await vault.close(); }
}
