import { verifiedTree } from "../engine/history";
import { Chunks } from "./chunks";
import type { Connection, JournalState } from "../sync/store";
import type { Git, Tree } from "../engine";
import { obstructsConfig, parents, Slots } from "../engine/paths";
import { SyncError } from "../sync/error";
import type { Notes } from "../sync/vault";
import { Assets, digest } from "./assets";
import { book, check, INDEX, key, LIMIT, readIndex, type RecordEntry, validPath, validate } from "./index";

export type Selection = { mode: "none" | "all" | "chosen"; folders: string[] };
export function selected(selection: Selection, path: string) {
  return selection.mode === "all" || selection.mode === "chosen" &&
    selection.folders.some(folder => validPath(folder) && path.startsWith(folder + "/"));
}
export interface LibraryReview {
  path: string;
  head: string;
  intended: string;
  base?: string;
  local: string | null;
  remote: string | null;
}
export interface Library {
  selection: Selection;
  vault: Pick<Notes, "configDir" | "canPublish" | "publishBook" | "root" | "inventory" | "libraryBytes" | "absent" | "createLibrary" | "mobile" | "durableWrites" | "stage" | "stageDesktop" | "staged" | "placeStage" | "indexFile" | "localHash">;
  progress(message: string): void;
  pending(message: string): void;
  review?(change: LibraryReview): Promise<boolean>;
  remove(paths: string[]): Promise<boolean>;
}

type InventoryItem = Awaited<ReturnType<Library["vault"]["inventory"]>>[number];
type SaveState = (state: JournalState) => Promise<void>;
type Transfer = (append: (chunk: ArrayBuffer) => Promise<void>) => Promise<void>;

interface SyncSession {
  git: Git;
  assets: Assets;
  save: SaveState;
  device: string;
  ui: Library;
  target: Connection;
  state: JournalState;
  placements: [string, string][];
  protectedWrites: Map<string, string>;
  stages: Map<string, string>;
  tracked: Set<string>;
}

interface AttemptContext {
  session: SyncSession;
  tree: Tree;
  index: Map<string, RecordEntry>;
  local: Map<string, InventoryItem>;
  bases: Map<string, string>;
  writes: Map<string, string>;
  slots: Slots;
  gitFiles: Set<string>;
  removals: string[];
  excludedSizes: Map<number, string[]>;
  after: [string, string | null][];
  sources: Map<string, { size: number; hash: string }>;
  blockers: Set<string>;
  changed: boolean;
}

function hasStagedCopy(session: SyncSession, path: string, hash: string) {
  return session.placements.some(([p, h]) => p === path && h === hash);
}

function skipPath(ctx: AttemptContext, path: string, message: string) {
  ctx.blockers.add(path);
  ctx.session.ui.pending(message);
}

// The write intent stays in the journal, so the next sync tries again.
function skipUnlisted(ctx: AttemptContext, path: string) {
  skipPath(ctx, path, "Downloaded " + path + ", but Obsidian does not list it yet. Sync again, or restart Obsidian first if this repeats.");
}

// Commit only this observed download. Other planned index updates may
// still lose a ref race and cannot advance their bases yet.
async function settleDownload(ctx: AttemptContext, path: string, hash: string) {
  const { session, bases, writes } = ctx;
  const confirmed = new Map(session.state.library);
  confirmed.set(path, hash);
  bases.set(path, hash);
  writes.delete(path);
  session.state = { ...session.state, library: [...confirmed], libraryWrites: [...writes], libraryProtected: [...session.protectedWrites] };
  await session.save(session.state);
}

function isObstructedPath(ctx: AttemptContext, path: string, item: InventoryItem | undefined) {
  return !validPath(path) || obstructsConfig(path, ctx.session.ui.vault.configDir, key) || ctx.session.tracked.has(key(path)) || ctx.slots.folders.has(path) ||
    [...parents(path), path].some(p => ctx.slots.alternate(p) || ctx.gitFiles.has(key(p))) ||
    parents(path).some(p => ctx.index.has(p) || ctx.local.has(p) && ctx.local.get(p)?.kind !== "folder") ||
    Boolean(item && item.kind !== "file");
}

async function reviewProtectedWrite(
  ctx: AttemptContext,
  path: string,
  item: InventoryItem | undefined,
  remote: RecordEntry | undefined,
  base: string | undefined,
  hash: string | null,
) {
  const { session, tree } = ctx;
  const intended = session.protectedWrites.get(path);
  if (!intended) return true;
  const approved = await session.ui.review?.({ path, head: tree.head, intended, base,
    local: hash, remote: remote?.sha256 ?? null });
  if (!approved) {
    skipPath(ctx, path, "Changed or incomplete download at " + path + ". Preserve both versions. Review before retrying.");
    return false;
  }
  // Approval applies only to these bytes (or absence) and this main.
  // Never carry it into a replan, including after a refused push.
  const sameLocal = hash === null ? await session.ui.vault.absent(path)
    : digest(await session.ui.vault.libraryBytes(path, item!.size)) === hash;
  if (!sameLocal || (await session.git.tree()).head !== tree.head)
    throw new SyncError("Library changed during review. Retry sync.");
  return true;
}

// A lost response can precede a late fast-forward. While main still
// names the parent, keep watching without replaying stale approvals.
// Once main moves, only a commit in its history can have landed.
async function settlePendingPushes(git: Git, state: JournalState, head: string, save: SaveState) {
  if (!state.libraryPushes?.length || state.libraryPushes[0]!.parent === head) return state;
  const confirmed = new Map(state.library);
  const writes = new Map(state.libraryWrites);
  for (const push of state.libraryPushes) {
    if (!await git.contains(head, push.commit)) continue;
    for (const [path, hash] of push.after) {
      if (hash === null) confirmed.delete(path);
      else confirmed.set(path, hash);
      writes.delete(path);
    }
    break;
  }
  const next = { ...state, library: [...confirmed], libraryWrites: [...writes], libraryPushes: undefined };
  await save(next);
  return next;
}

async function stageRemoteFile(
  ctx: AttemptContext,
  path: string,
  remote: RecordEntry,
  cache: Chunks,
  transfer: Transfer,
): Promise<"continue" | "retry"> {
  const { session, tree, writes } = ctx;
  const { vault } = session.ui;
  let temp = session.stages.get(cache.binding);
  const verify = async (file: string) => {
    try { return await vault.localHash(file, remote.size) === remote.sha256; }
    catch { return undefined; }
  };
  let verified = temp && await vault.staged(temp, remote.size) ? await verify(temp) : false;
  if (!temp || verified === false) {
    if (temp) session.ui.pending("Changed or missing staging file " + temp + ". Check any remaining copy separately.");
    temp = vault.mobile
      ? await vault.stage(remote.size, transfer, message => session.ui.progress(message))
      : await vault.stageDesktop(transfer);
    session.stages.set(cache.binding, temp);
    session.state = { ...session.state, stages: [...session.stages] };
    await session.save(session.state);
    verified = await verify(temp);
  }
  if (!verified) {
    skipPath(ctx, path, vault.mobile && verified === undefined
      ? "Cannot verify " + temp + " for " + path + " on this device, so it was not moved into place. Check SHA-256 " +
        remote.sha256 + " independently before moving it manually to an empty destination. Preserve any changed copy."
      : "Cannot verify " + temp + " for " + path + ". Check SHA-256 " + remote.sha256 +
        " independently before placement. Preserve any changed copy.");
    return "continue";
  }
  if (!vault.mobile) {
    // A named stage can be swapped. Never link or unlink it by path.
    if (!hasStagedCopy(session, path, remote.sha256)) {
      session.placements.push([path, remote.sha256]);
      session.state = { ...session.state, libraryPlacements: session.placements };
      await session.save(session.state);
    }
    await cache.clear();
    // A verified remote download at a confirmed empty destination
    // cannot be the unuploaded local side of a move.
    session.ui.pending("Verified " + temp + " (SHA-256 " + remote.sha256 + "). Move manually to an empty destination only: " + path);
    return "continue";
  }
  if ((await session.git.tree()).head !== tree.head) return "retry";
  const hadWrite = writes.has(path), prevWrite = writes.get(path);
  const hadProtected = session.protectedWrites.has(path), prevProtected = session.protectedWrites.get(path);
  const headMoved = new Error("Library changed");
  let savedIntent = false;
  let result: Awaited<ReturnType<typeof vault.placeStage>>;
  try {
    result = await vault.placeStage(temp, path, remote.size, remote.sha256, async () => {
      if ((await session.git.tree()).head !== tree.head) throw headMoved;
      writes.set(path, remote.sha256);
      session.protectedWrites.set(path, remote.sha256);
      session.state = { ...session.state, libraryWrites: [...writes], libraryProtected: [...session.protectedWrites] };
      await session.save(session.state);
      savedIntent = true;
    });
  } catch (error) {
    if (error === headMoved) return "retry";
    throw error;
  }
  if (result === "occupied") {
    if (savedIntent) {
      if (hadWrite) writes.set(path, prevWrite!);
      else writes.delete(path);
      if (hadProtected) session.protectedWrites.set(path, prevProtected!);
      else session.protectedWrites.delete(path);
      session.state = { ...session.state, libraryWrites: [...writes], libraryProtected: [...session.protectedWrites] };
      await session.save(session.state);
    }
    skipPath(ctx, path, "Destination already exists: " + path + ". Move the existing file aside and retry sync. Verified download kept as " + temp + ".");
    return "continue";
  }
  if (result === "unlisted") { skipUnlisted(ctx, path); return "continue"; }
  // Settling drops the last trace of this download, so clear its ranges first.
  await cache.clear();
  session.stages.delete(cache.binding);
  session.state = { ...session.state, stages: [...session.stages] };
  await settleDownload(ctx, path, remote.sha256);
  return "continue";
}

async function reconcileMissingFile(
  ctx: AttemptContext,
  path: string,
  remote: RecordEntry | undefined,
  base: string | undefined,
): Promise<"continue" | "retry"> {
  const { session, tree, bases, writes, removals } = ctx;
  const { vault } = session.ui;
  if (!await vault.absent(path)) { skipPath(ctx, path, "Uncertain absence: " + path); return "continue"; }
  if (!remote) { bases.delete(path); writes.delete(path); return "continue"; }
  if (remote.sha256 === base) {
    if (await reviewProtectedWrite(ctx, path, undefined, remote, base, null)) removals.push(path);
    return "continue";
  }
  session.ui.progress("Downloading " + path);
  const cache = new Chunks(session.target, vault.root, path, remote, await session.assets.verify(remote));
  const transfer: Transfer = append => session.assets.download(remote, true, append, cache);
  if (book.test(path) && vault.canPublish(path)) {
    await vault.publishBook(path, remote.size, remote.sha256, transfer, async () => {
      if ((await session.git.tree()).head !== tree.head) throw new SyncError("Library changed. Retry sync.");
      writes.set(path, remote.sha256);
      session.protectedWrites.set(path, remote.sha256);
      session.state = { ...session.state, libraryWrites: [...writes], libraryProtected: [...session.protectedWrites] };
      await session.save(session.state);
    });
    if (vault.durableWrites) session.protectedWrites.delete(path);
    await settleDownload(ctx, path, remote.sha256);
    await cache.clear();
    return "continue";
  }
  if (!vault.mobile || remote.size > LIMIT) {
    return stageRemoteFile(ctx, path, remote, cache, transfer);
  }
  const buffer = new Uint8Array(remote.size);
  let offset = 0;
  await transfer(async chunk => {
    buffer.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  });
  if ((await session.git.tree()).head !== tree.head) return "retry";
  writes.set(path, remote.sha256);
  session.protectedWrites.set(path, remote.sha256);
  session.state = { ...session.state, libraryWrites: [...writes], libraryProtected: [...session.protectedWrites] };
  await session.save(session.state);
  await vault.createLibrary(path, buffer);
  await settleDownload(ctx, path, remote.sha256);
  await cache.clear();
  return "continue";
}

async function reconcileExistingFile(
  ctx: AttemptContext,
  path: string,
  item: InventoryItem,
  remote: RecordEntry | undefined,
  base: string | undefined,
) {
  const { session, index, bases, writes, slots, after, sources } = ctx;
  const { vault } = session.ui;
  if (!item.size || item.size >= 2 ** 31 || !book.test(path) && item.size < LIMIT) {
    skipPath(ctx, path, "Unsupported library size or type change: " + path);
    return;
  }
  // Finish an interrupted placement before reading the bytes, so that what
  // is settled below was verified after indexing.
  const listed = !vault.mobile || item.size <= LIMIT || !writes.has(path) || await vault.indexFile(path, item.size);
  if (remote?.size === item.size && (!vault.mobile || item.size > LIMIT)) {
    let localHash: string;
    try { localHash = await vault.localHash(path, item.size); }
    catch {
      skipPath(ctx, path, "Existing indexed file could not be verified locally. Compare " + path + " with SHA-256 " + remote.sha256);
      return;
    }
    if (localHash === remote.sha256) {
      if (!listed) { skipUnlisted(ctx, path); return; }
      const cache = new Chunks(session.target, vault.root, path, remote, await session.assets.verify(remote));
      // An automatic publication may have landed just before a crash.
      // It has a journal entry but no named stage to trigger cleanup.
      const staged = session.stages.delete(cache.binding);
      if (staged || writes.get(path) === localHash) await cache.clear();
      if (staged) session.state = { ...session.state, stages: [...session.stages] };
      if (writes.has(path) || hasStagedCopy(session, path, localHash) && base !== localHash) await settleDownload(ctx, path, localHash);
      else bases.set(path, localHash);
      return;
    }
  }
  if (vault.mobile && item.size > LIMIT) {
    const written = writes.get(path);
    if (written) {
      let localHash: string | undefined;
      try { localHash = await vault.localHash(path, item.size); } catch { /* unreadable */ }
      if (localHash === written) {
        if (!listed) { skipUnlisted(ctx, path); return; }
        // Ranges are cleared by path, so the asset they came from doesn't matter.
        await new Chunks(session.target, vault.root, path, { sha256: written, size: item.size, asset: "" }, 0).clear();
        await settleDownload(ctx, path, localHash);
        skipPath(ctx, path, (remote ? "Remote update. Back up and move local copy aside, then retry: " :
          "Removed remotely. Review and move local copy outside vault: ") + path);
        return;
      }
    }
    skipPath(ctx, path, remote ? "Existing file differs from the indexed book. Preserve both versions and compare on a computer: " + path :
      "Over 20 MiB. Upload from a computer: " + path);
    return;
  }
  if (vault.mobile && !book.test(path)) {
    if (remote?.size === item.size && digest(await vault.libraryBytes(path, item.size)) === remote.sha256) {
      bases.set(path, remote.sha256);
      return;
    }
    skipPath(ctx, path, "Upload large attachments from a computer: " + path);
    return;
  }
  const bytes = await vault.libraryBytes(path, item.size);
  const hash = digest(bytes);
  if (writes.get(path) === hash || hasStagedCopy(session, path, hash) && base !== hash ||
      writes.has(path) && remote?.sha256 === hash) {
    await settleDownload(ctx, path, hash);
    base = hash;
  } else if (hash !== base && hash !== remote?.sha256 && session.protectedWrites.get(path)) {
    if (!await reviewProtectedWrite(ctx, path, item, remote, base, hash)) return;
    // An interrupted create may have no settled base yet.
    base = writes.get(path) ?? base;
    writes.delete(path);
  }
  if (remote?.sha256 === hash) {
    check(remote.size === item.size);
    await session.assets.verify(remote);
    bases.set(path, hash);
  } else if (hash === base) {
    skipPath(ctx, path, (remote ? "Remote update. Back up and move local copy aside, then retry: " :
      "Removed remotely. Review and move local copy outside vault: ") + path);
  } else if (remote && remote.sha256 !== base) {
    // Binary replacement isn't atomic. Publish both versions on main and
    // leave the original intact until the owner can move it aside.
    const candidate = slots.conflict(path, { device: session.device, date: new Date().toISOString().slice(0,10) });
    const stem = path.slice(0, path.lastIndexOf(".") > path.lastIndexOf("/") ? path.lastIndexOf(".") : path.length);
    const prior = [...index].find(([p,e]) => p.startsWith(stem + " (conflict ") && e.sha256 === hash);
    const copy = prior?.[0] ?? candidate;
    if (!prior) {
      sources.set(path, { size: item.size, hash });
      index.set(copy, await session.assets.ensure(copy, bytes, hash));
      ctx.changed = true;
    } else await session.assets.verify(prior[1]);
    skipPath(ctx, path, "Conflict at " + path + ". Check main for " + copy + " before moving your original aside and retrying.");
  } else {
    sources.set(path, { size: item.size, hash });
    index.set(path, await session.assets.ensure(path, bytes, hash));
    after.push([path, hash]);
    bases.set(path, hash);
    ctx.changed = true;
  }
}

async function processRemovals(ctx: AttemptContext) {
  const { session, index, bases, writes, removals, excludedSizes, after, blockers } = ctx;
  if (!removals.length) return;
  for (const path of removals) {
    const excluded = excludedSizes.get(index.get(path)!.size);
    if (excluded) {
      for (const name of excluded) blockers.add(name);
      session.ui.pending("Possible move outside selected folders. Check " + excluded.join(", ") + " before removing " + path);
    }
  }
  if (!blockers.size && await session.ui.remove(removals)) {
    for (const path of removals) {
      writes.delete(path);
      index.delete(path);
      after.push([path, null]);
      bases.delete(path);
    }
    ctx.changed = true;
  } else {
    for (const path of removals) session.ui.pending("Index removal deferred: " + path);
    if (blockers.size) session.ui.pending("Index removals are waiting for review of " + [...blockers].join(" • "));
  }
}

async function publishIndex(ctx: AttemptContext): Promise<"published" | "retry"> {
  const { session, tree, index, after, sources, removals } = ctx;
  const { git, assets, save, ui } = session;
  if ((await git.tree()).head !== tree.head) return "retry";
  validate(index);
  for (const entry of index.values()) await assets.verify(entry);
  const bytes = new TextEncoder().encode(JSON.stringify(Object.fromEntries(index), null, 2) + "\n");
  const commit = await git.prepare(tree.head, [{ path: INDEX, bytes }], "Sync library index");
  // Save only the base changes tied to this publication. A crash
  // before PATCH must not make an unaccepted upload look synchronized.
  const prior = session.state.libraryPushes ?? [];
  const intent = { parent: tree.head, commit, after };
  const prepared = { ...session.state, libraryPushes: [...prior.filter(p => p.commit !== commit), intent] };
  await save(prepared);
  for (const [path, { size, hash }] of sources) {
    if (digest(await ui.vault.libraryBytes(path, size)) !== hash)
      throw new SyncError("Library file changed during upload. Retry sync.");
  }
  for (const path of removals) if (!index.has(path) && !await ui.vault.absent(path))
    throw new SyncError("Library changed during review. Retry sync.");
  if ((await git.tree()).head !== tree.head) {
    await save(session.state);
    return "retry";
  }
  let accepted: boolean;
  try {
    accepted = await git.publish(commit);
  } catch {
    // Keep the durable intent even if the next GET fails. Replan
    // against the observed head instead of guessing the outcome.
    session.state = prepared;
    return "retry";
  }
  if (!accepted) {
    await save(session.state);
    return "retry";
  }
  session.state = { ...session.state, noteHead: commit, libraryPushes: undefined };
  return "published";
}

async function runLibraryAttempt(session: SyncSession, tree: Tree): Promise<"done" | "retry"> {
  const { git, assets, ui, tracked } = session;
  const { selection, vault } = ui;
  const index = await readIndex(git, tree);
  for (const entry of index.values()) await assets.verify(entry);
  const files = await vault.inventory();
  const local = new Map(files.map(f => [f.path, f]));
  const paths = new Set([...index.keys(), ...files.filter(f => f.kind === "file" &&
    (book.test(f.path) || f.size >= LIMIT) && !tracked.has(key(f.path))).map(f => f.path)]);
  const bases = new Map(session.state.library);
  const writes = new Map(session.state.libraryWrites);
  for (const path of bases.keys()) paths.add(path);
  const ctx: AttemptContext = {
    session,
    tree,
    index,
    local,
    bases,
    writes,
    slots: new Slots(key, [...tree.entries, ...files, ...[...paths].map(path => ({ path, kind: "file" }))]),
    gitFiles: new Set(tree.entries.filter(e => e.kind !== "folder").map(e => key(e.path))),
    removals: [],
    excludedSizes: new Map(),
    after: [],
    sources: new Map(),
    blockers: new Set(),
    changed: false,
  };
  for (const path of paths) {
    if (!selected(selection, path)) {
      session.ui.pending("Outside library selection: " + path);
      // A missing selected path may have moved here. Hold its removal
      // until the new bytes are safely indexed or the owner moves them out.
      const excluded = local.get(path);
      if (excluded && !index.has(path))
        ctx.excludedSizes.set(excluded.size, [...ctx.excludedSizes.get(excluded.size) ?? [], path]);
      continue;
    }
    session.ui.progress("Checking " + path);
    const item = local.get(path), remote = index.get(path), base = bases.get(path);
    if (isObstructedPath(ctx, path, item)) {
      skipPath(ctx, path, "Obstructed library path: " + path);
      continue;
    }
    if (!item) {
      if (await reconcileMissingFile(ctx, path, remote, base) === "retry") return "retry";
      continue;
    }
    await reconcileExistingFile(ctx, path, item, remote, base);
  }
  if ((await git.tree()).head !== tree.head) return "retry";
  await processRemovals(ctx);
  if (ctx.changed && await publishIndex(ctx) === "retry") return "retry";
  await session.save({ ...session.state, library: [...bases], libraryWrites: [...writes], libraryProtected: [...session.protectedWrites] });
  return "done";
}

export async function syncLibrary(git: Git, assets: Assets, state: JournalState, save: (state: JournalState) => Promise<void>,
  device: string, ui: Library, target: Connection, previous = state.noteHead) {
  if (ui.selection.mode === "none") return;
  const protectedWrites = new Map(state.libraryProtected);
  for (const [path, hash] of state.libraryWrites ?? []) protectedWrites.set(path, hash);
  // Keep the existing tuple format, including repeated paths. A staged
  // copy can be placed long after another version has been synchronized.
  const session: SyncSession = {
    git,
    assets,
    save,
    device,
    ui,
    target,
    state,
    placements: [...(state.libraryPlacements ?? [])],
    protectedWrites,
    stages: new Map(state.stages),
    tracked: new Set(state.tracked.map(t => key(t.path))),
  };
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) assets.refresh();
    const tree = await verifiedTree(git, previous);
    if (!tree) throw new SyncError("Library sync stopped. Could not verify that main includes the previously checked commit. Retry Sync now.");
    // Carry the verified history forward with any saved library bases.
    // The idle poll still uses the last head actually processed for notes.
    previous = tree.head;
    session.state = { ...session.state, noteHead: tree.head };
    session.state = await settlePendingPushes(git, session.state, tree.head, save);
    if (await runLibraryAttempt(session, tree) === "done") return;
  }
  throw new SyncError("Library changed repeatedly or main refused the update. Retry sync.");
}
