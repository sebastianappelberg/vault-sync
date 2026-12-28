# Device test: Diagnostics

This takes about 10 minutes per device. Do it on the iPhone and on the Android tablet. A computer is useful for comparison.

Use a disposable vault on each device. On the iPhone, create it with **Store in iCloud** off, so that the Files app shows it under **On My iPhone → Obsidian**. Don't use a vault in iCloud Drive.

## Once: a throwaway test repository

1. On GitHub, create a new **private** repository, for example `forge-vault-sync-test`. Tick **Add a README**. Don't use your vault's repository.

## On the device

2. **Install BRAT.** Go to Settings → Community plugins → turn off Restricted mode if asked → Browse → search for "BRAT" → Install → Enable.
3. **Add Forge Vault Sync.** Run the command palette → **BRAT: Add a beta plugin for testing** → enter the plugin repository (`owner/vault-sync`) → Add. Then enable **Forge Vault Sync** under Community plugins.
4. **Open Diagnostics.** Go to Settings → Forge Vault Sync → Diagnostics → **Open**, or use the command palette → **Forge Vault Sync: Run diagnostics**.
5. Enter the **test repository** as `owner/forge-vault-sync-test`.
6. Tap **Create test key**. GitHub's new-key page opens. **Before changing anything**, note what is already filled in: the name, the 7-day expiry, and **Contents: Read and write** under Repository permissions.
   - Under **Repository access**, choose **Only select repositories** and pick the test repository.
   - Tap **Generate token**, copy the key, go back to Obsidian and paste it into **Test key**.
7. Tap **Run diagnostics**. Keep Obsidian open in the foreground. The 300 MB step can take several minutes on Wi-Fi.
   - If Obsidian closes or freezes, reopen it and open Diagnostics again (step 4), but don't run it. It shows the report of the stopped run straight away, including the step it stopped in. That step is the useful answer: copy that report (step 9).
8. When it says *Finished*, tap **open test link**. The report line "obsidian:// link" should change to "opened Obsidian".
9. Tap **Copy report** (or **Save report as note**) and paste the report back into the session. Also say what step 6 showed already filled in.

## Afterwards

10. Diagnostics never deletes anything on GitHub. It lists the draft releases it made under **Test releases to delete on GitHub**. Open the test repository's **Releases** page, delete each draft named "Forge Vault Sync diagnostics (safe to delete)", then tap **Forget it**, which only clears the list. (Deleting the whole test repository does the same.)
11. Delete the test key on GitHub, or let it expire after 7 days.

The report contains no key, only the device type, the Obsidian version, the results and timings.
