import childProcess from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import type { Vault } from "obsidian";
import { expect, test, vi } from "vitest";
import { blobSha, reconcile, type Change, type Git, type State, type Store, type Tree } from "../src/engine";
import {
  linkHelpers as linuxLinkHelpers,
  linkUnnamed as linuxLinkUnnamed,
  publishLinux,
  removeEmptyFolderLinux,
} from "../src/sync/linux";
import { validPath } from "../src/library/index";
import { noFollowAny, removeEmptyFolderMac, RMDIR_MAC_SCRIPT as macRmdirScript, validMacPath } from "../src/sync/mac";
import { SyncError } from "../src/sync/error";
import { linkHelpers, linkUnnamed, Notes, RMDIR_MAC_SCRIPT, safe } from "../src/sync/vault";
import { windowsPath } from "../src/sync/windows";

const bytes = (s: string) => new TextEncoder().encode(s);

function desktopVault(root: string, platform = process.platform) {
  const host = {
    configDir: ".obsidian",
    getAllLoadedFiles: () => [],
    adapter: {
      getFullPath: (p: string) => (p ? join(root, p) : root),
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
  return new Notes(host as unknown as Vault, fs, platform);
}

test("re-exports Linux and Mac helpers identically from vault.ts", () => {
  expect(linkHelpers).toBe(linuxLinkHelpers);
  expect(linkUnnamed).toBe(linuxLinkUnnamed);
  expect(RMDIR_MAC_SCRIPT).toBe(macRmdirScript);
});

test("Notes.holds verifies exact path, bytes, spelling, type and fails closed on desktop", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "vault-holds-"));
  const root = join(base, "vault");
  const outside = join(base, "outside");
  try {
    await fs.mkdir(join(root, "Dir/Sub"), { recursive: true });
    await fs.mkdir(join(root, "Dossier"), { recursive: true });
    await fs.mkdir(join(root, "EmptyDir"));
    await fs.mkdir(outside);

    const rootData = bytes("hello");
    const nestedData = bytes("nested note");
    const binData = Uint8Array.of(0x00, 0xff, 0x01, 0xfe);
    await fs.writeFile(join(root, "Note.md"), rootData);
    await fs.writeFile(join(root, "Empty.md"), new Uint8Array(0));
    await fs.writeFile(join(root, "Dir/Sub/Note.md"), nestedData);
    await fs.writeFile(join(root, "Dossier/café.md"), binData);
    await fs.writeFile(join(outside, "ext.md"), "secret");
    await fs.symlink(join(outside, "ext.md"), join(root, "Link.md"));
    await fs.symlink(outside, join(root, "LinkedDir"));
    await fs.writeFile(join(root, "Hard.md"), "shared");
    await fs.link(join(root, "Hard.md"), join(outside, "hard-alias"));

    const vault = desktopVault(root);

    // Matching bytes.
    expect(await vault.holds("Note.md", rootData)).toBe(true);
    expect(await vault.holds("Empty.md", new Uint8Array(0))).toBe(true);
    expect(await vault.holds("Dir/Sub/Note.md", nestedData)).toBe(true);
    expect(await vault.holds("Dossier/café.md", binData)).toBe(true);

    // Differing bytes (different length and same length).
    expect(await vault.holds("Note.md", bytes("hell"))).toBe(false);
    expect(await vault.holds("Note.md", bytes("hElla"))).toBe(false);

    // Wrong case / spelling at leaf and parent.
    expect(await vault.holds("note.md", rootData)).toBe(false);
    expect(await vault.holds("dir/Sub/Note.md", nestedData)).toBe(false);
    expect(await vault.holds("Dir/sub/Note.md", nestedData)).toBe(false);

    // Missing file and missing parent.
    expect(await vault.holds("Missing.md", rootData)).toBe(false);
    expect(await vault.holds("NoDir/Note.md", nestedData)).toBe(false);

    // Folder at path and file at parent segment.
    expect(await vault.holds("EmptyDir", new Uint8Array(0))).toBe(false);
    expect(await vault.holds("Note.md/child.md", rootData)).toBe(false);

    // Unsafe / invalid / non-note paths return false without throwing.
    for (const bad of ["", "../outside/ext.md", ".hidden.md", ".obsidian/data.json", "CON.md", "Dir//Note.md", "book.pdf"]) {
      expect(await vault.holds(bad, rootData), bad).toBe(false);
    }

    // Symlink leaf, symlink parent, and hard-linked file return false without reading target.
    expect(await vault.holds("Link.md", bytes("secret"))).toBe(false);
    expect(await vault.holds("LinkedDir/ext.md", bytes("secret"))).toBe(false);
    expect(await vault.holds("Hard.md", bytes("shared"))).toBe(false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("Notes.holds still rejects on genuine I/O errors", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "vault-holds-io-"));
  try {
    await fs.writeFile(join(root, "Note.md"), bytes("hello"));
    const eacces = Object.assign(new Error("permission denied"), { code: "EACCES" });
    const failingDisk = {
      ...fs,
      readdir: async () => { throw eacces; },
    };
    const host = {
      configDir: ".obsidian",
      getAllLoadedFiles: () => [],
      adapter: {
        getFullPath: (p: string) => (p ? join(root, p) : root),
        exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false),
      },
    };
    const vault = new Notes(host as unknown as Vault, failingDisk, process.platform);
    await expect(vault.holds("Note.md", bytes("hello"))).rejects.toMatchObject({ code: "EACCES" });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reconcile replans when conflict copy becomes a symlink before replacement", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "vault-holds-reconcile-"));
  const root = join(base, "vault");
  const outside = join(base, "outside");
  try {
    await fs.mkdir(root);
    await fs.mkdir(outside);
    const baseBytes = bytes("base");
    const mine = bytes("mine");
    const theirs = bytes("theirs");
    await fs.writeFile(join(root, "Note.md"), mine);
    await fs.writeFile(join(outside, "ext.md"), mine);

    const firstCopy = "Note (conflict 2026-12-23 Test).md";
    const secondCopy = "Note (conflict 2026-12-23 Test) 2.md";
    let swapped = false;

    const host = {
      configDir: ".obsidian",
      getAllLoadedFiles: () => [],
      adapter: {
        getFullPath: (p: string) => (p ? join(root, p) : root),
        exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false),
      },
    };
    class DirectNotes extends Notes {
      override manualPull() { return false; }
      override preflight() {}
      override async replace(path: string, _expected: Uint8Array | null, next: Uint8Array | null) {
        const full = join(root, path);
        if (next === null) await fs.unlink(full);
        else {
          await fs.mkdir(join(full, ".."), { recursive: true });
          await fs.writeFile(full, next);
        }
        if (!swapped && path === firstCopy) {
          swapped = true;
          await fs.unlink(full);
          await fs.symlink(join(outside, "ext.md"), full);
        }
        return true;
      }
    }
    const vault = new DirectNotes(host as unknown as Vault, fs, process.platform);

    const baseSha = await blobSha(baseBytes);
    const theirsSha = await blobSha(theirs);
    const blobs = new Map<string, Uint8Array>([[baseSha, baseBytes], [theirsSha, theirs]]);
    let head = "h1";
    const entries = new Map<string, string>([["Note.md", theirsSha]]);
    let commitSeq = 0;
    const prepared = new Map<string, Change[]>();

    const git: Git = {
      async tree(): Promise<Tree> {
        return {
          head,
          entries: [...entries.entries()].map(([path, sha]) => ({ path, kind: "file", sha })),
        };
      },
      async blob(sha) { return blobs.get(sha)!; },
      async prepare(_parent, changes) {
        const id = "c" + (++commitSeq);
        prepared.set(id, changes);
        return id;
      },
      async publish(commit) {
        for (const change of prepared.get(commit) ?? []) {
          if (change.bytes === null) entries.delete(change.path);
          else {
            const sha = await blobSha(change.bytes);
            blobs.set(sha, change.bytes);
            entries.set(change.path, sha);
          }
        }
        head = commit;
        return true;
      },
      async contains(h, c) { return h === c; },
    };

    let saved: State | null = { tracked: [{ path: "Note.md", base: baseSha }], noteHead: head };
    const store: Store = {
      async load() { return saved; },
      async save(state) { saved = state; },
    };

    const outcome = await reconcile(
      { vault, git, store },
      { device: "Test", date: "2026-12-23" },
    );

    expect(swapped).toBe(true);
    expect(outcome.status).toBe("synced");
    expect(await fs.readFile(join(root, "Note.md"), "utf8")).toBe("theirs");
    expect(await fs.readFile(join(root, secondCopy), "utf8")).toBe("mine");
    expect((await fs.lstat(join(root, firstCopy))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(join(outside, "ext.md"), "utf8")).toBe("mine");
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test("Notes.holds handles mobile adapter checks and skips unsafe paths", async () => {
  const files = new Map<string, Uint8Array>([["Note.md", bytes("mobile")]]);
  const folders = new Set<string>(["EmptyDir"]);
  const list = vi.fn(async (dir: string) => dir === "/"
    ? { files: [...files.keys()], folders: [...folders] }
    : { files: [], folders: [] });
  const readBinary = vi.fn(async (p: string) => files.get(p)!.slice().buffer);
  const host = {
    configDir: ".obsidian",
    getAllLoadedFiles: () => [],
    adapter: {
      getFullPath: (p: string) => "/storage/emulated/0/vault/" + p,
      list,
      stat: async (p: string) => {
        if (folders.has(p)) return { type: "folder", size: 0 };
        const data = files.get(p);
        return data ? { type: "file", size: data.length } : null;
      },
      readBinary,
    },
  };
  const vault = new Notes(host as unknown as Vault, null);

  expect(await vault.holds("../escape.md", bytes("x"))).toBe(false);
  expect(await vault.holds(".hidden", bytes("x"))).toBe(false);
  expect(await vault.holds("book.pdf", bytes("x"))).toBe(false);
  expect(list).not.toHaveBeenCalled();
  expect(readBinary).not.toHaveBeenCalled();

  expect(await vault.holds("Note.md", bytes("mobile"))).toBe(true);
  expect(await vault.holds("Note.md", bytes("mobilE"))).toBe(false);
  expect(await vault.holds("note.md", bytes("mobile"))).toBe(false);
  expect(await vault.holds("Missing.md", bytes("mobile"))).toBe(false);
  expect(await vault.holds("EmptyDir", new Uint8Array(0))).toBe(false);
});

test.skipIf(process.platform !== "linux")("publishLinux creates unnamed root files and refuses occupied names", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "linux-publish-"));
  try {
    await publishLinux(root, "fresh.md", fs, file => file.writeFile(bytes("hello linux")));
    expect(await fs.readFile(join(root, "fresh.md"), "utf8")).toBe("hello linux");
    expect((await fs.stat(join(root, "fresh.md"))).nlink).toBe(1);

    await expect(
      publishLinux(root, "fresh.md", fs, file => file.writeFile(bytes("overwrite"))),
    ).rejects.toBeInstanceOf(SyncError);
    expect(await fs.readFile(join(root, "fresh.md"), "utf8")).toBe("hello linux");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("removeEmptyFolderLinux handles empty, stale, and subprocess failures", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "linux-rmdir-"));
  const root = join(base, "vault");
  const outside = join(base, "outside");
  const spawn = childProcess.spawn;
  try {
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.mkdir(join(root, "empty"));
    await fs.mkdir(join(root, "nonempty"));
    await fs.writeFile(join(root, "nonempty", "a.md"), "keep");
    await fs.writeFile(join(root, "file.md"), "keep");
    await fs.symlink(outside, join(root, "symdir"));

    expect(await removeEmptyFolderLinux(root, "empty", fs)).toBe(true);
    await expect(fs.lstat(join(root, "empty"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await removeEmptyFolderLinux(root, "missing", fs)).toBe(false);
    expect(await removeEmptyFolderLinux(root, "nonempty", fs)).toBe(false);
    expect(await removeEmptyFolderLinux(root, "file.md", fs)).toBe(false);
    expect(await removeEmptyFolderLinux(root, "symdir", fs)).toBe(false);
    expect((await fs.lstat(outside)).isDirectory()).toBe(true);

    const outputs = ["unexpected\n", undefined];
    const spy = vi.spyOn(childProcess, "spawn").mockImplementation((_cmd, _args, opts) => {
      const out = outputs.shift();
      const script = out === undefined ? "process.exit(1)" : `process.stdout.write(${JSON.stringify(out)})`;
      return spawn(process.execPath, ["-e", script], opts);
    });
    try {
      await expect(removeEmptyFolderLinux(root, "missing", fs)).rejects.toBeInstanceOf(SyncError);
      await expect(removeEmptyFolderLinux(root, "missing", fs)).rejects.toBeInstanceOf(SyncError);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")("removeEmptyFolderMac validates root, passes pinned fd + stdin header, and maps outcomes", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-rmdir-fn-"));
  const root = join(base, "vault");
  const symroot = join(base, "symroot");
  const spawn = childProcess.spawn;
  try {
    await fs.mkdir(root);
    await fs.symlink(root, symroot);

    const spy = vi.spyOn(childProcess, "spawn");
    await expect(removeEmptyFolderMac(symroot, "Empty", fs)).rejects.toThrow("could not be confirmed");
    await expect(removeEmptyFolderMac("relative/vault", "Empty", fs)).rejects.toThrow("could not be confirmed");
    expect(spy).not.toHaveBeenCalled();

    const seenFlags: number[] = [];
    const wrappedDisk = {
      realpath: (p: string) => fs.realpath(p),
      open: (p: string, flags: number) => {
        seenFlags.push(flags);
        return fs.open(p, flags);
      },
    };
    const outcomes = ["ok\n", "stale\n", "bad\n", undefined];
    spy.mockImplementation((cmd, args, opts) => {
      expect(cmd).toBe("/usr/bin/osascript");
      expect(args).toEqual(["-l", "JavaScript", "-e", macRmdirScript]);
      const output = outcomes.shift();
      const script = output === undefined
        ? "process.exit(1)"
        : `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const m=JSON.parse(s);if(m[0]!==${JSON.stringify(encodeURIComponent(root))}||m[1]!==${JSON.stringify(encodeURIComponent("Dir/Empty"))})process.exit(2);process.stdout.write(${JSON.stringify(output)});});`;
      return spawn(process.execPath, ["-e", script], opts);
    });

    expect(await removeEmptyFolderMac(root, "Dir/Empty", wrappedDisk)).toBe(true);
    expect(seenFlags[0]! & noFollowAny).toBe(noFollowAny);
    expect(await removeEmptyFolderMac(root, "Dir/Empty", wrappedDisk)).toBe(false);
    await expect(removeEmptyFolderMac(root, "Dir/Empty", wrappedDisk)).rejects.toThrow("could not be confirmed");
    await expect(removeEmptyFolderMac(root, "Dir/Empty", wrappedDisk)).rejects.toThrow("could not be confirmed");
    expect(spy).toHaveBeenCalledTimes(4);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  }
});

test.each([".hidden", "../escape", "Dir/.hidden", "Dir//Sub"])(
  "RMDIR_MAC_SCRIPT shared checkSegments rejects invalid path %s",
  relPath => {
    const input = Buffer.from(JSON.stringify([encodeURIComponent("/private/tmp/vault"), encodeURIComponent(relPath)]) + "\n");
    let pos = 0;
    const errno = [0];
    const fsOps: string[] = [];
    const native = {
      __error: () => errno,
      calloc: (n: number) => Buffer.alloc(n),
      read(_: number, buf: Buffer, count: number) {
        const n = input.copy(buf, 0, pos, pos + count);
        pos += n;
        return String(n);
      },
      fchdir: () => { fsOps.push("fchdir"); return 0; },
      filesec_init: () => { fsOps.push("filesec_init"); return {}; },
      openx_np: () => { fsOps.push("openx_np"); return 10; },
      __fcntl(_fd: number, cmd: number, buf: Buffer) {
        fsOps.push("__fcntl");
        if (cmd !== 50) return -1;
        buf.fill(0);
        Buffer.from("/private/tmp/vault", "utf8").copy(buf, 0);
        return 0;
      },
      unlinkat: () => { fsOps.push("unlinkat"); return 0; },
      fsync: () => { fsOps.push("fsync"); return 0; },
      close: () => 0,
    };
    const run = () => runInNewContext(RMDIR_MAC_SCRIPT + "\nrun()", {
      $: native,
      ObjC: { bindFunction(name: string) { if (!(name in native)) throw Error("missing " + name); } },
    });
    expect(run).toThrow("Mac helper stopped");
    expect(fsOps).toEqual([]);
  },
);

test("path safety helpers preserve exact platform-specific semantics", () => {
  const unsafeChars = ["<", ">", ":", "\"", "\\", "|", "?", "*", "\x00", "\x1f", "\uFFFD"];
  const standardReserved = [
    "CON", "con.md", "PRN.txt", "aux", "nul.a.b", "com1", "COM9.md", "lpt1", "LPT9.md", "Dir/nul.md",
  ];
  const windowsOnlyReserved = [
    "conin$", "CONIN$.txt", "conout$", "com0", "com0.md", "lpt0.md",
    "com¹", "com².md", "com³.md", "lpt¹.md", "lpt²", "lpt³.txt",
    "con .md", "nul   .txt", "conin$ .md",
  ];

  // safe(): allows dot-prefixed segments, Windows-only reserved names, and lone surrogates.
  for (const ok of ["Note.md", "Dir/Sub/Note.md", ".obsidian/app.json", "Dir/.hidden", "bad\uD800.md",
    "conin$.md", "conout$.md", "com0.md", "lpt0.md", "com¹.md", "con .md"]) {
    expect(safe(ok), `safe(${JSON.stringify(ok)})`).toBe(true);
  }
  for (const bad of ["", "/a", "a/", "a//b", ".", "..", "note.", " a.md", "a.md ", "\u00a0a.md", "a.md\u00a0",
    ...unsafeChars.map(c => `a${c}b.md`), ...standardReserved]) {
    expect(safe(bad), `!safe(${JSON.stringify(bad)})`).toBe(false);
  }

  // validMacPath(): rejects dot-prefixed segments, preserves trim + standard reserved rules.
  for (const ok of ["Note.md", "Dir/Sub/Note.md", "conin$", "com0.md", "com¹.md", "con .md"]) {
    expect(validMacPath(ok), `validMacPath(${JSON.stringify(ok)})`).toBe(true);
  }
  for (const bad of ["", "/a", "a/", "a//b", ".", "..", ".hidden", ".obsidian/app.json", "Dir/.hidden.md",
    "note.", " a.md", "a.md ", "\u00a0a.md", "a.md\u00a0",
    ...unsafeChars.map(c => `a${c}b.md`), ...standardReserved]) {
    expect(validMacPath(bad), `!validMacPath(${JSON.stringify(bad)})`).toBe(false);
  }

  // windowsPath(): checks platform === "win32", windowsRoot, dot-prefix, trailing [ .], and extended reserved names.
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  try {
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(windowsPath("C:\\Vault", "Note.md")).toBe(false);

    Object.defineProperty(process, "platform", { value: "win32" });
    for (const badRoot of ["C:\\", "\\\\server\\share", "/tmp/vault", "C:\\Vault\\..", "C:\\Vault\\."]) {
      expect(windowsPath(badRoot, "Note.md"), `bad root ${badRoot}`).toBe(false);
    }
    expect(windowsPath("C:\\Vault", "Note.md")).toBe(true);
    expect(windowsPath("C:/Vault", "Dir/Note.md")).toBe(true);
    // Original windowsPath only checks trailing [. ], not leading space or NBSP.
    expect(windowsPath("C:\\Vault", " lead.md")).toBe(true);
    expect(windowsPath("C:\\Vault", "note\u00a0")).toBe(true);
    for (const bad of ["", "/a", "a/", "a//b", ".", "..", ".hidden", "Dir/.hidden.md", "note.md ", "note.",
      ...unsafeChars.map(c => `a${c}b.md`), ...standardReserved, ...windowsOnlyReserved]) {
      expect(windowsPath("C:\\Vault", bad), `!windowsPath(${JSON.stringify(bad)})`).toBe(false);
    }
  } finally {
    Object.defineProperty(process, "platform", origPlatform);
  }

  // validPath(): rejects dot-prefixed segments and lone UTF-16 surrogates, allows valid surrogate pairs.
  for (const ok of ["Book.pdf", "Dir/😀.epub", "conin$.pdf", "com0.pdf", "com¹.pdf", "con .pdf"]) {
    expect(validPath(ok), `validPath(${JSON.stringify(ok)})`).toBe(true);
  }
  for (const bad of ["", "/a", "a/", "a//b", ".", "..", ".library/index.json", "Dir/.hidden.pdf",
    "note.", " a.pdf", "a.pdf ", "\u00a0a.pdf", "a.pdf\u00a0",
    "bad\uD800.pdf", "Dir/\uDC00.epub", ...unsafeChars.map(c => `a${c}b.pdf`), "CON.pdf", "lpt9.epub"]) {
    expect(validPath(bad), `!validPath(${JSON.stringify(bad)})`).toBe(false);
  }
});
