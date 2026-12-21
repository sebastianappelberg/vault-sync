import { plan, reconcile, type LocalEntry, type Ports, type State, type Tree } from "../../src/engine";
import { vaultKey, type Approval, type Files, type Snapshot } from "./model";
import { Git, Store, Vault, blobId } from "./ports";
import { Schedule } from "./replay";

function entries({ local, folders }: ReturnType<Vault["scan"]>): LocalEntry[] {
  return [
    ...Array.from(local, ([path, bytes]) => ({ kind: "file" as const, path, bytes })),
    ...Array.from(folders, path => ({ kind: "folder" as const, path })),
  ];
}

function tree(git: Git): Tree {
  const head = git.head();
  return { head, entries: Array.from(git.tree(head), ([path, entry]) =>
    entry.kind === "blob" ? { kind: "file", path, sha: entry.id } : { path, kind: entry.kind }) };
}

function initial(input: Snapshot): State {
  const paths = new Set([...(input.tracked ?? []), ...input.bases.keys()]);
  return { tracked: [...paths].map(path => {
    const bytes = input.bases.get(path);
    const base = bytes ? blobId(bytes) : bytes;
    const observed = input.lastNotes?.get(path);
    const localSha = observed ? blobId(observed) : null;
    return input.lastNotes && localSha !== (base ?? null) ? { path, base, localSha } : { path, base };
  }) };
}

export function device(input: Snapshot, clock = new Schedule(), shared?: Git) {
  // Seed the object database with historical bytes before advancing main.
  const history: Files = new Map();
  for (const [p, b] of input.bases) if (b) history.set(p, b);
  const git = shared ?? new Git(clock, history);
  const noteHead = history.size ? git.inspect().head : undefined;
  if (!shared) git.advance(input.remote, input.special);
  const vault = new Vault(clock, input.ignoresCase, input.local, input.folders);
  const store = new Store<State>(clock, { ...initial(input), noteHead });
  const options = { device: input.device, date: input.date, syncConfig: input.config };
  const pathKey = (p: string) => vaultKey(p, vault.ignoresCase);
  const ports: Ports = {
    vault: {
      pathKey,
      scan: async () => entries(vault.scan()),
      replace: async (p, before, after) => vault.replace(p, before ?? undefined, after ?? undefined),
      removeEmptyFolder: async p => vault.removeEmptyFolder(p),
    },
    git: {
      tree: async () => tree(git),
      blob: async sha => git.blob(sha),
      prepare: async (parent, changes, message) => {
        const next = git.tree(parent);
        for (const { path, bytes } of changes) {
          if (bytes) next.set(path, { kind: "blob", id: git.createBlob(bytes) });
          else next.delete(path);
        }
        return git.createCommit(parent, git.createTree(next), message);
      },
      publish: async commit => git.publish(commit),
      contains: async (head, commit) => git.ancestor(commit, head),
    },
    store: { load: async () => store.load(), save: async state => store.save(state) },
  };
  return {
    clock, git, vault, store, options, ports,
    run: (approvals?: Approval[]) => reconcile(ports, { ...options, approvals, onConflict: () => {} }),
    async preview(approvals?: Approval[]) {
      const remote = tree(git);
      const { tracked } = store.inspect();
      const blobs: Files = new Map();
      for (const e of remote.entries) if (e.kind === "file") blobs.set(e.sha, git.blob(e.sha));
      for (const t of tracked) if (t.base) blobs.set(t.base, git.blob(t.base));
      return plan({ ...options, approvals, pathKey, local: entries(vault.scan()), remote, blobs, tracked });
    },
  };
}

export type Device = ReturnType<typeof device>;
