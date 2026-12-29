// Owner decision, 2026-12-29: where no flush is confirmed, a write that a scan still finds unchanged
// at least 5 minutes later counts as stored. If the device took longer than that and then lost power,
// a damaged note could sync as an edit. The good version stays in GitHub's history.
import { note } from "./paths";
import type { State, Vault } from "./types";

type Clock = ReturnType<NonNullable<Vault["clock"]>>;
type Effect = NonNullable<State["effects"]>[number];
export const SETTLED_AFTER = 5 * 60 * 1000;

/** The start of the 5 minutes, for a write just read back or first found intact. */
export function since(vault: Vault): Pick<Effect, "since"> {
  return vault.run && vault.clock ? { since: { run: vault.run, ...vault.clock() } } : {};
}

function elapsed(start: Effect["since"], run: string, now: Clock) {
  // Within a run, only the clock that never jumps counts. It may stop while the device sleeps, which
  // just takes longer. It starts again with Obsidian, so between runs there is only the time of day.
  // If that was set back, start again.
  return !start ? -1 : start.run === run ? now.up - start.up : now.wall - start.wall;
}

/** A scan found exactly what was written. Undefined once that counts as stored, or else the effect to
 * keep. One whose outcome is unknown never settles by time. */
export function intact(vault: Vault, effect: Effect): Effect | undefined {
  if (!vault.run || !vault.clock || effect.run === null) return effect;
  const passed = elapsed(effect.since, vault.run, vault.clock());
  if (passed < 0) return { ...effect, ...since(vault) };
  return passed < SETTLED_AFTER ? effect : undefined;
}

/** When the next scan can settle a write by time, on the clock that never jumps. Asked right after a
 * pass, as an idle poll scans nothing. Undefined if nothing can settle: `waiting` are the files that
 * pass left for a review. */
export function due(vault: Vault, state: State, started: Clock, waiting: string[]): number | undefined {
  if (!vault.run || !vault.clock) return undefined;
  const rules = { visibleOnly: true, configDir: vault.configDir, pathKey: (path: string) => vault.pathKey(path) };
  const except = new Set([...waiting, ...(state.notePlacements ?? []).map(([path]) => path)]);
  const now = vault.clock();
  let next = Infinity;
  for (const e of state.effects ?? []) {
    if (e.run === null || e.seen !== undefined || except.has(e.path) || !note(e.path, rules)) continue;
    // If already due when this pass began, it survived a scan that could have settled it.
    // Wait for a file event. A deadline reached during the pass still needs a scan.
    if (!e.since || elapsed(e.since, vault.run, started) >= SETTLED_AFTER) continue;
    // A later pass or a newer write must not postpone an earlier deadline.
    const age = elapsed(e.since, vault.run, now);
    if (age < 0) continue; // An intact record would have restarted its clock.
    next = Math.min(next, now.up + SETTLED_AFTER - age);
  }
  return next === Infinity ? undefined : next;
}
