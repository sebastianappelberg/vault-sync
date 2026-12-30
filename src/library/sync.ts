import { blobSha, type Git, type Tree } from "../engine";
import { verifiedTree } from "../engine/history";
import { Chunks } from "./chunks";
import { isGlobalLibraryError, LibraryCache, SETTLE_MS, type CheckedFile, type LibrarySelection } from "./auto";
import type { Connection, JournalState } from "../sync/store";
import { obstructsConfig, parents, Slots } from "../engine/paths";
import { SyncError } from "../sync/error";
import type { Notes } from "../sync/vault";
import { AssetError, Assets, digest } from "./assets";
import { book, check, INDEX, key, LIMIT, readIndex, type RecordEntry, validPath, validate } from "./index";

export type Selection = LibrarySelection;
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
export interface LibraryStepResult {
  /** Missing when the pass ended early. What was known before still holds. */
  attention?: string[];
  failed?: { path: string; reason: string }[];
  retrying: boolean;
  retryReason?: string;
  nextAt?: number;
  didWork: boolean;
  yielded: boolean;
}
export interface Library {
  selection: Selection;
  vault: Pick<Notes, "configDir" | "canPublish" | "publishBook" | "root" | "inventory" | "libraryBytes" | "libraryStat" | "absent" | "createLibrary" | "mobile" | "durableWrites" | "stage" | "stageDesktop" | "staged" | "placeStage" | "indexFile" | "localHash">;
  progress(message: string): void;
  pending(message: string): void;
  review?(change: LibraryReview): Promise<boolean>;
  remove(paths: string[]): Promise<boolean>;
  automatic?: boolean;
  /** The owner changed the selection, or this run may not go on. Asked before anything new starts. */
  cancelled?: () => boolean;
  checkpoint?: () => Promise<"continue" | "replan" | "stop">;
  load?: () => Promise<JournalState>;
  cache?: LibraryCache;
  now?: () => number;
  onResult?: (result: LibraryStepResult) => void;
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
  started: number;
  state: JournalState;
  placements: [string, string][];
  protectedWrites: Map<string, string>;
  stages: Map<string, string>;
  tracked: Set<string>;
  // Ends the pass whatever it was doing: a cancellation, or a journal that could not be saved.
  halt?: { error: unknown };
  // Finished checks, so a scan that made way for notes goes on where it left off.
  checked: Map<string, CheckedFile>;
}

interface AttemptContext {
  session: SyncSession;
  tree: Tree;
  indexSha: string | null;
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
  attention: Set<string>;
  // The listing no longer tells what the next pass has to look at.
  lookAgain: boolean;
  settleAt?: number;
  // With whether finding that out took reading the file.
  unsettled: Map<string, { until: number; read: boolean }>;
  changed: boolean;
  // From the first step of a publication until its result is in the journal.
  publishing: boolean;
  workCount: number;
  madeProgress: boolean;
}

class Cancelled extends Error {}

function proceed(session: SyncSession) {
  if (!session.ui.cancelled?.()) return;
  const error = new Cancelled("Library sync cancelled");
  session.halt = { error };
  throw error;
}

// GitHub just refused this to another book, so don't ask again before the wait ends. Sync now does.
function refuseWaiting(session: SyncSession, shared: string) {
  const refused = session.ui.automatic ? session.ui.cache?.sharedWaiting(shared, session.started) : undefined;
  if (refused) throw refused;
}

// The journal's record of a download about to be placed. `place` runs what places it and
// takes the record back if the run was cancelled before that began.
function placement(ctx: AttemptContext, path: string, hash: string) {
  const { session, writes } = ctx;
  const { protectedWrites } = session;
  const before = [new Map(writes), new Map(protectedWrites)] as const;
  let saved = false;
  const save = () => {
    session.state = { ...session.state, libraryWrites: [...writes], libraryProtected: [...protectedWrites] };
    return session.save(session.state);
  };
  const drop = async () => {
    if (!saved) return;
    restore(writes, before[0], path);
    restore(protectedWrites, before[1], path);
    await save();
  };
  return {
    drop,
    async record() {
      proceed(session);
      writes.set(path, hash);
      protectedWrites.set(path, hash);
      await save();
      saved = true;
      proceed(session);
    },
    async place<T>(run: () => Promise<T>) {
      try { return await run(); }
      catch (error) {
        // Only a check before the placement cancels, so nothing was placed.
        if (session.halt?.error instanceof Cancelled) await drop();
        throw error;
      }
    },
  };
}

function hasStagedCopy(session: SyncSession, path: string, hash: string) {
  return session.placements.some(([p, h]) => p === path && h === hash);
}

// Whatever is left for the owner stays in the sync status, after Sync now too.
function skipPath(ctx: AttemptContext, path: string, message: string) {
  ctx.blockers.add(path);
  ctx.attention.add(path);
  ctx.session.ui.pending(message);
}

// The write intent stays in the journal, so the next sync tries again.
function skipUnlisted(ctx: AttemptContext, path: string) {
  const message = "Downloaded " + path + ", but Obsidian does not list it yet. Sync again, or restart Obsidian first if this repeats.";
  if (ctx.session.ui.automatic) throw new SyncError(message);
  skipPath(ctx, path, message);
}

// Commit only this observed download. Other planned index updates may
// still lose a ref race and cannot advance their bases yet.
async function settleDownload(ctx: AttemptContext, path: string, hash: string) {
  const { session, bases, writes } = ctx;
  const confirmed = new Map(session.state.library);
  confirmed.set(path, hash);
  bases.set(path, hash);
  writes.delete(path);
  // The listing is older than this download, so its deletion would look like no change.
  ctx.lookAgain = true;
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
  saveRanges: () => Promise<"done" | "replan" | "stop">,
  transfer: Transfer,
): Promise<"continue" | "retry" | "replan" | "stop"> {
  const { session, tree } = ctx;
  const { vault } = session.ui;
  let temp = session.stages.get(cache.binding);
  const verify = async (file: string) => {
    try { return await vault.localHash(file, remote.size) === remote.sha256; }
    catch { return undefined; }
  };
  const present = temp !== undefined && await vault.staged(temp, remote.size);
  let verified = present ? await verify(temp!) : false;
  // Without the owner, a changed stage isn't replaced: each pass could add another large file.
  if (!temp || verified === false && !(present && session.ui.automatic)) {
    const step = await saveRanges();
    if (step !== "done") return step;
    if (temp) session.ui.pending("Changed or missing staging file " + temp + ". Check any remaining copy separately.");
    temp = vault.mobile
      ? await vault.stage(remote.size, transfer, message => session.ui.progress(message))
      : await vault.stageDesktop(transfer);
    session.stages.set(cache.binding, temp);
    session.state = { ...session.state, stages: [...session.stages] };
    await session.save(session.state);
    ctx.workCount++;
    ctx.madeProgress = true;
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
    ctx.attention.add(path);
    // A verified remote download at a confirmed empty destination
    // cannot be the unuploaded local side of a move.
    session.ui.pending("Verified " + temp + " (SHA-256 " + remote.sha256 + "). Move manually to an empty destination only: " + path);
    return "continue";
  }
  if ((await session.git.tree()).head !== tree.head) return "retry";
  const intent = placement(ctx, path, remote.sha256);
  const stage = temp;
  const headMoved = new Error("Library changed");
  let result: Awaited<ReturnType<typeof vault.placeStage>>;
  try {
    result = await intent.place(() => vault.placeStage(stage, path, remote.size, remote.sha256, async () => {
      if ((await session.git.tree()).head !== tree.head) throw headMoved;
      await intent.record();
    }, () => proceed(session)));
  } catch (error) {
    if (error === headMoved) return "retry";
    throw error;
  }
  if (result === "occupied") {
    await intent.drop();
    // The listing doesn't show what is there.
    ctx.lookAgain = true;
    skipPath(ctx, path, "Destination already exists: " + path + ". Move the existing file aside and retry sync. Verified download kept as " + temp + ".");
    return "continue";
  }
  if (result === "unlisted") { skipUnlisted(ctx, path); return "continue"; }
  // Settling drops the last trace of this download, so clear its ranges first.
  await cache.clear();
  session.stages.delete(cache.binding);
  session.state = { ...session.state, stages: [...session.stages] };
  await settleDownload(ctx, path, remote.sha256);
  ctx.workCount++;
  ctx.madeProgress = true;
  return "continue";
}

async function reconcileMissingFile(
  ctx: AttemptContext,
  path: string,
  remote: RecordEntry | undefined,
  base: string | undefined,
): Promise<"continue" | "retry" | "replan" | "stop"> {
  const { session, tree, bases, writes, removals } = ctx;
  const { vault } = session.ui;
  if (!await vault.absent(path)) {
    // Usually a listing that lags behind, or a file that has just arrived. Look again later.
    if (session.ui.automatic) throw new SyncError("Could not confirm that " + path + " is missing. Check storage access.");
    skipPath(ctx, path, "Uncertain absence: " + path);
    return "continue";
  }
  if (!remote) { bases.delete(path); writes.delete(path); return "continue"; }
  if (remote.sha256 === base) {
    if (session.ui.automatic) {
      ctx.attention.add(path);
      return "continue";
    }
    if (await reviewProtectedWrite(ctx, path, undefined, remote, base, null)) removals.push(path);
    return "continue";
  }
  const canPublish = book.test(path) && vault.canPublish(path);
  const willStage = !canPublish && (!vault.mobile || remote.size > LIMIT);
  // On mobile the plugin moves the stage into place itself. On a computer the owner does.
  if (session.ui.automatic && willStage && !vault.mobile) {
    ctx.attention.add(path);
    return "continue";
  }
  session.ui.progress("Downloading " + path);
  const assetId = await session.assets.verify(remote);
  session.ui.cache?.rememberVerifiedAsset(remote);
  const cache = new Chunks(session.target, vault.root, path, remote, assetId);
  const start = () => proceed(session);
  const ask = () => { start(); refuseWaiting(session, remote.asset); };
  const saveRanges = async () => session.ui.checkpoint
    ? session.assets.cacheRanges(remote, cache, session.ui.checkpoint, ask) : "done";
  const transfer: Transfer = async append => {
    await session.assets.download(remote, true, append, cache, ask);
    if (session.ui.automatic) session.ui.cache?.clearSharedFailure(remote.asset);
  };
  start();
  if (willStage) return stageRemoteFile(ctx, path, remote, cache, saveRanges, transfer);
  const step = await saveRanges();
  if (step !== "done") return step;
  const intent = placement(ctx, path, remote.sha256);
  if (canPublish) {
    let headMoved = false;
    try {
      await intent.place(() => vault.publishBook(path, remote.size, remote.sha256, transfer, async () => {
        headMoved = (await session.git.tree()).head !== tree.head;
        if (headMoved) throw new SyncError("Library changed. Retry sync.");
        await intent.record();
      }, start));
    } catch (error) {
      // The next look at main reuses the ranges already saved.
      if (headMoved) return "retry";
      throw error;
    }
    if (vault.durableWrites) session.protectedWrites.delete(path);
    await settleDownload(ctx, path, remote.sha256);
    await cache.clear();
    ctx.workCount++;
    ctx.madeProgress = true;
    return "continue";
  }
  const buffer = new Uint8Array(remote.size);
  let offset = 0;
  await transfer(async chunk => {
    buffer.set(new Uint8Array(chunk), offset);
    offset += chunk.byteLength;
  });
  if ((await session.git.tree()).head !== tree.head) return "retry";
  await intent.place(async () => {
    await intent.record();
    await vault.createLibrary(path, buffer, start);
  });
  await settleDownload(ctx, path, remote.sha256);
  await cache.clear();
  ctx.workCount++;
  ctx.madeProgress = true;
  return "continue";
}

function settled(ctx: AttemptContext, path: string, item: { size: number; mtime?: number }, read = false) {
  const { cache, now: clock = Date.now } = ctx.session.ui;
  const now = clock();
  const state = cache!.checkSettled(path, item.size, item.mtime, now);
  if (state.settled) return true;
  ctx.settleAt = minTime(ctx.settleAt, state.readyAt);
  ctx.unsettled.set(path, { until: state.readyAt, read });
  // This can take long. Sync now uploads the file without waiting.
  if (item.mtime !== undefined && item.mtime > now) ctx.attention.add(path);
  return false;
}

function signature(ctx: AttemptContext, path: string, item: InventoryItem | undefined) {
  const remote = ctx.index.get(path);
  return JSON.stringify([item?.kind, item?.size, item?.mtime, remote?.sha256, remote?.size, remote?.asset,
    ctx.bases.get(path), ctx.writes.get(path), ctx.session.protectedWrites.get(path)]);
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
  const autoCache = session.ui.automatic ? session.ui.cache : undefined;
  if (!item.size || item.size >= 2 ** 31 || !book.test(path) && item.size < LIMIT) {
    skipPath(ctx, path, "Unsupported library size or type change: " + path);
    return;
  }
  if (autoCache) {
    // Only what may be uploaded has to settle. The rest is for the owner, and is named without delay.
    const mobileUnsupported = vault.mobile && (item.size > LIMIT || !book.test(path));
    const mayUpload = !mobileUnsupported && (remote ? remote.sha256 === base && remote.size !== item.size : !base);
    if (mayUpload && !settled(ctx, path, item)) return;
  }
  // Finish an interrupted placement before reading the bytes, so that what
  // is settled below was verified after indexing.
  const listed = !vault.mobile || item.size <= LIMIT || !writes.has(path) || await vault.indexFile(path, item.size);
  if (remote?.size === item.size && (!vault.mobile || item.size > LIMIT)) {
    let localHash: string;
    try { localHash = await vault.localHash(path, item.size); }
    catch (error) {
      if (autoCache) throw error;
      skipPath(ctx, path, "Existing indexed file could not be verified locally. Compare " + path + " with SHA-256 " + remote.sha256);
      return;
    }
    if (localHash === remote.sha256) {
      if (!listed) { skipUnlisted(ctx, path); return; }
      if (!session.ui.automatic || writes.get(path) === localHash || session.stages.size > 0) {
        const cache = new Chunks(session.target, vault.root, path, remote, await session.assets.verify(remote));
        session.ui.cache?.rememberVerifiedAsset(remote);
        // An automatic publication may have landed just before a crash.
        // It has a journal entry but no named stage to trigger cleanup.
        const staged = session.stages.delete(cache.binding);
        if (staged || writes.get(path) === localHash) await cache.clear();
        if (staged) session.state = { ...session.state, stages: [...session.stages] };
      } else if (!autoCache?.isVerifiedAsset(remote)) {
        await session.assets.verify(remote);
        autoCache?.rememberVerifiedAsset(remote);
      }
      if (writes.has(path) || hasStagedCopy(session, path, localHash) && base !== localHash) await settleDownload(ctx, path, localHash);
      else bases.set(path, localHash);
      autoCache?.clearSettling(path);
      return;
    }
  }
  if (vault.mobile && item.size > LIMIT) {
    const written = writes.get(path);
    if (written) {
      let localHash: string | undefined;
      try { localHash = await vault.localHash(path, item.size); }
      catch (error) { if (autoCache) throw error; }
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
    if (session.ui.automatic) {
      ctx.attention.add(path);
      return;
    }
    if (!await reviewProtectedWrite(ctx, path, item, remote, base, hash)) return;
    // An interrupted create may have no settled base yet.
    base = writes.get(path) ?? base;
    writes.delete(path);
  }
  if (remote?.sha256 === hash) {
    check(remote.size === item.size);
    if (!autoCache || !autoCache.isVerifiedAsset(remote)) {
      await session.assets.verify(remote);
      autoCache?.rememberVerifiedAsset(remote);
    }
    bases.set(path, hash);
    autoCache?.clearSettling(path);
  } else if (hash === base) {
    skipPath(ctx, path, (remote ? "Remote update. Back up and move local copy aside, then retry: " :
      "Removed remotely. Review and move local copy outside vault: ") + path);
  } else if (remote && remote.sha256 !== base) {
    if (session.ui.automatic) {
      ctx.attention.add(path);
      return;
    }
    // Binary replacement isn't atomic. Publish both versions on main and
    // leave the original intact until the owner can move it aside.
    const candidate = slots.conflict(path, { device: session.device, date: new Date().toISOString().slice(0,10) });
    const stem = path.slice(0, path.lastIndexOf(".") > path.lastIndexOf("/") ? path.lastIndexOf(".") : path.length);
    const prior = [...index].find(([p,e]) => p.startsWith(stem + " (conflict ") && e.sha256 === hash);
    const copy = prior?.[0] ?? candidate;
    if (!prior) {
      proceed(session);
      sources.set(path, { size: item.size, hash });
      index.set(copy, await session.assets.ensure(copy, bytes, hash, false, () => proceed(session)));
      ctx.changed = true;
      ctx.workCount++;
    } else await session.assets.verify(prior[1]);
    skipPath(ctx, path, "Conflict at " + path + ". Check main for " + copy + " before moving your original aside and retrying.");
  } else if (session.ui.automatic && base && !remote) {
    // Removed on main but edited here. The edit wins, once the owner runs Sync now.
    ctx.attention.add(path);
  } else {
    // The listing can be old by now. Only bytes read before this look at the file count as settled.
    if (autoCache && !settled(ctx, path, await vault.libraryStat(path), true)) return;
    proceed(session);
    sources.set(path, { size: item.size, hash });
    const asked = new Set<string>();
    const entry = await session.assets.ensure(path, bytes, hash, session.ui.automatic, () => proceed(session), shared => {
      refuseWaiting(session, shared);
      asked.add(shared);
    });
    for (const shared of asked) autoCache?.clearSharedFailure(shared);
    index.set(path, entry);
    autoCache?.rememberVerifiedAsset(entry);
    after.push([path, hash]);
    bases.set(path, hash);
    ctx.changed = true;
    ctx.workCount++;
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
  proceed(session);
  if (!blockers.size && await session.ui.remove(removals)) {
    for (const path of removals) {
      writes.delete(path);
      index.delete(path);
      after.push([path, null]);
      bases.delete(path);
    }
    ctx.changed = true;
  } else {
    for (const path of removals) {
      ctx.attention.add(path);
      session.ui.pending("Index removal deferred: " + path);
    }
    if (blockers.size) session.ui.pending("Index removals are waiting for review of " + [...blockers].join(" • "));
  }
}

async function publishIndex(ctx: AttemptContext): Promise<{ status: "published"; indexSha: string } | { status: "retry" }> {
  const { session, tree, index, after, sources, removals } = ctx;
  const { git, assets, save, ui } = session;
  validate(index);
  ctx.publishing = true;
  if ((await git.tree()).head !== tree.head) return { status: "retry" };
  // An automatic publication adds one entry, which its upload just verified.
  // The others are on main already, and a broken one must hold back only itself.
  if (!ui.automatic) for (const entry of index.values()) await assets.verify(entry);
  const bytes = new TextEncoder().encode(JSON.stringify(Object.fromEntries(index), null, 2) + "\n");
  const indexSha = await blobSha(bytes);
  const commit = await git.prepare(tree.head, [{ path: INDEX, bytes }], "Sync library index");
  // Save only the base changes tied to this publication. A crash
  // before PATCH must not make an unaccepted upload look synchronized.
  const prior = session.state.libraryPushes ?? [];
  const intent = { parent: tree.head, commit, after };
  const prepared = { ...session.state, libraryPushes: [...prior.filter(p => p.commit !== commit), intent] };
  await save(prepared);
  let moved = false;
  try {
    // What goes wrong here is about these files, not about GitHub.
    ctx.publishing = false;
    for (const [path, { size, hash }] of sources) {
      if (digest(await ui.vault.libraryBytes(path, size)) !== hash)
        throw new SyncError("Library file changed during upload. Retry sync.");
    }
    for (const path of removals) if (!index.has(path) && !await ui.vault.absent(path))
      throw new SyncError("Library changed during review. Retry sync.");
    ctx.publishing = true;
    moved = (await git.tree()).head !== tree.head;
  } catch (error) {
    // Nothing was sent to GitHub yet: drop the unattempted push intent.
    await save(session.state);
    throw error;
  }
  if (moved) {
    await save(session.state);
    return { status: "retry" };
  }
  let accepted: boolean;
  try {
    accepted = await git.publish(commit, () => proceed(session));
  } catch (error) {
    if (error instanceof Cancelled) {
      // Refused before the request, so there is nothing to settle.
      await save(session.state);
      throw error;
    }
    // Keep the durable intent even if this GET fails. Replan only if main
    // moved. Otherwise GitHub refused or failed, so report that and back off.
    session.state = prepared;
    if ((await git.tree()).head === tree.head) throw error;
    return { status: "retry" };
  }
  if (!accepted) {
    await save(session.state);
    if ((await git.tree()).head === tree.head)
      throw new SyncError(git.refusal ?? "GitHub refused to update main. Check branch protection and rules.");
    return { status: "retry" };
  }
  session.state = { ...session.state, noteHead: commit, libraryPushes: undefined };
  return { status: "published", indexSha };
}

function minTime(a?: number, b?: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

function restore<T>(map: Map<string, T>, saved: Map<string, T>, path: string) {
  const value = saved.get(path);
  if (value === undefined) map.delete(path);
  else map.set(path, value);
}

async function runLibraryAttempt(
  session: SyncSession,
  tree: Tree,
): Promise<{ status: "done" | "retry" | "replan" | "stop"; madeProgress: boolean }> {
  const { git, assets, ui, tracked } = session;
  const { selection, vault } = ui;
  proceed(session);
  const autoCache = ui.automatic ? ui.cache : undefined;
  const clock = ui.now ?? Date.now;
  const now = clock();
  const indexEntry = tree.entries.find(e => e.path === INDEX);
  const initialIndexSha = indexEntry?.kind === "file" ? indexEntry.sha : null;
  const files = await vault.inventory();
  if (autoCache) {
    const skipped = autoCache.canSkipIdle(initialIndexSha, session.state, selection, files, tracked, now);
    if (skipped) {
      autoCache.clearGlobalFailure();
      ui.onResult?.({
        attention: skipped.attention,
        failed: skipped.failed,
        retrying: skipped.failed.length > 0,
        retryReason: skipped.failed[0]?.reason,
        nextAt: skipped.nextAt,
        didWork: false,
        yielded: false,
      });
      return { status: "done", madeProgress: false };
    }
    autoCache.dropSnapshot();
  }
  const index = await readIndex(git, tree);
  if (!ui.automatic) {
    for (const entry of index.values()) await assets.verify(entry);
  }
  const local = new Map(files.map(f => [f.path, f]));
  const paths = new Set([...index.keys(), ...files.filter(f => f.kind === "file" &&
    (book.test(f.path) || f.size >= LIMIT) && !tracked.has(key(f.path))).map(f => f.path)]);
  const bases = new Map(session.state.library);
  const writes = new Map(session.state.libraryWrites);
  for (const path of bases.keys()) paths.add(path);
  const ctx: AttemptContext = {
    session,
    tree,
    indexSha: initialIndexSha,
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
    attention: new Set(),
    lookAgain: false,
    unsettled: new Map(),
    changed: false,
    publishing: false,
    workCount: 0,
    madeProgress: false,
  };
  const saveProgress = async () => {
    session.state = {
      ...session.state,
      library: [...bases],
      libraryWrites: [...writes],
      libraryProtected: [...session.protectedWrites],
    };
    await session.save(session.state);
  };
  // Removals come last, without a checkpoint. An approval in their review holds
  // only for this attempt, so making way for notes would ask again.
  const missing = new Set([...paths].filter(path => !local.has(path) && index.has(path) &&
    index.get(path)!.sha256 === bases.get(path)));
  // Files that were still changing come after the others, so they can't hold those up.
  const changing = (path: string) => session.checked.get(path)?.until ?? 0;
  const present = [...paths].filter(p => !missing.has(p)).sort((a, b) => changing(a) - changing(b));
  for (const path of [...present, ...missing]) {
    if (!selected(selection, path)) {
      if (!ui.automatic) session.ui.pending("Outside library selection: " + path);
      // A missing selected path may have moved here. Hold its removal
      // until the new bytes are safely indexed or the owner moves them out.
      const excluded = local.get(path);
      if (excluded && !index.has(path))
        ctx.excludedSizes.set(excluded.size, [...ctx.excludedSizes.get(excluded.size) ?? [], path]);
      continue;
    }
    if (autoCache) {
      if (autoCache.fileWaiting(path, now)) continue;
    }
    const item = local.get(path), remote = index.get(path), base = bases.get(path);
    const obstructed = isObstructedPath(ctx, path, item);
    const known = session.checked.get(path);
    if (!obstructed && known?.signature === signature(ctx, path, item) && now < (known.until ?? Infinity)) {
      if (known.blocked) ctx.blockers.add(path);
      if (known.attention) ctx.attention.add(path);
      autoCache?.clearFileFailure(path);
      if (known.settling) ctx.settleAt = minTime(ctx.settleAt, known.until);
      else autoCache?.clearSettling(path);
      // The snapshot would hide an edit made since that check.
      if (known.until !== undefined && !known.settling) ctx.lookAgain = true;
      continue;
    }
    if (!obstructed && autoCache?.keepsWaiting(path, signature(ctx, path, item), session.started)) continue;
    proceed(session);
    session.ui.progress("Checking " + path);
    const prevIndex = new Map(index);
    const prevBase = bases.get(path);
    const prevWrite = writes.get(path);
    const prevDidWork = ctx.workCount;
    let failed = false;
    let fileAction: "continue" | "retry" | "replan" | "stop" = "continue";
    try {
      if (obstructed) {
        ctx.lookAgain = true;
        skipPath(ctx, path, "Obstructed library path: " + path);
      } else if (!item) {
        fileAction = await reconcileMissingFile(ctx, path, remote, base);
      } else {
        await reconcileExistingFile(ctx, path, item, remote, base);
      }
      if (fileAction === "continue" && ctx.changed) {
        const pub = await publishIndex(ctx);
        if (pub.status === "retry") return { status: "retry", madeProgress: ctx.madeProgress };
        ctx.indexSha = pub.indexSha;
        await saveProgress();
        ctx.after = [];
        ctx.sources.clear();
        ctx.changed = false;
        autoCache?.clearSettling(path);
        ctx.madeProgress = true;
        const nextTree = await verifiedTree(git, session.state.noteHead);
        if (!nextTree) {
          throw new SyncError("Library sync stopped. Could not verify that main includes the previously checked commit. Retry Sync now.");
        }
        if (nextTree.head !== session.state.noteHead) {
          if (ui.checkpoint) {
            const action = await ui.checkpoint();
            if (action !== "continue") return { status: action, madeProgress: true };
          }
          return { status: "retry", madeProgress: true };
        }
        ctx.tree = nextTree;
        ctx.publishing = false;
      }
    } catch (error) {
      if (session.halt) throw session.halt.error;
      if (!autoCache || ctx.publishing || isGlobalLibraryError(error)) throw error;
      // Back to what the journal says. It may already know of a finished download.
      restore(index, prevIndex, path);
      restore(bases, new Map(session.state.library), path);
      restore(writes, new Map(session.state.libraryWrites), path);
      ctx.after = [];
      ctx.sources.clear();
      ctx.changed = false;
      if (error instanceof AssetError && error.shared !== undefined)
        autoCache.recordSharedFailure(error.shared, path, signature(ctx, path, item), error.message, session.started, clock());
      else autoCache.recordFileFailure(path, error, clock());
      failed = true;
    }
    if (fileAction !== "continue") {
      return { status: fileAction, madeProgress: ctx.madeProgress };
    }
    if (!failed) autoCache?.clearFileFailure(path);
    const didWork = ctx.workCount !== prevDidWork;
    if (ui.checkpoint && (didWork || bases.get(path) !== prevBase || writes.get(path) !== prevWrite)) await saveProgress();
    // Make way for notes only after something the next scan won't repeat.
    // Otherwise steady typing could keep the library from ever finishing.
    const waiting = ctx.unsettled.get(path);
    const finished = !failed && !obstructed && !missing.has(path) && (!waiting || waiting.read) &&
      (!autoCache || Boolean(item));
    if (finished) session.checked.set(path, { signature: signature(ctx, path, item),
      blocked: ctx.blockers.has(path), attention: ctx.attention.has(path), settling: Boolean(waiting),
      until: waiting?.until ?? (!autoCache || autoCache.canRemember(item, now) ? undefined : clock() + SETTLE_MS) });
    if (ui.checkpoint && (didWork || failed || finished)) {
      const action = await ui.checkpoint();
      if (action !== "continue") {
        return { status: action, madeProgress: ctx.madeProgress };
      }
    }
  }
  if (!ui.automatic) {
    if ((await git.tree()).head !== ctx.tree.head) return { status: "retry", madeProgress: ctx.madeProgress };
    await processRemovals(ctx);
    if (ctx.changed) {
      const pub = await publishIndex(ctx);
      if (pub.status === "retry") return { status: "retry", madeProgress: ctx.madeProgress };
      ctx.indexSha = pub.indexSha;
    }
  }
  await saveProgress();
  if (autoCache) {
    autoCache.clearGlobalFailure();
    autoCache.prune(paths);
    const knownPaths = new Set([...index.keys(), ...bases.keys(), ...writes.keys()]);
    // Only what this pass worked from. Anything newer gets another look.
    autoCache.saveSnapshot(ctx.indexSha, session.state, selection, files, tracked, knownPaths, [...ctx.attention], ctx.lookAgain);
  }
  const failures = autoCache?.failures() ?? [];
  ui.onResult?.({
    attention: [...ctx.attention],
    failed: failures,
    retrying: failures.length > 0,
    retryReason: failures[0]?.reason,
    nextAt: minTime(ctx.settleAt, autoCache?.earliestNextAt(session.started)),
    didWork: ctx.workCount > 0,
    yielded: false,
  });
  return { status: "done", madeProgress: ctx.madeProgress };
}

export async function syncLibrary(git: Git, assets: Assets, state: JournalState, save: (state: JournalState) => Promise<void>,
  device: string, ui: Library, target: Connection, previous = state.noteHead) {
  if (ui.selection.mode === "none") return;
  const autoCache = ui.automatic ? ui.cache : undefined;
  const now = () => (ui.now ?? Date.now)();
  if (autoCache) {
    autoCache.syncScope(target.generation, ui.selection);
    const waiting = autoCache.globalWaiting(now());
    if (waiting) {
      ui.onResult?.({
        failed: autoCache.failures(),
        retrying: true,
        retryReason: waiting.reason,
        nextAt: waiting.until,
        didWork: false,
        yielded: false,
      });
      return;
    }
  } else if (ui.cache) {
    ui.cache.syncScope(target.generation, ui.selection);
    // This full check can find what the shortcuts miss. The next automatic pass must not go by them.
    ui.cache.reset();
  }
  const protectedWrites = new Map(state.libraryProtected);
  for (const [path, hash] of state.libraryWrites ?? []) protectedWrites.set(path, hash);
  // Keep the existing tuple format, including repeated paths. A staged
  // copy can be placed long after another version has been synchronized.
  const session: SyncSession = {
    git,
    assets,
    save: async next => {
      try { await save(next); }
      catch (error) {
        session.halt = { error };
        throw error;
      }
    },
    device,
    ui,
    target,
    started: now(),
    state,
    placements: [...(state.libraryPlacements ?? [])],
    protectedWrites,
    stages: new Map(state.stages),
    tracked: new Set(state.tracked.map(t => key(t.path))),
    checked: autoCache?.checked ?? new Map<string, CheckedFile>(),
  };
  const stopped = () => ui.onResult?.({ failed: autoCache?.failures(), retrying: false, didWork: true, yielded: true });
  try {
    let attempt = 0;
    let replans = 0;
    let refreshAssets = false;
    while (attempt < 5 && replans < 1000) {
      if (refreshAssets) assets.refresh();
      refreshAssets = false;
      const tree = await verifiedTree(git, previous);
      if (!tree) throw new SyncError("Library sync stopped. Could not verify that main includes the previously checked commit. Retry Sync now.");
      // Carry the verified history forward with any saved library bases.
      // The idle poll still uses the last head actually processed for notes.
      previous = tree.head;
      session.state = { ...session.state, noteHead: tree.head };
      session.state = await settlePendingPushes(git, session.state, tree.head, session.save);
      const outcome = await runLibraryAttempt(session, tree);
      if (outcome.status === "done") return;
      if (outcome.status === "stop") return stopped();
      if (outcome.status === "replan") {
        replans++;
        refreshAssets = true;
        if (ui.load) {
          const fresh = await ui.load();
          session.state = fresh;
          session.tracked = new Set(fresh.tracked.map(t => key(t.path)));
          session.protectedWrites = new Map(fresh.libraryProtected);
          for (const [path, hash] of fresh.libraryWrites ?? []) session.protectedWrites.set(path, hash);
          session.stages = new Map(fresh.stages);
          session.placements = [...(fresh.libraryPlacements ?? [])];
          previous = fresh.noteHead ?? previous;
        }
        continue;
      }
      refreshAssets = true;
      if (outcome.madeProgress) {
        previous = session.state.noteHead ?? previous;
        attempt = 0;
        replans++;
      } else {
        attempt++;
      }
    }
    throw new SyncError("Library changed repeatedly or main refused the update. Retry sync.");
  } catch (error) {
    if (error instanceof Cancelled) return stopped();
    if (!autoCache) throw error;
    const unsaved = error === session.halt?.error && !(error instanceof SyncError);
    const fail = autoCache.recordGlobalFailure(unsaved
      ? new SyncError("Could not save the device journal. Check device storage.") : error, now());
    ui.onResult?.({
      failed: autoCache.failures(),
      retrying: true,
      retryReason: fail.reason,
      nextAt: fail.until,
      didWork: false,
      yielded: false,
    });
  }
}
