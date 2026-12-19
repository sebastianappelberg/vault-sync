# Vault Sync: notes for agents

The design is in the project document "Design: Vault Sync". This file records the failure model the note sync engine is built and reviewed against (decided by the owner on 2026-11-25). The engine was split out of this branch on 2026-12-08: its last version is at commit `53bb7fedfb3feecae7d74aa261061232be2aed6e` (see the design document's Progress section). The failure model and guarantees still apply when it comes back.

## Failure model

- **One fault at a time.** At most one of these happens during a sync and its recovery: the app stops (a crash or power cut) at any point, a GitHub answer is lost or fails, or the owner edits, moves or deletes a file mid-sync.
- **Private macOS staging exception (owner decision, 2026-12-18).** Only deliberate removal or bypass of protections on the plugin’s own private macOS staging files to alter their bytes is outside the model. This includes deliberately retaining a writable handle for that purpose. Ordinary edits (including editor saves), moves, deletion, stage substitution, occupied destinations and crashes remain covered. All vault files remain protected. The exception does not permit assuming protections succeeded, publishing by stage name, deleting a substituted file or weakening CAS. Fail closed if protection cannot be verified.
- **Scoped everyday updates/deletions on macOS, Linux, and Android (owner decision, 2026-12-18).** Because these platforms lack mandatory file write/delete share locks, simultaneous in-place edits from a separate external app to the exact same file mid-sync are outside the macOS/Linux/Android model. Automatic updates and deletions must still coordinate with Obsidian in-process, move/swap displaced files into durable quarantine (never blindly unlinking unverified files), rescue any detected pre-swap edit into a conflict copy, and fail closed on symlinks, occupied slots, or unexpected file types. Windows local NTFS retains mandatory handle locks.
- **macOS missing-subfolder `mkdirat` and nested `removeEmptyFolder` (owner decision, 2026-12-18).** Accepts the narrow POSIX race where moving a parent folder outside the vault mid-`mkdirat` (or mid-nested-`removeEmptyFolder`) can create or remove an empty folder inside the moved folder; file bytes still publish only via the pinned vault root fd with `CLONE_NOFOLLOW_ANY` and cannot escape. Linux desktop nested pulls remain manual.
- **Desktop `fsync`-confirmed writes (owner decision, 2026-12-18).** Once a desktop write and its parent directory are durably flushed (`fsync`), routine first-edit confirmation prompts (`rollback`) are not required; crash-journal recovery, conflict copies, backups, and the 20% mass-change safeguard remain enforced.
- Concurrent changes on other devices or on GitHub's `main` are normal operation, not faults.
- GitHub behaves as documented: a ref update without force refuses anything but a fast-forward, and blobs match their SHAs (the engine checks this). The vault port's `replace` is an atomic compare-and-swap.
- Scenarios that need several faults at once (say, a second crash during recovery from the first, combined with an edit to a conflict copy) are outside the model. Treat findings that depend on them as follow-ups, not blockers.

## Guarantees

- **No silent loss of a note's content.** When it's unclear which version is right, keep both: GitHub's at the path, and this device's as a conflict copy. An extra conflict copy is acceptable noise; a lost edit is not.
- An edit beats a deletion, in both directions.
- Local files change only through compare-and-swap, and pushes never force.
- A rename syncs as a deletion plus an addition. There is no rename tracking: a remote edit to a note renamed or deleted here comes back at its old path.
- Diagnostics never deletes anything on GitHub. It lists the draft releases it created (each added to the list before its creation request); the owner deletes them on GitHub, then taps **Forget it**, which only clears the list.

## Follow-ups

- Rebuild the engine as one idempotent reconcile, with model-based and crash-point tests.
- Rename tracking (a remote edit follows a note renamed here).
- The open engine review findings (F5, F15, F18, F20): case-insensitive vaults (folder and conflict-name slots, parent folders stored under another spelling) and symlinks or submodules GitHub puts at or above a note's path. Details in the design document.
