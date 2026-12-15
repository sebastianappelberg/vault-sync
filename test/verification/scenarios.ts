import { bytes, expected, files, same, type Files, type Snapshot } from "./model";

export function fixture(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    local: new Map(), remote: new Map(), bases: new Map(),
    head: "initial", date: "2026-11-25", device: "Tablet", ...overrides,
  };
}

export const devices = ["Computer", "Tablet"] as const;
type Device = typeof devices[number];
export type Action =
  | { kind: "sync"; device: Device }
  | { kind: "write"; device: Device | "main"; path: string; value?: string }
  | { kind: "move"; device: Device | "main"; path: string; to: string };

export function sequence(seed: number, count = 24): Action[] {
  let state = seed;
  function pick(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor(state * n / 2 ** 32);
  }
  const actions: Action[] = [];
  for (let i = 0; i < count; i++) {
    const device = (["Computer", "Tablet", "main"] as const)[pick(3)]!;
    const path = "n" + pick(3) + ".md";
    const op = pick(5);
    if (op === 0) actions.push({ kind: "sync", device: devices[pick(2)]! });
    else if (op === 1) actions.push({ kind: "move", device, path, to: "moved-" + i + ".md" });
    else actions.push({ kind: "write", device, path, value: op === 2 ? undefined : device + "-" + i });
  }
  for (const device of [...devices, ...devices]) actions.push({ kind: "sync", device });
  return actions;
}

export function change(tree: Files, action: Exclude<Action, { kind: "sync" }>) {
  if (action.kind === "move") {
    const data = tree.get(action.path);
    if (data) {
      tree.delete(action.path);
      tree.set(action.to, data);
    }
  } else if (action.value === undefined) tree.delete(action.path);
  else tree.set(action.path, bytes(action.value));
}

// The sequence runner grants every requested approval. Guard refusal and stale
// approvals have dedicated scenarios. Shared main advances between syncs.
export function scenario() {
  let remote = files({ "n0.md": "zero", "n1.md": "one", "n2.md": "two" });
  const start = () => ({ local: new Map(remote), bases: new Map<string, Uint8Array | null>(remote) });
  const vaults = { Computer: start(), Tablet: start() };
  let revision = 0;
  return {
    vaults,
    get remote() { return remote; },
    step(action: Action) {
      if (action.kind !== "sync") {
        change(action.device === "main" ? remote : vaults[action.device].local, action);
        if (action.device === "main") revision++;
        return;
      }
      const vault = vaults[action.device];
      const result = expected(fixture({ ...vault, remote, device: action.device, head: String(revision) }));
      vault.local = result.local;
      vault.bases = result.bases;
      if (remote.size !== result.remote.size || [...remote].some(([p, b]) => !same(b, result.remote.get(p)))) revision++;
      remote = result.remote;
      return result;
    },
  };
}
