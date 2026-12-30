# Forge Vault Sync

An Obsidian plugin for syncing notes and optional library files through a private GitHub repository.

**Keep an independent backup** of your vault, made before you connect an existing vault and before you approve any removals. Sync is not a backup.

Note sync includes visible notes, small attachments and deletions. Paths that start with a dot and the vault's Obsidian configuration folder (`.obsidian` or a custom one) stay out. **Automatic note sync on this device** starts off. Enable it for startup, reconnect, settled edits, selected library files and periodic checks. Desktop keeps syncing while Obsidian is in the background; Android and iOS pause in the background and resume on return. **Show sync status** opens a live view on demand. Use **Sync now** for reviews, manual placements and a full check.

**If your configuration folder's name doesn't start with a dot,** such as `obsidian-config`, and you later switch Obsidian to another one, move the old folder out of the vault or delete it before the next sync. It is an ordinary visible folder from then on, so its contents, including plugin settings, would sync to GitHub.

## Installation

Forge Vault Sync requires Obsidian **1.11.4** or later.

1. In Obsidian, open **Settings → Community plugins → Browse** and search for **Forge Vault Sync**.
2. Choose **Install**, then **Enable**.

To install it by hand instead, download `main.js`, `manifest.json` and `styles.css` from this repository's latest GitHub Release into `<config-folder>/plugins/forge-vault-sync/` in your vault, where `<config-folder>` is `.obsidian` unless you changed it. Restart Obsidian and enable the plugin under **Settings → Community plugins**.

## Platform support

| Platform | Vault location | What syncs automatically |
| --- | --- | --- |
| macOS | Local APFS, on the same volume as your home folder | Note creation, updates and deletions |
| Windows | Local NTFS, in a folder below the drive root | Note creation, updates and deletions |
| Linux | Local filesystem | Uploads and new notes at the vault root. Pulled notes in subfolders, updates and deletions are manual |
| Android | Internal shared storage | Note creation, updates and deletions |
| iPhone and iPad | Local **On My iPhone** or **On My iPad** storage. Vaults in iCloud Drive are refused | Note creation, updates and deletions |

On Android, iPhone and iPad, only plain UTF-8 files without a BOM can be updated in place, and deleted notes are kept in a hidden folder until the first sync after Obsidian restarts. See [desktop requirements](docs/manual-sync.md#desktop-compatibility) and [Android and iOS recovery](docs/manual-sync.md#android-and-ios-recovery).

## Connect devices

Create a private GitHub repository with a README on `main`. A repository without a commit won't work. In Forge Vault Sync settings, enter the **Private repository** and choose **Create key**. On GitHub manually choose **Only select repositories** and limit the key to that repository. Enter it under **Separate sync key** and choose **Verify and connect**. **Renew sync key** preserves history for the same repository.

Each device can have its own key. To share one instead, choose **Settings → Forge Vault Sync → Add a device** in the connected vault (also available from the command palette) and follow [the setup steps](docs/manual-sync.md#round-1--everyday-sync) (step 2 there). Keep the encrypted link or QR and the separate code private and apart. Never include either in reports. Together they remain reusable while the key works. Revocation affects all devices using it.

## Recovery

Keep an independent backup before connecting an existing vault, upgrading or approving removals. Vaults first synced with 0.3.10 or earlier may need a [fresh start](docs/manual-sync.md#upgrading-to-0312-or-later). [Review unexpected changes](docs/manual-sync.md#bulk-review-and-history) against that backup and `main`. Cancel if unsure. After a restart, open **Note conflicts → Review** in plugin settings on the device that reported the conflict. **Recovery versions → Inspect** lets you [save recorded versions offline](docs/manual-sync.md#recovering-an-uncertain-write) before restoring anything.

## Optional library sync

**Library on this device** starts off for every new connection. Choosing **All files** or **Chosen folders** uploads and downloads eligible PDFs, EPUBs and new files of at least 20 MiB in scope automatically when automatic sync is on, or on **Sync now**. Enter exact folder paths such as `Books/Work`, one per line. Selection applies in both directions. Annotation notes still sync separately. Removals, replacements, conflicts, changed protected downloads and paths needing manual placement wait for **Sync now** without blocking notes or other library files.

PDFs, EPUBs and new attachments of at least 20 MiB go to private releases tagged `library-0001`, `library-0002` and so on. Already tracked notes stay in Git. The Git file `.library/index.json` maps each path to `{sha256, size, asset}`, where size is in bytes and asset is `library-0001/<sha256>.pdf` or similar. Identical bytes with the same extension share an asset. Moving a file normally changes just the index. Review missing paths before approving removals. **Assets remain on GitHub**, including after index removal.

Android, iPhone and iPad upload PDFs and EPUBs up to 20 MiB. Larger files must be uploaded from a computer. Downloads over 20 MiB are staged, verified by SHA-256 on the device, and moved into place automatically when the device can stream the stage back for verification; otherwise they stay pending for manual verification and placement. Supported Macs and Windows PCs can place new PDFs and EPUBs even in subfolders. Linux can place them at the vault root. See [library recovery](docs/manual-sync.md#library-recovery) for interrupted transfers and verification.

## Network and privacy

- **GitHub only:** the plugin sends requests only to `api.github.com` and `uploads.github.com`, to sync with your own private repository. GitHub may redirect a library download to its own file storage. **Create key** opens GitHub's key page in your browser.
- **Your key:** you need a GitHub account and a fine-grained personal access token limited to that repository. The token is kept in Obsidian's secret storage, not in the plugin's settings file. It leaves the device only in requests to GitHub, or encrypted in a setup link you create with **Add a device**.
- **Your files:** they are stored in the repository as ordinary files, without end-to-end encryption. Commit messages include the device name you choose.
- **Nothing else:** no telemetry, analytics, ads, external servers or other third-party accounts.

## Desktop system helpers

Obsidian's plugin API can't lock files or replace them atomically. On desktop, the plugin therefore runs programs from fixed system locations to change vault files safely. It starts them directly with scripts bundled in the plugin and never builds a shell command from file names or note content.

- **macOS:** `/usr/bin/osascript` (JavaScript for Automation). It also uses a private folder **outside the vault**, `~/Library/Application Support/forge-vault-sync` (mode `0700`), to stage new versions and hold replaced ones. After an interrupted sync, note text [can remain there](docs/manual-sync.md#macos-private-folder).
- **Windows:** the built-in `powershell.exe`, for Win32 file locks.
- **Linux:** `/usr/bin/gnuln`, `/usr/bin/python3` or `/usr/bin/ln`, to create files without overwriting. `/usr/bin/python3` also removes empty folders.

On Android, iPhone and iPad the plugin uses only Obsidian's public API and starts no other programs.

## Optional reference

[Diagnostics](docs/device-test-checklist.md) checks what the plugin needs on a device. It uses a separate disposable repository and key, and syncing doesn't need it.

## Development

```sh
npm ci
npm test        # typecheck + unit tests
npm run build   # main.js for Obsidian
npm run test:obsidian   # end-to-end tests in real Obsidian
npm run dev     # rebuild on change
```

- `src/github/`: the HTTP adapter over Obsidian's `requestUrl`, redaction, and the URL for the pre-filled key page.
- `src/diagnostics/`: the on-device checks.
- `test/`: tests against in-memory files and a fake GitHub, plus the release workflow's steps run against stand-ins for `gh` and `curl`.
- `test/obsidian/`: end-to-end tests, described below.
- `src/engine/` and `src/sync/`: reconciliation, device storage, vault access and sync scheduling.

### End-to-end tests

`npm run test:obsidian` builds the plugin and runs it in real Obsidian apps, one per device, each with its own vault and profile. They reach only a fake GitHub on this computer, so no account or key is needed. The first run downloads Obsidian into `.obsidian-cache`. The version is set in `test/obsidian/version.ts`: raise it on purpose, as a new Obsidian can change what the tests click on.

The files (`*.e2e.ts`) run one after another. To add a scenario, give it a file of its own that takes `github` and `device()` from `test/obsidian/scenario.ts`, which also cleans up after each test. What a test can do in the app is in `Device` in `test/obsidian/app.ts`.

- **Covered:** what the names of the tests say, such as syncing notes both ways between two devices. On Linux, pulled updates, deletions and subfolder notes are left out, because the plugin leaves those to you there.
- **On GitHub:** the **Test in Obsidian** workflow runs them on Linux, Windows and macOS. A failure doesn't stop a release yet. It keeps screenshots, requests and Obsidian's output as an artifact of the run.
- **On your own computer:** windows open and close by themselves. On a Mac, the plugin uses its usual [private folder](docs/manual-sync.md#macos-private-folder). Linux without a screen needs `xvfb-run`.

Android and iOS aren't covered. Some tests run Obsidian's mobile adapter on a desktop, which is neither. Try a real Android device and an iPhone or iPad when a release changes their code or shared sync code.

## Releasing

Merge a version bump to `main`; the rest runs by itself. To bump, run `npm version <new-version> --no-git-tag-version`, which updates `package.json`, `package-lock.json`, `manifest.json` and `versions.json`, and commit the result. Don't push a tag: the release creates it.

1. The **Test** workflow runs on Linux and Windows and waits for **Test macOS**. If no Mac runner starts those tests within 5 minutes, they count as passing, with a warning. If a Mac starts them in time, they must pass. To try the Mac again, re-run **Test macOS** first, then **Test**.
2. When **Test** passes on `main` and the manifest version has no release yet, the **Release** workflow builds the tested commit and publishes `main.js`, `manifest.json` and `styles.css` as a GitHub Release named after that version. Obsidian's Community Plugins install and update the plugin from these releases. The release notes say so if the version wasn't tested on macOS. For other merges it does nothing.

If the macOS tests turn out to fail only after the release, fix the problem in a new version. Published files never change: a version that already has a release is not published again.

You can also run **Release** by hand, for a pre-release or to publish without waiting for **Test**. It then tests only on Linux.

The files are uploaded to a draft, which is published in a separate step, only once every upload answered 201 Created. If an upload fails, the run stops with an incomplete draft: delete it on the Releases page and re-run the failed job (a version left as a draft is refused until then). If only publishing can't be confirmed, the files are all there: publish the draft on the Releases page.

## License

[MIT](LICENSE)
