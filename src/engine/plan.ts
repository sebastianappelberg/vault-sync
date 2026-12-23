import { blobSha, merge, same } from "./content";
import { note, parents, Slots } from "./paths";
import type { BulkApproval, Change, LocalAction, Plan, SHA, Snapshot, Tracked } from "./types";

function countMove(pool: Map<SHA, number>, sha: SHA): boolean {
  const count = pool.get(sha) ?? 0;
  if (!count) return false;
  pool.set(sha, count - 1);
  return true;
}

/** Existing files a direction replaces or removes. An addition in the same plan offsets a move. */
async function displaced(direction: BulkApproval["direction"], files: Map<string, SHA>, changes: Change[]): Promise<string[]> {
  const added = new Map<SHA, number>();
  for (const { path, bytes } of changes) {
    if (bytes && !files.has(path)) {
      const sha = await blobSha(bytes);
      added.set(sha, (added.get(sha) ?? 0) + 1);
    }
  }
  return changes.filter(({ path, bytes }) => {
    const sha = files.get(path);
    if (!sha) return false;
    return bytes ? direction === "pull" : !countMove(added, sha);
  }).map(c => c.path);
}

/** Held files count as if approved, or a large change could pass in parts.
 * Alone they change nothing, so they need no bulk review yet. */
function guard(s: Snapshot, direction: BulkApproval["direction"], size: number, now: string[], approved: string[] = []): BulkApproval[] {
  const paths = [...new Set([...now, ...approved])].sort();
  const head = s.remote.head;
  if (size < 5 || !now.length || paths.length * 5 <= size || s.approvals?.some(a => a.head === head &&
    a.direction === direction && paths.every(p => a.paths.includes(p)))) return [];
  return [{ direction, head, paths }];
}

/** Pure given a complete snapshot. Only the runner interacts with the three ports. */
export async function plan(s: Snapshot): Promise<Plan> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date)) throw new Error("Expected YYYY-MM-DD");
  // What would happen if the owner approved every file under review.
  const approved = s.review?.size ? await plan({ ...s, review: undefined }) : undefined;
  const needed = new Set(approved?.initial.map(t => t.path));
  const key = (path: string) => s.pathKey(path);
  const localSlots = new Slots(key, s.local);
  const remoteSlots = new Slots(key, s.remote.entries);
  const used = new Slots(key, [...s.local, ...s.remote.entries]);
  const tracked = new Map(s.tracked.filter(t => note(t.path, s)).map(t => [t.path, t]));
  const files = new Map<string, Uint8Array>();
  const hashes = new Map<string, SHA>();
  const remote = new Map<string, SHA>();
  const blocked = new Set<string>();
  const blockedParents = new Set<string>();
  const block = (path: string) => {
    blocked.add(used.key(path));
    for (const p of parents(path)) blockedParents.add(used.key(p));
  };
  for (const entry of s.remote.entries) {
    if (entry.kind === "file" && note(entry.path, s)) remote.set(entry.path, entry.sha);
    else if (entry.kind !== "folder") block(entry.path);
  }
  for (const path of s.review ?? []) {
    block(path);
    // It may be gone from both sides. A new conflict copy must not take its name.
    used.reserve(path);
  }
  // Excluded entries occupy slots, but their contents never participate in
  // move matching or hold a deletion elsewhere in the vault.
  const raw = new Map<string, SHA>();
  for (const entry of s.local) {
    if (entry.kind === "file" && note(entry.path, s)) {
      raw.set(entry.path, s.localHashes?.get(entry.path) ?? await blobSha(entry.bytes));
    }
  }
  const missing = new Map<SHA, number>();
  const trackedArrivals: SHA[] = [];
  for (const record of tracked.values()) {
    const previous = record.localSha === undefined ? record.base : record.localSha;
    const current = raw.get(record.path);
    if (previous && !current) missing.set(previous, (missing.get(previous) ?? 0) + 1);
    if (current && current !== previous) trackedArrivals.push(current);
  }
  // A move into a tracked slot can fill an absence or replace other bytes.
  // Reserve each new occurrence before admitting untracked duplicates.
  // Unchanged occurrences have no claim on a missing source.
  for (const sha of trackedArrivals) countMove(missing, sha);
  // Stable allocation when several oversized files could be the same moved note.
  const sorted = [...s.local].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  for (const entry of sorted) {
    const path = entry.path;
    if (entry.kind === "folder") continue;
    const sha = raw.get(path);
    if (entry.kind === "file" && sha &&
      (entry.bytes.length < 20 * 1024 * 1024 || tracked.has(path) || countMove(missing, sha))) {
      files.set(path, entry.bytes);
      hashes.set(path, sha);
    } else {
      block(path);
    }
  }
  const result: Plan = { local: [], remote: [], initial: [], published: [], conflicts: [], skipped: [], approvals: [],
    displaced: { pull: [], push: [] } };
  const skipped = new Set<string>();
  const held = new Set<SHA>();
  const paths = [...new Set([...tracked.keys(), ...files.keys(), ...remote.keys()])].sort();
  const skip = (path: string) => {
    skipped.add(path);
    const sha = hashes.get(path);
    if (sha) held.add(sha);
    // A held-back remote file has never been observed locally as a deletion.
    // One under review was, and so may others it holds up, such as its missing
    // siblings. Keep every record that an approval would still need.
    if (!files.has(path) && !s.review?.has(path) && !needed.has(path)) tracked.delete(path);
  };
  const obstructed = (path: string) => [...parents(path), path].some(p => blocked.has(used.key(p)));
  for (const path of paths) {
    if (obstructed(path) || blockedParents.has(used.key(path)) && (files.has(path) || remote.has(path)) ||
        parents(path).some(p => used.alternate(p)) || remoteSlots.alternate(path) && remoteSlots.at(path).length > 1) {
      skip(path);
      continue;
    }
    const aliases = used.at(path).filter(p => p !== path);
    if (!aliases.length) continue;
    // A lone empty folder can be removed using its actual spelling (F5).
    if (remote.has(path) && aliases.every(p => localSlots.folders.has(p) && !remoteSlots.at(p).includes(p))) continue;
    // A case-only move is safe if the old spelling is unchanged on the other side.
    const other = aliases[0]!;
    if (aliases.length === 1 && [path, other].some(old => {
      const next = old === path ? other : path;
      const base = tracked.get(old)?.base;
      return base && !tracked.get(next)?.base && (
        hashes.get(old) === base && !remote.has(old) && remote.has(next) && !files.has(next) ||
        remote.get(old) === base && !files.has(old) && files.has(next) && !remote.has(next));
    })) continue;
    skip(path);
  }

  // If a file must stay put, do not plan changes through it in either tree.
  // This includes siblings of a protected child under a file/folder collision.
  const barriers = new Set([...skipped].filter(p => files.has(p) || remote.has(p)).map(p => used.key(p)));
  for (const path of paths) {
    if (parents(path).some(p => barriers.has(used.key(p)))) skip(path);
  }

  // A deferred child also blocks converting a remote file into its parent folder.
  for (const path of remote.keys()) {
    if (!localSlots.folders.has(path)) continue;
    const children = [...files.keys()].filter(p => p.startsWith(path + "/"));
    if (children.some(p => skipped.has(p))) {
      skip(path);
      for (const child of children) skip(child);
    }
  }

  const deletions = new Set<string>();
  for (const [path, sha] of hashes) {
    if (!skipped.has(path) && !remote.has(path) && tracked.get(path)?.base === sha) deletions.add(path);
  }
  // Only skipped managed notes can hold back a deletion. Pair successful
  // additions first if several managed files share the same bytes.
  const destinations = new Map<SHA, number>();
  for (const [path, sha] of hashes) {
    if (!skipped.has(path) && !tracked.get(path)?.base && !remote.has(path)) {
      destinations.set(sha, (destinations.get(sha) ?? 0) + 1);
    }
  }
  for (const path of paths) {
    const sha = remote.get(path);
    if (!sha || files.has(path) || skipped.has(path) || tracked.get(path)?.base !== sha) continue;
    if (held.has(sha) && !countMove(destinations, sha)) {
      // Retain the old base so that a later successful move can finish its deletion.
      skipped.add(path);
      if (localSlots.folders.has(path)) {
        for (const child of files.keys()) if (child.startsWith(path + "/")) skip(child);
      }
    }
  }
  // Git folders only survive if at least one child survives. Unmanaged
  // descendants already block the conversion in the obstruction checks above.
  const remoteDeletions = new Set<string>();
  const survivingFolders = new Set<string>();
  for (const [path, sha] of remote) {
    if (!files.has(path) && !skipped.has(path) && tracked.get(path)?.base === sha) {
      remoteDeletions.add(path);
    } else {
      for (const parent of parents(path)) survivingFolders.add(parent);
    }
  }
  const removals: LocalAction[] = [], writes: LocalAction[] = [];
  const rmdir = new Set<string>();
  const change = (path: string, bytes: Uint8Array | null, base: SHA | null, copy?: string) => {
    const expected = files.get(path) ?? null;
    const record: Tracked = { path, base };
    const action: LocalAction = { kind: "replace", path, expected, bytes, after: [record] };
    if (copy) action.copy = copy;
    (bytes ? writes : removals).push(action);
    return record;
  };
  const publish = async (path: string, bytes: Uint8Array | null, adopt = true) => {
    result.remote.push({ path, bytes });
    if (!adopt) return;
    const base = bytes ? await blobSha(bytes) : null;
    result.published.push({ path, base });
    return base;
  };
  const copies: LocalAction[] = [];
  const saveCopy = async (path: string, bytes: Uint8Array) => {
    const copy = used.conflict(path, s);
    result.conflicts.push({ path, copy });
    const localSha = await publish(copy, bytes);
    copies.push({ kind: "replace", path: copy, expected: null, bytes, after: [{ path: copy, base: null, localSha }] });
    return copy;
  };
  const read = (sha: SHA) => {
    const bytes = s.blobs.get(sha);
    if (!bytes) throw new Error("Missing verified blob");
    return bytes;
  };

  for (const path of paths) {
    const a = hashes.get(path), b = remote.get(path), prior = tracked.get(path);
    const bytes = files.get(path);
    if (bytes && !prior) tracked.set(path, { path });
    if (skipped.has(path)) continue;
    if (a === b) {
      if (a) tracked.set(path, { path, base: a });
      else tracked.delete(path);
      continue;
    }
    if (!b && bytes && a) {
      if (deletions.has(path)) change(path, null, null);
      else if (survivingFolders.has(path) || prior?.uncertain?.includes(a)) {
        change(path, null, null, await saveCopy(path, bytes));
      } else await publish(path, bytes);
      continue;
    }
    if (!b) continue;
    if (!bytes) {
      if (remoteDeletions.has(path)) {
        await publish(path, null);
        continue;
      }
      const folder = localSlots.at(path).find(p => localSlots.folders.has(p));
      if (folder) {
        const children = [...files.keys()].filter(p => p.startsWith(folder + "/") && !deletions.has(p));
        if (children.length) {
          if (folder !== path || children.some(p => skipped.has(p))) { skip(path); continue; }
          // Relocate the remote file and create the subtree in one immutable tree.
          // Leave its new path unbased so the next pass pulls the copy.
          const copy = used.conflict(path, s, "remote");
          result.conflicts.push({ path, copy });
          await publish(copy, read(b), false);
          await publish(path, null);
          continue;
        }
        for (const p of localSlots.folders) if (p === folder || p.startsWith(folder + "/")) rmdir.add(p);
      }
      change(path, read(b), b);
      continue;
    }
    if (prior?.base === b) await publish(path, bytes);
    else if (prior?.base === a) change(path, read(b), b);
    else {
      const incoming = read(b);
      const merged = prior?.base ? merge(path, bytes, read(prior.base), incoming) : null;
      if (!merged) change(path, incoming, b, await saveCopy(path, bytes));
      else {
        // The merge result is the local identity before publication. Its
        // merge base remains the incoming blob until the ref update lands.
        const unchanged = same(merged, bytes);
        const record: Tracked = unchanged ? { path, base: b } : change(path, merged, b);
        if (!same(merged, incoming)) record.localSha = await publish(path, merged);
        if (unchanged) tracked.set(path, record);
      }
    }
  }
  const folders = [...rmdir].sort((a, b) => b.length - a.length).map((path): LocalAction =>
    ({ kind: "removeEmptyFolder", path, expected: null, bytes: null, after: [] }));
  result.local = [...copies, ...removals, ...folders, ...writes];
  // Remove former descendants before inserting a file at their parent path.
  result.remote.sort((a, b) => Number(!!a.bytes) - Number(!!b.bytes));
  result.skipped = [...skipped].filter(path => !s.review?.has(path));
  result.displaced = {
    pull: await displaced("pull", hashes, result.local.filter(c => c.kind === "replace")),
    push: await displaced("push", remote, result.remote),
  };
  // Each plan offsets moves only with its own additions. A conflict copy that
  // waits for an approval must not excuse a deletion that happens now.
  result.approvals = [
    ...guard(s, "pull", hashes.size, result.displaced.pull, approved?.displaced.pull),
    ...guard(s, "push", remote.size, result.displaced.push, approved?.displaced.push),
  ];
  // Approval can be postponed indefinitely. Persist observations now, but
  // reserve generated names only when the pass can actually create them.
  if (!result.approvals.length) {
    for (const { path } of copies) tracked.set(path, { path });
  }
  // Transfer local identity in one durable snapshot: a missing source loses
  // its match even if its Git base must stay for a deferred deletion. The
  // destination retains the bytes' identity even without a Git base.
  result.initial = [...tracked.values()].map(({ localSha: _, ...record }) => {
    const localSha = hashes.get(record.path) ?? null;
    return localSha === (record.base ?? null) ? record : { ...record, localSha };
  });
  return result;
}
