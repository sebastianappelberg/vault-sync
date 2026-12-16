# Forge Vault Sync

An Obsidian plugin for manually syncing notes through a private GitHub repository.

**Testing only.** Use **Sync now** with [disposable vaults and a dedicated repository](docs/manual-sync.md). Library transfer is unavailable. **Run diagnostics** has its own [device checklist](docs/device-test-checklist.md).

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
- `src/engine/` and `src/sync/`: reconciliation, device storage, vault access and manual sync.

## Releasing

For the prepared 0.2.1 test build, run the **Release** workflow on `main` after the version bump lands. For a future release, use `npm version <new-version>` and push the resulting tag with `git push --follow-tags`. The tag must match the manifest version without a `v` prefix. A version that already has a release is refused, so published files never change; bump the version instead. Either way, the workflow builds the plugin and publishes `main.js`, `manifest.json` and `styles.css` as a release named after the manifest version, which is what BRAT installs. It uploads the files to a draft and publishes that draft in a separate step, only once every upload answered 201 Created. If an upload fails, the run stops with an incomplete draft: delete it on the Releases page and run the workflow again for the same version (a version left as a draft is refused until then). If only publishing can't be confirmed, the files are all there: publish the draft on the Releases page.
