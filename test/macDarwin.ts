import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import nodeFs, { constants as c } from "node:fs";
import { runInNewContext } from "node:vm";

export type Spawned = { stdio: number[]; input: Uint8Array };

/** Kills osascript itself: the shell's parent. */
export const crash = "/bin/kill -9 $PPID";
const errnos: Record<string, number> = {
  EPERM: 1, ENOENT: 2, EACCES: 13, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, ELOOP: 62,
};

// Darwin calls on Linux files. Open descriptors report their current path
// through /proc, as F_GETPATH does, so moves during a change are visible.
export function darwin(base: string, script: string, args: string[], { stdio, input }: Spawned) {
  const errno = [0], lines: string[] = [], open = new Set<number>();
  let dead = false;
  const fd = (n: number) => n === 3 || n === 4 ? stdio[n]! : n;
  const pathOf = (n: number) => nodeFs.readlinkSync("/proc/self/fd/" + fd(n));
  const buffers = new Map<Buffer, ReturnType<typeof createHash>>();
  let cwd = 3, offset = 0, stage = -1, flags = 0, acl = "";
  const fail = (code: string): never => { throw Object.assign(Error(code), { code }); };
  const attempt = (call: () => number) => {
    try { return call(); }
    catch (error) {
      errno[0] = errnos[(error as { code: string }).code] ?? 5;
      return -1;
    }
  };
  const exists = (path: string) => { try { return nodeFs.lstatSync(path); } catch { return null; } };
  const resolve = (dir: number, name: string) => {
    const parts = name.split("/");
    let path = pathOf(dir);
    for (const part of parts) {
      path += "/" + part;
      if (exists(path)?.isSymbolicLink()) fail("ELOOP");
    }
    return path;
  };
  const opened = (n: number) => { open.add(n); return n; };
  const calls: Record<string, unknown> = {
    __error: () => errno,
    access: () => 0,
    fchdir: (n: number) => { cwd = n; return 0; },
    acl_from_text: (text: string) => text.split("deny:")[1]!.trim(),
    acl_get_fd: (n: number) => n === 4 ? "delete" : n === stage ? acl : null,
    acl_copy_ext: (out: Buffer, value: string) => String(out.write(value)),
    filesec_init: () => ({}),
    filesec_set_property: (_: unknown, key: number, value: string[]) => { if (key === 5) acl = value[0]!; return 0; },
    filesec_get_property: (_: unknown, _key: number, out: Buffer) => { out.writeUInt16LE(384); return 0; },
    calloc: (n: number) => Buffer.alloc(n),
    fchflags: (n: number, value: number) => { if (n !== stage) return -1; flags = value; return 0; },
    fgetattrlist: (n: number, attrs: Buffer, out: Buffer) => attempt(() => {
      const stat = nodeFs.fstatSync(fd(n));
      const common = attrs.readUInt32LE(4);
      if (common === 0x60000) {
        out.writeUInt32LE(16, 0);
        out.writeUInt32LE(stat.mode & 0o777, 4);
        out.writeUInt32LE(flags, 8);
        out.writeUInt32LE(stat.nlink, 12);
      } else if (common === 8) {
        out.writeUInt32LE(12, 0);
        out.writeUInt32LE(stat.isFile() ? 1 : 2, 4);
        out.writeUInt32LE(stat.nlink, 8);
      } else fail("EINVAL");
      return 0;
    }),
    ftruncate: (n: number, size: number) => attempt(() => { nodeFs.ftruncateSync(n, size); return 0; }),
    fsync: (n: number) => attempt(() => { nodeFs.fsyncSync(fd(n)); return 0; }),
    close: (n: number) => attempt(() => { nodeFs.closeSync(n); open.delete(n); return 0; }),
    mkdirat: () => -1,
    __fcntl: (n: number, command: number, out: Buffer) => attempt(() => {
      if (command !== 50) fail("EINVAL");
      const path = pathOf(n);
      out.fill(0);
      out.write(path.startsWith(base + "/private/") ? path.slice(base.length) : path);
      return 0;
    }),
    openx_np: (name: string, mode: number) => attempt(() => {
      if (mode & 0x20000000 && mode & 0x100) fail("EINVAL"); // XNU refuses the combination
      if (mode === 0xb0a) return stage = opened(nodeFs.openSync(pathOf(cwd) + "/" + name, c.O_RDWR | c.O_APPEND | c.O_CREAT | c.O_EXCL, 0o600));
      const path = resolve(cwd, name);
      if (stage >= 0 && path === pathOf(stage)) fail("EACCES");
      if (mode === 0x20100000) return opened(nodeFs.openSync(path, c.O_RDONLY | c.O_DIRECTORY));
      if (mode === 0x20000006) return opened(nodeFs.openSync(path, c.O_RDWR | c.O_NONBLOCK));
      return fail("EINVAL");
    }),
    fclonefileat: (n: number, dir: number, name: string) => attempt(() => {
      nodeFs.writeFileSync(resolve(dir, name), nodeFs.readFileSync("/proc/self/fd/" + n), { flag: "wx", mode: 0o600 });
      return 0;
    }),
    renameatx_np: (fromDir: number, from: string, toDir: number, to: string, mode: number) => attempt(() => {
      const source = resolve(fromDir, from), target = resolve(toDir, to);
      if (!exists(source)) fail("ENOENT");
      if (mode === 0x14) {
        if (exists(target)) fail("EEXIST");
        nodeFs.renameSync(source, target);
      } else if (mode === 0x12) {
        if (!exists(target)) fail("ENOENT");
        const spare = base + "/swapping";
        nodeFs.renameSync(target, spare);
        nodeFs.renameSync(source, target);
        nodeFs.renameSync(spare, source);
      } else fail("EINVAL");
      return 0;
    }),
    read: (_: number, out: Buffer, count: number) => {
      const n = Buffer.from(input).copy(out, 0, offset, offset + Math.min(count, 4097));
      offset += n;
      return String(n);
    },
    write: (n: number, data: Buffer, count: number) => String(nodeFs.writeSync(n, data, 0, count)),
    pread: (n: number, out: Buffer, count: number, position: number) =>
      String(attempt(() => nodeFs.readSync(n, out, 0, count, position))),
    CC_SHA256_Init: (ctx: Buffer) => { buffers.set(ctx, createHash("sha256")); return 1; },
    CC_SHA256_Update: (ctx: Buffer, data: Buffer, n: number) => { buffers.get(ctx)!.update(data.subarray(0, n)); return 1; },
    CC_SHA256_Final: (out: Buffer, ctx: Buffer) => { buffers.get(ctx)!.digest().copy(out); return 1; },
    system: (shell: string) => { if (shell === crash) { dead = true; return fail("EPERM"); } execFileSync("/bin/sh", ["-c", shell]); return 0; },
  };
  for (const [name, call] of Object.entries(calls) as [string, (...args: unknown[]) => unknown][])
    calls[name] = (...args: unknown[]) => { if (dead) throw Error("killed"); return call(...args); };
  let status = 0;
  try {
    runInNewContext(script + "\nrun(args)", {
      args, $: calls, Ref: () => [],
      console: { log: (line: string) => lines.push(line) },
      ObjC: { bindFunction(name: string) { if (!(name in calls)) throw Error("missing " + name); } },
    });
  } catch { status = 1; }
  finally { for (const n of open) nodeFs.closeSync(n); } // as process exit does
  return { status, stderr: Buffer.from(lines.join("\n") + "\n") };
}

// Run as a process of its own, to outlive the caller as osascript can.
if (process.argv[2] === "outlive") {
  const [base, script, ...args] = process.argv.slice(3);
  darwin(base!, script!, args, { stdio: [0, 1, 2, 3, 4], input: nodeFs.readFileSync(0) });
}
