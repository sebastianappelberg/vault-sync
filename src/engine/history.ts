import type { Git, SHA } from "./types";

// A stale ref can look exactly like a remote deletion or revert, even on
// repeated reads. Only compare journaled bases against their own history.
// A successful ref update can precede visibility on the read path. Retry
// only reads, never substitute a cached tree or relax the ancestry check.
export async function verifiedTree(git: Git, previous?: SHA) {
  let rejected: SHA | undefined;
  for (const delay of [0, 100, 300]) {
    if (delay) await new Promise(resolve => window.setTimeout(resolve, delay));
    const tree = await git.tree();
    if (!previous || tree.head === previous) return tree;
    // The ancestry of a particular pair of commits cannot change.
    if (tree.head !== rejected && await git.contains(tree.head, previous)) return tree;
    rejected = tree.head;
  }
  return undefined;
}
