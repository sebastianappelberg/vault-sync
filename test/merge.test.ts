import { describe, expect, it, test } from "vitest";
import { merge } from "../src/engine/content";

const bytes = (text: string) => new TextEncoder().encode(text);
function merged(local: string, base: string, remote: string, path = "n.md") {
  const result = merge(path, bytes(local), bytes(base), bytes(remote));
  return result && new TextDecoder("utf-8", { ignoreBOM: true }).decode(result);
}
/** The result, which must not depend on which side is which. */
function both(local: string, base: string, remote: string, path?: string) {
  const result = merged(local, base, remote, path);
  expect(merged(remote, base, local, path)).toBe(result);
  return result;
}

const FRONT = "---\ntags: a\nkey: b\n---\n";
const CODE = "```yaml\na: 1\nb: 2\n```\n";

describe("both edits stay in one note", () => {
  test.each<[string, string, string, string, string]>([
    ["neighbouring lines", "first\nlast my words", "first\nlast", "NEW\nlast", "NEW\nlast my words"],
    ["a line added after an open last line", "first\nlast\nmy words", "first\nlast", "NEW\nlast", "NEW\nlast\nmy words"],
    ["a line added below the changed line", "first\nmy words", "first\n", "NEW\n", "NEW\nmy words"],
    ["a line added above the changed line", "mine\nfirst\n", "first\n", "NEW\n", "mine\nNEW\n"],
    ["a final newline added there", "first\nmid\nlast my words", "first\nmid\nlast", "NEW\nmid\nlast\n", "NEW\nmid\nlast my words\n"],
    ["only a final newline added there", "first\nlast my words", "first\nlast", "first\nlast\n", "first\nlast my words\n"],
    ["a final newline removed there", "first\nlast\nmy words\n", "first\nlast\n", "first\nlast", "first\nlast\nmy words"],
    ["one line, a final newline and a line below", "one\n", "one", "one\ntwo", "one\ntwo\n"],
    ["alternating lines", "A\nb\nC\nd\n", "a\nb\nc\nd\n", "a\nB\nc\nD\n", "A\nB\nC\nD\n"],
    ["a changed line and lines added after its neighbour", "a\nb mine\nmore\n", "a\nb\n", "A\nb\n", "A\nb mine\nmore\n"],
    ["a deleted line beside a changed one", "b\nc\n", "a\nb\nc\n", "a\nB\nc\n", "B\nc\n"],
    ["neighbouring deleted lines", "b\nc\n", "a\nb\nc\n", "a\nc\n", "c\n"],
    ["the same change, and another beside it", "X\nlast mine", "first\nlast", "X\nlast", "X\nlast mine"],
    ["the same line added, and neighbours further on", "a\nnew\nb\nC\nd\n", "a\nb\nc\nd\n", "a\nnew\nb\nc\nD\n", "a\nnew\nb\nC\nD\n"],
    ["a paragraph added below the changed one", "a\n\nmine\n\nb\n", "a\n\nb\n", "A\n\nb\n", "A\n\nmine\n\nb\n"],
    ["a paragraph added above the changed one", "a\n\nmine\n\nb\n", "a\n\nb\n", "a\n\nB\n", "a\n\nmine\n\nB\n"],
    ["CRLF", "first\r\nlast\r\nmine", "first\r\nlast", "NEW\r\nlast", "NEW\r\nlast\r\nmine"],
    ["CRLF, one line", "one\r\nmine", "one", "one\r\n", "one\r\nmine\r\n"],
    ["a BOM", "\uFEFFfirst\nlast mine", "\uFEFFfirst\nlast", "\uFEFFNEW\nlast", "\uFEFFNEW\nlast mine"],
    ["a BOM added there", "first\nlast mine", "first\nlast", "\uFEFFNEW\nlast", "\uFEFFNEW\nlast mine"],
    ["text beside changed frontmatter", FRONT + "text mine\nx\n", FRONT + "text\nx\n", FRONT.replace("b", "B") + "text\nX\n",
      FRONT.replace("b", "B") + "text mine\nX\n"],
    ["text beside changed code", CODE + "text mine\nx\n", CODE + "text\nx\n", CODE.replace("2", "3") + "text\nX\n",
      CODE.replace("2", "3") + "text mine\nX\n"],
  ])("%s", (_, local, base, remote, result) => expect(both(local, base, remote)).toBe(result));

  test.each(["n.markdown", "n.txt", "N.MD"])("in %s", path =>
    expect(both("first\nlast mine", "first\nlast", "NEW\nlast", path)).toBe("NEW\nlast mine"));
});

describe("both versions are kept apart", () => {
  test.each<[string, string, string, string]>([
    ["the same line changed differently", "a mine\nb\n", "a\nb\n", "a theirs\nb\n"],
    ["different words added to the same line", "one mine", "one", "one theirs"],
    ["the same line among neighbours", "A\nb mine\nc\n", "a\nb\nc\n", "a\nb theirs\nC\n"],
    ["different lines added at the end", "a\nmine\n", "a\n", "a\ntheirs\n"],
    ["different lines added at an open end", "a\nmine", "a", "a\ntheirs"],
    ["different lines added in the middle", "a\nmine\nb\n", "a\nb\n", "a\ntheirs\nb\n"],
    ["different text in an empty note", "mine", "", "theirs"],
    ["lines added on both sides of one place", "a1\na2\nb\n", "a\nb\n", "a\nb1\nb2\n"],
    ["a deleted line changed there", "a\nc\n", "a\nb\nc\n", "a\nB\nc\n"],
    ["a deleted block changed there", "a\nd\n", "a\nb\nc\nd\n", "a\nb\nC\nd\n"],
    ["a line added in a deleted block", "a\nd\n", "a\nb\nc\nd\n", "a\nb\nnew\nc\nd\n"],
    ["a line added right after a deleted one", "a\nc\n", "a\nb\nc\n", "a\nb\nnew\nc\n"],
    ["a line added in a replaced block", "a\nB\nC\nd\n", "a\nb\nc\nd\n", "a\nb\nnew\nc\nd\n"],
    ["a replaced block changed there", "a\nX\nd\n", "a\nb\nc\nd\n", "a\nb\nC\nd\n"],
    ["the same line added, beside one changed here", "a\nnew\nB\nc\n", "a\nb\nc\n", "a\nnew\nb\nc\n"],
    ["the same text, added here and put in the next line there", "a\nnew\nb\nc\n", "a\nb\nc\n", "a\nnew\nc mine\n"],
    ["a cleared note", "", "a\nb\n", "a\nb\nnew\n"],
    ["one of two equal lines deleted, one changed", "x\n", "x\nx\n", "x\nx mine\n"],
    ["either of two equal lines deleted, with the line between", "\ny", "y\n\ny", "y"],
    ["CRLF everywhere against an edit", "a\r\nb\r\n", "a\nb\n", "a mine\nb\n"],
    ["a lone CR at the end", "a\nb mine\r", "a\nb\r", "A\nb\r"],
    ["neighbouring frontmatter lines", FRONT.replace("a\n", "x\n"), FRONT, FRONT.replace("b\n", "y\n")],
    ["neighbouring code lines", CODE.replace("1", "x"), CODE, CODE.replace("2", "y")],
    ["a fence removed here, its code there", "x\n", "```\nx", "```"],
    ["text beside code that is opened there", "```\na\nb\n", "a\nb\n", "A\nb\n"],
  ])("%s", (_, local, base, remote) => expect(both(local, base, remote)).toBeNull());

  test.each(["yaml", "yml", "csv", "tsv", "html", "xml", "svg", "css", "base", "json", "canvas"])("neighbouring lines of .%s", type => {
    const base = '{\n"a": 1,\n"b": 2\n}';
    expect(both(base.replace("1", "3"), base, base.replace("2", "4"), "n." + type)).toBeNull();
  });
});

it("still checks that a combined JSON document parses", () => {
  const base = '{\n"a": 1,\n"b": 2,\n"c": 3\n}';
  expect(both(base.replace("1", "4"), base, base.replace("3", "5"), "n.json")).toBe('{\n"a": 4,\n"b": 2,\n"c": 5\n}');
  expect(both(base.replace("1,", "1"), base, base.replace("3", "5"), "n.json")).toBeNull();
});

/** A repeatable source of numbers below `n` (mulberry32). */
function random(seed: number) {
  return (n: number) => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) % n;
  };
}
const split = (text: string) => text.split("\n").filter(Boolean);
const within = (part: string[], all: string[]) => {
  let at = 0;
  for (const line of all) if (line === part[at]) at++;
  return at === part.length;
};

it("random edits of distinct lines: nothing is lost, doubled or reordered, and only a clash is a conflict", () => {
  const pick = random(1);
  const seen = { merged: 0, clash: 0, neighbours: 0 };
  for (let round = 0; round < 20000; round++) {
    const simple = round % 4 === 0; // only changed lines
    const base = Array.from({ length: 1 + pick(5) }, (_, i) => "base" + i);
    // For every line and side: what becomes of it. For every gap and side: what is added there.
    const edit = (side: string) => ({
      line: base.map((line, i) => [line, line, line, side + i, "same" + i, null][pick(simple ? 5 : 6)]!),
      gap: Array.from({ length: base.length + 1 }, (_, i) => [[], [], [], [], [], [side + "+" + i], ["same+" + i]][pick(simple ? 5 : 7)]!),
    });
    const a = edit("a"), b = edit("b");
    const text = (e: typeof a) => {
      const all = [...e.gap[0]!, ...base.flatMap((_, i) => [e.line[i] ?? [], e.gap[i + 1]!].flat())];
      return all.join("\n") + (all.length && pick(2) ? "\n" : "");
    };
    const local = text(a), remote = text(b), original = base.join("\n") + (pick(2) ? "\n" : "");
    const result = both(local, original, remote), where = JSON.stringify([local, original, remote, result]);

    const crlf = (text: string) => text.replaceAll("\n", "\r\n");
    expect(merged(crlf(local), crlf(original), crlf(remote)), where).toBe(result && crlf(result));

    const changed = (e: typeof a, i: number) => e.line[i] !== base[i];
    const onlyLines = [a, b].every(e => e.gap.every(g => !g.length) && e.line.every(line => line !== null));
    const clash = base.some((_, i) => changed(a, i) && changed(b, i) && a.line[i] !== b.line[i]);
    if (onlyLines) {
      // Changed lines only: a conflict exactly when both changed one line differently.
      expect(result === null, where).toBe(clash);
      if (base.some((_, i) => changed(a, i) && !changed(b, i) && i + 1 < base.length && changed(b, i + 1) && !changed(a, i + 1))) seen.neighbours++;
    }
    if (result === null) { seen.clash++; continue; }
    seen.merged++;
    const [x, o, y, r] = [split(local), split(original), split(remote), split(result)];
    // Exactly the lines that neither side removed, each once.
    const wanted = [...new Set([...x, ...y])].filter(line => !o.includes(line) || x.includes(line) && y.includes(line));
    expect([...r].sort(), where).toEqual(wanted.sort());
    // In the order each side has them.
    for (const side of [x, y]) expect(within(side.filter(line => r.includes(line)), r), where).toBe(true);
    // Different lines added between the same two lines are always a clash. Beside a removed line
    // an added one can't be told from a changed one.
    const kept = (i: number) => i < 0 || i >= base.length || !changed(a, i) && !changed(b, i);
    for (let i = 0; i <= base.length; i++) {
      const [p, q] = [a.gap[i]![0], b.gap[i]![0]];
      if (p && q && kept(i - 1) && kept(i)) expect(p, where).toBe(q);
    }
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(200);
});

it("random texts with repeated and blank lines: every line stays as often as both sides allow", () => {
  const pick = random(2);
  let count = 0;
  for (let round = 0; round < 20000; round++) {
    const line = () => ["", "x", "y", "z"][pick(4)]!;
    const base = Array.from({ length: 1 + pick(5) }, line);
    const edit = (own: string) => {
      const all = [...base];
      for (let n = 1 + pick(2); n; n--) all.splice(pick(all.length + 1), pick(2), ...[[], [own], [line()]][pick(3)]!);
      return all.join("\n");
    };
    const local = edit("mine"), remote = edit("theirs"), original = base.join("\n");
    const result = both(local, original, remote);
    if (result === null) continue;
    count++;
    const where = JSON.stringify([local, original, remote, result]);
    for (const word of ["x", "y", "z", "mine", "theirs"]) {
      const [a, o, b, r] = [local, original, remote, result].map(text => split(text).filter(l => l === word).length) as [number, number, number, number];
      // Both sides' additions and removals count, or the same one counts once.
      const low = Math.min(a, b, a + b - o), high = Math.max(a, b, a + b - o);
      expect(r, where).toBeGreaterThanOrEqual(low);
      expect(r, where).toBeLessThanOrEqual(high);
    }
  }
  expect(count).toBeGreaterThan(2000);
});
