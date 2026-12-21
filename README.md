# Forge Vault Sync

An Obsidian plugin for syncing notes and optional library files through a private GitHub repository.

**Testing only.** Use **Sync now** with [disposable vaults and a dedicated repository](docs/manual-sync.md). **Run diagnostics** has its own [device checklist](docs/device-test-checklist.md).

**Automatic note sync on this device** is off by default. After connecting, turn it on to sync at startup, on return to the foreground and about two seconds after edits settle. While active, the plugin checks GitHub about every 20 seconds. Choose **Show sync status** in settings or the command palette to inspect progress and the most recent retry without starting a sync. Use **Sync now** for reviews and library transfers. See the [quick automatic sync check](docs/manual-sync.md#automatic-note-sync).

Desktop uploads edits during either kind of sync. New notes at empty names can be placed automatically on local Windows NTFS and supported macOS volumes (including subfolders) and on supported Linux volumes (root only). Windows and macOS also update and delete existing notes. See [requirements and device checks](docs/manual-sync.md#desktop-compatibility). Other desktop pulls need review and manual placement.

Android creates, updates and deletes notes automatically. A deleted note is moved into the hidden folder `.forge-vault-sync-held` in the vault and removed by the first sync after Obsidian restarts. Avoid changing notes with another app on the same device while a sync runs. Changes made elsewhere and delivered through GitHub, such as by the AI workspace, are fine at any time. See [Android note deletions](docs/manual-sync.md#android-note-deletions) for getting a note back and what is still unproven on a real device.

**0.3.10 test build**: Follow the short [device check](docs/manual-sync.md#0310-device-check) on a Mac and an Android tablet, with disposable vaults and a disposable private repository only. It covers automatic creation, updates and deletions on the Mac, deletions on the tablet, and edits arriving through GitHub while you type. None of this has been proven on a real device yet.

## Optional library sync

**Library on this device** starts off for every new connection. Choosing **All files** or **Chosen folders** lets the next **Sync now** upload previously excluded books. Enter exact folder paths such as `Books/Work`, one per line. Selection applies in both directions. Annotation notes still sync separately.

PDFs, EPUBs and new attachments of at least 20 MiB go to private releases tagged `library-0001`, `library-0002` and so on. Already tracked notes stay in Git. The Git file `.library/index.json` maps each path to `{sha256, size, asset}`, where size is in bytes and asset is `library-0001/<sha256>.pdf` or similar. Identical bytes with the same extension share an asset. Moving a file normally changes just the index. Review missing paths before approving removals. **Assets remain on GitHub**, including after index removal.

Desktop and Android download in 5 MiB ranges. After an interruption or restart, **Sync now** rechecks saved ranges in device IndexedDB and fetches missing or corrupt ranges. Allow extra space for the cached bytes and staging files. Desktop uploads use whole files. Android uploads PDFs and EPUBs up to 20 MiB. Larger Android downloads and desktop downloads require manual placement after verification, except for new PDFs and EPUBs on supported Windows systems and at the Linux vault root. See [device tests and recovery limits](docs/manual-sync.md#library-test) before enabling.

## Install with BRAT

1. In Obsidian, install and enable **BRAT** from the community plugins.
2. Run **BRAT: Add a beta plugin for testing** and enter this repository's `owner/name` as shown on GitHub.
3. Enable **Forge Vault Sync** under Settings → Community plugins.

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

For the prepared 0.3.10 test build, run the **Release** workflow on `main` after the version bump lands. For a future release, use `npm version <new-version>` and push the resulting tag with `git push --follow-tags`. The tag must match the manifest version without a `v` prefix. A version that already has a release is refused, so published files never change; bump the version instead. Either way, the workflow builds the plugin and publishes `main.js`, `manifest.json` and `styles.css` as a release named after the manifest version, which is what BRAT installs. It uploads the files to a draft and publishes that draft in a separate step, only once every upload answered 201 Created. If an upload fails, the run stops with an incomplete draft: delete it on the Releases page and run the workflow again for the same version (a version left as a draft is refused until then). If only publishing can't be confirmed, the files are all there: publish the draft on the Releases page.
