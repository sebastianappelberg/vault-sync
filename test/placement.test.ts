import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test, vi } from "vitest";
import { digest } from "../src/library/assets";
import { sendVerified } from "../src/sync/publication";
import { publishWindows, script as windowsScript, windowsPath } from "../src/sync/windows";

const data = Uint8Array.of(0, 255, 26, 13, 10);
const hash = digest(data);

test.each(["ok", "short", "corrupt", "journal", "occupied", "missing", "partial", "readback", "bad ack", "closed"])("Windows publication gate %s", async mode => {
  const events = new EventEmitter();
  const output: number[] = [];
  const end = vi.fn((_commit?: Uint8Array) => events.emit("close", mode === "occupied" ? 1 : 0));
  const stdout = new EventEmitter();
  const child = Object.assign(events, { stdout, stdin: Object.assign(new EventEmitter(), {
    write(bytes: Uint8Array, callback: (error?: Error) => void) {
      output.push(...bytes);
      if (mode === "partial") return callback(new Error("broken pipe"));
      callback();
      if (output.length === data.length) {
        if (mode === "readback") events.emit("close", 1);
        else stdout.emit("data", Uint8Array.of(2));
      }
    }, end,
  }) });
  const prepare = vi.fn(async () => {
    expect(end).not.toHaveBeenCalled();
    if (mode === "closed") events.emit("close", 0);
    if (mode === "journal") throw new Error();
  });
  const run = sendVerified(child, data.length, hash, async append => {
    await append(data.slice(0, 2).buffer);
    if (mode !== "short") await append(mode === "corrupt" ? new ArrayBuffer(3) : data.slice(2).buffer);
  }, prepare);
  if (mode === "missing") events.emit("error", new Error("ENOENT"));
  else stdout.emit("data", Uint8Array.of(mode === "bad ack" ? 2 : 1));
  if (mode === "missing" || mode === "bad ack") expect(output).toEqual([]);
  if (mode === "ok") await run;
  else await expect(run).rejects.toThrow();
  if (!["ok", "journal", "occupied", "closed"].includes(mode)) expect(prepare).not.toHaveBeenCalled();
  if (mode === "ok" || mode === "occupied") {
    expect(output).toEqual([...data]);
    expect(end).toHaveBeenCalledWith(Uint8Array.of(1));
  } else expect(end).toHaveBeenCalledWith();
});

test("Windows script keeps directory locks share-read-only until rename handoff", () => {
  expect(windowsScript).toContain(
    "$lock = $api::CreateFileW($dir,2147483648,1,[intptr]::Zero,3,0x02200000,[intptr]::Zero)",
  );
  expect(windowsScript).toContain(
    "$h = $api::CreateFileW($stage,3221291008,0,[intptr]::Zero,1,128,[intptr]::Zero)",
  );
  const checkBody = windowsScript.match(/function CheckDir\(\$l\)\s*\{[\s\S]*?\n  \}/)?.[0] ?? "";
  expect(checkBody).toContain("$api::GetFileInformationByHandleEx($l,9,$tag,$tag.Length)");
  expect(checkBody).toContain("($attr -band 0x410) -ne 16");
  const stageIdx = windowsScript.indexOf("$h = $api::CreateFileW($stage,");
  const readyIdx = windowsScript.indexOf("$outputStream.WriteByte(1)");
  const commitIdx = windowsScript.indexOf("$inputStream.ReadByte() -ne 1");
  const pubLockLine = "$pubLock = $api::CreateFileW($dir,2147483648,3,[intptr]::Zero,3,0x02200000,[intptr]::Zero)";
  const pubLockIdx = windowsScript.indexOf(pubLockLine);
  const checkPubIdx = windowsScript.indexOf("CheckDir $pubLock");
  const disposeLockIdx = windowsScript.indexOf("$locks[-1].Dispose()");
  const renameIdx = windowsScript.indexOf("$api::SetFileInformationByHandle($h,3,$info,$info.Length)");
  const fileDisposeIdx = windowsScript.indexOf("$file.Dispose()");
  const keepAlivePubIdx = windowsScript.indexOf("[GC]::KeepAlive($pubLock)");
  expect(stageIdx).toBeGreaterThan(-1);
  expect(readyIdx).toBeGreaterThan(stageIdx);
  expect(commitIdx).toBeGreaterThan(readyIdx);
  expect(windowsScript.slice(0, commitIdx)).not.toMatch(/CreateFileW\([^,]+,[^,]+,3,/);
  expect(windowsScript.slice(stageIdx, readyIdx)).toContain("foreach ($l in $locks) { CheckDir $l }");
  expect(windowsScript.slice(commitIdx, pubLockIdx)).toContain("foreach ($l in $locks) { CheckDir $l }");
  expect(pubLockIdx).toBeGreaterThan(commitIdx);
  expect(checkPubIdx).toBeGreaterThan(pubLockIdx);
  expect(disposeLockIdx).toBeGreaterThan(checkPubIdx);
  expect(renameIdx).toBeGreaterThan(disposeLockIdx);
  expect(fileDisposeIdx).toBeGreaterThan(renameIdx);
  expect(keepAlivePubIdx).toBeGreaterThan(fileDisposeIdx);
});

test.skipIf(process.platform !== "win32")("native NTFS exclusive placement and junction refusal", async () => {
  expect(windowsPath("C:\\", "file.md")).toBe(false);
  const base = await fs.mkdtemp(join(tmpdir(), "forge-"));
  const root = join(base, "vault");
  await fs.mkdir(root);
  const put = (path: string, prepare = async () => {}) =>
    publishWindows(root, path, data.length, hash, append => append(data.buffer), prepare);
  try {
    for (const path of ["file.md", "A/B/$'é.pdf", "A/B/test.epub"]) {
      await put(path);
      expect(new Uint8Array(await fs.readFile(join(root, path)))).toEqual(data);
    }
    const dir = join(root, "A", "B");
    await put("A/B/locked.md", async () => {
      const stage = join(dir, (await fs.readdir(dir)).find(name => name.endsWith(".part"))!);
      await expect(fs.rename(dir, join(base, "moved"))).rejects.toThrow();
      await expect(fs.rename(join(root, "A"), join(base, "moved-a"))).rejects.toThrow();
      await expect(fs.rename(stage, join(root, "swapped"))).rejects.toThrow();
      await expect(fs.writeFile(stage, "edit")).rejects.toThrow();
    });
    expect(new Uint8Array(await fs.readFile(join(dir, "locked.md")))).toEqual(data);
    await expect(put("retry.md", async () => { throw new Error("journal failed"); })).rejects.toThrow();
    await expect(fs.stat(join(root, "retry.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const leftover = join(root, (await fs.readdir(root)).find(name => name.endsWith(".part"))!);
    await fs.writeFile(leftover, "owner");
    await put("retry.md");
    expect(await fs.readFile(leftover, "utf8")).toBe("owner");
    expect(new Uint8Array(await fs.readFile(join(root, "retry.md")))).toEqual(data);
    await expect(put("race.md", () => fs.writeFile(join(root, "race.md"), "owner"))).rejects.toThrow();
    expect(await fs.readFile(join(root, "race.md"), "utf8")).toBe("owner");
    await fs.symlink(base, join(root, "link"), "junction");
    await expect(put("link/outside.md")).rejects.toThrow();
    await expect(fs.stat(join(base, "outside.md"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await fs.rm(base, { recursive: true, force: true }); }
}, 60000);

test.skipIf(process.platform !== "darwin").each(["edit", "swap", "occupied", "read-only", "unlock"])(
  "native APFS fclonefileat with private stage and %s", async mode => {
  const root = await fs.mkdtemp(join(tmpdir(), "forge-"));
  const vault = join(root, "vault");
  await fs.mkdir(vault);
  const stage = join(root, "stage"), dest = join(vault, "note.md");
  const file = await fs.open(stage, "wx+", mode === "read-only" || mode === "unlock" ? 0o400 : 0o600);
  try {
    await file.writeFile("verified");
    await file.sync();
    if (mode === "swap") {
      await fs.rename(stage, join(root, "moved"));
      await fs.writeFile(stage, "substitute");
    } else if (mode === "edit") await fs.writeFile(stage, "owner edit");
    else if (mode === "occupied") await fs.writeFile(dest, "occupied");
    else if (mode === "unlock") {
      await fs.chmod(stage, 0o600);
      await fs.writeFile(stage, "owner edit");
      await fs.chmod(stage, 0o400);
    }
    const result = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", `
      ObjC.bindFunction("fclonefileat", ["int", ["int", "int", "char *", "unsigned int"]]);
      function run(argv) { return $.fclonefileat(3, -2, argv[0], 0); }
    `, dest], { stdio: ["ignore", "pipe", "pipe", file.fd] });
    expect(result.status, result.stderr.toString()).toBe(0);
    expect(result.stdout.toString().trim()).toBe(mode === "occupied" ? "-1" : "0");
    const expected = mode === "edit" || mode === "unlock" ? "owner edit" : mode === "occupied" ? "occupied" : "verified";
    expect(await fs.readFile(dest, "utf8")).toBe(expected);
    if (mode === "read-only" || mode === "unlock") expect((await fs.stat(dest)).mode & 0o222).toBe(0);
    if (mode === "swap") expect(await fs.readFile(stage, "utf8")).toBe("substitute");
  } finally { await file.close(); await fs.rm(root, { recursive: true, force: true }); }
}, 15000);

test.skipIf(process.platform === "win32")("a same-user writer survives unlink in a private directory", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "forge-"));
  const stage = join(root, "stage");
  const file = await fs.open(stage, "wx+", 0o600);
  try {
    // Interleave open between mkstemp and unlink, as in Darwin tmpfile().
    const writer = await fs.open(stage, "r+");
    try {
      await fs.unlink(stage);
      expect((await file.stat()).nlink).toBe(0);
      await file.writeFile(data);
      await file.sync();
      const read = async () => {
        const bytes = new Uint8Array(data.length);
        await file.read(bytes, 0, bytes.length, 0);
        return digest(bytes);
      };
      expect(await read()).toBe(hash);
      await writer.write("x", 0);
      expect(await read()).not.toBe(hash);
    } finally { await writer.close(); }
  } finally { await file.close(); await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("read-only creation leaves the producer writable and permits an owner unlock", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "forge-"));
  const stage = join(root, "stage");
  const producer = await fs.open(stage, "wx+", 0o400);
  try {
    await producer.writeFile("original");
    await producer.sync();
    if (process.getuid?.() !== 0) await expect(fs.open(stage, "r+")).rejects.toMatchObject({ code: "EACCES" });
    // One editor unlocks the file for a save and restores the permissions.
    await fs.chmod(stage, 0o600);
    const editor = await fs.open(stage, "r+");
    try {
      await fs.chmod(stage, 0o400);
      expect((await producer.stat()).mode & 0o777).toBe(0o400);
      const read = async () => {
        const buf = new Uint8Array(8);
        await producer.read(buf, 0, buf.length, 0);
        return new TextDecoder().decode(buf);
      };
      expect(await read()).toBe("original");
      await editor.write("modified", 0);
      expect((await producer.stat()).mode & 0o777).toBe(0o400);
      expect(await read()).toBe("modified");
    } finally { await editor.close(); }
  } finally { await producer.close(); await fs.rm(root, { recursive: true, force: true }); }
});
