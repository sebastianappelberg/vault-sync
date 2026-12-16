import type { App } from "obsidian";
import type { State, Store } from "../engine";
import { SyncError } from "./error";

export class MissingJournal extends SyncError {
  constructor(readonly generation: string) {
    super("Device journal missing. Inspect and back up the vault and GitHub, then use Verify and connect in settings.");
  }
}

export interface Connection {
  name: string;
  id: number;
  generation: string;
}
const slot = "forge-vault-sync:connection-v1";
type Local = Pick<App, "loadLocalStorage" | "saveLocalStorage">;

export function connection(app: Local): Connection | null {
  const value = app.loadLocalStorage(slot);
  if (value == null) return null;
  if (!Number.isSafeInteger(value.id) || typeof value.name !== "string" || typeof value.generation !== "string")
    throw new SyncError("Invalid local connection. Set up sync again.");
  return value;
}

export async function activate(app: Local, name: string, id: number) {
  // A new connection always starts unbased, even for A → B → A.
  const next = { name, id, generation: crypto.randomUUID() };
  await new Journal(next).save({ tracked: [] });
  app.saveLocalStorage(slot, next);
  if (connection(app)?.generation !== next.generation) throw new SyncError("Could not save this connection.");
}

/** Structured clone preserves Uint8Array. Resolve only after strict transaction commit. */
export class Journal implements Store {
  constructor(private readonly target: Connection) {}

  private async transaction(state?: State): Promise<State> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("forge-vault-sync-v1", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("journal");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => resolve(open.result);
    });
    try {
      return await new Promise<State>((resolve, reject) => {
        const key = [this.target.id, this.target.generation];
        const tx = db.transaction("journal", state ? "readwrite" : "readonly", { durability: "strict" });
        if (state && tx.durability !== "strict") throw new SyncError("Strict IndexedDB durability required.");
        const records = tx.objectStore("journal");
        const request = state ? records.put(state, key) : records.get(key);
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => {
          const result = state ?? request.result;
          if (result === undefined) reject(new MissingJournal(this.target.generation));
          else if (!Array.isArray(result?.tracked)) reject(new SyncError("Invalid journal. Preserve device storage for recovery."));
          else resolve(result);
        };
      });
    } finally { db.close(); }
  }

  load() { return this.transaction(); }
  async save(state: State) { await this.transaction(state); }
}
