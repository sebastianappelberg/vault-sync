// A specification of final inventories. No journal, execution order or engine helpers.
export type Files = Map<string, Uint8Array>;
export type Special = "symlink" | "submodule";
export const bytes = (s: string) => new TextEncoder().encode(s);
export const files = (entries: Record<string, string>): Files =>
  new Map(Object.entries(entries).map(([p, s]) => [p, bytes(s)]));
export const same = (a?: Uint8Array, b?: Uint8Array) =>
  a === b || (!!a && !!b && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(b));

export interface Snapshot {
  local: Files;
  remote: Files;
  // null means confirmed absence. Missing entries have no common ancestor.
  bases: Map<string, Uint8Array | null>;
  tracked?: Set<string>;
  // Last observed local notes, including blocked notes without a merge base.
  // A held remote source and its local destination count as one note.
  lastNotes?: Files;
  folders?: Set<string>;
  special?: Map<string, Special>;
  ignoresCase?: boolean;
  config?: boolean;
  threshold?: number;
  head: string;
  device: string;
  date: string;
}

export function vaultKey(path: string, ignoresCase: boolean) {
  return ignoresCase ? path.split("/").map(part => part.replace(/[. ]+$/, "").toUpperCase()).join("/") : path;
}

export function excluded(path: string, config = false) {
  const p = vaultKey(path, true).toLowerCase();
  return /^(\.library|\.git|\.trash)(\/|$)/.test(p) ||
    (!config && /^\.obsidian(\/|$)/.test(p)) ||
    /^\.obsidian\/(workspace[^/]*\.json$|plugins\/forge-vault-sync(\/|$))/.test(p) ||
    /\.(pdf|epub)$/.test(p);
}

// Oracle domain: whole-line substitutions on fixed line positions. Other
// divergent edits are only used in fixtures with known conflicts.
function combine(p: string, base: Uint8Array, left: Uint8Array, right: Uint8Array) {
  if (!/\.(md|txt|canvas|base|json|css|csv|svg|ya?ml)$/i.test(p)) return;
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    const split = (data: Uint8Array) => {
      const s = decode.decode(data);
      return { bom: s.startsWith("\uFEFF"), lines: s.replace(/^\uFEFF/, "").split("\n") };
    };
    const b = split(base), l = split(left), r = split(right);
    if (b.lines.length !== l.lines.length || b.lines.length !== r.lines.length) return;
    const out = [];
    for (const [i, line] of b.lines.entries()) {
      const x = l.lines[i], y = r.lines[i];
      if (x !== y && x !== line && y !== line) return;
      out.push(x === line ? y : x);
    }
    const text = out.join("\n");
    if (/\.(json|canvas)$/i.test(p)) JSON.parse(text);
    return bytes(((b.bom === l.bom ? r.bom : l.bom) ? "\uFEFF" : "") + text);
  } catch {
    return;
  }
}

export interface Approval {
  direction: "pull" | "push";
  head: string;
  paths: string[];
}

export function approved(required: Approval[], given: Approval[]) {
  return required.every(a => given.some(b => a.head === b.head && a.direction === b.direction &&
    a.paths.length === b.paths.length && a.paths.every((p, i) => p === b.paths[i])));
}

function guard(direction: Approval["direction"], head: string, before: Files, after: Files): Approval[] {
  const additions = [...after].filter(([p]) => !before.has(p));
  const paths = [...before].filter(([p, old]) => {
    if (after.has(p)) return direction === "pull" && !same(old, after.get(p));
    const move = additions.findIndex(([, data]) => same(old, data));
    if (move === -1) return true;
    additions.splice(move, 1);
    return false;
  }).map(([p]) => p).sort();
  return before.size >= 5 && paths.length * 5 > before.size ? [{ direction, head, paths }] : [];
}

export function expected(s: Snapshot) {
  const key = (p: string) => vaultKey(p, !!s.ignoresCase);
  const under = (p: string, parent: string) => key(p).startsWith(key(parent) + "/");
  const equivalent = (p: string, q: string) => key(p) === key(q);
  const local = new Map(s.local), remote = new Map(s.remote), bases = new Map(s.bases);
  const tracked = new Set(s.tracked), folders = new Set(s.folders);
  const skips = new Set<string>(), conflicts = new Map<string, string>();
  const specials = [...(s.special?.keys() ?? [])];
  const paths = new Set([...local.keys(), ...remote.keys(), ...bases.keys(), ...tracked]);
  function rememberParents(p: string) {
    for (let i = p.indexOf("/"); i >= 0; i = p.indexOf("/", i + 1)) folders.add(p.slice(0, i));
  }
  for (const p of local.keys()) rememberParents(p);
  const occupied = [...local.keys(), ...remote.keys(), ...specials, ...folders];
  const ignored = new Set<string>();
  const missing = [...(s.lastNotes ?? bases)].filter(([p, b]) => b && !local.has(p) && !excluded(p, s.config));
  // A new occurrence at an already tracked destination accounts for one
  // disappearance. An unchanged occurrence is not a move.
  for (const [p, data] of local) {
    if ((!tracked.has(p) && !bases.get(p)) || excluded(p, s.config)) continue;
    const previous = s.lastNotes ? s.lastNotes.get(p) : bases.get(p);
    if (same(previous ?? undefined, data)) continue;
    const i = missing.findIndex(([, old]) => same(old!, data));
    if (i >= 0) missing.splice(i, 1);
  }
  for (const p of [...paths].sort()) {
    if (excluded(p, s.config)) {
      ignored.add(p);
      bases.delete(p);
      tracked.delete(p);
      continue;
    }
    const data = local.get(p);
    if (data && data.length >= (s.threshold ?? 20 * 1024 * 1024) && !tracked.has(p) && !bases.get(p)) {
      const i = missing.findIndex(([, b]) => same(b!, data));
      if (i < 0) ignored.add(p);
      else missing.splice(i, 1);
    }
  }

  const managed = (inventory: Files) => new Map([...inventory].filter(([p]) => !ignored.has(p)));
  const beforeLocal = managed(local), beforeRemote = managed(remote);
  const blocked = [...specials, ...ignored];
  for (const p of paths) {
    if (excluded(p, s.config)) continue;
    if (ignored.has(p) && !remote.has(p)) continue;
    if (blocked.some(q => equivalent(p, q) || under(p, q) || under(q, p))) skips.add(p);
    if (remote.has(p)) {
      if ([...folders].some(q => under(p, q) && !p.startsWith(q + "/"))) skips.add(p);
      for (const q of [...remote.keys(), ...local.keys()]) {
        if (p === q || !equivalent(p, q)) continue;
        // A clean case-only rename first vacates the old slot.
        if (!remote.has(q) && bases.get(q) && same(local.get(q), bases.get(q)!)) continue;
        skips.add(p);
        skips.add(q);
      }
    }
  }
  // An obstructed move must not publish the source deletion.
  const held = [...skips].flatMap(p => beforeLocal.has(p) ? [beforeLocal.get(p)!] : []);
  for (const [p, b] of bases) {
    if (!b || local.has(p) || !same(remote.get(p), b)) continue;
    const i = held.findIndex(data => same(data, b));
    if (i >= 0) {
      skips.add(p);
      held.splice(i, 1);
    }
  }

  const put = (p: string, data?: Uint8Array) => {
    for (const tree of [local, remote]) {
      if (data) tree.set(p, data);
      else tree.delete(p);
    }
    bases.set(p, data ?? null);
    if (data) tracked.add(p);
    else tracked.delete(p);
  };
  function copy(p: string, data: Uint8Array, label: string) {
    const dot = p.lastIndexOf(".");
    const cut = dot > p.lastIndexOf("/") + 1 ? dot : p.length;
    const stem = p.slice(0, cut) + ' (conflict ' + s.date + ' ' + label + ')';
    for (let i = 1; ; i++) {
      const name = stem + (i === 1 ? "" : " " + i) + p.slice(cut);
      if (occupied.some(q => equivalent(name, q) || under(q, name))) continue;
      occupied.push(name);
      conflicts.set(p, name);
      // A reused name supersedes any absence still queued from the input snapshot.
      paths.delete(name);
      put(name, data);
      return;
    }
  }
  for (const p of paths) {
    if (ignored.has(p)) continue;
    const l = s.local.get(p), r = s.remote.get(p), b = s.bases.get(p);
    if (skips.has(p)) {
      if (l) tracked.add(p);
      else tracked.delete(p);
      continue;
    }
    if (same(l, r)) put(p, r);
    else if (b && same(l, b)) put(p, r);
    else if (b && same(r, b)) put(p, l);
    else if (!l || !r) put(p, l ?? r);
    else {
      const merged = b && combine(p, b, l, r);
      if (!merged) copy(p, l, s.device);
      put(p, merged || r);
    }
  }
  for (const [p, data] of managed(local)) {
    if (skips.has(p)) continue;
    if ([...local.keys()].some(q => under(q, p))) {
      copy(p, data, s.local.has(p) ? s.device : "remote");
      put(p);
    } else {
      for (const q of folders) if (equivalent(p, q) || under(q, p)) folders.delete(q);
      rememberParents(p);
    }
  }
  const approvals = [
    ...guard("pull", s.head, beforeLocal, managed(local)),
    ...guard("push", s.head, beforeRemote, managed(remote)),
  ];
  const lastNotes = new Map([...local].filter(([p]) => tracked.has(p) && !ignored.has(p)));
  return { local, remote, bases, tracked, lastNotes, folders, skips, conflicts, approvals };
}

// Keep the plan separate from the durable state visible to a later scan.
// Even a refused plan must forget bases outside the current sync rules.
export function sync(s: Snapshot, given: Approval[] = []) {
  const plan = expected(s);
  if (approved(plan.approvals, given)) return { ...s, ...plan };
  const keep = (p: string) => !excluded(p, s.config);
  return {
    ...s,
    bases: new Map([...s.bases].filter(([p]) => keep(p))),
    tracked: new Set([...(s.tracked ?? [])].filter(keep)),
    lastNotes: s.lastNotes && new Map([...s.lastNotes].filter(([p]) => keep(p))),
    approvals: plan.approvals,
  };
}

// An unconfirmed write is ambiguous even if the intended bytes are present.
// Never republish an ambiguous old version over a subsequent deletion.
export function interruptedPull(old: Uint8Array | undefined, intended: Uint8Array | undefined,
  actual: Uint8Array, current?: Uint8Array) {
  if (same(actual, current)) return { original: current };
  if (!current && !same(actual, old) && !same(actual, intended)) return { original: actual };
  return { original: current, copy: actual };
}
