/** All paths are vault-relative with exact stored spellings. SHA means Git blob SHA-1. */
export type SHA = string;
export type LocalEntry =
  | { path: string; kind: "file"; bytes: Uint8Array }
  | { path: string; kind: "folder" | "symlink" | "unmanaged" };
export type RemoteEntry =
  | { path: string; kind: "file"; sha: SHA }
  | { path: string; kind: "symlink" | "submodule" | "folder" };
export interface Tree { head: SHA; entries: RemoteEntry[] }
export interface Change { path: string; bytes: Uint8Array | null }
/** An edit displaced from the path. Release it only once saved durably. Held is
 * what the quarantine holds where nothing stops a writer that still has it open.
 * The journal then tracks it until reclaim, instead of releasing it. */
export interface Rescue { rescued: Uint8Array; releaseQuarantine?(): Promise<void>; held?: Uint8Array }
/** A settled quarantine that may still receive a save, and its last known bytes. */
export interface Held { place: string; path: string; sha: SHA }
/** Typed is text that only an editor held as its file was deleted. It comes on top of a rescued edit.
 * Written is what an editor saved for an update, if it may differ, as it keeps no carriage returns. */
export type ReplaceOutcome = boolean | { landed: true; typed?: Uint8Array; written?: Uint8Array } & Partial<Rescue>;
export interface Vault {
  /** Obsidian's configuration folder, vault-relative. Never synced unless syncConfig is set. */
  readonly configDir?: string;
  /** Keep an independent durable copy until publication on buffered filesystems. */
  buffered?: boolean;
  /** Automatic local writes flush file and parent directory before returning. */
  durableWrites?: boolean;
  /** Names this run of Obsidian, where writes are not flushed. The same after only the plugin
   * reloads, and never the name of another run. A power cut ends the run, so a write read back in
   * this one can't turn out torn in it. Without a name, every difference is reviewed. */
  readonly run?: string;
  /** Milliseconds: the time of day, and a clock that never jumps but starts again with each run. */
  clock?(): { wall: number; up: number };
  /** May replay an interrupted empty-slot CAS without exposing partial bytes. */
  atomicCreate?(path: string, bytes: Uint8Array): boolean;
  /** Reject unsupported operations before starting an intent or making copies. */
  manualPull?(action: LocalAction): boolean;
  preflight?(actions: LocalAction[]): void;
  /** Pure normalized spelling, preserving filename structure and equal exactly for the same vault slot. */
  pathKey(path: string): string;
  /** Complete snapshot including folders and obstructions. Throw on incomplete scan. */
  scan(tracked?: Tracked[], placements?: State["notePlacements"]): Promise<LocalEntry[]>;
  /** Return true only if the exact stored path currently holds a regular file with those exact bytes. */
  holds?(path: string, expected: Uint8Array): Promise<boolean>;
  /** Whether a file about to change that is open in an editor may change now: nobody is typing,
   * and every editor holds just what is on disk. Undefined if no editor has it open. */
  atRest?(action: LocalAction): Promise<boolean | undefined>;
  /** Atomic, durable, exact spelling including parents. Create missing parents.
   * False means stale (including wrong spelling or occupied slot), no change. An open
   * note may show the change even so, if it could not be saved. */
  replace(path: string, expected: Uint8Array | null, next: Uint8Array | null, quarantine?: string): Promise<ReplaceOutcome>;
  /** Durably create a fresh place for whatever this replace may displace. The
   * intent names it next, so a place that is gone later was cleared, not unused.
   * Nothing held there is reclaimed before releaseQuarantine. */
  quarantine?(action: LocalAction): Promise<string | undefined>;
  /** Inspect that place after an interruption. Return releaseQuarantine whenever it
   * holds a note, and rescued only if the intent lacks those bytes. Empty if it
   * holds nothing. Null if the place is gone, so whatever it held is unknown.
   * Throw while it holds anything but a note, keeping the intent. */
  rescue?(quarantine: string, action: LocalAction): Promise<Partial<Rescue> | null>;
  /** Return bytes that differ from the recorded ones, leaving them held. Otherwise
   * true once nothing is held and no writer can have it open or make it again,
   * removing it only then. False to ask again next time, even if it is missing.
   * Throw if it cannot be checked. */
  reclaim?(held: Held): Promise<Uint8Array | boolean>;
  /** Remove places this vault has finished with, never one the saved intent
   * names. Briefly, after a sync, and never throws. */
  tidy?(load: () => Promise<State>): Promise<void>;
  removeEmptyFolder(path: string): Promise<boolean>;
}
export interface Git {
  tree(): Promise<Tree>; // complete main, including unmanaged entries
  blob(sha: SHA): Promise<Uint8Array>;
  prepare(parent: SHA, changes: Change[], message: string): Promise<SHA>; // immutable commit
  /** Fast-forward only, false on definite refusal. `start` can refuse right before main is changed. */
  publish(commit: SHA, start?: () => void): Promise<boolean>;
  refusal?: string; // GitHub's answer to the last refused publish
  contains(head: SHA, commit: SHA): Promise<boolean>; // inclusive ancestry, throw if unknown
}
/** Missing record = untracked. Missing base = tracked but unknown. null = known absent. */
export interface Tracked {
  path: string;
  base?: SHA | null;
  uncertain?: SHA[];
  /** Last observed local identity for one-to-one moves. Omitted when equal to base,
   * null for an observed absence. Never used as the merge base. */
  localSha?: SHA | null;
}
export interface LocalAction extends Change {
  kind: "replace" | "removeEmptyFolder";
  expected: Uint8Array | null;
  after: Tracked[];
  copy?: string; // must hold expected bytes before and after the operation
}
export interface Publication { parent: SHA; commit: SHA; after: Tracked[]; reports?: Conflict[] }
export interface Backup {
  path: string;
  sha: SHA;
  bytes: Uint8Array;
  source: "Before write" | "Intended write" | "Observed on device" | "Pre-swap edit";
}
export type Pending =
  | { kind: "local"; action: LocalAction; beforeHash: SHA | null; afterHash: SHA | null; quarantine?: string }
  | (Publication & { kind: "push"; paths: string[] });
export interface State {
  /** Main must still contain the commit behind our note observations. */
  noteHead?: SHA;
  /** Multiple verified versions can await manual placement at one path. */
  notePlacements?: [string, SHA | null, SHA | null][]; // path, offered bytes, upstream blob
  tracked: Tracked[];
  reports?: Conflict[];
  /** Notes whose edit during an interrupted write may be gone, until reported. */
  losses?: string[];
  /** Up to 0.3.14, missingOnly marked a conflict copy whose deletion needed review. Now ignored. */
  effects?: {
    path: string;
    current: SHA | null;
    missingOnly?: true;
    /** The run that wrote this and read it back. Null if the outcome is unknown or the owner placed
     * it. Absent up to 0.3.18, and where runs have no name. */
    run?: string | null;
    /** What the owner made of it in that run, until it is published. */
    seen?: SHA | null;
    /** Start of the time after which it counts as stored. See settle.ts. */
    since?: { run: string; wall: number; up: number };
  }[];
  backups?: Backup[];
  /** An unreported copy may not exist yet. Absent means its report was queued. */
  retained?: (Conflict & { bytes: Uint8Array; sha: SHA; unreported?: true })[];
  /** Deleted notes not yet reclaimed. Their edits are still looked for. */
  held?: Held[];
  pending?: Pending;
  /** Check ancestry for a superseded mixed push, but never retry it. */
  watch?: Publication;
}
export interface Store {
  load(): Promise<State | null>;
  save(state: State): Promise<void>; // atomic durable snapshot including binary fields
}
export interface Ports { vault: Vault; git: Git; store: Store }
export interface BulkApproval { direction: "pull" | "push"; head: SHA; paths: string[] }
export type Approval = BulkApproval | { direction: "rollback" | "placement"; expected: SHA | null; observed: SHA | null; head: SHA; paths: string[] };
export interface Options {
  device: string;
  onConflict?(conflict: Conflict): void | Promise<void>;
  /** An edit made to this note as a write was interrupted could not be recovered. */
  onLoss?(path: string): void | Promise<void>;
  date: string; // YYYY-MM-DD
  syncConfig?: boolean;
  visibleOnly?: boolean;
  /** Obsidian's configuration folder. Defaults to the vault's own, then to Obsidian's default. */
  configDir?: string;
  approvals?: Approval[];
}
export interface Snapshot extends Options {
  /** Exact paths waiting for the owner's review. They stay as they are on both
   * sides, and keep their tracking records so an approval can still apply. */
  review?: ReadonlySet<string>;
  local: LocalEntry[];
  /** Pure normalized spelling, preserving filename structure and equal exactly for the same vault slot. */
  pathKey(path: string): string;
  tracked: Tracked[];
  remote: Tree;
  blobs: ReadonlyMap<SHA, Uint8Array>; // verified remote and merge-base bytes
  /** Optional precomputed Git blob SHA-1 hashes for local managed files, keyed by exact path. */
  localHashes?: ReadonlyMap<string, SHA>;
}
export interface Conflict {
  path: string;
  copy: string;
  /** Published on main before local placement. Does not imply current availability. */
  publishedFirst?: true;
}
export interface Plan {
  local: LocalAction[];
  remote: Change[];
  initial: Tracked[]; // full tracking snapshot before effects
  published: Tracked[]; // delta on confirmed publication
  conflicts: Conflict[];
  skipped: string[];
  approvals: BulkApproval[]; // outstanding
  /** Existing files this plan replaces or removes, before any bulk threshold. */
  displaced: Record<BulkApproval["direction"], string[]>;
}
export interface PullReview {
  head: SHA;
  actions: (LocalAction & { incoming?: Uint8Array })[];
}
export interface Outcome {
  retryReason?: "history" | "open";
  /** Open files that wait until they are at rest. Everything else is settled unless partial. */
  open?: string[];
  review?: PullReview;
  status: "synced" | "approval" | "retry";
  conflicts: Conflict[];
  losses?: string[];
  skipped: string[];
  approvals: Approval[];
  /** Something else is blocked too. Its error shows once the listed files are settled. */
  partial?: true;
}
