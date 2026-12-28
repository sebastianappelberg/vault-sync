import type { App } from "obsidian";
import type { Backup, Conflict, SHA, State, Store } from "../engine";
import { SyncError } from "./error";

interface ConflictReport extends Conflict { id: string }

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
  const value = app.loadLocalStorage(slot) as Connection | null | undefined;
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

export interface JournalState extends State {
  libraryPlacements?: [string, string][];
  /** Last buffered write per path, retained even after successful readback. */
  libraryProtected?: [string, string][];
  libraryWrites?: [string, string][];
  stages?: [string, string][];
  library?: [string, string][];
  /** Index commits that may still land from the same main head. */
  libraryPushes?: { parent: SHA; commit: SHA; after: [string, string | null][] }[];
}

function validateJournal(generation: string, result: unknown, flag?: { result: unknown }): JournalState {
  if (result === undefined) throw new MissingJournal(generation);
  const state = result as JournalState | null;
  if (!state || typeof state !== "object" || !Array.isArray(state.tracked))
    throw new SyncError("Invalid journal. Preserve device storage for recovery.");
  if (flag && (typeof flag.result !== "boolean" || "legacyBases" in state ||
      !state.noteHead && (state.tracked.length || state.library?.length || state.pending || state.watch)))
    throw new SyncError("Unsupported journal. Preserve device storage and back up the vault before recovery.");
  return state;
}

function needsRecovery(state: State) {
  return Boolean(state.pending || state.held?.length || state.retained?.length ||
    state.reports?.length || state.losses?.length || state.watch);
}

interface StoredBackup extends Backup { seq: number }

function backupId(path: string, sha: string) {
  return JSON.stringify([path, sha]);
}

function isValidBackup(value: unknown): value is Backup {
  return Boolean(value && typeof value === "object" &&
    typeof (value as Backup).path === "string" && typeof (value as Backup).sha === "string");
}

function toBackup(value: Backup): Backup {
  return { path: value.path, sha: value.sha, bytes: value.bytes, source: value.source };
}

/** Structured clone preserves Uint8Array. Resolve only after strict transaction commit. */
export class Journal implements Store {
  private readonly persistedBackups = new Set<string>();
  private legacyChecked = false;
  constructor(private readonly target: Connection) {}

  private open() {
    return new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("forge-vault-sync-v1", 1);
      open.onupgradeneeded = () => open.result.createObjectStore("journal");
      open.onerror = () => reject(open.error ?? new SyncError("Cannot open the device journal."));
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
          const request = records.getAll(IDBKeyRange.bound(prefix, [...prefix, []])) as IDBRequest<ConflictReport[]>;
          request.onsuccess = () => { result = request.result; };
        } else {
          const key = [...prefix, change.path, change.copy];
          if (reviewedId !== undefined) {
            const request = records.get(key) as IDBRequest<ConflictReport | undefined>;
            request.onsuccess = () => {
              if (request.result?.id === reviewedId) records.delete(key);
            };
          } else records.put({ ...change, id: crypto.randomUUID() }, key);
        }
        tx.onabort = () => reject(tx.error ?? new SyncError("Journal transaction aborted."));
        tx.oncomplete = () => resolve(result);
      });
    } finally { db.close(); }
  }

  listConflicts() { return this.conflicts(); }
  async recordConflict(conflict: Conflict) { await this.conflicts(conflict); }
  async markReviewed(report: ConflictReport) { await this.conflicts(report, report.id); }

  // Idle polling may skip a full load only with an explicit clean flag.
  async needsRecovery() {
    const db = await this.open();
    try {
      return await new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction("journal", "readonly");
        const records = tx.objectStore("journal");
        const key = [this.target.id, this.target.generation];
        const exists = records.getKey(key);
        const flag = records.get([...key, "recovery"]);
        tx.onabort = () => reject(tx.error ?? new SyncError("Journal transaction aborted."));
        tx.oncomplete = () => resolve(!exists.result || flag.result !== false);
      });
    } finally { db.close(); }
  }

  // Separate backup keys keep routine saves from re-cloning historical bytes.
  async listBackups(): Promise<Backup[]> {
    const db = await this.open();
    try {
      return await new Promise<Backup[]>((resolve, reject) => {
        const key = [this.target.id, this.target.generation];
        const prefix = [...key, "backup"];
        const tx = db.transaction("journal", "readonly");
        const records = tx.objectStore("journal");
        const main = records.get(key);
        const flag = records.get([...key, "recovery"]);
        const stored = records.getAll(IDBKeyRange.bound(prefix, [...prefix, []])) as IDBRequest<unknown[]>;
        tx.onabort = () => reject(tx.error ?? new SyncError("Journal transaction aborted."));
        tx.oncomplete = () => {
          let mainState: JournalState;
          try {
            mainState = validateJournal(this.target.generation, main.result, flag);
          } catch (error) {
            reject(error instanceof Error ? error : new SyncError("Invalid journal. Preserve device storage for recovery."));
            return;
          }
          const seen = new Set<string>();
          const result: Backup[] = [];
          const add = (entry: unknown) => {
            if (!isValidBackup(entry)) return;
            const id = backupId(entry.path, entry.sha);
            if (seen.has(id)) return;
            seen.add(id);
            result.push(toBackup(entry));
          };
          // Match first-save migration order and duplicate precedence:
          // separate entries sorted by seq keep their original metadata,
          // followed by inline-only legacy entries.
          if (Array.isArray(stored.result)) {
            const seqOf = (v: unknown) =>
              typeof (v as StoredBackup | undefined)?.seq === "number"
                ? (v as StoredBackup).seq
                : Number.MAX_SAFE_INTEGER;
            const sorted = [...stored.result].sort((a, b) => seqOf(a) - seqOf(b));
            for (const entry of sorted) add(entry);
          }
          if (Array.isArray(mainState.backups)) {
            for (const entry of mainState.backups) add(entry);
          }
          resolve(result);
        };
      });
    } finally { db.close(); }
  }

  private async transaction(state?: JournalState): Promise<JournalState> {
    const db = await this.open();
    try {
      return await new Promise<JournalState>((resolve, reject) => {
        const key = [this.target.id, this.target.generation];
        const tx = db.transaction("journal", state ? "readwrite" : "readonly", { durability: "strict" });
        if (state && tx.durability !== "strict") throw new SyncError("Strict IndexedDB durability required.");
        const records = tx.objectStore("journal");
        const flagKey = [...key, "recovery"];
        const committedIds: string[] = [];
        let request: IDBRequest | undefined;
        let flag: IDBRequest | undefined;

        if (!state) {
          request = records.get(key);
          flag = records.get(flagKey);
        } else {
          let record = state;
          if ("backups" in state) {
            const { backups: _, ...rest } = state;
            record = rest;
          }
          const persistBackups = (backups: unknown[]) => {
            const pending: { backup: Backup; id: string }[] = [];
            const queued = new Set<string>();
            for (const entry of backups) {
              if (!isValidBackup(entry)) continue;
              const id = backupId(entry.path, entry.sha);
              if (this.persistedBackups.has(id) || queued.has(id)) continue;
              queued.add(id);
              pending.push({ backup: entry, id });
            }
            if (!pending.length) return;
            const seqKey = [...key, "backupSeq"];
            const backupPrefix = [...key, "backup"];
            const seqReq = records.get(seqKey);
            const checks = pending.map(({ backup, id }) => {
              const backupKey = [...backupPrefix, backup.path, backup.sha];
              return { backup, id, backupKey, exists: records.getKey(backupKey) };
            });
            checks[checks.length - 1]!.exists.onsuccess = () => {
              let nextSeq = typeof seqReq.result === "number" && Number.isSafeInteger(seqReq.result) && seqReq.result >= 0
                ? seqReq.result : 0;
              let wrote = false;
              for (const { backup, id, backupKey, exists } of checks) {
                committedIds.push(id);
                if (exists.result !== undefined) continue;
                const stored: StoredBackup = {
                  path: backup.path,
                  sha: backup.sha,
                  bytes: backup.bytes,
                  source: backup.source,
                  seq: nextSeq++,
                };
                records.put(stored, backupKey);
                wrote = true;
              }
              if (wrote) records.put(nextSeq, seqKey);
            };
          };

          if (!this.legacyChecked) {
            const prior = records.get(key) as IDBRequest<{ backups?: unknown } | undefined>;
            request = records.put(record, key);
            records.put(needsRecovery(state), flagKey);
            prior.onsuccess = () => {
              const backups = prior.result?.backups;
              const legacy: unknown[] = Array.isArray(backups) ? backups : [];
              persistBackups([...legacy, ...(state.backups ?? [])]);
            };
          } else {
            request = records.put(record, key);
            records.put(needsRecovery(state), flagKey);
            if (state.backups?.length) persistBackups(state.backups);
          }
        }

        tx.onabort = () => reject(tx.error ?? new SyncError("Journal transaction aborted."));
        tx.oncomplete = () => {
          let result: JournalState;
          try {
            result = validateJournal(this.target.generation, state ?? request?.result, flag);
          } catch (error) {
            reject(error instanceof Error ? error : new SyncError("Invalid journal. Preserve device storage for recovery."));
            return;
          }
          if (state) {
            this.legacyChecked = true;
            for (const id of committedIds) this.persistedBackups.add(id);
          } else if (!Array.isArray(result.backups) || !result.backups.length) {
            this.legacyChecked = true;
          }
          resolve(result);
        };
      });
    } finally { db.close(); }
  }

  load(): Promise<JournalState> { return this.transaction(); }
  async save(state: JournalState): Promise<void> { await this.transaction(state); }
}
