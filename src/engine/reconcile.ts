import { verifiedTree } from "./history";
import { blobSha, same } from "./content";
import { note, parents, Slots, type PathRules } from "./paths";
import { plan } from "./plan";
import { intact, since } from "./settle";
import type { Approval, Backup, Conflict, Git, LocalAction, LocalEntry, Options, Outcome, Ports, Publication, ReplaceOutcome, Rescue, SHA, State, Tracked, Tree } from "./types";

type Effect = NonNullable<State["effects"]>[number];

export const MAX_BLOB_CONCURRENCY = 5;

export async function runBounded<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  let hasError = false;
  let firstError: unknown;
  const worker = async () => {
    while (!hasError && next < items.length) {
      const item = items[next++]!;
      try {
        await fn(item);
      } catch (error) {
        if (!hasError) {
          hasError = true;
          firstError = error;
        }
        return;
      }
    }
  };
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, worker));
  if (hasError) throw firstError;
}

function didLand(outcome: ReplaceOutcome): boolean {
  return typeof outcome === "boolean" ? outcome : outcome.landed;
}

function update(state: State, delta: Tracked[]): State {
  const next = new Map(state.tracked.map(t => [t.path, t]));
  for (const t of delta) next.set(t.path, t);
  return { ...state, tracked: [...next.values()] };
}

function holds(local: LocalEntry[], path: string, bytes: Uint8Array): boolean {
  return local.some(e => e.path === path && e.kind === "file" && same(e.bytes, bytes));
}

function sameUncertain(a?: SHA[], b?: SHA[]): boolean {
  return a === b || !!a && !!b && a.length === b.length && a.every((sha, i) => sha === b[i]);
}

export function sameTracked(a: Tracked[], b: Tracked[]): boolean {
  if (a.length !== b.length) return false;
  const byPath = new Map(b.map(t => [t.path, t]));
  if (byPath.size !== a.length) return false;
  for (const x of a) {
    const y = byPath.get(x.path);
    if (!y) return false;
    byPath.delete(x.path);
    if (x.base !== y.base || x.localSha !== y.localSha || !sameUncertain(x.uncertain, y.uncertain)) return false;
  }
  return true;
}

// Queue in the same commit as the effect. A crash during notification
// can repeat a message but cannot consume it before the UI receives it.
function enqueue(state: State, conflict: Conflict): State {
  return { ...state, reports: [...(state.reports ?? []), conflict] };
}

async function deliver(ports: Ports, options: Options, outcome: Outcome, state: State): Promise<State> {
  if (!state.reports?.length && !state.losses?.length) return state;
  for (const conflict of state.reports ?? []) {
    if (!outcome.conflicts.includes(conflict)) outcome.conflicts.push(conflict);
    await options.onConflict?.(conflict);
  }
  for (const path of state.losses ?? []) {
    if (!outcome.losses?.includes(path)) outcome.losses = [...(outcome.losses ?? []), path];
    await options.onLoss?.(path);
  }
  const rest = { ...state };
  if (options.onConflict) delete rest.reports;
  if (options.onLoss) delete rest.losses;
  if (!options.onConflict && !options.onLoss) return state;
  await ports.store.save(rest);
  return rest;
}

// Bytes and intent commit together before touching the vault. Keep these
// snapshots independent of tracking, even if a later head reverts a merge.
function archive(state: State, path: string, sha: SHA | null, bytes: Uint8Array | null, source: Backup["source"]): State {
  if (!bytes || !sha || state.backups?.some(b => b.path === path && b.sha === sha)) return state;
  return { ...state, backups: [...(state.backups ?? []), { path, sha, bytes, source }] };
}

// Only a write read back in this run may name it. Any other outcome is unknown.
function remember({ vault }: Ports, state: State, path: string, current: SHA | null, readBack = false): State {
  if (!vault.buffered) return state;
  const effect = { path, current, ...(vault.run && (readBack ? { run: vault.run, ...since(vault) } : { run: null })) };
  return { ...state, effects: [...(state.effects ?? []).filter(e => e.path !== path), effect] };
}

function forget(state: State, path: string): State {
  if (!state.effects?.some(e => e.path === path)) return state;
  return { ...state, effects: state.effects.filter(e => e.path !== path) };
}

// A flushed write needs no review later, not even of a conflict copy that goes
// missing. Keep full rollback checks for buffered and interrupted writes.
function written(ports: Ports, state: State, path: string, current: SHA | null): State {
  return ports.vault.durableWrites ? forget(state, path) : remember(ports, state, path, current, true);
}

// The owner's own content settles an older or interrupted write once GitHub has it: any difference
// was made or reviewed by the owner, and the next one is a new edit. Only a desktop that leaves
// pulls to the owner neither flushes nor names its runs, and goes on asking.
const settles = ({ vault }: Ports) => !!(vault.durableWrites || vault.run);

// Only a confirmed publication advances bases and releases its notices.
function confirmed(ports: Ports, state: State, publication: Publication, rules: PathRules): State {
  const after = publication.after.filter(t => note(t.path, rules));
  let next = update(state, after);
  const landed = new Map(after.map(t => [t.path, t.base]));
  // A generated copy starts without an upstream blob. Once published,
  // another placement after deletion is a stale download, not a new copy.
  if (next.notePlacements) next.notePlacements = next.notePlacements.map(([path, sha, source]) =>
    [path, sha, !source && sha && landed.get(path) === sha ? sha : source]);
  if (next.effects) next.effects = next.effects.flatMap(effect => {
    const current = landed.get(effect.path);
    if (settles(ports) && current !== undefined && current !== effect.current) return [];
    return current === undefined ? effect : { ...effect, current };
  });
  for (const conflict of publication.reports ?? []) next = enqueue(next, { ...conflict, publishedFirst: true });
  return next;
}

async function reviewEffects(ports: Ports, state: State, local: LocalEntry[], remote: Tree, options: Options & PathRules) {
  const approvals: Approval[] = [];
  const entries = new Map(local.map(e => [e.path, e]));
  const upstream = new Map(remote.entries.filter(e => e.kind === "file").map(e => [e.path, e.sha]));
  let next = state;
  const hashes = new Map<string, SHA>();
  const bases = new Map(state.tracked.map(t => [t.path, t.base]));
  const effects = new Map(state.effects?.map(e => [e.path, e.current]));
  // Persist rollback evidence before the planner can adopt a manual
  // placement as a base. Reserve only the exact bytes actually observed.
  for (const [path, offered] of state.notePlacements ?? []) {
    const entry = entries.get(path);
    if (!offered || entry?.kind !== "file") continue;
    if (!hashes.has(path)) hashes.set(path, await blobSha(entry.bytes));
    if (hashes.get(path) !== offered) continue;
    if (!bases.has(path)) {
      next = update(next, [{ path, localSha: offered }]);
      bases.set(path, undefined);
    }
    if (!effects.has(path) || (upstream.get(path) === offered && effects.get(path) !== offered)) {
      next = remember(ports, next, path, offered);
      effects.set(path, offered);
    }
  }
  const placed = new Set(state.notePlacements?.map(([path]) => path));
  const keep = (effect: Effect) => { next = { ...next, effects: next.effects!.map(e => e.path === effect.path ? effect : e) }; };
  for (const effect of next.effects ?? []) {
    const { path, current } = effect;
    // The scan doesn't look there, as after a change of configuration folder. Nothing is missing.
    if (!note(path, options)) continue;
    const entry = entries.get(path);
    if (entry && entry.kind !== "file" && entry.kind !== "folder") continue;
    const bytes = entry?.kind === "file" ? entry.bytes : null;
    const observed = bytes && (hashes.get(path) ?? await blobSha(bytes));
    if (observed === current) {
      const { seen, ...unedited } = effect;
      const left = placed.has(path) ? unedited : intact(ports.vault, unedited);
      if (!left) next = forget(next, path);
      else if (left !== unedited || seen !== undefined) keep(left);
      continue;
    }
    // The owner's change, seen in the run that made the write or still just as it was seen then.
    // Remember it, as Obsidian may stop before it is published, and a power cut could then tear it.
    if (effect.seen === observed) continue;
    if (effect.run && effect.run === ports.vault.run) {
      next = archive(next, path, observed, bytes, "Observed on device");
      keep({ ...effect, seen: observed });
      continue;
    }
    // Unfamiliar bytes may be a genuine edit or a torn write of any shape.
    // Preserve both possibilities. A grant cannot follow a changed snapshot.
    next = archive(next, path, observed, bytes, "Observed on device");
    const head = remote.head;
    const approved = options.approvals?.some(a => a.direction === "rollback" &&
      a.head === head && a.expected === current && a.observed === observed && a.paths.includes(path));
    if (!approved) approvals.push({ direction: "rollback", head, observed, expected: current, paths: [path] });
    else if ((upstream.get(path) ?? null) === observed)
      next = settles(ports) ? forget(next, path) : remember(ports, next, path, observed);
  }
  // An exported snapshot can be placed long after main changed or deleted it.
  // Never treat that exact old download as a fresh edit without review.
  const checked = new Set<string>();
  for (const [path, offered, source] of state.notePlacements ?? []) {
    const entry = entries.get(path), expected = upstream.get(path) ?? null;
    if (expected === source || expected === offered || checked.has(path)) continue;
    if (offered === null) {
      // The owner may have moved the previous file aside for a pull that
      // main has since reverted. Don't propagate that gap as a deletion.
      if (entry || bases.get(path) !== expected) continue;
    } else {
      if (entry?.kind !== "file" || bases.get(path) === offered) continue;
      if (hashes.get(path) !== offered) continue;
    }
    checked.add(path);
    const head = remote.head;
    if (!options.approvals?.some(a => a.direction === "placement" && a.head === head &&
        a.expected === expected && a.observed === offered && a.paths.includes(path)))
      approvals.push({ direction: "placement", head, observed: offered, expected, paths: [path] });
  }
  if (next !== state) await ports.store.save(next);
  return { state: next, approvals };
}

// A read-back proves visibility only. Keep the displaced bytes in strict
// storage across every later save, including interrupted-push recovery.
function protect(ports: Ports, state: State, action: LocalAction, sha: SHA | null): State {
  const { path, copy, expected } = action;
  if (!ports.vault.buffered || !copy || !expected || !sha) return state;
  return { ...state, retained: [...(state.retained ?? []), { path, copy, bytes: expected, sha }] };
}

// Keep an edit displaced by the write itself. Once this is saved the original
// can go: restore names, writes and reports the conflict copy.
async function retain(state: State, path: string, bytes: Uint8Array): Promise<State> {
  const sha = await blobSha(bytes);
  const next = archive(state, path, sha, bytes, "Pre-swap edit");
  return { ...next, retained: [...(next.retained ?? []), { path, copy: "", bytes, sha, unreported: true }] };
}

// The save that consumes a quarantine goes on tracking what it holds.
async function track(state: State, place: string | undefined, path: string, rescue: Partial<Rescue> | null): Promise<State> {
  if (!place || !rescue?.held) return state;
  return { ...state, held: [...(state.held ?? []), { place, path, sha: await blobSha(rescue.held) }] };
}

// A save may still have reached a held note. Keep it in the same commit that
// records it as seen, so neither a failure nor a crash can forget it.
async function reclaim(ports: Ports, state: State): Promise<State> {
  for (const item of state.held ?? []) {
    const found = await ports.vault.reclaim?.(item) ?? false;
    if (!found) continue;
    const others = state.held!.filter(h => h.place !== item.place);
    state = found === true ? { ...state, held: others }
      : { ...await retain(state, item.path, found), held: [...others, { ...item, sha: await blobSha(found) }] };
    await ports.store.save(state);
  }
  return state;
}

// Failing to reclaim a saved edit only leaves a private copy behind.
async function release(rescue: Partial<Rescue> | null) {
  try { await rescue?.releaseQuarantine?.(); } catch { /* already durable */ }
}

// The configuration folder may have changed since the note was there. Nothing
// is written in it, so its conflict copy goes to the vault's root instead.
function conflictCopy(slots: Slots, path: string, rules: Options & PathRules): string {
  const copy = slots.conflict(path, rules);
  return note(copy, rules) ? copy : slots.conflict(path.slice(path.lastIndexOf("/") + 1), rules);
}

async function restore(ports: Ports, rules: Options & PathRules, state: State, local: LocalEntry[],
  remote: Tree, outcome: Outcome): Promise<State> {
  if (!state.retained?.length) return state;
  const slots = new Slots(p => ports.vault.pathKey(p), [...local, ...remote.entries]);
  const retained = [...state.retained];
  // A missing file may await review under its name. An interrupted copy of our
  // own reuses the name it was given.
  for (const { path, current } of state.effects ?? [])
    if (current && !retained.some(r => r.copy === path)) slots.reserve(path);
  const published = new Set<number>();
  for (let i = 0; i < retained.length; i++) {
    let item = retained[i]!;
    // Only release the full bytes. The independent effect record
    // still guards a missing copy even after successful publication.
    if (remote.entries.some(e => e.kind === "file" && e.path === item.copy && e.sha === item.sha)) published.add(i);
    else if (!holds(local, item.copy, item.bytes)) {
      // A folder above it may have been given another case since.
      const parent = parents(item.path).at(-1), name = item.path.slice(parent ? parent.length + 1 : 0);
      const above = parent && local.find(e => e.kind === "folder" && rules.pathKey(e.path) === rules.pathKey(parent))?.path;
      const copy = conflictCopy(slots, above ? above + "/" + name : item.path, rules);
      const action: LocalAction = { kind: "replace", path: copy, expected: null, bytes: item.bytes, after: [] };
      ports.vault.preflight?.([action]);
      // Owe the report before the copy can exist. A crash may repeat it.
      item = retained[i] = { ...item, copy, unreported: true };
      state = archive(update(state, [{ path: copy }]), copy, item.sha, item.bytes, "Intended write");
      state = { ...remember(ports, state, copy, item.sha), retained: [...retained] };
      await ports.store.save(state);
      if (!didLand(await ports.vault.replace(copy, null, item.bytes))) throw new Error("Conflict rescue obstructed");
      state = written(ports, state, copy, item.sha);
      local.push({ kind: "file", path: copy, bytes: item.bytes });
    }
    if (item.unreported) {
      const { unreported, ...reported } = item;
      retained[i] = reported;
      state = { ...enqueue(state, { path: item.path, copy: item.copy }), retained: [...retained] };
    }
  }
  state = { ...state, retained: retained.filter((_, i) => !published.has(i)) };
  await ports.store.save(state);
  return deliver(ports, rules, outcome, state);
}

async function recover(ports: Ports, rules: Options & PathRules, state: State, outcome: Outcome): Promise<State> {
  const { vault, git, store } = ports;
  const { pending, ...settled } = state;
  if (!pending) return state;
  const tree = await verifiedTree(git, pending.kind === "push" ? pending.parent : undefined);
  if (!tree) { outcome.retryReason = "history"; return state; }
  let next: State = settled;
  let displaced: Partial<Rescue> | null = null;
  if (pending.kind === "push") {
    // The branch may have advanced or reverted our commit since the lost reply.
    let landed = await git.contains(tree.head, pending.commit);
    if (!landed && tree.head === pending.parent) {
      if (!pending.paths.every(path => note(path, rules))) {
        // Never resend an immutable commit containing a now-excluded change.
        // Its first request could still win a race against a fresh note-only
        // push. Watch the permitted transitions until main leaves this parent.
        const after = pending.after.filter(t => note(t.path, rules));
        if (after.length || pending.reports?.length) next.watch = { parent: pending.parent, commit: pending.commit, after, reports: pending.reports };
        await store.save(next);
        return next;
      }
      // The first request could still land. Retry only the same immutable commit.
      // Once main has advanced away from its parent, a late fast-forward to this
      // candidate is impossible unless the candidate is already in history.
      landed = await git.publish(pending.commit);
      if (!landed) {
        const latest = await verifiedTree(git, pending.parent);
        if (!latest) { outcome.retryReason = "history"; return state; }
        if (latest.head === pending.parent) return state;
        landed = await git.contains(latest.head, pending.commit);
      }
    }
    if (landed) next = confirmed(ports, { ...settled, noteHead: pending.commit }, pending, rules);
  } else if (pending.action.kind === "replace") {
    const { path, copy, expected, after } = pending.action;
    if (pending.quarantine) displaced = await vault.rescue?.(pending.quarantine, pending.action) ?? null;
    const base = settled.tracked.find(t => t.path === path)?.base;
    // A crash before a first exclusive create leaves no displaced bytes.
    // Retry only the original verified upstream version, with the original
    // intent still durable. Any occupied slot goes through normal recovery.
    const bytes = pending.action.bytes;
    if (!expected && !copy && !base && bytes && pending.afterHash &&
        after[0]?.base === pending.afterHash && note(path, rules) &&
        !settled.effects?.some(e => e.path === path) &&
        vault.atomicCreate?.(path, bytes) &&
        tree.entries.some(e => e.kind === "file" && e.path === path && e.sha === pending.afterHash) &&
        await blobSha(bytes) === pending.afterHash) {
      const local = await vault.scan(state.tracked, state.notePlacements);
      const slots = new Slots(p => vault.pathKey(p), [...tree.entries, ...local]);
      const ancestors = parents(path);
      if (!local.some(e => vault.pathKey(e.path) === vault.pathKey(path)) &&
          !ancestors.some(p => local.some(e => e.path === p && e.kind !== "folder")) &&
          ![...ancestors, path].some(p => slots.alternate(p)) &&
          (await git.tree()).head === tree.head) {
        await vault.replace(path, null, bytes);
      }
    }
    // Even matching bytes could be the owner's edit before an interrupted CAS.
    const uncertain: SHA[] = [];
    if (base) uncertain.push(base);
    if (pending.afterHash && pending.afterHash === after[0]?.base) uncertain.push(pending.afterHash);
    next = remember(ports, update(settled, [{ path, uncertain }]), path, pending.afterHash);
    if (vault.buffered) {
      next = archive(next, path, pending.beforeHash, expected, "Before write");
      next = archive(next, path, pending.afterHash, pending.action.bytes, "Intended write");
    }
    if (copy && expected) {
      const local = await vault.scan(state.tracked, state.notePlacements);
      if (holds(local, copy, expected)) {
        next = protect(ports, next, pending.action, pending.beforeHash);
        next = enqueue(next, { path, copy });
      } else if (!holds(local, path, expected)) {
        // The first copy was never reported. It may hold a later edit now.
        const changed = local.some(e => e.path === copy && e.kind === "file");
        if (changed) next = enqueue(next, { path, copy });
        const slots = new Slots(path => vault.pathKey(path), [...local, ...tree.entries]);
        const rescue = conflictCopy(slots, path, rules);
        // Keep the original intent and bytes until the rescue has landed.
        vault.preflight?.([{ kind: "replace", path: rescue, expected: null, bytes: expected, after: [] }]);
        let saved = update(changed ? enqueue(settled, { path, copy }) : settled, [{ path: rescue }]);
        if (vault.buffered) {
          saved = remember(ports, saved, rescue, pending.beforeHash);
          saved = archive(saved, rescue, pending.beforeHash, expected, "Intended write");
        }
        // Name the rescue in the intent too, so a restart recognises it.
        await store.save({ ...saved, pending: { ...pending, action: { ...pending.action, copy: rescue } } });
        if (!didLand(await vault.replace(rescue, null, expected))) throw new Error("Conflict rescue obstructed");
        next = update(next, [{ path: rescue, localSha: pending.beforeHash }]);
        next = protect(ports, next, { ...pending.action, copy: rescue }, pending.beforeHash);
        if (vault.buffered) next = archive(next, rescue, pending.beforeHash, expected, "Intended write");
        next = enqueue(remember(ports, next, rescue, pending.beforeHash), { path, copy: rescue });
      }
    }
    if (displaced?.rescued) next = await retain(next, path, displaced.rescued);
    next = await track(next, pending.quarantine, path, displaced);
    // Nothing is held, though the place or its files may have been cleared. An
    // empty place means no move, unless the note shows the write did happen.
    // Without the place, only the unchanged note proves nothing was lost.
    if (pending.quarantine && !displaced?.rescued && !displaced?.releaseQuarantine && !displaced?.held) {
      const local = await vault.scan(state.tracked, state.notePlacements);
      const landed = bytes ? holds(local, path, bytes) : !local.some(e => e.path === path);
      if (displaced ? landed : !(expected && holds(local, path, expected))) {
        next = archive(next, path, pending.beforeHash, expected, "Before write");
        next = archive(next, path, pending.afterHash, bytes, "Intended write");
        next = { ...next, losses: [...(next.losses ?? []), path] };
      }
    }
  }
  // The interrupted write may have been in what is now the configuration folder.
  next = { ...next, tracked: next.tracked.filter(t => note(t.path, rules)) };
  await store.save(next);
  await release(displaced);
  return deliver(ports, rules, outcome, next);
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
  const needed = new Set<SHA>();
  for (const entry of remote.entries) {
    if (entry.kind !== "file" || !note(entry.path, options)) continue;
    const base = bases.get(entry.path);
    const here = hashes.get(entry.path);
    if (base === entry.sha || here === entry.sha) continue;
    if (!blobs.has(entry.sha)) needed.add(entry.sha);
    if (base && here && base !== here && !blobs.has(base)) needed.add(base);
  }
  await runBounded([...needed], MAX_BLOB_CONCURRENCY, async sha => {
    const bytes = await git.blob(sha);
    if (await blobSha(bytes) !== sha) throw new Error("Git blob SHA mismatch");
    blobs.set(sha, bytes);
  });
  return { blobs, hashes };
}

/** Check the complete observation, including the absence of paths about to be deleted on Git.
 * The text of a loose file may differ. */
function current(before: LocalEntry[], actions: LocalAction[], actual: LocalEntry[], loose?: Set<string>): boolean {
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
    return old?.kind === e.kind && (e.kind !== "file" || loose?.has(e.path) || old.kind === "file" && same(old.bytes, e.bytes));
  });
}

/** One caller at a time per store. Errors propagate with any unsettled intent still durable. */
export async function reconcile(input: Ports, options: Options): Promise<Outcome> {
  const { vault, git } = input;
  const outcome: Outcome = { status: "retry", conflicts: [], skipped: [], approvals: [] };
  const rules = { ...options, configDir: options.configDir ?? vault.configDir, pathKey: (path: string) => vault.pathKey(path) };
  // A change of scope invalidates bases even when recovery or the first
  // request fails. Save it before any I/O beyond loading the device state.
  let state = await input.store.load() ?? { tracked: [] };
  // A pass can restart without saving. Count only completed saves, including
  // those made by recovery and review helpers, across the entire reconcile.
  let durableHead = state.noteHead;
  const store = {
    load: () => input.store.load(),
    async save(snapshot: State) {
      await input.store.save(snapshot);
      durableHead = snapshot.noteHead;
    },
  };
  const ports = { vault, git, store };
  // Open files that are not at rest. Like files under review, they wait alone.
  const open = new Set<string>();
  const finish = async (approvals: Approval[] = []): Promise<Outcome> => {
    if (state.noteHead !== durableHead) {
      const skipped = new Set(outcome.skipped);
      if (approvals.length || state.tracked.some(t => !skipped.has(t.path))) await store.save(state);
    }
    if (!open.size) return { ...outcome, status: approvals.length ? "approval" : "synced", approvals };
    const waiting = { ...outcome, approvals, open: [...open] };
    return approvals.length ? { ...waiting, status: "approval", partial: true } : { ...waiting, status: "retry", retryReason: "open" };
  };
  if (state.effects?.some(e => e.missingOnly)) state = { ...state, effects: state.effects.filter(e => !e.missingOnly) };
  const tracked = state.tracked.filter(t => note(t.path, rules));
  if (tracked.length !== state.tracked.length) {
    state = { ...state, tracked };
    await store.save(state);
  }
  state = await deliver(ports, rules, outcome, state);
  state = await recover(ports, rules, state, outcome);
  if (state.pending) return outcome;
  const scan = () => vault.scan(state.tracked, state.notePlacements);
  let refusals = 0;
  passes: for (let pass = 0; pass < 16; pass++) {
    state = await reclaim(ports, state);
    const local = await scan();
    const remote = await verifiedTree(git, state.noteHead ?? state.watch?.parent);
    if (!remote) return { ...outcome, retryReason: "history" };
    if (remote.head !== state.noteHead) state = { ...state, noteHead: remote.head };
    state = await restore(ports, rules, state, local, remote, outcome);
    const review = await reviewEffects(ports, state, local, remote, rules);
    state = review.state;
    // Only these files wait for the owner. Everything else syncs first, then the
    // last pass asks about them against the head it ends on.
    const waiting = review.approvals;
    if (state.watch && remote.head !== state.watch.parent) {
      const { watch, ...rest } = state;
      state = await git.contains(remote.head, watch.commit) ? confirmed(ports, rest, watch, rules) : rest;
      await store.save(state);
      state = await deliver(ports, rules, outcome, state);
    }
    const { blobs, hashes } = await verified(git, remote, local, state, rules);
    const replan = () => plan({ ...rules, local, remote, blobs, localHashes: hashes, tracked: state.tracked,
      review: new Set([...waiting.flatMap(a => a.paths), ...open]) });
    let work = await replan();
    const resting = new Set<string>();
    if (!work.approvals.length) {
      for (const action of work.local) {
        const rest = await vault.atRest?.(action);
        if (rest !== undefined) (rest ? resting : open).add(action.path);
      }
      if (work.local.some(a => open.has(a.path))) work = await replan();
    }
    outcome.skipped = work.skipped;
    const manual = !work.approvals.length && vault.manualPull
      ? work.local.filter(action => vault.manualPull!(action)) : [];
    const copies = new Set(work.conflicts.map(c => c.copy));
    if (manual.length || work.approvals.length) {
      // Retain observations (including matching downloads) while other paths
      // wait. Don't reserve a generated copy until it really exists.
      work.initial = work.initial.filter(t => !copies.has(t.path));
    }
    if (manual.length) {
      // Only publish independent local files, never a partial move, merge,
      // generated copy or structural change. Replan after the normal journaled push.
      const deleting = work.remote.some(c => !c.bytes);
      const independent = new Set(work.remote.filter(c => !deleting && c.bytes &&
        !work.local.some(a => a.path === c.path || a.copy === c.path) &&
        holds(local, c.path, c.bytes)).map(c => c.path));
      // A nested create must wait for manual removal of any file above it.
      const occupied = new Set(local.map(e => rules.pathKey(e.path)));
      const nonFolders = new Set(local.filter(e => e.kind !== "folder").map(e => rules.pathKey(e.path)));
      const automatic = work.local.filter(a => !manual.includes(a) && !copies.has(a.path) &&
        !occupied.has(rules.pathKey(a.path)) && !parents(a.path).some(p => nonFolders.has(rules.pathKey(p))));
      if (!independent.size && !automatic.length) {
        if ((await git.tree()).head !== remote.head || !current(local, [], await scan())) continue;
        const placements = [...state.notePlacements ?? []];
        const actions = [];
        for (const action of work.local) {
          const { path, expected, bytes } = action;
          const source = remote.entries.find(e => e.path === path);
          const incoming = source?.kind === "file" ? blobs.get(source.sha) : undefined;
          const from = source?.kind === "file" ? source.sha : null;
          if (expected) {
            state = archive(state, path, await blobSha(expected), expected, "Before write");
            if (!placements.some(([p, h, b]) => p === path && h === null && b === from))
              placements.push([path, null, from]);
          }
          if (bytes) {
            const sha = await blobSha(bytes);
            state = archive(state, path, sha, bytes, "Intended write");
            for (const offered of new Set([from ?? sha, sha])) {
              if (!placements.some(([p, h, b]) => p === path && h === offered && b === from))
                placements.push([path, offered, from]);
            }
          }
          actions.push({ ...action, incoming });
        }
        await store.save({ ...state, tracked: work.initial, notePlacements: placements });
        return { ...outcome, ...(waiting.length && { status: "approval", approvals: waiting }),
          review: { head: remote.head, actions } };
      }
      work.local = automatic;
      work.remote = work.remote.filter(c => independent.has(c.path));
      work.published = work.published.filter(t => independent.has(t.path));
      work.conflicts = [];
    }
    if (!work.approvals.length) {
      try { vault.preflight?.(work.local); }
      catch (error) {
        // Don't let one blocked change keep the owner from reviewing another.
        if (!waiting.length) throw error;
        outcome.partial = true;
        return finish(waiting);
      }
    }
    const trackingChanged = !sameTracked(state.tracked, work.initial);
    if (trackingChanged) {
      state = { ...state, tracked: work.initial };
      await store.save(state);
    }
    if (work.approvals.length) return finish([...waiting, ...work.approvals]);
    for (const action of work.local) {
      const { path, bytes, expected, copy } = action;
      const covered = async () => !copy || !!expected && (vault.holds ? await vault.holds(copy, expected) : holds(await scan(), copy, expected));
      const pending = {
        kind: "local" as const, action,
        beforeHash: expected && await blobSha(expected),
        afterHash: bytes && await blobSha(bytes),
        quarantine: action.kind === "replace" ? await vault.quarantine?.(action) : undefined,
      };
      if (vault.buffered) {
        state = archive(state, path, pending.beforeHash, expected, "Before write");
        state = archive(state, path, pending.afterHash, bytes, "Intended write");
      }
      await store.save({ ...state, pending });
      // A copy may have changed during the journal save or the head request.
      // Check it last, then use the post-CAS check for races inside replace.
      if ((await git.tree()).head !== remote.head || !await covered()) {
        await store.save(state);
        continue passes;
      }
      const result: ReplaceOutcome = action.kind === "replace"
        ? await vault.replace(path, expected, bytes, pending.quarantine)
        : await vault.removeEmptyFolder(path);
      if (!didLand(result)) {
        // The copy made for it stays, so the owner must hear of it.
        if (resting.has(path)) {
          if (copy) state = enqueue(state, { path, copy });
          open.add(path);
        }
        await store.save(state);
        state = await deliver(ports, rules, outcome, state);
        continue passes;
      }
      // Consume the whole result in one save, even if the copy is in doubt. It
      // settles the quarantine, so recovery must not look there again.
      const rescue = typeof result === "object" ? result : null;
      const edits = [rescue?.rescued, rescue?.typed].filter(b => b !== undefined);
      if (edits.length === 2 && same(edits[0]!, edits[1]!)) edits.pop();
      for (const edit of edits) state = await retain(state, path, edit);
      state = await track(state, pending.quarantine, path, rescue);
      const complete = await covered().catch(() => false);
      const intent = rescue ? { ...pending, quarantine: undefined } : pending;
      if (complete) {
        state = protect(ports, update(state, action.after), action, pending.beforeHash);
        state = written(ports, state, path, rescue?.written ? await blobSha(rescue.written) : pending.afterHash);
        if (copy) state = enqueue(state, { path, copy });
      }
      await store.save(complete ? state : { ...state, pending: intent });
      await release(rescue);
      if (!complete) {
        state = await recover(ports, rules, { ...state, pending: intent }, outcome);
        continue passes;
      }
      state = await deliver(ports, rules, outcome, state);
      if (edits.length) {
        state = await restore(ports, rules, state, await scan(), remote, outcome);
        continue passes;
      }
    }
    if (!work.remote.length) {
      if (work.local.length || (await git.tree()).head !== remote.head ||
          !current(local, [], await scan(), open)) continue;
      return finish(waiting);
    }
    // A waiting note may be saved at any moment, which must not hold up others. But it may now hold
    // all the text of a note about to be deleted, and a move waits until both can be published. As in
    // the plan, a deletion may go on if the same text is added at another path.
    const deleted = new Set(work.displaced.push);
    const gone = new Set(remote.entries.flatMap(e => e.kind === "file" && deleted.has(e.path) ? [e.sha] : []));
    const fresh = async () => {
      const now = await scan();
      for (const e of now) if (open.has(e.path) && e.kind === "file" && gone.has(await blobSha(e.bytes))) return false;
      return current(local, work.local, now, open) && (await git.tree()).head === remote.head;
    };
    if (!await fresh()) continue;
    const existing = new Set(remote.entries.filter(e => e.kind === "file").map(e => e.path));
    const removed = work.remote.filter(c => !c.bytes).length;
    const added = work.remote.filter(c => c.bytes && !existing.has(c.path)).length;
    const updated = work.remote.length - removed - added;
    const message = `Forge Vault Sync from ${options.device}: ${updated} updated, ${added} added, ${removed} deleted\n\n`
      + work.remote.map(c => c.path).join("\n");
    const commit = await git.prepare(remote.head, work.remote, message);
    const pending = {
      kind: "push" as const, parent: remote.head, commit,
      paths: work.remote.map(c => c.path), after: work.published,
      reports: work.conflicts.filter(c => !work.local.some(a => a.path === c.copy)),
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
    state = confirmed(ports, { ...state, noteHead: commit }, pending, rules);
    await store.save(state);
    state = await deliver(ports, rules, outcome, state);
  }
  return outcome;
}
