import { sendVerified, type Child, type Transfer } from "./publication";
import { SyncError } from "./error";

declare function require(module: "child_process"): {
  spawn(command: string, args: string[], options: {
    env: Record<string, string | undefined>; windowsHide: boolean; stdio: string[]; cwd: string;
  }): Child;
};
declare function require(module: "process"): { platform: string; env: Record<string, string | undefined> };

export function windowsRoot(root: string) {
  const trimmed = root.replace(/\//g, "\\").replace(/\\+$/, "");
  if (!/^[a-z]:\\/i.test(trimmed)) return false;
  const parts = trimmed.split("\\").slice(1);
  return parts.length > 0 && parts.every(part => part !== "" && part !== "." && part !== "..");
}

export function windowsPath(root: string, path: string) {
  return require("process").platform === "win32" && windowsRoot(root) &&
    !path.split("/").some(part => !part || part.startsWith(".") || /[. ]$|[<>:"\\|?*\x00-\x1f\uFFFD]/u.test(part) ||
      /^(?:conin\$|conout\$|com[¹²³\d]|lpt[¹²³\d]|con|prn|aux|nul) *(?:\.|$)/i.test(part));
}

// Windows PowerShell 5.1. Bind only the required kernel32 calls in memory.
// No compiler, script files, command interpolation or path-based stage cleanup.
export const script = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('Placement'), 'Run')
  $type = $assembly.DefineDynamicModule('Native').DefineType('Kernel','Public')
  function Bind($name, $result, [Type[]]$params) {
    $method = $type.DefinePInvokeMethod($name,'kernel32.dll','Public,Static,PinvokeImpl','Standard',$result,$params,'Winapi','Unicode')
    $method.SetImplementationFlags('PreserveSig')
  }
  $handle = [Microsoft.Win32.SafeHandles.SafeFileHandle]
  Bind CreateDirectoryW ([bool]) @([string],[intptr])
  Bind CreateFileW $handle @([string],[uint32],[int],[intptr],[int],[int],[intptr])
  Bind GetDriveTypeW ([uint32]) @([string])
  Bind GetFileInformationByHandleEx ([bool]) @($handle,[int],[byte[]],[int])
  Bind GetFinalPathNameByHandleW ([uint32]) @($handle,[byte[]],[uint32],[uint32])
  Bind GetVolumeInformationByHandleW ([bool]) @($handle,[intptr],[uint32],[intptr],[intptr],[intptr],[byte[]],[uint32])
  Bind SetFileInformationByHandle ([bool]) @($handle,[int],[byte[]],[int])
  $api = $type.CreateType()
  function FinalPath($h, [uint32]$flags) {
    [uint32]$cap = 512
    for ($try = 0; $try -lt 2; $try++) {
      $buf = [byte[]]::new([int]($cap * 2))
      $len = $api::GetFinalPathNameByHandleW($h,$buf,$cap,$flags)
      if ($len -eq 0 -or $len -gt 65535) { return $null }
      if ($len -lt $cap) { return [Text.Encoding]::Unicode.GetString($buf,0,[int]($len * 2)) }
      $cap = [uint32]($len + 1)
    }
    $null
  }
  $root = $env:FORGE_ROOT.Replace('/','\').TrimEnd('\')
  if ($root.Length -le 3 -or !($root -match '^[A-Za-z]:\\')) { exit 1 } # Never combine a drive-relative path after trimming.
  $rootParts = $root.Split('\')
  if ($rootParts.Length -lt 2) { exit 1 }
  for ($a = 1; $a -lt $rootParts.Length; $a++) {
    if (!$rootParts[$a] -or $rootParts[$a] -eq '.' -or $rootParts[$a] -eq '..') { exit 1 }
  }
  $parts = $env:FORGE_PATH.Split('/')
  function CheckDir($l) {
    # FileAttributeTagInfo on the locked object, without another path lookup.
    $tag = [byte[]]::new(8)
    if (!$api::GetFileInformationByHandleEx($l,9,$tag,$tag.Length)) { exit 1 }
    $attr = [BitConverter]::ToUInt32($tag,0)
    if (($attr -band 0x410) -ne 16) { exit 1 }
  }
  $locks = @()
  $dir = $root
  for ($i=0; $i -lt $parts.Length; $i++) {
    if ($i -gt 0) {
      $name = $parts[$i-1]
      $matchesHere = @([IO.Directory]::EnumerateFileSystemEntries($dir) | Where-Object { [IO.Path]::GetFileName($_) -ieq $name })
      $dir = [IO.Path]::Combine($dir,$name)
      if (!$matchesHere.Count) {
        if (!$api::CreateDirectoryW($dir,[intptr]::Zero)) { exit 1 }
      } elseif ($matchesHere.Count -ne 1 -or ![string]::Equals([IO.Path]::GetFileName($matchesHere[0]),$name)) { exit 1 }
    }
    # OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT, share read only (deny write and delete/rename).
    $lock = $api::CreateFileW($dir,2147483648,1,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
    if ($lock.IsInvalid) { exit 1 }
    $locks += $lock
    CheckDir $lock
    if ($i -eq 0) {
      $fs = [byte[]]::new(522)
      if (!$api::GetVolumeInformationByHandleW($lock,[intptr]::Zero,0,[intptr]::Zero,[intptr]::Zero,[intptr]::Zero,$fs,261)) { exit 1 }
      if (![string]::Equals([Text.Encoding]::Unicode.GetString($fs).Split([char]0)[0],'NTFS')) { exit 1 }
      $rootGuid = FinalPath $lock 1
      if (!$rootGuid -or !($rootGuid -match '^(\\\\\?\\Volume\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}\\)')) { exit 1 }
      $volRoot = $Matches[1]
      if ($api::GetDriveTypeW($volRoot) -ne 3) { exit 1 }
      $rootDos = FinalPath $lock 0
      if (!$rootDos -or !$rootDos.StartsWith('\\?\' + $root.Substring(0,3), [StringComparison]::OrdinalIgnoreCase)) { exit 1 }
      $prevPrefix = $null
      $ancPath = $rootParts[0] + '\'
      for ($a = 0; $a -lt ($rootParts.Length - 1); $a++) {
        if ($a -gt 0) {
          $ancPath = if ($a -eq 1) { $ancPath + $rootParts[1] } else { $ancPath + '\' + $rootParts[$a] }
        }
        # FILE_READ_ATTRIBUTES (0x80), share read/write/delete (7), OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT.
        $anc = $api::CreateFileW($ancPath,0x80,7,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
        if ($anc.IsInvalid) { exit 1 }
        try {
          CheckDir $anc
          $ancGuid = FinalPath $anc 1
          if (!$ancGuid) { exit 1 }
          if ($a -eq 0) {
            if (![string]::Equals($ancGuid,$volRoot,[StringComparison]::Ordinal)) { exit 1 }
            $prevPrefix = $ancGuid
          } else {
            if ($ancGuid.EndsWith('\',[StringComparison]::Ordinal) -or !$ancGuid.StartsWith($prevPrefix,[StringComparison]::Ordinal)) { exit 1 }
            $step = $ancGuid.Substring($prevPrefix.Length)
            if (!$step -or $step.Contains('\')) { exit 1 }
            $prevPrefix = $ancGuid + '\'
          }
          if (!$rootGuid.StartsWith($prevPrefix,[StringComparison]::Ordinal)) { exit 1 }
        } finally { $anc.Dispose() }
      }
      $leaf = $rootGuid.Substring($prevPrefix.Length)
      if (!$leaf -or $leaf.Contains('\')) { exit 1 }
    }
  }
  $stage = [IO.Path]::Combine($dir,'.forge-vault-sync-'+[guid]::NewGuid().ToString()+'.part')
  # GENERIC_READ | GENERIC_WRITE | DELETE, no sharing, CREATE_NEW.
  $h = $api::CreateFileW($stage,3221291008,0,[intptr]::Zero,1,128,[intptr]::Zero)
  if ($h.IsInvalid) { exit 1 }
  foreach ($l in $locks) { CheckDir $l }
  $file = [IO.FileStream]::new($h,[IO.FileAccess]::ReadWrite)
  $inputStream = [Console]::OpenStandardInput()
  $outputStream = [Console]::OpenStandardOutput()
  $outputStream.WriteByte(1)
  $outputStream.Flush()
  $buf = [byte[]]::new(1048576)
  $remaining = [long]$env:FORGE_SIZE
  while ($remaining -gt 0) {
    $n = $inputStream.Read($buf,0,[Math]::Min([long]$buf.Length,$remaining))
    if (!$n) { exit 1 }
    $file.Write($buf,0,$n)
    $remaining -= $n
  }
  $file.Flush($true)
  $file.Position = 0
  $digest = [Security.Cryptography.SHA256]::Create().ComputeHash($file)
  if ([BitConverter]::ToString($digest).Replace('-','') -ne $env:FORGE_HASH) { exit 1 }
  $outputStream.WriteByte(2)
  $outputStream.Flush()
  # EOF alone is never permission to publish, even for an empty note.
  if ($inputStream.ReadByte() -ne 1 -or $inputStream.ReadByte() -ne -1) { exit 1 }
  # FILE_RENAME_INFO, zero ReplaceIfExists and RootDirectory, absolute UTF-16 name.
  $dest = [Text.Encoding]::Unicode.GetBytes([IO.Path]::Combine($dir,$parts[-1]))
  $offset = 2 * [intptr]::Size
  $info = [byte[]]::new($offset+6+$dest.Length)
  [BitConverter]::GetBytes([int]$dest.Length).CopyTo($info,$offset)
  $dest.CopyTo($info,$offset+4)
  foreach ($l in $locks) { CheckDir $l }
  # $stage is exclusively open inside $dir, keeping $dir non-empty so it cannot become a junction.
  # Hand off only $dir's lock to share read+write (still denying delete/rename) for FileRenameInfo.
  $pubLock = $api::CreateFileW($dir,2147483648,3,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
  if ($pubLock.IsInvalid) { exit 1 }
  CheckDir $pubLock
  $locks[-1].Dispose()
  if (!$api::SetFileInformationByHandle($h,3,$info,$info.Length)) { exit 1 }
  $file.Dispose()
  [GC]::KeepAlive($pubLock)
  [GC]::KeepAlive($locks)
  exit 0
} catch { exit 1 }
`;

export async function publishWindows(root: string, path: string, size: number, hash: string,
  transfer: Transfer, prepare: () => Promise<void>) {
  try {
    const { SystemRoot, SYSTEMROOT } = require("process").env;
    const windows = SystemRoot ?? SYSTEMROOT;
    if (!windows || !windowsPath(root, path) || !Number.isSafeInteger(size) || size < 0) throw new Error();
    const cwd = windows + "\\System32";
    const child = require("child_process").spawn(cwd + "\\WindowsPowerShell\\v1.0\\powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, cwd, stdio: ["pipe", "pipe", "ignore"],
        env: { SystemRoot: windows, PATH: cwd, FORGE_ROOT: root, FORGE_PATH: path,
          FORGE_SIZE: String(size), FORGE_HASH: hash },
      });
    await sendVerified(child, size, hash, transfer, prepare);
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(`Windows creation of ${path} unconfirmed. Check the destination, local NTFS storage and Windows PowerShell access. Preserve any .part files and retry.`);
  }
}
