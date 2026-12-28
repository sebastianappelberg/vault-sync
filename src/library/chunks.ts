import type { Connection } from "../sync/store";
import { SyncError } from "../sync/error";
import { sha256Hex } from "../sync/hash";
import type { RecordEntry } from "./index";

interface Row { binding?: unknown; data?: unknown; hash?: unknown }

/** iOS moves the app's container to a new UUID when it updates. Name the vault without it. */
export function stableRoot(root: string) {
  const match = /^\/var\/mobile\/Containers\/Data\/Application\/[^/]+\/(Documents\/.+)$/
    .exec(root.replace(/^file:\/\//, "").replace(/^\/private(?=\/)/, ""));
  return match ? "ios-local://" + match[1] : root;
}

// Keep binary data out of the note journal. Each strict transaction clones at
// most one range. Its key, bytes and checksum are committed together.
export class Chunks {
  readonly binding: string;
  private slot: string;
  constructor(target: Connection, root: string, path: string, entry: RecordEntry, id: number) {
    this.slot = JSON.stringify([target.id, target.generation, stableRoot(root), path]);
    this.binding = JSON.stringify([this.slot, entry.asset, id, entry.sha256, entry.size]);
  }

  private async transaction<T>(write: boolean, action: (store: IDBObjectStore) => IDBRequest<T>) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("forge-vault-sync-ranges", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("chunks");
      open.onerror = () => reject(open.error ?? new SyncError("Cannot open library ranges. Check device storage and retry."));
      open.onsuccess = () => resolve(open.result);
    });
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction("chunks", write ? "readwrite" : "readonly", { durability: "strict" });
        if (write && tx.durability !== "strict") throw new SyncError("Strict IndexedDB durability required.");
        const request = action(tx.objectStore("chunks"));
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(new SyncError("Cannot save library ranges. Check device storage and retry."));
      });
    } finally { db.close(); }
  }

  async read(start: number, length: number): Promise<ArrayBuffer | undefined> {
    const row = await this.transaction(false, store => store.get([this.slot, start]) as IDBRequest<Row | undefined>);
    if (row?.binding === this.binding && row.data instanceof ArrayBuffer &&
        row.data.byteLength === length && sha256Hex(row.data) === row.hash) return row.data;
    return undefined;
  }

  async save(start: number, data: ArrayBuffer) {
    const row = { binding: this.binding, data, hash: sha256Hex(data) };
    await this.transaction(true, store => store.put(row, [this.slot, start]));
  }

  async clear() {
    await this.transaction(true, store => store.delete(IDBKeyRange.bound([this.slot, 0], [this.slot, Infinity])));
  }
}
