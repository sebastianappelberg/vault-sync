# Forge Vault Sync

An Obsidian plugin for syncing notes and optional library files through a private GitHub repository.

**Testing only.** Use synthetic files in disposable vaults and a dedicated private repository. The [two device trials](docs/manual-sync.md) cover everyday sync on Mac, Windows and Android, then recovery and an interrupted library transfer. Real-device behavior still needs confirmation.

Note sync includes visible notes, small attachments and deletions. Hidden paths such as `.obsidian` stay out. **Automatic note sync on this device** starts off. Enable it for startup, foreground return, reconnect, settled edits and periodic checks. **Show sync status** opens a live view on demand. Use **Sync now** for reviews and library transfers.

Supported Macs and Windows PCs can create, update and remove notes automatically. Linux automatically creates root notes only. Android updates existing plain UTF-8 notes without a BOM and holds deleted files until a sync after restart. See [desktop requirements](docs/manual-sync.md#desktop-compatibility) and [Android recovery](docs/manual-sync.md#android-recovery).

## Connect devices

In Forge Vault Sync settings, enter the **Private repository** and choose **Create key**. On GitHub manually choose **Only select repositories** and limit the key to the test repository. Enter it under **Separate sync key** and choose **Verify and connect**. **Renew sync key** preserves history for the same repository.

Each device can have its own key. To share one instead, choose **Settings → Forge Vault Sync → Add a device** in the connected vault (also available from the command palette) and follow [the setup steps in round 1](docs/manual-sync.md#round-1--everyday-sync). Keep the encrypted link or QR and the separate code private and apart. Never include either in reports. Together they remain reusable while the key works. Revocation affects all devices using it.

## Recovery

Keep an independent backup before upgrading or approving removals. Vaults first synced with 0.3.10 or earlier may need a [fresh start](docs/manual-sync.md#upgrading-to-0312-or-later). [Review unexpected changes](docs/manual-sync.md#bulk-review-and-history) against that backup and `main`. Cancel if unsure. After a restart, open **Note conflicts → Review** in plugin settings on the device that reported the conflict. **Recovery versions → Inspect** lets you [save recorded versions offline](docs/manual-sync.md#recovering-an-uncertain-write) before restoring anything.

## Optional library sync

**Library on this device** starts off for every new connection. Choosing **All files** or **Chosen folders** lets the next **Sync now** upload previously excluded books. Enter exact folder paths such as `Books/Work`, one per line. Selection applies in both directions. Annotation notes still sync separately.

PDFs, EPUBs and new attachments of at least 20 MiB go to private releases tagged `library-0001`, `library-0002` and so on. Already tracked notes stay in Git. The Git file `.library/index.json` maps each path to `{sha256, size, asset}`, where size is in bytes and asset is `library-0001/<sha256>.pdf` or similar. Identical bytes with the same extension share an asset. Moving a file normally changes just the index. Review missing paths before approving removals. **Assets remain on GitHub**, including after index removal.

Android uploads PDFs and EPUBs up to 20 MiB. Larger Android downloads need manual placement. Supported Macs and Windows PCs can place new PDFs and EPUBs even in subfolders. Linux can place them at the vault root. See [library recovery](docs/manual-sync.md#library-recovery) for interrupted transfers and verification.

## Install with BRAT

The trials use **0.3.13**. BRAT can install this build only after its GitHub release is published. Until then, use the [local installation steps](docs/manual-sync.md#installation-and-status).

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
npm run dev     # rebuild on change
```

- `src/github/`: the HTTP adapter over Obsidian's `requestUrl`, redaction, and the URL for the pre-filled key page.
- `src/diagnostics/`: the on-device checks.
- `test/`: tests against in-memory files and a fake GitHub, plus the release workflow's publish step run against stand-ins for `gh` and `curl`.
- `src/engine/` and `src/sync/`: reconciliation, device storage, vault access and sync scheduling.

## Releasing

For the prepared 0.3.13 test build, wait until the **Test** workflow passes on Linux, macOS and Windows for the version bump on `main`, then run the **Release** workflow there. Release itself tests only on Linux. For a future release, use `npm version <new-version>` and push the resulting tag with `git push --follow-tags`. The tag must match the manifest version without a `v` prefix. A version that already has a release is refused, so published files never change; bump the version instead. Either way, the workflow builds the plugin and publishes `main.js`, `manifest.json` and `styles.css` as a release named after the manifest version, which is what BRAT installs. It uploads the files to a draft and publishes that draft in a separate step, only once every upload answered 201 Created. If an upload fails, the run stops with an incomplete draft: delete it on the Releases page and run the workflow again for the same version (a version left as a draft is refused until then). If only publishing can't be confirmed, the files are all there: publish the draft on the Releases page.

## License

[MIT](LICENSE)
