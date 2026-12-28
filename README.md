# Forge Vault Sync

An Obsidian plugin for syncing notes and optional library files through a private GitHub repository.

**Testing only.** Use synthetic files in disposable vaults and a dedicated private repository. The [two device trials](docs/manual-sync.md) cover everyday sync on Mac, Windows and Android, then recovery and an interrupted library transfer. Real-device behavior still needs confirmation.

**iPhone and iPad can't sync yet.** Version 0.3.17 supports only [Diagnostics](docs/device-test-checklist.md) there. What this page and the trials say about sync on iPhone and iPad describes the upcoming iOS support.

Note sync includes visible notes, small attachments and deletions. Hidden paths such as `.obsidian` stay out. **Automatic note sync on this device** starts off. Enable it for startup, foreground return, reconnect, settled edits and periodic checks. **Show sync status** opens a live view on demand. Use **Sync now** for reviews and library transfers.

Supported Macs and Windows PCs can create, update and remove notes automatically. Linux automatically creates root notes only. Android, iPhone and iPad create notes, update existing plain UTF-8 notes without a BOM and hold deleted files until a sync after restart. On iPhone and iPad the vault must be stored locally, under **On My iPhone** or **On My iPad**. Vaults in iCloud Drive are refused. See [desktop requirements](docs/manual-sync.md#desktop-compatibility) and [Android and iOS recovery](docs/manual-sync.md#android-and-ios-recovery).

## Connect devices

In Forge Vault Sync settings, enter the **Private repository** and choose **Create key**. On GitHub manually choose **Only select repositories** and limit the key to the test repository. Enter it under **Separate sync key** and choose **Verify and connect**. **Renew sync key** preserves history for the same repository.

Each device can have its own key. To share one instead, choose **Settings → Forge Vault Sync → Add a device** in the connected vault (also available from the command palette) and follow [the setup steps in round 1](docs/manual-sync.md#round-1--everyday-sync). Keep the encrypted link or QR and the separate code private and apart. Never include either in reports. Together they remain reusable while the key works. Revocation affects all devices using it.

## Recovery

Keep an independent backup before upgrading or approving removals. Vaults first synced with 0.3.10 or earlier may need a [fresh start](docs/manual-sync.md#upgrading-to-0312-or-later). [Review unexpected changes](docs/manual-sync.md#bulk-review-and-history) against that backup and `main`. Cancel if unsure. After a restart, open **Note conflicts → Review** in plugin settings on the device that reported the conflict. **Recovery versions → Inspect** lets you [save recorded versions offline](docs/manual-sync.md#recovering-an-uncertain-write) before restoring anything.

## Optional library sync

**Library on this device** starts off for every new connection. Choosing **All files** or **Chosen folders** lets the next **Sync now** upload previously excluded books. Enter exact folder paths such as `Books/Work`, one per line. Selection applies in both directions. Annotation notes still sync separately.

PDFs, EPUBs and new attachments of at least 20 MiB go to private releases tagged `library-0001`, `library-0002` and so on. Already tracked notes stay in Git. The Git file `.library/index.json` maps each path to `{sha256, size, asset}`, where size is in bytes and asset is `library-0001/<sha256>.pdf` or similar. Identical bytes with the same extension share an asset. Moving a file normally changes just the index. Review missing paths before approving removals. **Assets remain on GitHub**, including after index removal.

Android, iPhone and iPad upload and download PDFs and EPUBs up to 20 MiB. Larger files must be uploaded from a computer, and larger downloads there need manual placement. Supported Macs and Windows PCs can place new PDFs and EPUBs even in subfolders. Linux can place them at the vault root. See [library recovery](docs/manual-sync.md#library-recovery) for interrupted transfers and verification.

## Install with BRAT

The trials use **0.3.17**. BRAT can install this build only after its GitHub release is published. Until then, use the [local installation steps](docs/manual-sync.md#installation-and-status).

1. In Obsidian, install and enable **BRAT** from the community plugins.
2. Run **BRAT: Add a beta plugin for testing** and enter this repository's `owner/name` as shown on GitHub.
3. Enable **Forge Vault Sync** under Settings → Community plugins.

## Optional reference

[Diagnostics](docs/device-test-checklist.md) uses a separate disposable repository and key.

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
2. When **Test** passes on `main` and the manifest version has no release yet, the **Release** workflow builds the tested commit and publishes `main.js`, `manifest.json` and `styles.css` as a release named after that version, which is what BRAT installs. The release notes say so if the version wasn't tested on macOS. For other merges it does nothing.

If the macOS tests turn out to fail only after the release, fix the problem in a new version. Published files never change: a version that already has a release is not published again.

You can also run **Release** by hand, for a pre-release or to publish without waiting for **Test**. It then tests only on Linux.

The files are uploaded to a draft, which is published in a separate step, only once every upload answered 201 Created. If an upload fails, the run stops with an incomplete draft: delete it on the Releases page and re-run the failed job (a version left as a draft is refused until then). If only publishing can't be confirmed, the files are all there: publish the draft on the Releases page.

## License

[MIT](LICENSE)
