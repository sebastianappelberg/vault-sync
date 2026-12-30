import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import type { Vault } from "obsidian";
import type { Outcome } from "../src/engine";
import { digest } from "../src/library/assets";
import { Chunks } from "../src/library/chunks";
import { Manual } from "../src/sync/manual";
import { connection, Journal } from "../src/sync/store";
import { linkHelpers, linkUnnamed, Notes } from "../src/sync/vault";
import { bytes, desktop, device, libraryDevice, libraryServer, putBytes, server } from "./manualHarness";

test.skipIf(process.platform !== "linux").each(["link", "unlink"])("F9 owner replacement at %s survives and never becomes the note", async boundary => {
  const a = await device(await server());
  const root = await fs.mkdtemp(join(tmpdir(), "publish-"));
  const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
  const decoy = join(root, ".forge-vault-sync-old");
  let replacement: string | undefined;
  const swap = async (stage: string) => {
    replacement = stage;
    const owner = join(root, "owner");
    await fs.writeFile(owner, "unrelated");
    await fs.rename(owner, stage);
  };
  // Attack the old path operations if present. With unnamed staging,
  // replace an old staging file at the corresponding sync boundary.
  const disk = { ...fs,
    async open(name: string, flags: string | number, mode?: number) {
      const file = await fs.open(name, flags, mode);
      if (typeof flags === "number") {
        const sync = file.sync.bind(file), close = file.close.bind(file);
        file.sync = async () => {
          await sync();
          expect((await file.stat()).nlink).toBe(0);
          if (boundary === "link") await swap(decoy);
        };
        file.close = async () => {
          await close();
          if (boundary === "unlink") await swap(decoy);
        };
      }
      return file;
    },
    async link(stage: string, dest: string) {
      if (boundary === "link") await swap(stage);
      await fs.link(stage, dest);
    },
    async unlink(stage: string) {
      if (boundary === "unlink") await swap(stage);
      await fs.unlink(stage);
    },
  };
  try {
    const vault = new Notes(host as unknown as Vault, disk);
    await fs.writeFile(decoy, "old");
    const result = await vault.replace("x.md", null, bytes("note")).catch(() => false);
    expect(await fs.readFile(replacement!, "utf8")).toBe("unrelated");
    const path = join(root, "x.md");
    expect(await fs.readFile(path, "utf8")).toBe("note");
    expect(result).toBe(true);
    expect((await fs.stat(path)).nlink).toBe(1);
    expect((await fs.readdir(root)).sort()).toEqual([".forge-vault-sync-old", "x.md"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux").each(["file", "directory link"])(
  "F6 desktop never writes through a racing %s", async kind => {
    const a = await device(await server());
    const root = await fs.mkdtemp(join(tmpdir(), "publish-"));
    const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
    const path = join(root, "x.md");
    const open = async (name: string, flags: string | number, mode?: number) => {
      const file = await fs.open(name, flags, mode);
      if (typeof flags === "number") {
        const sync = file.sync.bind(file);
        file.sync = async () => {
          await sync();
          expect(await fs.readdir(root)).toEqual([]);
          if (kind === "file") await fs.writeFile(path, "owner");
          else await fs.symlink(root, path);
        };
      }
      return file;
    };
    try {
      const vault = new Notes(host as unknown as Vault, { ...fs, open });
      await expect(vault.replace("x.md", null, bytes("newer"))).rejects.toThrow("could not be confirmed");
      if (kind === "file") expect(await fs.readFile(path, "utf8")).toBe("owner");
      else expect(await fs.readlink(path)).toBe(root);
      expect(await fs.readdir(root)).toEqual(["x.md"]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

test.skipIf(process.platform !== "linux").each(["unsupported", "before link", "after link"])(
  "F9 desktop publication interrupted (%s)", async boundary => {
    const a = await device(await server());
    const root = await fs.mkdtemp(join(tmpdir(), "unsupported-"));
    const host = { ...a.host, adapter: { ...a.adapter, getFullPath: () => root } };
    const open = async (name: string, flags: string | number, mode?: number) => {
      if (boundary === "unsupported") throw new Error("unsupported");
      const file = await fs.open(name, flags, mode);
      if ((typeof flags === "number") === (boundary === "before link"))
        file.sync = async () => { throw new Error("interrupted"); };
      return file;
    };
    try {
      const vault = new Notes(host as unknown as Vault, { ...fs, open });
      await expect(vault.replace("n.md", null, bytes("new"))).rejects.toThrow("hard link");
      if (boundary === "after link") {
        expect(await fs.readdir(root)).toEqual(["n.md"]);
        const path = join(root, "n.md");
        expect(await fs.readFile(path, "utf8")).toBe("new");
        expect((await fs.stat(path)).nlink).toBe(1);
      } else expect(await fs.readdir(root)).toEqual([]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });

test.skipIf(process.platform !== "linux")("Linux unnamed publication falls back to python3 linkat and never falls through on failure", async () => {
  const base = await fs.mkdtemp(join(tmpdir(), "link-helpers-"));
  const root = join(base, "vault"), outside = join(base, "outside");
  try {
    await fs.mkdir(root);
    await fs.mkdir(outside);
    expect(linkHelpers(root, "note.md").map(([command]) => command)).toEqual([
      "/usr/bin/gnuln",
      "/usr/bin/python3",
      "/usr/bin/ln",
    ]);

    const openTmp = async (text: string) => {
      const { O_DIRECTORY, O_RDWR, O_NOFOLLOW } = fsConstants;
      const file = await fs.open(root, 0o20000000 | O_DIRECTORY | O_RDWR | O_NOFOLLOW, 0o600);
      await file.writeFile(bytes(text));
      await file.sync();
      return file;
    };

    const pythonHelper = (name: string, dir = root) =>
      linkHelpers(dir, name).find(([command]) => command === "/usr/bin/python3")!;

    // Falls back past a missing helper to python3 os.link(..., dst_dir_fd, follow_symlinks=True).
    const first = await openTmp("python-fallback");
    try {
      await linkUnnamed(root, "note.md", first.fd, [["/nonexistent/gnuln", []], pythonHelper("note.md")]);
    } finally { await first.close(); }
    expect(await fs.readFile(join(root, "note.md"), "utf8")).toBe("python-fallback");
    expect((await fs.stat(join(root, "note.md"))).nlink).toBe(1);

    // Occupied regular file is not overwritten.
    await fs.writeFile(join(root, "occupied.md"), "owner");
    const second = await openTmp("new");
    try {
      await expect(linkUnnamed(root, "occupied.md", second.fd, [pythonHelper("occupied.md")])).rejects.toThrow("Link failed");
    } finally { await second.close(); }
    expect(await fs.readFile(join(root, "occupied.md"), "utf8")).toBe("owner");

    // Racing directory symlink is not dereferenced or modified.
    await fs.symlink(outside, join(root, "dirlink.md"));
    const third = await openTmp("new");
    try {
      await expect(linkUnnamed(root, "dirlink.md", third.fd, [pythonHelper("dirlink.md")])).rejects.toThrow("Link failed");
    } finally { await third.close(); }
    expect(await fs.readlink(join(root, "dirlink.md"))).toBe(outside);
    expect(await fs.readdir(outside)).toEqual([]);

    // Symlinked root directory is rejected by O_NOFOLLOW.
    const symroot = join(base, "symroot");
    await fs.symlink(outside, symroot);
    const fourth = await openTmp("new");
    try {
      await expect(linkUnnamed(symroot, "escaped.md", fourth.fd, [pythonHelper("escaped.md", symroot)])).rejects.toThrow("Link failed");
    } finally { await fourth.close(); }
    expect(await fs.readdir(outside)).toEqual([]);

    // Non-zero exit stops immediately instead of falling through to a later working helper.
    const fifth = await openTmp("should-not-publish");
    try {
      await expect(linkUnnamed(root, "stopped.md", fifth.fd, [
        ["/usr/bin/python3", ["-I", "-c", "import sys; sys.exit(1)"]],
        pythonHelper("stopped.md"),
      ])).rejects.toThrow("Link failed");
    } finally { await fifth.close(); }
    await expect(fs.lstat(join(root, "stopped.md"))).rejects.toThrow();
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test.each(["manual", ...(["linux", "win32", "darwin"].includes(process.platform) ? [process.platform] : [])])(
  "%s desktop PDF and EPUB placement and no-op retry", async platform => {
    const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "books-"));
    try {
      const { s, count } = await libraryServer(), a = await libraryDevice(s);
      a.files.set("Book.pdf", bytes("pdf"));
      a.files.set("Book.epub", bytes("epub"));
      await a.sync();
      const d = await desktop(s, root, platform);
      await fs.writeFile(join(root, "README.md"), "initial");
      const { pending } = await d.run(false, true);
      for (const ext of ["pdf", "epub"]) {
        const name = "Book." + ext, file = join(root, name);
        if (platform === "manual") {
          await expect(fs.stat(file)).rejects.toThrow();
          const stage = pending.find(m => m.endsWith(": " + name))!.split(" ")[1]!;
          await fs.rename(join(root, stage), file);
        }
        expect(await fs.readFile(file, "utf8")).toBe(ext);
        expect((await fs.stat(file)).nlink).toBe(1);
      }
      const head = s.head;
      expect((await d.run(false, true)).pending).toEqual([]);
      expect(s.head).toBe(head);
      expect(count()).toBe(2);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30000);

test.skipIf(process.platform !== "linux")("Linux rejects corrupt books and occupied destinations before publication", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "books-"));
  try {
    const { vault } = await desktop(await server(), root, "linux");
    const file = join(root, "test.pdf");
    const race = vi.fn(async () => fs.writeFile(file, "owner"));
    for (const value of ["bad", "pdf"]) {
      await expect(vault.publishBook("test.pdf", 3, digest(bytes("pdf")),
        append => append(bytes(value).slice().buffer), race)).rejects.toThrow();
    }
    expect(race).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(file, "utf8")).toBe("owner");
    expect(await fs.readdir(root)).toEqual(["test.pdf"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("Linux links no book when the run is cancelled during its last flush, and drops the intent", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "book-cancelled-"));
  try {
    const { s } = await libraryServer(), a = await libraryDevice(s);
    a.files.set("Book.pdf", bytes("verified"));
    await a.sync();
    const d = await desktop(s, root, "linux");
    await fs.writeFile(join(root, "README.md"), "initial");
    const probe = await fs.open(join(root, "README.md"));
    const proto = Object.getPrototypeOf(probe) as typeof probe, sync = proto.sync;
    await probe.close();
    let recorded = false, cancelled = false;
    const save = Journal.prototype.save;
    const saves = vi.spyOn(Journal.prototype, "save").mockImplementation(async function (this: Journal, state) {
      await save.call(this, state);
      recorded ||= Boolean(state.libraryWrites?.length);
    });
    const flushes = vi.spyOn(proto, "sync").mockImplementation(async function (this: typeof probe) {
      await sync.call(this);
      if (recorded) cancelled = true;
    });
    try { await d.run(false, true, { cancelled: () => cancelled }); }
    finally { saves.mockRestore(); flushes.mockRestore(); }
    expect(cancelled).toBe(true);
    expect(await fs.readdir(root)).toEqual(["README.md"]);
    const state = await new Journal(connection(d.app)!).load();
    expect(state.libraryWrites ?? []).toEqual([]);
    expect(state.libraryProtected ?? []).toEqual([]);
    await d.run(false, true);
    expect(await fs.readFile(join(root, "Book.pdf"), "utf8")).toBe("verified");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "linux")("a link cancelled after a missing helper does not go on to the next one", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "link-cancelled-"));
  try {
    await fs.writeFile(join(root, "source"), "x");
    const file = await fs.open(join(root, "source"));
    let checks = 0;
    try {
      await expect(linkUnnamed(root, "book.pdf", file.fd, [["/nonexistent/gnuln", []], ["/usr/bin/touch", [join(root, "book.pdf")]]],
        () => { if (++checks === 2) throw new Error("cancelled"); })).rejects.toThrow("cancelled");
    } finally { await file.close(); }
    expect(checks).toBe(2);
    expect(await fs.readdir(root)).toEqual(["source"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(!["linux", "win32", "darwin"].includes(process.platform)).each(["before", "after"])(
  "desktop book recovery %s publication reuses the saved download", async boundary => {
    const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "book-recovery-"));
    try {
      const { s, count } = await libraryServer(), a = await libraryDevice(s);
      a.files.set("Book.pdf", bytes("verified"));
      await a.sync();
      const d = await desktop(s, root, process.platform);
      await fs.writeFile(join(root, "README.md"), "initial");
      const publish = d.vault.publishBook.bind(d.vault);
      const spy = vi.spyOn(d.vault, "publishBook").mockImplementationOnce(async (path, size, hash, transfer, prepare) => {
        await publish(path, size, hash, transfer, async () => {
          await prepare();
          if (boundary === "before") throw new Error("interrupted");
        });
        throw new Error("interrupted");
      });
      try { await expect(d.run(false, true)).rejects.toThrow(); }
      finally { spy.mockRestore(); }
      const file = join(root, "Book.pdf");
      if (boundary === "before") await expect(fs.stat(file)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await fs.readFile(file, "utf8")).toBe("verified");
      expect((await new Journal(connection(d.app)!).load()).libraryWrites).toEqual([["Book.pdf", digest(bytes("verified"))]]);
      const head = s.head;
      const clear = vi.spyOn(Chunks.prototype, "clear");
      try {
        expect((await d.run(false, true)).pending).toEqual([]);
        expect(clear).toHaveBeenCalledOnce();
      } finally { clear.mockRestore(); }
      expect(await fs.readFile(file, "utf8")).toBe("verified");
      expect((await new Journal(connection(d.app)!).load()).libraryWrites).toEqual([]);
      expect(s.head).toBe(head);
      expect(count()).toBe(1);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  }, 30000);

// Darwin zero-byte creation flushes the parent directory via POSIX open(root, "r"), which win32 rejects.
const recoveryPlatforms = process.platform === "win32" ? ["win32"] : ["darwin"];
if (process.platform === "linux") recoveryPlatforms.push("linux");
for (const platform of recoveryPlatforms) {
  const content = platform === "darwin" && process.platform !== "darwin" ? "" : "download";
  test.each(["before", "after", "occupied", "changed upstream"])(
    platform + " root note recovery on host filesystem (%s)", async mode => {
      const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "empty-note-"));
      try {
        const s = await server(), d = await desktop(s, root, platform);
        const path = "Empty.md", dest = join(root, path);
        await fs.writeFile(join(root, "README.md"), "initial");
        await s.put(path, content);
        const replace = d.vault.replace.bind(d.vault);
        const spy = vi.spyOn(d.vault, "replace").mockImplementationOnce(async (...args) => {
          if (mode === "after") await replace(...args);
          throw new Error("interrupted");
        });
        try { await expect(d.run()).rejects.toThrow("interrupted"); }
        finally { spy.mockRestore(); }
        if (mode === "occupied") await fs.writeFile(dest, "owner");
        if (mode === "changed upstream") await s.put(path, "new");
        const head = s.head;
        const result = await d.run();
        if (mode === "occupied" || mode === "changed upstream") {
          expect(result.approvals[0]?.direction).toBe("rollback");
          if (mode === "occupied") expect(await fs.readFile(dest, "utf8")).toBe("owner");
          else await expect(fs.stat(dest)).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          expect(result.status).toBe("synced");
          expect(await fs.readFile(dest, "utf8")).toBe(content);
          expect((await d.run()).status).toBe("synced");
          await fs.writeFile(dest, "editable", { flag: "r+" });
        }
        expect(s.head).toBe(head);
      } finally { await fs.rm(root, { recursive: true, force: true }); }
    }, 30000);
}

test.skipIf(process.platform !== "linux")("Linux desktop durableWrites clears rollback prompts after clean note and book writes", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "durable-"));
  try {
    const { s, count, index } = await libraryServer(), a = await libraryDevice(s);
    a.files.set("Book.pdf", bytes("verified"));
    await a.sync();
    const d = await desktop(s, root, "linux");
    expect(d.vault.durableWrites).toBe(true);
    expect((await d.run(false, true)).status).toBe("synced");
    expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("initial");
    expect(await fs.readFile(join(root, "Book.pdf"), "utf8")).toBe("verified");
    const journal = new Journal(connection(d.app)!);
    expect((await journal.load()).effects ?? []).toEqual([]);
    expect((await journal.load()).libraryProtected ?? []).toEqual([]);

    // Editing the pulled note and book afterward proceeds without rollback/review prompts.
    await fs.writeFile(join(root, "README.md"), "desktop edit");
    await fs.writeFile(join(root, "Book.pdf"), "book edit");
    const pending: string[] = [];
    let outcome!: Outcome;
    const review = vi.fn(async () => false);
    const remove = vi.fn(async () => true);
    await new Manual(d.app, s.http).run(d.vault, "fake", "Computer", r => { outcome = r; }, async () => false, {
      vault: d.vault, selection: { mode: "all", folders: [] },
      pending: m => pending.push(m), progress() {}, review, remove,
    });
    expect(outcome.status).toBe("synced");
    expect(outcome.approvals).toEqual([]);
    expect(s.read("README.md")).toBe("desktop edit");
    expect(review).not.toHaveBeenCalled();
    expect(pending).toEqual([]);
    expect(index()["Book.pdf"].sha256).toBe(digest(bytes("book edit")));
    expect(count()).toBe(2);

    // Deleting the synced note and book afterward proceeds without rollback/review prompts.
    await fs.unlink(join(root, "README.md"));
    await fs.unlink(join(root, "Book.pdf"));
    await new Manual(d.app, s.http).run(d.vault, "fake", "Computer", r => { outcome = r; }, async () => false, {
      vault: d.vault, selection: { mode: "all", folders: [] },
      pending: m => pending.push(m), progress() {}, review, remove,
    });
    expect(outcome.status).toBe("synced");
    expect(outcome.approvals).toEqual([]);
    expect(s.entries().some(e => e.path === "README.md")).toBe(false);
    expect(review).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith(["Book.pdf"]);
    expect(index()["Book.pdf"]).toBeUndefined();

    // An interrupted publishBook STILL retains libraryProtected and prompts on damage/missing.
    const b = await libraryDevice(s);
    b.files.set("Crash.pdf", bytes("complete"));
    await b.sync();
    const publishBook = d.vault.publishBook.bind(d.vault);
    const spy = vi.spyOn(d.vault, "publishBook").mockImplementationOnce(async (path, size, hash, transfer, beforeLink) => {
      await publishBook(path, size, hash, transfer, beforeLink);
      throw new Error("interrupted");
    });
    try { await expect(d.run(false, true)).rejects.toThrow("interrupted"); }
    finally { spy.mockRestore(); }
    expect((await journal.load()).libraryProtected).toContainEqual(["Crash.pdf", digest(bytes("complete"))]);
    await fs.writeFile(join(root, "Crash.pdf"), "corrupt");
    const afterCrash = await d.run(false, true);
    expect(afterCrash.pending.join()).toContain("incomplete download");
    expect(index()["Crash.pdf"].sha256).toBe(digest(bytes("complete")));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
}, 30000);

test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "root removeEmptyFolder removes only exact empty folders and handles races safely", async () => {
    const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "rmdir-"));
    const root = join(base, "vault"), outside = join(base, "outside");
    try {
      await fs.mkdir(root);
      await fs.mkdir(outside);
      const { host } = await device(await server());
      const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
        exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
      const vault = new Notes(desktopHost as unknown as Vault, fs, process.platform);

      if (process.platform === "linux") {
        await fs.mkdir(join(root, "CaseProbe"));
        const caseInsensitive = await fs.lstat(join(root, "caseprobe")).then(() => true, () => false);
        await fs.rmdir(join(root, "CaseProbe"));
        if (caseInsensitive) {
          await fs.mkdir(join(root, "empty"));
          await expect(vault.removeEmptyFolder("empty")).rejects.toThrow("could not be confirmed");
          expect((await fs.lstat(join(root, "empty"))).isDirectory()).toBe(true);
          return;
        }
      }

      // Empty root folder is removed cleanly.
      await fs.mkdir(join(root, "empty"));
      expect(await vault.removeEmptyFolder("empty")).toBe(true);
      await expect(fs.lstat(join(root, "empty"))).rejects.toMatchObject({ code: "ENOENT" });

      // Missing folder returns false.
      expect(await vault.removeEmptyFolder("missing")).toBe(false);

      // Non-empty folder with a regular file returns false without deleting.
      await fs.mkdir(join(root, "nonempty"));
      await fs.writeFile(join(root, "nonempty", "a.md"), "keep");
      expect(await vault.removeEmptyFolder("nonempty")).toBe(false);
      expect(await fs.readFile(join(root, "nonempty", "a.md"), "utf8")).toBe("keep");

      // Non-empty folder with only a hidden dotfile returns false without deleting.
      await fs.mkdir(join(root, "dotdir"));
      await fs.writeFile(join(root, "dotdir", ".hidden"), "secret");
      expect(await vault.removeEmptyFolder("dotdir")).toBe(false);
      expect(await fs.readFile(join(root, "dotdir", ".hidden"), "utf8")).toBe("secret");

      // Regular file returns false without deleting.
      await fs.writeFile(join(root, "file.md"), "keep");
      expect(await vault.removeEmptyFolder("file.md")).toBe(false);
      expect(await fs.readFile(join(root, "file.md"), "utf8")).toBe("keep");

      // Symlink to an empty directory returns false; neither symlink nor target is deleted.
      await fs.symlink(outside, join(root, "dirlink"));
      expect(await vault.removeEmptyFolder("dirlink")).toBe(false);
      expect(await fs.readlink(join(root, "dirlink"))).toBe(outside);
      expect((await fs.lstat(outside)).isDirectory()).toBe(true);

      // Symlink to a file returns false without deleting.
      await fs.symlink(join(root, "file.md"), join(root, "filelink"));
      expect(await vault.removeEmptyFolder("filelink")).toBe(false);
      expect(await fs.readlink(join(root, "filelink"))).toBe(join(root, "file.md"));

      // Case-mismatched folder spelling returns false without deleting.
      await fs.mkdir(join(root, "CaseDir"));
      expect(await vault.removeEmptyFolder("casedir")).toBe(false);
      expect((await fs.lstat(join(root, "CaseDir"))).isDirectory()).toBe(true);

      // TOCTOU race: folder swapped to a symlink right before unlinkat returns false cleanly.
      await fs.mkdir(join(root, "raced"));
      const racingDisk = {
        ...fs,
        async open(path: string, flags: string | number, mode?: number) {
          if (path === root) {
            await fs.rmdir(join(root, "raced"));
            await fs.symlink(outside, join(root, "raced"));
          }
          return fs.open(path, flags, mode);
        },
      };
      const racingVault = new Notes(desktopHost as unknown as Vault, racingDisk, process.platform);
      expect(await racingVault.removeEmptyFolder("raced")).toBe(false);
      expect(await fs.readlink(join(root, "raced"))).toBe(outside);
      expect((await fs.lstat(outside)).isDirectory()).toBe(true);

      // TOCTOU race: folder populated right before unlinkat returns false cleanly.
      await fs.mkdir(join(root, "filled"));
      const fillingDisk = {
        ...fs,
        async open(path: string, flags: string | number, mode?: number) {
          if (path === root) await fs.writeFile(join(root, "filled", "new.md"), "owner");
          return fs.open(path, flags, mode);
        },
      };
      const fillingVault = new Notes(desktopHost as unknown as Vault, fillingDisk, process.platform);
      expect(await fillingVault.removeEmptyFolder("filled")).toBe(false);
      expect(await fs.readFile(join(root, "filled", "new.md"), "utf8")).toBe("owner");

      // TOCTOU race: case-only rename right before unlinkat returns false cleanly without deleting.
      await fs.mkdir(join(root, "Notes"));
      const renameDisk = {
        ...fs,
        async open(path: string, flags: string | number, mode?: number) {
          if (path === root) await fs.rename(join(root, "Notes"), join(root, "notes"));
          return fs.open(path, flags, mode);
        },
      };
      const renameVault = new Notes(desktopHost as unknown as Vault, renameDisk, process.platform);
      expect(await renameVault.removeEmptyFolder("Notes")).toBe(false);
      expect((await fs.lstat(join(root, "notes"))).isDirectory()).toBe(true);

      // F3 race: folder removed between readdir and lstat returns false instead of aborting.
      await fs.mkdir(join(root, "vanishing"));
      let removed = false;
      const vanishDisk = {
        ...fs,
        lstat: (async (path: string, options?: { bigint: true }) => {
          if (!removed && path === join(root, "vanishing")) {
            removed = true;
            await fs.rmdir(join(root, "vanishing"));
          }
          return options ? fs.lstat(path, options) : fs.lstat(path);
        }) as typeof fs.lstat,
      };
      const vanishVault = new Notes(desktopHost as unknown as Vault, vanishDisk, process.platform);
      expect(await vanishVault.removeEmptyFolder("vanishing")).toBe(false);
      expect(removed).toBe(true);

      // Symlinked vault root is refused before unlinkat.
      const symroot = join(base, "symroot");
      await fs.symlink(outside, symroot);
      await fs.mkdir(join(outside, "target"));
      const symHost = { ...desktopHost, adapter: { ...desktopHost.adapter, getFullPath: () => symroot } };
      const symVault = new Notes(symHost as unknown as Vault, fs, process.platform);
      await expect(symVault.removeEmptyFolder("target")).rejects.toThrow();
      expect((await fs.lstat(join(outside, "target"))).isDirectory()).toBe(true);

      // Nested paths are rejected on Linux, while hidden/unsafe paths and unsupported platforms are rejected everywhere.
      if (process.platform === "linux") await expect(vault.removeEmptyFolder("sub/empty")).rejects.toThrow();
      await expect(vault.removeEmptyFolder(".hidden")).rejects.toThrow();
      await expect(vault.removeEmptyFolder("../outside")).rejects.toThrow();
      const winVault = new Notes(desktopHost as unknown as Vault, fs, "win32");
      await expect(winVault.removeEmptyFolder("CaseDir")).rejects.toThrow();
      const manualVault = new Notes(desktopHost as unknown as Vault, fs, "manual");
      await expect(manualVault.removeEmptyFolder("CaseDir")).rejects.toThrow();
    } finally { await fs.rm(base, { recursive: true, force: true }); }
  });

test.skipIf(process.platform !== "linux")("Linux desktop F5 removes empty root folder automatically while file deletion stays pending", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "f5-root-"));
  try {
    const s = await server();
    await s.put("README.md", null);
    await s.put("Empty", "from remote");
    await fs.mkdir(join(root, "empty"));
    const d = await desktop(s, root, "linux");
    expect(d.vault.manualPull({ kind: "removeEmptyFolder", path: "empty", expected: null, bytes: null, after: [] })).toBe(false);
    expect(d.vault.manualPull({ kind: "removeEmptyFolder", path: "sub/empty", expected: null, bytes: null, after: [] })).toBe(true);
    expect(d.vault.manualPull({ kind: "replace", path: "note.md", expected: bytes("old"), bytes: null, after: [] })).toBe(true);
    expect(() => d.vault.preflight([{ kind: "removeEmptyFolder", path: "empty", expected: null, bytes: null, after: [] }])).not.toThrow();
    expect(() => d.vault.preflight([{ kind: "replace", path: "note.md", expected: bytes("old"), bytes: null, after: [] }]))
      .toThrow("Pending local removal");

    const outcome = await d.run();
    expect(outcome.status).toBe("synced");
    expect(await fs.readFile(join(root, "Empty"), "utf8")).toBe("from remote");
    expect(await fs.readdir(root)).toEqual(["Empty"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("native macOS root and nested removeEmptyFolder verifies exact casing on APFS", async () => {
  const base = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "mac-native-rmdir-"));
  const root = join(base, "vault"), outside = join(base, "outside");
  try {
    await fs.mkdir(root);
    await fs.mkdir(outside);
    const { host } = await device(await server());
    const desktopHost = { ...host, adapter: { ...host.adapter, getFullPath: () => root,
      exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false) } };
    const vault = new Notes(desktopHost as unknown as Vault, fs, "darwin");

    await fs.mkdir(join(root, "EmptyRoot"));
    expect(await vault.removeEmptyFolder("emptyroot")).toBe(false);
    expect((await fs.lstat(join(root, "EmptyRoot"))).isDirectory()).toBe(true);
    expect(await vault.removeEmptyFolder("EmptyRoot")).toBe(true);
    await expect(fs.lstat(join(root, "EmptyRoot"))).rejects.toMatchObject({ code: "ENOENT" });

    await fs.mkdir(join(root, "Parent/Sub"), { recursive: true });
    expect(await vault.removeEmptyFolder("parent/Sub")).toBe(false);
    expect(await vault.removeEmptyFolder("Parent/sub")).toBe(false);
    expect(await vault.removeEmptyFolder("Parent/Sub")).toBe(true);
    await expect(fs.lstat(join(root, "Parent/Sub"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await vault.removeEmptyFolder("Parent")).toBe(true);

    await fs.mkdir(join(root, "NonEmpty/Child"), { recursive: true });
    await fs.writeFile(join(root, "NonEmpty/Child/keep.md"), "keep");
    expect(await vault.removeEmptyFolder("NonEmpty/Child")).toBe(false);
    await fs.symlink(outside, join(root, "SymDir"));
    expect(await vault.removeEmptyFolder("SymDir")).toBe(false);
    expect((await fs.lstat(outside)).isDirectory()).toBe(true);
  } finally { await fs.rm(base, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "win32")("win32 native NTFS reconcile updates, merges, conflicts, deletes and removes empty folders", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "win-e2e-"));
  const bin1 = Uint8Array.of(0x00, 0xff, 0x1a, 0x0d, 0x0a);
  const bin2 = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe);
  const bom1 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v1\n"));
  const bom2 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes("bom v2\n"));
  try {
    const s = await server();
    await s.put("merge.md", "one\ntwo\nthree\n");
    await s.put("conflict.md", "base line\n");
    await putBytes(s, "Dir/Sub/bin.dat", bin1);
    await putBytes(s, "bom.md", bom1);
    await putBytes(s, "Nested/Sub/old.md", bytes("remove nested"));
    await putBytes(s, "old-root.md", bytes("remove root"));

    const d = await desktop(s, root, "win32");
    expect((await d.run()).status).toBe("synced");

    await s.put("README.md", "remote updated");
    await putBytes(s, "Dir/Sub/bin.dat", bin2);
    await putBytes(s, "bom.md", bom2);
    await fs.writeFile(join(root, "merge.md"), "local one\ntwo\nthree\n");
    await s.put("merge.md", "one\ntwo\nremote three\n");
    await fs.writeFile(join(root, "conflict.md"), "local conflict\n");
    await s.put("conflict.md", "remote conflict\n");
    await putBytes(s, "Nested/Sub/old.md", null);
    await putBytes(s, "Nested", bytes("file replacing nested empty dirs"));
    await putBytes(s, "old-root.md", null);
    await fs.mkdir(join(root, "EmptyRoot"));
    await putBytes(s, "emptyroot", bytes("file replacing root empty dir"));
    await fs.mkdir(join(root, "Dir", "EmptySub"));
    await putBytes(s, "Dir/emptysub", bytes("file replacing nested empty dir"));

    expect((await d.run(true)).status).toBe("synced");
    expect(await fs.readFile(join(root, "README.md"), "utf8")).toBe("remote updated");
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(bin2);
    expect(new Uint8Array(await fs.readFile(join(root, "bom.md")))).toEqual(bom2);
    expect(await fs.readFile(join(root, "merge.md"), "utf8")).toBe("local one\ntwo\nremote three\n");
    expect(await fs.readFile(join(root, "conflict.md"), "utf8")).toBe("remote conflict\n");
    const conflictFile = (await fs.readdir(root)).find(n => n.startsWith("conflict (conflict "));
    expect(conflictFile).toBeDefined();
    expect(await fs.readFile(join(root, conflictFile!), "utf8")).toBe("local conflict\n");
    expect((await fs.lstat(join(root, "Nested"))).isFile()).toBe(true);
    expect(await fs.readFile(join(root, "Nested"), "utf8")).toBe("file replacing nested empty dirs");
    await expect(fs.lstat(join(root, "old-root.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(join(root, "emptyroot"), "utf8")).toBe("file replacing root empty dir");
    const rootEntries = await fs.readdir(root);
    expect(rootEntries).toContain("emptyroot");
    expect(rootEntries).not.toContain("EmptyRoot");
    expect(await fs.readFile(join(root, "Dir", "emptysub"), "utf8")).toBe("file replacing nested empty dir");
    const dirEntries = await fs.readdir(join(root, "Dir"));
    expect(dirEntries).toContain("emptysub");
    expect(dirEntries).not.toContain("EmptySub");
    expect((await fs.readdir(root)).filter(n => n.endsWith(".part"))).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}, 60000);
