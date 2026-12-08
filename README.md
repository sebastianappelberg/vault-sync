# Vault Sync

An Obsidian plugin that keeps one vault in sync across devices through a private GitHub repository. Notes are stored as ordinary Git files. PDFs and EPUBs are stored as release assets listed in `.library/index.json`. It's free and needs no server: GitHub is the only service.

**Status: in testing.** Syncing isn't switched on yet. This version has the **Run diagnostics** command, which checks what a device supports. See [docs/device-test-checklist.md](docs/device-test-checklist.md).

## Install with BRAT

1. In Obsidian, install and enable **BRAT** from the community plugins.
2. Run **BRAT: Add a beta plugin for testing** and enter this repository's `owner/name` as shown on GitHub.
3. Enable **Vault Sync** under Settings → Community plugins.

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

The sync engine isn't in this version. It's being built separately; see the design document's Progress section.

## Releasing

Run `npm version 0.2.0` (`.npmrc` makes the tag `0.2.0`, without the `v` npm adds by default) and push the tag with `git push --follow-tags`, or run the **Release** workflow by hand. A version that already has a release is refused, so published files never change; bump the version instead. Either way, the workflow builds the plugin and publishes `main.js`, `manifest.json` and `styles.css` as a release named after the manifest version, which is what BRAT installs. It uploads the files to a draft and publishes that draft in a separate step, only once every upload answered 201 Created. If an upload fails, the run stops with an incomplete draft: delete it on the Releases page and run the workflow again for the same version (a version left as a draft is refused until then). If only publishing can't be confirmed, the files are all there: publish the draft on the Releases page.
