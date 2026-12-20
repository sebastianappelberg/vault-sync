import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { SyncError } from "./error";

declare function require(module: "child_process"): {
  execFile(command: string, args: string[], options: { env: object; timeout: number },
    callback: (error: unknown) => void): void;
};
interface DirectoryStat {
  dev: bigint; ino: bigint; nlink: bigint; mode: bigint; uid: bigint; isDirectory(): boolean;
}
declare function require(module: "process"): { getuid(): number };
declare function require(module: "fs"): { promises: {
  realpath(path: string): Promise<string>;
  lstat(path: string, options: { bigint: true }): Promise<DirectoryStat>;
} };
declare function require(module: "os"): { userInfo(): { homedir: string } };

export async function checkDirectory(root: string, dir: { stat(options: { bigint: true }): Promise<DirectoryStat> }) {
  const pinned = await dir.stat({ bigint: true });
  const named = await require("fs").promises.lstat(root, { bigint: true });
  if (!named.isDirectory() || named.dev !== pinned.dev || named.ino !== pinned.ino ||
      pinned.uid !== BigInt(require("process").getuid()) || (pinned.mode & 0o7777n) !== 0o700n)
    throw Error("Unexpected temporary directory");
}

// Apply the move restriction at birth. Setting an ACL on a directory
// reopened after mkdtemp could change an unrelated replacement.
const create = String.raw`
function run(args) {
  function check(ok) { if (!ok) throw Error(); }
  var ptr = "void *", str = "char *", int = "int";
  ObjC.bindFunction("acl_from_text", [ptr, [str]]);
  ObjC.bindFunction("filesec_init", [ptr, []]);
  ObjC.bindFunction("filesec_set_property", [int, [ptr, int, ptr]]);
  ObjC.bindFunction("calloc", [ptr, ["unsigned long", "unsigned long"]]);
  ObjC.bindFunction("mkdirx_np", [int, [str, ptr]]);
  var sec = $.filesec_init(), mode = $.calloc(2, 1), address = Ref("void **");
  var acl = $.acl_from_text("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:delete\n");
  check(sec && mode && acl);
  mode[0] = 192;
  mode[1] = 1;
  address[0] = acl;
  check($.filesec_set_property(sec, 4, mode) === 0);
  check($.filesec_set_property(sec, 5, address) === 0);
  check($.mkdirx_np(args[0], sec) === 0);
}
`;

// macOS may clear /private/tmp, which held these folders before 2026-12-20.
const legacy = /^\/private\/tmp\/forge-sync-[0-9a-f-]{36}$/;
// Exactly what crypto.randomUUID makes. Cleanup takes these names for its own.
export const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const folder = RegExp(`^forge-sync-[0-9a-f]{16}-${uuid}$`);
export const macPlace = "~/Library/Application Support/forge-vault-sync";

export function macStorageError(cause: string, error?: unknown) {
  const code = (error as { code?: unknown } | undefined)?.code;
  return new SyncError(`Can't use the private Mac folder ${macPlace}: ${cause}${typeof code === "string" ? ` (${code})` : ""}. This attempt changed no note. Fix this and retry, or use Sync with manual pulls in settings.`);
}

/** The physical path of the base folder, which may not exist yet. The home
 * folder comes from the account record, not from the environment. */
export async function macBase() {
  try {
    const { homedir } = require("os").userInfo();
    if (!homedir.startsWith("/")) throw Error();
    return await require("fs").promises.realpath(homedir + "/Library/Application Support") + "/forge-vault-sync";
  } catch (error) { throw macStorageError("your Library folder could not be found", error); }
}

/** Names carry a hash of the vault's path. Vaults share the base, and each
 * cleans up only after itself because it cannot see another one's journal. */
export const macFolderPrefix = (root: string) =>
  "forge-sync-" + bytesToHex(sha256(utf8ToBytes(root.replace(/\/+$/, "")))).slice(0, 16) + "-";
export const isMacFolder = (base: string, path: string) =>
  path.startsWith(base + "/") && folder.test(path.slice(base.length + 1));
export const isLegacyMacFolder = (path: string) => legacy.test(path);
/** Every place a journal may name. Nothing else there may be opened. */
export const isJournaledMacFolder = async (path: string) => isLegacyMacFolder(path) ||
  folder.test(path.slice(path.lastIndexOf("/") + 1)) && isMacFolder(await macBase(), path);

export async function makeMacDirectory(name: string) {
  await new Promise<void>((resolve, reject) => {
    require("child_process").execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", create, name],
      { env: {}, timeout: 30000 }, error => error ? reject(error) : resolve());
  });
  return name;
}
