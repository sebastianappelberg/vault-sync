import type { App } from "obsidian";
import type { Conflict, State, Store } from "../engine";
import { SyncError } from "./error";

export interface ConflictReport extends Conflict { id: string }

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

export async function activate(app: Local, name: string, id: number, saveKey?: () => void, requireDisconnected = false) {
  // A new connection always starts unbased, even for A → B → A.
  const next = { name, id, generation: crypto.randomUUID() };
  await new Journal(next).save({ tracked: [] });
  const previous = connection(app);
  if (requireDisconnected && previous) throw new SyncError("Open the setup link in a disconnected vault.");
  try {
    app.saveLocalStorage(slot, next);
    if (connection(app)?.generation !== next.generation) throw new SyncError("Could not save this connection.");
    // Last synchronous step under the manual lock. No key change if activation failed.
    saveKey?.();
  } catch (error) {
    if (connection(app)?.generation === next.generation) app.saveLocalStorage(slot, previous);
    throw error;
  }
}

function needsRecovery(state: State) {
  return Boolean(state.pending || state.held?.length || state.retained?.length ||
    state.reports?.length || state.losses?.length || state.watch);
}

/** Structured clone preserves Uint8Array. Resolve only after strict transaction commit. */
export class Journal implements Store {
  constructor(private readonly target: Connection) {}

  private open() {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("forge-vault-sync-v1", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("journal");
      open.onerror = () => reject(open.error);
      open.onsuccess = () => resolve(open.result);
    });
  }

  // Separate keys keep review actions independent of in-flight sync snapshots.
  // One outstanding report per exact pair. Refresh its id on delivery so a
  // stale dialog cannot dismiss a later conflict at the same paths.
  private async conflicts(change?: Conflict, reviewedId?: string): Promise<ConflictReport[]> {
    const db = await this.open();
    try {
      return await new Promise<ConflictReport[]>((resolve, reject) => {
        const prefix = [this.target.id, this.target.generation, "conflict"];
        const tx = db.transaction("journal", change ? "readwrite" : "readonly", { durability: "strict" });
        if (change && tx.durability !== "strict") throw new SyncError("Strict IndexedDB durability required.");
        const records = tx.objectStore("journal");
        let result: ConflictReport[] = [];
        if (!change) {
          // Array keys sort after every string path.
          const request = records.getAll(IDBKeyRange.bound(prefix, [...prefix, []]));
          request.onsuccess = () => { result = request.result; };
        } else {
          const key = [...prefix, change.path, change.copy];
          if (reviewedId !== undefined) {
            const request = records.get(key);
            request.onsuccess = () => {
              if (request.result?.id === reviewedId) records.delete(key);
            };
          } else records.put({ ...change, id: crypto.randomUUID() }, key);
        }
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve(result);
      });
    } finally { db.close(); }
  }

  listConflicts() { return this.conflicts(); }
  async recordConflict(conflict: Conflict) { await this.conflicts(conflict); }
  async markReviewed(report: ConflictReport) { await this.conflicts(report, report.id); }

  // Older journals lack the flag. Derive it once, atomically, so subsequent
  // polls need only the flag and key, even with a large backup history.
  async needsRecovery() {
    const db = await this.open();
    try {
      return await new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction("journal", "readwrite", { durability: "strict" });
        const records = tx.objectStore("journal");
        const key = [this.target.id, this.target.generation];
        const exists = records.getKey(key);
        const flagKey = [...key, "recovery"];
        const flag = records.get(flagKey);
        let needed = true;
        flag.onsuccess = () => {
          if (!exists.result) return;
          if (flag.result !== undefined) {
            needed = flag.result !== false;
            return;
          }
          const legacy = records.get(key);
          legacy.onsuccess = () => {
            if (!Array.isArray(legacy.result?.tracked)) return;
            needed = needsRecovery(legacy.result);
            records.put(needed, flagKey);
          };
        };
        tx.onabort = () => reject(tx.error);
        tx.oncomplete = () => resolve(needed);
      });
    } finally { db.close(); }
  }

  private async transaction(state?: State): Promise<State> {
    const db = await this.open();
    try {
      return await new Promise<State>((resolve, reject) => {
        const key = [this.target.id, this.target.generation];
        const tx = db.transaction("journal", state ? "readwrite" : "readonly", { durability: "strict" });
        if (state && tx.durability !== "strict") throw new SyncError("Strict IndexedDB durability required.");
        const records = tx.objectStore("journal");
        const request = state ? records.put(state, key) : records.get(key);
        if (state) records.put(needsRecovery(state), [...key, "recovery"]);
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
