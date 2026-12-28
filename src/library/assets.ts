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

export class Assets {
  private releases?: Release[];
  constructor(private http: Http, private repo: string, private token: string,
    private identity: () => Promise<void>, private progress: (message: string) => void) {}

  refresh() { this.releases = undefined; }

  private async pages<T extends { id: number }>(path: string) {
    const rows: T[] = [], seen = new Set<number>();
    for (let page = 1; ; page++) {
      const result = await this.http({ url: API + "/repos/" + this.repo + path + "?per_page=100&page=" + page,
        headers: freshHeaders(this.token) });
      check(result.status === 200);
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

  private async catalog() {
    if (this.releases) return this.releases;
    const releases = (await this.pages<Release>("/releases"))
      .filter(r => typeof r.tag_name === "string" && /^library-\d{4}$/.test(r.tag_name));
    check(new Set(releases.map(r => r.tag_name)).size === releases.length);
    for (const r of releases) {
      check(r.draft === false && r.tag_name !== "library-0000");
      r.assets = await this.pages<Asset>("/releases/" + r.id + "/assets");
    }
    return this.releases = releases.sort((a,b) => b.tag_name.localeCompare(a.tag_name));
  }

  async verify(entry: RecordEntry) {
    const [tag, name] = entry.asset.split("/");
    const release = (await this.catalog()).find(r => r.tag_name === tag);
    const matches = release?.assets.filter(a => a.name === name);
    const asset = matches?.[0];
    check(matches?.length === 1 && asset?.state === "uploaded" && asset.size === entry.size &&
      asset.digest === "sha256:" + entry.sha256);
    return asset.id;
  }

  async ensure(path: string, bytes: Uint8Array, hash: string): Promise<RecordEntry> {
    const name = filename(path, hash);
    let failure = "";
    let requestedTag: string | undefined;
    let refusedTarget: string | undefined;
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
      if (attempt === 6 || target === refusedTarget) throw new SyncError(failure);
      await this.identity();
      requestedTag = create ? tag : undefined;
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
      failure = step + " unconfirmed for " + path + ". " + reason + ". " + hint;
      // A concurrent release or starter can change the next target. Otherwise
      // don't send the same rejected request (potentially a large file) again.
      refusedTarget = status !== undefined && status >= 400 && status < 500 ? target : undefined;
    }
  }

  async download(entry: RecordEntry, ranged: boolean, append: (chunk: ArrayBuffer) => Promise<void>, cache?: Chunks) {
    const id = await this.verify(entry);
    const hash = sha256.create();
    for (let start = 0; start < entry.size;) {
      const end = ranged ? Math.min(entry.size, start + CHUNK) - 1 : entry.size - 1;
      const length = end - start + 1;
      const saved = await cache?.read(start, length);
      if (saved) {
        this.progress("Reusing verified bytes " + start + "–" + end + " of " + entry.size);
        hash.update(new Uint8Array(saved));
        await append(saved);
        start += length;
        continue;
      }
      this.progress("Downloading library bytes " + start + "–" + end + " of " + entry.size);
      const headers = apiHeaders(this.token, "application/octet-stream");
      if (ranged) headers.Range = "bytes=" + start + "-" + end;
      const response = await this.http({ url: API + "/repos/" + this.repo + "/releases/assets/" + id, headers });
      const declared = header(response, "content-length");
      if (response.status !== (ranged ? 206 : 200) || response.arrayBuffer.byteLength !== length ||
          declared !== undefined && declared !== String(length) ||
          ranged && header(response, "content-range") !== "bytes " + start + "-" + end + "/" + entry.size)
        throw new SyncError("Incomplete library transfer or ignored byte range. Retry from a computer.");
      await cache?.save(start, response.arrayBuffer);
      hash.update(new Uint8Array(response.arrayBuffer));
      await append(response.arrayBuffer);
      start += length;
    }
    if (bytesToHex(hash.digest()) !== entry.sha256) {
      await cache?.clear();
      throw new SyncError("Library SHA-256 mismatch. Discarded cached ranges. Check GitHub and retry.");
    }
  }
}
