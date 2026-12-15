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
export interface Vault {
  /** Pure normalized spelling, preserving filename structure and equal exactly for the same vault slot. */
  pathKey(path: string): string;
  /** Complete snapshot including folders and obstructions. Throw on incomplete scan. */
  scan(): Promise<LocalEntry[]>;
  /** Atomic, durable, exact spelling including parents. Create missing parents.
   * False means stale (including wrong spelling or occupied slot), no change. */
  replace(path: string, expected: Uint8Array | null, next: Uint8Array | null): Promise<boolean>;
  removeEmptyFolder(path: string): Promise<boolean>;
}
export interface Git {
  tree(): Promise<Tree>; // complete main, including unmanaged entries
  blob(sha: SHA): Promise<Uint8Array>;
  prepare(parent: SHA, changes: Change[], message: string): Promise<SHA>; // immutable commit
  publish(commit: SHA): Promise<boolean>; // fast-forward only, false on definite refusal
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
interface Publication { parent: SHA; commit: SHA; after: Tracked[] }
export type Pending =
  | { kind: "local"; action: LocalAction; beforeHash: SHA | null; afterHash: SHA | null }
  | (Publication & { kind: "push"; paths: string[] });
export interface State {
  tracked: Tracked[];
  pending?: Pending;
  /** Check ancestry for a superseded mixed push, but never retry it. */
  watch?: Publication;
}
export interface Store {
  load(): Promise<State | null>;
  save(state: State): Promise<void>; // atomic durable snapshot including binary fields
}
export interface Ports { vault: Vault; git: Git; store: Store }
export interface Approval { direction: "pull" | "push"; head: SHA; paths: string[] }
export interface Options {
  device: string;
  date: string; // YYYY-MM-DD
  syncConfig?: boolean;
  approvals?: Approval[];
}
export interface Snapshot extends Options {
  local: LocalEntry[];
  /** Pure normalized spelling, preserving filename structure and equal exactly for the same vault slot. */
  pathKey(path: string): string;
  tracked: Tracked[];
  remote: Tree;
  blobs: ReadonlyMap<SHA, Uint8Array>; // verified remote and merge-base bytes
}
export interface Conflict { path: string; copy: string }
export interface Plan {
  local: LocalAction[];
  remote: Change[];
  initial: Tracked[]; // full tracking snapshot before effects
  published: Tracked[]; // delta on confirmed publication
  conflicts: Conflict[];
  skipped: string[];
  approvals: Approval[]; // outstanding
}
export interface Outcome {
  status: "synced" | "approval" | "retry";
  conflicts: Conflict[];
  skipped: string[];
  approvals: Approval[];
}
