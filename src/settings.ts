export interface VaultSyncSettings {
  /** Shown in commit messages and conflict copy names. */
  deviceName: string;
  /** `owner/name` of the throwaway repository Diagnostics uses. */
  diagnosticsRepo: string;
  /** Upload sizes Diagnostics tries, in MB. */
  diagnosticsSizes: string;
}

export const DEFAULT_SETTINGS: VaultSyncSettings = {
  deviceName: "",
  diagnosticsRepo: "",
  diagnosticsSizes: "1, 20, 100, 300",
};

export function parseSizes(text: string): number[] {
  return [...new Set(text.split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0 && n <= 2000))].sort((a, b) => a - b);
}

/** Secret ids for app.secretStorage (lowercase letters, digits and dashes). */
export const SECRET_IDS = { syncKey: "forge-vault-sync-notes-key", diagnosticsKey: "forge-vault-sync-diagnostics-key" } as const;
