import { createHash, X509Certificate } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { generate } from "selfsigned";
import { server, type Entry } from "../manualHarness";
import { respond } from "../fakeHttp";

export const REPOSITORY = "me/test";
export const KEY = "fake-key";

interface Hold { method: string; path: RegExp; answered: boolean; when: () => boolean; reached: () => void }
interface Gate { method: string; path: RegExp; when: (req: IncomingMessage) => boolean; reached: () => void; release: Promise<void> }
interface ReleaseRecord { id: number; tag_name: string; draft: boolean }
interface AssetRecord { id: number; releaseId: number; name: string; data: Uint8Array; sha256: string }

/** The fake GitHub of the other tests, behind HTTPS and with GitHub's caching headers. */
// GitHub lets these answers be reused for a minute.
const CACHED = { "Cache-Control": "private, max-age=60, s-maxage=60" };

export async function startGitHub() {
  const repo = await server();
  const requests: string[] = [];
  const errors: string[] = [];
  const releases: ReleaseRecord[] = [];
  const assets: AssetRecord[] = [];
  let nextReleaseId = 1;
  let nextAssetId = 1;
  const libraryIndex: Record<string, { sha256: string; size: number; asset: string }> = {};
  let hold: Hold | undefined;
  const gates: Gate[] = [];

  function ensureRelease(tag = "library-0001"): ReleaseRecord {
    const existing = releases.find(r => r.tag_name === tag);
    if (existing) return existing;
    const created: ReleaseRecord = { id: nextReleaseId++, tag_name: tag, draft: false };
    releases.push(created);
    return created;
  }

  function seedAsset(name: string, data: Uint8Array, tag = "library-0001") {
    const release = ensureRelease(tag);
    const sha256 = createHash("sha256").update(data).digest("hex");
    // A copy, as slicing a Buffer would keep pointing into its larger memory.
    const record: AssetRecord = { id: nextAssetId++, releaseId: release.id, name, data: new Uint8Array(data), sha256 };
    assets.push(record);
    return { id: record.id, tag: release.tag_name, name, size: data.length, sha256, asset: release.tag_name + "/" + name };
  }

  // The plugin checks that every file's folders are listed, as GitHub does.
  function withFolders(tree: Entry[]) {
    const all = new Map(tree.map(e => [e.path, e]));
    for (const { path } of tree) {
      for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
        const folder = path.slice(0, end);
        if (!all.has(folder)) all.set(folder, { path: folder, type: "tree", mode: "040000",
          sha: createHash("sha1").update(folder).digest("hex") });
      }
    }
    return [...all.values()];
  }

  async function answer(req: IncomingMessage, rawBody: Buffer) {
    if (req.headers.authorization !== "Bearer " + KEY) return respond(401);
    const url = new URL("https://" + req.headers.host + req.url);
    const path = url.pathname;
    if (path.endsWith("/releases")) {
      if (req.method === "POST") {
        const parsed = JSON.parse(rawBody.toString() || "{}") as { tag_name: string };
        const created = ensureRelease(parsed.tag_name);
        return respond(201, created, { "Content-Type": "application/json; charset=utf-8" });
      }
      return respond(200, releases, { ...CACHED, "Content-Type": "application/json; charset=utf-8" });
    }
    const releaseAssets = /\/releases\/(\d+)\/assets$/.exec(path);
    if (releaseAssets) {
      const releaseId = Number(releaseAssets[1]);
      if (req.method === "POST") {
        const name = url.searchParams.get("name") ?? "";
        const data = new Uint8Array(rawBody);
        const sha256 = createHash("sha256").update(data).digest("hex");
        const record: AssetRecord = { id: nextAssetId++, releaseId, name, data, sha256 };
        assets.push(record);
        return respond(201, {
          id: record.id, name: record.name, state: "uploaded",
          size: data.length, digest: "sha256:" + sha256,
        }, { "Content-Type": "application/json; charset=utf-8" });
      }
      const list = assets.filter(a => a.releaseId === releaseId).map(a => ({
        id: a.id, name: a.name, state: "uploaded",
        size: a.data.length, digest: "sha256:" + a.sha256,
      }));
      return respond(200, list, { ...CACHED, "Content-Type": "application/json; charset=utf-8" });
    }
    const singleAsset = /\/releases\/assets\/(\d+)$/.exec(path);
    if (singleAsset) {
      const asset = assets.find(a => a.id === Number(singleAsset[1]));
      if (!asset) return respond(404);
      const range = req.headers.range;
      if (typeof range === "string" && range.startsWith("bytes=")) {
        const [start, end] = range.slice(6).split("-").map(Number);
        const slice = asset.data.slice(start, end! + 1);
        return respond(206, slice, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(slice.length),
          "Content-Range": `bytes ${start}-${end}/${asset.data.length}`,
        });
      }
      return respond(200, asset.data, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(asset.data.length),
      });
    }
    const response = await repo.http({ url: "https://" + req.headers.host + req.url, method: req.method, body: rawBody.length ? rawBody.toString() : undefined });
    if (req.method !== "GET" || response.status !== 200) return response;
    let text = response.text;
    if (req.url!.includes("/git/trees/")) {
      const listing = JSON.parse(text);
      text = JSON.stringify({ ...listing, tree: withFolders(listing.tree) });
    }
    // As GitHub sends them. Electron reuses such an answer for 60 seconds unless asked not to.
    const etag = '"' + createHash("sha256").update(text).digest("hex") + '"';
    const headers = { "Cache-Control": "private, max-age=60, s-maxage=60", ETag: etag,
      Vary: "Accept, Authorization", "Content-Type": "application/json; charset=utf-8" };
    return req.headers["if-none-match"] === etag ? respond(304, "", headers) : respond(200, text, headers);
  }

  // Made for each run, so no private key is ever committed.
  const pem = await generate([{ name: "commonName", value: "api.github.com" }], {
    extensions: [{ name: "subjectAltName", altNames: [
      { type: 2, value: "api.github.com" },
      { type: 2, value: "uploads.github.com" },
    ] }],
  });
  const https = createServer({ key: pem.private, cert: pem.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async () => {
      requests.push(req.method + " " + req.url);
      await sleep(fake.delay);
      const gateIdx = gates.findIndex(g => g.method === req.method && g.path.test(req.url!) && g.when(req));
      if (gateIdx !== -1) {
        const [gate] = gates.splice(gateIdx, 1);
        gate!.reached();
        await gate!.release;
      }
      const held = hold && hold.method === req.method && hold.path.test(req.url!) && hold.when() ? hold : undefined;
      if (held) {
        hold = undefined;
        if (!held.answered) return held.reached();
      }
      try {
        const response = await answer(req, Buffer.concat(chunks));
        if (held) return held.reached();
        res.writeHead(response.status, response.headers).end(Buffer.from(response.arrayBuffer));
      } catch (error) {
        errors.push(req.method + " " + req.url + ": " + error);
        res.writeHead(500).end();
      }
    });
  });
  await new Promise<void>(resolve => https.listen(0, "127.0.0.1", resolve));

  const fake = {
    repo, requests, errors, assets, releases, seedAsset,
    /** How long every answer takes, in milliseconds. */
    delay: 0,
    /** The one certificate Obsidian has to accept, as Chromium names it. */
    certificate: createHash("sha256").update(new X509Certificate(pem.cert).publicKey.export({ type: "spki", format: "der" })).digest("base64"),
    port: (https.address() as AddressInfo).port,
    paths: () => repo.entries().filter(e => e.type === "blob").map(e => e.path).sort(),
    putLibrary: async (path: string, data: Uint8Array) => {
      const sha256 = createHash("sha256").update(data).digest("hex");
      const ext = path.includes(".") ? path.slice(path.lastIndexOf(".") + 1).toLowerCase() : "bin";
      const name = sha256 + "." + ext;
      if (!assets.some(a => a.name === name)) seedAsset(name, data);
      libraryIndex[path] = { sha256, size: data.length, asset: "library-0001/" + name };
      await repo.put(".library/index.json", JSON.stringify(libraryIndex, null, 2) + "\n");
    },
    /**
     * Never answers the next matching request, and resolves once it arrives. With `answered`,
     * GitHub carries it out first and only the answer is lost.
     */
    hold: (method: string, path: RegExp, answered = false, when = () => true) =>
      new Promise<void>(reached => { hold = { method, path, answered, when, reached }; }),
    /**
     * Pauses the next matching request until `release()` is called.
     */
    gate: (method: string, path: RegExp, when: (req: IncomingMessage) => boolean = () => true) => {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>(resolve => { reached = resolve; });
      const releasePromise = new Promise<void>(resolve => { release = resolve; });
      gates.push({ method, path, when, reached, release: releasePromise });
      return { reached: reachedPromise, release };
    },
    close: () => new Promise<void>(resolve => { https.close(() => resolve()); https.closeAllConnections(); }),
  };
  return fake;
}

export type FakeGitHub = Awaited<ReturnType<typeof startGitHub>>;
