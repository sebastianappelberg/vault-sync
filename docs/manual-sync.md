# Manual sync test on disposable data only

1. Use two new, empty vaults with default settings on current Obsidian desktop and Android (internal shared storage under `/storage/emulated/0/`). Disable all other sync tools. Copy the production `main.js`, `manifest.json` and `styles.css` to each vault's `.obsidian/plugins/forge-vault-sync/` and enable the plugin.
2. Create a dedicated private GitHub repository with a README on `main`. Give each device a fine-grained key scoped to that repository with Contents read and write. Keep Diagnostics on a different test repository and key.
3. In Forge Vault Sync settings give each device a distinct name. Enter `owner/repository` and its sync key and choose **Verify and connect**. This creates an unreferenced empty Git blob to check write permission. Check that no note moved and no key appears in plugin settings. Without secret storage, repeat setup with the same repository after restarting.
4. On desktop sync and place the README as described below, then retry. On desktop add a nested note, a PDF and an EPUB. Run **Forge Vault Sync: Sync now** on desktop, then Android. Check the README and note on both devices, and that books, hidden files and settings stayed off GitHub. Edit on Android while offline, try syncing, reconnect and retry. Sync desktop and check the pending update. Keep a backup, copy the GitHub version into place manually and retry.
5. Change the same line differently on both devices. Sync desktop then Android. Check GitHub's version at the original path and the Android edit in a named conflict copy on Android and GitHub. Restart and sync again.
6. Sync ten small notes. Remove five on desktop. Cancel the bulk push prompt and verify GitHub still has them. Retry and approve after reviewing paths. Edit one of the five on Android, then sync there. Review the pull prompt, cancel it once and check that nothing changed. Retry and approve. The unchanged notes must disappear, and the edited one must stay and return to GitHub.
7. On Android sync a new desktop note and then a second version. Restart and sync again. Check that the unchanged note causes no prompt. Restore the earlier text manually and cancel the rollback prompt. Verify GitHub still has the second version. Repeat with a missing conflict copy. Approve only intentional local changes. If uncertain, keep a backup and restore the intended file from GitHub before retrying.
8. Edit different, separated lines of a shared note on desktop and Android. Sync desktop first. On Android approve your intentional edit and check both edits survive the merge. Go offline and open **Forge Vault Sync → Recovery versions → Inspect**. Check that you can select the original text and the merged text and save each separately. Try downloading a copy and compare the bytes.
9. On GitHub add a file named `X`. Before pulling it, create `X/n.md` on Android and sync. Check that the notice identifies the remote conflict copy and that both files appear on GitHub.
10. Run the library test below before cleanup. Open **Run diagnostics** and check its separate setup. Revoke test keys and discard the test data after testing.

## Automatic note sync

Use only disposable data. Follow steps 1–3 above, then run **Sync now** on both devices with at least 15 small notes. Resolve any pending reviews. Leave automatic sync off for the manual tests.

1. Enable **Automatic note sync on this device** in Forge Vault Sync settings on each device. It starts immediately. Create a root note, type several edits, then wait about two seconds after the last save. Check the commit on main. Move or delete a note and check again.
2. Add a root note on main. Expect it on the active device after about 20 seconds plus sync time. Repeat while Obsidian is hidden and bring it back. Check the desktop status bar or Android badge. Linux still requires manual placement for nested pulls, replacements and deletions.
3. Edit offline, then reconnect. Check that the edit arrives on main. Edit another note while a sync is running and verify it arrives too. Once settled, expect no extra commits. Library transfers still require **Sync now**.
4. Delete more than a fifth of the notes locally. Expect **Review · Sync now** without a dialog. Run **Sync now**, cancel, verify main is unchanged, then retry and approve only intended changes. Turn the switch off and check that later edits stay local.

The switch belongs to this vault on this device and resets for a new connection. Without secret storage, re-enter the key after restarting. Returning to the foreground and reconnecting trigger a fresh pass. Failures retry after five seconds, doubling up to five minutes. Run **Sync now** for error details. Reviews pause automatic runs until resolved. Conflict and recovery notices still appear immediately. Turning off automatic sync or disabling the plugin stops scheduling and lets a sync already underway finish safely.

Both modes use the same journal, deletion checks, recovery versions and platform limits. Idle checks use the last reconciled main ref and its ETag when available. Pending recovery, including Android notes still held after deletion, can require full passes even when main is unchanged. Check battery use and responsiveness on the tablet.

## 0.3.8 device check

Use only disposable vaults and a disposable private repository, set up as in steps 1 to 3 above. None of this has been proven on a real device yet. Start with at least 15 small notes, some in folders, and one small image, synced to the Mac and the tablet. "On GitHub" means changing `main` on the website or from a Git checkout. After each such change, choose **Sync now** on the device.

**Mac** (the vault must be on [a supported volume](#macos-creation-limits))

1. On GitHub, add a note in a new subfolder, change another note and delete a third. Sync after each. Each change should arrive without manual placement.
2. Change the same line of one note differently on GitHub and on the Mac, then sync. GitHub's version should be at the note's path and yours in a conflict copy beside it, both also on GitHub.
3. Sync again without changing anything. GitHub should show no new commit.
4. Change one note on GitHub and sync while typing in another note. Note how many seconds Obsidian stops responding. Repeat with about 20 changed notes. If a prompt lists them, approve it and time from there.
5. After a finished sync, [look in the private folder](#macos-private-folder) `~/Library/Application Support/forge-vault-sync`. The `forge-sync-…` folders inside should be gone. If some remain, sync once more, then report what is left.

**Tablet**

1. Delete a closed note on GitHub and sync. It should disappear without a prompt. **Pending local removal** means Obsidian refused the move, so report it.
2. Do the same with a note in a folder and with the image.
3. Open **Settings → Forge Vault Sync → Recovery versions → Inspect** and find the text of a deleted note.
4. Open a note in the editor and delete it on GitHub. Type in it during the sync and after it, then sync again. Everything you typed should still exist, at the old name or in a conflict copy. A prompt about an incomplete write can appear. Approve it, because the edit is yours.
5. Edit a note on the tablet, delete it on GitHub, then sync. The same prompt can appear. Approve it. Your edited note should stay and return to GitHub.
6. With at least ten notes left, delete more than a fifth of them on GitHub, for example 4 of 12. Sync and cancel the prompt: nothing should be removed. Sync again and approve: only the listed notes should go.
7. Delete several more on GitHub, sync, approve if asked, and force-close Obsidian while it works. Reopen it and sync. The deletions should finish and no other note should be missing. You may be asked again, and a deleted note may come back as a conflict copy.
8. Restart Obsidian once more and sync. The hidden folder `.forge-vault-sync-held` should now be empty. The folder itself stays. [How to see hidden files](#android-note-deletions).

**Both at once**

Change notes through GitHub's `main`, as the AI workspace does, while you type in Obsidian on the Mac, then sync. Try different notes, then the same note. Both edits should survive, in the note or in a conflict copy. If the sync says it is incomplete, stop typing and sync again.

**Report** what differed from the above, the exact message, the pause times from Mac step 4, and the versions of the operating system and Obsidian. Leave out keys and private text.

## Limits

Manual sync covers visible notes and small attachments. Use small vaults without links, custom configuration directories or other writers. The engine reads eligible files into memory and checks full snapshots. New files of 20 MiB or more normally stay out of Git. Already tracked notes can grow. Library transfer is off by default.

## Desktop compatibility

| Client | New root note | Existing note or deletion | New root PDF or EPUB | Other library downloads |
| --- | --- | --- | --- | --- |
| Windows local NTFS | Automatic including nested | Automatic including nested | Automatic including nested | Verified stage |
| macOS with requirements below | Automatic including nested | Automatic including nested | Automatic | Verified stage |
| Linux with requirements below | Automatic | Review and place | Automatic | Verified stage |
| Desktop using **Sync with manual pulls** | Review and place | Review and place | Verified stage | Verified stage |

Keep the vault root fixed. All desktops can upload edits. **Sync with manual pulls** in settings also uploads. Use it if automatic creation fails. Independent uploads can finish while pulls wait. Changes involving deletions may wait together. Library sync follows a completed note pass.

1. Review the main commit, exact paths, device contents and proposed versions in the results. Expand each entry to select text or **Download copy**. Save outside the vault under fresh names. Rename the random `.bin` downloads to the listed filenames. Use downloads to preserve line endings and binary bytes. If either side changed, run sync again for a new review.
2. Keep independent backups. Place any conflict copy first. Check each folder for links and exact spelling. Move previous files aside and place proposed versions only at empty names. For removals, inspect and move the unchanged file outside the vault. Never remove a nonempty folder. Finish placement before retrying.
3. Run **Sync now**. Exact matches need no upload. A merge or conflict copy may need publishing. Cancel unexpected deletion, rollback or stale download prompts and compare backups. The journal keeps versions and fingerprints of offered files. It cannot recognize every edited, renamed or reformatted download.

Linux automatic root creation needs `O_TMPFILE`, hard links, directory sync, `/proc` and permission to run `/usr/bin/gnuln -LT`, `/usr/bin/python3` or GNU `/usr/bin/ln -LT`. The plugin writes an unnamed file, verifies book bytes by SHA-256, syncs the file, links once without overwriting and syncs the directory. After interruption check whether a complete file appeared. Back up leftover stages from older versions. Named library stages still require manual verification and placement.

[Obsidian's Vault API](https://docs.obsidian.md/Plugins/Vault) describes atomic text processing and its [type declarations](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts) specify occupied-name errors for creation. Neither establishes filesystem CAS against outside editors, complete publication under interruption or protection from swapped ancestors. Node exclusive creation exposes a writable destination. Windows uses built-in Windows PowerShell with in-memory native bindings. It needs a fixed local NTFS drive, a fixed vault root and permission to use those bindings. The helper checks the locked vault root handle directly for a fixed local NTFS volume, verifies its ancestor folders have no reparse points or redirections, holds vault directories open without write or delete sharing, rejects reparse points, creates missing folders one level at a time (only when creating new files) and streams into an exclusive new file. It acknowledges the exclusive handle before download, then flushes and rehashes the same handle before acknowledging verification. The plugin checks its own digest and saves the durable journal before sending a commit byte. Only that byte followed by EOF permits the destination-directory read+write sharing handoff (still denying delete and rename, while ancestor directory locks stay share-read-only) and the [no-replace handle rename](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_rename_info). For existing-file replacement (including arbitrary binary and BOM files), Windows locks and verifies the target handle (regular non-read-only file, single link, exact case spelling, expected size and SHA-256), renames it to a unique hidden quarantine file, renames the staged file into place without replacement, and marks the quarantined handle delete-on-close via `FileDispositionInfoEx` (with `FileDispositionInfo` fallback). File deletion and root or nested empty-folder removal similarly lock and verify the target handle before handle-based delete-on-close disposition; pre-commit mismatches return cleanly for a rescan. Pre-commit and caught pre-Step-1 stage failures dispose the pinned stage handle without deleting by pathname; failures at or after Step 1 stop so the durable journal guides recovery. Missing or blocked PowerShell fails closed. Retry after restoring access. A matching book on restart settles the pending write and releases its cached ranges. A failure after Step 1 can leave empty folders or hidden-by-name `.part` files. Preserve these separately. The plugin never reuses or removes them by name.

On Linux, existing-file replacement and file deletion remain pending (root empty-folder removal is automatic on verified case-sensitive volumes). A name check followed by rename or deletion cannot condition the change on the expected bytes. On Linux a pinned subdirectory can move outside the vault before linking. Keep nested Linux pulls pending.

### Interrupted note creation

On desktop, an interrupted first creation can retry without a rollback prompt while its journal is intact. The original bytes must still match GitHub, the slot must be free, and the platform must support atomic creation there. Recovery uses the same exclusive operation. Existing versions, changed bytes and earlier rollback records retain their review protections.

### macOS creation limits

For a new nonempty root note or selected root PDF/EPUB, **Sync now** uses the bundled script through macOS `/usr/bin/osascript`. No separate setup or diagnostic pass is needed. Use a fixed, physical vault path on local APFS on the same volume as your home folder’s Library. Each attempt pins both directories, checks vault access and directory sync, tests no-replace and writable cloning in private storage and verifies the open source’s mode and deny-write ACL before content. It rechecks directory identities and protection and clones from the verified descriptor to the pinned vault without replacement. The note intent precedes creation. For books the verified download and current GitHub head precede the durable write intent. A failed confirmation can leave a complete file. Compare before retrying. Use **Sync with manual pulls** for unsupported paths, other volumes, blocked scripts or failed checks. Keep system protections enabled.

During transfer the private directory and file have deny-delete ACLs from creation to block renaming either into the vault. The producer also verifies the append-only flag and a single link before accepting data. After the last write it clears the file’s append-only flag and retains write and append denial. A failed transfer can leave the file locked and the directory retains its delete restriction until cleanup.

Each attempt uses a new private folder, described next. A stopped attempt can leave a hidden `0600` protected partial or complete plaintext copy there, so budget up to the file size per attempt. The plugin never truncates a moved source. Avoid sensitive data in this test build.

### macOS private folder

Note creation, updates, deletions and book downloads work in `~/Library/Application Support/forge-vault-sync`. The plugin creates it on first use with mode `0700`, plus one fresh `forge-sync-*` folder inside it per change. It refuses to sync automatically, before touching a note, if that folder is a link, belongs to someone else, is open to other users, is inside the vault or is on a different volume than the vault. The error says which. It checks the folder's owner, mode and type again before each update or deletion uses its folder, and before recovery reads or empties anything held there. Before 2026-12-20 these folders were in `/private/tmp`, which macOS can clear at any restart. Recovery of a change interrupted before the upgrade still looks there.

**What can remain.** After each sync the plugin removes this vault's finished folders that hold nothing but its own empty files. It keeps a folder that an interrupted change still needs, that a running helper still uses, that belongs to someone else, or that is no longer private. It also keeps a folder that holds any bytes, an unexpected name, someone else's file, a file with a second link or anything but regular files. So after a crash the previous or incoming text of a note, or a partial download, can stay there for good. Other apps running as you can read it, and Time Machine may include it in backups. If you move or delete a vault, its last folders stay too. After about two seconds cleanup looks at no further folder, starts no further batch and leaves the rest for the next sync. A batch that hangs is stopped after five seconds.

Don't put anything of your own in this folder. The plugin checks each item just before removing it by name, but macOS can't combine the check and the removal. If another program swaps an item in between them, the swapped-in item can be deleted. On 2026-12-20 the owner placed that case outside the failure model, for this cleanup only. Vault files are never covered.

**To look inside**, choose **Go → Go to Folder** in Finder and enter `~/Library/Application Support/forge-vault-sync`. Finder hides the Library folder otherwise. The files' names start with a dot, so press **Command-Shift-Period** to show them. Remove leftovers only while no sync is pending or running and after keeping any version you need.

An empty root note is complete the instant exclusive creation succeeds. The plugin syncs the handle and checks the result without further writes or cleanup. This does not apply to a note containing even a newline.

[APFS cloning](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/man/man2/clonefile.2) can publish atomically at an empty name on the same volume. Passing the source descriptor survives name substitution. It still clones any edit made to the original file between verification and publication. Checking the result afterward leaves a crash window with unverified bytes already visible.

A private directory outside the vault with mode `0700` still admits editors running as the same user. [Darwin tmpfile](https://github.com/apple-oss-distributions/Libc/blob/main/stdio/FreeBSD/tmpfile.c) calls `mkstemp` and then `unlink`. A writer opened in between can change the bytes even at link count zero. A swap in that gap can also make unlink remove someone else's file. Checking identity before unlink leaves the same gap. [XNU file leases](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_subr.c) can expire during a lease break. They cannot exclude a writer through an arbitrary pause.

Creating the stage with mode `0400` keeps the original producer writable and blocks ordinary writable opens on a volume enforcing those permissions. An editor running as the owner can unlock for a save, open a writer and restore the old permissions before verification. That writer still works afterward. Neither the mode nor a final hash check seals the bytes. [XNU's clone implementation](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_syscalls.c) also copies the mode. Making the source writable first reopens the race. Changing the destination afterward leaves a crash window with a read-only note and a path substitution risk. Retaining named stages indefinitely would retain private content and consume space.

On 2026-12-18 the owner excluded only deliberate removal or bypass of protections on the plugin’s own private macOS staging files to alter their bytes, including deliberately retaining a writable handle for that purpose. Ordinary editor saves, moves, deletion, stage substitution, occupied names, crashes and all vault files remain covered. The plugin must verify protection, use the original descriptor and refuse replacement. This exception does not authorize cleanup by name. A separate decision on 2026-12-20 allows it only for the plugin's own settled, empty leftovers in its [private folder](#macos-private-folder).

### macOS updates and deletions

An update swaps the note with a verified copy, and a deletion moves it out. Either way the previous note lands in a fresh folder inside the [private folder](#macos-private-folder), which is created and flushed before the journal names it and before anything moves. The previous note stays there whole until the journal has saved the result. Only then does the plugin empty it. If another app edited the note just before the move, even by emptying it, the edit returns as a reported conflict copy, also after an interrupted sync. Anything that is not a regular note, such as a folder moved into its place, is put straight back.

Obsidian's own saves wait while a note changes, so Obsidian can pause briefly for each updated or deleted note. Avoid editing the same file in another app during a sync.

Obsidian opens the note itself just before each change, and the plugin can't control how that read opens it. It matters only if another program replaces the note at that moment with a named pipe (FIFO), a special file that makes its reader wait:

- **Named pipe at the note's path:** the plugin normally ends the wait, changes nothing and skips the note. If it can't, the sync stops and names the note.
- **Symlink to a named pipe:** the plugin does not end this wait. The sync never finishes, no error appears, and later saves in Obsidian can stall too. On 2026-12-20 the owner placed such stalls outside the failure model. No synced content is lost or overwritten.

If a sync stops with that error or never finishes, copy any unsaved text out of Obsidian, then quit it, using Force Quit if needed. Move the pipe or symlink out of the vault, reopen Obsidian and sync again.

If a sync reports that an item may be held in a private folder, choose **Go → Go to Folder** in Finder and paste the folder's path from the message, because Finder hides the Library folder. Press **Command-Shift-Period** to show hidden files, then move the item ending in `.held` back into the vault under its own name. Syncing stays stopped until then. If the path starts with `/private/tmp`, do this before restarting, because macOS can clear that folder.

If Obsidian stops during a change, the Mac helper can finish that change on its own. It holds a lock on the private folder until it exits, and recovery changes nothing while that lock is held. The sync then says that the change is still running. Wait a moment and sync again. If it continues, quit `osascript` in Activity Monitor first.

If a sync was interrupted and that folder, or only the files in it, has since been cleared, the next sync checks the note. If it is unchanged, nothing was lost. If the folder is gone and the note differs, or nothing is held but the update or deletion did happen, the plugin reports that any edit made at that moment could not be recovered, keeps the previous and incoming versions in its journal and continues. No conflict copy exists in that case.

Known limit: such an edit is really lost only if another app changed the note in the instant before it moved, the sync was then interrupted, and someone or something deleted the private folder before the next sync. That takes more than one fault at once, which is outside the current failure model. macOS does not clear this location by itself. A change interrupted before the upgrade is still in `/private/tmp`, so for that one a restart or periodic cleanup has the same effect. Sync once after upgrading, before restarting.

### Disposable desktop checks

1. Run `npx vitest run test/placement.test.ts` on each device. Portable tests simulate the child protocol. Linux and macOS exercise the retained-writer race. Windows exercises the native rename, locked directory and stage, interrupted retry and junction refusal inside, at and above the vault root. On macOS use APFS and check the edit, substitution, occupied-name, read-only clone and unlock cases separately. Run the root note recovery cases in `test/manual.test.ts` too. Linux exercises the macOS routing against Linux file operations.
2. On disposable local NTFS, receive a new note, PDF and EPUB at root and nested paths. Compare hashes and retry. Separately interrupt a large transfer, race the final name and substitute a junction. Expect only complete downloads or pending work, untouched owner files and no outside writes.
3. On APFS receive a zero-byte root note, retry and confirm it is editable. Confirm a new nonempty root note and a new note in a subfolder both arrive. On Linux check automatic root creation and pending nested paths. Test existing-file conflicts on each device and check both versions remain available.

Repeat on Windows, macOS and Linux. Receive an Android Markdown note, edit it on desktop, sync back and receive another edit. Repeat inside a folder. Check a second retry makes no commit. Edit the same line on both sides and preserve both versions. Separately use an Ubuntu Git checkout to edit mixed-case paths on main, then test conflicting spellings. Ubuntu Git needs no plugin. Test an occupied destination, an external edit and a parent replaced by a link separately. Confirm outside bytes stay untouched. Run the F9 filesystem regressions for substitution immediately before link and immediately before cleanup. Check binary placement separately below. Host download handling, native filesystem behavior and power loss require real-device checks. Simulated platform tests on Linux cannot establish those guarantees.

## Android and recovery

Android updates to existing files need plain UTF-8 without a BOM for atomic text updates. For a blocked binary update save both versions outside the vault, put the chosen bytes at the path and keep the other under a new name. For a blocked folder removal check all its contents first. A blocked change pauses the batch. Never clear app storage or switch vault contents during recovery. The journal lives in device IndexedDB. Changing repositories creates fresh bases, re-entering the same connection's key preserves recovery state.

### Android note deletions

A note deleted on GitHub is removed from the tablet during either kind of note sync, including notes in folders, images and other small files. The prompt for removing more than a fifth of the notes stays. Empty folders are left in place. If GitHub needs an empty folder gone, its removal still waits for you.

Avoid changing notes with another app on the same device while a sync runs. Changes made elsewhere and delivered through GitHub, such as by the AI workspace, are fine at any time.

- **How it works:** the plugin checks that the note is unchanged, moves it into the hidden folder `.forge-vault-sync-held` at the top of the vault, and reads it back. It stays there until the first sync after Obsidian has been restarted, because a slow save or an open editor could still write to it. Every sync until then looks at it again. If it changed, the new text returns as a reported conflict copy.
- **If you edit the note at that moment:** an edit saved just before the move returns as a reported conflict copy next to the old place. An edit saved just after it creates the note again under its own name. The next sync step then asks about it as an uncertain write. Approve it to keep the note and send it to GitHub.
- **After an interruption:** sync again. The plugin looks in the hidden folder first and finishes the deletion or restores an edit it finds there. If the folder or the held note has been cleared since, the sync tells you that an edit made at that moment could not be recovered, and keeps the last synced version in **Recovery versions**.
- **If the move fails:** the note stays where it is and the sync says **Pending local removal**. Back the note up, then delete it yourself or edit it to keep it.
- **If the deleted note was open:** Obsidian might treat the move as a rename and keep the editor open on the hidden note. What you type there returns as a conflict copy at the next sync. Close that editor and go on in the copy.
- **If you change only upper or lower case in the name at that moment,** of the note or a folder above it and inside Obsidian, the note returns as a reported conflict copy. If the sync is also interrupted at that moment, the note stays deleted and its synced text is in **Recovery versions**.

**Getting a deleted note back.** You should not need the hidden folder. Open **Settings → Forge Vault Sync → Recovery versions → Inspect**, find the note by name, and copy its text or download it. This works offline.

**If a sync names a held item.** The message gives its place, such as `.forge-vault-sync-held/….held`. Syncing stays stopped until this is settled.

1. If the message says something now has the old name, rename that item in Obsidian and make sure the original folder exists. Sync again. The plugin puts the held item back or finishes the deletion by itself.
2. If it says the item could not be checked, restart Obsidian and sync again.
3. Only if that keeps failing, look at the item yourself. Obsidian does not show hidden files, and many Android file managers need **Show hidden files** switched on. You can also connect the tablet to a computer by USB, if it shows hidden files there. Open the vault folder, then `.forge-vault-sync-held`. **Copy** the item out of the vault and give the copy its old name and ending, such as `.md`. Check that the copy opens. If syncing still stops, you can then delete the item the message names.

**What stays behind:** one hidden folder per vault, with a copy of each note deleted since Obsidian last started. Allow space for them. The first sync after a restart removes them, or tries again later if that fails. To restart on Android, swipe Obsidian away in the list of recent apps and open it again. The plugin never removes the folder itself, because Obsidian does not document that removing a folder spares files in it. Don't delete the copies yourself while syncing works. Before connecting another repository or starting fresh, restart Obsidian and sync once, as the new connection no longer looks at them.

**What is not certain.** Obsidian does not document how a move is ordered with its own saves, so the plugin relies on what it reads back, never on an assumed order. These cases remain:

- Text typed but not yet saved when an open note disappears is up to Obsidian. The plugin cannot see it.
- Android offers no file locks. The plugin assumes that a save begun before Obsidian restarted is no longer writing when a later sync runs. Reloading Obsidian without closing it counts as a restart here.
- Text that reaches a held note is only found at the next sync. Nothing warns you before that.
- Android cannot check a note and move it in one step. If another app on the tablet changes the note or a folder above it in the instant between, the result can be wrong. For example, a change of upper or lower case is lost and the renamed note is removed. The last synced text stays in **Recovery versions**.
- If another app puts a folder in the note's place in that instant, the plugin puts the folder back if the name is free. A note saved under that name just then could be replaced.
- Nothing is confirmed as flushed to storage, so the prompts after an uncertain write stay.

This has run only against a simulated Android vault, not on a tablet.

### Android updates and recovery

Conflict notices can repeat if interrupted before acknowledgement. A relocation notice is shown only once the commit is confirmed on main.

## Recovering an uncertain write

A successful read or later sync cannot prove that a vault write survived a power cut. After sync writes a path, any different local contents or deletion can require confirmation, including a deliberate new edit. Unchanged files and ordinary remote updates need no extra confirmation. Approve only changes you recognize. Bulk safeguards still apply.

If unsure, cancel. Back up the current file separately and inspect **Recovery versions** in settings, even offline. Compare your device, GitHub, the saved pre-write version and the intended write. An observed device version may be incomplete. Save any needed versions under separate names before restoring your chosen contents and running sync again. Text selection is for inspection and copying. Use a download for exact bytes where supported by the device.

Recovery retains distinct file contents locally in IndexedDB for the connection, even after publication. This consumes storage and can include deleted or sensitive text. A failed journal save stops sync. Save needed copies before changing repositories or clearing storage. If the journal itself is missing, inspect both sides and make backups. **Verify and connect** offers an explicit fresh start. Cancel to leave the connection alone. Starting fresh loses previous deletion history and may create extra copies.

## Library test

Use only disposable files and a disposable private repository. Do not share keys, signed download URLs, personal paths or book contents in reports.

1. With library sync off, confirm Sync now still sends annotation notes alone. Choose **All files** on desktop and **Chosen folders** on Android with `Books` on its own line. Sync two identical PDFs in Books, an EPUB elsewhere and a new 21 MiB attachment from desktop. Inspect the index and release. Expect one asset for both PDFs and only the selected books on Android. Switch to all and check the EPUB. Switch off and verify no index deletions.
2. Upload small Android PDF and EPUB files to empty root names. Compare automatically placed Windows, macOS or Linux files or manual stages byte for byte. Move each verified stage to its empty destination and sync again. Repeat under a folder. Edit a placed book and check that the next sync uploads the edit. Try a 20 MiB PDF and one a byte larger. Expect only the first to upload and computer guidance for the second. The limit is a precaution, not a measured maximum.
3. From desktop upload a known large PDF (for example 65 MiB plus 417 bytes). Record its SHA-256. Check Android progress through the middle and final short ranges. After several ranges go offline, close Obsidian, reopen it and retry online. Look for “Reusing verified bytes” and check that downloads resume at the first missing range. Repeat on desktop. Edit an abandoned partial file before retrying and confirm it stays untouched. A changed asset ID, digest, size, path, vault or connection requires fresh ranges. Record elapsed time, memory use if available, device and app versions, and any refusal or restart. A server ignoring Range may still cause Obsidian to buffer a whole response before it can be rejected.
4. Above 20 MiB, Android keeps a hidden `.forge-vault-sync-*.part` file at the vault root. The plugin checks the incoming hash and attempts a separate streamed read through the local WebView. If unavailable or mismatched, verify the staged bytes independently on a computer. Never use an incomplete or mismatched file. Back up staging files and move a verified complete one only to an empty destination, then retry. Android lacks a safe conditional rename. Desktop stages downloads requiring manual placement. A file substituted at the staging name could otherwise be linked or deleted after verification. Follow the exact source and destination shown in the results. After placing a verified file, retry and confirm there is no download, upload or removal request for it. If the local stream is unavailable, expect a verification warning. Leftover partial files require manual cleanup.
5. Rename a duplicate on desktop. Decline the missing-path prompt once, then approve and confirm the old entry disappears without a new upload. Repeat with a deletion. Remote removals and replacements of library files require manual local review. Back up the local copy outside the vault before moving it aside. Exclude a synchronized book using chosen folders and remove its index entry on the other device. Include the book again and confirm that the unchanged copy stays local without restoring the index entry.
6. Create different books under one name on both devices. Sync both. Verify the first version remains at its GitHub path and a conflict entry holds the second. Check both assets before moving the local original aside and retrying. Do not overwrite any occupied file.
7. Stage desktop versions A and B at the same destination without placing either. Remove the index entry on the other device. Place A, restart, exclude and reselect the folder and retry. Confirm A stays local and the index stays empty. A verified download awaiting placement should allow an unrelated reviewed removal. If a possible move or obstruction holds removals, check the paths listed in the results.
8. Download a small Android book, sync again and restart. Replace the disposable book with just its first few bytes. Cancel the change review and confirm the complete GitHub version survives. Repeat for a missing book. Restore the complete file, then make an intentional edit and approve the matching version. Verify that changing the file during review stops the update. Try simultaneous edits and check both versions survive.

Android keeps the protected SHA-256 even after successful readback because a power cut can leave damaged or missing bytes. Review compares the protected version, last sync, local and GitHub hashes and the main commit. Approve only changes you recognize. If uncertain, cancel and save local bytes separately. To recover a missing file, restore the verified copy from GitHub before retrying. Intentional deletion also requires the usual index removal review. Earlier Android journals may prompt for previously synchronized files because they did not distinguish completed downloads from local additions.

The library runs after a successful note pass. If a transfer stops, retry Sync now. Unconfirmed uploads are checked again against GitHub's release listing and SHA-256 digest. A failed upload that leaves a starter asset retries under a new release tag. Missing digests, blocked releases and invalid indexes can stop the pass. Inspect GitHub manually. The plugin never deletes release assets. Desktop uploads require memory for multiple copies. Each download checkpoints bytes and a checksum in device IndexedDB before appending. The full SHA-256 is checked over saved and new ranges together. A failed whole-file check clears those ranges for a fresh retry. Interrupted transfers rebuild a new hidden file from cached ranges. Allow space for both copies and any abandoned partials. A storage failure pauses sync. Cached bytes may persist after abandoning a transfer or changing connections. Small Android downloads also hold up to 20 MiB in memory for exclusive creation. Avoid files approaching device memory limits. Android may pause if a missing note could have moved to a large file and streamed comparison is unavailable.

### Mac file creation probe

1. On a stock Mac with **0.3.4** enabled, open **Obsidian → Settings → Forge Vault Sync → Mac file creation probe**. Choose **Run local probe** once. Leave the separate GitHub diagnostics closed. No token, repository, network, Terminal command or installation is needed. The button appears only on macOS desktop.
2. Wait for the result. Send the full result including all five clone lines, both child write checks and the parent mode and access results if present, macOS version and filesystem format for the startup data volume (check Disk Utility). The test runs on the volume holding `/private/tmp`. A result there says nothing about a vault on another volume. If blocked by policy, record the failure and leave security settings unchanged.
3. In Finder press **Shift-Command-G** and enter the exact printed directory. A complete run leaves ten tiny disposable files. Do not edit them during the run. The plugin never cleans up by name. Leave unexpected contents alone. Repeating the test uses a new directory.

| File | Expected bytes without a newline |
| --- | --- |
| moved | `original!` |
| stage | `decoy` |
| occupied | `keep` |
| fresh | `original` |
| node, node-copy, ordinary, ordinary-copy, unmoved, unmoved-copy | `original` |

Apple’s [XNU clone implementation](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/vfs/vfs_syscalls.c) checks for an occupied target before destination authorization, source read checks and the filesystem clone operation. EEXIST alone cannot establish clone support. Compare the four fresh destinations. Node exclusively creates and flushes `node` with requested mode 0600. The child clones that inherited descriptor before ACL setup. Compare this with the ordinary JXA file first. A wrong mode or denied ordinary write open makes an ACL comparison inconclusive. The parent measures source modes and tries write opens even after a child failure. Missing names can indicate steps the probe never reached. If ordinary succeeds and both protected sources fail, investigate permissions. If only the moved source fails, investigate the move and substitution. ENOTSUP even on ordinary suggests missing filesystem support. Only interpret errno for return −1. A bridge failure leaves the native result uncertain.

The fixed [JavaScript for Automation](https://developer.apple.com/library/archive/releasenotes/InterapplicationCommunication/RN-JavaScriptForAutomation/Articles/OSX10-10.html) program runs in system osascript with a pinned directory. Apple's [openx_np implementation](https://github.com/apple-oss-distributions/Libc/blob/main/sys/openx_np.c) passes the mode and ACL together at creation. [Darwin filesec](https://github.com/apple-oss-distributions/Libc/blob/main/gen/filesec.c) reads a mode value through a pointer and an ACL through a pointer to its handle. The probe supplies 0600 as two native bytes and checks the property in a separate buffer before creation. On protected files it requests mode 0600 and denies everyone write and append access. It tries new writable opens immediately, writes through the original descriptor, moves the source without replacement, creates a decoy at its old name and tests an occupied destination. It then uses [fclonefileat](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/man/man2/clonefile.2) without CLONE_ACL and appends to the producer to check clone independence. The destination can still inherit permissions from its parent.

**PASS** requires the Node baseline clone, both unmoved JXA control clones and their source access checks, EACCES for all three writable opens at creation, EEXIST for the occupied clone, the expected bytes and modes, denied ordinary write, append and read/write opens on the moved source, and successful equivalent opens on the clone from the plugin process. These checks never truncate or write through reopened paths. A stopped or inconclusive result identifies a test boundary. A bridge failure can prevent testing the filesystem at all. The child reads Darwin errno through JXA. If the bridge changes it, the result can be inconclusive. The parent checks the folder identity before and after inspection. Leave the folder in place throughout.

A successful run does not establish protection against an owner deliberately removing the ACL, opening a writer and restoring the ACL. The probe does not change permissions to test that case. It also does not establish crash durability, safe stage cleanup, nested path safety or existing-file replacement. No result enables publication in sync.

### Disposable Mac placement trial

The owner reported a successful 0.3.4 file creation probe on macOS 13.7.8 in `/private/tmp`. The placement trial exercises additional code. Its result never changes normal sync or authorizes another volume.

1. With **0.3.5** enabled on a Mac, open **Settings → Forge Vault Sync → Disposable Mac placement trial → Run placement trial**. Leave **Sync now**, **Run local probe** and GitHub diagnostics alone. No key, connection, installation or Terminal step is needed. Allow about 21 MiB per run.
2. Wait for **PASS** or an error. Copy the full text, macOS version and filesystem format. In Finder press **Shift-Command-G** and paste the printed folder path. Expect `Trial.md` and two distinct 5,243,397-byte fixtures named `Trial.pdf` and `Trial.epub`. The extensions test routing. These are synthetic bytes, not readable books. Each attempt can leave a hidden protected source and an empty control clone. The plugin never removes them by name. Preserve unexpected contents. A retry uses a new directory.
3. For developer checks on the target volume, set `FORGE_TRIAL_PARENT` to an absolute, physical, writable directory outside any vault on that volume. Normal sync recovery tests use the system temporary volume. Run `npx --no-install vitest run test/macTrial.test.ts test/manual.test.ts -t 'native disposable|native Mac blocks|desktop book recovery'` in the prepared checkout. Each Mac run creates fresh directories. This exercises an interrupted journal callback, retry, a moved source with a decoy, an occupied name, and recovery before and after publication using a fake GitHub server and test IndexedDB.

The trial pins a fresh private directory under `/private/tmp` for the whole run. It uses the same note and book publication methods as sync with a disposable adapter, no network and a simulated journal callback. The transfer and file operations are real. For each binary it generates a 5 MiB range and a 517-byte tail and compares against an independently precomputed SHA-256. The bundled JXA checks mode storage and access, occupied-name refusal and writable cloning in that directory. It compares the [descriptor ACL](https://github.com/apple-oss-distributions/Libc/blob/main/posix1e/acl_file.c) in [serialized form](https://github.com/apple-oss-distributions/Libc/blob/main/posix1e/acl_translate.c) with the requested ACL before streaming and before cloning. It hashes the entire flushed descriptor, waits for commit permission after journal preparation, then hashes again and clones without replacement. Destination access, directory sync and final byte checks must succeed. Interruption after commit may leave a complete file even if confirmation fails.

The negative late-edit test preserves evidence that a writer deliberately retained by bypassing the private stage ACL could race the final hash. The narrow exception above applies only to deliberate bypass. Unverified protections still stop publication. A pass cannot establish power-loss durability, safe disposal of abandoned stages or compatibility with another directory or volume. No test result automatically enables real Mac pulls.

### Normal sync changes since 0.3.4

Windows adds automatic creation, existing-file replacement (including binary and BOM files), file deletion, and root or nested empty-folder removal on supported local NTFS using handle-pinned PowerShell operations and handle-based stage/quarantine cleanup. Drive roots are excluded to avoid drive-relative paths. macOS adds automatic root creation for notes and verified PDF/EPUB files. Linux keeps automatic root creation. Android adds automatic note deletions, described above. Desktop recovery can retry eligible interrupted first note creates without a rollback prompt. Library recovery clears cached ranges when an already placed file matches both the current index and a pending write. macOS adds automatic updates and deletions, described above. Both remain pending on Linux.
