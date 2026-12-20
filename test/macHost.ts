import childProcess, { execFileSync, spawn, type ChildProcess } from "node:child_process";
import nodeFs, { constants as c } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";
import type { Vault } from "obsidian";
import * as macDirectory from "../src/sync/macDirectory";
import type { publishMac } from "../src/sync/mac";
import { Notes } from "../src/sync/vault";
import { darwin, type Spawned } from "./macDarwin";

export { crash } from "./macDarwin";

const native = process.platform === "darwin";
const disk = nodeFs.promises;

// Run the real helper script against real files. On macOS this is osascript on
// APFS. On Linux only the Darwin calls are stood in for, so the same tests run
// there and cannot rot unnoticed between Mac runs.
export async function macHost() {
  const base = await disk.mkdtemp(native
    ? (process.env.FORGE_TRIAL_PARENT ?? "/private/tmp") + "/forge-change-"
    : await disk.realpath(tmpdir()) + "/forge-change-");
  const root = base + "/vault", outside = base + "/outside";
  await disk.mkdir(root, { mode: 0o700 });
  await disk.mkdir(outside);
  const real = (path: string) => !native && /^\/private(\/|$)/.test(path) ? base + path : path;
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const folders: string[] = [];
  const make = macDirectory.makeMacDirectory;
  vi.spyOn(macDirectory, "makeMacDirectory").mockImplementation(async name => {
    folders.push(name);
    if (native) return make(name);
    await disk.mkdir(real(name), { mode: 0o700 });
    return name;
  });
  const spawnSync = childProcess.spawnSync;
  if (!native) {
    await disk.mkdir(base + "/private/tmp", { recursive: true });
    Object.defineProperty(process, "platform", { value: "darwin" });
    const open = disk.open;
    vi.spyOn(disk, "open").mockImplementation((async (path: string, flags: string | number, mode?: number) => {
      if (typeof flags === "string") return open(real(path), flags, mode);
      // O_NOFOLLOW_ANY, which Linux ignores. XNU refuses it with O_NOFOLLOW.
      if (flags & 0x20000000) {
        if (flags & c.O_NOFOLLOW) throw Object.assign(Error("EINVAL"), { code: "EINVAL" });
        if (nodeFs.lstatSync(real(path)).isSymbolicLink()) throw Object.assign(Error("ELOOP"), { code: "ELOOP" });
      }
      const file = await open(real(path), flags & ~0x20000020, mode);
      // O_EXLOCK is flock on the new open file, shared by whoever inherits it.
      if (flags & 0x20 && spawnSync("flock", ["-n", "-x", "3"], { stdio: ["ignore", "ignore", "ignore", file.fd] }).status !== 0) {
        await file.close();
        throw Object.assign(Error("EAGAIN"), { code: "EAGAIN" });
      }
      return file;
    }) as never);
    for (const name of ["readdir", "lstat"] as const) {
      const call = disk[name] as (path: string, ...args: unknown[]) => unknown;
      vi.spyOn(disk, name).mockImplementation(((path: string, ...args: unknown[]) => call(real(path), ...args)) as never);
    }
    const realpath = disk.realpath;
    vi.spyOn(disk, "realpath").mockImplementation((async (path: string) =>
      real(path) === path ? realpath(path) : path) as never);
  }
  // Shell commands to run inside the helper as it announces a phase.
  // Use crash to kill the helper there, before any of its cleanup.
  let races: Record<string, string> = {};
  const paused = base + "/paused", resumed = base + "/resumed";
  let survivor: ChildProcess | undefined, outlive = false;
  // Start the helper, return as it pauses and leave it running, as when the app
  // dies there. The caller closes its own descriptors, as process exit would.
  const abandon = (command: string, args: string[], { stdio, input }: Spawned) => {
    nodeFs.writeFileSync(base + "/input", input);
    const fd = nodeFs.openSync(base + "/input", "r");
    survivor = spawn(command, args, { env: {}, stdio: [fd, "ignore", "ignore", ...stdio.slice(3)] });
    nodeFs.closeSync(fd);
    for (let i = 0; !nodeFs.existsSync(paused); i++) {
      if (i > 1000) throw Error("Helper never paused");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return { status: null, stderr: null };
  };
  const helper = vi.spyOn(childProcess, "spawnSync").mockImplementation(((command: string, args: string[], options: Spawned) => {
    let script = args[3]!;
    for (const [phase, shell] of Object.entries(races)) {
      const at = `phase("${phase}");`;
      if (script.split(at).length !== 2) throw Error("Ambiguous phase " + phase);
      script = script.replace(at, () => `${at}
        ObjC.bindFunction("system", ["int", ["char *"]]);
        check($.system(${JSON.stringify(shell)}) === 0);`);
    }
    races = {};
    const changed = [...args.slice(0, 3), script, ...args.slice(4)];
    if (outlive) {
      outlive = false;
      return native ? abandon(command, changed, options) : abandon(process.execPath,
        ["--experimental-strip-types", fileURLToPath(new URL("macDarwin.ts", import.meta.url)), "outlive", base, script, ...changed.slice(4)], options);
    }
    return native ? spawnSync(command, changed, options as never) : darwin(base, script, changed.slice(4), options);
  }) as never);

  // Like Obsidian, run one file operation at a time.
  let tail: Promise<unknown> = Promise.resolve();
  const queue = <T>(task: () => Promise<T>) => {
    const run = tail.then(task);
    tail = run.catch(() => {});
    return run;
  };
  const kind = async (path: string) => {
    try {
      const stat = await disk.lstat(root + "/" + path);
      return { type: stat.isDirectory() ? "folder" : "file", size: stat.size };
    } catch { return null; }
  };
  let intrusion: (() => void) | undefined;
  const adapter = {
    getFullPath: () => root,
    exists: async (path: string) => !!await kind(path),
    stat: kind,
    process: (path: string, change: (text: string) => string) => queue(async () => {
      intrusion?.();
      intrusion = undefined;
      const before = await disk.readFile(root + "/" + path, "utf8");
      const after = change(before);
      if (after !== before) await disk.writeFile(root + "/" + path, after);
      return after;
    }),
  };
  const host = { configDir: ".obsidian", getAllLoadedFiles: () => [], adapter };
  // Creation has its own helper and tests.
  class Simulated extends Notes {
    protected override get producer(): typeof publishMac {
      return async (_, path, _size, _hash, transfer, prepare) => {
        const chunks: Uint8Array[] = [];
        await transfer(async chunk => { chunks.push(new Uint8Array(chunk)); });
        await prepare();
        await disk.writeFile(root + "/" + path, Buffer.concat(chunks), { flag: "wx" });
      };
    }
  }
  return {
    /** As macOS may do to /private/tmp at restart. Native protections deny deletion. */
    async clear(folder: string) {
      if (native) execFileSync("/bin/chmod", ["-R", "-N", folder]);
      await disk.rm(real(folder), { recursive: true });
    },
    /** Periodic cleanup deletes old files first and leaves their folder. */
    async clearFiles(folder: string) {
      const files = (await disk.readdir(folder)).map(name => real(folder) + "/" + name);
      if (native && files.length) execFileSync("/bin/chmod", ["-N", ...files]);
      for (const file of files) await disk.rm(file);
    },
    root, outside, helper, folders, queue,
    vault: new (native ? Notes : Simulated)(host as unknown as Vault, disk as never, "darwin"),
    race(next: Record<string, string>) { races = next; },
    /** Act once, just before Obsidian's next read inside process. */
    beforeRead(act: () => void) { intrusion = act; },
    /** Lose the next change at this phase with its helper paused but alive.
     * Returns a call that lets the helper run on and waits for it to exit. */
    outlive(phase: string) {
      outlive = true;
      races = { [phase]: `: > '${paused}'; while [ ! -e '${resumed}' ]; do /bin/sleep 0.05; done` };
      return async () => {
        const exited = new Promise(resolve => survivor!.once("exit", resolve));
        nodeFs.writeFileSync(resumed, "");
        await exited;
      };
    },
    /** Every private file that still has bytes. */
    async held() {
      const files: Record<string, string> = {};
      for (const folder of folders) for (const name of await disk.readdir(folder)) {
        const path = real(folder + "/" + name);
        const stat = nodeFs.lstatSync(path);
        if (!stat.isFile()) files[name.replace(/.*\.part/, "")] = "folder";
        else if (stat.size) files[name.replace(/.*\.part/, "")] = nodeFs.readFileSync(path, "utf8");
      }
      return files;
    },
    real,
    async close() {
      nodeFs.writeFileSync(resumed, "");
      survivor?.kill("SIGKILL");
      vi.restoreAllMocks();
      Object.defineProperty(process, "platform", platform);
      await disk.rm(base, { recursive: true, force: true });
    },
  };
}
