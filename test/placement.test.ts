import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { expect, test, vi } from "vitest";
import { digest } from "../src/library/assets";
import { runVerifiedChild, sendVerified } from "../src/sync/publication";
import {
  deleteScript,
  deleteWindows,
  publishWindows,
  removeEmptyFolderWindows,
  replaceScript,
  replaceWindows,
  rmdirScript,
  runWindowsDelete,
  runWindowsRmdir,
  script as windowsScript,
  sendWindowsCas,
  windowsPath,
  windowsRoot,
} from "../src/sync/windows";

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
  const checkBody = windowsScript.match(/function CheckDir\(\$l\)\s*\{[\s\S]*?\n  \}/)?.[0] ?? "";
  expect(checkBody).toContain("$api::GetFileInformationByHandleEx($l,9,$tag,$tag.Length)");
  expect(checkBody).toContain("($attr -band 0x410) -ne 16");

  const stageHelper = windowsScript.match(/function WriteVerifiedStage\s*\{[\s\S]*?\n  \}/)?.[0] ?? "";
  expect(stageHelper).toContain(
    "$script:h = $api::CreateFileW($stage,3221291008,0,[intptr]::Zero,1,128,[intptr]::Zero)",
  );
  const stageCreateIdx = stageHelper.indexOf("$script:h = $api::CreateFileW($stage,");
  const stageReadyIdx = stageHelper.indexOf("$script:outputStream.WriteByte(1)");
  expect(stageCreateIdx).toBeGreaterThan(-1);
  expect(stageReadyIdx).toBeGreaterThan(stageCreateIdx);
  expect(stageHelper.slice(stageCreateIdx, stageReadyIdx)).toContain("foreach ($l in $locks) { CheckDir $l }");

  const handoffHelper = windowsScript.match(/function HandoffDirLock\s*\{[\s\S]*?\n  \}/)?.[0] ?? "";
  const checkBeforePubIdx = handoffHelper.indexOf("foreach ($l in $locks) { CheckDir $l }");
  const pubLockLine = "$script:pubLock = $api::CreateFileW($dir,2147483648,3,[intptr]::Zero,3,0x02200000,[intptr]::Zero)";
  const pubLockIdx = handoffHelper.indexOf(pubLockLine);
  const checkPubIdx = handoffHelper.indexOf("CheckDir $script:pubLock");
  const disposeLockIdx = handoffHelper.indexOf("$locks[-1].Dispose()");
  expect(checkBeforePubIdx).toBeGreaterThan(-1);
  expect(pubLockIdx).toBeGreaterThan(checkBeforePubIdx);
  expect(checkPubIdx).toBeGreaterThan(pubLockIdx);
  expect(disposeLockIdx).toBeGreaterThan(checkPubIdx);

  const renameHelper = windowsScript.match(/function RenameHandle\(\$targetHandle, \$destPath\)\s*\{[\s\S]*?\n  \}/)?.[0] ?? "";
  expect(renameHelper).toContain("$api::SetFileInformationByHandle($targetHandle,3,$info,$info.Length)");

  // Share mode 3 (read+write) must appear only once, inside HandoffDirLock.
  const share3Matches = [...windowsScript.matchAll(/CreateFileW\([^,]+,[^,]+,3,/g)];
  expect(share3Matches).toHaveLength(1);
  expect(handoffHelper).toMatch(/CreateFileW\([^,]+,[^,]+,3,/);

  const bodyStart = windowsScript.indexOf("\n  WriteVerifiedStage");
  const body = windowsScript.slice(bodyStart);
  const callStageIdx = body.indexOf("WriteVerifiedStage");
  const ack2Idx = body.indexOf("$outputStream.WriteByte(2)");
  const commitIdx = body.indexOf("$inputStream.ReadByte() -ne 1");
  const callHandoffIdx = body.indexOf("HandoffDirLock");
  const renameIdx = body.indexOf("RenameHandle $h $target");
  const boundaryIdx = body.indexOf("$cleanupStage = $false");
  const fileDisposeIdx = body.indexOf("$file.Dispose()");
  const keepAlivePubIdx = body.indexOf("[GC]::KeepAlive($pubLock)");
  expect(bodyStart).toBeGreaterThan(-1);
  expect(callStageIdx).toBeGreaterThan(-1);
  expect(ack2Idx).toBeGreaterThan(callStageIdx);
  expect(commitIdx).toBeGreaterThan(ack2Idx);
  expect(callHandoffIdx).toBeGreaterThan(commitIdx);
  expect(renameIdx).toBeGreaterThan(callHandoffIdx);
  expect(boundaryIdx).toBeGreaterThan(renameIdx);
  expect(fileDisposeIdx).toBeGreaterThan(boundaryIdx);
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
    { name: "FlushFileBuffers", result: "([bool])", params: "$handle" },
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
  const stageStart = windowsScript.indexOf("\n  WriteVerifiedStage");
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
    expect((await fs.readdir(root)).filter(name => name.endsWith(".part"))).toEqual([]);
    const leftover = join(root, ".forge-vault-sync-owner.part");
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

test("Windows scripts enforce handle-based cleanup, F2 gate, no dir creation, and two-step quarantine", () => {
  // publishWindows script cleans up stage via handle in catch only before rename succeeds.
  expect(windowsScript).toContain("$script:cleanupStage = $true");
  expect(windowsScript).toContain("$cleanupStage = $false");
  const pubCatch = windowsScript.slice(windowsScript.lastIndexOf("\n} catch {"));
  expect(pubCatch).toContain("MarkDelete $h");
  expect(pubCatch).toContain("$cleanupStage");
  expect(windowsScript.lastIndexOf("$cleanupStage = $false")).toBeGreaterThan(
    windowsScript.indexOf("RenameHandle $h $target"),
  );

  for (const [label, ps] of [
    ["publish", windowsScript],
    ["replace", replaceScript],
    ["delete", deleteScript],
    ["rmdir", rmdirScript],
  ] as const) {
    for (const forbidden of ["DriveInfo", "Add-Type", "Remove-Item", "DeleteFile"]) {
      expect(ps, `${label} must not contain ${forbidden}`).not.toContain(forbidden);
    }
    expect(ps, label).toContain("GetVolumeInformationByHandleW");
    expect(ps, label).toContain("'NTFS'");
    expect(ps, label).toContain("GetDriveTypeW($volRoot) -ne 3");
    expect(ps, label).toContain("FileDispositionInfoEx");
    expect(ps, label).toContain("SetFileInformationByHandle($targetHandle,21,$ex,4)");
    expect(ps, label).toContain("SetFileInformationByHandle($targetHandle,4,$basic,1)");
    expect(ps, label).toContain("function HandoffDirLock");
    expect(ps, label).toContain("CheckDir $script:pubLock");
    expect(ps, label).toContain("[GC]::KeepAlive($pubLock)");
    expect(ps, label).toContain("[GC]::KeepAlive($locks)");
    const handoffHelper = ps.match(/function HandoffDirLock\s*\{[\s\S]*?\n  \}/)?.[0] ?? "";
    expect([...ps.matchAll(/CreateFileW\([^,]+,[^,]+,3,/g)], label).toHaveLength(1);
    expect(handoffHelper, label).toMatch(/CreateFileW\([^,]+,[^,]+,3,/);
  }

  for (const [label, ps] of [
    ["replace", replaceScript],
    ["delete", deleteScript],
    ["rmdir", rmdirScript],
  ] as const) {
    expect(ps, `${label} must include HasExactName helper`).toContain("function HasExactName");
    expect(ps, `${label} must not create missing directories`).not.toContain("$api::CreateDirectoryW");
    expect(ps, `${label} must verify directory FinalPath spelling`).toContain("FinalPath $lock 1");
    expect(ps, `${label} must reject non-exact case`).toContain("[StringComparison]::Ordinal");
  }

  // Only include helpers each script actually uses.
  expect(deleteScript).not.toContain("function WriteVerifiedStage");
  expect(deleteScript).not.toContain("function RenameHandle");
  expect(rmdirScript).not.toContain("function WriteVerifiedStage");
  expect(rmdirScript).not.toContain("function RenameHandle");
  expect(rmdirScript).not.toContain("function OpenVerifiedTarget");

  for (const [label, ps] of [
    ["replace", replaceScript],
    ["delete", deleteScript],
  ] as const) {
    const openHelper = ps.match(/function OpenVerifiedTarget\(\$targetPath, \$leafName\)\s*\{[\s\S]*?\n  \}/)?.[0] ?? "";
    expect(openHelper, label).toContain("HasExactName $dir $leafName");
    expect(openHelper, label).toContain("2147549184,1,[intptr]::Zero,3,0x00200000");
    expect(openHelper, label).toContain("0x411");
    expect(openHelper, label).toContain("GetFileInformationByHandleEx($script:ht,1,$std,$std.Length)");
    expect(openHelper, label).toContain("FORGE_EXPECTED_SIZE");
    expect(openHelper, label).toContain("FORGE_EXPECTED_HASH");
    expect(openHelper, label).toContain("FinalPath $script:ht 1");
  }

  // replaceScript: dwShareMode = 1 for all locks/H_T until post-commit HandoffDirLock (dwShareMode = 3),
  // verifies 0x411 + FileStandardInfo + FinalPath + expected SHA-256, and flips $cleanupStage after Step 1.
  const repBody = replaceScript.slice(replaceScript.indexOf("\n  function CleanupAndExit"));
  const repHasExact = repBody.indexOf("HasExactName $dir $leafName");
  const repStage = repBody.indexOf("WriteVerifiedStage");
  const repOpenTarget = repBody.indexOf("OpenVerifiedTarget $target $leafName");
  const repAck2 = repBody.indexOf("$outputStream.WriteByte(2)");
  const repCommit = repBody.indexOf("$inputStream.ReadByte() -ne 1");
  const repHandoff = repBody.indexOf("HandoffDirLock");
  const repStep1 = repBody.indexOf("RenameHandle $ht $quarantine");
  const repBoundary = repBody.indexOf("$cleanupStage = $false");
  const repStep2 = repBody.indexOf("RenameHandle $h $target");
  const repStep3 = repBody.indexOf("MarkDelete $ht");
  expect(repHasExact).toBeGreaterThan(-1);
  expect(repStage).toBeGreaterThan(repHasExact);
  expect(repOpenTarget).toBeGreaterThan(repStage);
  expect(repAck2).toBeGreaterThan(repOpenTarget);
  expect(repCommit).toBeGreaterThan(repAck2);
  expect(repHandoff).toBeGreaterThan(repCommit);
  expect(repStep1).toBeGreaterThan(repHandoff);
  expect(repBoundary).toBeGreaterThan(repStep1);
  expect(repStep2).toBeGreaterThan(repBoundary);
  expect(repStep3).toBeGreaterThan(repStep2);
  expect(replaceScript).toContain("'.forge-vault-sync-old-'+[guid]::NewGuid().ToString()+'.part'");
  const repCatch = replaceScript.slice(replaceScript.lastIndexOf("\n} catch {"));
  expect(repCatch).toContain("MarkDelete $h");
  expect(repCatch).not.toContain("MarkDelete $ht");

  // deleteScript: handshake ack 2 before post-commit HandoffDirLock (dwShareMode = 3) and MarkDelete $ht.
  const delBody = deleteScript.slice(deleteScript.indexOf("\n  $leafName = $parts[-1]"));
  const delOpenTarget = delBody.indexOf("OpenVerifiedTarget $target $leafName");
  const delAck2 = delBody.indexOf("$outputStream.WriteByte(2)");
  const delCommit = delBody.indexOf("$inputStream.ReadByte() -ne 1");
  const delHandoff = delBody.indexOf("HandoffDirLock");
  const delMark = delBody.indexOf("MarkDelete $ht");
  expect(delOpenTarget).toBeGreaterThan(-1);
  expect(delAck2).toBeGreaterThan(delOpenTarget);
  expect(delCommit).toBeGreaterThan(delAck2);
  expect(delHandoff).toBeGreaterThan(delCommit);
  expect(delMark).toBeGreaterThan(delHandoff);

  // rmdirScript: opens with BACKUP_SEMANTICS | OPEN_REPARSE_POINT, verifies IsDir & FinalPath & emptiness, uses MarkDelete $hd.
  expect(rmdirScript).toContain("2147549184,1,[intptr]::Zero,3,0x02200000");
  expect(rmdirScript).toContain("IsDir $hd");
  expect(rmdirScript).toContain("FinalPath $hd 1");
  expect(rmdirScript).toContain("EnumerateFileSystemEntries($target)");
  expect(rmdirScript).toContain("MarkDelete $hd");
});

test("Windows scripts flush the folder after every name change and before success", () => {
  const order = (ps: string, ...markers: string[]) => {
    let at = ps.indexOf("\n  HandoffDirLock\n");
    expect(at).toBeGreaterThan(-1);
    for (const marker of markers) {
      const next = ps.indexOf(marker, at + 1);
      expect(next, marker).toBeGreaterThan(at);
      at = next;
    }
  };
  order(windowsScript, "RenameHandle $h $target", "$cleanupStage = $false", "FlushDir $dir",
    "$locks[$i].Dispose()", "FlushDir $up", "exit 0");
  // The displaced original stays until the new name is durable.
  order(replaceScript, "RenameHandle $h $target", "FlushDir $dir", "MarkDelete $ht", "exit 0");
  // The name goes when the marked handle closes.
  order(deleteScript, "MarkDelete $ht", "$tFile.Dispose()", "FlushDir $dir", "exit 0");
  order(rmdirScript, "MarkDelete $hd", "throw 'rmdir'", "$hd.Dispose()", "FlushDir $dir", "exit 0");
  for (const ps of [windowsScript, replaceScript, deleteScript, rmdirScript]) {
    expect(ps).toContain("$api::CreateFileW($path,1073741824,7,[intptr]::Zero,3,0x02200000,[intptr]::Zero)");
    expect(ps).toContain("if (!$api::FlushFileBuffers($flush)) { throw 'flushdir' }");
    // Windows limits a whole command line to 32,767 characters.
    expect(ps.length + ps.split('"').length).toBeLessThan(32_000);
  }
});

test("Windows scripts keep balanced syntax and safe PowerShell 5.1 helper scoping", () => {
  const countDelimiters = (source: string) => {
    let braces = 0, parens = 0, inSingleQuote = false, inComment = false;
    for (let i = 0; i < source.length; i++) {
      const ch = source[i]!;
      if (inComment) {
        if (ch === "\n") inComment = false;
        continue;
      }
      if (inSingleQuote) {
        if (ch === "'") {
          if (source[i + 1] === "'") i++;
          else inSingleQuote = false;
        }
        continue;
      }
      if (ch === "#") { inComment = true; continue; }
      if (ch === "'") { inSingleQuote = true; continue; }
      if (ch === "{") braces++;
      else if (ch === "}") { braces--; expect(braces).toBeGreaterThanOrEqual(0); }
      else if (ch === "(") parens++;
      else if (ch === ")") { parens--; expect(parens).toBeGreaterThanOrEqual(0); }
    }
    expect(inSingleQuote).toBe(false);
    expect(braces).toBe(0);
    expect(parens).toBe(0);
  };

  const trackedVars = ["h", "file", "cleanupStage", "ht", "tFile", "pubLock", "inputStream", "outputStream"];
  for (const [label, ps] of [
    ["publish", windowsScript],
    ["replace", replaceScript],
    ["delete", deleteScript],
    ["rmdir", rmdirScript],
  ] as const) {
    countDelimiters(ps);
    const hasExact = ps.match(/function HasExactName\([^)]*\)\s*\{[\s\S]*?\n  \}/)?.[0];
    if (hasExact) expect(hasExact, `${label} HasExactName must not shadow $Matches`).not.toMatch(/\$matches\b/i);
    for (const helperName of ["WriteVerifiedStage", "OpenVerifiedTarget", "HandoffDirLock"]) {
      const helper = ps.match(new RegExp(`function ${helperName}\\b[\\s\\S]*?\\n  \\}`))?.[0];
      if (!helper) continue;
      for (const name of trackedVars) {
        expect(helper, `${label} ${helperName} must use $script:${name} for assignment`).not.toMatch(
          new RegExp(`(^|[^:\\w])\\$${name}\\s*=`),
        );
      }
    }
  }
});

test.each([
  "ok",
  "cas-miss",
  "cas-miss-early",
  "prepare-exit-2",
  "post-commit-exit-1",
  "post-commit-exit-2",
  "short",
  "corrupt",
  "journal",
  "bad-ack",
  "missing",
  "partial",
  "readback-fail",
  "closed",
])("Windows CAS protocol gate %s", async mode => {
  const events = new EventEmitter();
  const output: number[] = [];
  const end = vi.fn((_commit?: Uint8Array) => {
    const code = mode === "post-commit-exit-1" ? 1 : mode === "post-commit-exit-2" ? 2 : 0;
    events.emit("close", code);
  });
  const stdout = new EventEmitter();
  const child = Object.assign(events, {
    stdout,
    stdin: Object.assign(new EventEmitter(), {
      write(bytes: Uint8Array, callback: (error?: Error) => void) {
        output.push(...bytes);
        if (mode === "partial") return callback(new Error("broken pipe"));
        callback();
        if (output.length === data.length) {
          if (mode === "cas-miss") events.emit("close", 2);
          else if (mode === "readback-fail") events.emit("close", 1);
          else stdout.emit("data", Uint8Array.of(2));
        }
      },
      end,
    }),
  });
  const prepare = vi.fn(async () => {
    expect(end).not.toHaveBeenCalled();
    if (mode === "closed") events.emit("close", 0);
    if (mode === "prepare-exit-2") events.emit("close", 2);
    if (mode === "journal") throw new Error("journal boom");
  });
  const run = sendWindowsCas(child, data.length, hash, async append => {
    await append(data.slice(0, 2).buffer);
    if (mode !== "short") await append(mode === "corrupt" ? new ArrayBuffer(3) : data.slice(2).buffer);
  }, prepare);
  if (mode === "missing") events.emit("error", new Error("ENOENT"));
  else if (mode === "cas-miss-early") events.emit("close", 2);
  else stdout.emit("data", Uint8Array.of(mode === "bad-ack" ? 2 : 1));

  if (mode === "ok") {
    expect(await run).toBe(true);
    expect(end).toHaveBeenCalledWith(Uint8Array.of(1));
  } else if (mode === "cas-miss" || mode === "cas-miss-early") {
    expect(await run).toBe(false);
    expect(prepare).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledWith();
  } else if (mode === "post-commit-exit-1" || mode === "post-commit-exit-2") {
    // Exit 2 after commit MUST throw rather than returning false!
    await expect(run).rejects.toThrow();
    expect(end).toHaveBeenCalledWith(Uint8Array.of(1));
  } else if (mode === "journal") {
    await expect(run).rejects.toThrow("journal boom");
    expect(end).toHaveBeenCalledWith();
  } else {
    await expect(run).rejects.toThrow();
    expect(end).toHaveBeenCalledWith();
  }
});

test.each(["ok", "cas-miss", "prepare-exit-2", "post-commit-exit-1", "post-commit-exit-2", "bad-ack", "journal", "error", "closed"])(
  "Windows delete protocol gate %s", async mode => {
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const end = vi.fn((_commit?: Uint8Array) => {
      const code = mode === "post-commit-exit-1" ? 1 : mode === "post-commit-exit-2" ? 2 : 0;
      events.emit("close", code);
    });
    const child = Object.assign(events, { stdout, stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end }) });
    const prepare = vi.fn(async () => {
      expect(end).not.toHaveBeenCalled();
      if (mode === "closed") events.emit("close", 0);
      if (mode === "prepare-exit-2") events.emit("close", 2);
      if (mode === "journal") throw new Error("journal boom");
    });
    const run = runWindowsDelete(child, prepare);
    if (mode === "error") events.emit("error", new Error("spawn"));
    else if (mode === "cas-miss") events.emit("close", 2);
    else stdout.emit("data", Uint8Array.of(mode === "bad-ack" ? 1 : 2));

    if (mode === "ok") {
      expect(await run).toBe(true);
      expect(end).toHaveBeenCalledWith(Uint8Array.of(1));
    } else if (mode === "cas-miss") {
      expect(await run).toBe(false);
      expect(prepare).not.toHaveBeenCalled();
    } else if (mode === "journal") {
      await expect(run).rejects.toThrow("journal boom");
      expect(end).toHaveBeenCalledWith();
    } else {
      await expect(run).rejects.toThrow();
      if (mode === "post-commit-exit-1" || mode === "post-commit-exit-2") expect(end).toHaveBeenCalledWith(Uint8Array.of(1));
      else expect(end).toHaveBeenCalledWith();
    }
  },
);

test.each([
  ["ok", 0, true],
  ["stale", 2, false],
  ["fail", 1, "reject"],
  ["error", null, "reject"],
] as const)("Windows rmdir protocol gate %s", async (_label, code, expected) => {
  const events = new EventEmitter();
  const run = runWindowsRmdir(events);
  if (code === null) events.emit("error", new Error("spawn"));
  else events.emit("close", code);
  if (expected === "reject") await expect(run).rejects.toThrow();
  else expect(await run).toBe(expected);
});

test("sendVerified writes header before ack 1 and payload, and rejects header write failure", async () => {
  const header = new TextEncoder().encode("hdr\n");
  for (const failHeader of [false, true]) {
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const output: number[] = [];
    const end = vi.fn((_commit?: Uint8Array) => events.emit("close", 0));
    const child = Object.assign(events, {
      stdout,
      stdin: Object.assign(new EventEmitter(), {
        write(bytes: Uint8Array, callback: (error?: Error) => void) {
          if (failHeader && output.length === 0) return callback(new Error("header failed"));
          output.push(...bytes);
          callback();
          if (output.length === header.length) stdout.emit("data", Uint8Array.of(1));
          else if (output.length === header.length + data.length) stdout.emit("data", Uint8Array.of(2));
        },
        end,
      }),
    });
    const transfer = vi.fn(async (append: (chunk: ArrayBuffer) => Promise<void>) => {
      await append(data.slice().buffer);
    });
    const prepare = vi.fn(async () => {});
    const run = sendVerified(child, data.length, hash, transfer, prepare, header);
    if (failHeader) {
      await expect(run).rejects.toThrow("header failed");
      expect(transfer).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
      expect(end).toHaveBeenCalledWith();
    } else {
      await run;
      expect(output).toEqual([...header, ...data]);
      expect(transfer).toHaveBeenCalledTimes(1);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(end).toHaveBeenCalledWith(Uint8Array.of(1));
    }
  }
});

test("sendVerified rejects exit code 2 instead of treating it as a CAS miss", async () => {
  const events = new EventEmitter();
  const stdout = new EventEmitter();
  const end = vi.fn(() => events.emit("close", 2));
  const child = Object.assign(events, {
    stdout,
    stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end }),
  });
  const run = sendVerified(child, data.length, hash, async () => {}, async () => {});
  events.emit("close", 2);
  await expect(run).rejects.toThrow();
  expect(end).toHaveBeenCalledWith();
});

test("sendWindowsCas compares SHA-256 hex case-insensitively", async () => {
  const runCase = async (expectedHash: string) => {
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const output: number[] = [];
    const end = vi.fn(() => events.emit("close", 0));
    const child = Object.assign(events, {
      stdout,
      stdin: Object.assign(new EventEmitter(), {
        write(bytes: Uint8Array, callback: (error?: Error) => void) {
          output.push(...bytes);
          callback();
          if (output.length === data.length) stdout.emit("data", Uint8Array.of(2));
        },
        end,
      }),
    });
    const promise = sendWindowsCas(child, data.length, expectedHash, async append => {
      await append(data.slice().buffer);
    }, async () => {});
    stdout.emit("data", Uint8Array.of(1));
    return promise;
  };
  expect(await runCase(hash.toUpperCase())).toBe(true);
  await expect(runCase("0".repeat(64).toUpperCase())).rejects.toThrow();
});

test("sendVerified rejects uppercase SHA-256 while sendWindowsCas accepts it", async () => {
  expect(hash).toMatch(/[a-f]/);
  const makeChild = () => {
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const output: number[] = [];
    const end = vi.fn(() => events.emit("close", 0));
    const child = Object.assign(events, {
      stdout,
      stdin: Object.assign(new EventEmitter(), {
        write(bytes: Uint8Array, callback: (error?: Error) => void) {
          output.push(...bytes);
          callback();
          if (output.length === data.length) stdout.emit("data", Uint8Array.of(2));
        },
        end,
      }),
    });
    return { child, stdout, end };
  };

  {
    const { child, stdout, end } = makeChild();
    const prepare = vi.fn(async () => {});
    const run = sendVerified(child, data.length, hash.toUpperCase(), async append => {
      await append(data.slice().buffer);
    }, prepare);
    stdout.emit("data", Uint8Array.of(1));
    await expect(run).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledWith();
  }

  {
    const { child, stdout, end } = makeChild();
    const prepare = vi.fn(async () => {});
    const run = sendWindowsCas(child, data.length, hash.toUpperCase(), async append => {
      await append(data.slice().buffer);
    }, prepare);
    stdout.emit("data", Uint8Array.of(1));
    expect(await run).toBe(true);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledWith(Uint8Array.of(1));
  }
});

test.each(["stdin", "stdout"] as const)(
  "sendWindowsCas handles %s error followed by close(2)",
  async stream => {
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const stdin = new EventEmitter();
    const end = vi.fn();
    const child = Object.assign(events, {
      stdout,
      stdin: Object.assign(stdin, { write: vi.fn(), end }),
    });
    const prepare = vi.fn(async () => {});
    const run = sendWindowsCas(child, data.length, hash, async () => {}, prepare);
    (stream === "stdin" ? stdin : stdout).emit("error", new Error("pipe"));
    events.emit("close", 2);
    if (stream === "stdin") expect(await run).toBe(false);
    else await expect(run).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledWith();
  },
);

test.each([false, true])("a creation asks for permission right before its commit (refused: %s)", async refused => {
  const events = new EventEmitter(), stdout = new EventEmitter();
  const order: string[] = [];
  const end = vi.fn((commit?: Uint8Array) => { order.push(commit ? "commit" : "end"); events.emit("close", commit ? 0 : 1); });
  const child = Object.assign(events, { stdout, stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end }) });
  const run = sendVerified(child, 0, digest(new Uint8Array(0)), async () => {}, async () => { order.push("prepared"); }, undefined, () => {
    order.push("start");
    if (refused) throw new Error("cancelled");
  });
  stdout.emit("data", Uint8Array.of(1, 2));
  if (refused) await expect(run).rejects.toThrow("cancelled");
  else await run;
  expect(order).toEqual(["prepared", "start", refused ? "end" : "commit"]);
});

test("runVerifiedChild supports empty stream and rejects overflow or extra ack bytes", async () => {
  const emptyHash = digest(new Uint8Array(0));
  {
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const end = vi.fn(() => events.emit("close", 0));
    const child = Object.assign(events, {
      stdout,
      stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end }),
    });
    const prepare = vi.fn(async () => {});
    const run = runVerifiedChild(child, prepare, {
      stream: { size: 0, hash: emptyHash, transfer: async () => {} },
      casMissExitCode: 2,
    });
    stdout.emit("data", Uint8Array.of(1, 2));
    expect(await run).toBe(true);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledWith(Uint8Array.of(1));
  }
  {
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const end = vi.fn(() => events.emit("close", 0));
    const child = Object.assign(events, {
      stdout,
      stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end }),
    });
    const prepare = vi.fn(async () => {});
    const run = runVerifiedChild(child, prepare, {
      stream: { size: 2, hash: emptyHash, transfer: async append => { await append(new Uint8Array(3).buffer); } },
      casMissExitCode: 2,
    });
    stdout.emit("data", Uint8Array.of(1));
    await expect(run).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledWith();
  }
  {
    const events = new EventEmitter();
    const stdout = new EventEmitter();
    const end = vi.fn(() => events.emit("close", 2));
    const child = Object.assign(events, {
      stdout,
      stdin: Object.assign(new EventEmitter(), { write: vi.fn(), end }),
    });
    const prepare = vi.fn(async () => {});
    const run = runVerifiedChild(child, prepare, {
      stream: { size: 0, hash: emptyHash, transfer: async () => {} },
      casMissExitCode: 2,
    });
    stdout.emit("data", Uint8Array.of(1, 2, 0));
    await expect(run).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledWith();
  }
});

test.skipIf(process.platform !== "win32")("native NTFS locked-handle replace, delete and removeEmptyFolder", async () => {
  const base = await fs.mkdtemp(join(tmpdir(), "forge-win-cas-"));
  const root = join(base, "vault");
  const outside = join(base, "outside");
  await fs.mkdir(root);
  await fs.mkdir(outside);

  const bom = Uint8Array.of(0xef, 0xbb, 0xbf, 0x68, 0x69);
  const v1 = new TextEncoder().encode("version 1\n");
  const v2 = new TextEncoder().encode("version 2\n");
  const empty = new Uint8Array(0);
  const replace = (path: string, expected: Uint8Array, next: Uint8Array, prepare = async () => {}) =>
    replaceWindows(root, path, expected.length, digest(expected), next.length, digest(next), append => append(next.slice().buffer), prepare);
  const del = (path: string, expected: Uint8Array) =>
    deleteWindows(root, path, expected.length, digest(expected));

  try {
    // Replace root & nested UTF-8, binary, BOM, empty <-> non-empty; zero leftover .part files.
    await fs.writeFile(join(root, "note.md"), v1);
    expect(await replace("note.md", v1, v2)).toBe(true);
    expect(new Uint8Array(await fs.readFile(join(root, "note.md")))).toEqual(v2);
    expect((await fs.readdir(root)).filter(n => n.endsWith(".part"))).toEqual([]);

    await fs.mkdir(join(root, "Dir", "Sub"), { recursive: true });
    await fs.writeFile(join(root, "Dir", "Sub", "bin.dat"), v1);
    expect(await replace("Dir/Sub/bin.dat", v1, data)).toBe(true);
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(data);
    expect(await replace("Dir/Sub/bin.dat", data, bom)).toBe(true);
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(bom);
    expect(await replace("Dir/Sub/bin.dat", bom, empty)).toBe(true);
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(empty);
    expect(await replace("Dir/Sub/bin.dat", empty, v2)).toBe(true);
    expect(new Uint8Array(await fs.readFile(join(root, "Dir", "Sub", "bin.dat")))).toEqual(v2);
    expect((await fs.readdir(join(root, "Dir", "Sub"))).filter(n => n.endsWith(".part"))).toEqual([]);

    // CAS misses return false, leave original untouched, and leave zero .part files.
    expect(await replace("note.md", v1, data)).toBe(false);
    expect(new Uint8Array(await fs.readFile(join(root, "note.md")))).toEqual(v2);
    expect(await replace("missing.md", v1, v2)).toBe(false);
    expect(await replace("NoSuchDir/file.md", v1, v2)).toBe(false);
    await expect(fs.stat(join(root, "NoSuchDir"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await replace("Note.md", v2, v1)).toBe(false);
    expect(await replace("dir/Sub/bin.dat", v2, v1)).toBe(false);

    // Concurrent writer handle causes sharing violation CAS miss.
    const writer = await fs.open(join(root, "note.md"), "r+");
    try {
      expect(await replace("note.md", v2, v1)).toBe(false);
      expect(await del("note.md", v2)).toBe(false);
    } finally { await writer.close(); }

    // Read-only file refused for replace and delete.
    const ro = join(root, "readonly.md");
    await fs.writeFile(ro, v1);
    await fs.chmod(ro, 0o444);
    try {
      expect(await replace("readonly.md", v1, v2)).toBe(false);
      expect(await del("readonly.md", v1)).toBe(false);
    } finally { await fs.chmod(ro, 0o666); }

    // Directory / junction at target or parent refused.
    await fs.mkdir(join(root, "folder"));
    expect(await replace("folder", empty, v1)).toBe(false);
    expect(await del("folder", empty)).toBe(false);
    await fs.symlink(outside, join(root, "junc"), "junction");
    expect(await replace("junc/out.md", v1, v2)).toBe(false);
    expect(await del("junc/out.md", v1)).toBe(false);

    // Journal abort leaves original untouched and zero .part files.
    await expect(replace("note.md", v2, v1, async () => { throw new Error("journal"); })).rejects.toThrow();
    expect(new Uint8Array(await fs.readFile(join(root, "note.md")))).toEqual(v2);
    expect((await fs.readdir(root)).filter(n => n.endsWith(".part"))).toEqual([]);

    // File deletion (root & nested) + CAS misses.
    expect(await del("note.md", v1)).toBe(false);
    expect(await del("Note.md", v2)).toBe(false);
    expect(await del("note.md", v2)).toBe(true);
    await expect(fs.stat(join(root, "note.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await del("Dir/Sub/bin.dat", v2)).toBe(true);
    await expect(fs.stat(join(root, "Dir", "Sub", "bin.dat"))).rejects.toMatchObject({ code: "ENOENT" });

    // Empty folder removal (root & nested) + refusals.
    expect(await removeEmptyFolderWindows(root, "Dir/Sub")).toBe(true);
    await expect(fs.stat(join(root, "Dir", "Sub"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await removeEmptyFolderWindows(root, "dir")).toBe(false);
    expect(await removeEmptyFolderWindows(root, "Dir")).toBe(true);
    expect(await removeEmptyFolderWindows(root, "missing-dir")).toBe(false);
    await fs.mkdir(join(root, "nonempty"));
    await fs.writeFile(join(root, "nonempty", "a.md"), "keep");
    expect(await removeEmptyFolderWindows(root, "nonempty")).toBe(false);
    await fs.mkdir(join(root, "dotdir"));
    await fs.writeFile(join(root, "dotdir", ".hidden"), "secret");
    expect(await removeEmptyFolderWindows(root, "dotdir")).toBe(false);
    expect(await removeEmptyFolderWindows(root, "readonly.md")).toBe(false);
    expect(await removeEmptyFolderWindows(root, "junc")).toBe(false);
    expect((await fs.stat(outside)).isDirectory()).toBe(true);

    // Junction root rejected for all three operations.
    const rootLink = join(base, "root-link");
    await fs.symlink(root, rootLink, "junction");
    await expect(replaceWindows(rootLink, "readonly.md", v1.length, digest(v1), v2.length, digest(v2),
      append => append(v2.slice().buffer))).rejects.toThrow();
    await expect(deleteWindows(rootLink, "readonly.md", v1.length, digest(v1))).rejects.toThrow();
    await expect(removeEmptyFolderWindows(rootLink, "folder")).rejects.toThrow();
  } finally { await fs.rm(base, { recursive: true, force: true }); }
}, 60000);
