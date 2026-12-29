/**
 * Sends the plugin through its Android code paths in Obsidian on a desktop. It is not Android: only
 * the plugin is told so, and Obsidian's own mobile adapter runs over Node's files, with the delays
 * and whole-second times below. Runs ahead of the plugin, only in a test's copy of it.
 */
export const ANDROID_PATHS = `
require = (real => {
  const obsidian = real("obsidian"), fsSync = real("fs"), { promises: fs } = fsSync, http = real("http"), pathMod = real("path");
  const { vault } = app, desktop = vault.adapter;
  const base = "/storage/emulated/0/Vault", at = path => desktop.basePath + path.slice(base.length);
  const rootResolved = pathMod.resolve(desktop.basePath);
  let resourceOrigin = "";
  const server = http.createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    if (req.method === "OPTIONS") { res.writeHead(204).end(); return; }
    let rel;
    try { rel = decodeURIComponent((req.url || "/").split("?")[0]); }
    catch { res.writeHead(400).end(); return; }
    const filePath = pathMod.resolve(rootResolved, "." + rel);
    if (!filePath.startsWith(rootResolved + pathMod.sep)) { res.writeHead(403).end(); return; }
    fsSync.stat(filePath, (err, s) => {
      if (err || !s.isFile()) { res.writeHead(404).end(); return; }
      const type = filePath.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
      res.writeHead(200, { "Content-Type": type, "Content-Length": String(s.size) });
      if (req.method === "HEAD") { res.end(); return; }
      const stream = fsSync.createReadStream(filePath);
      req.on("close", () => stream.destroy());
      stream.pipe(res);
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (addr && typeof addr === "object") resourceOrigin = "http://localhost:" + addr.port;
  });
  server.unref();
  const pause = () => new Promise(resolve => setTimeout(resolve, 5));
  const stat = async path => {
    const s = await fs.stat(at(path)), whole = ms => Math.floor(ms / 1000) * 1000;
    return { type: s.isFile() ? "file" : "directory", size: s.size, ctime: whole(s.ctimeMs), mtime: whole(s.mtimeMs) };
  };
  // Each call crosses to Android's side and back. Android's file watcher reports changes later.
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
    setTimes: async () => {}, getUri: path => {
      const rel = path.slice(base.length + 1);
      return resourceOrigin ? resourceOrigin + "/" + rel.split("/").map(encodeURIComponent).join("/") : desktop.getResourcePath(rel);
    },
  });
  // As its own, without Android's listener.
  mobile.watch = handler => {
    mobile.handler = handler;
    return mobile.queue(() => mobile.watchAndList());
  };
  vault.adapter = mobile;
  return name => {
    if (name !== "obsidian") throw new Error("Android has no " + name);
    return { ...obsidian, Platform: { ...obsidian.Platform, isDesktopApp: false, isAndroidApp: true } };
  };
})(require);
`;
