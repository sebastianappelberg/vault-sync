import { expect, test } from "vitest";
import { bytes, file, Fixture } from "./engineFixture";

const mine = "mine\nmiddle\nend\n", incoming = "start\nmiddle\ntheirs\n", merged = "mine\nmiddle\ntheirs\n";

for (const boundary of ["intent", "written", "committed", "published"]) {
  test.each([null, "", "mine\nmid", "torn sectors", mine])(`F7 ${boundary} protects interrupted merge with %j`, async damaged => {
    const f = new Fixture();
    f.tablet();
    await f.seed("start\nmiddle\nend\n");
    f.local = [file("n.md", mine)];
    await f.setRemote("n.md", incoming);
    const save = f.ports.store.save;
    let started = false;
    f.ports.store.save = async state => {
      await save(state);
      if (state.pending?.kind === "local") {
        expect(state.pending.action.expected).toEqual(bytes(mine));
        expect(state.pending.action.bytes).toEqual(bytes(merged));
        started = true;
        if (boundary === "intent") throw new Error("stop");
      } else if (started && boundary === "committed") throw new Error("stop");
    };
    const replace = f.ports.vault.replace;
    f.ports.vault.replace = async (...args) => {
      const result = await replace(...args);
      if (boundary === "written") throw new Error("stop");
      return result;
    };
    if (boundary === "published") expect((await f.run()).status).toBe("synced");
    else await expect(f.run()).rejects.toThrow("stop");
    f.ports.store.save = save;
    f.ports.vault.replace = replace;
    // Once read back and recorded, only a power cut can still tear the write. That ends the run.
    if (boundary === "committed" || boundary === "published") f.restart();
    f.local = damaged === null ? [] : [file("n.md", damaged)];
    await f.setRemote("other.md", "concurrent");
    const head = f.remote.head;
    const result = await f.run();
    expect(result.status).toBe("approval");
    expect(result.approvals.flatMap(a => a.paths)).toEqual(["n.md"]);
    expect(f.remote.head).toBe(head);
    // The uncertain note stays as it is. The unrelated one syncs.
    expect(f.local).toEqual([...damaged === null ? [] : [file("n.md", damaged)], file("other.md", "concurrent")]);
    expect(f.state).toMatchObject({ backups: expect.arrayContaining([
      expect.objectContaining({ path: "n.md", bytes: bytes(mine) }),
      expect.objectContaining({ path: "n.md", bytes: bytes(merged) }),
    ]) });
  });
}

async function relocation() {
  const f = new Fixture();
  f.local = [{ kind: "folder", path: "X" }, file("X/n.md", "child")];
  await f.setRemote("X", "remote");
  return f;
}

test.each(["lost", "retry", "rejected", "normal"])("F8 relocation reports only confirmed publication %s", async mode => {
  const f = await relocation();
  const publish = f.ports.git.publish;
  const reports: string[] = [];
  const run = () => f.run({ onConflict: c => {
    expect(f.get(c.copy)).toBe("remote");
    expect(f.local.some(e => e.path === c.copy)).toBe(false);
    reports.push(c.copy);
  } });
  f.ports.git.publish = async id => {
    if (mode === "rejected") return false;
    if (mode !== "retry") await publish(id);
    if (mode !== "normal") throw new Error("uncertain");
    return true;
  };
  if (mode === "rejected") {
    expect((await run()).status).toBe("retry");
    expect(reports).toEqual([]);
    expect(f.state?.pending).toBeUndefined();
    return;
  }
  if (mode !== "normal") {
    await expect(run()).rejects.toThrow("uncertain");
    expect(reports).toEqual([]);
    if (mode === "lost") await f.setRemote("advance", "newer");
    f.ports.git.publish = publish;
  }
  await run();
  expect(reports).toEqual(["X (conflict 2026-01-02 remote)"]);
  expect(f.get(reports[0]!)).toBe("remote");
  expect(f.local).toContainEqual(file(reports[0]!, "remote"));
  await run();
  expect(reports).toHaveLength(1);
});

test("F8 uncertain push superseded without landing never shows its relocation", async () => {
  const f = await relocation();
  f.ports.git.publish = async () => { throw new Error("offline"); };
  await expect(f.run()).rejects.toThrow("offline");
  expect(f.state?.pending).toMatchObject({ reports: [{ path: "X", copy: expect.any(String) }] });
  await f.setRemote("X", null);
  await f.setRemote("X/n.md", "child");
  const notices: string[] = [];
  await f.run({ onConflict: c => { notices.push(c.copy); } });
  expect(notices).toEqual([]);
  expect(f.state?.pending).toBeUndefined();
});

test("F8 confirmed relocation is durable until the UI accepts the report", async () => {
  const f = await relocation();
  await expect(f.run({ onConflict: () => { throw new Error("UI stopped"); } })).rejects.toThrow("UI stopped");
  const expected = [{ path: "X", copy: "X (conflict 2026-01-02 remote)", publishedFirst: true }];
  expect(f.state?.reports).toEqual(expected);
  expect(f.state?.pending).toBeUndefined();
  expect((await f.run({ onConflict: () => {} })).conflicts).toEqual(expected);
  expect(f.state?.reports).toBeUndefined();
});

test("F7 approval is scoped to the intended, observed and remote versions", async () => {
  const f = new Fixture();
  f.tablet();
  await f.setRemote("n.md", "first");
  await f.run();
  f.restart();
  f.local = [file("n.md", "device")];
  const { approvals } = await f.run();
  expect(approvals[0]?.direction).toBe("rollback");
  f.local = [file("n.md", "different")];
  expect((await f.run({ approvals })).status).toBe("approval");
  f.local = [file("n.md", "device")];
  expect((await f.run({ approvals: approvals.map(a => ({ ...a, expected: "wrong" })) })).status).toBe("approval");
  await f.setRemote("n.md", "second");
  expect((await f.run({ approvals })).status).toBe("approval");
  expect(f.get("n.md")).toBe("second");
  expect(f.state?.backups?.map(b => new TextDecoder().decode(b.bytes))).toEqual(["first", "device", "different"]);
});
