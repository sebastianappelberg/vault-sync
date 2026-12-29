// Owner decision, 2026-12-29: where no flush is confirmed, a write that a scan still finds unchanged
// at least 5 minutes later counts as stored. If the device took longer than that and then lost power,
// a damaged note could sync as an edit. The good version stays in GitHub's history.
import type { State, Vault } from "./types";

type Effect = NonNullable<State["effects"]>[number];
export const SETTLED_AFTER = 5 * 60 * 1000;

/** The start of the 5 minutes, for a write just read back or first found intact. */
export function since(vault: Vault): Pick<Effect, "since"> {
  return vault.run && vault.clock ? { since: { run: vault.run, ...vault.clock() } } : {};
}

/** A scan found exactly what was written. Undefined once that counts as stored, or else the effect to
 * keep. One whose outcome is unknown never settles by time. */
export function intact(vault: Vault, effect: Effect): Effect | undefined {
  if (!vault.run || !vault.clock || effect.run === null) return effect;
  const start = effect.since, now = vault.clock();
  // Within a run, only the clock that never jumps counts. It may stop while the device sleeps, which
  // just takes longer. It starts again with Obsidian, so between runs there is only the time of day.
  // If that was set back, start again.
  const passed = !start ? -1 : start.run === vault.run ? now.up - start.up : now.wall - start.wall;
  if (passed < 0) return { ...effect, ...since(vault) };
  return passed < SETTLED_AFTER ? effect : undefined;
}
