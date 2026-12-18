import { spawn } from "node:child_process";
import { sendVerified } from "../src/sync/publication";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import * as macDirectory from "../src/sync/macDirectory";
import { macProducerScript, publishMac } from "../src/sync/mac";
import { disposableMacVault, runMacTrial, syntheticTransfer, trialBooks, trialSize } from "../src/sync/macTrial";
import { digest } from "../src/library/assets";

const data = Uint8Array.from({ length: 131073 }, (_, i) => i % 256);
const stage = ".forge-1234.part";

// Execute the actual bundled JXA against a simulated descriptor table.
// Deliberate ACL removal after the final check is a counterexample, not
// a supported case.
test.each(["ok", "move", "move then interrupt", "directory ACL", "file ACL", "no append flag", "linked", "mode", "wrong mode", "vault", "acl", "missing protection", "different protection", "lost protection", "volume", "short", "wrong", "abort", "occupied", "swap", "edit", "late edit"])(
  "Mac descriptor protocol %s", fault => {
    const source = Buffer.alloc(data.length);
    let offset = 0, input = 0, rounds = 0;
    const errno = [0], acks: number[] = [];
    const files = new Map<string, Buffer>();
    const dest = "My book.pdf";
    const header = Buffer.from(JSON.stringify([data.length, digest(data), encodeURIComponent(dest)]) + "\n");
    const bytes = Buffer.concat([header, data, fault === "abort" ? Buffer.alloc(0) : Buffer.of(1)]);
    let flags = 0, fileACL = "", attempted = false;
    const native = {
      fchflags(fd: number, value: number) {
        if (fd !== 5) return -1;
        if (fault !== "no append flag") flags = value;
        return 0;
      },
      __error: () => errno, access: () => fault === "vault" ? -1 : 0, fchdir: (fd: number) => fd === 3 || fd === 4 ? 0 : -1,
      fgetattrlist(fd: number, attrs: Buffer, result: Buffer) {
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
      acl_set_fd(fd: number, acl: string) {
        if (fd !== 5 || flags !== 0) return -1;
        fileACL = acl;
        return 0;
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
      openx_np(name: string, flags: number) {
        if (flags === 0xb0a && name === stage) { files.set(name, source); return 5; }
        if (name === stage && fault !== "acl") { errno[0] = 13; return -1; }
        return 6;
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
      fclonefileat(fd: number, dir: number, path: string, flags: number) {
        if (files.has(path)) { errno[0] = 17; return -1; }
        if (fault === "volume" || fd !== 5 || dir !== (path === dest ? 3 : 4) || flags !== 0) return -1;
        if (path === dest && fault === "late edit") source[0] = 7;
        files.set(path, Buffer.from(source));
        return 0;
      },
    };
    const hashes = new Map<Buffer, ReturnType<typeof createHash>>();
    const run = () => runInNewContext(macProducerScript + "\nrun(args)", {
      args: [stage, "sync"], Ref: () => [], $: native,
      ObjC: { bindFunction(name: string) { if (!(name in native)) throw Error(); } },
    });
    if (["ok", "move", "swap", "late edit"].includes(fault)) {
      run();
      expect(acks).toEqual([1, 2]);
      expect(rounds).toBe(2);
      expect(flags).toBe(0);
      expect(fileACL).toBe("write,append");
      expect(files.get(dest)!.equals(data)).toBe(fault !== "late edit");
      if (fault === "swap") expect(files.get(stage)!.toString()).toBe("decoy");
    } else {
      expect(run).toThrow();
      expect(files.get(dest)?.toString()).toBe(fault === "occupied" ? "owner" : undefined);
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
    const before = new Set(await fs.readdir(vault.root));
    let decoy = "";
    await put("Book.pdf", async () => {
      const name = (await fs.readdir(vault.root)).find(n => n.endsWith(".part") && !before.has(n))!;
      decoy = join(vault.root, name);
      await fs.rename(decoy, join(vault.root, "moved"));
      await fs.writeFile(decoy, "owner", { flag: "wx" });
    });
    expect(await fs.readFile(decoy, "utf8")).toBe("owner");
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
