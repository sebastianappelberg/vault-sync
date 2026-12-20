import childProcess from "node:child_process";
import { promises as disk } from "node:fs";
import { runInNewContext } from "node:vm";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { checkDirectory } from "../src/sync/macDirectory";
import { inspectProbe, measureSources, macProbeScript, parseProbe, runMacProbe } from "./macProbe";

interface DarwinFilesec {
  mode?: number;
  acl?: { rights: string };
}

interface DarwinVmOptions {
  fault?: string;
  brokenBeneath?: boolean;
  onAfterMkdirx?: (path: string, vm: DarwinVm) => void;
  onAfterOpenDir?: (path: string, vm: DarwinVm) => void;
  onAfterFchdir?: (path: string, vm: DarwinVm) => void;
  onBeforeClone?: (name: string, flags: number, vm: DarwinVm) => void;
  onBeforeCheckDir?: (path: string, vm: DarwinVm) => void;
}

interface DarwinVm {
  calls: string[];
  files: Map<string, number>;
  dirs: Set<string>;
  dirAcls: Map<string, string>;
  dirModes: Map<string, number>;
  symlinks: Map<string, string>;
  dirPaths: Map<number, string>;
  contents: string[];
  externalWrites: string[];
  writesAfterMove: string[];
  isMoved(): boolean;
  moveDir(from: string, to: string, opts?: { bypassAcl?: boolean }): { ok: boolean; errno: number };
  run(): string;
}

// Single simulated Darwin filesystem and native binding table shared across
// all VM tests in this file. Includes JXA "long"-to-string coercion.
function createDarwinVm(options: DarwinVmOptions = {}): DarwinVm {
  const fault = options.fault ?? "complete";
  const calls: string[] = [];
  const files = new Map<string, number>([["node", 4]]);
  const dirs = new Set<string>([""]);
  const dirAcls = new Map<string, string>();
  const dirModes = new Map<string, number>();
  const symlinks = new Map<string, string>();
  const dirPaths = new Map<number, string>([[3, ""]]);
  const fdAcls = new Map<number, string>();
  const contents: string[] = ["", "", "", "", "original"];
  const externalWrites: string[] = [];
  const writesAfterMove: string[] = [];
  const errno = [0];
  let cwdFd = 3;
  let moved = false;

  function recordWrite(desc: string) {
    if (moved) writesAfterMove.push(desc);
  }

  function resolveAt(dirfd: number, rel: string) {
    const base = dirPaths.get(dirfd);
    if (base === undefined) return { path: "", hasSymlink: false, escaped: true };
    const baseParts = base ? base.split("/") : [];
    const baseDepth = baseParts.length;
    const parts = baseParts.slice();
    const queue = rel.split("/");
    let hasSymlink = false;
    let escaped = false;
    for (let i = 0; i < queue.length; i++) {
      const part = queue[i]!;
      if (!part || part === ".") continue;
      if (part === "..") {
        if (parts.length <= baseDepth) escaped = true;
        if (parts.length > 0) parts.pop();
        continue;
      }
      const next = parts.concat(part).join("/");
      if (symlinks.has(next) && i < queue.length - 1) {
        hasSymlink = true;
        const target = symlinks.get(next)!;
        if (target.startsWith("/")) {
          if (baseDepth > 0) escaped = true;
          parts.length = 0;
        }
        queue.splice(i + 1, 0, ...target.split("/"));
      } else {
        parts.push(part);
      }
    }
    return { path: parts.join("/"), hasSymlink, escaped };
  }

  function moveDir(from: string, to: string, opts?: { bypassAcl?: boolean }) {
    if (!dirs.has(from)) return { ok: false, errno: 2 };
    if (!opts?.bypassAcl && dirAcls.get(from)?.includes("delete")) {
      return { ok: false, errno: 13 }; // EACCES
    }
    const toParts = to.split("/");
    for (let i = 1; i < toParts.length; i++) {
      dirs.add(toParts.slice(0, i).join("/"));
    }
    const prefix = from + "/";
    const remap = (p: string) => (p === from ? to : p.startsWith(prefix) ? to + p.slice(from.length) : null);

    const movedDirs: string[] = [];
    for (const d of Array.from(dirs)) {
      const next = remap(d);
      if (next !== null) { dirs.delete(d); movedDirs.push(next); }
    }
    for (const d of movedDirs) dirs.add(d);

    const movedAcls: [string, string][] = [];
    for (const [k, v] of Array.from(dirAcls.entries())) {
      const next = remap(k);
      if (next !== null) { dirAcls.delete(k); movedAcls.push([next, v]); }
    }
    for (const [k, v] of movedAcls) dirAcls.set(k, v);

    const movedModes: [string, number][] = [];
    for (const [k, v] of Array.from(dirModes.entries())) {
      const next = remap(k);
      if (next !== null) { dirModes.delete(k); movedModes.push([next, v]); }
    }
    for (const [k, v] of movedModes) dirModes.set(k, v);

    const movedFiles: [string, number][] = [];
    for (const [k, v] of Array.from(files.entries())) {
      const next = remap(k);
      if (next !== null) { files.delete(k); movedFiles.push([next, v]); }
    }
    for (const [k, v] of movedFiles) files.set(k, v);

    const movedLinks: [string, string][] = [];
    for (const [k, v] of Array.from(symlinks.entries())) {
      const next = remap(k);
      if (next !== null) { symlinks.delete(k); movedLinks.push([next, v]); }
    }
    for (const [k, v] of movedLinks) symlinks.set(k, v);

    for (const [fd, p] of Array.from(dirPaths.entries())) {
      const next = remap(p);
      if (next !== null) dirPaths.set(fd, next);
    }
    moved = true;
    writesAfterMove.length = 0;
    return { ok: true, errno: 0 };
  }

  let vm!: DarwinVm;

  const native = {
    __error: () => errno,
    fchdir(fd: number) {
      if (!dirPaths.has(fd)) return -1;
      cwdFd = fd;
      options.onAfterFchdir?.(dirPaths.get(fd)!, vm);
      return 0;
    },
    acl_from_text(text: string) {
      const match = /^!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:::deny:([a-z,]+)\n$/.exec(text);
      return match ? { rights: match[1]! } : null;
    },
    acl_get_fd(fd: number) {
      const p = dirPaths.get(fd);
      if (p === "box" && fault === "box-acl-missing") return null;
      if (p === "box" && fault === "box-acl-wrong") return { rights: "write" };
      const rights = fdAcls.get(fd);
      return rights ? { rights } : null;
    },
    acl_copy_ext(out: Uint8Array, aclObj: { rights: string }, size: number) {
      if (!aclObj || typeof aclObj.rights !== "string") return "-1";
      const bytes = Buffer.from(aclObj.rights, "utf8");
      if (bytes.length > size) return "-1";
      out.set(bytes);
      return String(bytes.length);
    },
    filesec_init: (): DarwinFilesec => ({}),
    calloc: (n: number, size: number) => new Uint8Array(n * size),
    filesec_get_property(security: DarwinFilesec, key: number, buffer: Uint8Array) {
      if (key !== 4 || security.mode === undefined) return -1;
      buffer.set([security.mode & 0xff, fault === "mode" ? 0 : (security.mode >> 8) & 0xff]);
      return 0;
    },
    filesec_set_property(security: DarwinFilesec, key: number, ref: unknown[]) {
      if (key === 4) {
        if (!(ref instanceof Uint8Array) || ref.length < 2) return -1;
        const mode = ref[0]! | (ref[1]! << 8);
        if (mode !== 0o600 && mode !== 0o700) return -1;
        security.mode = mode;
        return 0;
      }
      if (key === 5) {
        const aclObj = ref[0] as { rights?: string } | undefined;
        if (!aclObj || typeof aclObj.rights !== "string") return -1;
        if (!["write,append", "write,append,delete", "delete"].includes(aclObj.rights)) return -1;
        security.acl = { rights: aclObj.rights };
        return 0;
      }
      return -1;
    },
    openx_np(name: string, flags: number, security: DarwinFilesec) {
      calls.push(name + "/" + flags);
      if ((flags & 0x20000000) !== 0 && (flags & 0x100) !== 0) {
        errno[0] = 22;
        return -1;
      }
      const resolved = resolveAt(cwdFd, name);
      if (flags === 0x20100000) {
        if (resolved.hasSymlink || symlinks.has(resolved.path)) {
          errno[0] = 62;
          return -1;
        }
        if (dirs.has(resolved.path)) {
          const fd = contents.push("") - 1;
          dirPaths.set(fd, resolved.path);
          const dirAcl = dirAcls.get(resolved.path);
          if (dirAcl) fdAcls.set(fd, dirAcl);
          options.onAfterOpenDir?.(resolved.path, vm);
          return fd;
        }
        if (resolved.path === "sub" && dirs.has("Sub")) {
          if (fault === "getpath-sensitive") {
            errno[0] = 2;
            return -1;
          }
          const fd = contents.push("") - 1;
          dirPaths.set(fd, "Sub");
          options.onAfterOpenDir?.("Sub", vm);
          return fd;
        }
        errno[0] = 2;
        return -1;
      }
      const isCreateIn = flags === 0x20000a02;
      if (isCreateIn) {
        if (name.includes("/") || resolved.hasSymlink || symlinks.has(resolved.path)) {
          externalWrites.push(name);
          errno[0] = 62;
          return -1;
        }
        if (security.mode !== 0o600 || security.acl) return -1;
        if (files.has(resolved.path)) { errno[0] = 17; return -1; }
        const fd = contents.push("") - 1;
        files.set(resolved.path, fd);
        recordWrite("createIn:" + resolved.path);
        return fd;
      }
      const expectedAcl = name === "stage-del" ? "write,append,delete"
        : name === "ordinary" ? undefined : "write,append";
      if (security.mode !== 0o600 || security.acl?.rights !== expectedAcl) return -1;
      if (flags !== 0xb02 && flags !== 0xb0a) {
        if (name === "ordinary" && fault !== "controls") return 10;
        if (name === "unmoved" && fault === "controls") return 11;
        errno[0] = fault === "birth-error" ? 2 : 13;
        return fault === "birth" ? 9 : -1;
      }
      if (files.has(name)) { errno[0] = 17; return -1; }
      const fd = contents.push("") - 1;
      files.set(name, fd);
      if (security.acl?.rights) fdAcls.set(fd, security.acl.rights);
      recordWrite("create:" + name);
      return fd;
    },
    close: () => 0,
    fsync: () => 0,
    write(fd: number, value: string) {
      contents[fd] += value;
      recordWrite("write:" + fd);
      return String(fault === "producer" ? 0 : value.length);
    },
    mkdirat(dirfd: number, name: string, mode: number) {
      if (mode !== 0o700) return -1;
      const base = dirPaths.get(dirfd);
      if (base === undefined) return -1;
      const full = base ? base + "/" + name : name;
      dirs.add(full);
      dirModes.set(full, mode);
      recordWrite("mkdirat:" + full);
      return 0;
    },
    mkdirx_np(name: string, security: DarwinFilesec) {
      if (name.includes("/") || security.mode !== 0o700 || security.acl?.rights !== "delete") return -1;
      const base = dirPaths.get(cwdFd);
      if (base === undefined) return -1;
      const full = base ? base + "/" + name : name;
      if (dirs.has(full) || files.has(full) || symlinks.has(full)) {
        errno[0] = 17;
        return -1;
      }
      dirs.add(full);
      dirModes.set(full, security.mode);
      dirAcls.set(full, security.acl.rights);
      recordWrite("mkdirx_np:" + full);
      options.onAfterMkdirx?.(full, vm);
      return 0;
    },
    symlinkat(target: string, dirfd: number, name: string) {
      const base = dirPaths.get(dirfd);
      if (base === undefined) return -1;
      const link = base ? base + "/" + name : name;
      symlinks.set(link, target);
      recordWrite("symlinkat:" + link);
      return 0;
    },
    fchflags(_fd: number, flags: number) {
      if (flags !== 0 && flags !== 4) return -1;
      recordWrite("fchflags:" + _fd);
      return 0;
    },
    ftruncate(fd: number, length: number) {
      if (fault === "stagedel-trunc") {
        errno[0] = 13;
        return -1;
      }
      contents[fd] = contents[fd]!.slice(0, length);
      recordWrite("ftruncate:" + fd);
      return 0;
    },
    __fcntl(fd: number, cmd: number, buf: Uint8Array) {
      if (cmd !== 50) return -1;
      const initialPath = dirPaths.get(fd);
      if (initialPath === undefined) {
        errno[0] = 9;
        return -1;
      }
      options.onBeforeCheckDir?.(initialPath, vm);
      const p = dirPaths.get(fd);
      if (p === undefined) {
        errno[0] = 9;
        return -1;
      }
      if (fault === "box-getpath-fail" && p === "box") {
        errno[0] = 22;
        return -1;
      }
      if (fault === "getpath-fail" && p === "Sub") {
        errno[0] = 22;
        return -1;
      }
      const suffix = p ? "/" + (fault === "getpath-case" && p === "Sub" ? p.toLowerCase() : p) : "";
      const full = "/private/tmp/probe" + suffix;
      buf.fill(0);
      for (let i = 0; i < full.length; i++) buf[i] = full.charCodeAt(i);
      return 0;
    },
    renamex_np(from: string, to: string, flags: number) {
      if (fault === "move" || flags !== 4) return -1;
      files.set(to, files.get(from)!);
      files.delete(from);
      recordWrite("renamex_np:" + to);
      return 0;
    },
    renameatx_np(fromfd: number, from: string, tofd: number, to: string, flags: number) {
      const src = resolveAt(fromfd, from);
      const dst = resolveAt(tofd, to);
      if (flags === 0x12) {
        if (src.hasSymlink || dst.hasSymlink) {
          if (fault === "rename-sym-swap") return 0;
          errno[0] = 62;
          return -1;
        }
        if (fault === "rename-swap") {
          errno[0] = 22;
          return -1;
        }
        const a = files.get(src.path)!;
        const b = files.get(dst.path)!;
        files.set(src.path, b);
        files.set(dst.path, a);
        recordWrite("renameatx_swap:" + dst.path);
        return 0;
      }
      if (flags === 0x14) {
        if (src.hasSymlink || dst.hasSymlink) {
          if (fault === "rename-sym-excl") return 0;
          errno[0] = 62;
          return -1;
        }
        if (files.has(dst.path)) {
          if (fault === "rename-occupied") return 0;
          errno[0] = 17;
          return -1;
        }
        if (fault === "rename-excl") {
          errno[0] = 13;
          return -1;
        }
        files.set(dst.path, files.get(src.path)!);
        files.delete(src.path);
        recordWrite("renameatx_excl:" + dst.path);
        return 0;
      }
      errno[0] = 22;
      return -1;
    },
    fclonefileat(fd: number, dir: number, name: string, flags: number) {
      options.onBeforeClone?.(name, flags, vm);
      if (flags === 0) {
        const expectedSrc = name === "node-copy" ? "node"
          : name === "ordinary-copy" ? "ordinary"
            : name === "unmoved-copy" ? "unmoved"
              : name === "stage-del-copy" ? "stage-del"
                : "moved";
        expect(fd).toBe(files.get(expectedSrc));
        if (files.has(name)) {
          errno[0] = fault === "occupied-error" ? 13 : 17;
          return fault === "occupied" ? 0 : -1;
        }
        if (fault === "bridge" && name === "fresh") throw Error("bridge");
        if (fault === "stagedel-clone" && name === "stage-del-copy") {
          errno[0] = 13;
          return -1;
        }
        if (dir !== 3 || (fault === "clone" && name === "fresh") || name === fault + "-copy") {
          errno[0] = name === "fresh" ? 13 : 45;
          return -1;
        }
        files.set(name, contents.push(contents[fd]!) - 1);
        recordWrite("fclonefileat:" + name);
        return 0;
      }
      const dst = resolveAt(dir, name);
      if (flags === 0x0008) {
        if (fault === "macos13-einval") {
          errno[0] = 22;
          return -1;
        }
        if (name === "sub/nofollow" && fault === "nofollow-real") {
          errno[0] = 22;
          return -1;
        }
        if (dst.hasSymlink) {
          if (fault === "nofollow-sym") return 0;
          errno[0] = 62;
          return -1;
        }
        if (name === "../." && fault === "nofollow-escape-ok") return 0;
        if (name === "../." && fault === "nofollow-escape-eio") {
          errno[0] = 5;
          return -1;
        }
        if (dirs.has(dst.path) || files.has(dst.path)) {
          errno[0] = 17;
          return -1;
        }
        files.set(dst.path, contents.push(contents[fd]!) - 1);
        recordWrite("fclonefileat:" + dst.path);
        return 0;
      }
      if (flags === 0x0010) {
        if (fault === "beneath-unsupported" || fault === "macos13-einval" || fault === "beneath-einval") {
          errno[0] = 22;
          return -1;
        }
        if (dst.escaped || name.startsWith("../")) {
          if (options.brokenBeneath) {
            errno[0] = 17;
            return -1;
          }
          if (name === "sym-out/." && fault === "beneath-sym-escape") {
            errno[0] = 17;
            return -1;
          }
          if (name === "sym-out/." && fault === "beneath-sym-enospc") {
            errno[0] = 28;
            return -1;
          }
          if (name === "../." && fault === "beneath-escape") {
            errno[0] = 17;
            return -1;
          }
          if (name === "../." && fault === "beneath-escape-eio") {
            errno[0] = 5;
            return -1;
          }
          errno[0] = 107; // ENOTCAPABLE
          return -1;
        }
        if (dirs.has(dst.path) || files.has(dst.path)) {
          errno[0] = 17;
          return -1;
        }
        files.set(dst.path, contents.push(contents[fd]!) - 1);
        recordWrite("fclonefileat:" + dst.path);
        return 0;
      }
      if (flags === 0x0018) {
        if (fault === "macos13-einval" || fault === "beneath-einval") {
          errno[0] = 22;
          return -1;
        }
        if (name === "sub/both" && fault === "both-real") {
          errno[0] = 22;
          return -1;
        }
        if (dst.hasSymlink) {
          if (fault === "both-sym") return 0;
          errno[0] = 62;
          return -1;
        }
        if (dst.escaped || name.startsWith("../")) {
          if (options.brokenBeneath) {
            errno[0] = 17;
            return -1;
          }
          if (name === "../." && fault === "both-escape") {
            errno[0] = 17;
            return -1;
          }
          errno[0] = 107; // ENOTCAPABLE
          return -1;
        }
        if (dirs.has(dst.path) || files.has(dst.path)) {
          errno[0] = 17;
          return -1;
        }
        files.set(dst.path, contents.push(contents[fd]!) - 1);
        recordWrite("fclonefileat:" + dst.path);
        return 0;
      }
      errno[0] = 22;
      return -1;
    },
  };

  vm = {
    calls, files, dirs, dirAcls, dirModes, symlinks, dirPaths, contents, externalWrites, writesAfterMove,
    isMoved: () => moved,
    moveDir,
    run: () => runInNewContext(macProbeScript + "\nrun()", {
      ObjC: { bindFunction(name: string) { if (!(name in native)) throw Error("missing " + name); } },
      Ref: (type: string) => { expect(type).toBe("void **"); return []; },
      $: native,
    }),
  };
  return vm;
}

// Exercise the bundled program against simulated Darwin calls, including
// JXA's conversion of long results to strings. No native ABI claims here.
test.each([
  "complete", "birth", "birth-error", "occupied-error", "move", "occupied", "clone", "ordinary", "unmoved",
  "bridge", "producer", "mode", "controls", "node",
  "box-acl-missing", "box-acl-wrong", "box-getpath-fail",
  "nofollow-real", "nofollow-sym", "nofollow-escape-ok", "nofollow-escape-eio",
  "beneath-unsupported", "beneath-sym-escape", "beneath-sym-enospc", "beneath-escape", "beneath-escape-eio",
  "both-real", "both-sym", "both-escape",
  "macos13-einval", "beneath-einval",
  "getpath-fail", "getpath-case", "getpath-sensitive",
  "stagedel-clone", "stagedel-trunc",
  "rename-swap", "rename-excl", "rename-occupied", "rename-sym-excl", "rename-sym-swap",
])("Mac probe stops at %s", fault => {
  const vm = createDarwinVm({ fault });
  const result = vm.run();
  const report = parseProbe(result);
  const shouldPass = fault === "complete" || fault === "getpath-sensitive" || fault === "macos13-einval" || fault === "beneath-einval";
  expect(report.complete, result).toBe(shouldPass);
  if (fault === "controls") {
    expect(result.split("|").slice(-2)).toEqual(["-1,13", "0,0"]);
  } else if (["node", "clone", "ordinary", "unmoved", "bridge"].includes(fault)) {
    expect(result.split("|")).toEqual(["clone", fault === "node" ? "-1,45" : "0,0", "-1,17", fault === "clone" ? "-1,13" : fault === "bridge" ? "bridge" : "0,0",
      fault === "ordinary" ? "-1,45" : "0,0", fault === "unmoved" ? "-1,45" : "0,0", "0,0", "-1,13"]);
    expect(report.text).toContain(fault === "clone" ? "EACCES" : fault === "bridge" ? "bridge failure" : "ENOTSUP");
  } else if (["box-acl-missing", "box-acl-wrong", "box-getpath-fail"].includes(fault)) {
    expect(result.split("|")[0]).toBe("cloneflags");
  } else if (["nofollow-real", "nofollow-sym", "nofollow-escape-ok", "nofollow-escape-eio",
    "beneath-unsupported", "beneath-sym-escape", "beneath-sym-enospc",
    "beneath-escape", "beneath-escape-eio",
    "both-real", "both-sym", "both-escape", "getpath-fail", "getpath-case",
    "stagedel-clone", "stagedel-trunc", "rename-swap", "rename-excl", "rename-occupied",
    "rename-sym-excl", "rename-sym-swap"].includes(fault)) {
    expect(result.split("|")[0]).toBe("capabilities");
    if (fault === "beneath-unsupported") {
      expect(report.text).toContain("EINVAL");
      expect(report.text).toContain("unsupported");
    }
  } else if (shouldPass) {
    expect(result.split("|")[0]).toBe("complete");
  } else {
    expect(result.split("|")[0]).toBe(fault.split("-")[0]);
  }
  if (report.complete) {
    expect(vm.calls.slice(1, 4)).toEqual(["stage/257", "stage/265", "stage/258"]);
    expect(vm.calls).toContain("swap-live/" + 0x20000a02);
    expect(vm.dirAcls.get("box")).toBe("delete");
    expect(vm.dirAcls.get("box/sub")).toBe("delete");
    expect(vm.dirAcls.get("quarantine")).toBe("delete");
    expect(vm.dirModes.get("box")).toBe(0o700);
    expect(vm.dirModes.get("box/sub")).toBe(0o700);
    expect(vm.dirModes.get("quarantine")).toBe(0o700);
    expect(vm.contents[vm.files.get("fresh")!]).toBe("original");
    expect(vm.contents[vm.files.get("moved")!]).toBe("original!");
    expect(vm.contents[vm.files.get("occupied")!]).toBe("keep");
    expect(vm.contents[vm.files.get("stage")!]).toBe("decoy");
    expect(vm.contents[vm.files.get("stage-del")!]).toBe("");
    expect(vm.contents[vm.files.get("stage-del-copy")!]).toBe("original");
    if (fault === "macos13-einval") {
      expect(report.cloneFlags).toEqual({ nofollowAny: false, resolveBeneath: false, both: false });
      expect(report.text).toContain("unsupported; macOS 15+");
      expect(vm.files.has("box/sub/nofollow")).toBe(false);
      expect(vm.files.has("box/sub/beneath")).toBe(false);
      expect(vm.files.has("box/sub/both")).toBe(false);
    } else if (fault === "beneath-einval") {
      expect(report.cloneFlags).toEqual({ nofollowAny: true, resolveBeneath: false, both: false });
      expect(vm.contents[vm.files.get("box/sub/nofollow")!]).toBe("original");
      expect(vm.files.has("box/sub/beneath")).toBe(false);
      expect(vm.files.has("box/sub/both")).toBe(false);
    } else {
      expect(report.cloneFlags).toEqual({ nofollowAny: true, resolveBeneath: true, both: true });
      expect(vm.contents[vm.files.get("box/sub/nofollow")!]).toBe("original");
      expect(vm.contents[vm.files.get("box/sub/beneath")!]).toBe("original");
      expect(vm.contents[vm.files.get("box/sub/both")!]).toBe("original");
    }
    expect(vm.contents[vm.files.get("swap-live")!]).toBe("new-live");
    expect(vm.contents[vm.files.get("quarantine/swapped")!]).toBe("old-live");
    expect(vm.contents[vm.files.get("quarantine/moved-q")!]).toBe("displaced");
    expect(vm.files.has("excl-src")).toBe(false);
    expect(vm.contents[vm.files.get("excl-src2")!]).toBe("other");
    expect(vm.contents[vm.files.get("sym-src")!]).toBe("sym-test");
    expect(vm.contents[vm.files.get("box/sub/swap-target")!]).toBe("keep-sub");
  }
});

test.each(["before-pin-sub", "before-pin-quarantine", "after-pin-sub", "after-pin-quarantine"])(
  "F3 nested fixture creation stays pinned and rejects symlinked directories (%s)",
  scenario => {
    const vm = createDarwinVm({
      onAfterMkdirx(path, state) {
        if (scenario === "before-pin-sub" && path === "box/sub") {
          state.dirs.delete(path);
          state.symlinks.set(path, "/outside");
        } else if (scenario === "before-pin-quarantine" && path === "quarantine") {
          state.dirs.delete(path);
          state.symlinks.set(path, "/outside");
        }
      },
      onAfterOpenDir(path, state) {
        if (scenario === "after-pin-sub" && path === "box/sub") state.symlinks.set("box/sub", "/outside");
        if (scenario === "after-pin-quarantine" && path === "quarantine") state.symlinks.set("quarantine", "/outside");
      },
    });
    const result = vm.run();
    expect(vm.externalWrites).toEqual([]);
    if (scenario === "before-pin-sub") {
      expect(result.split("|")[0]).toBe("cloneflags");
    } else if (scenario === "before-pin-quarantine") {
      expect(result.split("|")[0]).toBe("renameatx");
    } else if (scenario === "after-pin-sub") {
      // box/sub was replaced by a symlink after pinning subfd: CLONE_NOFOLLOW_ANY fails closed on sub/*,
      // while createIn(subfd, "box/sub", "swap-target", ...) writes strictly into the pinned fd (never through the symlink).
      expect(result.split("|")[0]).toBe("capabilities");
      expect(result.split("|").slice(8, 18)).toContain("-1,62");
      expect(Array.from(vm.files.keys()).filter(k => k.includes("outside"))).toEqual([]);
      expect(vm.contents[vm.files.get("box/sub/swap-target")!]).toBe("keep-sub");
    } else {
      // After pinning the real quarantine fd, writes went strictly into the pinned fd (not the symlink).
      expect(parseProbe(result).complete, result).toBe(true);
      expect(vm.contents[vm.files.get("quarantine/swapped")!]).toBe("old-live");
    }
  },
);

test.each([
  "ordinary-rename-denied",
  "bypass-before-cloneflags",
  "bypass-before-r9-enforced",
  "bypass-before-r9-broken",
  "bypass-box-on-sub-open",
  "bypass-box-on-quarantine-open",
  "bypass-quarantine-on-fchdir",
  "bypass-box-on-fchdir-sub",
  "bypass-box-on-fchdir-stagedel",
  "bypass-before-renameatx-box",
  "bypass-before-renameatx-quarantine",
])(
  "F8 protected directories refuse ordinary rename and F_GETPATH aborts with zero writes after a simulated move (%s)",
  scenario => {
    const deniedResults: { ok: boolean; errno: number }[] = [];
    const vm = createDarwinVm({
      brokenBeneath: scenario === "bypass-before-r9-broken",
      onAfterOpenDir(path, state) {
        if (scenario === "ordinary-rename-denied" && (path === "box" || path === "box/sub" || path === "quarantine")) {
          deniedResults.push(state.moveDir(path, "outside/" + path));
        }
        if (scenario === "bypass-before-cloneflags" && path === "box") {
          expect(state.moveDir("box", "outside/box", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
        if (scenario === "bypass-box-on-sub-open" && path === "Sub") {
          expect(state.moveDir("box", "outside/box", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
        if (scenario === "bypass-box-on-quarantine-open" && path === "quarantine") {
          expect(state.moveDir("box", "outside/box", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
        if (scenario === "bypass-before-renameatx-quarantine" && path === "quarantine") {
          expect(state.moveDir("quarantine", "outside/quarantine", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
      },
      onAfterFchdir(path, state) {
        if (scenario === "bypass-quarantine-on-fchdir" && path === "quarantine") {
          expect(state.moveDir("quarantine", "outside/quarantine", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
        if (scenario === "bypass-box-on-fchdir-sub" && path === "box") {
          expect(state.moveDir("box", "outside/box", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
        if (scenario === "bypass-box-on-fchdir-stagedel" && path === "" && state.dirs.has("Sub") && !state.files.has("stage-del") && !state.isMoved()) {
          expect(state.moveDir("box", "outside/box", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
      },
      onBeforeClone(name, flags, state) {
        if ((scenario === "bypass-before-r9-enforced" || scenario === "bypass-before-r9-broken") && flags === 0x0008 && name === "../.") {
          expect(state.moveDir("box", "outside/box", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
      },
      onBeforeCheckDir(dirPath, state) {
        if (scenario === "bypass-before-renameatx-box" && dirPath === "box/sub" && state.files.has("sym-src") && !state.isMoved()) {
          expect(state.moveDir("box", "outside/box", { bypassAcl: true })).toEqual({ ok: true, errno: 0 });
        }
      },
    });
    const result = vm.run();
    const outsideFiles = Array.from(vm.files.keys()).filter(k => k === "outside" || k.startsWith("outside/"));
    if (scenario === "ordinary-rename-denied") {
      expect(deniedResults).toEqual([
        { ok: false, errno: 13 },
        { ok: false, errno: 13 },
        { ok: false, errno: 13 },
      ]);
      expect(outsideFiles).toEqual([]);
      expect(parseProbe(result).complete, result).toBe(true);
      return;
    }
    expect(vm.isMoved()).toBe(true);
    expect(vm.writesAfterMove).toEqual([]);
    expect(parseProbe(result).complete, result).toBe(false);
    if (scenario === "bypass-before-cloneflags") {
      expect(result.split("|")[0]).toBe("cloneflags");
      expect(outsideFiles).toEqual([]);
    } else if (scenario === "bypass-before-renameatx-quarantine") {
      expect(result.split("|")[0]).toBe("renameatx");
      expect(outsideFiles).toEqual([]);
    } else if (scenario === "bypass-quarantine-on-fchdir") {
      expect(result.split("|")[0]).toBe("renameatx");
      expect(vm.files.has("outside/quarantine/swapped")).toBe(false);
      expect(outsideFiles).toEqual([]);
    } else if (scenario === "bypass-box-on-fchdir-sub") {
      expect(result.split("|")[0]).toBe("cloneflags");
      expect(vm.dirs.has("outside/box/sub")).toBe(false);
      expect(outsideFiles).toEqual([]);
    } else if (scenario === "bypass-box-on-fchdir-stagedel") {
      expect(result.split("|")[0]).toBe("stagedel");
      expect(vm.files.has("stage-del")).toBe(false);
      expect(vm.files.has("stage-del-copy")).toBe(false);
      expect([...outsideFiles].sort()).toEqual([
        "outside/box/sub/beneath",
        "outside/box/sub/beneath-sym",
        "outside/box/sub/both",
        "outside/box/sub/nofollow",
      ]);
    } else if (scenario === "bypass-box-on-sub-open") {
      expect(result.split("|")[0]).toBe("stagedel");
      expect(vm.files.has("stage-del")).toBe(false);
      expect(vm.files.has("stage-del-copy")).toBe(false);
    } else if (scenario === "bypass-box-on-quarantine-open") {
      expect(result.split("|")[0]).toBe("renameatx");
      expect(vm.files.has("swap-live")).toBe(false);
      expect(vm.files.has("quarantine/swapped")).toBe(false);
      expect(vm.files.has("excl-src")).toBe(false);
      expect(vm.files.has("excl-src2")).toBe(false);
      expect(vm.files.has("sym-src")).toBe(false);
      expect(vm.files.has("outside/box/sub/swap-target")).toBe(false);
    } else if (scenario === "bypass-before-r9-enforced" || scenario === "bypass-before-r9-broken") {
      expect(result.split("|")[0]).toBe("cloneflags");
      // Only r7's pre-move clone moved with box; zero new files were created anywhere in outside/ after the move.
      expect(vm.files.has("outside")).toBe(false);
      expect(outsideFiles).toEqual(["outside/box/sub/nofollow"]);
    } else {
      expect(result.split("|")[0]).toBe("renameatx");
      expect(vm.files.has("outside/box/sub/swap-target")).toBe(false);
    }
  },
);

async function createFixture(root: string) {
  await fs.mkdir(join(root, "box/sub"), { recursive: true, mode: 0o700 });
  await fs.mkdir(join(root, "Sub"), { recursive: true, mode: 0o700 });
  await fs.mkdir(join(root, "quarantine"), { recursive: true, mode: 0o700 });
  for (const [name, data] of Object.entries({
    node: "original", "node-copy": "original", moved: "original!", stage: "decoy", fresh: "original", occupied: "keep",
    ordinary: "original", "ordinary-copy": "original", unmoved: "original", "unmoved-copy": "original",
    "box/sub/nofollow": "original", "box/sub/beneath": "original", "box/sub/both": "original",
    "stage-del": "", "stage-del-copy": "original",
    "swap-live": "new-live", "quarantine/swapped": "old-live",
    "quarantine/moved-q": "displaced", "excl-src2": "other",
    "sym-src": "sym-test", "box/sub/swap-target": "keep-sub",
  }))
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


// indices: 0..6 original | 7..16 clone flags | 17 F_GETPATH | 18..19 stage-del | 20..24 renameatx_np
// (+1 offset in successFields because index 0 is status)
const successFields = [
  "complete",
  "0,0", "-1,17", "0,0", "0,0", "0,0", "0,0", "-1,13",
  "0,0", "-1,62", "-1,17",
  "0,0", "0,0", "-1,107", "-1,107",
  "0,0", "-1,62", "-1,107",
  "0,0",
  "0,0", "0,0",
  "0,0", "0,0", "-1,17", "-1,62", "-1,62",
];
const success = successFields.join("|");
function replaceField(index: number, value: string) {
  const copy = successFields.slice();
  copy[index] = value;
  return copy.join("|");
}
test.each([
  "complete",
  success + "|extra",
  successFields.slice(0, -1).join("|"),
  success.replace("-1,17", "-1,13"),
  success.replace("0,0", "bridge"),
  success.replace("0,0", "-1,13"),
  success.replace("-1,13", "0,0"),
  success.replace("-1,13", "-1,2"),
  success.replace("0,0|-1,13", "-1,13|-1,13"),
  replaceField(8, "-1,22"),   // nofollow-any real subdir must succeed
  replaceField(9, "0,0"),     // nofollow-any internal symlink must be ELOOP
  replaceField(10, "bridge"), // nofollow-any .. escape bridge failure
  replaceField(10, "0,0"),    // nofollow-any ../. must never report creation success
  replaceField(10, "-1,22"),  // nofollow-any .. escape EINVAL rejected
  replaceField(10, "-1,5"),   // nofollow-any .. escape EIO rejected
  replaceField(10, "-1,28"),  // nofollow-any .. escape ENOSPC rejected
  replaceField(10, "-1,0"),   // nofollow-any .. escape zero errno rejected
  replaceField(10, "1,0"),    // nofollow-any .. escape invalid return code rejected
  replaceField(11, "-1,22"),  // resolve-beneath real subdir must succeed (EINVAL rejected)
  replaceField(11, "-1,45"),  // resolve-beneath real subdir must succeed (ENOTSUP rejected)
  replaceField(12, "bridge"), // resolve-beneath internal symlink bridge failure
  replaceField(12, "-1,5"),   // resolve-beneath internal symlink EIO rejected
  replaceField(12, "-1,22"),  // resolve-beneath internal symlink EINVAL rejected
  replaceField(12, "1,0"),    // resolve-beneath internal symlink invalid return code rejected
  replaceField(13, "0,0"),    // resolve-beneath escaping symlink must fail
  replaceField(13, "-1,0"),   // resolve-beneath escaping symlink zero errno is not containment
  replaceField(13, "-1,1"),   // resolve-beneath escaping symlink EPERM is not containment
  replaceField(13, "-1,5"),   // resolve-beneath escaping symlink EIO is not containment
  replaceField(13, "-1,12"),  // resolve-beneath escaping symlink ENOMEM is not containment
  replaceField(13, "-1,17"),  // resolve-beneath escaping symlink EEXIST is not containment
  replaceField(13, "-1,21"),  // resolve-beneath escaping symlink EISDIR is not containment
  replaceField(13, "-1,22"),  // resolve-beneath escaping symlink EINVAL is not containment
  replaceField(13, "-1,28"),  // resolve-beneath escaping symlink ENOSPC is not containment
  replaceField(13, "-1,45"),  // resolve-beneath escaping symlink ENOTSUP is not containment
  replaceField(14, "0,0"),    // resolve-beneath .. escape must fail
  replaceField(14, "-1,1"),   // resolve-beneath .. escape EPERM is not containment
  replaceField(14, "-1,5"),   // resolve-beneath .. escape EIO is not containment
  replaceField(14, "-1,9"),   // resolve-beneath .. escape EBADF is not containment
  replaceField(14, "-1,12"),  // resolve-beneath .. escape ENOMEM is not containment
  replaceField(14, "-1,17"),  // resolve-beneath .. escape EEXIST is not containment
  replaceField(14, "-1,21"),  // resolve-beneath .. escape EISDIR is not containment
  replaceField(14, "-1,22"),  // resolve-beneath .. escape EINVAL is not containment
  replaceField(14, "-1,28"),  // resolve-beneath .. escape ENOSPC is not containment
  replaceField(14, "-1,45"),  // resolve-beneath .. escape ENOTSUP is not containment
  replaceField(14, "-1,62"),  // resolve-beneath .. escape requires ENOTCAPABLE, not ELOOP
  replaceField(15, "-1,22"),  // both real subdir must succeed
  replaceField(16, "0,0"),    // both internal symlink must be ELOOP
  replaceField(17, "0,0"),    // both .. escape must fail
  replaceField(17, "-1,5"),   // both .. escape EIO is not containment
  replaceField(17, "-1,14"),  // both .. escape EFAULT is not containment
  replaceField(17, "-1,17"),  // both .. escape EEXIST is not containment
  replaceField(17, "-1,21"),  // both .. escape EISDIR is not containment
  replaceField(17, "-1,22"),  // both .. escape EINVAL is not containment
  replaceField(17, "-1,28"),  // both .. escape ENOSPC is not containment
  replaceField(17, "-1,62"),  // both .. escape requires ENOTCAPABLE, not ELOOP
  replaceField(18, "1,0"),    // F_GETPATH wrong spelling
  replaceField(18, "-1,22"),  // F_GETPATH failed
  replaceField(19, "-1,13"),  // stage-del fclonefileat failed
  replaceField(20, "-1,13"),  // stage-del ftruncate failed
  replaceField(21, "-1,22"),  // renameatx_np swap failed
  replaceField(22, "-1,13"),  // renameatx_np excl empty failed
  replaceField(23, "0,0"),    // renameatx_np excl occupied must be EEXIST
  replaceField(24, "0,0"),    // renameatx_np excl symlinked subdir must be ELOOP
  replaceField(25, "-1,17"),  // renameatx_np swap symlinked subdir must be ELOOP
])("rejects incomplete or inconsistent response %s", output => {
  expect(parseProbe(output).complete).toBe(false);
});

test("annotates standalone clone-flag outcomes, accepts case-sensitive F_GETPATH, and rejects unsupported CLONE_RESOLVE_BENEATH", () => {
  const caseSensitive = parseProbe(replaceField(18, "0,1"));
  expect(caseSensitive.complete).toBe(true);
  expect(caseSensitive.text).toContain("case-sensitive");
  expect(caseSensitive.text).toContain("ENOTCAPABLE");
  expect(caseSensitive.text).toContain("permitted without RESOLVE_BENEATH");
  expect(caseSensitive.text).toContain("followed in-tree symlink; requires NOFOLLOW_ANY to block");

  const beneathUnsupportedFields = successFields.slice();
  beneathUnsupportedFields[0] = "capabilities";
  beneathUnsupportedFields[11] = "-1,22";
  beneathUnsupportedFields[12] = "-1,22";
  beneathUnsupportedFields[13] = "-1,22";
  beneathUnsupportedFields[14] = "-1,22";
  const beneathUnsupported = parseProbe(beneathUnsupportedFields.join("|"));
  expect(beneathUnsupported.complete).toBe(false);
  expect(beneathUnsupported.text).toContain("EINVAL");
  expect(beneathUnsupported.text).toContain("unsupported");

  const nofollowEscapeEisdir = parseProbe(replaceField(10, "-1,21"));
  expect(nofollowEscapeEisdir.complete).toBe(true);
  expect(nofollowEscapeEisdir.text).toContain("EISDIR");
  expect(nofollowEscapeEisdir.text).toContain("permitted without RESOLVE_BENEATH");

  const nofollowEscapeOk = parseProbe(replaceField(10, "0,0"));
  expect(nofollowEscapeOk.complete).toBe(false);
  expect(nofollowEscapeOk.text).not.toContain("permitted without RESOLVE_BENEATH");
  expect(nofollowEscapeOk.text).not.toContain("(blocked)");

  const nofollowEscapeBlocked = parseProbe(replaceField(10, "-1,107"));
  expect(nofollowEscapeBlocked.complete).toBe(true);
  expect(nofollowEscapeBlocked.text).toContain("ENOTCAPABLE");
  expect(nofollowEscapeBlocked.text).toContain("(blocked)");

  const nofollowEscapeEio = parseProbe(replaceField(10, "-1,5"));
  expect(nofollowEscapeEio.complete).toBe(false);
  expect(nofollowEscapeEio.text).not.toContain("(blocked)");

  const beneathSymEscapeEloop = parseProbe(replaceField(13, "-1,62"));
  expect(beneathSymEscapeEloop.complete).toBe(true);
  expect(beneathSymEscapeEloop.text).toContain("ELOOP");

  const beneathSymBlocked = parseProbe(replaceField(12, "-1,62"));
  expect(beneathSymBlocked.complete).toBe(true);
  expect(beneathSymBlocked.text).toContain("(blocked)");

  const beneathEopnotsuppFields = successFields.slice();
  beneathEopnotsuppFields[0] = "capabilities";
  beneathEopnotsuppFields[11] = "-1,102";
  const beneathEopnotsupp = parseProbe(beneathEopnotsuppFields.join("|"));
  expect(beneathEopnotsupp.complete).toBe(false);
  expect(beneathEopnotsupp.text).toContain("EOPNOTSUPP");
  expect(beneathEopnotsupp.text).toContain("unsupported");

  // Full macOS 13.7.8 EINVAL across all 3 clone-flag groups passes as informational.
  const mac13Fields = successFields.slice();
  for (let i = 8; i <= 17; i++) mac13Fields[i] = "-1,22";
  const mac13 = parseProbe(mac13Fields.join("|"));
  expect(mac13.complete).toBe(true);
  expect(mac13.cloneFlags).toEqual({ nofollowAny: false, resolveBeneath: false, both: false });
  expect(mac13.text).toContain("unsupported; macOS 15+");

  // Combined flag reporting supported when standalone group is unsupported must fail.
  const inconsistentFields = successFields.slice();
  inconsistentFields[8] = "-1,22";
  inconsistentFields[9] = "-1,22";
  inconsistentFields[10] = "-1,22";
  expect(parseProbe(inconsistentFields.join("|")).complete).toBe(false);
});

test.skipIf(process.platform === "win32")("inspectProbe honors unsupported macOS 15+ clone flags and rejects unexpected files", async () => {
  const { promises, constants } = await import("node:fs");
  const original = promises.open;
  const open = vi.spyOn(promises, "open");
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "probe-mac13-"));
  try {
    await createFixture(root);
    for (const f of ["box/sub/nofollow", "box/sub/beneath", "box/sub/both"]) await fs.rm(join(root, f));
    open.mockImplementation(async (path, flags) => {
      if (typeof flags === "number" && (flags & (constants.O_WRONLY | constants.O_RDWR)) &&
          (String(path).endsWith("/moved") || String(path).endsWith("/stage-del")))
        throw Object.assign(Error(), { code: "EACCES" });
      return original(path, flags);
    });
    const opts = { cloneFlags: { nofollowAny: false, resolveBeneath: false, both: false } };
    expect(await inspectProbe(root, opts)).toMatch(/^PASS ·/);
    await fs.writeFile(join(root, "box/sub/nofollow"), "unexpected", { mode: 0o600 });
    expect(await inspectProbe(root, opts)).toContain("Unexpected file present: box/sub/nofollow");
    await fs.rm(join(root, "box/sub/nofollow"));
    await fs.writeFile(join(root, "box/sub/beneath-sym"), "unexpected", { mode: 0o600 });
    expect(await inspectProbe(root, opts)).toContain("Unexpected file present: box/sub/beneath-sym");
  } finally {
    open.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("inspection rejects Phase 0 fixture defects", async () => {
  const { promises, constants } = await import("node:fs");
  const original = promises.open;
  const open = vi.spyOn(promises, "open");
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "probe-phase0-"));
  try {
    await createFixture(root);
    await fs.writeFile(join(root, "stage-del"), "leftover", { mode: 0o600 });
    expect(await inspectProbe(root)).toContain("stage-del");
    await fs.writeFile(join(root, "stage-del"), "", { mode: 0o600 });

    await fs.writeFile(join(root, "quarantine/swapped"), "wrong-xx", { mode: 0o600 });
    expect(await inspectProbe(root)).toContain("Wrong bytes for quarantine/swapped");
    await fs.writeFile(join(root, "quarantine/swapped"), "old-live", { mode: 0o600 });

    await fs.writeFile(join(root, "stage-del-copy"), "corrupt!", { mode: 0o600 });
    expect(await inspectProbe(root)).toContain("Wrong bytes for stage-del-copy");
    await fs.writeFile(join(root, "stage-del-copy"), "original", { mode: 0o600 });

    await fs.writeFile(join(root, "excl-src"), "still-here", { mode: 0o600 });
    expect(await inspectProbe(root)).toContain("Unexpected file present: excl-src");
    await fs.rm(join(root, "excl-src"));

    for (const escaped of ["box/sub/nofollow-sym", "box/sub/both-sym", "box/sub/moved"]) {
      await fs.writeFile(join(root, escaped), "escaped", { mode: 0o600 });
      expect(await inspectProbe(root)).toContain("Unexpected file present: " + escaped);
      await fs.rm(join(root, escaped));
    }

    open.mockImplementation(async (path, flags) => {
      if (typeof flags === "number" && (flags & constants.O_WRONLY) && String(path).endsWith("/moved"))
        throw Object.assign(Error(), { code: "EACCES" });
      return original(path, flags);
    });
    expect(await inspectProbe(root)).toContain("accepted a second writer");

    open.mockImplementation(async (path, flags) => {
      if (typeof flags === "number" && (flags & constants.O_WRONLY) &&
          (String(path).endsWith("/moved") || String(path).endsWith("/stage-del") ||
            (String(path).endsWith("/stage-del-copy") && (flags & constants.O_APPEND))))
        throw Object.assign(Error(), { code: "EACCES" });
      return original(path, flags);
    });
    expect(await inspectProbe(root)).toContain("editability check failed for append (EACCES)");
  } finally {
    open.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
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
          (String(path).endsWith("/moved") || String(path).endsWith("/stage-del") || (flags & constants.O_APPEND)))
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
