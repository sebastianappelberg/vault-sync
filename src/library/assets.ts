import type { Chunks } from "./chunks";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { API, UPLOADS, apiHeaders, freshHeaders, header, type Http } from "../github/http";
import { SyncError } from "../sync/error";
import { sha256Hex } from "../sync/hash";
import { check, filename, type RecordEntry } from "./index";

export const CHUNK = 5 * 1024 * 1024;
export const digest = sha256Hex;
type Asset = { id: number; name: string; state: string; size: number; digest: string };
type Release = { id: number; tag_name: string; draft: boolean; assets: Asset[] };

/** What any book that needs a new release asks GitHub for. An upload asks for an asset name, a download
 * for a release and name. Books with the same content share those. */
export const RELEASE = "release";

/** The message can name a file, so what the failure concerns is kept apart from the text: every file that
 * needs what GitHub was asked for (`shared`), or else every file. */
export class AssetError extends SyncError {
  constructor(message: string, readonly shared?: string) { super(message); }
}

export class Assets {
  private releases?: Release[];
  constructor(private http: Http, private repo: string, private token: string,
    private identity: () => Promise<void>, private progress: (message: string) => void) {}

  refresh() { this.releases = undefined; }

  // The original error may hold request details, so it goes no further.
  private async send(request: Parameters<Http>[0]) {
    try { return await this.http(request); }
    catch { throw new SyncError("Could not reach GitHub. Check the network connection."); }
  }

  private async pages<T extends { id: number }>(path: string) {
    const rows: T[] = [], seen = new Set<number>();
    for (let page = 1; ; page++) {
      const result = await this.send({ url: API + "/repos/" + this.repo + path + "?per_page=100&page=" + page,
        headers: freshHeaders(this.token) });
      if (result.status !== 200)
        throw new SyncError(`GitHub HTTP ${result.status}. Check repository access and rate limits.`);
      const items = JSON.parse(result.text) as T[];
      check(Array.isArray(items));
      for (const item of items) {
        check(Number.isSafeInteger(item.id) && item.id > 0 && !seen.has(item.id));
        seen.add(item.id);
        rows.push(item);
      }
      if (items.length < 100) return rows;
    }
  }

  // Every file needs this listing, so its failure is never about one of them.
  private async catalog() {
    try { return this.releases ??= await this.list(); }
    catch (error) {
      throw new AssetError(error instanceof SyncError ? error.message
        : "Incomplete or unexpected GitHub response. Library sync stopped.");
    }
  }

  private async list() {
    const releases = (await this.pages<Release>("/releases"))
      .filter(r => typeof r.tag_name === "string" && /^library-\d{4}$/.test(r.tag_name));
    check(new Set(releases.map(r => r.tag_name)).size === releases.length);
    for (const r of releases) {
      check(r.draft === false && r.tag_name !== "library-0000");
      r.assets = await this.pages<Asset>("/releases/" + r.id + "/assets");
    }
    return releases.sort((a,b) => b.tag_name.localeCompare(a.tag_name));
  }

  async verify(entry: RecordEntry) {
    const [tag, name] = entry.asset.split("/");
    const release = (await this.catalog()).find(r => r.tag_name === tag);
    const matches = release?.assets.filter(a => a.name === name);
    const asset = matches?.[0];
    try {
      check(matches?.length === 1 && asset?.state === "uploaded" && asset.size === entry.size &&
        asset.digest === "sha256:" + entry.sha256);
    } catch (error) { throw new AssetError((error as Error).message, entry.asset); }
    return asset.id;
  }

  /** With `once`, the file is sent at most once and no request is repeated. The caller backs off instead.
   * `start` can refuse each release or upload right before it is sent, and `asking` whatever is shared
   * with other files before anything is asked of GitHub for it. */
  async ensure(path: string, bytes: Uint8Array, hash: string, once = false, start?: () => void,
    asking?: (shared: string) => void): Promise<RecordEntry> {
    const name = filename(path, hash);
    let failure = new AssetError("", name);
    let requestedTag: string | undefined;
    let refusedTarget: string | undefined;
    let sent = false;
    // Six mutation attempts, each followed by a fresh listing, including the last.
    for (let attempt = 0; ; attempt++) {
      const releases = await this.catalog();
      const existing = releases.find(r => r.assets.some(a => a.name === name && a.state !== "starter"));
      if (existing) {
        const entry = { sha256: hash, size: bytes.length, asset: existing.tag_name + "/" + name };
        await this.verify(entry);
        return entry;
      }
      const last = releases[0];
      // GitHub reserves even a failed upload's name within that release.
      // Leave the starter untouched and retry under the next library tag.
      const create = !last || last.assets.length >= 1000 || last.assets.some(a => a.name === name);
      const number = last ? Number(last.tag_name.slice(8)) + 1 : 1;
      check(!create || number <= 9999);
      const tag = "library-" + String(number).padStart(4,"0");
      const target = create ? tag : String(last.id);
      if (attempt === 6 && requestedTag && releases.some(r => r.tag_name === requestedTag))
        throw new SyncError("Library upload pending for " + path + ". The release exists. It is safe to retry Sync now.");
      if (attempt === 6 || target === refusedTarget || once && sent) throw failure;
      asking?.(name);
      if (create) asking?.(RELEASE);
      await this.identity();
      start?.();
      requestedTag = create ? tag : undefined;
      sent ||= !create;
      this.progress(create ? "Creating library release" : "Uploading " + path);
      this.releases = undefined;
      // Re-list after every mutation, even when the response was lost.
      let status: number | undefined;
      try {
        const response = await this.http(create ? {
          url: API + "/repos/" + this.repo + "/releases", method: "POST", headers: apiHeaders(this.token),
          contentType: "application/json", body: JSON.stringify({ tag_name: tag,
            target_commitish: "main", make_latest: "false" }),
        } : {
          url: UPLOADS + "/repos/" + this.repo + "/releases/" + last.id + "/assets?name=" + name,
          method: "POST", headers: apiHeaders(this.token), contentType: "application/octet-stream", body: bytes.slice().buffer,
        });
        status = response.status;
      } catch { /* Transport errors may contain secrets. Confirm via the listing. */ }
      const step = create ? "Library release creation" : "Library upload";
      const reason = status === undefined ? "No response received" : "GitHub HTTP " + status;
      const hint = status === 401 || status === 403 || status === 404
        ? "Check repository access and Contents read/write permission. GitHub may also limit requests."
        : status === 413 ? "The upload was rejected as too large."
        : status === 422 ? "Check for a conflicting release tag or asset name."
        : "Check the connection and retry Sync now.";
      // Other books can wait for the same thing, so don't name the one that asked first. A 404 means that
      // the upload's release is gone or out of reach, which is the same for the next book.
      failure = new AssetError(step + " unconfirmed" + (create || once ? "" : " for " + path) + ". " + reason + ". " + hint,
        create ? RELEASE : status === undefined || [401, 403, 404, 429].includes(status) || status >= 500 ? undefined : name);
      // A concurrent release or starter can change the next target. Otherwise
      // don't send the same rejected request (potentially a large file) again.
      refusedTarget = once || status !== undefined && status >= 400 && status < 500 ? target : undefined;
    }
  }

  /** One range, from the cache or from GitHub. `start` can refuse the request. */
  private async range(id: number, entry: RecordEntry, offset: number, ranged: boolean, cache?: Chunks, start?: () => void) {
    const end = ranged ? Math.min(entry.size, offset + CHUNK) - 1 : entry.size - 1;
    const length = end - offset + 1;
    const saved = await cache?.read(offset, length);
    if (saved) return { data: saved, reused: true };
    start?.();
    this.progress("Downloading library bytes " + offset + "–" + end + " of " + entry.size);
    const headers = apiHeaders(this.token, "application/octet-stream");
    if (ranged) headers.Range = "bytes=" + offset + "-" + end;
    const response = await this.send({ url: API + "/repos/" + this.repo + "/releases/assets/" + id, headers });
    if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500)
      throw new SyncError(`GitHub HTTP ${response.status}. Check repository access and rate limits.`);
    const declared = header(response, "content-length");
    if (response.status !== (ranged ? 206 : 200) || response.arrayBuffer.byteLength !== length ||
        declared !== undefined && declared !== String(length) ||
        ranged && header(response, "content-range") !== "bytes " + offset + "-" + end + "/" + entry.size)
      throw new AssetError("Incomplete library transfer or ignored byte range (GitHub HTTP " + response.status +
        "). Retry from a computer.", entry.asset);
    await cache?.save(offset, response.arrayBuffer);
    return { data: response.arrayBuffer, reused: false };
  }

  async cacheRanges(
    entry: RecordEntry,
    cache: Chunks,
    checkpoint: () => Promise<"continue" | "replan" | "stop">,
    start?: () => void,
  ): Promise<"done" | "replan" | "stop"> {
    if (entry.size <= CHUNK) return "done";
    const id = await this.verify(entry);
    for (let offset = 0; offset < entry.size; offset += CHUNK) {
      const { reused } = await this.range(id, entry, offset, true, cache, start);
      if (reused || offset + CHUNK >= entry.size) continue;
      const action = await checkpoint();
      if (action !== "continue") return action;
    }
    return "done";
  }

  async download(entry: RecordEntry, ranged: boolean, append: (chunk: ArrayBuffer) => Promise<void>, cache?: Chunks,
    start?: () => void) {
    const id = await this.verify(entry);
    const hash = sha256.create();
    for (let offset = 0; offset < entry.size;) {
      const { data, reused } = await this.range(id, entry, offset, ranged, cache, start);
      if (reused) this.progress("Reusing verified bytes " + offset + "–" + (offset + data.byteLength - 1) + " of " + entry.size);
      hash.update(new Uint8Array(data));
      await append(data);
      offset += data.byteLength;
    }
    if (bytesToHex(hash.digest()) !== entry.sha256) {
      await cache?.clear();
      throw new AssetError("Library SHA-256 mismatch. Discarded cached ranges. Check GitHub and retry.", entry.asset);
    }
  }
}
