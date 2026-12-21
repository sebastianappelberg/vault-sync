import type VaultSyncPlugin from "../main";
import { SECRET_IDS } from "../settings";
import { SyncError } from "./error";

// Called only after verification, inside Manual.exclusive. setSecret can
// change the memory fallback before the persistent write throws.
export function replaceSyncKey(plugin: VaultSyncPlugin, token: string) {
  const prior = plugin.getSecret("syncKey") ?? "";
  function write(value: string) {
    plugin.setSecret("syncKey", value);
    const saved = plugin.hasSecretStorage()
      ? plugin.app.secretStorage.getSecret(SECRET_IDS.syncKey)
      : plugin.getSecret("syncKey");
    if ((saved ?? "") !== value) throw new Error();
  }
  try {
    write(token);
  } catch {
    try { write(prior); }
    catch { throw new SyncError("Could not confirm key storage. Keep your previous key and check Obsidian secret storage."); }
    throw new SyncError("Could not save the new key. Previous key restored.");
  }
}
