# Vault Sync: notes for agents

The design is in the project document "Design: Vault Sync". This file records the failure model the note sync engine is built and reviewed against (decided by the owner on 2026-11-25). The rebuilt idempotent reconcile engine (`src/engine/`), library sync (`src/library/`), device setup (`src/device/`), scheduler (`src/sync/scheduler.ts`), and native platform handlers for macOS, Windows, Linux, Android, and iOS (`src/sync/`) are now implemented on `main`.

## Failure model

The owner uses one device at a time and doesn't expect heavy concurrent editing. The realistic overlap is Obsidian on the desktop while the AI workspace edits notes, and those edits arrive through GitHub's `main`.

### Always covered

- Concurrent changes on other devices or on GitHub's `main`. They are normal operation, not faults.
- Anything the owner does in Obsidian on this device, at any moment of a sync: typing, saving, renaming, moving or deleting.
- Anything another program on this device did before the plugin's last check of that item: edits, moves, deletions, links, other file types, another spelling or an occupied name.
- **One fault at a time.** At most one of these happens during a sync and its recovery: the app stops (a crash or power cut) at any point, a GitHub answer is lost or fails, a local operation fails, or the owner changes a file in Obsidian mid-sync. Scenarios that need several at once (say, a rename during a move that is then interrupted, or a second crash during recovery from the first) are outside the model. Findings that depend on them are follow-ups, not blockers. Existing recovery that also handles an edit followed by a crash stays.
- GitHub behaves as documented: a ref update without force refuses anything but a fast-forward, and blobs match their SHAs (the engine checks this).

### The instant between check and act

Owner decision, 2026-12-20. This one rule replaces the earlier exceptions for single platforms and cases.

Some platforms can't check a file and act on it in one step. There, a change by **another program on the same device** is outside the model if it lands between the plugin's last check of an item and the operation that check guards, or in place while that operation runs. It doesn't matter what the change is: an edit, a move, a change of case, a swapped file type or a swapped folder. The result may be wrong, such as a lost rename, a stalled sync or an empty folder in the wrong place. Obsidian is not "another program": its own edits stay covered.

In return, every operation on a vault file must make such a race unlikely and cheap:

1. **Strongest operation available.** Use the platform's conditional, exclusive or locked operation where there is one. The rule gives no cover where one exists and isn't used.
2. **Check last.** Make the final check as close to the operation as the platform allows.
3. **Move, don't destroy.** Where check and act can't be one step, move the displaced file into quarantine instead of unlinking or overwriting it, and keep it until the journal has saved the result. Android and iOS text updates of closed notes instead use Obsidian's `adapter.process`, which compares and writes in one call.
4. **Look afterwards.** Verify the result. Handle a mismatch as a conflict or an error, and never record it as synced.
5. **Fail closed.** Refuse anything unexpected that a check does see, without blocking on it.

**For reviews:** breaking one of these five is a defect. A finding that needs another program to act in that instant, and breaks none of the five, is not a blocker and needs no new exception here or guard in the code.

### The plugin's private macOS folder

Other programs altering the plugin's own `0700` folder `~/Library/Application Support/forge-vault-sync`, or bypassing the protections on its files, are outside the model at any time. Vault files never are. The plugin must still verify that its protections took effect, never publish by stage name, and leave alone anything there that is pending, locked, non-empty, unexpected or uncertain. Cleanup may remove its own settled leftovers by name, relative to the pinned folder. Immediately before each removal it must hold the folder's exclusive lock and verify that the item is its own and empty, and for a file also regular and single-link.

### Protections that stay

These are how the platforms meet the five rules today. Don't weaken them.

- **Windows (local NTFS):** mandatory handle locks for updates, deletions and folder removal. The folder is flushed (`FlushFileBuffers`) after every name change, and before a displaced original is removed.
- **macOS:**
  - Root creation is descriptor-only (`fclonefileat` + `ftruncate(0)`), so a substituted stage is never published. An empty root note is instead created exclusively at its name, with no stage.
  - Nested creation uses `renameatx_np` with `RENAME_EXCL | RENAME_NOFOLLOW_ANY`, updates use `RENAME_SWAP | RENAME_NOFOLLOW_ANY`, and deletions use `RENAME_EXCL | RENAME_NOFOLLOW_ANY` into quarantine. All go through the pinned vault root.
  - `F_GETPATH` confirms the exact spelling before removal and after a rename.
  - Updates and deletions run inside Obsidian's `adapter.process`, so they never overlap an Obsidian save. Every open the plugin makes itself refuses links and other file types without blocking, and a named pipe that took a note's place is released.
- **Open notes (macOS, Windows, Android and iOS):** an open note is changed only at rest, and an update is made in its editor and saved by Obsidian (`src/sync/editors.ts`, public API only). Changing the file under an editor loses text when a reload crosses a save.
  - **At rest** means that nobody has typed for a moment, and that the disk, Obsidian's record of the file and every open view agree on the text the plan was made for. The plugin only looks. It never starts a save to get there, so it never writes unsaved text over anything.
  - Otherwise that note waits, without a conflict copy, and everything else syncs. An update need not land during steady typing. It lands with the sync after the last edit, and sync also looks again within 20 seconds.
  - **A deletion waits in the same way.** Obsidian empties the tabs of a file that disappears and drops their unsaved text. The check is repeated in the step that carries out the native deletion: inside `adapter.process` on macOS, and with the file locked on Windows.
    - On Android and iOS the move is asked for inside `adapter.process`, so it is next in Obsidian's queue.
    - Text typed after that, until Obsidian notices the deletion, comes back as a conflict copy.
    - A `.base` view rewrites its file in ways that can't be compared, so it doesn't hold up a deletion. What it holds beyond the file is kept as a conflict copy too.
  - For an update, one synchronous step inside `adapter.process` checks this once more, shows the update in every view and has Obsidian save it. The intent and both versions are in the journal before.
  - Only the exact text shown, read back right behind that save and then flushed, counts as landed. A refused save counts as not made. Anything else stays unconfirmed in the journal and goes through recovery.
  - **Weaker than the native change (owner decision, 2026-12-25):** another program's edit to an open note in the instant between that check and Obsidian's own write of the update is overwritten, not quarantined, as with any save in Obsidian. This covers only that case, on macOS and Windows.
  - **Android (owner decision, 2026-12-26):** there too, Obsidian's save writes the update of an open note, right behind the `adapter.process` call that compares it, no longer in the same call. Another app's edit between that read and the write was already overwritten before. The instant is now longer if other file operations were queued meanwhile, or if several tabs show the note, as each saves it. This covers only that case: another app's edit to an open note on Android in the instant before Obsidian's own write of a synced update.
  - Android has no links to refuse, no locks and no flush, and the disk's times can't be read in the same step. The text just read, Obsidian's record and the editors are compared instead. Its times can be whole seconds, so at rest there means two seconds without a change, not one.
  - **iOS (owner decision, 2026-12-28):** the same trade-off as Android's of 2026-12-26. Obsidian's save writes the update of an open note right behind the `adapter.process` call that compares it. At rest means two seconds without a change, and there are no links to refuse, no locks and no `fsync`. This covers only that case: another app's edit to an open note on iOS in the instant before Obsidian's own write of a synced update.
- **Linux desktop:** exclusive creation at the vault root. Nested pulls, note updates and note deletions are manual. Empty root folders are removed automatically only where the filesystem is verified as case-sensitive.
- **Automatic library sync (owner decision, 2026-12-29):** when automatic sync is on and **Library on this device** is set (**All files** or **Chosen folders**), eligible PDFs, EPUBs and files ≥20 MiB upload and download automatically without an extra switch.
  - **Notes come first:** note passes run between library files and between 5 MiB download ranges (checkpointed in IndexedDB), reloading the journal before continuing so nothing is overwritten or transferred twice.
  - **Owner actions wait for Sync now:** index removals, changed protected downloads, remote replacements, remote removals (also of a file edited here), conflicts and paths to move by hand are named in sync status and never block notes or other library files. No dialog opens automatically.
  - **Settling and backoff:** automatic uploads wait until `(size, mtime)` is unchanged for 2 seconds and `mtime` is at least 2 seconds old, keeping the mid-upload byte-change check. Global library failures and per-file failures back off independently (5 seconds to 5 minutes) without stopping note sync. A release or asset GitHub refuses is asked for once per backoff, for all files that need it; other files still sync.
  - **Idle efficiency:** idle polls make no extra library requests; unchanged `(path, size, mtime)` plus unchanged `.library/index.json` blob skips hashing and release requests until a change occurs or **Sync now** runs a full check.
  - **A change of selection, or turning automatic sync off, ends the pass:** nothing new is downloaded, uploaded, placed or published after it.
  - A journal that can't be saved ends the pass and is never one file's failure. The publication intent stays for the next pass to settle.
  - All existing protections stay: SHA-256 verification, journal intents, `libraryProtected`, move detection, retained GitHub assets and mobile limits.
- **Android:** only Obsidian's public API. Deletions move the note into a hidden quarantine, where it is checked again at every sync and kept until Obsidian restarts. Obsidian's tabs follow a moved note there and would later drop unsaved text, so the plugin has Obsidian look at the held note at once (an append of nothing) while it listens for what the tabs still hold. Large library downloads (> 20 MiB) stage to `.forge-vault-sync-*.part`, verify size and SHA-256 by streaming through the local WebView, save journal intent (`libraryWrites`, `libraryProtected`), hash the stage once more as the last check, move into place with `adapter.rename` (queued existence check + rename) plus a guarded zero-byte `appendBinary` for indexing, and verify afterwards. The intent is settled only once Obsidian lists the file and the cached ranges are cleared. The append is asked for together with a `stat` on either side, so they run back to back in Obsidian's queue. Only an empty file that this shows the append made, in place of one just moved or deleted, is taken away again; unreadable stages stay pending for manual verification and placement. `test/obsidian/android-paths.e2e.ts` runs these paths with Obsidian's mobile adapter on a desktop, which is not Android.
- **iOS (iPhone and iPad):** only Obsidian's public API, and only vaults in local **On My iPhone / On My iPad** storage. A vault in iCloud Drive is refused, never synced with a warning. This storage is treated as having no symlinks.
  - Deletions work as on Android: the note moves into the hidden `.forge-vault-sync-held` quarantine, is checked again at every sync and is reclaimed only after Obsidian restarts. `adapter.append(place, "")` has Obsidian close the tabs that followed it, while the plugin listens for what they still hold.
  - Large library downloads (> 20 MiB) follow the same staged, verified `adapter.rename` placement flow as Android.
  - The end-to-end tests run Obsidian's mobile adapter on a desktop, which is not real iOS.
- **Desktop writes confirmed by `fsync` (owner decision, 2026-12-18):** once a write and its parent directory are flushed, routine first-edit confirmation prompts (`rollback`) are not required. Crash-journal recovery, conflict copies, backups and the 20% mass-change safeguard remain enforced. Deleting a conflict copy is an ordinary deletion and isn't reviewed (owner decision, 2026-12-23).
- **First edits on Android and iOS:** no flush is confirmed there, so the journal keeps what each write should have left (`State.effects`). A difference from that waits for a review, except:
  - **In the same run of Obsidian** (`Vault.run`, which survives reloading only the plugin) that wrote the note and read it back. A power cut ends the run, so the difference is the owner's. What was seen then also passes after a restart, but only as exactly the same content.
  - **Once the owner's own content is published** or already on GitHub. That settles the record, as on desktop.
  - **Settled by time (owner decision, 2026-12-29):** a scan that finds exactly the written content at least 5 minutes after the write counts it as stored and settles the record (`src/engine/settle.ts`). While Obsidian is idle, a poll runs that scan once 5 minutes have passed, only if something can settle. Accepted risk: if the device took longer than that to store the file and then lost power, a damaged note could be uploaded as an edit. The good version stays in GitHub's history. This covers only that case.
  - Writes whose outcome is unknown (interrupted, failed or recovered through the journal) and manual placements are reviewed in any run and never settle by time.
- **A review holds back only its own file (owner decision, 2026-12-23):** a missing file, an uncertain edit or an older download stays as it is on both sides, with its tracking record, until the owner decides. Everything else keeps syncing. Only bulk changes, manual pulls, a missing key and a missing journal pause automatic sync. The 20% safeguard counts held files too, as if they were approved.

## Guarantees

- **No silent loss of a note's content.** When it's unclear which version is right, keep both: GitHub's at the path, and this device's as a conflict copy. An extra conflict copy is acceptable noise; a lost edit is not.
  - Changes to different lines are merged into one note. For neighbouring lines that holds only in prose (`.md`, `.markdown`, `.txt`), not when both sides changed the frontmatter or fenced code, and only when the order of the result is clear. Changes to the same line, or lines added on both sides of one place, stay a conflict.
- An edit beats a deletion, in both directions.
- Local files change only through compare-and-swap or, where the platform has none, under the five rules above. Pushes never force.
- A rename syncs as a deletion plus an addition. There is no rename tracking: a remote edit to a note renamed or deleted here comes back at its old path.
- Diagnostics never deletes anything on GitHub. It lists the draft releases it created (each added to the list before its creation request); the owner deletes them on GitHub, then taps **Forget it**, which only clears the list.

## Follow-ups

- Rename tracking (a remote edit follows a note renamed here).
