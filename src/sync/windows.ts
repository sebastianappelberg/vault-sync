import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sendVerified, type Child, type Transfer } from "./publication";
import { SyncError } from "./error";

declare function require(module: "child_process"): {
  spawn(command: string, args: string[], options: {
    env: Record<string, string | undefined>; windowsHide: boolean; stdio: string[]; cwd: string;
  }): Child;
};
declare function require(module: "process"): { platform: string; env: Record<string, string | undefined> };

const HEX_SHA256 = /^[0-9a-f]{64}$/i;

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
function buildWindowsScript(createDirs: boolean, body: string, catchCleanup: string) {
  const walkBranch = createDirs
    ? String.raw`      if (!$matchesHere.Count) {
        if (!$api::CreateDirectoryW($dir,[intptr]::Zero)) { exit 1 }
      } elseif ($matchesHere.Count -ne 1 -or ![string]::Equals([IO.Path]::GetFileName($matchesHere[0]),$name,[StringComparison]::Ordinal)) { exit 1 }`
    : String.raw`      if ($matchesHere.Count -ne 1 -or ![string]::Equals([IO.Path]::GetFileName($matchesHere[0]),$name,[StringComparison]::Ordinal)) { exit 2 }`;

  const openAndVerifyChild = createDirs
    ? String.raw`    # OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT, share read only (deny write and delete/rename).
    $lock = $api::CreateFileW($dir,2147483648,1,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
    if ($lock.IsInvalid) { exit 1 }
    $locks += $lock
    CheckDir $lock
    if ($i -gt 0) {
      $curGuid = FinalPath $lock 1
      $expectedGuid = if ($prevGuid.EndsWith('\',[StringComparison]::Ordinal)) { $prevGuid + $name } else { $prevGuid + '\' + $name }
      if (!$curGuid -or ![string]::Equals($curGuid,$expectedGuid,[StringComparison]::Ordinal)) { exit 1 }
      $prevGuid = $curGuid
    }`
    : String.raw`    # OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT, share read only (deny write and delete/rename).
    $lock = $api::CreateFileW($dir,2147483648,1,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
    if ($lock.IsInvalid) { if ($i -eq 0) { exit 1 } else { exit 2 } }
    $locks += $lock
    if ($i -eq 0) { CheckDir $lock } else {
      if (!(IsDir $lock)) { exit 2 }
      $curGuid = FinalPath $lock 1
      $expectedGuid = if ($prevGuid.EndsWith('\',[StringComparison]::Ordinal)) { $prevGuid + $name } else { $prevGuid + '\' + $name }
      if (!$curGuid -or ![string]::Equals($curGuid,$expectedGuid,[StringComparison]::Ordinal)) { exit 2 }
      $prevGuid = $curGuid
    }`;

  return String.raw`
$ErrorActionPreference = 'Stop'
$h = $null
$file = $null
$ht = $null
$tFile = $null
$hd = $null
$pubLock = $null
$locks = @()
$cleanupStage = $false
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
  function IsDir($l) {
    $tag = [byte[]]::new(8)
    if (!$api::GetFileInformationByHandleEx($l,9,$tag,$tag.Length)) { return $false }
    return (([BitConverter]::ToUInt32($tag,0) -band 0x410) -eq 16)
  }
  function MarkDelete($targetHandle) {
    # FileDispositionInfoEx (21): FILE_DISPOSITION_DELETE | FILE_DISPOSITION_POSIX_SEMANTICS = 3.
    # Fall back to FileDispositionInfo (4) on volumes/builds that do not support Ex.
    $ex = [BitConverter]::GetBytes([uint32]3)
    if ($api::SetFileInformationByHandle($targetHandle,21,$ex,4)) { return $true }
    $basic = [byte[]]@(1)
    return $api::SetFileInformationByHandle($targetHandle,4,$basic,1)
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
    if (!$api::GetFileInformationByHandleEx($l,9,$tag,$tag.Length)) { throw 'dir' }
    $attr = [BitConverter]::ToUInt32($tag,0)
    if (($attr -band 0x410) -ne 16) { throw 'dir' }
  }
  $prevGuid = $null
  $dir = $root
  for ($i=0; $i -lt $parts.Length; $i++) {
    if ($i -gt 0) {
      $name = $parts[$i-1]
      $matchesHere = @([IO.Directory]::EnumerateFileSystemEntries($dir) | Where-Object { [IO.Path]::GetFileName($_) -ieq $name })
      $dir = [IO.Path]::Combine($dir,$name)
${walkBranch}
    }
${openAndVerifyChild}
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
      $prevGuid = $rootGuid
    }
  }
${body}
} catch {
${catchCleanup}
  [GC]::KeepAlive($pubLock)
  [GC]::KeepAlive($locks)
  exit 1
}
`;
}

const PUBLISH_BODY = String.raw`  $stage = [IO.Path]::Combine($dir,'.forge-vault-sync-'+[guid]::NewGuid().ToString()+'.part')
  # GENERIC_READ | GENERIC_WRITE | DELETE, no sharing, CREATE_NEW.
  $h = $api::CreateFileW($stage,3221291008,0,[intptr]::Zero,1,128,[intptr]::Zero)
  if ($h.IsInvalid) { exit 1 }
  $cleanupStage = $true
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
    if (!$n) { throw 'short' }
    $file.Write($buf,0,$n)
    $remaining -= $n
  }
  $file.Flush($true)
  $file.Position = 0
  $digest = [Security.Cryptography.SHA256]::Create().ComputeHash($file)
  if ([BitConverter]::ToString($digest).Replace('-','') -ne $env:FORGE_HASH) { throw 'hash' }
  $outputStream.WriteByte(2)
  $outputStream.Flush()
  # EOF alone is never permission to publish, even for an empty note.
  if ($inputStream.ReadByte() -ne 1 -or $inputStream.ReadByte() -ne -1) { throw 'abort' }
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
  if ($pubLock.IsInvalid) { throw 'publock' }
  CheckDir $pubLock
  $locks[-1].Dispose()
  if (!$api::SetFileInformationByHandle($h,3,$info,$info.Length)) { throw 'rename' }
  $cleanupStage = $false
  $file.Dispose()
  [GC]::KeepAlive($pubLock)
  [GC]::KeepAlive($locks)
  exit 0`;

const STAGE_CLEANUP = String.raw`  if ($cleanupStage -and $h -and !$h.IsInvalid) { try { [void](MarkDelete $h) } catch {} }
  if ($tFile) { try { $tFile.Dispose() } catch {} } elseif ($ht -and !$ht.IsInvalid) { try { $ht.Dispose() } catch {} }
  if ($file) { try { $file.Dispose() } catch {} } elseif ($h -and !$h.IsInvalid) { try { $h.Dispose() } catch {} }`;

const REPLACE_BODY = String.raw`  function CleanupAndExit([int]$code) {
    if ($cleanupStage -and $h -and !$h.IsInvalid) { try { [void](MarkDelete $h) } catch {} }
    if ($tFile) { try { $tFile.Dispose() } catch {} } elseif ($ht -and !$ht.IsInvalid) { try { $ht.Dispose() } catch {} }
    if ($file) { try { $file.Dispose() } catch {} } elseif ($h -and !$h.IsInvalid) { try { $h.Dispose() } catch {} }
    [GC]::KeepAlive($pubLock)
    [GC]::KeepAlive($locks)
    exit $code
  }
  function RenameHandle($targetHandle, $destPath) {
    # FILE_RENAME_INFO, zero ReplaceIfExists and RootDirectory, absolute UTF-16 name.
    $destBytes = [Text.Encoding]::Unicode.GetBytes($destPath)
    $offset = 2 * [intptr]::Size
    $info = [byte[]]::new($offset+6+$destBytes.Length)
    [BitConverter]::GetBytes([int]$destBytes.Length).CopyTo($info,$offset)
    $destBytes.CopyTo($info,$offset+4)
    return $api::SetFileInformationByHandle($targetHandle,3,$info,$info.Length)
  }
  $leafName = $parts[-1]
  $leafMatches = @([IO.Directory]::EnumerateFileSystemEntries($dir) | Where-Object { [IO.Path]::GetFileName($_) -ieq $leafName })
  if ($leafMatches.Count -ne 1 -or ![string]::Equals([IO.Path]::GetFileName($leafMatches[0]),$leafName,[StringComparison]::Ordinal)) { CleanupAndExit 2 }
  $stage = [IO.Path]::Combine($dir,'.forge-vault-sync-'+[guid]::NewGuid().ToString()+'.part')
  # GENERIC_READ | GENERIC_WRITE | DELETE, no sharing, CREATE_NEW.
  $h = $api::CreateFileW($stage,3221291008,0,[intptr]::Zero,1,128,[intptr]::Zero)
  if ($h.IsInvalid) { throw 'stage' }
  $cleanupStage = $true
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
    if (!$n) { throw 'short' }
    $file.Write($buf,0,$n)
    $remaining -= $n
  }
  $file.Flush($true)
  $file.Position = 0
  $digest = [Security.Cryptography.SHA256]::Create().ComputeHash($file)
  if ([BitConverter]::ToString($digest).Replace('-','') -ne $env:FORGE_HASH) { throw 'hash' }
  # Re-check exact spelling and lock existing target H_T (GENERIC_READ | DELETE, FILE_SHARE_READ, OPEN_EXISTING, OPEN_REPARSE_POINT).
  $leafMatches = @([IO.Directory]::EnumerateFileSystemEntries($dir) | Where-Object { [IO.Path]::GetFileName($_) -ieq $leafName })
  if ($leafMatches.Count -ne 1 -or ![string]::Equals([IO.Path]::GetFileName($leafMatches[0]),$leafName,[StringComparison]::Ordinal)) { CleanupAndExit 2 }
  $target = [IO.Path]::Combine($dir,$leafName)
  $ht = $api::CreateFileW($target,2147549184,1,[intptr]::Zero,3,0x00200000,[intptr]::Zero)
  if ($ht.IsInvalid) { CleanupAndExit 2 }
  $tag = [byte[]]::new(8)
  if (!$api::GetFileInformationByHandleEx($ht,9,$tag,$tag.Length)) { CleanupAndExit 2 }
  # Reject read-only (0x1), directory (0x10) and reparse point (0x400).
  if (([BitConverter]::ToUInt32($tag,0) -band 0x411) -ne 0) { CleanupAndExit 2 }
  $std = [byte[]]::new(24)
  if (!$api::GetFileInformationByHandleEx($ht,1,$std,$std.Length)) { CleanupAndExit 2 }
  if ([BitConverter]::ToInt64($std,8) -ne [long]$env:FORGE_EXPECTED_SIZE) { CleanupAndExit 2 }
  if ([BitConverter]::ToUInt32($std,16) -ne 1 -or $std[20] -ne 0 -or $std[21] -ne 0) { CleanupAndExit 2 }
  $targetGuid = FinalPath $ht 1
  $expectedTargetGuid = if ($prevGuid.EndsWith('\',[StringComparison]::Ordinal)) { $prevGuid + $leafName } else { $prevGuid + '\' + $leafName }
  if (!$targetGuid -or ![string]::Equals($targetGuid,$expectedTargetGuid,[StringComparison]::Ordinal)) { CleanupAndExit 2 }
  $tFile = [IO.FileStream]::new($ht,[IO.FileAccess]::Read)
  $tDigest = [Security.Cryptography.SHA256]::Create().ComputeHash($tFile)
  if ([BitConverter]::ToString($tDigest).Replace('-','') -ne $env:FORGE_EXPECTED_HASH) { CleanupAndExit 2 }
  $outputStream.WriteByte(2)
  $outputStream.Flush()
  # EOF alone is never permission to publish, even for an empty note.
  if ($inputStream.ReadByte() -ne 1 -or $inputStream.ReadByte() -ne -1) { throw 'abort' }
  foreach ($l in $locks) { CheckDir $l }
  # Both $stage and H_T are open inside $dir, keeping $dir non-empty so it cannot become a junction.
  $pubLock = $api::CreateFileW($dir,2147483648,3,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
  if ($pubLock.IsInvalid) { throw 'publock' }
  CheckDir $pubLock
  $locks[-1].Dispose()
  # Step 1: Rename H_T to unique hidden quarantine Q (ReplaceIfExists = 0).
  $quarantine = [IO.Path]::Combine($dir,'.forge-vault-sync-old-'+[guid]::NewGuid().ToString()+'.part')
  if (!(RenameHandle $ht $quarantine)) { throw 'step1' }
  # Critical boundary: never exit 2 or dispose H_S by deletion after Step 1 succeeds.
  $cleanupStage = $false
  # Step 2: Rename H_S to target leaf (ReplaceIfExists = 0).
  if (!(RenameHandle $h $target)) { throw 'step2' }
  # Step 3: Mark quarantined H_T delete-on-close via pinned handle.
  if (!(MarkDelete $ht)) { throw 'step3' }
  $tFile.Dispose()
  $file.Dispose()
  [GC]::KeepAlive($pubLock)
  [GC]::KeepAlive($locks)
  exit 0`;

const DELETE_BODY = String.raw`  $leafName = $parts[-1]
  $leafMatches = @([IO.Directory]::EnumerateFileSystemEntries($dir) | Where-Object { [IO.Path]::GetFileName($_) -ieq $leafName })
  if ($leafMatches.Count -ne 1 -or ![string]::Equals([IO.Path]::GetFileName($leafMatches[0]),$leafName,[StringComparison]::Ordinal)) { [GC]::KeepAlive($locks); exit 2 }
  $target = [IO.Path]::Combine($dir,$leafName)
  # GENERIC_READ | DELETE, FILE_SHARE_READ, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT.
  $ht = $api::CreateFileW($target,2147549184,1,[intptr]::Zero,3,0x00200000,[intptr]::Zero)
  if ($ht.IsInvalid) { [GC]::KeepAlive($locks); exit 2 }
  $tag = [byte[]]::new(8)
  if (!$api::GetFileInformationByHandleEx($ht,9,$tag,$tag.Length)) { $ht.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  if (([BitConverter]::ToUInt32($tag,0) -band 0x411) -ne 0) { $ht.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  $std = [byte[]]::new(24)
  if (!$api::GetFileInformationByHandleEx($ht,1,$std,$std.Length)) { $ht.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  if ([BitConverter]::ToInt64($std,8) -ne [long]$env:FORGE_EXPECTED_SIZE) { $ht.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  if ([BitConverter]::ToUInt32($std,16) -ne 1 -or $std[20] -ne 0 -or $std[21] -ne 0) { $ht.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  $targetGuid = FinalPath $ht 1
  $expectedTargetGuid = if ($prevGuid.EndsWith('\',[StringComparison]::Ordinal)) { $prevGuid + $leafName } else { $prevGuid + '\' + $leafName }
  if (!$targetGuid -or ![string]::Equals($targetGuid,$expectedTargetGuid,[StringComparison]::Ordinal)) { $ht.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  $tFile = [IO.FileStream]::new($ht,[IO.FileAccess]::Read)
  $tDigest = [Security.Cryptography.SHA256]::Create().ComputeHash($tFile)
  if ([BitConverter]::ToString($tDigest).Replace('-','') -ne $env:FORGE_EXPECTED_HASH) { $tFile.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  $inputStream = [Console]::OpenStandardInput()
  $outputStream = [Console]::OpenStandardOutput()
  $outputStream.WriteByte(2)
  $outputStream.Flush()
  if ($inputStream.ReadByte() -ne 1 -or $inputStream.ReadByte() -ne -1) { throw 'abort' }
  foreach ($l in $locks) { CheckDir $l }
  $pubLock = $api::CreateFileW($dir,2147483648,3,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
  if ($pubLock.IsInvalid) { throw 'publock' }
  CheckDir $pubLock
  $locks[-1].Dispose()
  if (!(MarkDelete $ht)) { throw 'delete' }
  $tFile.Dispose()
  [GC]::KeepAlive($pubLock)
  [GC]::KeepAlive($locks)
  exit 0`;

const DELETE_CLEANUP = String.raw`  if ($tFile) { try { $tFile.Dispose() } catch {} } elseif ($ht -and !$ht.IsInvalid) { try { $ht.Dispose() } catch {} }`;

const RMDIR_BODY = String.raw`  $leafName = $parts[-1]
  $leafMatches = @([IO.Directory]::EnumerateFileSystemEntries($dir) | Where-Object { [IO.Path]::GetFileName($_) -ieq $leafName })
  if ($leafMatches.Count -ne 1 -or ![string]::Equals([IO.Path]::GetFileName($leafMatches[0]),$leafName,[StringComparison]::Ordinal)) { [GC]::KeepAlive($locks); exit 2 }
  $target = [IO.Path]::Combine($dir,$leafName)
  # GENERIC_READ | DELETE, FILE_SHARE_READ, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.
  $hd = $api::CreateFileW($target,2147549184,1,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
  if ($hd.IsInvalid) { [GC]::KeepAlive($locks); exit 2 }
  if (!(IsDir $hd)) { $hd.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  $targetGuid = FinalPath $hd 1
  $expectedTargetGuid = if ($prevGuid.EndsWith('\',[StringComparison]::Ordinal)) { $prevGuid + $leafName } else { $prevGuid + '\' + $leafName }
  if (!$targetGuid -or ![string]::Equals($targetGuid,$expectedTargetGuid,[StringComparison]::Ordinal)) { $hd.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  if (@([IO.Directory]::EnumerateFileSystemEntries($target)).Count -gt 0) { $hd.Dispose(); [GC]::KeepAlive($locks); exit 2 }
  foreach ($l in $locks) { CheckDir $l }
  $pubLock = $api::CreateFileW($dir,2147483648,3,[intptr]::Zero,3,0x02200000,[intptr]::Zero)
  if ($pubLock.IsInvalid) { throw 'publock' }
  CheckDir $pubLock
  $locks[-1].Dispose()
  if (!(MarkDelete $hd)) {
    if (@([IO.Directory]::EnumerateFileSystemEntries($target)).Count -gt 0) {
      $hd.Dispose()
      [GC]::KeepAlive($pubLock)
      [GC]::KeepAlive($locks)
      exit 2
    }
    throw 'rmdir'
  }
  $hd.Dispose()
  [GC]::KeepAlive($pubLock)
  [GC]::KeepAlive($locks)
  exit 0`;

const RMDIR_CLEANUP = String.raw`  if ($hd -and !$hd.IsInvalid) { try { $hd.Dispose() } catch {} }`;

export const script = buildWindowsScript(true, PUBLISH_BODY, STAGE_CLEANUP);
export const replaceScript = buildWindowsScript(false, REPLACE_BODY, STAGE_CLEANUP);
export const deleteScript = buildWindowsScript(false, DELETE_BODY, DELETE_CLEANUP);
export const rmdirScript = buildWindowsScript(false, RMDIR_BODY, RMDIR_CLEANUP);

function spawnPowerShell(psScript: string, env: Record<string, string>, stdio: string[]) {
  const { SystemRoot, SYSTEMROOT } = require("process").env;
  const windows = SystemRoot ?? SYSTEMROOT;
  if (!windows) throw new Error("Missing SystemRoot");
  const cwd = windows + "\\System32";
  return require("child_process").spawn(cwd + "\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", psScript], {
      windowsHide: true, cwd, stdio,
      env: { SystemRoot: windows, PATH: cwd, ...env },
    });
}

async function runWindowsCommit(
  child: Child,
  prepare: () => Promise<void>,
  stream?: { size: number; hash: string; transfer: Transfer },
): Promise<boolean> {
  // Wait for the exclusive stage (when streaming) before sending bytes and for
  // locked verification (ack 2) before journaling. A pipe write callback only
  // confirms acceptance by Node.
  const casMiss = Symbol("casMiss");
  let ready!: () => void, verified!: () => void;
  const opened = new Promise<void>(resolve => { ready = resolve; });
  const checked = new Promise<void>(resolve => { verified = resolve; });
  let failed = false, acked = false, badAck = false, clientError = false, committed = false;
  let exitCode: unknown = null;
  const isCasMiss = () => !committed && !acked && !badAck && !clientError && exitCode === 2;
  const closed = new Promise<boolean>(resolve => {
    const fail = () => {
      failed = true;
      resolve(false);
    };
    child.once("error", () => {
      clientError = true;
      fail();
    });
    child.once("close", code => {
      exitCode = code;
      if (!committed || code !== 0 || failed) fail();
      else resolve(true);
    });
    child.stdin.on("error", () => {
      failed = true;
    });
    child.stdout.on("error", () => {
      clientError = true;
      fail();
    });
    const expectedAcks = stream ? [1, 2] : [2];
    let ackIndex = 0;
    child.stdout.on("data", bytes => {
      for (const byte of bytes) {
        if (ackIndex >= expectedAcks.length || byte !== expectedAcks[ackIndex]) {
          badAck = true;
          return fail();
        }
        if (expectedAcks[ackIndex++] === 1) ready();
        else {
          acked = true;
          verified();
        }
      }
    });
  });
  const wait = async (step: Promise<void>) => {
    await Promise.race([step, closed]);
    if (failed) {
      if (isCasMiss()) throw casMiss;
      throw new Error();
    }
  };
  try {
    if (stream) {
      const { size, hash, transfer } = stream;
      await wait(opened);
      const digest = sha256.create();
      let total = 0;
      await transfer(async chunk => {
        if (failed) {
          if (isCasMiss()) throw casMiss;
          throw new Error();
        }
        const bytes = new Uint8Array(chunk);
        total += bytes.length;
        if (total > size) {
          clientError = true;
          throw new Error();
        }
        digest.update(bytes);
        await new Promise<void>((resolve, reject) =>
          child.stdin.write(bytes, error => {
            if (error) {
              clientError = true;
              reject(error);
            } else resolve();
          }));
      });
      if (total !== size || bytesToHex(digest.digest()) !== hash.toLowerCase()) {
        clientError = true;
        throw new Error();
      }
    }
    await wait(checked);
    try {
      await prepare();
    } catch (error) {
      clientError = true;
      throw error;
    }
    if (failed) {
      if (isCasMiss()) throw casMiss;
      throw new Error();
    }
  } catch (error) {
    child.stdin.end();
    await closed;
    if (error === casMiss) return false;
    throw error;
  }
  committed = true;
  child.stdin.end(Uint8Array.of(1));
  if (!await closed) throw new Error();
  return true;
}

export function sendWindowsCas(child: Child, size: number, hash: string, transfer: Transfer,
  prepare: () => Promise<void>): Promise<boolean> {
  return runWindowsCommit(child, prepare, { size, hash, transfer });
}

export function runWindowsDelete(child: Child, prepare: () => Promise<void> = async () => {}): Promise<boolean> {
  return runWindowsCommit(child, prepare);
}

export function runWindowsRmdir(child: Pick<Child, "once">): Promise<boolean> {
  return new Promise((resolve, reject) => {
    let settled = false;
    child.once("error", () => {
      if (settled) return;
      settled = true;
      reject(new Error());
    });
    child.once("close", code => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve(true);
      else if (code === 2) resolve(false);
      else reject(new Error());
    });
  });
}

export async function publishWindows(root: string, path: string, size: number, hash: string,
  transfer: Transfer, prepare: () => Promise<void>) {
  try {
    if (!windowsPath(root, path) || !Number.isSafeInteger(size) || size < 0 || !HEX_SHA256.test(hash)) throw new Error();
    const child = spawnPowerShell(script, {
      FORGE_ROOT: root, FORGE_PATH: path, FORGE_SIZE: String(size), FORGE_HASH: hash,
    }, ["pipe", "pipe", "ignore"]);
    await sendVerified(child, size, hash, transfer, prepare);
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(`Windows creation of ${path} unconfirmed. Check the destination, local NTFS storage and Windows PowerShell access. Preserve any .part files and retry.`);
  }
}

export async function replaceWindows(root: string, path: string, expectedSize: number, expectedHash: string,
  nextSize: number, nextHash: string, transfer: Transfer, prepare: () => Promise<void> = async () => {}): Promise<boolean> {
  try {
    if (!windowsPath(root, path) || !Number.isSafeInteger(expectedSize) || expectedSize < 0 ||
      !Number.isSafeInteger(nextSize) || nextSize < 0 || !HEX_SHA256.test(expectedHash) || !HEX_SHA256.test(nextHash)) {
      throw new Error();
    }
    const child = spawnPowerShell(replaceScript, {
      FORGE_ROOT: root, FORGE_PATH: path,
      FORGE_EXPECTED_SIZE: String(expectedSize), FORGE_EXPECTED_HASH: expectedHash,
      FORGE_SIZE: String(nextSize), FORGE_HASH: nextHash,
    }, ["pipe", "pipe", "ignore"]);
    return await sendWindowsCas(child, nextSize, nextHash, transfer, prepare);
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(`Windows replacement of ${path} unconfirmed. Check the destination, local NTFS storage and Windows PowerShell access. Preserve any .part files and retry.`);
  }
}

export async function deleteWindows(root: string, path: string, expectedSize: number, expectedHash: string,
  prepare: () => Promise<void> = async () => {}): Promise<boolean> {
  try {
    if (!windowsPath(root, path) || !Number.isSafeInteger(expectedSize) || expectedSize < 0 || !HEX_SHA256.test(expectedHash)) {
      throw new Error();
    }
    const child = spawnPowerShell(deleteScript, {
      FORGE_ROOT: root, FORGE_PATH: path,
      FORGE_EXPECTED_SIZE: String(expectedSize), FORGE_EXPECTED_HASH: expectedHash,
    }, ["pipe", "pipe", "ignore"]);
    return await runWindowsDelete(child, prepare);
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(`Windows deletion of ${path} unconfirmed. Check the destination, local NTFS storage and Windows PowerShell access and retry.`);
  }
}

export async function removeEmptyFolderWindows(root: string, path: string): Promise<boolean> {
  try {
    if (!windowsPath(root, path)) throw new Error();
    const child = spawnPowerShell(rmdirScript, {
      FORGE_ROOT: root, FORGE_PATH: path,
    }, ["ignore", "ignore", "ignore"]);
    return await runWindowsRmdir(child);
  } catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(`Windows folder removal of ${path} unconfirmed. Check the destination, local NTFS storage and Windows PowerShell access and retry.`);
  }
}
