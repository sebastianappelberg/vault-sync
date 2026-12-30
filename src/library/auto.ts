import { SyncError } from "../sync/error";
import type { JournalState } from "../sync/store";
import { AssetError } from "./assets";
import { book, key, LIMIT, type RecordEntry, validPath } from "./index";

export const SETTLE_MS = 2000;
export const INITIAL_BACKOFF_MS = 5000;
export const MAX_BACKOFF_MS = 300000;

export type LibrarySelection = { mode: "none" | "all" | "chosen"; folders: string[] };
export type LibraryInventoryItem = { path: string; kind: "file" | "folder" | "symlink"; size: number; mtime?: number };

export interface IdleSkipResult {
  attention: string[];
  failed: { path: string; reason: string }[];
  nextAt?: number;
}

interface SnapshotFile {
  kind: LibraryInventoryItem["kind"];
  size: number;
  mtime: number;
}

interface LibrarySnapshot {
  indexSha: string | null;
  stateKey: string;
  files: Map<string, SnapshotFile>;
  trackedPaths: Set<string>;
  attention: string[];
  reusable: boolean;
}

/** What a finished check concluded. It holds while the signature (listing, index entry and journal) is the same. */
export interface CheckedFile {
  signature: string;
  blocked: boolean;
  attention: boolean;
  /** Waiting to settle, so this is not a conclusion yet. */
  settling?: boolean;
  /** The file was too new to tell a later edit by its times, or has to settle. Read it again from then on. */
  until?: number;
}

interface SettlingEntry {
  size: number;
  mtime?: number;
  firstSeenAt: number;
  settled?: true;
}

interface BackoffEntry {
  delay: number;
  until: number;
  reason: string;
  /** What it waits for with other files, and what this file looked like then. */
  shared?: { name: string; file: string };
}

// Only how a message begins. Further on it can quote a file name.
const GLOBAL_ERROR_PATTERN =
  /^(Could not reach GitHub|GitHub HTTP|Incomplete or unexpected GitHub response|Strict IndexedDB|Cannot (open|save) library ranges|Cannot open the device journal|(Device|Invalid|Unsupported) journal|Journal transaction|Expected the same writable private repository|Library sync stopped|Update Obsidian)/;

export function isGlobalLibraryError(error: unknown): boolean {
  if (error instanceof AssetError) return error.shared === undefined;
  return error instanceof SyncError && GLOBAL_ERROR_PATTERN.test(error.message);
}

export function safeLibraryError(error: unknown, path?: string): string {
  if (error instanceof SyncError) return error.message;
  return path
    ? "Could not sync " + path + ". Check file access and storage space."
    : "Library sync stopped. Check network, storage space and file access.";
}

function isFiniteMtime(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function assetKey(entry: RecordEntry): string {
  return JSON.stringify([entry.sha256, entry.size, entry.asset]);
}

function sortPairs(pairs?: [string, string][]): [string, string][] {
  if (!pairs?.length) return [];
  return [...pairs].sort(([a, av], [b, bv]) => a.localeCompare(b) || av.localeCompare(bv));
}

function isSelected(selection: LibrarySelection, path: string): boolean {
  return selection.mode === "all" || selection.mode === "chosen" &&
    selection.folders.some(folder => validPath(folder) && path.startsWith(folder + "/"));
}

function buildStateKey(state: JournalState): string {
  return JSON.stringify({
    library: sortPairs(state.library),
    libraryWrites: sortPairs(state.libraryWrites),
    libraryProtected: sortPairs(state.libraryProtected),
    libraryPlacements: sortPairs(state.libraryPlacements),
    stages: sortPairs(state.stages),
    libraryPushes: state.libraryPushes?.length ?? 0,
  });
}

// A modification time in the future (a wrong clock elsewhere) has to pass first.
function settlingReadyAt(entry: SettlingEntry): number {
  return Math.max(entry.firstSeenAt, isFiniteMtime(entry.mtime) ? entry.mtime : 0) + SETTLE_MS;
}

function relevantPaths(
  files: LibraryInventoryItem[],
  trackedKeys: Set<string>,
  selection: LibrarySelection,
  knownPaths: Set<string>,
): Map<string, LibraryInventoryItem> {
  const result = new Map<string, LibraryInventoryItem>();
  for (const item of files) {
    if (!isSelected(selection, item.path)) continue;
    const isCandidate = item.kind === "file" && (book.test(item.path) || item.size >= LIMIT) && !trackedKeys.has(key(item.path));
    if (isCandidate || knownPaths.has(item.path)) result.set(item.path, item);
  }
  return result;
}

/** In-memory cache and backoff state for automatic library sync (never persisted across restarts). */
export class LibraryCache {
  private generation?: string;
  private selectionKey?: string;
  private snapshot?: LibrarySnapshot;
  readonly checked = new Map<string, CheckedFile>();
  private readonly verifiedAssets = new Set<string>();
  private readonly settling = new Map<string, SettlingEntry>();
  private readonly fileBackoff = new Map<string, BackoffEntry>();
  private globalBackoff?: BackoffEntry;
  // By what GitHub was asked for: a new release or an asset. All books that need it wait together.
  private readonly sharedBackoff = new Map<string, BackoffEntry>();

  syncScope(generation: string, selection: LibrarySelection): void {
    const nextKey = JSON.stringify([selection.mode, selection.folders]);
    if (this.generation !== generation || this.selectionKey !== nextKey) {
      this.reset();
      this.generation = generation;
      this.selectionKey = nextKey;
    }
  }

  reset(): void {
    this.snapshot = undefined;
    this.checked.clear();
    this.verifiedAssets.clear();
    this.settling.clear();
    this.fileBackoff.clear();
    this.globalBackoff = undefined;
    this.sharedBackoff.clear();
  }

  clearBackoff(): void {
    if (this.fileBackoff.size > 0 || this.globalBackoff) this.snapshot = undefined;
    this.globalBackoff = undefined;
    this.sharedBackoff.clear();
    this.fileBackoff.clear();
  }

  globalWaiting(now: number): { until: number; reason: string } | undefined {
    if (this.globalBackoff && now < this.globalBackoff.until) {
      return { until: this.globalBackoff.until, reason: this.globalBackoff.reason };
    }
    return undefined;
  }

  recordGlobalFailure(error: unknown, now: number): { until: number; reason: string } {
    const delay = Math.min(MAX_BACKOFF_MS, (this.globalBackoff?.delay ?? 0) * 2 || INITIAL_BACKOFF_MS);
    const reason = safeLibraryError(error);
    this.globalBackoff = { delay, until: now + delay, reason };
    return { until: this.globalBackoff.until, reason };
  }

  clearGlobalFailure(): void {
    this.globalBackoff = undefined;
  }

  fileWaiting(path: string, now: number): { until: number; reason: string } | undefined {
    const entry = this.fileBackoff.get(path);
    if (entry && now < entry.until) return { until: entry.until, reason: entry.reason };
    return undefined;
  }

  recordFileFailure(path: string, error: unknown, now: number): { until: number; reason: string } {
    const prior = this.fileBackoff.get(path);
    const delay = Math.min(MAX_BACKOFF_MS, (prior?.delay ?? 0) * 2 || INITIAL_BACKOFF_MS);
    const reason = safeLibraryError(error, path);
    const entry = { delay, until: now + delay, reason };
    this.fileBackoff.set(path, entry);
    return { until: entry.until, reason };
  }

  /** Asked with the start of the pass, so a wait that ends during it doesn't allow a second request. */
  sharedWaiting(name: string, started: number): AssetError | undefined {
    const wait = this.sharedBackoff.get(name);
    return wait && started < wait.until ? new AssetError(wait.reason, name) : undefined;
  }

  /** Any book that needs the same thing waits for the same moment. `file` is what it looks like now. */
  recordSharedFailure(name: string, path: string, file: string, reason: string, started: number, now: number): void {
    if (!this.sharedWaiting(name, started)) {
      const delay = Math.min(MAX_BACKOFF_MS, (this.sharedBackoff.get(name)?.delay ?? 0) * 2 || INITIAL_BACKOFF_MS);
      this.sharedBackoff.set(name, { delay, until: now + delay, reason });
    }
    this.fileBackoff.set(path, { ...this.sharedBackoff.get(name)!, delay: 0, shared: { name, file } });
  }

  /** After another refusal, an unchanged book goes on waiting without being read again. */
  keepsWaiting(path: string, file: string, started: number): boolean {
    const shared = this.fileBackoff.get(path)?.shared;
    if (shared?.file !== file || !this.sharedWaiting(shared.name, started)) return false;
    const { until, reason } = this.sharedBackoff.get(shared.name)!;
    this.fileBackoff.set(path, { delay: 0, until, reason, shared });
    return true;
  }

  clearSharedFailure(name: string): void {
    this.sharedBackoff.delete(name);
  }

  clearFileFailure(path: string): void {
    this.fileBackoff.delete(path);
  }

  clearSettling(path: string): void {
    this.settling.delete(path);
  }

  checkSettled(
    path: string,
    size: number,
    mtime: number | undefined,
    now: number,
  ): { settled: true } | { settled: false; readyAt: number } {
    const prior = this.settling.get(path);
    if (!prior || prior.size !== size || prior.mtime !== mtime) {
      const entry: SettlingEntry = { size, mtime, firstSeenAt: now };
      this.settling.set(path, entry);
      return { settled: false, readyAt: settlingReadyAt(entry) };
    }
    if (prior.settled) return { settled: true };
    const readyAt = settlingReadyAt(prior);
    if (now < readyAt) return { settled: false, readyAt };
    prior.settled = true;
    return { settled: true };
  }

  /** Between passes, only a modification time that has had time to change again tells edits apart. */
  canRemember(item: { mtime?: number } | undefined, now: number): boolean {
    return isFiniteMtime(item?.mtime) && !(now >= item.mtime && now - item.mtime < SETTLE_MS);
  }

  rememberVerifiedAsset(entry: RecordEntry): void {
    this.verifiedAssets.add(assetKey(entry));
  }

  isVerifiedAsset(entry: RecordEntry): boolean {
    return this.verifiedAssets.has(assetKey(entry));
  }

  prune(activePaths: Set<string>): void {
    for (const path of [...this.checked.keys()]) if (!activePaths.has(path)) this.checked.delete(path);
    for (const path of [...this.settling.keys()]) if (!activePaths.has(path)) this.settling.delete(path);
    for (const path of [...this.fileBackoff.keys()]) if (!activePaths.has(path)) this.fileBackoff.delete(path);
  }

  /** Files whose last attempt failed, including those due for another. */
  failures(): { path: string; reason: string }[] {
    return [...this.fileBackoff].map(([path, { reason }]) => ({ path, reason }));
  }

  /** The first wait to end after `now`, the start of the pass. It may have ended during the pass. */
  earliestNextAt(now: number): number | undefined {
    let next: number | undefined;
    const consider = (at: number) => {
      if (at > now && (next === undefined || at < next)) next = at;
    };
    if (this.globalBackoff) consider(this.globalBackoff.until);
    for (const entry of this.fileBackoff.values()) consider(entry.until);
    for (const entry of this.settling.values()) if (!entry.settled) consider(settlingReadyAt(entry));
    return next;
  }

  /** Until a pass finishes, there is work left that an earlier snapshot doesn't show. */
  dropSnapshot(): void {
    this.snapshot = undefined;
  }

  canSkipIdle(
    indexSha: string | null,
    state: JournalState,
    selection: LibrarySelection,
    files: LibraryInventoryItem[],
    trackedKeys: Set<string>,
    now: number,
  ): IdleSkipResult | undefined {
    const snap = this.snapshot;
    if (!snap?.reusable || snap.indexSha !== indexSha) return undefined;
    if (state.libraryPushes?.length || state.libraryWrites?.length) return undefined;
    if (snap.stateKey !== buildStateKey(state)) return undefined;
    for (const entry of this.settling.values()) {
      if (!entry.settled && settlingReadyAt(entry) <= now) return undefined;
    }
    for (const entry of this.fileBackoff.values()) {
      if (entry.until <= now) return undefined;
    }
    const current = relevantPaths(files, trackedKeys, selection, snap.trackedPaths);
    if (current.size !== snap.files.size) return undefined;
    for (const [path, item] of current) {
      const saved = snap.files.get(path);
      if (!saved || !isFiniteMtime(item.mtime) ||
          saved.kind !== item.kind || saved.size !== item.size || saved.mtime !== item.mtime) {
        return undefined;
      }
    }
    return {
      attention: [...snap.attention],
      failed: this.failures(),
      nextAt: this.earliestNextAt(now),
    };
  }

  saveSnapshot(
    indexSha: string | null,
    state: JournalState,
    selection: LibrarySelection,
    files: LibraryInventoryItem[],
    trackedKeys: Set<string>,
    knownPaths: Set<string>,
    attention: string[],
    // For what the snapshot can't show: a download newer than the listing, or something in the way of
    // a path, which can be any file, folder or name, here or on main.
    lookAgain = false,
  ): void {
    const current = relevantPaths(files, trackedKeys, selection, knownPaths);
    const savedFiles = new Map<string, SnapshotFile>();
    let reusable = !lookAgain;
    for (const [path, item] of current) {
      if (!isFiniteMtime(item.mtime)) {
        // Without finite mtimes on every relevant file, idle stat-skip is unsafe.
        reusable = false;
        continue;
      }
      savedFiles.set(path, { kind: item.kind, size: item.size, mtime: item.mtime });
    }
    this.snapshot = {
      indexSha,
      stateKey: buildStateKey(state),
      files: savedFiles,
      trackedPaths: new Set(knownPaths),
      attention: [...attention],
      reusable,
    };
  }
}
