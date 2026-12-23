import childProcess from "node:child_process";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import type { Vault } from "obsidian";
import { blobSha, type Approval, type Outcome, type State } from "../src/engine";
import { digest } from "../src/library/assets";
import { MacOccupiedError, type MacReplaceResult } from "../src/sync/mac";
import * as macDirectory from "../src/sync/macDirectory";
import { Manual } from "../src/sync/manual";
import { syncResult } from "../src/sync/scheduler";
import { connection, Journal } from "../src/sync/store";
import { Notes, RMDIR_MAC_SCRIPT } from "../src/sync/vault";
import {
  deleteScript as winDeleteScript,
  replaceScript as winReplaceScript,
  rmdirScript as winRmdirScript,
  script as winPublishScript,
} from "../src/sync/windows";
import { bytes, desktop, device, libraryDevice, libraryServer, putBytes, server, staleAfterUpload } from "./manualHarness";

test("desktop link swaps at open cannot leak bytes or redirect creates or replacements", async () => {
  const a = await device(await server());
  const base = await fs.mkdtemp(join(tmpdir(), "vault-"));
  const root = join(base, "notes"), outside = join(base, "outside");
  const host = { ...a.host, adapter: { ...a.adapter, getFullPath: (p: string) => join(root, p) } };
  const leaf = join(root, "x.md");
  try {
    await fs.mkdir(root);
    await fs.writeFile(outside, "owner");
    await fs.writeFile(leaf, "owner");
    const swap = async (path: string, flags: string | number) => {
      await fs.symlink(outside, join(base, "link"));
      await fs.rename(join(base, "link"), path);
      return fs.open(path, flags);
    };
    const vault = new Notes(host as unknown as Vault, { ...fs, open: swap }, process.platform === "linux" ? "linux" : "manual");
    await expect(vault.scan()).rejects.toThrow("Incomplete");
    expect((await vault.scan())[0]?.kind).toBe("symlink");
    await fs.unlink(leaf);
    await expect(vault.replace("x.md", null, bytes("new"))).rejects.toThrow();
    await expect(vault.replace("x.md", bytes("owner"), bytes("new"))).rejects.toThrow("Pending desktop");
    await expect(vault.replace("folder/x.md", null, bytes("new"))).rejects.toThrow("Pending desktop");
    expect(await fs.readFile(outside, "utf8")).toBe("owner");
    expect(a.adapter.readBinary).not.toHaveBeenCalled();
    expect(await fs.readdir(root)).toEqual([]);
    if (process.platform !== "linux") {
      await expect(vault.replace("x.md", null, bytes("new"))).rejects.toThrow("Automatic creation unavailable");
      return;
    }
    const normal = new Notes(host as unknown as Vault, fs);
    expect(await normal.replace("x.md", null, bytes("new"))).toBe(true);
    expect(await normal.scan()).toEqual([{ path: "x.md", kind: "file", bytes: bytes("new") }]);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("a parent link substituted after listing cannot redirect desktop reads", async () => {
  const a = await device(await server());
  const base = await fs.mkdtemp(join(tmpdir(), "vault-"));
  const root = join(base, "vault"), dir = join(root, "sub"), outside = join(base, "other");
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(join(dir, "note"), "local");
    await fs.writeFile(join(outside, "note"), "other");
    const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
    const open = async (path: string, flags: string | number) => {
      await fs.rename(dir, join(base, "old"));
      await fs.symlink(outside, dir, "junction");
      return fs.open(path, flags);
    };
    const vault = new Notes(host as unknown as Vault, { ...fs, open }, "manual");
    await expect(vault.scan()).rejects.toThrow("Incomplete");
    await expect(vault.replace("sub/new", null, bytes("x"))).rejects.toThrow("Pending desktop");
    expect(await fs.readdir(outside)).toEqual(["note"]);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test("macOS empty create refuses a late occupant and restricts nonempty placement to Mac roots", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "empty-note-"));
  try {
    const host = { configDir: ".obsidian", adapter: { getFullPath: () => root, exists: async () => false } };
    const open = async (path: string, flags: string | number, mode?: number) => {
      await fs.writeFile(path, "owner", { flag: "wx" });
      return fs.open(path, flags, mode);
    };
    const vault = new Notes(host as unknown as Vault, { ...fs, open }, "darwin");
    expect(await vault.replace("note.md", null, bytes(""))).toBe(false);
    expect(await fs.readFile(join(root, "note.md"), "utf8")).toBe("owner");
    expect(vault.atomicCreate("folder/new.md", bytes(""))).toBe(process.platform === "darwin");
    expect(vault.atomicCreate("new.md", bytes("x"))).toBe(process.platform === "darwin");
    expect(vault.canPublish("book.pdf")).toBe(process.platform === "darwin");
    expect(await fs.readdir(root)).toEqual(["note.md"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

// Exercise normal Sync now with real pipes, two pinned directories and the
// IndexedDB journal. Only the Darwin child and OS temp location are simulated.
test.skipIf(process.platform !== "linux").each(["transfer", "journal", "occupied", "unsupported", "directory swap", "damaged", "missing"])(
  "Mac normal placement and recovery (%s)", async fault => {
    const parent = await fs.mkdtemp(join(tmpdir(), "mac-sync-"));
    const root = join(parent, "vault");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const spawn = childProcess.spawn, make = fs.mkdtemp;
    try {
      await fs.mkdir(root);
      const { s, count } = await libraryServer(), a = await libraryDevice(s);
      a.files.set("Book.pdf", bytes("verified"));
      a.files.set("Book.epub", bytes("epub"));
      await a.sync();
      const head = s.head;
      const d = await desktop(s, root, "darwin");
      const journal = new Journal(connection(d.app)!);
      const book = join(root, "Book.pdf");
      let interrupt = true;
      let tempPath = "";
      if (fault === "directory swap") {
        const save = Journal.prototype.save;
        vi.spyOn(Journal.prototype, "save").mockImplementation(async function(this: Journal, state) {
          await save.call(this, state);
          if (interrupt && state.libraryWrites?.some(([path]) => path === "Book.pdf")) {
            await fs.rename(tempPath, tempPath + "-moved");
            await fs.mkdir(tempPath, { mode: 0o700 });
            await fs.writeFile(join(tempPath, "owner"), "preserve");
          }
        });
      }
      vi.spyOn(macDirectory, "makeMacDirectory").mockImplementation(async () => {
        const temp = await make(join(parent, "stage-"));
        tempPath = temp;
        if (fault === "unsupported" && interrupt) await fs.chmod(temp, 0o755);
        return temp;
      });
      const child = `
        const fs = require("node:fs"), assert = require("node:assert/strict");
        const root = "/proc/self/fd/3/", temp = "/proc/self/fd/4/";
        assert.notEqual(fs.statSync(root).ino, fs.statSync(temp).ino);
        const read = n => {
          const buf = Buffer.alloc(n);
          return buf.subarray(0, fs.readSync(0, buf));
        };
        let line = "", c;
        while ((c = read(1).toString()) !== "\\n") { assert.ok(c); line += c; }
        const [size, hash, encoded] = JSON.parse(line), dest = decodeURIComponent(encoded);
        const mode = dest === "Book.pdf" ? process.argv[1] : "";
        fs.writeSync(1, Buffer.of(1));
        const data = read(size);
        if (mode === "transfer") process.exit(1);
        assert.equal(require("node:crypto").createHash("sha256").update(data).digest("hex"), hash);
        fs.writeSync(1, Buffer.of(2));
        if (read(1)[0] !== 1 || read(1).length || mode === "journal") process.exit(1);
        if (mode === "occupied") fs.writeFileSync(root + dest, "owner", {flag:"wx"});
        fs.writeFileSync(root + dest, data, {flag:"wx"});
      `;
      const launch = vi.spyOn(childProcess, "spawn").mockImplementation((cmd, args, opts) => {
        expect(cmd).toBe("/usr/bin/osascript");
        expect(JSON.stringify(args)).not.toContain("Book.pdf");
        return spawn(process.execPath, ["-e", child, interrupt ? fault : ""], opts);
      });
      Object.defineProperty(process, "platform", { value: "darwin" });
      expect(d.vault.canPublish("sub/book.pdf")).toBe(true);
      if (fault === "missing" || fault === "damaged") {
        await d.run(false, true);
        if (fault === "missing") await fs.unlink(book);
        else await fs.writeFile(book, "corrupt!");
      } else {
        await expect(d.run(false, true)).rejects.toThrow("manual pulls");
        if (fault === "unsupported") expect(launch).not.toHaveBeenCalled();
        if (fault === "directory swap") expect(await fs.readFile(join(tempPath, "owner"), "utf8")).toBe("preserve");
        if (fault === "journal" || fault === "occupied" || fault === "directory swap")
          expect((await journal.load()).libraryWrites).toContainEqual(["Book.pdf", digest(bytes("verified"))]);
        else expect((await journal.load()).libraryWrites ?? []).toEqual([]);
        if (fault !== "occupied") await expect(fs.stat(book)).rejects.toMatchObject({ code: "ENOENT" });
      }
      interrupt = false;
      const result = await d.run(false, true);
      expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("initial");
      if (fault === "occupied") {
        expect(result.pending.join()).toContain("incomplete download");
        expect(await fs.readFile(book, "utf8")).toBe("owner");
      } else if (fault === "missing") {
        expect(result.pending.join()).not.toContain("incomplete download");
        expect(result.pending.join()).toContain("Index removal deferred: Book.pdf");
      } else if (fault === "damaged") {
        expect(result.pending).toEqual([]);
        expect(await fs.readFile(book, "utf8")).toBe("corrupt!");
        expect(JSON.parse(s.read(".library/index.json"))["Book.pdf"].sha256).toBe(digest(bytes("corrupt!")));
      } else {
        expect(result.pending).toEqual([]);
        expect(await fs.readFile(book, "utf8")).toBe("verified");
        expect(await fs.readFile(join(root, "Book.epub"), "utf8")).toBe("epub");
        expect((await journal.load()).libraryWrites).toEqual([]);
      }
      expect(count()).toBe(fault === "damaged" ? 3 : 2);
      if (fault === "damaged") expect(s.head).not.toBe(head);
      else expect(s.head).toBe(head);
    } finally {
      Object.defineProperty(process, "platform", platform);
      vi.restoreAllMocks();
      await fs.rm(parent, { recursive: true, force: true });
    }
  }, 30000);

test.skipIf(process.platform !== "linux")("macOS root and nested removeEmptyFolder invokes osascript F_GETPATH + unlinkat AT_REMOVEDIR and handles ok/stale/failure", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-rmdir-"));
  const spawn = childProcess.spawn;
  try {
    const { host } = await device(await server());
    const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
      exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
    const vault = new Notes(desktopHost as unknown as Vault, fs, "darwin");
    expect(vault.manualPull({ kind: "removeEmptyFolder", path: "empty", expected: null, bytes: null, after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "removeEmptyFolder", path: "Parent/Sub", expected: null, bytes: null, after: [] })).toBe(false);
    expect(() => vault.preflight([{ kind: "removeEmptyFolder", path: "Parent/Sub", expected: null, bytes: null, after: [] }])).not.toThrow();

    await fs.mkdir(join(root, "empty"));
    await fs.mkdir(join(root, "Parent/Sub"), { recursive: true });
    const results = ["ok\n", "stale\n", undefined, "ok\n"];
    const launch = vi.spyOn(childProcess, "spawn").mockImplementation((cmd, args, opts) => {
      expect(cmd).toBe("/usr/bin/osascript");
      expect(args[0]).toBe("-l");
      expect(args[1]).toBe("JavaScript");
      expect(args[2]).toBe("-e");
      expect(args[3]).not.toContain("fpathconf");
      expect(args[3]).toContain("__fcntl");
      expect(args[3]).toContain("0x20100000");
      expect(args[3]).toContain("unlinkat");
      expect(args[3]).toContain("0x80");
      expect(args[3]).toContain("fsync");
      // No vault or relative paths in process argv.
      expect(args.slice(4)).toEqual([]);
      const output = results.shift();
      const script = output === undefined
        ? "process.exit(1)"
        : `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);if(m.length!==2)process.exit(2);process.stdout.write(${JSON.stringify(output)});});`;
      return spawn(process.execPath, ["-e", script], opts);
    });
    expect(await vault.removeEmptyFolder("empty")).toBe(true);
    expect(await vault.removeEmptyFolder("empty")).toBe(false);
    await expect(vault.removeEmptyFolder("empty")).rejects.toThrow("could not be confirmed");
    expect(await vault.removeEmptyFolder("Parent/Sub")).toBe(true);
    expect(launch).toHaveBeenCalledTimes(4);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test.each([
  "root-exact",
  "nested-exact",
  "utf8-nested",
  "wrong-case-root",
  "wrong-case-parent",
  "wrong-case-leaf",
  "late-case-rename",
  "nonempty",
  "symlink-parent",
  "symlink-target",
  "missing",
  "moved-root",
  "getpath-fail",
])("RMDIR_MAC_SCRIPT handles %s safely", scenario => {
  const vaultRoot = "/private/tmp/vault-mac";
  const relPath = scenario === "root-exact" || scenario === "wrong-case-root" ? "Empty"
    : scenario === "utf8-nested" ? "Dossier/café"
      : "Parent/Sub";
  const input = Buffer.from(JSON.stringify([encodeURIComponent(vaultRoot), encodeURIComponent(relPath)]) + "\n");
  let pos = 0, cwdFd = 3, nextFd = 10;
  const errno = [0];
  const dirFds = new Map<number, string>([[3, ""]]);
  const openFds = new Set<number>();
  const closedFds = new Set<number>();
  const realDirs = new Set<string>(["", "Empty", "Parent", "Parent/Sub", "Dossier", "Dossier/café"]);
  const symlinks = new Set<string>();
  const nonEmpty = new Set<string>();
  const targetGetPathCalls = new Map<number, number>();
  if (scenario === "missing") realDirs.delete("Parent/Sub");
  if (scenario === "symlink-parent") symlinks.add("Parent");
  if (scenario === "symlink-target") symlinks.add("Parent/Sub");
  if (scenario === "nonempty") nonEmpty.add("Parent/Sub");
  const removed: string[] = [];

  const resolveCaseInsensitive = (rel: string): string | null => {
    for (const d of realDirs) if (d.toLowerCase() === rel.toLowerCase()) return d;
    return null;
  };
  const getRealPath = (fd: number): string | null => {
    if (scenario === "getpath-fail" && fd === 3) return null;
    if (scenario === "moved-root" && fd === 3) return "/private/tmp/moved-vault";
    const rel = dirFds.get(fd);
    if (rel === undefined) return null;
    if (scenario === "late-case-rename" && rel === "Parent/Sub") {
      const seen = (targetGetPathCalls.get(fd) ?? 0) + 1;
      targetGetPathCalls.set(fd, seen);
      if (seen >= 2) return vaultRoot + "/Parent/sub";
    }
    return rel ? vaultRoot + "/" + rel : vaultRoot;
  };
  const native = {
    __error: () => errno,
    calloc: (n: number) => Buffer.alloc(n),
    read(_: number, buf: Buffer, count: number) {
      const n = input.copy(buf, 0, pos, pos + count);
      pos += n;
      return String(n);
    },
    fchdir(fd: number) { if (!dirFds.has(fd)) return -1; cwdFd = fd; return 0; },
    filesec_init: () => ({}),
    openx_np(name: string, flags: number) {
      if ((flags & 0x20000000) !== 0 && (flags & 0x100) !== 0) { errno[0] = 22; return -1; }
      if (flags !== 0x20100000) return -1;
      const base = dirFds.get(cwdFd)!;
      const rel = base ? base + "/" + name : name;
      if (symlinks.has(rel)) { errno[0] = 62; return -1; }
      const exact = resolveCaseInsensitive(rel);
      if (!exact) { errno[0] = 2; return -1; }
      if (scenario === "wrong-case-root" && exact === "Empty") {
        // Pretend caller asked for lower-case on case-insensitive APFS.
      }
      const fd = nextFd++;
      dirFds.set(fd, exact);
      openFds.add(fd);
      return fd;
    },
    __fcntl(fd: number, cmd: number, buf: Buffer) {
      if (cmd !== 50) return -1;
      const p = getRealPath(fd);
      if (!p) { errno[0] = 9; return -1; }
      buf.fill(0);
      const b = Buffer.from(p, "utf8");
      b.copy(buf, 0);
      return 0;
    },
    unlinkat(dirfd: number, name: string, flags: number) {
      if (flags !== 0x80) return -1;
      const base = dirFds.get(dirfd)!;
      const rel = base ? base + "/" + name : name;
      if (nonEmpty.has(rel)) { errno[0] = 66; return -1; }
      const exact = resolveCaseInsensitive(rel);
      if (!exact) { errno[0] = 2; return -1; }
      removed.push(exact);
      realDirs.delete(exact);
      return 0;
    },
    fsync: () => 0,
    close(fd: number) { if (openFds.has(fd)) closedFds.add(fd); return 0; },
  };

  if (scenario === "wrong-case-root") {
    realDirs.delete("Empty");
    realDirs.add("empty");
  } else if (scenario === "wrong-case-parent") {
    realDirs.delete("Parent");
    realDirs.delete("Parent/Sub");
    realDirs.add("parent");
    realDirs.add("parent/Sub");
  } else if (scenario === "wrong-case-leaf") {
    realDirs.delete("Parent/Sub");
    realDirs.add("Parent/sub");
  }

  const run = () => runInNewContext(RMDIR_MAC_SCRIPT + "\nrun()", {
    $: native,
    ObjC: { bindFunction(name: string) { if (!(name in native)) throw Error("missing " + name); } },
  });

  if (scenario === "moved-root" || scenario === "getpath-fail") {
    expect(run).toThrow();
    expect(removed).toEqual([]);
  } else if (["root-exact", "nested-exact", "utf8-nested"].includes(scenario)) {
    expect(run()).toBe("ok");
    expect(removed).toEqual([relPath]);
  } else {
    expect(run()).toBe("stale");
    expect(removed).toEqual([]);
  }
  expect([...closedFds].sort()).toEqual([...openFds].sort());
});

test("darwin Notes.replace returns false on MacOccupiedError while publishBook still throws", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-occupied-"));
  try {
    const { host } = await device(await server());
    const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
      exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
    class OccupiedMacVault extends Notes {
      protected override get producer() {
        return async () => {
          throw new MacOccupiedError("Mac destination occupied. Check the destination and same-volume APFS temporary storage. Preserve both versions. Retry or use Sync with manual pulls in settings.");
        };
      }
    }
    const vault = new OccupiedMacVault(desktopHost as unknown as Vault, fs, "darwin");
    expect(vault.canPublish("Dir/Note.md")).toBe(true);
    expect(await vault.replace("Dir/Note.md", null, bytes("hello"))).toBe(false);
    expect(await vault.replace("Dir/Empty.md", null, bytes(""))).toBe(false);
    await expect(vault.publishBook("Dir/Book.pdf", 4, digest(bytes("book")), async () => {}, async () => {}))
      .rejects.toThrow("manual pulls");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("F5 Linux root removeEmptyFolder refuses casefold, tmpfs casefold, ioctl failure and unverified filesystems", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "f5-linux-"));
  const root = join(base, "vault");
  const marker = join(base, "rmdir-called");
  const spawn = childProcess.spawn;
  try {
    await fs.mkdir(root);
    const { host } = await device(await server());
    const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
      exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };

    interface HarnessCase {
      fstype: number;
      flags?: number;
      ioctlError?: boolean;
      fdinfo?: string;
      mountinfo?: string;
    }
    const harness = String.raw`
import builtins, ctypes, errno, fcntl, io, json, os, struct, sys
cfg = json.loads(sys.argv[1])
script = sys.argv[2]
name = sys.argv[3]
marker = sys.argv[4]

real_rmdir = os.rmdir
def wrapped_rmdir(path, *args, **kwargs):
  with builtins.open(marker, "w") as m:
    m.write("called")
  return real_rmdir(path, *args, **kwargs)
os.rmdir = wrapped_rmdir

class FakeLibC:
  class _Fstatfs:
    argtypes = None
    restype = None
    def __call__(self, fd, buf):
      assert fd == 3
      struct.pack_into("L", buf, 0, cfg["fstype"])
      return 0
  fstatfs = _Fstatfs()
ctypes.CDLL = lambda name, use_errno=False: FakeLibC()

expected_req = (2 << 30) | (struct.calcsize("l") << 16) | (ord("f") << 8) | 1
def fake_ioctl(fd, req, arg):
  assert fd == 3
  assert req == expected_req
  if cfg.get("ioctlError"):
    raise OSError(errno.ENOTTY, "Inappropriate ioctl for device")
  out = bytearray(len(arg))
  struct.pack_into("I", out, 0, cfg["flags"])
  return bytes(out)
fcntl.ioctl = fake_ioctl

real_open = builtins.open
def fake_open(path, *args, **kwargs):
  if path == "/proc/self/fdinfo/3" and "fdinfo" in cfg:
    return io.StringIO(cfg["fdinfo"])
  if path == "/proc/self/mountinfo" and "mountinfo" in cfg:
    return io.StringIO(cfg["mountinfo"])
  return real_open(path, *args, **kwargs)
builtins.open = fake_open

sys.argv = ["-c", name]
exec(compile(script, "<rmdir>", "exec"), {"__name__": "__main__"})
`;

    const runCase = async (
      name: string,
      cfg: HarnessCase,
      disk: ConstructorParameters<typeof Notes>[1] = fs,
    ) => {
      await fs.rm(marker, { force: true });
      const launch = vi.spyOn(childProcess, "spawn").mockImplementation((cmd, args, opts) => {
        expect(cmd).toBe("/usr/bin/python3");
        expect(args[0]).toBe("-I");
        expect(args[1]).toBe("-c");
        return spawn("/usr/bin/python3", ["-I", "-c", harness, JSON.stringify(cfg), String(args[2]), String(args[3]), marker], opts);
      });
      try {
        const vault = new Notes(desktopHost as unknown as Vault, disk, "linux");
        return await vault.removeEmptyFolder(name);
      } finally {
        expect(launch).toHaveBeenCalledOnce();
        launch.mockRestore();
      }
    };

    const expectRefused = async (
      name: string,
      cfg: HarnessCase,
      disk: ConstructorParameters<typeof Notes>[1] = fs,
    ) => {
      await expect(runCase(name, cfg, disk)).rejects.toThrow("could not be confirmed");
      await expect(fs.stat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    };

    // F5 exact reproduction: ext4 (0xef53) with FS_CASEFOLD_FL (0x40000000) + case-only rename race.
    await fs.mkdir(join(root, "Notes"));
    const renameDisk = {
      ...fs,
      async open(path: string, flags: string | number, mode?: number) {
        if (path === root) await fs.rename(join(root, "Notes"), join(root, "notes"));
        return fs.open(path, flags, mode);
      },
    };
    await expectRefused("Notes", { fstype: 0xef53, flags: 0x40000000 }, renameDisk);
    expect((await fs.lstat(join(root, "notes"))).isDirectory()).toBe(true);
    await fs.rmdir(join(root, "notes"));

    // f2fs (0xf2f52010) with FS_CASEFOLD_FL (0x40000000).
    await fs.mkdir(join(root, "Dir"));
    await expectRefused("Dir", { fstype: 0xf2f52010, flags: 0x40000000 });
    expect((await fs.lstat(join(root, "Dir"))).isDirectory()).toBe(true);

    // Unverified / potentially case-insensitive filesystems (vfat, overlayfs, xfs).
    for (const fstype of [0x4d44, 0x794c7630, 0x58465342]) {
      await expectRefused("Dir", { fstype, flags: 0 });
      expect((await fs.lstat(join(root, "Dir"))).isDirectory()).toBe(true);
    }

    // FS_IOC_GETFLAGS fails with ENOTTY on ext4.
    await expectRefused("Dir", { fstype: 0xef53, ioctlError: true });
    expect((await fs.lstat(join(root, "Dir"))).isDirectory()).toBe(true);

    // tmpfs (0x01021994) with flags = 0 but mountinfo reports casefold=utf8-12.1.0.
    await expectRefused("Dir", {
      fstype: 0x01021994,
      flags: 0,
      fdinfo: "pos:\t0\nmnt_id:\t999\n",
      mountinfo: "999 1 0:97 / /tmp rw - tmpfs tmpfs rw,casefold=utf8-12.1.0\n",
    });
    expect((await fs.lstat(join(root, "Dir"))).isDirectory()).toBe(true);
    await fs.rmdir(join(root, "Dir"));

    // Control: ext4 (0xef53) without FS_CASEFOLD_FL (0x80000).
    await fs.mkdir(join(root, "Notes"));
    expect(await runCase("Notes", { fstype: 0xef53, flags: 0x80000 }, renameDisk)).toBe(false);
    expect((await fs.lstat(join(root, "notes"))).isDirectory()).toBe(true);
    await fs.rmdir(join(root, "notes"));

    await fs.mkdir(join(root, "Exact"));
    expect(await runCase("Exact", { fstype: 0xef53, flags: 0x80000 })).toBe(true);
    await expect(fs.lstat(join(root, "Exact"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.stat(marker).then(() => true, () => false)).toBe(true);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("Windows local NTFS automation handles updates, binary/BOM, merges, conflicts, deletions, empty folders, CAS miss and post-Step-1 failure", async () => {
  const realRoot = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-auto-"));
  const fakeRoot = "C:\\vault";
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const origSystemRoot = process.env.SystemRoot;
  const origSpawn = childProcess.spawn;
  const bin1 = Uint8Array.of(0x00, 0xff, 0x1a, 0x0d, 0x0a);
  const bin2 = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe);
  const bom1 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v1\n"));
  const bom2 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v2\n"));
  let faultMode: "" | "cas-miss-once" | "post-step1-fail" = "";

  const winChild = String.raw`
    const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
    const [op, realRoot, fault] = process.argv.slice(1);
    const rel = process.env.FORGE_PATH;
    const target = path.join(realRoot, ...rel.split("/"));
    const sha256 = b => crypto.createHash("sha256").update(b).digest("hex");
    const readExact = n => {
      const chunks = [];
      let got = 0;
      while (got < n) {
        const buf = Buffer.alloc(Math.min(65536, n - got));
        const r = fs.readSync(0, buf);
        if (!r) break;
        chunks.push(buf.subarray(0, r));
        got += r;
      }
      return Buffer.concat(chunks);
    };
    const exactExists = () => {
      const parts = rel.split("/");
      let dir = realRoot;
      for (const part of parts) {
        if (!fs.existsSync(dir) || !fs.readdirSync(dir).includes(part)) return false;
        dir = path.join(dir, part);
      }
      return true;
    };
    if (op === "rmdir") {
      if (!exactExists() || !fs.lstatSync(target).isDirectory()) process.exit(2);
      if (fs.readdirSync(target).length > 0) process.exit(2);
      fs.rmdirSync(target);
      process.exit(0);
    }
    if (op === "delete") {
      if (!exactExists() || !fs.lstatSync(target).isFile()) process.exit(2);
      const cur = fs.readFileSync(target);
      if (cur.length !== Number(process.env.FORGE_EXPECTED_SIZE) || sha256(cur) !== process.env.FORGE_EXPECTED_HASH.toLowerCase()) process.exit(2);
      fs.writeSync(1, Buffer.of(2));
      if (readExact(1)[0] !== 1 || readExact(1).length) process.exit(1);
      fs.unlinkSync(target);
      process.exit(0);
    }
    if (op === "publish") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeSync(1, Buffer.of(1));
      const data = readExact(Number(process.env.FORGE_SIZE));
      if (sha256(data) !== process.env.FORGE_HASH.toLowerCase()) process.exit(1);
      fs.writeSync(1, Buffer.of(2));
      if (readExact(1)[0] !== 1 || readExact(1).length) process.exit(1);
      fs.writeFileSync(target, data, { flag: "wx" });
      process.exit(0);
    }
    if (op === "replace") {
      if (!exactExists() || !fs.lstatSync(target).isFile()) process.exit(2);
      const dir = path.dirname(target);
      const stage = path.join(dir, ".forge-vault-sync-" + crypto.randomUUID() + ".part");
      let stageCreated = false;
      const dropStage = () => { if (stageCreated) { try { fs.unlinkSync(stage); } catch {} } };
      try {
        fs.writeSync(1, Buffer.of(1));
        const next = readExact(Number(process.env.FORGE_SIZE));
        fs.writeFileSync(stage, next, { flag: "wx" });
        stageCreated = true;
        if (sha256(next) !== process.env.FORGE_HASH.toLowerCase()) { dropStage(); process.exit(1); }
        if (fault === "cas-miss-once") {
          fs.writeFileSync(target, "concurrent-edit");
          dropStage();
          process.exit(2);
        }
        const cur = fs.readFileSync(target);
        if (cur.length !== Number(process.env.FORGE_EXPECTED_SIZE) || sha256(cur) !== process.env.FORGE_EXPECTED_HASH.toLowerCase()) {
          dropStage();
          process.exit(2);
        }
        fs.writeSync(1, Buffer.of(2));
        if (readExact(1)[0] !== 1 || readExact(1).length) { dropStage(); process.exit(1); }
        const q = path.join(dir, ".forge-vault-sync-old-" + crypto.randomUUID() + ".part");
        // Step 1: Move target into hidden quarantine before checking post-Step-1 fault.
        fs.renameSync(target, q);
        if (fault === "post-step1-fail") process.exit(1);
        // Step 2: Rename stage into target.
        fs.renameSync(stage, target);
        stageCreated = false;
        // Step 3: Remove quarantined original.
        fs.unlinkSync(q);
        process.exit(0);
      } catch {
        dropStage();
        process.exit(1);
      }
    }
    process.exit(1);
  `;

  try {
    Object.defineProperty(process, "platform", { value: "win32" });
    process.env.SystemRoot = "C:\\Windows";
    const s = await server();
    await s.put("merge.md", "one\ntwo\nthree\n");
    await s.put("conflict.md", "base line\n");
    await putBytes(s, "Dir/Sub/bin.dat", bin1);
    await putBytes(s, "bom.md", bom1);
    await putBytes(s, "Nested/Sub/old.md", bytes("remove nested"));
    await putBytes(s, "old-root.md", bytes("remove root"));

    const mapPath = (p: string) => {
      const rel = p.replace(/^C:\\vault\/?/, "").replace(/\\/g, "/");
      return rel ? join(realRoot, rel) : realRoot;
    };
    const disk: ConstructorParameters<typeof Notes>[1] = {
      open: (p, flags, mode) => fs.open(mapPath(p), flags, mode),
      readdir: p => fs.readdir(mapPath(p)),
      lstat: ((p: string, opts?: { bigint: true }) => opts ? fs.lstat(mapPath(p), opts) : fs.lstat(mapPath(p))) as typeof fs.lstat,
    };

    const launch = vi.spyOn(childProcess, "spawn").mockImplementation((cmd, args, opts) => {
      expect(cmd).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      const ps = String(args[4]);
      const op = ps === winPublishScript ? "publish"
        : ps === winReplaceScript ? "replace"
        : ps === winDeleteScript ? "delete"
        : ps === winRmdirScript ? "rmdir"
        : "unknown";
      expect(op).not.toBe("unknown");
      const activeFault = op === "replace" ? faultMode : "";
      if (activeFault === "cas-miss-once") faultMode = "";
      return origSpawn(process.execPath, ["-e", winChild, op, realRoot, activeFault], {
        env: opts.env as NodeJS.ProcessEnv,
        stdio: opts.stdio as ("pipe" | "ignore")[],
      });
    });

    const d = await device(s);
    let staleDelete = false;
    const host = { ...d.host, adapter: { ...d.adapter, getFullPath: () => fakeRoot,
      exists: (p: string) => fs.lstat(join(realRoot, p)).then(() => true, () => {
        if (p !== "old-root.md" || !staleDelete) return false;
        staleDelete = false;
        return true;
      }) } };
    const vault = new Notes(host as unknown as Vault, disk, "win32");
    const manualVault = new Notes(host as unknown as Vault, disk, "manual");
    const run = async (approve = false) => {
      let outcome!: Outcome;
      await new Manual(d.app, s.http).run(vault, "fake", "WindowsPC", r => { outcome = r; }, async () => approve);
      return outcome;
    };

    // Windows allows updates (text, binary, BOM), deletions, and root/nested rmdir; durableWrites stays false (F1).
    expect(vault.durableWrites).toBe(false);
    expect(vault.manualPull({ kind: "replace", path: "a.md", expected: bytes("old"), bytes: bytes("new"), after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "replace", path: "Dir/a.md", expected: bin1, bytes: bin2, after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "replace", path: "Dir/a.md", expected: bytes("old"), bytes: null, after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "removeEmptyFolder", path: "EmptyRoot", expected: null, bytes: null, after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "removeEmptyFolder", path: "Dir/Sub", expected: null, bytes: null, after: [] })).toBe(false);
    expect(() => vault.preflight([
      { kind: "replace", path: "a.md", expected: bin1, bytes: bin2, after: [] },
      { kind: "replace", path: "bom.md", expected: bom1, bytes: bom2, after: [] },
      { kind: "replace", path: "Dir/old.md", expected: bytes("x"), bytes: null, after: [] },
      { kind: "removeEmptyFolder", path: "Dir/Sub", expected: null, bytes: null, after: [] },
    ])).not.toThrow();
    // Android keeps binary/BOM restriction; manual mode keeps all pulls manual.
    expect(() => d.vault.preflight([{ kind: "replace", path: "b.dat", expected: bin1, bytes: bin2, after: [] }]))
      .toThrow("Pending binary or BOM");
    expect(manualVault.manualPull({ kind: "replace", path: "a.md", expected: bytes("old"), bytes: bytes("new"), after: [] })).toBe(true);

    // 1. Initial pull.
    expect((await run()).status).toBe("synced");
    expect(new Uint8Array(await fs.readFile(join(realRoot, "Dir", "Sub", "bin.dat")))).toEqual(bin1);
    expect(new Uint8Array(await fs.readFile(join(realRoot, "bom.md")))).toEqual(bom1);

    // 2. Updates (text, binary, BOM), 3-way merge, conflict copy, deletions, and root+nested empty-folder removals.
    await s.put("README.md", "remote updated");
    await putBytes(s, "Dir/Sub/bin.dat", bin2);
    await putBytes(s, "bom.md", bom2);
    await fs.writeFile(join(realRoot, "merge.md"), "local one\ntwo\nthree\n");
    await s.put("merge.md", "one\ntwo\nremote three\n");
    await fs.writeFile(join(realRoot, "conflict.md"), "local conflict\n");
    await s.put("conflict.md", "remote conflict\n");
    await putBytes(s, "Nested/Sub/old.md", null);
    await putBytes(s, "Nested", bytes("file replacing nested empty dirs"));
    await putBytes(s, "old-root.md", null);
    staleDelete = true;
    await fs.mkdir(join(realRoot, "EmptyRoot"));
    await putBytes(s, "emptyroot", bytes("file replacing root empty dir"));
    await fs.mkdir(join(realRoot, "Dir", "EmptySub"));
    await putBytes(s, "Dir/emptysub", bytes("file replacing nested empty dir"));

    const res = await run(true);
    expect(res.status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "README.md"), "utf8")).toBe("remote updated");
    expect(new Uint8Array(await fs.readFile(join(realRoot, "Dir", "Sub", "bin.dat")))).toEqual(bin2);
    expect(new Uint8Array(await fs.readFile(join(realRoot, "bom.md")))).toEqual(bom2);
    expect(await fs.readFile(join(realRoot, "merge.md"), "utf8")).toBe("local one\ntwo\nremote three\n");
    expect(s.read("merge.md")).toBe("local one\ntwo\nremote three\n");
    expect(await fs.readFile(join(realRoot, "conflict.md"), "utf8")).toBe("remote conflict\n");
    const conflictFile = (await fs.readdir(realRoot)).find(n => n.startsWith("conflict (conflict "));
    expect(conflictFile).toBeDefined();
    expect(await fs.readFile(join(realRoot, conflictFile!), "utf8")).toBe("local conflict\n");
    expect(s.read(conflictFile!)).toBe("local conflict\n");
    expect((await fs.lstat(join(realRoot, "Nested"))).isFile()).toBe(true);
    expect(await fs.readFile(join(realRoot, "Nested"), "utf8")).toBe("file replacing nested empty dirs");
    expect(staleDelete).toBe(false);
    await expect(fs.lstat(join(realRoot, "old-root.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(join(realRoot, "emptyroot"), "utf8")).toBe("file replacing root empty dir");
    const rootEntries = await fs.readdir(realRoot);
    expect(rootEntries).toContain("emptyroot");
    expect(rootEntries).not.toContain("EmptyRoot");
    expect(await fs.readFile(join(realRoot, "Dir", "emptysub"), "utf8")).toBe("file replacing nested empty dir");
    const dirEntries = await fs.readdir(join(realRoot, "Dir"));
    expect(dirEntries).toContain("emptysub");
    expect(dirEntries).not.toContain("EmptySub");

    // 3. Pre-Step-1 CAS miss (exit 2) triggers clean rescan without aborting and preserves concurrent edit.
    await s.put("README.md", "remote v3");
    faultMode = "cas-miss-once";
    const afterCas = await run(true);
    expect(afterCas.status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "README.md"), "utf8")).toBe("remote v3");
    const casConflict = (await fs.readdir(realRoot)).find(n => n.startsWith("README (conflict "));
    expect(casConflict).toBeDefined();
    expect(await fs.readFile(join(realRoot, casConflict!), "utf8")).toBe("concurrent-edit");

    // 4. Post-Step-1 quarantine crash leaves target absent and both versions in hidden .part files;
    //    verify full restart and recovery across remote update, clean 3-way merge, and conflict overwrite.
    const listParts = async () => new Set((await fs.readdir(realRoot)).filter(n => n.endsWith(".part")));
    const expectNewQuarantineAndStage = async (beforeParts: Set<string>, expectedOld: string, expectedNext: string) => {
      const added = [...await listParts()].filter(n => !beforeParts.has(n));
      const oldPart = added.find(n => /^\.forge-vault-sync-old-.+\.part$/.test(n));
      const stagePart = added.find(n => /^\.forge-vault-sync-(?!old-).+\.part$/.test(n));
      expect(added).toHaveLength(2);
      expect(oldPart).toBeDefined();
      expect(stagePart).toBeDefined();
      expect(await fs.readFile(join(realRoot, oldPart!), "utf8")).toBe(expectedOld);
      expect(await fs.readFile(join(realRoot, stagePart!), "utf8")).toBe(expectedNext);
      return { oldPart: oldPart!, stagePart: stagePart! };
    };

    // 4a. Clean remote update (README.md: "remote v3" -> "remote v4").
    await s.put("README.md", "remote v4");
    const parts4a = await listParts();
    faultMode = "post-step1-fail";
    await expect(run(true)).rejects.toThrow("Windows replacement");
    await expect(fs.lstat(join(realRoot, "README.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const files4a = await expectNewQuarantineAndStage(parts4a, "remote v3", "remote v4");
    expect((await new Journal(connection(d.app)!).load()).pending).toBeDefined();
    faultMode = "";
    const review4a = await run(false);
    expect(review4a.status).toBe("approval");
    expect(review4a.approvals).toEqual([expect.objectContaining({ direction: "rollback", observed: null, paths: ["README.md"] })]);
    expect((await new Journal(connection(d.app)!).load()).pending).toBeUndefined();
    expect((await run(true)).status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "README.md"), "utf8")).toBe("remote v4");
    expect(await fs.readFile(join(realRoot, files4a.oldPart), "utf8")).toBe("remote v3");
    expect(await fs.readFile(join(realRoot, files4a.stagePart), "utf8")).toBe("remote v4");
    expect((await run(false)).status).toBe("synced");

    // 4b. Clean 3-way merge (merge.md): follows the buffered F7 contract — no auto-written conflict copy
    //     before approval; both localMergeEdit (archived as "Observed on device" during rollback review
    //     because durableWrites is false) and mergedText ("Intended write") survive in Journal.backups and hidden .part files.
    const localMergeEdit = "local four\ntwo\nremote three\n";
    const remoteMergeEdit = "local one\ntwo\nremote four\n";
    const mergedText = "local four\ntwo\nremote four\n";
    await fs.writeFile(join(realRoot, "merge.md"), localMergeEdit);
    await s.put("merge.md", remoteMergeEdit);
    const parts4b = await listParts();
    const entriesBefore4b = new Set(await fs.readdir(realRoot));
    faultMode = "post-step1-fail";
    await expect(run(true)).rejects.toThrow("Windows replacement");
    await expect(fs.lstat(join(realRoot, "merge.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const files4b = await expectNewQuarantineAndStage(parts4b, localMergeEdit, mergedText);
    expect((await new Journal(connection(d.app)!).load()).pending).toBeDefined();
    faultMode = "";
    const review4b = await run(false);
    expect(review4b.status).toBe("approval");
    expect(review4b.approvals).toEqual([expect.objectContaining({ direction: "rollback", observed: null, paths: ["merge.md"] })]);
    const stateAfter4bReview = await new Journal(connection(d.app)!).load();
    expect(stateAfter4bReview.pending).toBeUndefined();
    await expect(fs.lstat(join(realRoot, "merge.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const newNonPart4b = (await fs.readdir(realRoot)).filter(n => !entriesBefore4b.has(n) && !n.endsWith(".part"));
    expect(newNonPart4b).toEqual([]);
    expect(await new Journal(connection(d.app)!).listBackups()).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "merge.md", source: "Observed on device", bytes: bytes(localMergeEdit) }),
      expect.objectContaining({ path: "merge.md", source: "Intended write", bytes: bytes(mergedText) }),
    ]));
    expect((await run(true)).status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "merge.md"), "utf8")).toBe(remoteMergeEdit);
    expect(s.read("merge.md")).toBe(remoteMergeEdit);
    expect(await new Journal(connection(d.app)!).listBackups()).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "merge.md", source: "Observed on device", bytes: bytes(localMergeEdit) }),
      expect.objectContaining({ path: "merge.md", source: "Intended write", bytes: bytes(mergedText) }),
    ]));
    expect(await fs.readFile(join(realRoot, files4b.oldPart), "utf8")).toBe(localMergeEdit);
    expect(await fs.readFile(join(realRoot, files4b.stagePart), "utf8")).toBe(mergedText);
    expect((await run(false)).status).toBe("synced");

    // 4c. Conflict overwrite (conflict.md): conflict copy exists before replace crashes after Step 1.
    await fs.writeFile(join(realRoot, "conflict.md"), "local conflict 2\n");
    await s.put("conflict.md", "remote conflict 2\n");
    const parts4c = await listParts();
    const conflictsBefore4c = new Set((await fs.readdir(realRoot)).filter(n => n.startsWith("conflict (conflict ")));
    faultMode = "post-step1-fail";
    await expect(run(true)).rejects.toThrow("Windows replacement");
    await expect(fs.lstat(join(realRoot, "conflict.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const newConflict4c = (await fs.readdir(realRoot)).find(n => n.startsWith("conflict (conflict ") && !conflictsBefore4c.has(n));
    expect(newConflict4c).toBeDefined();
    expect(await fs.readFile(join(realRoot, newConflict4c!), "utf8")).toBe("local conflict 2\n");
    await expectNewQuarantineAndStage(parts4c, "local conflict 2\n", "remote conflict 2\n");
    expect((await new Journal(connection(d.app)!).load()).pending).toBeDefined();
    faultMode = "";
    const review4c = await run(false);
    expect(review4c.status).toBe("approval");
    expect(review4c.approvals).toEqual([expect.objectContaining({ direction: "rollback", observed: null, paths: ["conflict.md"] })]);
    expect((await run(true)).status).toBe("synced");
    expect(await fs.readFile(join(realRoot, "conflict.md"), "utf8")).toBe("remote conflict 2\n");
    expect(s.read("conflict.md")).toBe("remote conflict 2\n");
    expect(await fs.readFile(join(realRoot, newConflict4c!), "utf8")).toBe("local conflict 2\n");
    expect(s.read(newConflict4c!)).toBe("local conflict 2\n");
    expect((await run(false)).status).toBe("synced");
    expect(launch).toHaveBeenCalled();
    await staleAfterUpload(s, realRoot, run);
  } finally {
    Object.defineProperty(process, "platform", origPlatform);
    if (origSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = origSystemRoot;
    vi.restoreAllMocks();
    await fs.rm(realRoot, { recursive: true, force: true });
  }
}, 15000);

test("darwin simulated Manual.run round-trip: updates, deletions, precheck, quarantine rescue, and durableWrites", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-e2e-"));
  const root = join(base, "vault");
  const quarantine = join(base, "quarantine");
  const bin1 = Uint8Array.of(0x00, 0xff, 0x1a, 0x0d, 0x0a);
  const bin2 = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe);
  const bom1 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v1\n"));
  const bom2 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v2\n"));
  try {
    await fs.mkdir(root, { mode: 0o700 });
    await fs.mkdir(quarantine, { mode: 0o700 });
    const s = await server();
    await s.put("merge.md", "one\ntwo\nthree\n");
    await s.put("conflict.md", "base line\n");
    await putBytes(s, "Dir/Sub/bin.dat", bin1);
    await putBytes(s, "bom.md", bom1);
    await putBytes(s, "empty.md", bytes("non-empty"));
    await putBytes(s, "Nested/Sub/old.md", bytes("remove nested"));
    await putBytes(s, "old-root.md", bytes("remove root"));
    await putBytes(s, "rescue-upd.md", bytes("upd v1"));
    await putBytes(s, "rescue-del.md", bytes("del v1"));

    let replacerCalls = 0;
    const late = new Map<string, Uint8Array>();
    const tidied: State["pending"][] = [];
    const events: string[] = [];
    const qFiles: string[] = [];

    const makeRelease = (name: string, data: Uint8Array) => {
      const qPath = join(quarantine, name);
      qFiles.push(qPath);
      return fs.writeFile(qPath, data).then(() => async () => {
        const fh = await fs.open(qPath, fsConstants.O_RDWR);
        try { await fh.truncate(0); await fh.sync(); } finally { await fh.close(); }
        events.push("release:" + name);
      });
    };

    class SimMacVault extends Notes {
      protected override get producer() {
        return async (_r: string, path: string, _size: number, _hash: string,
          transfer: (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>,
          prepare: () => Promise<void>) => {
          const chunks: Uint8Array[] = [];
          await transfer(async chunk => { chunks.push(new Uint8Array(chunk)); });
          await prepare();
          const full = join(root, path);
          await fs.mkdir(join(full, ".."), { recursive: true });
          await fs.writeFile(full, Buffer.concat(chunks), { flag: "wx" });
        };
      }
      override async quarantine() { return "private"; }
      override async tidy(load: () => Promise<State>) { tidied.push((await load()).pending); }
      protected override get macReplacer() {
        return async (_r: string, _q: string, path: string, _expected: Uint8Array,
          next: Uint8Array | null): Promise<MacReplaceResult> => {
          replacerCalls++;
          if (next) await fs.writeFile(join(root, path), next);
          else await fs.unlink(join(root, path));
          const rescued = late.get(path);
          late.delete(path);
          return rescued ? { landed: true, rescued, releaseQuarantine: await makeRelease(path, rescued) } : { landed: true };
        };
      }
      override async removeEmptyFolder(path: string): Promise<boolean> {
        const full = join(root, path);
        await fs.rmdir(full);
        return true;
      }
    }

    const d = await device(s);
    const host = {
      ...d.host,
      adapter: {
        ...d.adapter,
        getFullPath: () => root,
        exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false),
        stat: async (p: string) => {
          try {
            const st = await fs.lstat(join(root, p));
            if (st.isSymbolicLink()) return null;
            return { type: st.isDirectory() ? "folder" : "file", size: st.size };
          } catch (error) {
            if ((error as { code?: string }).code === "ENOENT") return null;
            throw error;
          }
        },
      },
    };
    const vault = new SimMacVault(host as unknown as Vault, fs, "darwin");
    const run = async (approve = false, seenApprovals?: Approval[]) => {
      let outcome!: Outcome;
      await new Manual(d.app, s.http).run(vault, "fake", "MacBook", r => { outcome = r; }, async (_repo, changes) => {
        seenApprovals?.push(...changes);
        return approve;
      });
      return outcome;
    };

    expect(vault.durableWrites).toBe(true);
    expect(vault.canMacReplace("README.md")).toBe(true);
    expect(vault.canMacReplace("Dir/Sub/bin.dat")).toBe(true);
    expect(vault.manualPull({ kind: "replace", path: "a.md", expected: bytes("old"), bytes: bytes("new"), after: [] })).toBe(false);
    expect(vault.manualPull({ kind: "replace", path: "Dir/a.md", expected: bytes("old"), bytes: null, after: [] })).toBe(false);
    expect(() => vault.preflight([
      { kind: "replace", path: "a.md", expected: bin1, bytes: bin2, after: [] },
      { kind: "replace", path: "Dir/old.md", expected: bytes("x"), bytes: null, after: [] },
    ])).not.toThrow();

    // 1. Initial pull.
    expect((await run()).status).toBe("synced");
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(bin1);
    // Leftovers go once per finished sync, with the journal to say what to keep.
    expect(tidied).toEqual([undefined]);

    // 2. Updates (text, binary, BOM, zero-byte), 3-way merge, conflict copy, deletions, empty folder removal.
    await s.put("README.md", "remote updated");
    await putBytes(s, "Dir/Sub/bin.dat", bin2);
    await putBytes(s, "bom.md", bom2);
    await putBytes(s, "empty.md", new Uint8Array(0));
    await fs.writeFile(join(root, "merge.md"), "local one\ntwo\nthree\n");
    await s.put("merge.md", "one\ntwo\nremote three\n");
    await fs.writeFile(join(root, "conflict.md"), "local conflict\n");
    await s.put("conflict.md", "remote conflict\n");
    await putBytes(s, "Nested/Sub/old.md", null);
    await putBytes(s, "Nested", bytes("file replacing nested empty dirs"));
    await putBytes(s, "old-root.md", null);

    const bulkApprovals: Approval[] = [];
    expect((await run()).status).toBe("approval");
    expect(tidied).toHaveLength(1);
    expect((await run(true, bulkApprovals)).status).toBe("synced");
    expect(tidied).toEqual([undefined, undefined]);
    expect(bulkApprovals.every(a => a.direction !== "rollback")).toBe(true);
    expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("remote updated");
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(bin2);
    expect(new Uint8Array(await fs.readFile(join(root, "bom.md")))).toEqual(bom2);
    expect((await fs.stat(join(root, "empty.md"))).size).toBe(0);
    expect(await fs.readFile(join(root, "merge.md"), "utf8")).toBe("local one\ntwo\nremote three\n");
    expect(await fs.readFile(join(root, "conflict.md"), "utf8")).toBe("remote conflict\n");
    expect(await fs.readFile(join(root, "Nested"), "utf8")).toBe("file replacing nested empty dirs");
    await expect(fs.lstat(join(root, "old-root.md"))).rejects.toMatchObject({ code: "ENOENT" });

    // No unnecessary rollback prompts after clean durableWrites syncs.
    const savedBefore = await new Journal(connection(d.app)!).load();
    expect(savedBefore.effects).toMatchObject([{ path: expect.stringMatching(/^conflict \(conflict /), missingOnly: true }]);

    // 3. In-process precheck catches stale/missing files before invoking macReplacer.
    const beforePrecheck = replacerCalls;
    await fs.writeFile(join(root, "README.md"), "changed locally");
    expect(await vault.replace("README.md", bytes("remote updated"), bytes("next"), "private")).toBe(false);
    expect(await vault.replace("README.md", bytes("remote updated"), null, "private")).toBe(false);
    expect(replacerCalls).toBe(beforePrecheck);
    await fs.writeFile(join(root, "README.md"), "remote updated");

    // 4. Pre-swap edit quarantine rescue on BOTH update and deletion with save-before-release ordering.
    const origSave = Journal.prototype.save;
    const updRescued = bytes("rescued update edit");
    const delRescued = bytes("rescued delete edit");
    const updSha = await blobSha(updRescued);
    const delSha = await blobSha(delRescued);
    const saveSpy = vi.spyOn(Journal.prototype, "save").mockImplementation(async function (this: Journal, state: State) {
      if (state.retained?.some(r => r.sha === updSha) && !events.includes("save:upd")) events.push("save:upd");
      if (state.retained?.some(r => r.sha === delSha) && !events.includes("save:del")) events.push("save:del");
      return origSave.call(this, state);
    });
    try {
      await s.put("rescue-upd.md", "upd v2");
      await s.put("rescue-del.md", null);
      late.set("rescue-upd.md", updRescued).set("rescue-del.md", delRescued);
      const rescuedRun = await run(false);
      expect(rescuedRun.status).toBe("synced");
      expect(rescuedRun.approvals).toEqual([]);
      expect(events.indexOf("save:upd")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("save:upd")).toBeLessThan(events.indexOf("release:rescue-upd.md"));
      expect(events.indexOf("save:del")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("save:del")).toBeLessThan(events.indexOf("release:rescue-del.md"));
      for (const qPath of qFiles) expect((await fs.stat(qPath)).size).toBe(0);
      expect(await fs.readFile(join(root, "rescue-upd.md"), "utf8")).toBe("upd v2");
      await expect(fs.lstat(join(root, "rescue-del.md"))).rejects.toMatchObject({ code: "ENOENT" });
      const entries = await fs.readdir(root);
      const updConflict = entries.find(n => n.startsWith("rescue-upd (conflict "))!;
      const delConflict = entries.find(n => n.startsWith("rescue-del (conflict "))!;
      expect(updConflict).toBeDefined();
      expect(delConflict).toBeDefined();
      expect(await fs.readFile(join(root, updConflict), "utf8")).toBe("rescued update edit");
      expect(await fs.readFile(join(root, delConflict), "utf8")).toBe("rescued delete edit");
      expect(s.read(updConflict)).toBe("rescued update edit");
      expect(s.read(delConflict)).toBe("rescued delete edit");
      const finalState = await new Journal(connection(d.app)!).load();
      expect(await new Journal(connection(d.app)!).listBackups()).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: "rescue-upd.md", sha: updSha, source: "Pre-swap edit" }),
        expect.objectContaining({ path: "rescue-del.md", sha: delSha, source: "Pre-swap edit" }),
      ]));
      expect(finalState.retained ?? []).toEqual([]);
      expect(finalState.effects).toHaveLength(3);
      expect(finalState.effects).toEqual(expect.arrayContaining([
        ...savedBefore.effects!,
        { path: updConflict, current: updSha, missingOnly: true },
        { path: delConflict, current: delSha, missingOnly: true },
      ]));
    } finally { saveSpy.mockRestore(); }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("win32 local creations and later edits upload despite a blocked path and survive subsequent passes", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-upload-"));
  try {
    const s = await server();
    await s.put("blocked.md", "target", "120000");
    await fs.writeFile(join(root, "README.md"), "initial");
    await fs.writeFile(join(root, "blocked.md"), "local");
    const d = await desktop(s, root, "win32");
    const path = join(root, "New.md");
    for (const value of ["", "written"]) {
      await fs.writeFile(path, value);
      const result = await d.run();
      expect(result.skipped).toEqual(["blocked.md"]);
      expect(syncResult(result)).toBe("skipped");
      expect(s.entries().some(e => e.path === "New.md")).toBe(true);
      expect(s.read("New.md")).toBe(value);
      expect(syncResult(await d.run())).toBe("skipped");
      expect(await fs.readFile(path, "utf8")).toBe(value);
    }
    await s.put("blocked.md", null);
    expect(syncResult(await d.run())).toBe("done");
    expect(s.read("blocked.md")).toBe("local");
    expect(await fs.readFile(path, "utf8")).toBe("written");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.each([1, 2])("single win32 client with %i local creations missing after upload", async count => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-missing-"));
  try {
    const s = await server();
    const d = await desktop(s, root, "win32");
    await fs.writeFile(join(root, "README.md"), "initial");
    const names = ["A.md", "B.md", "C.md", "D.md"];
    for (const name of names) await fs.writeFile(join(root, name), name);
    expect(syncResult(await d.run())).toBe("done");
    expect(s.entries()).toHaveLength(5);
    const missing = names.slice(0, count);
    for (const name of missing) {
      expect(s.read(name)).toBe(name);
      expect(await fs.readFile(join(root, name), "utf8")).toBe(name);
      // Inject a physical disappearance after the successful upload.
      await fs.unlink(join(root, name));
    }
    const result = await d.run();
    expect(result.skipped).toEqual([]);
    if (count === 1) {
      expect(syncResult(result)).toBe("done");
      expect(s.entries().map(e => e.path)).not.toContain("A.md");
    } else {
      expect(syncResult(result)).toBe("approval");
      expect(result.approvals).toEqual([{ direction: "push", paths: missing, head: s.head }]);
      for (const name of missing) {
        expect(s.read(name)).toBe(name);
        await fs.writeFile(join(root, name), name);
      }
      expect(syncResult(await d.run())).toBe("done");
    }
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("single win32 client retains rollback review after uploading an edit to a download", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-downloaded-"));
  try {
    const s = await server();
    const d = await desktop(s, root, "win32");
    // Simulate only the initial Windows placement on non-NTFS hosts.
    d.vault.atomicCreate = path => path === "README.md";
    d.vault.replace = async (path, expected, next) => {
      if (expected || !next) return false;
      await fs.writeFile(join(root, path), next, { flag: "wx" });
      return true;
    };
    expect(syncResult(await d.run())).toBe("done");
    const file = join(root, "README.md");
    await fs.writeFile(file, "edited");
    expect(syncResult(await d.run())).toBe("rollback");
    expect(syncResult(await d.run(true))).toBe("done");
    expect(s.read("README.md")).toBe("edited");
    expect(await fs.readFile(file, "utf8")).toBe("edited");
    await fs.unlink(file);
    const result = await d.run();
    expect(syncResult(result)).toBe("missing");
    expect(result.approvals[0]).toMatchObject({ direction: "rollback", observed: null, paths: ["README.md"] });
    expect(s.read("README.md")).toBe("edited");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("win32 verifies a delayed main after upload and again before library work", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-lag-"));
  try {
    const s = await server(), d = await desktop(s, root, "win32");
    const parent = s.head;
    d.vault.atomicCreate = path => path === "README.md";
    d.vault.replace = async (path, expected, next) => {
      if (expected || !next) return false;
      await fs.writeFile(join(root, path), next, { flag: "wx" });
      return true;
    };
    for (const name of ["A.md", "B.md"]) await fs.writeFile(join(root, name), name);
    const http = s.http;
    let lag = 2;
    s.http = async req => {
      if (s.pushes && req.url.endsWith("/git/ref/heads/main"))
        s.staleHead = lag-- > 0 ? parent : undefined;
      return http(req);
    };
    expect(syncResult(await d.run())).toBe("done");
    expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("initial");
    for (const name of ["A.md", "B.md"]) expect(s.read(name)).toBe(name);
    const journal = new Journal(connection(d.app)!);
    expect((await journal.load()).noteHead).toBe(s.head);

    // main can also regress between successful notes and the library scan.
    const inventory = vi.spyOn(d.vault, "inventory");
    const run = (reads: number) => new Manual(d.app, s.http).run(d.vault, "fake", "PC", result => {
      expect(result.status).toBe("synced");
      lag = reads;
      inventory.mockClear();
    }, async () => false, {
      vault: d.vault, selection: { mode: "all", folders: [] },
      progress() {}, pending() {}, remove: async () => false,
    });
    await run(1);
    expect(inventory).toHaveBeenCalled();
    expect(s.staleHead).toBeUndefined();
    await expect(run(Infinity)).rejects.toThrow(/library.*main/i);
    expect(inventory).not.toHaveBeenCalled();
    expect((await journal.load()).noteHead).toBe(s.head);
    expect(s.pushes).toBe(1);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
