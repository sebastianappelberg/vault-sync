import { runInNewContext } from "node:vm";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { checkDirectory, inspectProbe, macProbeScript, parseProbe, runMacProbe } from "../src/diagnostics/macProbe";

// Exercise the bundled program against simulated Darwin calls, including
// JXA's conversion of long results to strings. No native ABI claims here.
test.each(["complete", "birth", "birth-error", "occupied-error", "move", "occupied", "clone", "ordinary", "unmoved", "bridge", "producer"])("Mac probe stops at %s", fault => {
  const calls: string[] = [];
  const files = new Map<string, number>();
  const contents: string[] = [];
  const acl = {}, sec = {}, plain = {};
  let initialized = false;
  const errno = [0];
  const native = {
    __error: () => errno,
    fchdir: (fd: number) => fd === 3 ? 0 : -1,
    acl_from_text: (text: string) => text.endsWith(":::deny:write,append\n") ? acl : null,
    filesec_init: () => initialized ? plain : (initialized = true, sec),
    filesec_set_property: (security: object, key: number, ref: unknown[]) =>
      (security === sec || (security === plain && key === 4)) && ref[0] === (key === 4 ? 384 : acl) ? 0 : -1,
    openx_np(name: string, flags: number, security: object) {
      calls.push(name + "/" + flags);
      if (security !== (name === "ordinary" ? plain : sec)) return -1;
      if (flags !== 0xb02) {
        if (name === "ordinary") return 10;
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
      expect(fd).toBe(files.get(name === "ordinary-copy" ? "ordinary" : name === "unmoved-copy" ? "unmoved" : "moved"));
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
    Ref: () => [], $: native,
  });
  const report = parseProbe(result);
  expect(report.complete).toBe(fault === "complete");
  if (["clone", "ordinary", "unmoved", "bridge"].includes(fault)) {
    expect(result.split("|")).toEqual(["clone", "-1,17", fault === "clone" ? "-1,13" : fault === "bridge" ? "bridge" : "0,0",
      fault === "ordinary" ? "-1,45" : "0,0", fault === "unmoved" ? "-1,45" : "0,0"]);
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
  for (const [name, data] of Object.entries({ moved: "original!", stage: "decoy", fresh: "original", occupied: "keep",
      ordinary: "original", "ordinary-copy": "original", unmoved: "original", "unmoved-copy": "original" }))
    await fs.writeFile(join(root, name), data, { mode: 0o600 });
}

test.skipIf(process.platform === "win32")("inspection rejects ordinary writable sources without changing bytes", async () => {
  const root = await fs.mkdtemp(join(tmpdir(), "probe-test-"));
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
  const root = await fs.mkdtemp(join(tmpdir(), "probe-dir-"));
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


test.each(["complete", "complete|-1,17|-1,0|0,0|0,0", "complete|-1,13|0,0|0,0|0,0",
  "complete|-1,17|bridge|0,0|0,0", "complete|-1,17|0,0|0,0|0,0|extra"])("rejects incomplete or inconsistent response %s", output => {
  expect(parseProbe(output).complete).toBe(false);
});

test.skipIf(process.platform === "win32")("distinguishes a clone that exists but denies append", async () => {
  const { promises, constants } = await import("node:fs");
  const original = promises.open;
  const open = vi.spyOn(promises, "open");
  const root = await fs.mkdtemp(join(tmpdir(), "probe-access-"));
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
