/**
 * Sends the plugin through its iOS code paths in Obsidian on a desktop. It is NOT real iOS: only the
 * plugin is told so, and Obsidian's own mobile adapter runs over Node's files, with the delays and
 * sub-second times below. Runs ahead of the plugin, only in a test's copy of it. The base is where the
 * plugin is told the vault is. The default stands for On My iPhone, with a made-up container.
 */
export const iosPaths = (base = "/var/mobile/Containers/Data/Application/11111111-2222-3333-4444-555555555555/Documents/Vault"): string => `
require = (real => {
  const obsidian = real("obsidian"), { promises: fs } = real("fs"), { vault } = app, desktop = vault.adapter;
  const base = ${JSON.stringify(base)}, at = path => desktop.basePath + path.slice(base.length);
  const pause = () => new Promise(resolve => setTimeout(resolve, 5));
  const stat = async path => {
    const s = await fs.stat(at(path)); // APFS keeps finer times than whole seconds
    return { type: s.isFile() ? "file" : "directory", size: s.size, ctime: Math.floor(s.ctimeMs), mtime: Math.floor(s.mtimeMs) };
  };
  // Each call crosses to iOS's side and back. Its file watcher reports changes later.
  const call = (act, changes = []) => async (...args) => {
    await pause();
    try { return await act(...args); }
    finally {
      for (const n of changes) setTimeout(() => mobile.onFileChange(args[n].slice(base.length)), 50);
      await pause();
    }
  };
  const mobile = new obsidian.CapacitorAdapter(base, {
    read: call(path => fs.readFile(at(path), "utf8")),
    readBinary: call(async path => new Uint8Array(await fs.readFile(at(path))).buffer),
    write: call((path, text) => fs.writeFile(at(path), text), [0]),
    writeBinary: call((path, data) => fs.writeFile(at(path), new Uint8Array(data)), [0]),
    append: call((path, text) => fs.appendFile(at(path), text), [0]),
    appendBinary: call((path, data) => fs.appendFile(at(path), new Uint8Array(data)), [0]),
    stat: call(stat),
    readdir: call(async path => Promise.all((await fs.readdir(at(path))).map(async name => ({ name, ...await stat(path + "/" + name) })))),
    mkdir: call(path => fs.mkdir(at(path), { recursive: true }), [0]),
    delete: call(path => fs.unlink(at(path)), [0]),
    rename: call((from, to) => fs.rename(at(from), at(to)), [0, 1]),
    watchAndStatAll: call(async root => {
      const folders = [], files = [];
      for (const e of await fs.readdir(at(root), { recursive: true, withFileTypes: true })) {
        const name = (e.parentPath + "/" + e.name).slice(desktop.basePath.length + 1), s = await stat(base + "/" + name);
        if (s.type === "file") files.push([name, s.ctime, s.mtime, s.size]);
        else folders.push(name);
      }
      return { folders: JSON.stringify(folders), files: JSON.stringify(files) };
    }),
    setTimes: async () => {}, getUri: path => desktop.getResourcePath(path.slice(base.length + 1)),
  });
  // As its own, without iOS's listener.
  mobile.watch = handler => {
    mobile.handler = handler;
    return mobile.queue(() => mobile.watchAndList());
  };
  vault.adapter = mobile;
  return name => {
    if (name !== "obsidian") throw new Error("iOS has no " + name);
    return { ...obsidian, Platform: { ...obsidian.Platform,
      isDesktopApp: false, isAndroidApp: false, isIosApp: true, isPhone: true } };
  };
})(require);
`;

/** A vault in On My iPhone. */
export const IOS_PATHS = iosPaths();
/** A vault in iCloud Drive, which the plugin refuses. */
export const IOS_ICLOUD_PATHS = iosPaths("/var/mobile/Library/Mobile Documents/iCloud~md~obsidian/Documents/Vault");
