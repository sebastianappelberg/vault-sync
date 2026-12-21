import { verifiedTree } from "../engine/history";
import { Chunks } from "./chunks";
import type { Connection } from "../sync/store";
import type { Git, State } from "../engine";
import { parents, Slots } from "../engine/paths";
import { SyncError } from "../sync/error";
import type { Notes } from "../sync/vault";
import { Assets, digest } from "./assets";
import { book, check, INDEX, key, LIMIT, readIndex, validPath, validate } from "./index";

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
  vault: Pick<Notes, "canPublish" | "publishBook" | "root" | "inventory" | "libraryBytes" | "absent" | "createLibrary" | "mobile" | "durableWrites" | "stage" | "stageDesktop" | "staged" | "localHash">;
  progress(message: string): void;
  pending(message: string): void;
  review?(change: LibraryReview): Promise<boolean>;
  remove(paths: string[]): Promise<boolean>;
}

export async function syncLibrary(git: Git, assets: Assets, state: State, save: (state: State) => Promise<void>,
  device: string, ui: Library, target: Connection, previous = state.noteHead) {
  const { selection, vault, pending, progress } = ui;
  if (selection.mode === "none") return;
  // Keep the existing tuple format, including repeated paths. A staged
  // copy can be placed long after another version has been synchronized.
  const placements = [...(state.libraryPlacements ?? [])];
  const stagedCopy = (path: string, hash: string) =>
    placements.some(([p, h]) => p === path && h === hash);
  // Older Android journals did not distinguish completed automatic writes
  // from local additions. Protect their existing bases on the first upgrade.
  const protectedWrites = new Map(state.libraryProtected ?? (vault.mobile ? state.library : []));
  for (const [path, hash] of state.libraryWrites ?? []) protectedWrites.set(path, hash);
  const stages = new Map(state.stages);
  const tracked = new Set(state.tracked.map(t => key(t.path)));
  retry: for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt) assets.refresh();
    const tree = await verifiedTree(git, previous);
    if (!tree) throw new SyncError("Library sync stopped. Could not verify that main includes the previously checked commit. Retry Sync now.");
    // Carry the verified history forward with any saved library bases.
    // The idle poll still uses the last head actually processed for notes.
    previous = tree.head;
    state = { ...state, noteHead: tree.head };
    // A lost response can precede a late fast-forward. While main still
    // names the parent, keep watching without replaying stale approvals.
    // Once main moves, only a commit in its history can have landed.
    if (state.libraryPushes?.length && state.libraryPushes[0]!.parent !== tree.head) {
      const confirmed = new Map(state.library);
      const writes = new Map(state.libraryWrites);
      for (const push of state.libraryPushes) {
        if (!await git.contains(tree.head, push.commit)) continue;
        for (const [path, hash] of push.after) {
          if (hash === null) confirmed.delete(path);
          else confirmed.set(path, hash);
          writes.delete(path);
        }
        break;
      }
      state = { ...state, library: [...confirmed], libraryWrites: [...writes], libraryPushes: undefined };
      await save(state);
    }
    const index = await readIndex(git, tree);
    for (const entry of index.values()) await assets.verify(entry);
    const files = await vault.inventory();
    const local = new Map(files.map(f => [f.path, f]));
    const paths = new Set([...index.keys(), ...files.filter(f => f.kind === "file" &&
      (book.test(f.path) || f.size >= LIMIT) && !tracked.has(key(f.path))).map(f => f.path)]);
    const bases = new Map(state.library);
    const writes = new Map(state.libraryWrites);

    // Commit only this observed download. Other planned index updates may
    // still lose a ref race and cannot advance their bases yet.
    const settleDownload = async (path: string, hash: string) => {
      const confirmed = new Map(state.library);
      confirmed.set(path, hash);
      bases.set(path, hash);
      writes.delete(path);
      state = { ...state, library: [...confirmed], libraryWrites: [...writes], libraryProtected: [...protectedWrites] };
      await save(state);
    };
    for (const path of bases.keys()) paths.add(path);
    const slots = new Slots(key, [...tree.entries, ...files, ...[...paths].map(path => ({ path, kind: "file" }))]);
    const gitFiles = new Set(tree.entries.filter(e => e.kind !== "folder").map(e => key(e.path)));
    const removals: string[] = [];
    const excludedSizes = new Map<number, string[]>();
    const after: [string, string | null][] = [];
    const sources = new Map<string, { size: number; hash: string }>();
    let changed = false;
    const blockers = new Set<string>();
    for (const path of paths) {
      const skip = (message: string) => { blockers.add(path); pending(message); };
      if (!selected(selection, path)) {
        pending("Outside library selection: " + path);
        // A missing selected path may have moved here. Hold its removal
        // until the new bytes are safely indexed or the owner moves them out.
        const excluded = local.get(path);
        if (excluded && !index.has(path)) excludedSizes.set(excluded.size, [...excludedSizes.get(excluded.size) ?? [], path]);
        continue;
      }
      progress("Checking " + path);
      const item = local.get(path), remote = index.get(path);
      let base = bases.get(path);
      const intended = protectedWrites.get(path);
      const reviewed = async (hash: string | null) => {
        if (!intended) return true;
        const approved = await ui.review?.({ path, head: tree.head, intended, base,
          local: hash, remote: remote?.sha256 ?? null });
        if (!approved) {
          skip("Changed or incomplete download at " + path + ". Preserve both versions. Review before retrying.");
          return false;
        }
        // Approval applies only to these bytes (or absence) and this main.
        // Never carry it into a replan, including after a refused push.
        const sameLocal = hash === null ? await vault.absent(path)
          : digest(await vault.libraryBytes(path, item!.size)) === hash;
        if (!sameLocal || (await git.tree()).head !== tree.head)
          throw new SyncError("Library changed during review. Retry sync.");
        return true;
      };
      if (!validPath(path) || tracked.has(key(path)) || slots.folders.has(path) ||
          [...parents(path), path].some(p => slots.alternate(p) || gitFiles.has(key(p))) ||
          parents(path).some(p => index.has(p) || local.has(p) && local.get(p)?.kind !== "folder") ||
          item && item.kind !== "file") {
        skip("Obstructed library path: " + path);
        continue;
      }
      if (!item) {
        if (!await vault.absent(path)) { skip("Uncertain absence: " + path); continue; }
        if (!remote) { bases.delete(path); writes.delete(path); continue; }
        if (remote.sha256 === base) {
          if (await reviewed(null)) removals.push(path);
          continue;
        }
        progress("Downloading " + path);
        const cache = new Chunks(target, vault.root, path, remote, await assets.verify(remote));
        const transfer = (append: (chunk: ArrayBuffer) => Promise<void>) =>
          assets.download(remote, true, append, cache);
        if (book.test(path) && vault.canPublish(path)) {
          await vault.publishBook(path, remote.size, remote.sha256, transfer, async () => {
            if ((await git.tree()).head !== tree.head) throw new SyncError("Library changed. Retry sync.");
            writes.set(path, remote.sha256);
            protectedWrites.set(path, remote.sha256);
            state = { ...state, libraryWrites: [...writes], libraryProtected: [...protectedWrites] };
            await save(state);
          });
          if (vault.durableWrites) protectedWrites.delete(path);
          await settleDownload(path, remote.sha256);
          await cache.clear();
          continue;
        }
        if (!vault.mobile || remote.size > LIMIT) {
          let temp = stages.get(cache.binding);
          const verify = async (file: string) => {
            try { return await vault.localHash(file, remote.size) === remote.sha256; }
            catch { return undefined; }
          };
          let verified = temp && await vault.staged(temp, remote.size) ? await verify(temp) : false;
          if (!temp || verified === false) {
            if (temp) pending("Changed or missing staging file " + temp + ". Check any remaining copy separately.");
            temp = vault.mobile ? await vault.stage(remote.size, transfer, progress) : await vault.stageDesktop(transfer);
            stages.set(cache.binding, temp);
            state = { ...state, stages: [...stages] };
            await save(state);
            verified = await verify(temp);
          }
          if (!verified) {
            skip("Cannot verify " + temp + " for " + path + ". Check SHA-256 " + remote.sha256 +
              " independently before placement. Preserve any changed copy.");
            continue;
          }
          // A named stage can be swapped. Never link or unlink it by path.
          if (!stagedCopy(path, remote.sha256)) {
            placements.push([path, remote.sha256]);
            state = { ...state, libraryPlacements: placements };
            await save(state);
          }
          await cache.clear();
          // A verified remote download at a confirmed empty destination
          // cannot be the unuploaded local side of a move.
          pending("Verified " + temp + " (SHA-256 " + remote.sha256 + "). Move manually to an empty destination only: " + path);
          continue;
        }
        const buffer = new Uint8Array(remote.size);
        let offset = 0;
        await transfer(async chunk => {
          buffer.set(new Uint8Array(chunk), offset);
          offset += chunk.byteLength;
        });
        if ((await git.tree()).head !== tree.head) continue retry;
        writes.set(path, remote.sha256);
        protectedWrites.set(path, remote.sha256);
        state = { ...state, libraryWrites: [...writes], libraryProtected: [...protectedWrites] };
        await save(state);
        await vault.createLibrary(path, buffer);
        await settleDownload(path, remote.sha256);
        await cache.clear();
        continue;
      }

      if (!item.size || item.size >= 2 ** 31 || !book.test(path) && item.size < LIMIT) {
        skip("Unsupported library size or type change: " + path);
        continue;
      }
      if (remote?.size === item.size && (!vault.mobile || item.size > LIMIT)) {
        let localHash: string;
        try { localHash = await vault.localHash(path, item.size); }
        catch {
          skip("Existing indexed file could not be verified locally. Compare " + path + " with SHA-256 " + remote.sha256);
          continue;
        }
        if (localHash === remote.sha256) {
          const cache = new Chunks(target, vault.root, path, remote, await assets.verify(remote));
          // An automatic publication may have landed just before a crash.
          // It has a journal entry but no named stage to trigger cleanup.
          const staged = stages.delete(cache.binding);
          if (staged || writes.get(path) === localHash) await cache.clear();
          if (staged) state = { ...state, stages: [...stages] };
          if (writes.has(path) || stagedCopy(path, localHash) && base !== localHash) await settleDownload(path, localHash);
          else bases.set(path, localHash);
          continue;
        }
      }
      if (vault.mobile && item.size > LIMIT) {
        skip(remote ? "Existing file differs from the indexed book. Preserve both versions and compare on a computer: " + path :
          "Over 20 MiB. Upload from a computer: " + path);
        continue;
      }
      if (vault.mobile && !book.test(path)) {
        if (remote?.size === item.size && digest(await vault.libraryBytes(path, item.size)) === remote.sha256) {
          bases.set(path, remote.sha256);
          continue;
        }
        skip("Upload large attachments from a computer: " + path);
        continue;
      }
      const bytes = await vault.libraryBytes(path, item.size);
      const hash = digest(bytes);
      if (writes.get(path) === hash || stagedCopy(path, hash) && base !== hash ||
          writes.has(path) && remote?.sha256 === hash) {
        await settleDownload(path, hash);
        base = hash;
      } else if (hash !== base && hash !== remote?.sha256 && intended) {
        if (!await reviewed(hash)) continue;
        // An interrupted create may have no settled base yet.
        base = writes.get(path) ?? base;
        writes.delete(path);
      }
      if (remote?.sha256 === hash) {
        check(remote.size === item.size);
        await assets.verify(remote);
        bases.set(path, hash);
      } else if (hash === base) {
        skip((remote ? "Remote update. Back up and move local copy aside, then retry: " :
          "Removed remotely. Review and move local copy outside vault: ") + path);
      } else if (remote && remote.sha256 !== base) {
        // Binary replacement isn't atomic. Publish both versions on main and
        // leave the original intact until the owner can move it aside.
        const candidate = slots.conflict(path, { device, date: new Date().toISOString().slice(0,10) });
        const stem = path.slice(0, path.lastIndexOf(".") > path.lastIndexOf("/") ? path.lastIndexOf(".") : path.length);
        const prior = [...index].find(([p,e]) => p.startsWith(stem + " (conflict ") && e.sha256 === hash);
        const copy = prior?.[0] ?? candidate;
        if (!prior) {
          sources.set(path, { size: item.size, hash });
          index.set(copy, await assets.ensure(copy, bytes, hash));
          changed = true;
        } else await assets.verify(prior[1]);
        skip("Conflict at " + path + ". Check main for " + copy + " before moving your original aside and retrying.");
      } else {
        sources.set(path, { size: item.size, hash });
        index.set(path, await assets.ensure(path, bytes, hash));
        after.push([path, hash]);
        bases.set(path, hash);
        changed = true;
      }
    }
    if ((await git.tree()).head !== tree.head) continue;
    if (removals.length) {
      for (const path of removals) {
        const excluded = excludedSizes.get(index.get(path)!.size);
        if (excluded) {
          for (const name of excluded) blockers.add(name);
          pending("Possible move outside selected folders. Check " + excluded.join(", ") + " before removing " + path);
        }
      }
      if (!blockers.size && await ui.remove(removals)) {
        for (const path of removals) {
          writes.delete(path);
          index.delete(path);
          after.push([path, null]);
          bases.delete(path);
        }
        changed = true;
      } else {
        for (const path of removals) pending("Index removal deferred: " + path);
        if (blockers.size) pending("Index removals are waiting for review of " + [...blockers].join(" • "));
      }
    }
    if (changed) {
      if ((await git.tree()).head !== tree.head) continue;
      validate(index);
      for (const entry of index.values()) await assets.verify(entry);
      const bytes = new TextEncoder().encode(JSON.stringify(Object.fromEntries(index), null, 2) + "\n");
      const commit = await git.prepare(tree.head, [{ path: INDEX, bytes }], "Sync library index");
      // Save only the base changes tied to this publication. A crash
      // before PATCH must not make an unaccepted upload look synchronized.
      const prior = state.libraryPushes ?? [];
      const intent = { parent: tree.head, commit, after };
      const prepared = { ...state, libraryPushes: [...prior.filter(p => p.commit !== commit), intent] };
      await save(prepared);
      for (const [path, { size, hash }] of sources) {
        if (digest(await vault.libraryBytes(path, size)) !== hash)
          throw new SyncError("Library file changed during upload. Retry sync.");
      }
      for (const path of removals) if (!index.has(path) && !await vault.absent(path))
        throw new SyncError("Library changed during review. Retry sync.");
      if ((await git.tree()).head !== tree.head) {
        await save(state);
        continue;
      }
      let accepted: boolean;
      try {
        accepted = await git.publish(commit);
      } catch {
        // Keep the durable intent even if the next GET fails. Replan
        // against the observed head instead of guessing the outcome.
        state = prepared;
        continue;
      }
      if (!accepted) {
        await save(state);
        continue;
      }
      state = { ...state, noteHead: commit, libraryPushes: undefined };
    }
    await save({ ...state, library: [...bases], libraryWrites: [...writes], libraryProtected: [...protectedWrites] });
    return;
  }
  throw new SyncError("Library changed repeatedly or main refused the update. Retry sync.");
}
