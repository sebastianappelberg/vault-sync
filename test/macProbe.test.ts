import childProcess from "node:child_process";
import { promises as disk } from "node:fs";
import { runInNewContext } from "node:vm";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { checkDirectory, inspectProbe, measureSources, macProbeScript, parseProbe, runMacProbe } from "../src/diagnostics/macProbe";

// Exercise the bundled program against simulated Darwin calls, including
// JXA's conversion of long results to strings. No native ABI claims here.
test.each(["complete", "birth", "birth-error", "occupied-error", "move", "occupied", "clone", "ordinary", "unmoved", "bridge", "producer", "mode", "controls", "node"])("Mac probe stops at %s", fault => {
  const calls: string[] = [];
  const files = new Map<string, number>();
  const contents: string[] = ["", "", "", "", "original"];
  files.set("node", 4);
  const acl = {}, sec = {}, plain = {};
  let initialized = false;
  const errno = [0];
  const native = {
    __error: () => errno,
    fchdir: (fd: number) => fd === 3 ? 0 : -1,
    acl_from_text: (text: string) => text.endsWith(":::deny:write,append\n") ? acl : null,
    filesec_init: () => initialized ? plain : (initialized = true, sec),
    calloc: (n: number, size: number) => new Uint8Array(n * size),
    filesec_get_property: (_security: object, key: number, buffer: Uint8Array) => {
      if (key !== 4) return -1;
      buffer.set([128, fault === "mode" ? 0 : 1]);
      return 0;
    },
    filesec_set_property: (security: object, key: number, ref: unknown[]) =>
      (security === sec || (security === plain && key === 4)) && (key === 4 ? ref instanceof Uint8Array && ref[0] === 128 && ref[1] === 1 : key === 5 && ref[0] === acl) ? 0 : -1,
    openx_np(name: string, flags: number, security: object) {
      calls.push(name + "/" + flags);
      if (security !== (name === "ordinary" ? plain : sec)) return -1;
      if (flags !== 0xb02) {
        if (name === "ordinary" && fault !== "controls") return 10;
        if (name === "unmoved" && fault === "controls") return 11;
        errno[0] = fault === "birth-error" ? 2 : 13;
        return fault === "birth" ? 9 : -1;
      }
      if (files.has(name)) return -1;
      const fd = contents.push("") - 1;
      files.set(name, fd);
      return fd;
    },
    close: () => 0,
    fsync: () => 0,
    write(fd: number, value: string) {
      contents[fd] += value;
      return String(fault === "producer" ? 0 : value.length);
    },
    renamex_np(from: string, to: string, flags: number) {
      if (fault === "move" || flags !== 4) return -1;
      files.set(to, files.get(from)!);
      files.delete(from);
      return 0;
    },
    fclonefileat(fd: number, dir: number, name: string, flags: number) {
      expect(fd).toBe(files.get(name === "node-copy" ? "node" : name === "ordinary-copy" ? "ordinary" : name === "unmoved-copy" ? "unmoved" : "moved"));
      if (files.has(name)) {
        errno[0] = fault === "occupied-error" ? 13 : 17;
        return fault === "occupied" ? 0 : -1;
      }
      if (fault === "bridge" && name === "fresh") throw Error("bridge");
      if (dir !== 3 || flags !== 0 || (fault === "clone" && name === "fresh") || name === fault + "-copy") {
        errno[0] = name === "fresh" ? 13 : 45;
        return -1;
      }
      files.set(name, contents.push(contents[fd]!) - 1);
      return 0;
    },
  };
  const result = runInNewContext(macProbeScript + "\nrun()", {
    ObjC: { bindFunction(name: string) { if (!(name in native)) throw Error(); } },
    Ref: (type: string) => { expect(type).toBe("void **"); return []; }, $: native,
  });
  const report = parseProbe(result);
  expect(report.complete).toBe(fault === "complete");
  if (fault === "controls") {
    expect(result.split("|").slice(-2)).toEqual(["-1,13", "0,0"]);
  } else if (["node", "clone", "ordinary", "unmoved", "bridge"].includes(fault)) {
    expect(result.split("|")).toEqual(["clone", fault === "node" ? "-1,45" : "0,0", "-1,17", fault === "clone" ? "-1,13" : fault === "bridge" ? "bridge" : "0,0",
      fault === "ordinary" ? "-1,45" : "0,0", fault === "unmoved" ? "-1,45" : "0,0", "0,0", "-1,13"]);
    expect(report.text).toContain(fault === "clone" ? "EACCES" : fault === "bridge" ? "bridge failure" : "ENOTSUP");
  } else expect(result.split("|")[0]).toBe(fault.split("-")[0]);
  if (report.complete) {
    expect(calls.slice(1, 4)).toEqual(["stage/257", "stage/265", "stage/258"]);
    expect(contents[files.get("fresh")!]).toBe("original");
    expect(contents[files.get("moved")!]).toBe("original!");
    expect(contents[files.get("occupied")!]).toBe("keep");
    expect(contents[files.get("stage")!]).toBe("decoy");
  }
});

async function createFixture(root: string) {
  for (const [name, data] of Object.entries({ node: "original", "node-copy": "original", moved: "original!", stage: "decoy", fresh: "original", occupied: "keep",
      ordinary: "original", "ordinary-copy": "original", unmoved: "original", "unmoved-copy": "original" }))
    await fs.writeFile(join(root, name), data, { mode: 0o600 });
}

test.skipIf(process.platform === "win32")("inspection rejects ordinary writable sources without changing bytes", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "probe-test-"));
  try {
    await createFixture(root);
    expect(await inspectProbe(root)).toContain("accepted a second writer");
    expect(await fs.readFile(join(root, "moved"), "utf8")).toBe("original!");
    await fs.writeFile(join(root, "fresh"), "modified");
    expect(await inspectProbe(root)).toContain("Wrong bytes");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "darwin")("Mac diagnostic stays off other systems", async () => {
  expect(await runMacProbe()).toBe("Requires macOS.");
});

test.skipIf(process.platform === "win32")("directory checks reject a substituted folder or link", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "probe-dir-"));
  const dir = await fs.open(root, "r");
  try {
    await checkDirectory(root, dir);
    await fs.mkdir(join(root, "other"), 0o700);
    await expect(checkDirectory(join(root, "other"), dir)).rejects.toThrow("Unexpected");
    await fs.symlink(root, join(root, "link"));
    await expect(checkDirectory(join(root, "link"), dir)).rejects.toThrow("Unexpected");
  } finally {
    await dir.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});


const success = "complete|0,0|-1,17|0,0|0,0|0,0|0,0|-1,13";
test.each(["complete", success + "|extra", success.replace("-1,17", "-1,13"),
  success.replace("0,0", "bridge"), success.replace("0,0", "-1,13"),
  success.replace("-1,13", "0,0"), success.replace("-1,13", "-1,2"),
  success.replace("0,0|-1,13", "-1,13|-1,13")])("rejects incomplete or inconsistent response %s", output => {
  expect(parseProbe(output).complete).toBe(false);
});

test.skipIf(process.platform === "win32")("distinguishes a clone that exists but denies append", async () => {
  const { promises, constants } = await import("node:fs");
  const original = promises.open;
  const open = vi.spyOn(promises, "open");
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "probe-access-"));
  try {
    await createFixture(root);
    open.mockImplementation(async (path, flags) => {
      if (typeof flags === "number" && (flags & constants.O_WRONLY) &&
          (String(path).endsWith("/moved") || (flags & constants.O_APPEND)))
        throw Object.assign(Error(), { code: "EACCES" });
      return original(path, flags);
    });
    expect(await inspectProbe(root)).toContain("editability check failed for append (EACCES)");
  } finally {
    open.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("reports modes and independent access even with missing or inaccessible sources", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "probe-mode-"));
  try {
    await fs.writeFile(join(root, "ordinary"), "", { mode: 0 });
    await fs.writeFile(join(root, "unmoved"), "", { mode: 0o600 });
    await fs.symlink(join(root, "ordinary"), join(root, "stage"));
    const result = await measureSources(root);
    expect(result.passed).toBe(false);
    expect(result.text).toContain("ordinary mode 0000 write open");
    expect(result.text).toContain("unmoved mode 0600 write open allowed");
    expect(result.text).toContain("moved ENOENT");
    expect(result.text).toContain("unexpected file");
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform !== "darwin")("Mac inspection refuses a symlink in the directory path", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "probe-parent-"));
  try {
    await createFixture(root);
    await fs.symlink(root, join(root, "alias"));
    await expect(inspectProbe(join(root, "alias"))).rejects.toMatchObject({ code: "ELOOP" });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test.skipIf(process.platform === "win32")("parent passes live descriptors and measures sources after a failed clone", async () => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "probe-parent-"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const spawn = childProcess.spawn;
  // Keep the actual stdio mapping. A separate process verifies both descriptors
  // before returning a simulated JXA response with a failed protected clone.
  const child = `
    const fs = require("node:fs");
    const assert = require("node:assert/strict");
    const dir = fs.fstatSync(3);
    const baseline = fs.fstatSync(4);
    assert.ok(dir.isDirectory());
    assert.equal(dir.ino, fs.statSync(".").ino);
    assert.equal(baseline.ino, fs.statSync("node").ino);
    assert.equal(baseline.mode & 0o7777, 0o600);
    const bytes = Buffer.alloc(8);
    assert.equal(fs.readSync(4, bytes, 0, 8, 0), 8);
    assert.equal(bytes.toString(), "original");
    fs.writeFileSync("ordinary", "original", { flag: "wx", mode: 0o600 });
    fs.writeFileSync("moved", "original", { flag: "wx", mode: 0o400 });
    console.log("clone|0,0|-1,17|-1,13|0,0|0,0|0,0|-1,13");
  `;
  try {
    vi.spyOn(disk, "mkdtemp").mockResolvedValue(root);
    vi.spyOn(childProcess, "spawn").mockImplementation((_command, _args, options) =>
      spawn(process.execPath, ["-e", child], { ...options, cwd: root }));
    Object.defineProperty(process, "platform", { value: "darwin" });
    const report = await runMacProbe();
    expect(report).toContain("Stopped at clone.");
    expect(report).toContain("Node baseline fclonefileat · return 0");
    expect(report).toContain("moved protected fclonefileat · return -1, errno 13 EACCES");
    expect(report).toContain("node mode 0600 write open allowed");
    expect(report).toContain("ordinary mode 0600 write open allowed");
    expect(report).toContain("moved mode 0400");
    expect(report).toContain(root);
    expect(report).not.toContain("PASS");
  } finally {
    Object.defineProperty(process, "platform", platform);
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "darwin")("native Mac file creation probe passes on APFS", async () => {
  const report = await runMacProbe();
  expect(report, report).toMatch(/^PASS ·/);
}, 30000);
