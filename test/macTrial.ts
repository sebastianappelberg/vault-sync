import { checkDirectory, macBase, makeMacDirectory } from "../src/sync/macDirectory";
import type { Transfer } from "../src/sync/publication";
import { Notes } from "../src/sync/vault";
import { SyncError } from "../src/sync/error";
import type { Vault } from "obsidian";
import { produce } from "../src/sync/mac";

declare function require(module: "process"): { platform: string };
type Directory = Parameters<typeof checkDirectory>[1] & { fd: number; close(): Promise<void> };
declare function require(module: "fs"): {
  constants: { O_DIRECTORY: number };
  promises: {
    mkdtemp(prefix: string): Promise<string>;
    realpath(path: string): Promise<string>;
    open(path: string, flags: number): Promise<Directory>;
  } & NonNullable<ConstructorParameters<typeof Notes>[1]>;
};

export async function disposableMacVault(parent: string) {
  if (require("process").platform !== "darwin") throw new Error("Requires macOS");
  const { promises: disk, constants } = require("fs");
  const root = await disk.realpath(await disk.mkdtemp(parent + "/forge-trial-"));
  // Pin once for the entire trial. A new directory at the printed name
  // must never become the destination of the next file.
  const staging = await macBase() + "-trial-" + crypto.randomUUID();
  const dir = await disk.open(root, constants.O_DIRECTORY | 0x20000000); // O_NOFOLLOW_ANY
  // Keep the protected stage separate, under the test home from setup.ts.
  let temp: Directory;
  class Trial extends Notes {
    readonly staging = staging;
    protected override get producer() {
      return (_root: string, path: string, size: number, hash: string, transfer: Transfer, prepare: () => Promise<void>) =>
        produce(dir, temp, async () => {
          await checkDirectory(root, dir);
          await checkDirectory(staging, temp);
        }, path, size, hash, transfer, prepare, root, staging);
    }
    confirmRoot() { return checkDirectory(root, dir); }
    async close() { await Promise.all([dir.close(), temp.close()]); }
  }
  const host = { configDir: ".obsidian", getAllLoadedFiles: () => [], adapter: {
    getFullPath: () => root,
    exists: async (path: string) => {
      try { await disk.lstat(root + "/" + path); return true; }
      catch (error) { if ((error as { code?: string }).code === "ENOENT") return false; throw error; }
    },
    stat: async (path: string) => {
      try {
        const s = await disk.lstat(root + "/" + path);
        if (s.isSymbolicLink()) return null;
        return { type: s.isDirectory() ? "folder" : "file", size: s.size };
      } catch (error) {
        if ((error as { code?: string }).code === "ENOENT") return null;
        throw error;
      }
    },
  } };
  try {
    await checkDirectory(root, dir);
    if ((await disk.readdir(root)).length) throw new SyncError("Expected an empty trial directory.");
    await checkDirectory(root, dir);
    const vault = new Trial(host as unknown as Vault, disk, "darwin");
    await makeMacDirectory(staging);
    temp = await disk.open(staging, constants.O_DIRECTORY | 0x20000000);
    return vault;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

// Independent known answers for byte i = (i + seed) % 251. Generate a
// full library range and a non-aligned tail separately, with no disk input.
export const trialBooks = [
  ["Trial.pdf", 17, "aa107b3cd94a34e694bb633ecee77b17128f1c99451e31925cc11ebafb205646"],
  ["Trial.epub", 113, "1613b84d292b781d2592454b7517304a931c6efdfa1897288752eeebc6ee7c30"],
] as const;
const range = 5 * 1024 * 1024;
export const trialSize = range + 517;
export function syntheticTransfer(seed: number): Transfer {
  return async append => {
    for (let start = 0; start < trialSize; start += range) {
      const chunk = new Uint8Array(Math.min(range, trialSize - start));
      for (let i = 0; i < chunk.length; i++) chunk[i] = (start + i + seed) % 251;
      await append(chunk.buffer);
    }
  };
}

// Exercise the actual Notes entry points with generated binary chunks only.
// The test journal callback simulates the durable boundary without touching
// the owner's IndexedDB. No probe result is persisted as a capability.
export async function runMacTrial() {
  const vault = await disposableMacVault(process.env.FORGE_TRIAL_PARENT ?? "/private/tmp");
  let phase = "note";
  try {
    const note = new TextEncoder().encode("Disposable note\r\nα\n");
    if (!await vault.replace("Trial.md", null, note)) throw Error();
    for (const [name, seed, hash] of trialBooks) {
      phase = name;
      let prepared = false;
      await vault.publishBook(name, trialSize, hash, syntheticTransfer(seed), async () => { prepared = true; });
      if (!prepared) throw Error();
    }
    await vault.confirmRoot();
    return "PASS · Verified the note and both 5,243,397-byte binary fixtures. Journal callback simulated.\n" + vault.root;
  } catch (error) {
    const reason = error instanceof SyncError ? error.message : "Check the resulting bytes.";
    return "Unconfirmed at " + phase + ". " + reason + " Preserve the disposable folder.\n" + vault.root;
  } finally { await vault.close(); }
}
