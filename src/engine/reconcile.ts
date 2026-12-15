import { blobSha, same } from "./content";
import { note, parents, Slots, type PathRules } from "./paths";
import { plan } from "./plan";
import type { Git, LocalAction, LocalEntry, Options, Outcome, Ports, SHA, State, Tracked, Tree } from "./types";

function update(state: State, delta: Tracked[]): State {
  const next = new Map(state.tracked.map(t => [t.path, t]));
  for (const t of delta) next.set(t.path, t);
  return { ...state, tracked: [...next.values()] };
}

function holds(local: LocalEntry[], path: string, bytes: Uint8Array): boolean {
  return local.some(e => e.path === path && e.kind === "file" && same(e.bytes, bytes));
}

async function recover(ports: Ports, rules: Options & PathRules, state: State, outcome: Outcome): Promise<State> {
  const { vault, git, store } = ports;
  const { pending, ...settled } = state;
  if (!pending) return state;
  const tree = await git.tree();
  let next: State = settled;
  if (pending.kind === "push") {
    // The branch may have advanced or reverted our commit since the lost reply.
    let landed = await git.contains(tree.head, pending.commit);
    if (!landed && tree.head === pending.parent) {
      if (!pending.paths.every(path => note(path, rules))) {
        // Never resend an immutable commit containing a now-excluded change.
        // Its first request could still win a race against a fresh note-only
        // push. Watch the permitted transitions until main leaves this parent.
        const after = pending.after.filter(t => note(t.path, rules));
        if (after.length) next.watch = { parent: pending.parent, commit: pending.commit, after };
        await store.save(next);
        return next;
      }
      // The first request could still land. Retry only the same immutable commit.
      // Once main has advanced away from its parent, a late fast-forward to this
      // candidate is impossible unless the candidate is already in history.
      landed = await git.publish(pending.commit);
      if (!landed) {
        const latest = await git.tree();
        if (latest.head === pending.parent) return state;
        landed = await git.contains(latest.head, pending.commit);
      }
    }
    if (landed) next = update(settled, pending.after.filter(t => note(t.path, rules)));
  } else if (pending.action.kind === "replace") {
    const { path, copy, expected, after } = pending.action;
    const base = settled.tracked.find(t => t.path === path)?.base;
    // Even matching bytes could be the owner's edit before an interrupted CAS.
    const uncertain: SHA[] = [];
    if (base) uncertain.push(base);
    if (pending.afterHash && pending.afterHash === after[0]?.base) uncertain.push(pending.afterHash);
    next = update(settled, [{ path, uncertain }]);
    if (copy && expected) {
      const local = await vault.scan();
      if (!holds(local, path, expected) && !holds(local, copy, expected)) {
        const slots = new Slots(path => vault.pathKey(path), [...local, ...tree.entries]);
        const rescue = slots.conflict(path, rules);
        // Keep the original intent and bytes until the rescue has landed.
        const saved = update(settled, [{ path: rescue }]);
        await store.save({ ...saved, pending });
        if (!await vault.replace(rescue, null, expected)) throw new Error("Conflict rescue obstructed");
        next = update(next, [{ path: rescue, localSha: pending.beforeHash }]);
        outcome.conflicts.push({ path, copy: rescue });
      }
    }
  }
  await store.save(next);
  return next;
}

async function verified(git: Git, remote: Tree, local: LocalEntry[], state: State, options: PathRules) {
  const blobs = new Map<SHA, Uint8Array>();
  const bases = new Map(state.tracked.map(t => [t.path, t.base]));
  const hashes = new Map<string, SHA>();
  for (const entry of local) {
    if (entry.kind !== "file" || !note(entry.path, options)) continue;
    const sha = await blobSha(entry.bytes);
    hashes.set(entry.path, sha);
    blobs.set(sha, entry.bytes);
  }
  async function fetch(sha: SHA) {
    if (blobs.has(sha)) return;
    const bytes = await git.blob(sha);
    if (await blobSha(bytes) !== sha) throw new Error("Git blob SHA mismatch");
    blobs.set(sha, bytes);
  }
  for (const entry of remote.entries) {
    if (entry.kind !== "file" || !note(entry.path, options)) continue;
    const base = bases.get(entry.path);
    const here = hashes.get(entry.path);
    if (base === entry.sha || here === entry.sha) continue;
    await fetch(entry.sha);
    if (base && here && base !== here) await fetch(base);
  }
  return blobs;
}

/** Check the complete observation, including the absence of paths about to be deleted on Git. */
function current(before: LocalEntry[], actions: LocalAction[], actual: LocalEntry[]): boolean {
  const expected = new Map(before.map(e => [e.path, e]));
  for (const { path, bytes } of actions) {
    if (!bytes) expected.delete(path);
    else {
      for (const p of parents(path)) expected.set(p, { kind: "folder", path: p });
      expected.set(path, { kind: "file", path, bytes });
    }
  }
  if (actual.length !== expected.size) return false;
  return actual.every(e => {
    const old = expected.get(e.path);
    return old?.kind === e.kind && (e.kind !== "file" || old.kind === "file" && same(old.bytes, e.bytes));
  });
}

/** One caller at a time per store. Errors propagate with any unsettled intent still durable. */
export async function reconcile(ports: Ports, options: Options): Promise<Outcome> {
  const { vault, git, store } = ports;
  const outcome: Outcome = { status: "retry", conflicts: [], skipped: [], approvals: [] };
  const rules = { ...options, pathKey: (path: string) => vault.pathKey(path) };
  // A change of scope invalidates bases even when recovery or the first
  // request fails. Save it before any I/O beyond loading the device state.
  let state = await store.load() ?? { tracked: [] };
  const tracked = state.tracked.filter(t => note(t.path, rules));
  if (tracked.length !== state.tracked.length) {
    state = { ...state, tracked };
    await store.save(state);
  }
  state = await recover(ports, rules, state, outcome);
  if (state.pending) return outcome;
  let refusals = 0;
  passes: for (let pass = 0; pass < 16; pass++) {
    const local = await vault.scan();
    const remote = await git.tree();
    if (state.watch && remote.head !== state.watch.parent) {
      const { watch, ...rest } = state;
      const after = watch.after.filter(t => note(t.path, rules));
      state = await git.contains(remote.head, watch.commit) ? update(rest, after) : rest;
      await store.save(state);
    }
    const blobs = await verified(git, remote, local, state, rules);
    const work = await plan({ ...rules, local, remote, blobs, tracked: state.tracked });
    outcome.skipped = work.skipped;
    if (JSON.stringify(state.tracked) !== JSON.stringify(work.initial)) {
      state = { ...state, tracked: work.initial };
      await store.save(state);
    }
    if (work.approvals.length) return { ...outcome, status: "approval", approvals: work.approvals };
    for (const action of work.local) {
      const { path, bytes, expected, copy } = action;
      const covered = async () => !copy || !!expected && holds(await vault.scan(), copy, expected);
      const pending = {
        kind: "local" as const, action,
        beforeHash: expected && await blobSha(expected),
        afterHash: bytes && await blobSha(bytes),
      };
      await store.save({ ...state, pending });
      // A copy may have changed during the journal save or the head request.
      // Check it last, then use the post-CAS check for races inside replace.
      if ((await git.tree()).head !== remote.head || !await covered()) {
        await store.save(state);
        continue passes;
      }
      const landed = action.kind === "replace"
        ? await vault.replace(path, expected, bytes)
        : await vault.removeEmptyFolder(path);
      if (!landed) {
        await store.save(state);
        continue passes;
      }
      if (!await covered()) {
        state = await recover(ports, rules, { ...state, pending }, outcome);
        continue passes;
      }
      state = update(state, action.after);
      await store.save(state);
      // Only report the copy that actually protected the replacement.
      if (copy) outcome.conflicts.push({ path, copy });
    }
    if (!work.remote.length) {
      if (work.local.length || (await git.tree()).head !== remote.head ||
          !current(local, [], await vault.scan())) continue;
      return { ...outcome, status: "synced" };
    }
    const fresh = async () => current(local, work.local, await vault.scan()) && (await git.tree()).head === remote.head;
    if (!await fresh()) continue;
    const existing = new Set(remote.entries.filter(e => e.kind === "file").map(e => e.path));
    const removed = work.remote.filter(c => !c.bytes).length;
    const added = work.remote.filter(c => c.bytes && !existing.has(c.path)).length;
    const updated = work.remote.length - removed - added;
    const message = `Vault Sync from ${options.device}: ${updated} updated, ${added} added, ${removed} deleted\n\n`
      + work.remote.map(c => c.path).join("\n");
    const commit = await git.prepare(remote.head, work.remote, message);
    const pending = {
      kind: "push" as const, parent: remote.head, commit,
      paths: work.remote.map(c => c.path), after: work.published,
    };
    await store.save({ ...state, pending });
    if (!await fresh()) {
      await store.save(state);
      continue;
    }
    if (!await git.publish(commit)) {
      await store.save(state);
      if (++refusals >= 5) break;
      continue;
    }
    state = update(state, work.published);
    await store.save(state);
    for (const conflict of work.conflicts) {
      if (!work.local.some(a => a.path === conflict.copy)) outcome.conflicts.push(conflict);
    }
  }
  return outcome;
}
