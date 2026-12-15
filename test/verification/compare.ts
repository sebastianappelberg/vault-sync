import { expect } from "vitest";
import type { Device } from "./adapter";
import { expected, type Files, type Snapshot } from "./model";
import { blobId } from "./ports";

export function identities(files: Files) {
  return new Map([...files].map(([p, b]) => [p, blobId(b)]));
}

export function settled(d: Device, local: Files, remote = local) {
  expect(identities(d.vault.inspect().local)).toEqual(identities(local));
  expect(identities(d.git.inspect().remote)).toEqual(identities(remote));
  const state = d.store.inspect();
  expect(state.pending).toBeUndefined();
  expect(state.watch).toBeUndefined();
}

export async function quiet(d: Device) {
  await d.clock.withoutWrites(async () => {
    expect((await d.run()).status).toBe("synced");
  });
}

function project(before: Files, changes: { path: string; bytes: Uint8Array | null }[]) {
  const result = new Map(before);
  for (const { path, bytes } of changes) {
    if (bytes) result.set(path, bytes);
    else result.delete(path);
  }
  return identities(result);
}

// The oracle has its own inventory and bases. Only the opaque head token
// comes from the fake Git server. Authorize exactly what the oracle predicts.
export async function compare(d: Device, input: Snapshot) {
  const want = expected({ ...input, head: d.git.inspect().head });
  const plan = await d.preview();
  expect(plan.approvals).toEqual(want.approvals);
  expect(new Set(plan.skipped)).toEqual(want.skips);
  expect(new Map(plan.conflicts.map(c => [c.path, c.copy]))).toEqual(want.conflicts);
  expect(project(input.local, plan.local)).toEqual(identities(want.local));
  expect(project(input.remote, plan.remote)).toEqual(identities(want.remote));
  const outcome = await d.run(want.approvals);
  expect(outcome.status).toBe("synced");
  settled(d, want.local, want.remote);
  const records = new Map(d.store.inspect().tracked.map(t => [t.path, t]));
  for (const [path, data] of want.bases) {
    if (data && !want.skips.has(path)) expect(records.get(path)?.base, path).toBe(blobId(data));
    if (!data && !want.tracked.has(path)) expect(records.get(path)?.base ?? null, path).toBeNull();
  }
  return want;
}
