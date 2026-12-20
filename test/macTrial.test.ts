import childProcess, { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { sendVerified } from "../src/sync/publication";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import * as macDirectory from "../src/sync/macDirectory";
import {
  createStderrPhaseTracker,
  macProducerScript,
  MacOccupiedError,
  produce,
  publishMac,
  validMacPath,
} from "../src/sync/mac";
import { disposableMacVault, runMacTrial, syntheticTransfer, trialBooks, trialSize } from "./macTrial";
import { digest } from "../src/library/assets";

const data = Uint8Array.from({ length: 131073 }, (_, i) => i % 256);
const stage = ".forge-1234.part";

const vaultPhys = "/private/tmp/vault-sim";
const tempPhys = "/private/tmp/forge-sync-sim";

function encodeCString(buf: Buffer, value: string) {
  buf.fill(0);
  const encoded = Buffer.from(value, "utf8");
  if (encoded.length >= buf.length) return -1;
  encoded.copy(buf, 0);
  return 0;
}

// One regular file with a single link, as ATTR_CMN_OBJTYPE reports it.
function regular(result: Buffer) {
  result.writeUInt32LE(12, 0);
  result.writeUInt32LE(1, 4);
  result.writeUInt32LE(1, 8);
  return 0;
}

// Execute the actual bundled JXA against a simulated descriptor table.
// Deliberate ACL removal after the final check is a counterexample, not
// a supported case.
test.each(["ok", "zero-byte", "move", "move then interrupt", "directory ACL", "file ACL", "no append flag", "linked", "mode", "wrong mode", "vault", "acl", "missing protection", "different protection", "lost protection", "volume", "short", "wrong", "abort", "occupied", "swap", "edit", "late edit", "reclaim-fail"])(
  "Mac descriptor protocol %s", fault => {
    const payload = fault === "zero-byte" ? new Uint8Array(0) : data;
    let source = Buffer.alloc(payload.length);
    let offset = 0, input = 0, rounds = 0, truncatedTo: number | null = null;
    const errno = [0], acks: number[] = [], phases: string[] = [];
    const files = new Map<string, Buffer>();
    const dest = "My book.pdf";
    const header = Buffer.from(JSON.stringify([
      payload.length, digest(payload), encodeURIComponent(dest),
      encodeURIComponent(vaultPhys), encodeURIComponent(tempPhys),
    ]) + "\n");
    const bytes = Buffer.concat([header, payload, fault === "abort" ? Buffer.alloc(0) : Buffer.of(1)]);
    let flags = 0, fileACL = "", attempted = false;
    const native = {
      fchflags(fd: number, value: number) {
        if (fd !== 5) return -1;
        if (fault !== "no append flag") flags = value;
        return 0;
      },
      ftruncate(fd: number, length: number) {
        if (fd !== 5 || fault === "reclaim-fail") { errno[0] = 13; return -1; }
        truncatedTo = length;
        source = source.subarray(0, length);
        return 0;
      },
      mkdirat: () => -1,
      renameatx_np: () => -1,
      __fcntl(fd: number, cmd: number, buf: Buffer) {
        if (cmd !== 50) return -1;
        if (fd === 3) return encodeCString(buf, vaultPhys);
        if (fd === 4) return encodeCString(buf, tempPhys);
        errno[0] = 9;
        return -1;
      },
      __error: () => errno, access: () => fault === "vault" ? -1 : 0, fchdir: (fd: number) => fd === 3 || fd === 4 ? 0 : -1,
      fgetattrlist(fd: number, attrs: Buffer, result: Buffer) {
        if (fd === 6 && attrs.readUInt32LE(4) === 8) return regular(result);
        if (fd !== 5 || attrs.readUInt32LE(4) !== 0x60000 || attrs.readUInt32LE(16) !== 1) return -1;
        result.writeUInt32LE(16);
        result.writeUInt32LE(flags, 8);
        result.writeUInt32LE(fault === "linked" && flags ? 2 : 1, 12);
        result.writeUInt32LE(fault === "wrong mode" ? 0o644 : 0o600, 4);
        return 0;
      },
      calloc: (length: number) => Buffer.alloc(length),
      filesec_init: () => ({}), acl_from_text: (text: string) => text.split("deny:")[1]!.trim(),
      acl_get_fd(fd: number) {
        if (fd === 4) return fault === "directory ACL" ? "write" : "delete";
        if (fd !== 5 || fault === "missing protection") return null;
        if (fault === "file ACL") return "write,append";
        if (fault === "different protection" || (rounds === 2 && fault === "lost protection")) return "write";
        return fileACL;
      },
      acl_copy_ext(out: Buffer, acl: string) {
        return String(out.write(acl));
      },
      filesec_set_property(_: unknown, key: number, value: string[]) {
        if (key === 5) fileACL = value[0]!;
        return 0;
      },
      filesec_get_property(_: unknown, key: number, buf: Buffer) {
        buf.writeUInt16LE(fault === "mode" ? 0 : 384); return 0;
      },
      openx_np(name: string, openFlags: number) {
        if ((openFlags & 0x20000000) !== 0 && (openFlags & 0x100) !== 0) { errno[0] = 22; return -1; }
        if (openFlags === 0xb0a && name === stage) { files.set(name, source); return 5; }
        if (name === stage && fault !== "acl") { errno[0] = 13; return -1; }
        if (openFlags === 0x20000006) return 6;
        return -1;
      },
      close: () => 0, fsync: () => 0,
      write(fd: number, buf: Buffer, count: number) {
        if (fd === 1) {
          acks.push(buf[0]!);
          if (buf[0] === 2) {
            if (fault === "occupied") files.set(dest, Buffer.from("owner"));
            if (fault === "swap") files.set(stage, Buffer.from("decoy"));
            if (fault === "edit") source[0] = 7;
          }
        } else {
          if (offset > 0 && !attempted && fault.startsWith("move")) {
            attempted = true;
            if (!fileACL.includes("delete") && !(flags & 4)) files.set("Moved.md", source);
            expect(flags).toBe(4);
            expect(fileACL).toBe("write,append,delete");
            if (fault === "move then interrupt") return -1;
          }
          if (fault === "short") return count - 1;
          offset += buf.copy(source, offset, 0, count);
          if (fault === "wrong") source[0] = 1;
        }
        return String(count);
      },
      read(_: number, buf: Buffer, count: number) {
        const n = bytes.copy(buf, 0, input, input + Math.min(count, 4097));
        input += n;
        return String(n);
      },
      pread(fd: number, buf: Buffer, count: number, pos: number) {
        return fd === 5 ? String(source.copy(buf, 0, pos, pos + count)) : "-1";
      },
      CC_SHA256_Init(ctx: Buffer) { hashes.set(ctx, createHash("sha256")); return 1; },
      CC_SHA256_Update(ctx: Buffer, buf: Buffer, n: number) { hashes.get(ctx)!.update(buf.subarray(0, n)); return 1; },
      CC_SHA256_Final(buf: Buffer, ctx: Buffer) { hashes.get(ctx)!.digest().copy(buf); rounds++; return 1; },
      fclonefileat(fd: number, dir: number, path: string, cloneFlags: number) {
        if (files.has(path)) { errno[0] = 17; return -1; }
        if (fault === "volume" || fd !== 5 || dir !== (path === dest ? 3 : 4) || cloneFlags !== 0) return -1;
        if (path === dest && fault === "late edit" && source.length > 0) source[0] = 7;
        files.set(path, Buffer.from(source));
        return 0;
      },
    };
    const hashes = new Map<Buffer, ReturnType<typeof createHash>>();
    const run = () => runInNewContext(macProducerScript + "\nrun(args)", {
      args: [stage, "sync"], Ref: () => [], $: native,
      console: { log: (msg: string) => phases.push(msg) },
      ObjC: { bindFunction(name: string) { if (!(name in native)) throw Error("missing " + name); } },
    });
    if (["ok", "zero-byte", "move", "swap", "late edit"].includes(fault)) {
      run();
      expect(acks).toEqual([1, 2]);
      expect(rounds).toBe(2);
      expect(flags).toBe(0);
      expect(fileACL).toBe("write,append,delete");
      expect(truncatedTo).toBe(0);
      expect(source.length).toBe(0);
      expect(files.get(dest)!.equals(payload)).toBe(fault !== "late edit");
      if (fault === "swap") expect(files.get(stage)!.toString()).toBe("decoy");
    } else {
      expect(run).toThrow();
      if (fault === "reclaim-fail") {
        expect(phases).toContain("forge-reclaim");
        expect(files.get(dest)!.equals(payload)).toBe(true);
      } else {
        expect(files.get(dest)?.toString()).toBe(fault === "occupied" ? "owner" : undefined);
      }
      if (fault === "occupied") expect(phases).toContain("forge-occupied");
      if (["short", "wrong", "mode", "acl", "volume"].includes(fault)) expect(acks).not.toContain(2);
      if (["directory ACL", "file ACL", "linked", "no append flag", "vault", "wrong mode", "missing protection", "different protection"].includes(fault)) expect(acks).toEqual([]);
      if (fault === "lost protection") expect(rounds).toBe(2);
    }
    if (fault.startsWith("move")) {
      expect(attempted).toBe(true);
      expect(files.has("Moved.md")).toBe(false);
      if (fault === "move then interrupt") expect(acks).toEqual([1]);
    }
  });

test.each([
  "existing-parents",
  "create-parents",
  "mkdir-eexist-race",
  "zero-byte",
  "utf8-path",
  "f20-case-mismatch",
  "symlink-open-eloop",
  "symlink-rename-eloop",
  "occupied-eexist",
  "moved-parent",
  "moved-temp",
  "post-rename-case-mismatch",
  "fd-cleanup",
])("Mac nested creation protocol %s", scenario => {
  expect(validMacPath("Dir/Sub/Note.md")).toBe(true);
  expect(validMacPath(".hidden/Note.md")).toBe(false);
  expect(validMacPath("Dir/.hidden.md")).toBe(false);
  expect(validMacPath("Dir//Note.md")).toBe(false);
  const dest = scenario === "utf8-path" ? "Dossier/café.md"
    : scenario === "zero-byte" ? "A/B/Empty.md"
      : "Notes/Sub/File.md";
  const payload = scenario === "zero-byte" ? new Uint8Array(0) : Buffer.from("nested payload");
  const header = Buffer.from(JSON.stringify([
    payload.length, digest(payload), encodeURIComponent(dest),
    encodeURIComponent(vaultPhys), encodeURIComponent(tempPhys),
  ]) + "\n");
  const bytes = Buffer.concat([header, payload, Buffer.of(1)]);
  let source = Buffer.alloc(payload.length);
  let input = 0, offset = 0, flags = 0, fileACL = "", nextFd = 10, cwdFd = 3;
  let truncatedTo: number | null = null, pubTruncatedTo: number | null = null;
  let pubOpened = false, pubClosed = false, publishedOpened = false, publishedClosed = false;
  let tempMoved = false, parentMoved = false;
  const errno = [0], phases: string[] = [];
  const dirFds = new Map<number, string>([[3, ""], [4, "@temp"]]);
  const openDirFds = new Set<number>();
  const closedDirFds = new Set<number>();
  const dirs = new Set<string>(scenario === "create-parents" || scenario === "mkdir-eexist-race" ? [""] : ["", "Notes", "Notes/Sub", "A", "A/B", "Dossier"]);
  const symlinks = new Set<string>(scenario === "symlink-open-eloop" ? ["Notes/Sub"] : []);
  const vaultFiles = new Map<string, Buffer>();
  const tempFiles = new Map<string, Buffer>();
  if (scenario === "occupied-eexist") vaultFiles.set(dest, Buffer.from("existing"));
  let fcloneCalls = 0;

  const fullPathFor = (fd: number) => {
    if (fd === 4) return tempMoved ? "/private/tmp/other-temp" : tempPhys;
    const rel = dirFds.get(fd);
    if (rel === undefined) return null;
    if (parentMoved && (rel === "Notes" || rel.startsWith("Notes/"))) return "/private/tmp/outside/" + rel;
    if (!rel) return vaultPhys;
    if (scenario === "f20-case-mismatch" && rel === "Notes/Sub") return vaultPhys + "/Notes/sub";
    return vaultPhys + "/" + rel;
  };

  const hashes = new Map<Buffer, ReturnType<typeof createHash>>();
  const native = {
    __error: () => errno,
    access: () => 0,
    fchdir: (fd: number) => { if (!dirFds.has(fd)) return -1; cwdFd = fd; return 0; },
    acl_from_text: (text: string) => text.split("deny:")[1]!.trim(),
    acl_get_fd: (fd: number) => fd === 4 ? "delete" : fd === 5 ? fileACL : null,
    acl_copy_ext: (out: Buffer, acl: string) => String(out.write(acl)),
    filesec_init: () => ({}),
    filesec_set_property: (_: unknown, key: number, value: string[]) => { if (key === 5) fileACL = value[0]!; return 0; },
    filesec_get_property: (_: unknown, _key: number, buf: Buffer) => { buf.writeUInt16LE(384); return 0; },
    calloc: (n: number) => Buffer.alloc(n),
    fgetattrlist(_fd: number, attrs: Buffer, result: Buffer) {
      if (attrs.readUInt32LE(4) === 8) return regular(result);
      result.writeUInt32LE(16);
      result.writeUInt32LE(flags, 8);
      result.writeUInt32LE(1, 12);
      result.writeUInt32LE(0o600, 4);
      return 0;
    },
    fchflags: (_fd: number, value: number) => { flags = value; return 0; },
    ftruncate: (fd: number, len: number) => {
      if (fd === 5) {
        truncatedTo = len;
        source = source.subarray(0, len);
        tempFiles.set(stage, source);
        return 0;
      }
      if (fd === 7) {
        pubTruncatedTo = len;
        const pubBuf = tempFiles.get(stage + ".pub");
        if (!pubBuf) { errno[0] = 9; return -1; }
        tempFiles.set(stage + ".pub", pubBuf.subarray(0, len));
        return 0;
      }
      return -1;
    },
    __fcntl(fd: number, cmd: number, buf: Buffer) {
      if (cmd !== 50) return -1;
      if (fd === 7) {
        return encodeCString(buf, (tempMoved ? "/private/tmp/other-temp" : tempPhys) + "/" + stage + ".pub");
      }
      if (fd === 8) {
        return encodeCString(buf, scenario === "post-rename-case-mismatch" ? vaultPhys + "/Notes/sub/File.md" : vaultPhys + "/" + dest);
      }
      const p = fullPathFor(fd);
      if (!p) { errno[0] = 9; return -1; }
      return encodeCString(buf, p);
    },
    openx_np(name: string, openFlags: number) {
      if ((openFlags & 0x20000000) !== 0 && (openFlags & 0x100) !== 0) { errno[0] = 22; return -1; }
      if (openFlags === 0xb0a && name === stage) { tempFiles.set(name, source); return 5; }
      if (openFlags === 0x20000006) {
        if (cwdFd === 4 && name === stage + ".pub") { pubOpened = true; return 7; }
        if (cwdFd !== 3 && cwdFd !== 4) { publishedOpened = true; return 8; }
        return 6;
      }
      if (openFlags === 0x20100000) {
        const base = dirFds.get(cwdFd)!;
        const rel = base ? base + "/" + name : name;
        if (symlinks.has(rel)) { errno[0] = 62; return -1; }
        if (!dirs.has(rel)) { errno[0] = 2; return -1; }
        const fd = nextFd++;
        dirFds.set(fd, rel);
        openDirFds.add(fd);
        return fd;
      }
      errno[0] = 13;
      return -1;
    },
    mkdirat(dirfd: number, name: string, mode: number) {
      if (mode !== 0o700) return -1;
      const base = dirFds.get(dirfd)!;
      const rel = base ? base + "/" + name : name;
      if (scenario === "mkdir-eexist-race" && rel === "Notes") {
        dirs.add(rel);
        errno[0] = 17;
        return -1;
      }
      if (dirs.has(rel)) { errno[0] = 17; return -1; }
      dirs.add(rel);
      return 0;
    },
    fclonefileat(fd: number, dir: number, leaf: string, cloneFlags: number) {
      if (fd !== 5 || dir !== 4 || cloneFlags !== 0) return -1;
      if (tempFiles.has(leaf)) { errno[0] = 17; return -1; }
      tempFiles.set(leaf, Buffer.from(source));
      fcloneCalls++;
      if (scenario === "moved-temp" && leaf === stage + ".pub") tempMoved = true;
      if (scenario === "moved-parent" && leaf === stage + ".pub") parentMoved = true;
      return 0;
    },
    renameatx_np(fromfd: number, from: string, tofd: number, to: string, renFlags: number) {
      if (fromfd !== 4 || tofd !== 3 || renFlags !== 0x14) { errno[0] = 22; return -1; }
      if (scenario === "symlink-rename-eloop") { errno[0] = 62; return -1; }
      if (vaultFiles.has(to)) { errno[0] = 17; return -1; }
      const dataBuf = tempFiles.get(from);
      if (!dataBuf) { errno[0] = 2; return -1; }
      vaultFiles.set(to, dataBuf);
      tempFiles.delete(from);
      return 0;
    },
    write(fd: number, buf: Buffer, count: number) {
      if (fd === 1) return String(count);
      offset += buf.copy(source, offset, 0, count);
      return String(count);
    },
    read(_: number, buf: Buffer, count: number) {
      const n = bytes.copy(buf, 0, input, input + Math.min(count, 4097));
      input += n;
      return String(n);
    },
    pread: (fd: number, buf: Buffer, count: number, pos: number) =>
      fd === 5 ? String(source.copy(buf, 0, pos, pos + count)) : "-1",
    fsync: () => 0,
    close(fd: number) {
      if (fd === 7) pubClosed = true;
      if (fd === 8) publishedClosed = true;
      if (openDirFds.has(fd)) closedDirFds.add(fd);
      return 0;
    },
    CC_SHA256_Init: (ctx: Buffer) => { hashes.set(ctx, createHash("sha256")); return 1; },
    CC_SHA256_Update: (ctx: Buffer, buf: Buffer, n: number) => { hashes.get(ctx)!.update(buf.subarray(0, n)); return 1; },
    CC_SHA256_Final: (buf: Buffer, ctx: Buffer) => { hashes.get(ctx)!.digest().copy(buf); return 1; },
  };

  const run = () => runInNewContext(macProducerScript + "\nrun(args)", {
    args: [stage, "sync"], Ref: () => [], $: native,
    console: { log: (msg: string) => phases.push(msg) },
    ObjC: { bindFunction(name: string) { if (!(name in native)) throw Error("missing " + name); } },
  });

  const shouldPass = ["existing-parents", "create-parents", "mkdir-eexist-race", "zero-byte", "utf8-path", "fd-cleanup"].includes(scenario);
  if (shouldPass) {
    run();
    expect(vaultFiles.get(dest)!.equals(payload)).toBe(true);
    expect(fileACL).toBe("write,append,delete");
    expect(truncatedTo).toBe(0);
    expect(source.length).toBe(0);
    expect(pubOpened).toBe(true);
    expect(pubClosed).toBe(true);
    expect(publishedOpened).toBe(true);
    expect(publishedClosed).toBe(true);
    expect(pubTruncatedTo).toBeNull();
    expect(tempFiles.has(stage + ".pub")).toBe(false);
    expect(dirs.has(dest.slice(0, dest.lastIndexOf("/")))).toBe(true);
    expect([...closedDirFds].sort()).toEqual([...openDirFds].sort());
    expect(openDirFds.size).toBe(dest.split("/").length - 1);
  } else {
    expect(run).toThrow();
    expect([...closedDirFds].sort()).toEqual([...openDirFds].sort());
    expect(truncatedTo).toBe(0);
    if (scenario === "occupied-eexist") {
      expect(phases).toContain("forge-occupied");
      expect(vaultFiles.get(dest)!.toString()).toBe("existing");
      expect(MacOccupiedError.prototype).toBeInstanceOf(Error);
    } else if (scenario === "post-rename-case-mismatch") {
      expect(pubTruncatedTo).toBeNull();
      expect(vaultFiles.get(dest)!.equals(payload)).toBe(true);
      expect(pubClosed).toBe(true);
      expect(publishedClosed).toBe(true);
    } else {
      expect(vaultFiles.has(dest)).toBe(false);
    }
    if (["occupied-eexist", "symlink-rename-eloop", "moved-parent", "moved-temp"].includes(scenario)) {
      expect(pubOpened).toBe(true);
      expect(pubClosed).toBe(true);
      expect(pubTruncatedTo).toBe(0);
      expect(tempFiles.get(stage + ".pub")?.length ?? 0).toBe(0);
    }
    if (scenario === "f20-case-mismatch" || scenario === "symlink-open-eloop") {
      // Only control clone ran; never cloned pubLeaf or renamed into vault.
      expect(fcloneCalls).toBe(1);
    }
  }
});

test.skipIf(process.platform !== "darwin")("native Mac blocks moving a streaming stage or its directory into the vault", async () => {
  const root = await fs.mkdtemp("/private/tmp/forge-move-test-");
  const create = vi.spyOn(macDirectory, "makeMacDirectory");
  try {
    await publishMac(root, "Book.pdf", data.length, digest(data), async append => {
      await append(data.slice(0, 65536).buffer);
      const temp = await create.mock.results[0]!.value;
      const name = (await fs.readdir(temp)).find(n => n.endsWith(".part"))!;
      const file = join(temp, name);
      await vi.waitFor(async () => expect((await fs.stat(file)).size).toBe(65536), { timeout: 5000 });
      const denied = { code: expect.stringMatching(/^(EACCES|EPERM)$/) };
      await expect(fs.rename(file, join(root, "Moved.md"))).rejects.toMatchObject(denied);
      await expect(fs.rename(temp, join(root, "Moved"))).rejects.toMatchObject(denied);
      await expect(fs.link(file, join(root, "Linked.md"))).rejects.toMatchObject(denied);
      expect(await fs.readdir(root)).toEqual([]);
      await append(data.slice(65536).buffer);
    }, async () => {});
    expect(await fs.readdir(root)).toEqual(["Book.pdf"]);
    expect((await fs.readFile(join(root, "Book.pdf"))).equals(data)).toBe(true);
  } finally { create.mockRestore(); }
}, 30000);

test.skipIf(process.platform !== "darwin")("native disposable journal abort, retry, substitution and occupied target", async () => {
  const vault = await disposableMacVault(process.env.FORGE_TRIAL_PARENT ?? "/private/tmp");
  try {
    console.log("Disposable trial", vault.root);
    const put = (name: string, prepare: () => Promise<void>) =>
      vault.publishBook(name, data.length, digest(data), append => append(data.buffer), prepare);
    await expect(put("Book.pdf", async () => { throw Error("stop"); })).rejects.toThrow("stop");
    expect(await vault.absent("Book.pdf")).toBe(true);
    const before = new Set(await fs.readdir(vault.staging));
    let stageFile = "";
    await put("Book.pdf", async () => {
      const name = (await fs.readdir(vault.staging)).find(n => n.endsWith(".part") && !before.has(n))!;
      stageFile = join(vault.staging, name);
      await expect(fs.rename(stageFile, join(vault.root, "moved"))).rejects.toMatchObject({
        code: expect.stringMatching(/^(EACCES|EPERM)$/),
      });
    });
    expect((await fs.stat(stageFile)).size).toBe(0);
    const path = join(vault.root, "Book.epub");
    await expect(put("Book.epub", () => fs.writeFile(path, "owner", { flag: "wx" }))).rejects.toThrow();
    expect(await fs.readFile(path, "utf8")).toBe("owner");
    expect(await vault.replace("New.md", null, data)).toBe(true);
    await fs.rename(vault.root, vault.root + "-moved");
    await fs.mkdir(vault.root, { mode: 0o700 });
    await expect(vault.replace("Another.md", null, data)).rejects.toThrow();
    expect(await fs.readdir(vault.root)).toEqual([]);
  } finally { await vault.close(); }
}, 60000);

test.skipIf(process.platform !== "darwin")("native Mac nested creation, zero-byte, F20 casing, symlink, occupied, and reclaim", async () => {
  const vault = await disposableMacVault(process.env.FORGE_TRIAL_PARENT ?? "/private/tmp");
  try {
    expect(vault.canPublish("Dir/Sub/Note.md")).toBe(true);
    expect(vault.canPublish("Dir/Sub/Book.pdf")).toBe(true);
    expect(await vault.replace("Dir/Sub/Note.md", null, data)).toBe(true);
    expect((await fs.readFile(join(vault.root, "Dir/Sub/Note.md"))).equals(data)).toBe(true);
    expect(await vault.replace("Dir/Sub/Empty.md", null, new Uint8Array(0))).toBe(true);
    expect((await fs.stat(join(vault.root, "Dir/Sub/Empty.md"))).size).toBe(0);

    // Nested PDF publication reclaims stage bytes to 0.
    const before = new Set(await fs.readdir(vault.staging));
    await vault.publishBook("Books/Nested.pdf", data.length, digest(data), append => append(data.buffer), async () => {});
    expect((await fs.readFile(join(vault.root, "Books/Nested.pdf"))).equals(data)).toBe(true);
    const stageName = (await fs.readdir(vault.staging)).find(n => n.endsWith(".part") && !n.endsWith(".control") && !n.endsWith(".pub") && !before.has(n));
    if (stageName) expect((await fs.stat(join(vault.staging, stageName))).size).toBe(0);

    // Occupied destination returns false from Notes.replace (CAS rescan).
    expect(await vault.replace("Dir/Sub/Note.md", null, Buffer.from("overwrite"))).toBe(false);
    expect((await fs.readFile(join(vault.root, "Dir/Sub/Note.md"))).equals(data)).toBe(true);

    // F20 case mismatch parent: Notes.absent() returns false, so Notes.replace returns false before invoking producer.
    await fs.mkdir(join(vault.root, "CaseParent"), { mode: 0o700 });
    const insensitive = await fs.lstat(join(vault.root, "caseparent")).then(() => true, () => false);
    if (insensitive) {
      expect(await vault.replace("caseparent/Wrong.md", null, data)).toBe(false);
      await expect(fs.lstat(join(vault.root, "CaseParent/Wrong.md"))).rejects.toMatchObject({ code: "ENOENT" });
    }

    // Symlinked subdir: Notes.absent() returns false, so Notes.replace returns false before invoking producer.
    const outside = await fs.mkdtemp("/private/tmp/forge-outside-");
    try {
      await fs.symlink(outside, join(vault.root, "SymDir"));
      expect(await vault.replace("SymDir/Escape.md", null, data)).toBe(false);
      expect(await fs.readdir(outside)).toEqual([]);

      // Directly exercise the native JXA producer refusal paths and verify .part / .part.pub byte reclamation.
      const checkRefusal = async (rel: string, expectedError?: new (...args: never[]) => Error) => {
        const create = vi.spyOn(macDirectory, "makeMacDirectory");
        try {
          const call = publishMac(vault.root, rel, data.length, digest(data), append => append(data.buffer), async () => {});
          if (expectedError) await expect(call).rejects.toBeInstanceOf(expectedError);
          else await expect(call).rejects.toThrow();
          const temp = await create.mock.results[0]!.value;
          const entries = (await fs.readdir(temp)).filter(n => n.endsWith(".part") || n.endsWith(".part.pub"));
          expect(entries.length).toBeGreaterThan(0);
          for (const entry of entries) expect((await fs.stat(join(temp, entry))).size).toBe(0);
        } finally { create.mockRestore(); }
      };

      await checkRefusal("Dir/Sub/Note.md", MacOccupiedError);
      expect((await fs.readFile(join(vault.root, "Dir/Sub/Note.md"))).equals(data)).toBe(true);

      if (insensitive) {
        await checkRefusal("caseparent/Wrong.md");
        await expect(fs.lstat(join(vault.root, "CaseParent/Wrong.md"))).rejects.toMatchObject({ code: "ENOENT" });
      }

      await checkRefusal("SymDir/Escape.md");
      expect(await fs.readdir(outside)).toEqual([]);
    } finally { await fs.rm(outside, { recursive: true, force: true }); }
  } finally { await vault.close(); }
}, 60000);

test.skipIf(process.platform !== "darwin")("native Mac placement trial passes on APFS", async () => {
  const report = await runMacTrial();
  expect(report, report).toMatch(/^PASS ·/);
}, 60000);

test.each(trialBooks)("synthetic %s streams one full range and a distinct tail", async (_, seed, expected) => {
  const sha = createHash("sha256");
  const sizes: number[] = [];
  await syntheticTransfer(seed)(async chunk => {
    sizes.push(chunk.byteLength);
    sha.update(new Uint8Array(chunk));
  });
  expect(sizes).toEqual([5242880, 517]);
  expect(sizes[0]! + sizes[1]!).toBe(trialSize);
  expect(sha.digest("hex")).toBe(expected);
});

// Real pipes and backpressure, with Node standing in for the native helper.
test.each(trialBooks)("stream %s through the shared publication gate", async (_, seed, expected) => {
  const child = spawn(process.execPath, ["-e", `
    const sha = require("node:crypto").createHash("sha256");
    let received = 0, committed = false;
    process.stdout.write(Buffer.of(1));
    process.stdin.on("data", chunk => {
      if (received === Number(process.argv[1])) {
        if (committed || chunk.length !== 1 || chunk[0] !== 1) process.exit(1);
        committed = true;
        return;
      }
      received += chunk.length;
      sha.update(chunk);
      if (received > Number(process.argv[1])) process.exit(1);
      if (received === Number(process.argv[1])) {
        if (sha.digest("hex") !== process.argv[2]) process.exit(1);
        process.stdout.write(Buffer.of(2));
      }
    });
    process.stdin.on("end", () => { if (!committed) process.exit(1); });
  `, String(trialSize), expected], { timeout: 10000 });
  let prepared = false;
  await sendVerified(child, trialSize, expected, syntheticTransfer(seed), async () => { prepared = true; });
  expect(prepared).toBe(true);
}, 15000);

test("F5 createStderrPhaseTracker buffers markers split across chunks and at EOF", () => {
  const seen: string[] = [];
  const tracker = createStderrPhaseTracker(phase => seen.push(phase));
  tracker.push(Buffer.from("for"));
  tracker.push(Buffer.from("ge-bind"));
  tracker.push(Buffer.from("ings\nforge-occ"));
  tracker.push(Buffer.from("upied"));
  expect(seen).toEqual(["bindings"]);
  tracker.flush();
  expect(seen).toEqual(["bindings", "occupied"]);

  // Multi-byte UTF-8 boundary noise plus trailing marker without newline.
  const utf8 = Buffer.from("noise € forge-done");
  const seen2: string[] = [];
  const tracker2 = createStderrPhaseTracker(phase => seen2.push(phase));
  tracker2.push(utf8.subarray(0, 7));
  tracker2.push(utf8.subarray(7, 14));
  tracker2.push(utf8.subarray(14));
  tracker2.flush();
  expect(seen2).toEqual(["done"]);
});

test("F5 produce() recognizes forge-occupied split across stderr data events", async () => {
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const emitter = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  let writeCount = 0;
  const stdin = Object.assign(new EventEmitter(), {
    write: (_data: Uint8Array, cb?: (err?: Error | null) => void) => {
      writeCount++;
      cb?.(null);
      if (writeCount === 1) queueMicrotask(() => stdout.emit("data", Buffer.of(1)));
      if (writeCount === 2) queueMicrotask(() => stdout.emit("data", Buffer.of(2)));
    },
    end: () => {
      stderr.emit("data", Buffer.from("forge-occ"));
      stderr.emit("data", Buffer.from("upied"));
      queueMicrotask(() => emitter.emit("close", 1));
    },
  });
  const fakeChild = Object.assign(emitter, { stdout, stderr, stdin });
  const spawnSpy = vi.spyOn(childProcess, "spawn").mockReturnValue(fakeChild as unknown as ReturnType<typeof childProcess.spawn>);
  try {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const fakeDir = { fd: 3, close: async () => {} } as unknown as Parameters<typeof produce>[0];
    const fakeTemp = { fd: 4, close: async () => {} } as unknown as Parameters<typeof produce>[1];
    await expect(
      produce(fakeDir, fakeTemp, async () => {}, "Note.md", 4, digest(Buffer.from("test")),
        async append => append(Buffer.from("test").buffer), async () => {}, vaultPhys, tempPhys),
    ).rejects.toBeInstanceOf(MacOccupiedError);
    expect(spawnSpy).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(process, "platform", origPlatform);
    spawnSpy.mockRestore();
  }
});
