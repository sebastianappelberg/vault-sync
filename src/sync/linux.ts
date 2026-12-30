import { SyncError } from "./error";
import { node } from "./node";

const desktop: {
  childProcess(): {
    spawn(command: string, args: string[], options: { env: Record<string, string>; stdio: (number | "ignore" | "pipe")[]; timeout?: number }): {
      stdin: { on(event: "error", callback: () => void): void; end(data: Uint8Array): void } | null;
      stdout: { on(event: "data", callback: (data: Uint8Array) => void): void } | null;
      once(event: "error", callback: (error: Error) => void): void;
      once(event: "close", callback: (code: number | null) => void): void;
    };
  };
  fs(): {
    constants: { O_RDONLY: number; O_DIRECTORY: number; O_RDWR: number; O_NOFOLLOW: number };
  };
} = node;

export const LINK_SCRIPT =
  'import os,sys\nd=os.open(sys.argv[1],os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)\ntry: os.link("/proc/self/fd/3",sys.argv[2],dst_dir_fd=d,follow_symlinks=True)\nfinally: os.close(d)';

export const RMDIR_LINUX_SCRIPT = String.raw`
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

export function runUnlinkDir(command: string, args: string[], fd: number, stdin?: Uint8Array): Promise<"ok" | "stale" | "failed"> {
  return new Promise(resolve => {
    const child = desktop.childProcess().spawn(command, args, {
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
    const child = desktop.childProcess().spawn(command, args, { env: {}, stdio: ["ignore", "ignore", "ignore", fd] });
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

/** `start` can refuse right before each helper is run. A missing helper has linked nothing. */
export async function linkUnnamed(root: string, path: string, fd: number, helpers = linkHelpers(root, path), start?: () => void) {
  for (const [command, args] of helpers) {
    start?.();
    const outcome = await runLink(command, args, fd);
    if (outcome === "ok") return;
    if (outcome === "failed") throw new Error("Link failed");
  }
  throw new Error("No link helper available");
}

export interface LinuxFileHandle {
  fd: number;
  stat(opts: { bigint: true }): Promise<{ isFile(): boolean; nlink: bigint }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface LinuxDisk<F extends LinuxFileHandle = LinuxFileHandle> {
  open(path: string, flags: string | number, mode?: number): Promise<F>;
}

// Even a private named stage can be replaced by the same user between
// lstat and link/unlink. An unnamed inode needs no pathname cleanup.
export async function publishLinux<F extends LinuxFileHandle>(
  root: string,
  path: string,
  disk: LinuxDisk<F>,
  write: (file: F) => Promise<void>,
  start?: () => void,
): Promise<void> {
  try {
    const { O_DIRECTORY, O_RDWR, O_NOFOLLOW } = desktop.fs().constants;
    // Linux O_TMPFILE includes O_DIRECTORY. Node omits the high bit.
    const file = await disk.open(root, 0o20000000 | O_DIRECTORY | O_RDWR | O_NOFOLLOW, 0o600);
    try {
      const stat = await file.stat({ bigint: true });
      if (!stat.isFile() || stat.nlink !== 0n)
        throw new SyncError("Incomplete vault scan or unsafe path. Check storage access and file names, then retry.");
      await write(file);
      await file.sync();
      // Node's link cannot dereference a proc fd. Pass the pinned inode
      // as fd 3. Prefer GNU ln or python3 os.link(follow_symlinks=True)
      // because Rust uutils ln canonicalizes -L sources and fails on O_TMPFILE.
      // No shell, force, or further writes after publication.
      await linkUnnamed(root, path, file.fd, undefined, start);
    } finally { await file.close(); }
    const dir = await disk.open(root, "r");
    try { await dir.sync(); } finally { await dir.close(); }
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(`Desktop creation of ${path} could not be confirmed. Check for an occupied name, Linux unnamed file and hard link support, /proc and /usr/bin/gnuln, /usr/bin/python3 or GNU /usr/bin/ln. Review both versions. For manual placement use Sync with manual pulls in settings.`);
  }
}

export async function removeEmptyFolderLinux(
  root: string,
  path: string,
  disk: { open(path: string, flags: number): Promise<{ fd: number; close(): Promise<void> }> },
): Promise<boolean> {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = desktop.fs().constants;
  const failure = `Desktop folder removal of ${path} could not be confirmed. Verify a case-sensitive volume or remove the empty folder manually and retry.`;
  let outcome: "ok" | "stale" | "failed";
  try {
    const dir = await disk.open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    try {
      outcome = await runUnlinkDir("/usr/bin/python3", ["-I", "-c", RMDIR_LINUX_SCRIPT, path], dir.fd);
    } finally { await dir.close(); }
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(failure);
  }
  if (outcome === "ok") return true;
  if (outcome === "stale") return false;
  throw new SyncError(failure);
}
