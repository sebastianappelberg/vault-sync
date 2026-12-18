import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test, vi } from "vitest";
import { digest } from "../src/library/assets";
import { sendVerified } from "../src/sync/publication";
import { publishWindows, script as windowsScript, windowsPath, windowsRoot } from "../src/sync/windows";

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

test("windowsRoot validates local drive subdirectories without traversal or drive roots", () => {
  for (const ok of ["C:\\vault", "C:\\vault\\", "c:/Users/Alice/Vault/", "C:\\a"]) {
    expect(windowsRoot(ok)).toBe(true);
  }
  for (const bad of [
    "C:\\",
    "C:\\\\",
    "C:/",
    "C:vault",
    "\\\\server\\share\\vault",
    "C:\\a\\..\\vault",
    "C:\\a\\.\\vault",
    "C:\\a\\\\vault",
    "C:\\\\vault",
  ]) {
    expect(windowsRoot(bad)).toBe(false);
  }
});

test("Windows script binds required kernel32 entrypoints and enforces handle-level volume and ancestor gate", () => {
  const bindings = [...windowsScript.matchAll(/^\s*Bind\s+(\w+)\s+(\S+)\s+@\(([^)]+)\)/gm)].map(match => ({
    name: match[1],
    result: match[2],
    params: match[3],
  }));
  expect(bindings).toEqual([
    { name: "CreateDirectoryW", result: "([bool])", params: "[string],[intptr]" },
    { name: "CreateFileW", result: "$handle", params: "[string],[uint32],[int],[intptr],[int],[int],[intptr]" },
    { name: "GetDriveTypeW", result: "([uint32])", params: "[string]" },
    { name: "GetFileInformationByHandleEx", result: "([bool])", params: "$handle,[int],[byte[]],[int]" },
    { name: "GetFinalPathNameByHandleW", result: "([uint32])", params: "$handle,[byte[]],[uint32],[uint32]" },
    { name: "GetVolumeInformationByHandleW", result: "([bool])", params: "$handle,[intptr],[uint32],[intptr],[intptr],[intptr],[byte[]],[uint32]" },
    { name: "SetFileInformationByHandle", result: "([bool])", params: "$handle,[int],[byte[]],[int]" },
  ]);
  expect(windowsScript).toContain("'kernel32.dll','Public,Static,PinvokeImpl','Standard',$result,$params,'Winapi','Unicode'");
  expect(windowsScript).toContain("$method.SetImplementationFlags('PreserveSig')");
  for (const forbidden of ["DriveInfo", "Add-Type", "Remove-Item", "DeleteFile"]) {
    expect(windowsScript).not.toContain(forbidden);
  }

  const rootGateStart = windowsScript.indexOf("if ($i -eq 0) {");
  const stageStart = windowsScript.indexOf("$stage = [IO.Path]::Combine");
  expect(rootGateStart).toBeGreaterThan(windowsScript.indexOf("CheckDir $lock"));
  expect(stageStart).toBeGreaterThan(rootGateStart);
  const rootGate = windowsScript.slice(rootGateStart, stageStart);
  const markers = [
    "$api::GetVolumeInformationByHandleW($lock,[intptr]::Zero,0,[intptr]::Zero,[intptr]::Zero,[intptr]::Zero,$fs,261)",
    "'NTFS'",
    "$rootGuid = FinalPath $lock 1",
    "$api::GetDriveTypeW($volRoot) -ne 3",
    "$rootDos = FinalPath $lock 0",
    "$api::CreateFileW($ancPath,0x80,7,[intptr]::Zero,3,0x02200000,[intptr]::Zero)",
    "CheckDir $anc",
    "$anc.Dispose()",
    "if (!$leaf -or $leaf.Contains('\\')) { exit 1 }",
  ];
  let cursor = -1;
  for (const marker of markers) {
    const pos = rootGate.indexOf(marker);
    expect(pos, marker).toBeGreaterThan(cursor);
    cursor = pos;
  }
});

test("Windows script regexes and F2 handle gate accept normal paths and reject mount points, junctions, shares and subst", () => {
  const rootMatch = windowsScript.match(/\$root -match '([^']+)'/);
  const guidMatch = windowsScript.match(/\$rootGuid -match '([^']+)'/);
  expect(rootMatch).not.toBeNull();
  expect(guidMatch).not.toBeNull();
  const rootPattern = new RegExp(rootMatch![1]!);
  const guidPattern = new RegExp(guidMatch![1]!);

  expect(rootPattern.test("C:\\Vault")).toBe(true);
  expect(rootPattern.test("d:\\a\\b")).toBe(true);
  expect(rootPattern.test("\\\\server\\share\\Vault")).toBe(false);
  expect(rootPattern.test("C:Vault")).toBe(false);

  const sampleGuid = "\\\\?\\Volume{01234567-89ab-cdef-0123-456789ABCDEF}\\";
  expect((sampleGuid + "Vault").match(guidPattern)?.[1]).toBe(sampleGuid);
  expect("\\\\?\\UNC\\server\\share\\Vault".match(guidPattern)).toBeNull();
  expect("\\\\?\\C:\\Vault".match(guidPattern)).toBeNull();
  expect("\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}".match(guidPattern)).toBeNull();
  expect("\\\\?\\Volume{not-a-guid}\\Vault".match(guidPattern)).toBeNull();

  interface HandleNode {
    attr: number;
    fs?: string;
    driveType?: number;
    guidPath?: string;
    dosPath?: string;
  }
  const volC = "\\\\?\\Volume{11111111-1111-1111-1111-111111111111}\\";
  const volOther = "\\\\?\\Volume{22222222-2222-2222-2222-222222222222}\\";

  function runF2Gate(inputRoot: string, nodes: Record<string, HandleNode>): boolean {
    const trimmed = inputRoot.replace(/\//g, "\\").replace(/\\+$/, "");
    if (trimmed.length <= 3 || !rootPattern.test(trimmed)) return false;
    const rootParts = trimmed.split("\\");
    if (rootParts.length < 2) return false;
    for (let a = 1; a < rootParts.length; a++) {
      if (!rootParts[a] || rootParts[a] === "." || rootParts[a] === "..") return false;
    }
    const lock = nodes[trimmed];
    if (!lock || (lock.attr & 0x410) !== 16) return false;
    if (lock.fs !== "NTFS") return false;

    const finalPath = (node: HandleNode, flags: number): string | null => {
      const value = flags === 1 ? node.guidPath : node.dosPath;
      if (!value || value.length > 65535) return null;
      let cap = 512;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (value.length < cap) return value;
        cap = value.length + 1;
      }
      return null;
    };

    const rootGuid = finalPath(lock, 1);
    const volMatch = rootGuid?.match(guidPattern);
    if (!rootGuid || !volMatch) return false;
    const volRoot = volMatch[1]!;
    if (nodes[volRoot]?.driveType !== 3) return false;

    const rootDos = finalPath(lock, 0);
    if (!rootDos || !rootDos.toLowerCase().startsWith(("\\\\?\\" + trimmed.slice(0, 3)).toLowerCase())) return false;

    let prevPrefix = "";
    let ancPath = rootParts[0]! + "\\";
    for (let a = 0; a < rootParts.length - 1; a++) {
      if (a > 0) ancPath = a === 1 ? ancPath + rootParts[1]! : ancPath + "\\" + rootParts[a]!;
      const anc = nodes[ancPath];
      if (!anc || (anc.attr & 0x410) !== 16) return false;
      const ancGuid = finalPath(anc, 1);
      if (!ancGuid) return false;
      if (a === 0) {
        if (ancGuid !== volRoot) return false;
        prevPrefix = ancGuid;
      } else {
        if (ancGuid.endsWith("\\") || !ancGuid.startsWith(prevPrefix)) return false;
        const step = ancGuid.slice(prevPrefix.length);
        if (!step || step.includes("\\")) return false;
        prevPrefix = ancGuid + "\\";
      }
      if (!rootGuid.startsWith(prevPrefix)) return false;
    }
    const leaf = rootGuid.slice(prevPrefix.length);
    return Boolean(leaf) && !leaf.includes("\\");
  }

  const longDir = "A".repeat(520);
  const cases: Array<[string, string, Record<string, HandleNode>, boolean]> = [
    ["ok", "C:\\Users\\Alice\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\Users": { attr: 16, guidPath: `${volC}Users` },
      "C:\\Users\\Alice": { attr: 16, guidPath: `${volC}Users\\Alice` },
      "C:\\Users\\Alice\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}Users\\Alice\\Vault`, dosPath: "\\\\?\\C:\\Users\\Alice\\Vault" },
    }, true],
    ["short ancestor", "C:\\Users\\RUNNER~1\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\Users": { attr: 16, guidPath: `${volC}Users` },
      "C:\\Users\\RUNNER~1": { attr: 16, guidPath: `${volC}Users\\runneradmin` },
      "C:\\Users\\RUNNER~1\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}Users\\runneradmin\\Vault`, dosPath: "\\\\?\\C:\\Users\\runneradmin\\Vault" },
    }, true],
    ["lowercase drive", "c:/Users/Alice/Vault/", {
      [volC]: { driveType: 3, attr: 16 },
      "c:\\": { attr: 16, guidPath: volC },
      "c:\\Users": { attr: 16, guidPath: `${volC}Users` },
      "c:\\Users\\Alice": { attr: 16, guidPath: `${volC}Users\\Alice` },
      "c:\\Users\\Alice\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}Users\\Alice\\Vault`, dosPath: "\\\\?\\C:\\Users\\Alice\\Vault" },
    }, true],
    ["long path resize", `C:\\${longDir}\\Vault`, {
      [volC]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      [`C:\\${longDir}`]: { attr: 16, guidPath: `${volC}${longDir}` },
      [`C:\\${longDir}\\Vault`]: { attr: 16, fs: "NTFS", guidPath: `${volC}${longDir}\\Vault`, dosPath: `\\\\?\\C:\\${longDir}\\Vault` },
    }, true],
    ["mount removable fat32", "C:\\Mounts\\USB\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      [volOther]: { driveType: 2, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\Mounts": { attr: 16, guidPath: `${volC}Mounts` },
      "C:\\Mounts\\USB": { attr: 0x410, guidPath: volOther },
      "C:\\Mounts\\USB\\Vault": { attr: 16, fs: "FAT32", guidPath: `${volOther}Vault`, dosPath: "\\\\?\\C:\\Mounts\\USB\\Vault" },
    }, false],
    ["mount removable ntfs", "C:\\Mounts\\USB\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      [volOther]: { driveType: 2, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\Mounts": { attr: 16, guidPath: `${volC}Mounts` },
      "C:\\Mounts\\USB": { attr: 0x410, guidPath: volOther },
      "C:\\Mounts\\USB\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volOther}Vault`, dosPath: "\\\\?\\C:\\Mounts\\USB\\Vault" },
    }, false],
    ["mount fixed ntfs", "C:\\Mounts\\Drive2\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      [volOther]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\Mounts": { attr: 16, guidPath: `${volC}Mounts` },
      "C:\\Mounts\\Drive2": { attr: 0x410, guidPath: volOther },
      "C:\\Mounts\\Drive2\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volOther}Vault`, dosPath: "\\\\?\\C:\\Mounts\\Drive2\\Vault" },
    }, false],
    ["junction above same volume", "C:\\Links\\LinkToReal\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\Links": { attr: 16, guidPath: `${volC}Links` },
      "C:\\Links\\LinkToReal": { attr: 0x410, guidPath: `${volC}Real` },
      "C:\\Links\\LinkToReal\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}Real\\Vault`, dosPath: "\\\\?\\C:\\Real\\Vault" },
    }, false],
    ["junction above swapped back", "C:\\Links\\Swap\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\Links": { attr: 16, guidPath: `${volC}Links` },
      "C:\\Links\\Swap": { attr: 16, guidPath: `${volC}Links\\Swap` },
      "C:\\Links\\Swap\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}Elsewhere\\Vault`, dosPath: "\\\\?\\C:\\Links\\Swap\\Vault" },
    }, false],
    ["cloud reparse ancestor", "C:\\Users\\Alice\\OneDrive\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\Users": { attr: 16, guidPath: `${volC}Users` },
      "C:\\Users\\Alice": { attr: 16, guidPath: `${volC}Users\\Alice` },
      "C:\\Users\\Alice\\OneDrive": { attr: 0x410, guidPath: `${volC}Users\\Alice\\OneDrive` },
      "C:\\Users\\Alice\\OneDrive\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}Users\\Alice\\OneDrive\\Vault`, dosPath: "\\\\?\\C:\\Users\\Alice\\OneDrive\\Vault" },
    }, false],
    ["network share", "Z:\\Vault", {
      "Z:\\": { attr: 16, guidPath: "\\\\?\\UNC\\server\\share" },
      "Z:\\Vault": { attr: 16, fs: "NTFS", guidPath: "\\\\?\\UNC\\server\\share\\Vault", dosPath: "\\\\?\\UNC\\server\\share\\Vault" },
    }, false],
    ["subst drive", "X:\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      "X:\\": { attr: 16, guidPath: `${volC}Real` },
      "X:\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}Real\\Vault`, dosPath: "\\\\?\\C:\\Real\\Vault" },
    }, false],
    ["subst same path", "X:\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      "X:\\": { attr: 16, guidPath: volC },
      "X:\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}Vault`, dosPath: "\\\\?\\C:\\Vault" },
    }, false],
    ["root reparse", "C:\\RootLink", {
      [volC]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\RootLink": { attr: 0x410, fs: "NTFS", guidPath: `${volC}Real`, dosPath: "\\\\?\\C:\\Real" },
    }, false],
    ["deep mismatch", "C:\\A\\Vault", {
      [volC]: { driveType: 3, attr: 16 },
      "C:\\": { attr: 16, guidPath: volC },
      "C:\\A": { attr: 16, guidPath: `${volC}A` },
      "C:\\A\\Vault": { attr: 16, fs: "NTFS", guidPath: `${volC}A\\Sub\\Vault`, dosPath: "\\\\?\\C:\\A\\Sub\\Vault" },
    }, false],
  ];
  for (const [label, root, nodes, expected] of cases) {
    expect(runF2Gate(root, nodes), label).toBe(expected);
  }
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
    const normalizedRoot = root.replace(/^[A-Z]/, c => c.toLowerCase()).replace(/\\/g, "/");
    await publishWindows(normalizedRoot, "normalized-root.md", data.length, hash, append => append(data.buffer), async () => {});
    expect(new Uint8Array(await fs.readFile(join(root, "normalized-root.md")))).toEqual(data);
    const rootLink = join(base, "root-link");
    await fs.symlink(root, rootLink, "junction");
    await expect(publishWindows(rootLink, "at-root-link.md", data.length, hash, append => append(data.buffer), async () => {})).rejects.toThrow();
    await expect(fs.stat(join(root, "at-root-link.md"))).rejects.toMatchObject({ code: "ENOENT" });
    const realParent = join(base, "real-parent");
    const nestedVault = join(realParent, "vault");
    await fs.mkdir(nestedVault, { recursive: true });
    const mountAbove = join(base, "mount-above");
    await fs.symlink(realParent, mountAbove, "junction");
    await expect(publishWindows(join(mountAbove, "vault"), "above-link.md", data.length, hash, append => append(data.buffer), async () => {})).rejects.toThrow();
    await expect(fs.stat(join(nestedVault, "above-link.md"))).rejects.toMatchObject({ code: "ENOENT" });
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
