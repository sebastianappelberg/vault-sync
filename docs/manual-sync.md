# Two disposable device trials

Use only synthetic files, one disposable vault per device and one dedicated private GitHub repository. Keep other sync tools and outside editors off. Use the same data for both rounds. Stop and save separate copies if anything unexpected changes. The [optional reference](#optional-reference) is for troubleshooting.

## Round 1 — Everyday sync

Use Obsidian 1.11.4 or later with default vault settings (a custom configuration folder is fine) on a Mac (local APFS on the home volume), Windows (local NTFS subfolder) and at least one mobile device:

- **Android:** a vault in internal shared storage under `/storage/emulated/0/`.
- **iPhone or iPad:** a vault in local **On My iPhone** or **On My iPad** storage, never in iCloud Drive, which the plugin refuses. Create the vault with **Store in iCloud** off. The Files app then shows it under **On My iPhone → Obsidian** (or **On My iPad**). Deleting the Obsidian app also deletes these vaults.

"The mobile device" below means either. With both, do its steps on each. Install the same version of [Forge Vault Sync](#installation-and-status) on every device for both rounds. Initialize `main` with a README.

1. **Connect the desktops independently.** On the Mac, enter `owner/repository` under **Private repository** in Forge Vault Sync settings. Choose **Create key** (366 days). On GitHub manually choose **Only select repositories**, select just the test repository and check Contents read and write access. Enter the key under **Separate sync key**, name the device and choose **Verify and connect**. Connect Windows to the same repository with its own key and a distinct name.
2. **Add the mobile device from the Mac.** In the connected Mac vault, choose **Settings → Forge Vault Sync → Add a device** or run **Add a device** from the command palette. **Create setup link** displays an encrypted link and QR code. Use the mobile device’s camera to scan the QR code. If it can’t scan or the link won’t open, go to **Settings → Forge Vault Sync → Add a device** in the disconnected mobile vault and paste the encrypted link. On the Mac, choose **Show separate code**. Keep the two parts private and separate. Enter the code on the mobile device and choose **Review setup**. Confirm the repository and a distinct device name, then **Verify and connect**. Automatic sync should still be off and no notes should have moved.

   **The Mac and the mobile device now share one key.** The link and code can be reused together while that key works. Never include either part or the QR code in reports. Revoking the key affects every device using it.
3. **Establish a baseline.** Create 15 short Markdown notes on the Mac. Run **Sync now** there, then on Windows and the mobile device. Check that the README and notes match everywhere. Leave the library off. Enable **Automatic note sync on this device** on every device. Create `Trips/First.md` on Windows, wait for it on GitHub, then rename it in Obsidian. If sync pauses for review, run **Sync now** and approve only your own change. Check that only the new path remains everywhere.
4. **Work across devices.** Edit one note on GitHub’s `main` while typing in another on the Mac. Bring the mobile device’s Obsidian back to the foreground. Both edits should arrive. Go offline on the mobile device, edit a third note and let sync retry. Reconnect and check that the edit reaches Windows. Use **Show sync status** to see retry and recovery without starting a run. Expect no permanent indicator or routine pop-ups. An idle poll should make no commit.
5. **Keep both edits.** Turn automatic sync off everywhere and let any run finish. Change the same line differently on GitHub and the Mac. (Changes to different lines of a note, even neighbouring ones, are merged instead.) Sync the Mac, restart Obsidian there and open plugin settings → **Note conflicts → Review**. Compare the original (GitHub text) and copy (Mac text) with `main`. **Mark reviewed** should clear just the report. Sync the other devices and confirm both files survive.

## Round 2 — Recovery and library

1. **Back up and review.** Keep automatic sync off. Copy the settled vault files outside all vaults and verify that the notes open.
2. **Cancel a bulk removal.** On `main`, delete five of the original 15 notes together. On the mobile device choose **Sync now** and cancel the removal review. All five should still be local. Retry, check the exact paths and approve. Only those five should disappear.
3. **Restore two notes.** Offline on the mobile device, open **Recovery versions → Inspect** in plugin settings. Save one deleted note outside the vault. On iPhone or iPad use **Share / Save copy**, or select and copy the text. Take a different deleted note from the independent backup. Compare both against the originals, then put them in the vault under fresh names. Reconnect, sync the mobile device and both desktops, and check both restored texts on every device and GitHub.
4. **Interrupt a download.** On Windows put a synthetic PDF around 65 MiB in `Books` and record its size and SHA-256. Select **Chosen folders** under **Library on this device** on Windows and the mobile device, entering `Books` on its own line. Sync Windows and compare `.library/index.json` with the source. Sync the mobile device, go offline after several 5 MiB ranges, close Obsidian, reopen online and retry **Sync now**. Look for **Reusing verified bytes**.
5. **Verify and place.** When the device can stream the hidden stage back and verify its full size and SHA-256, it moves the file into place at the empty destination automatically and indexes it in Obsidian, leaving no `.part` file. If something already occupies the destination, move it aside and retry **Sync now**; the verified stage is kept. If the device cannot read the stage back to verify it, stop and check its full byte count and SHA-256 on a computer before moving the complete file to the listed empty destination. The Files app on iPhone and iPad doesn't show the stage; there, copy the original PDF from the computer to the listed destination instead, or see [library recovery](#library-recovery). Sync again and expect no repeat transfer or removal.

Record OS, Obsidian and plugin versions, unexpected behavior and sanitized messages only. Omit keys, setup links, QR codes, separate codes, signed URLs, personal paths and contents. Revoke test keys and discard disposable data when finished.

## Optional reference

### Installation and status

The plugin requires Obsidian 1.11.4 or later, whose secret storage keeps the key. [Install it](../README.md#installation) from **Settings → Community plugins → Browse**. For a manual install or a local build, copy `main.js`, `manifest.json` and `styles.css` to `<config-folder>/plugins/forge-vault-sync/` in each vault and enable the plugin. `<config-folder>` is the vault's configuration folder: `.obsidian`, or the custom one you chose. If you later switch away from a custom folder whose name doesn't start with a dot, move the old folder out of the vault or delete it before the next sync. Otherwise its contents, including plugin settings, would sync to GitHub. **Verify and connect** checks write access with an unreferenced empty Git blob. Keep [Diagnostics](device-test-checklist.md) on a separate test repository and key.

For independent revocation, create a separate key on each device. If GitHub reports an expiry date, the plugin warns when 14 days or fewer remain. Use **Renew sync key** and **Verify and connect** for the same repository to preserve sync history. Replace a shared key on every device using it before revoking the old one.

Automatic note sync starts off for new connections. Enabling it starts a run. Startup, return to the foreground, reconnect and edits settling for about two seconds trigger sync. Idle polling is conditional, about every 20 seconds. On Android and iOS, one idle poll also scans the notes about five minutes after a sync that wrote some, to confirm that they are intact. On desktop, automatic sync keeps running while Obsidian is covered or minimised (subject to Chromium's background timer rate) and checks GitHub promptly when the window becomes visible or focused. On Android and iOS, automatic sync pauses while the app is in the background and checks visibility again on focus, edits, reconnect or when status is shown. Retries back off from five seconds to five minutes. A file that waits because it is open is looked at after each edit, and at least every 20 seconds. **Show sync status** in settings or the command palette shows session history. A successful full note pass updates the success time. Unchanged polls and skipped paths do not. The last retry reason stays after recovery, marked as resolved.

Bulk reviews and manual pulls pause automatic runs. A missing file, an uncertain edit or an older download holds back only itself: the status names it, other notes keep syncing, and **Sync now** asks about it. **Paths skipped** also allows other notes to continue. When **Library on this device** is set, automatic sync also transfers eligible library files in the background after notes, waiting for new or edited files to settle before uploading. Library removals, replacements, conflicts, changed protected downloads and manual placements wait for **Sync now**, named in status without blocking notes or other files. Use **Sync now** for details, approvals and a full check. Conflict and recovery notices can still appear. Turning off scheduling lets the current run finish.

### Upgrading to 0.3.12 or later

A vault first synced with 0.3.10 or earlier can stop with **Unsupported journal**, even if it has since run 0.3.11. Nothing is reset or deleted, but **Verify and connect** cannot continue in that vault. Back up the old vault and GitHub separately, connect a new empty vault to the same repository and choose **Sync now**. Then compare it with the old vault and copy over anything that never reached GitHub. Keep the old vault until you have checked everything.

After a downgrade to 0.3.11, recovery versions saved by 0.3.12 or later stay on the device but are not shown. Install the newer version again to see them.

### Bulk review and history

A history warning means the plugin could not verify that `main` includes the recorded commit. On computers, versions before 0.3.13 could show it by mistake right after an upload. If it persists in 0.3.13 or later, check the branch history before retrying. Keep the journal intact.

With at least five files on the affected side, changes to more than a fifth trigger review for incoming replacements and removals or outgoing deletions. Matching additions can offset deletions for moves. Files waiting for their own review count too. Renames sync as removal plus addition. An edit beats a deletion, so a remote edit can restore the old name.

### Recovering an uncertain write

Cancel an unexpected review. Save device and GitHub copies separately. In **Settings → Forge Vault Sync → Recovery versions → Inspect**, compare saved versions offline with the intended change. An observed version can be incomplete. Use **Select for copying** for text or **Download copy** for exact bytes where supported. On iPhone and iPad use **Share / Save copy** for exact bytes, including binary files. Restore under a fresh name first, check the file, then sync. Approve only intentional differences.

Flushed Mac, Windows and Linux writes generally skip routine first-edit confirmation. Android and iOS confirm no flush, so a power cut can damage a note that sync has just written. There, edits and deletions sync without a question while the same run of Obsidian goes on, and once your own version is on GitHub. Sync asks only if it first finds a difference after Obsidian has restarted, and has not yet found the note intact at least 5 minutes after writing it. Windows versions up to 0.3.13 did not flush the folder, so a note they downloaded can still ask once after an upgrade, at its next edit or deletion. Interrupted writes and older downloads can still need review. On Mac, Windows and Linux, deleting a conflict copy syncs like any other deletion. Its text stays in **Recovery versions** on the device that created it and in the GitHub history. **Note conflicts → Review** lists reports for this device and connection. **Open** shows the current file. If absent, check recovery versions and GitHub for a copy awaiting placement.

Recovery versions and pending work live in device IndexedDB. They can include deleted text and consume space. Keep independent backups. A failed journal save stops sync. If the journal is unsupported, keep device storage intact and back up the vault and GitHub separately. If the journal is missing, preserve both sides before considering a fresh start through **Verify and connect**. Starting fresh loses deletion history and can restore removed files or produce extra copies. Avoid clearing storage or changing repositories during recovery.

### Desktop compatibility

Keep a fixed vault root, default settings (apart from a custom configuration folder, if you use one) and a small vault with no links. The plugin scans snapshots and reads eligible notes into memory. Avoid changes by other programs on the same device during sync.

| Desktop | New notes | Note updates and deletions | New PDFs and EPUBs |
| --- | --- | --- | --- |
| Windows local NTFS | Root and nested | Automatic | Root and nested |
| Supported macOS APFS | Root and nested | Automatic | Root and nested |
| Supported Linux | Root only | Manual | Root only |
| **Sync with manual pulls** | Manual | Manual | Manual |

Automatic creation requires an empty destination. All desktops can upload edits. **Sync with manual pulls** stages library downloads and offers note pulls for review. Independent uploads can finish while pulls wait. Changes involving deletions may wait together.

1. Review the main commit, exact paths, device contents and proposed versions in the results. Expand each entry to select text or **Download copy**. Save outside the vault under fresh names. Rename the random `.bin` downloads to the listed filenames. Use downloads to preserve line endings and binary bytes. If either side changed, run sync again for a new review.
2. Keep independent backups. Place any conflict copy first. Check each folder for links and exact spelling. Move previous files aside and place proposed versions only at empty names. For removals, inspect and move the unchanged file outside the vault. Never remove a nonempty folder. Finish placement before retrying.
3. Run **Sync now**. Exact matches need no upload. A merge or conflict copy may need publishing. Cancel unexpected deletion, rollback or stale download prompts and compare backups. The journal keeps versions and fingerprints of offered files. It cannot recognize every edited, renamed or reformatted download.

Linux automatic root creation needs `O_TMPFILE`, hard links, directory sync, `/proc` and permission to run `/usr/bin/gnuln -LT`, `/usr/bin/python3` or GNU `/usr/bin/ln -LT`. The plugin writes an unnamed file, verifies book bytes by SHA-256, syncs the file, links once without overwriting and syncs the directory. After interruption check whether a complete file appeared. Back up leftover stages from older versions. Named library stages still require manual verification and placement.

Windows requires a fixed local NTFS drive, a vault below the drive root and access to built-in Windows PowerShell with native bindings. The helper rejects reparse points, locks directories and verifies exact spelling, file type and bytes. It flushes and rehashes the locked stage before publication, then flushes the folder after each change. Replacements move the locked original into quarantine and publish without overwriting. Deletions and empty-folder removals use handle locks too. After interruption preserve hidden `.part` files separately and let the journal guide recovery. Restore access if PowerShell is blocked.

Linux leaves nested pulls pending. Only empty root folders on verified case-sensitive volumes can be removed automatically.

### Interrupted note creation

On desktop, an interrupted first creation can retry without a rollback prompt while its journal is intact. The original bytes must still match GitHub, the slot must be free, and the platform must support atomic creation there. Recovery uses the same exclusive operation. Existing versions, changed bytes and earlier rollback records retain their review protections.

### macOS creation limits

For a new nonempty root note or selected PDF/EPUB, **Sync now** uses the bundled script through macOS `/usr/bin/osascript`. No separate setup or diagnostic pass is needed. Use a fixed, physical vault path on local APFS on the same volume as your home folder’s Library. Each attempt pins both directories, checks vault access and directory sync, tests no-replace and writable cloning in private storage and verifies the open source’s mode and deny-write ACL before content. It rechecks directory identities and protection and clones from the verified descriptor to the pinned vault without replacement. The note intent precedes creation. For books the verified download and current GitHub head precede the durable write intent. A failed confirmation can leave a complete file. Compare before retrying. Use **Sync with manual pulls** for unsupported paths, other volumes, blocked scripts or failed checks. Keep system protections enabled.

During transfer the private directory and file have deny-delete ACLs from creation to block renaming either into the vault. The producer also verifies the append-only flag and a single link before accepting data. After the last write it clears the file’s append-only flag and retains write and append denial. A failed transfer can leave the file locked and the directory retains its delete restriction until cleanup.

Each attempt uses a new private folder, described next. A stopped attempt can leave a hidden `0600` protected partial or complete plaintext copy there, so budget up to the file size per attempt. The plugin never truncates a moved source. If your notes are sensitive, check [what can remain](#macos-private-folder) there after an interrupted sync.

### macOS private folder

Note creation, updates, deletions and book downloads work in `~/Library/Application Support/forge-vault-sync`. The plugin creates it on first use with mode `0700`, plus one fresh `forge-sync-*` folder inside it per change. It refuses to sync automatically, before touching a note, if that folder is a link, belongs to someone else, is open to other users, is inside the vault or is on a different volume than the vault. The error says which. It checks the folder's owner, mode and type again before each update or deletion uses its folder, and before recovery reads or empties anything held there.

**What can remain.** After each sync the plugin removes this vault's finished folders that hold nothing but its own empty files. It keeps a folder that an interrupted change still needs, that a running helper still uses, that belongs to someone else, or that is no longer private. It also keeps a folder that holds any bytes, an unexpected name, someone else's file, a file with a second link or anything but regular files. So after a crash the previous or incoming text of a note, or a partial download, can stay there for good. Other apps running as you can read it, and Time Machine may include it in backups. If you move or delete a vault, its last folders stay too. After about two seconds cleanup looks at no further folder, starts no further batch and leaves the rest for the next sync. A batch that hangs is stopped after five seconds.

Don't put anything of your own in this folder. The plugin checks each item just before removing it by name, but macOS can't combine the check and the removal. If another program swaps an item in between them, the swapped-in item can be deleted. On 2026-12-20 the owner placed that case outside the failure model, for this cleanup only. Vault files are never covered.

**To look inside**, choose **Go → Go to Folder** in Finder and enter `~/Library/Application Support/forge-vault-sync`. Finder hides the Library folder otherwise. The files' names start with a dot, so press **Command-Shift-Period** to show them. Leave uncertain or nonempty items alone.

An empty root note is complete the instant exclusive creation succeeds. The plugin syncs the handle and checks the result without further writes or cleanup. This does not apply to a note containing even a newline.

### macOS updates and deletions

An update swaps the note with a verified copy, and a deletion moves it out. Either way the previous note lands in a fresh folder inside the [private folder](#macos-private-folder), which is created and flushed before the journal names it and before anything moves. The previous note stays there whole until the journal has saved the result. Only then does the plugin empty it. If another app edited the note just before the move, even by emptying it, the edit returns as a reported conflict copy, also after an interrupted sync. Anything that is not a regular note, such as a folder moved into its place, is put straight back.

A note that is open in Obsidian is updated in its editor instead, on Windows too, once you pause typing and Obsidian has saved your text. Obsidian then saves the update. Nothing is moved then, so another app's edit in the instant before that save is overwritten. A deletion of an open note waits in the same way, and an edit you make meanwhile keeps the note. What you type in the instant it goes returns as a conflict copy.

Until then only that file waits, also if Obsidian can't save it or the file is open where the update can't be shown. **Show sync status** then names it. Pause typing, click outside a canvas card or close the file.

Obsidian's own saves wait while a note changes, so Obsidian can pause briefly for each updated or deleted note. Avoid editing the same file in another app during a sync.

Obsidian opens the note itself just before each change, and the plugin can't control how that read opens it. It matters only if another program replaces the note at that moment with a named pipe (FIFO), a special file that makes its reader wait:

- **Named pipe at the note's path:** the plugin normally ends the wait, changes nothing and skips the note. If it can't, the sync stops and names the note.
- **Symlink to a named pipe:** the plugin does not end this wait. The sync never finishes, no error appears, and later saves in Obsidian can stall too. On 2026-12-20 the owner placed such stalls outside the failure model. No synced content is lost or overwritten.

If a sync stops with that error or never finishes, copy any unsaved text out of Obsidian, then quit it, using Force Quit if needed. Move the pipe or symlink out of the vault, reopen Obsidian and sync again.

If a sync reports that an item may be held in a private folder, choose **Go → Go to Folder** in Finder and paste the folder's path from the message, because Finder hides the Library folder. Press **Command-Shift-Period** to show hidden files, then move the item ending in `.held` back into the vault under its own name. Syncing stays stopped until then.

If Obsidian stops during a change, the Mac helper can finish that change on its own. It holds a lock on the private folder until it exits, and recovery changes nothing while that lock is held. The sync then says that the change is still running. Wait a moment and sync again. If it continues, preserve the files and investigate the running helper before retrying.

If a sync was interrupted and that folder, or only the files in it, has since been cleared, the next sync checks the note. If it is unchanged, nothing was lost. If the folder is gone and the note differs, or nothing is held but the update or deletion did happen, the plugin reports that any edit made at that moment could not be recovered, keeps the previous and incoming versions in its journal and continues. No conflict copy exists in that case.

Known limit: such an edit is really lost only if another app changed the note in the instant before it moved, the sync was then interrupted, and someone or something deleted the private folder before the next sync. That takes more than one fault at once, which is outside the current failure model. macOS does not clear this location by itself.

### Android and iOS recovery

On iPhone and iPad, keep the vault in local **On My iPhone** or **On My iPad** storage. The plugin refuses a vault in iCloud Drive. The built-in **Files** app never shows names that start with a dot, such as `.forge-vault-sync-held` and `.forge-vault-sync-*.part`. Use **Recovery versions → Inspect** in the plugin settings instead, with **Share / Save copy** for binary files.

On Android and iOS, updates to existing files need plain UTF-8 without a BOM for atomic text updates. For a blocked binary update save both versions outside the vault, put the chosen bytes at the path and keep the other under a new name. For a blocked folder removal check all its contents first. A blocked change pauses the batch. A note that is open in Obsidian is updated in its editor, once you pause typing and Obsidian has saved your text. Until then only that note waits, and **Show sync status** names it. Never clear app storage or switch vault contents during recovery. The journal lives in device IndexedDB. Changing repositories creates fresh bases, re-entering the same connection's key preserves recovery state.

### Android and iOS note deletions

Remote removals include nested notes and small attachments. Empty folders stay in place. If one blocks a new file, check its contents before moving it aside.

- **How it works:** the plugin checks that the note is unchanged, moves it into the hidden folder `.forge-vault-sync-held` at the top of the vault, and reads it back. It stays there until the first sync after Obsidian has been restarted, because a slow save or an open editor could still write to it. Every sync until then looks at it again. If it changed, the new text returns as a reported conflict copy.
- **If the note is open:** the deletion waits until you pause typing and Obsidian has saved your text. An edit you make meanwhile keeps the note. Then its tabs close. What you type in the instant it goes returns as a conflict copy.
- **If you edit the note at that moment:** an edit saved just before the move returns as a reported conflict copy next to the old place. An edit saved just after it creates the note again under its own name. The next sync step sends it to GitHub. The same text can return as a conflict copy too.
- **After an interruption:** sync again. The plugin looks in the hidden folder first and finishes the deletion or restores an edit it finds there. If the folder or the held note has been cleared since, the sync tells you that an edit made at that moment could not be recovered, and keeps the last synced version in **Recovery versions**.
- **If the move fails:** the note stays where it is and the sync says **Pending local removal**. Back the note up, then delete it yourself or edit it to keep it.
- **If a tab stays open on the hidden note:** Obsidian treats the move as a rename, and the plugin then has it close the tab. If that fails, what you type there returns as a conflict copy at the next sync. Close that editor and go on in the copy.
- **If you change only upper or lower case in the name at that moment,** of the note or a folder above it and inside Obsidian, the note returns as a reported conflict copy. If the sync is also interrupted at that moment, the note stays deleted and its synced text is in **Recovery versions**.

**If a sync names a held item.** The message gives its place, such as `.forge-vault-sync-held/….held`. Syncing stays stopped until this is settled.

1. If the message says something now has the old name, rename that item in Obsidian and make sure the original folder exists. Sync again. The plugin puts the held item back or finishes the deletion by itself.
2. If it says the item could not be checked, restart Obsidian and sync again.
3. Only if that keeps failing, look at the item yourself. Obsidian does not show hidden files, and neither does the Files app on iPhone and iPad.
   - **On either system,** first save the last synced version from **Recovery versions → Inspect**. A later edit may exist only in the held item, so don't delete that item before you have a copy of it.
   - **To reach the item on Android,** use a file manager with **Show hidden files** switched on, or connect the device to a computer by USB, if it shows hidden files there.
   - **To reach it on iPhone or iPad,** connect to a computer by USB and open Obsidian's files in Finder, or use a third-party file manager, if it shows hidden files.

   Open the vault folder, then `.forge-vault-sync-held`. **Copy** the item out of the vault and give the copy its old name and ending, such as `.md`. Check that the copy opens. If syncing still stops, you can then delete the item the message names.

**What stays behind:** one hidden folder per vault, with a copy of each note deleted since Obsidian last started. Allow space for them. The first sync after a restart removes them, or tries again later if that fails. To restart on Android, swipe Obsidian away in the list of recent apps and open it again. On iPhone and iPad, open the app switcher (swipe up from the bottom edge and pause, or double-click the Home button), swipe Obsidian up and off the screen, then open it again. Just switching to another app is not a restart. The plugin never removes the folder itself, because Obsidian does not document that removing a folder spares files in it. Don't delete the copies yourself while syncing works. Before connecting another repository or starting fresh, restart Obsidian and sync once, as the new connection no longer looks at them.

**What is not certain.** Obsidian does not document how a move is ordered with its own saves, so the plugin relies on what it reads back, never on an assumed order. These cases remain:

- This was tested with Obsidian's mobile code on a computer, not yet on an Android device, iPhone or iPad. Text typed in the last seconds before the system itself stops Obsidian can still be lost, as without this plugin.
- If another app changes an open note in the instant before Obsidian saves an update into it, that change is overwritten.
- Android and iOS offer the plugin no file locks. The plugin assumes that a save begun before Obsidian restarted is no longer writing when a later sync runs. Reloading Obsidian without closing it counts as a restart here.
- Text that reaches a held note is only found at the next sync. Nothing warns you before that.
- The plugin cannot check a note and move it in one step on Android or iOS. If another app on the device changes the note or a folder above it in the instant between, the result can be wrong. For example, a change of upper or lower case is lost and the renamed note is removed. The last synced text stays in **Recovery versions**.
- If another app puts a folder in the note's place in that instant, the plugin puts the folder back if the name is free. A note saved under that name just then could be replaced.
- Nothing is confirmed as flushed to storage. So sync still asks about a recently written note that differs after a restart, and about any write that failed or was interrupted.

### Library recovery

When automatic sync is on and **Library on this device** is set, eligible library transfers run automatically after notes, with note passes interleaved between files and between 5 MiB download ranges. Choosing **All files** or changing **Chosen folders** triggers a run soon after the choice (after typing settles for folders). Automatic uploads wait until file size and modification time settle for two seconds, and still re-check bytes before publishing. A file whose modification time is in the future waits until that time has passed and is named in status; **Sync now** uploads it at once. A file edited here but removed from the library on GitHub also waits for **Sync now**, which uploads the edit. Idle checks skip hashing and release requests when path, size, modification time and `.library/index.json` are unchanged; **Sync now** always runs a full check. Library failures (offline, rate limit or one bad file) back off separately from 5 seconds to 5 minutes without stopping note sync. Changing the selection ends a running transfer before anything else is downloaded, placed or published. Downloads checkpoint 5 MiB ranges and checksums in device IndexedDB. A retry can rebuild a new hidden file from verified ranges. A changed transfer identity requires fresh ranges. A failed whole-file SHA-256 check clears the ranges for retry. Allow space for cache, staging and abandoned partials. A storage failure pauses sync. Cached bytes can outlive a connection. Desktop uploads need memory for multiple copies. A server ignoring range requests may cause a whole response to be buffered.

Android, iPhone and iPad can create new downloads up to 20 MiB in memory. Larger downloads stage to a hidden `.forge-vault-sync-*.part` at the vault root. The plugin checks incoming bytes, streams the stage back through the local WebView to verify its full size and SHA-256, saves the write intent in the journal, moves the verified stage into place when the destination is empty in every spelling, and verifies the result. If the destination is occupied, it leaves the existing file untouched, keeps the verified stage, and reports it so you can move the obstacle aside and retry. If the device cannot stream the stage back for verification, the file is never moved automatically; independently verify the full stage on a computer before manual placement. A matching external hash cannot make the device confirm a file it cannot read. Preserve changed or uncertain partials. Never place incomplete or mismatched bytes.

On iPhone and iPad the Files app hides the `.part` file, and **Recovery versions** does not include it. If a download over 20 MiB cannot be verified on the device, choose one:

- **Transfer on a computer:** sync the book there, check its SHA-256 against the results, then copy it to the listed empty destination in the vault under **On My iPhone** or **On My iPad**. Run **Sync now** on the device. The hidden partial stays and takes up space until you remove it as below.
- **Reach the hidden file:** open Obsidian's files in Finder over USB, or use a third-party file manager, if it shows hidden files. Verify the stage on a computer and place it as above.

Remote replacements and removals require local review. Back up the current file outside the vault before moving it aside. For conflicting books, check both index entries and assets first. Approving removal drops an index entry and retains the release asset.

Android and iOS keep the protected SHA-256 even after successful readback because a power cut can leave damaged or missing bytes. Review compares the protected version, last sync, local and GitHub hashes and the main commit. Approve only changes you recognize. If uncertain, cancel and save local bytes separately. To recover a missing file, restore the verified copy from GitHub before retrying. Intentional deletion also requires the usual index removal review.

Unconfirmed uploads are checked against the release listing and SHA-256 digest. A starter asset left by a failed upload can trigger a retry under a new release tag. Missing digests, blocked releases or invalid indexes can stop the pass. Inspect GitHub before retrying.
