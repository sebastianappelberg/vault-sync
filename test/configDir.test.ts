import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Vault } from "obsidian";
import { afterEach, expect, test, vi } from "vitest";
import { blobSha } from "../src/engine";
import { note, noteFolder } from "../src/engine/paths";
import { digest } from "../src/library/assets";
import { key } from "../src/library/index";
import { visible } from "../src/sync/scheduler";
import { Notes } from "../src/sync/vault";
import { AndroidHost } from "./androidHost";
import { bytes, file, Fixture } from "./engineFixture";
import { desktop, device, libraryDevice, libraryServer, putBytes, server } from "./manualHarness";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

function notes(configDir: unknown, root = "/storage/emulated/0/test", disk: typeof fs | null = null) {
  return new Notes({ configDir, getAllLoadedFiles: () => [], adapter: {
    getFullPath: () => root,
    exists: (p: string) => fs.lstat(join(root, p)).then(() => true, () => false),
  } } as unknown as Vault, disk, disk ? "linux" : undefined);
}

async function folder(files: Record<string, string>) {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "config-dir-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    await fs.mkdir(join(root, path, ".."), { recursive: true });
    await fs.writeFile(join(root, path), text);
  }
  return root;
}

const kinds = async (vault: Notes) =>
  Object.fromEntries((await vault.scan()).map(e => [e.path, e.kind]));

test("unsafe configuration folders are refused", () => {
  for (const bad of [undefined, null, "", "/", "/abs", "abs/", "a//b", ".", "..", "../x", "a/../b", "a/./b", "a/..",
    ".forge-vault-sync-held", ".Forge-Vault-Sync-Held/x", "a\\b", "C:", "a:b", "a\0b", "a\nb", "a\x1fb", " a", "a ", "a.", "a?", "con", "bad\uD800"])
    expect(() => notes(bad), JSON.stringify(bad)).toThrow("Unsupported Obsidian configuration folder");
  for (const good of [".obsidian", ".obsidian-mobile", "obsidian-config", ".config/obsidian", "cfg/obsidian"])
    expect(notes(good).configDir).toBe(good);
});

test.each([".obsidian-mobile", "obsidian-config", "Obsidian-Config", "cfg/obsidian", ".config/obsidian"])(
  "path rules protect %s in every spelling", configDir => {
    for (const visibleOnly of [true, false]) {
      const rules = { configDir, visibleOnly, pathKey: key };
      for (const dir of [configDir, configDir.toUpperCase(), configDir.toLowerCase(), configDir.replace("s", "ſ")])
        for (const path of [dir, dir + "/app.json", dir + "/plugins/x/main.js"]) expect(note(path, rules), path).toBe(false);
      expect(noteFolder(configDir, rules)).toBe(false);
      expect(note(".obsidian/app.json", rules)).toBe(false);
      for (const path of ["Note.md", configDir.replace(/^\./, "") + "-notes/a.md", "sub/obsidian-config/a.md"])
        expect(note(path, rules), path).toBe(true);
    }
    const rules = { configDir, syncConfig: true, pathKey: key };
    expect(note(configDir + "/app.json", rules)).toBe(true);
    for (const base of [configDir, configDir.toUpperCase(), ".obsidian"])
      for (const path of ["/workspace.json", "/Workspace-mobile.JSON", "/plugins/forge-vault-sync/data.json", "/Plugins/Forge-Vault-Sync"])
        expect(note(base + path, rules), base + path).toBe(false);
  });

test("only the nested folder is excluded, and nothing may take the place of a folder above it", () => {
  const rules = { configDir: "cfg/obsidian", pathKey: key };
  expect(note("cfg/a.md", rules)).toBe(true);
  expect(note("cfg/obsidian.md", rules)).toBe(true);
  expect(noteFolder("cfg", rules)).toBe(true);
  expect(noteFolder("cfg", { ...rules, configDir: "cfg/child" })).toBe(true);
  expect(note("cfg", rules)).toBe(false);
  expect(note("CFG", { ...rules, syncConfig: true })).toBe(false);
});

test("the engine takes the folder from the vault, or from its options", async () => {
  for (const from of ["vault", "options"]) {
    const f = new Fixture();
    if (from === "vault") Object.assign(f.ports.vault, { configDir: "cfg/obsidian" });
    const options = from === "options" ? { configDir: "cfg/obsidian" } : {};
    f.local = [file("cfg/a.md", "a"), file("cfg/obsidian/app.json", "mine")];
    await f.setRemote("cfg/b.md", "b");
    await f.setRemote("cfg/obsidian/other.json", "theirs");
    await f.run(options);
    expect(f.get("cfg/a.md")).toBe("a");
    expect(f.get("cfg/obsidian/app.json")).toBeUndefined();
    expect(f.local.map(e => e.path).sort()).toEqual(["cfg/a.md", "cfg/b.md", "cfg/obsidian/app.json"]);
    expect(f.get("cfg/obsidian/other.json")).toBe("theirs");
  }
});

test("files that become configuration are dropped from tracking, not deleted or reviewed", async () => {
  const f = new Fixture();
  f.ports.vault.buffered = true;
  await f.setRemote("obsidian-config/app.json", "settings");
  await f.run();
  expect(f.state!.effects).toHaveLength(1);
  f.local = [{ path: "obsidian-config", kind: "unmanaged" }];
  const result = await f.run({ configDir: "obsidian-config" });
  expect(result).toMatchObject({ status: "synced", approvals: [] });
  expect(f.state!.tracked).toEqual([]);
  expect(f.get("obsidian-config/app.json")).toBe("settings");
});

test.skipIf(process.platform === "win32")("scan and inventory stay out of the configuration folder", async () => {
  const files = { "Note.md": "n", "obsidian-config/app.json": "{}", "obsidian-config/plugins/x/manual.pdf": "p",
    "cfg/a.md": "a", "cfg/book.pdf": "b", "cfg/obsidian/app.json": "{}", "cfg/obsidian/deep/book.epub": "e" };
  const root = await folder(files);
  const flat = notes("obsidian-config", root, fs);
  expect(await kinds(flat)).toMatchObject({ "Note.md": "file", "obsidian-config": "unmanaged", "cfg/obsidian/app.json": "file" });
  expect((await flat.scan()).some(e => e.path.startsWith("obsidian-config/"))).toBe(false);
  expect((await flat.inventory()).some(i => i.path.startsWith("obsidian-config"))).toBe(false);
  // Another spelling is the same folder on most computers and phones.
  expect(await kinds(notes("Obsidian-Config", root, fs))).toMatchObject({ "obsidian-config": "unmanaged" });
  expect((await notes("OBSIDIAN-CONFIG", root, fs).inventory()).some(i => i.path.startsWith("obsidian-config"))).toBe(false);

  const nested = notes("cfg/obsidian", root, fs);
  const scanned = await kinds(nested);
  expect(scanned).toMatchObject({ cfg: "folder", "cfg/a.md": "file", "cfg/obsidian": "unmanaged" });
  expect(Object.keys(scanned).some(p => p.startsWith("cfg/obsidian/"))).toBe(false);
  const listed = (await nested.inventory()).map(i => i.path);
  expect(listed).toContain("cfg/book.pdf");
  expect(listed.some(p => p.startsWith("cfg/obsidian"))).toBe(false);
});

test.skipIf(process.platform !== "linux").each([".obsidian-mobile", "obsidian-config", "cfg/obsidian"])(
  "a computer using %s never exchanges it", async configDir => {
    const s = await server();
    const root = await folder({ "README.md": "initial", "cfg/seed.md": "seed", "cfg/mine.md": "mine", [configDir + "/app.json"]: "mine" });
    const d = await desktop(s, root, "linux", configDir);
    await putBytes(s, "cfg/seed.md", bytes("seed"));
    await putBytes(s, configDir + "/app.json", bytes("theirs"));
    await putBytes(s, configDir.toUpperCase() + "/hotkeys.json", bytes("theirs"));
    await putBytes(s, "New.md", bytes("new"));
    expect((await d.run()).status).toBe("synced");
    expect(await fs.readFile(join(root, configDir, "app.json"), "utf8")).toBe("mine");
    expect(await fs.readdir(join(root, configDir))).toEqual(["app.json"]);
    expect(await fs.readFile(join(root, "New.md"), "utf8")).toBe("new");
    expect(s.read(configDir + "/app.json")).toBe("theirs");
    // The other spelling makes cfg ambiguous on GitHub, so what is beside the folder waits.
    if (configDir === "cfg/obsidian") {
      await putBytes(s, configDir.toUpperCase() + "/hotkeys.json", null);
      await d.run();
    }
    expect(s.read("cfg/mine.md")).toBe("mine");
    // Gone from GitHub is no reason to touch it here.
    await putBytes(s, configDir + "/app.json", null);
    await d.run();
    expect(await fs.readFile(join(root, configDir, "app.json"), "utf8")).toBe("mine");
    expect(s.read(configDir + "/app.json")).toBe("");
  });

test.skipIf(process.platform !== "linux").each([["obsidian-config", "obsidian-config"], ["cfg/obsidian", "cfg"]])(
  "a remote file cannot take the place of %s", async (configDir, path) => {
    const s = await server();
    const root = await folder({ "README.md": "initial", [configDir + "/app.json"]: "mine" });
    const d = await desktop(s, root, "linux", configDir);
    await s.put(path, "a file");
    await d.run();
    expect(await fs.readFile(join(root, configDir, "app.json"), "utf8")).toBe("mine");
    // Not even while the folder is missing.
    await fs.rm(join(root, path), { recursive: true });
    await d.run();
    expect(await fs.readdir(root)).toEqual(["README.md"]);
    expect(s.read(path)).toBe("a file");
  });

test.skipIf(process.platform === "win32").each([["config", "config"], ["cfg/obsidian", "cfg"], ["cfg/obsidian", "cfg/obsidian"], [".obsidian", ".obsidian"]])(
  "%s is refused if %s is a link to a folder that syncs", async (configDir, link) => {
    const root = await folder({ "Note.md": "n", "settings/app.json": "secret", "settings/obsidian/app.json": "secret" });
    if (link.includes("/")) await fs.mkdir(join(root, link, ".."), { recursive: true });
    const vault = notes(configDir, root, fs), at = join(root, link);
    const relink = async (target: string) => { await fs.rm(at, { force: true }); await fs.symlink(target, at); };
    // The last leads back into the vault from outside, or nowhere, or to a folder around the vault.
    const outside = await folder({ "obsidian/app.json": "{}" });
    await fs.symlink(join(root, "settings"), join(outside, "back"));
    for (const target of [join(root, "settings"), join(outside, "back"), join(outside, "missing"), join(root, "..", "..")]) {
      await relink(target);
      await expect(vault.scan(), target).rejects.toThrow("is a link or short name");
      await expect(vault.inventory(), target).rejects.toThrow("is a link or short name");
    }
    // Neither a folder outside the vault nor a hidden one syncs.
    await relink(outside);
    expect((await kinds(vault))["Note.md"]).toBe("file");
    await fs.mkdir(join(root, ".store/obsidian"), { recursive: true });
    await relink(join(root, ".store"));
    expect((await vault.inventory()).some(i => i.path.startsWith(link + "/"))).toBe(false);
  });

// Windows gives a folder a second, short name. It is no link, and listings show only the long one.
test.skipIf(process.platform === "win32").each([
  ["OBSIDI~1", "OBSIDI~1", "Obsidian Settings", true], ["CONFIG~1/obsidian", "CONFIG~1", "Config files", true],
  ["cfg/OBSIDI~1", "OBSIDI~1", "obsidian settings", true], ["OBSIDI~1", "OBSIDI~1", ".obsidian", false],
])("%s is checked by the full name of its folder", async (configDir, short, long, refused) => {
  const real = configDir.replace(short, long);
  const root = await folder({ "Note.md": "n", [real + "/app.json"]: "secret", [real + "/manual.pdf"]: "secret" });
  const full = (path: unknown) => String(path).replace(short, long);
  const disk = { ...fs, lstat: (path: string, options?: object) => fs.lstat(full(path), options),
    realpath: (path: string) => fs.realpath(full(path)) } as unknown as typeof fs;
  const vault = notes(configDir, root, disk);
  if (refused) {
    await expect(vault.scan()).rejects.toThrow("is a link or short name");
    await expect(vault.inventory()).rejects.toThrow("is a link or short name");
  } else {
    expect(await kinds(vault)).toEqual({ "Note.md": "file", [long]: "unmanaged" });
    expect((await vault.inventory()).map(i => i.path)).toEqual(["Note.md"]);
  }
  // The full name is what the vault lists, so that folder is left out as usual.
  expect((await notes(real, root, disk).inventory()).some(i => i.path.startsWith(real))).toBe(false);
  // A folder that can't be located is not trusted.
  const unknown = { ...disk, realpath: async () => { throw new Error("EISDIR"); } } as unknown as typeof fs;
  await expect(notes(configDir, root, unknown).scan()).rejects.toThrow("cannot be checked");
});

test("an edit kept from what is now the configuration folder is restored beside it", async () => {
  const f = new Fixture(), data = bytes("edit"), sha = await blobSha(data);
  f.ports.vault.buffered = true;
  f.ports.vault.preflight = actions => {
    for (const a of actions) if (!note(a.path, { configDir: "cfg", pathKey: key })) throw new Error("Unsupported " + a.path);
  };
  f.state = { tracked: [], retained: [{ path: "cfg/sub/a.md", copy: "", bytes: data, sha, unreported: true }] };
  f.local = [file("other.md", "other")];
  const result = await f.run({ configDir: "cfg" });
  const copy = "a (conflict 2026-01-02 Tablet).md";
  expect(result).toMatchObject({ status: "synced", conflicts: [{ path: "cfg/sub/a.md", copy }] });
  expect(f.local).toContainEqual(file(copy, "edit"));
  expect(f.get(copy)).toBe("edit");
  expect(f.get("other.md")).toBe("other");
});

test("a write interrupted in what is now the configuration folder is recovered beside it", async () => {
  const host = new AndroidHost(), f = new Fixture();
  host.host.configDir = "cfg";
  f.ports.vault = host.notes();
  await f.ports.vault.replace("other.md", null, bytes("other"));
  const mine = bytes("mine"), theirs = bytes("theirs");
  const [beforeHash, afterHash] = [await blobSha(mine), await blobSha(theirs)];
  await f.setRemote("cfg/a.md", "theirs");
  f.state = { tracked: [], pending: { kind: "local", beforeHash, afterHash, action: { kind: "replace", path: "cfg/a.md",
    copy: "cfg/a (conflict 2026-01-01 Tablet).md", expected: mine, bytes: theirs, after: [{ path: "cfg/a.md", base: afterHash }] } } };
  const result = await f.run();
  expect(result).toMatchObject({ status: "synced", approvals: [] });
  expect(f.get("a (conflict 2026-01-02 Tablet).md")).toBe("mine");
  expect(f.get("other.md")).toBe("other");
  expect(f.get("cfg/a.md")).toBe("theirs");
  expect(f.state!.tracked.some(t => t.path.startsWith("cfg/"))).toBe(false);
  expect([...host.nodes.values()].some(n => n.path.startsWith("cfg"))).toBe(false);
});

test("Android writes nothing below the configuration folder", async () => {
  const host = new AndroidHost();
  host.host.configDir = "cfg/obsidian";
  const vault = host.notes();
  for (const path of ["cfg/obsidian/app.json", "CFG/Obsidian/app.json"]) {
    await expect(vault.replace(path, null, bytes("x"))).rejects.toThrow("unsafe path");
    expect(() => vault.preflight([{ kind: "replace", path, expected: null, bytes: bytes("x"), after: [] }])).toThrow("Unsupported vault path");
  }
  expect(host.nodes.size).toBe(0);
  expect(await vault.replace("cfg/a.md", null, bytes("a"))).toBe(true);
});

test("the library neither publishes nor creates files in the configuration folder", async () => {
  const root = await folder({ "Note.md": "n" });
  const vault = notes("obsidian-config", root, fs), flat = notes("Books.pdf", root, fs);
  if (process.platform === "linux") expect(vault.canPublish("book.pdf")).toBe(true);
  for (const path of ["obsidian-config", "obsidian-config/a.pdf", "OBSIDIAN-config/a.pdf"]) expect(vault.canPublish(path)).toBe(false);
  const transfer = vi.fn(), before = vi.fn();
  for (const path of ["Books.pdf", "BOOKS.pdf"])
    await expect(flat.publishBook(path, 1, digest(bytes("x")), transfer, before)).rejects.toThrow();
  expect(transfer).not.toHaveBeenCalled();
  expect(await fs.readdir(root)).toEqual(["Note.md"]);

  const host = new AndroidHost();
  host.host.configDir = "obsidian-config";
  for (const path of ["obsidian-config/a.pdf", "Obsidian-Config/a.pdf", "obsidian-config"])
    await expect(host.notes().createLibrary(path, bytes("x"))).rejects.toThrow();
  expect(host.nodes.size).toBe(0);
  await host.notes().createLibrary("a.pdf", bytes("x"));
  expect(host.nodes.size).toBe(1);
});

test("library sync neither uploads from nor downloads into the configuration folder", async () => {
  const { s, count, index } = await libraryServer();
  const a = await libraryDevice(s);
  a.files.set("book.pdf", bytes("one"));
  await a.sync();
  const paths = ["obsidian-config/a.pdf", "OBSIDIAN-CONFIG/b.pdf"];
  const text = JSON.stringify({ ...index(), [paths[0]!]: index()["book.pdf"] });
  const other = JSON.stringify({ ...index(), [paths[1]!]: index()["book.pdf"] });

  const host = await device(s);
  host.host.configDir = "obsidian-config";
  const vault = new Notes(host.host as unknown as Vault, null);
  host.files.set("obsidian-config/mine.pdf", bytes("mine"));
  const pending: string[] = [];
  const run = () => host.manual.run(vault, "fake", "Tablet", () => {}, async () => true, {
    selection: { mode: "all", folders: [] }, vault, progress() {},
    pending: m => pending.push(m), remove: async () => true,
  });
  // This harness lists all files at the root, so give the vault its folders.
  host.adapter.list = (async (dir: string) => dir === "/"
    ? { files: [...host.files.keys()].filter(p => !p.includes("/")), folders: ["obsidian-config"] }
    : { files: [...host.files.keys()].filter(p => p.startsWith(dir + "/")), folders: [] }) as typeof host.adapter.list;
  const stat = host.adapter.stat;
  host.adapter.stat = async (p: string) => p === "obsidian-config" ? { type: "folder", size: 0 } : stat(p);

  for (const [i, value] of [text, other].entries()) {
    await s.put(".library/index.json", value);
    await run();
    expect(pending).toContain("Obstructed library path: " + paths[i]);
    expect([...host.files.keys()].sort()).toEqual(["README.md", "book.pdf", "obsidian-config/mine.pdf"]);
    expect(Object.keys(index()).sort()).toEqual(["book.pdf", paths[i]!].sort());
  }
  expect(count()).toBe(1);
  expect(host.files.get("obsidian-config/mine.pdf")).toEqual(bytes("mine"));
});

test("changes in the configuration folder don't start a sync", () => {
  for (const path of ["obsidian-config", "obsidian-config/workspace.json", "Obsidian-Config/plugins/x/data.json"])
    expect(visible(path, "obsidian-config"), path).toBe(false);
  expect(visible("obsidian-config/workspace.json")).toBe(true);
  expect(visible("obsidian-config-notes/a.md", "obsidian-config")).toBe(true);
  expect(visible("cfg/obsidian/workspace.json", "cfg/obsidian")).toBe(false);
  expect(visible("cfg/a.md", "cfg/obsidian")).toBe(true);
  expect(visible(".obsidian-mobile/app.json", ".obsidian-mobile")).toBe(false);
  expect(visible("Note.md", ".obsidian")).toBe(true);
});
