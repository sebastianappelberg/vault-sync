import { bytesEqual, sha256Hex } from "./bytes";
import { API, apiHeaders, header, UPLOADS, type Http, type HttpResponse } from "../github/http";
import { redact, safeText } from "../github/redact";

/**
 * Diagnostics answer the questions only a real device can: how large a
 * release asset `requestUrl` can upload and download, whether private asset
 * downloads survive GitHub's redirect, and which file, protocol and secret
 * APIs exist. It runs on a throwaway test repository. It never deletes
 * anything there: the draft releases it creates are listed for the owner to
 * delete on GitHub. Nothing here imports Obsidian; the plugin passes a host.
 */

export interface DiagnosticsFiles {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  /** Absent before Obsidian 1.12.3. */
  appendBinary?: (path: string, data: ArrayBuffer) => Promise<void>;
  remove(path: string): Promise<void>;
  mkdir(path: string): Promise<void>;
  /** The WebView's URL for a file. It holds the full path, so it never goes into a report. */
  getResourcePath?: (path: string) => string;
}

/** Each may throw: the run reports that as the check's result. A null `ok` is informational. */
export interface BrowserChecks {
  indexedDbStrict?: () => Promise<{ ok: boolean; detail: string }>;
  webLocks?: () => Promise<{ ok: boolean; detail: string }>;
  storagePersisted?: () => Promise<{ ok: boolean | null; detail: string }>;
  shareFile?: () => { ok: boolean | null; detail: string };
}

export interface DiagnosticsSecrets {
  setSecret(id: string, secret: string): void;
  getSecret(id: string): string | null;
  listSecrets(): string[];
}

export interface DiagnosticsHost {
  /** `requestUrl` with `throw: false`. */
  http: Http;
  /** The web `fetch`, to compare with `requestUrl` and to try streaming. */
  fetch?: typeof fetch;
  files: DiagnosticsFiles;
  secrets: DiagnosticsSecrets | null;
  /** A scratch folder inside the plugin's folder. */
  scratchDir: string;
  /** Facts about the device, for the report header. */
  environment: Record<string, string>;
  /** Whether the `obsidian://` handler was registered. */
  protocolRegistered: boolean;
  /** Where the vault is stored, as a label from `classifyVaultStorage`, never a path. */
  vaultStorage?: { ok: boolean | null; detail: string };
  browserChecks?: BrowserChecks;
  now(): number;
  progress(text: string): void;
}

export interface DiagnosticsOptions {
  owner: string;
  repo: string;
  token: string;
  /** Upload sizes in MB, smallest first. Stops at the first failure. */
  sizesMB: number[];
  /** Sizes for the file API test. */
  fileSizesMB?: number[];
}

interface Check {
  section: string;
  name: string;
  ok: boolean | null;
  detail: string;
  ms?: number;
}

export interface DiagnosticsReport {
  startedAt: string;
  environment: Record<string, string>;
  checks: Check[];
  largestUploadMB: number | null;
  largestDownloadMB: number | null;
  /** The step a previous run was in when it stopped without finishing, e.g. because the app ran out of memory. */
  previousRunStoppedAt: string | null;
  /** The draft releases left on GitHub for the owner to delete, as listed when the run ended. */
  draftsLeft?: string[];
}

/** What a run saves before each step. If the run never finishes, this is what the next open shows. */
export interface Checkpoint {
  step: string;
  at: string;
  report: DiagnosticsReport;
}

/** What reading the draft release list found. Only `absent` means there is verifiably no list. */
type DraftsRead = { state: "absent" } | { state: "found"; releases: ReleaseRecord[] } | { state: "unreadable"; reason: string };

/** A draft release Diagnostics created, or may have created (its creation answer never arrived). */
export interface ReleaseRecord {
  owner: string;
  repo: string;
  /** The draft's tag name, unique to the run: how the owner finds it on GitHub. */
  tag: string;
  /** Set once GitHub's answer to creating it arrived. */
  id?: number;
}

/** "owner/repo: draft tagged … (release 123)", for the report and the dialog. */
export function describeDraft(r: ReleaseRecord): string {
  return `${r.owner}/${r.repo}: draft "${DRAFT_NAME}" tagged ${r.tag} (${r.id === undefined ? "its id never arrived; it may not exist" : `release ${r.id}`})`;
}

/**
 * Names the kind of storage the vault is in, by the same rules as the sync
 * engine's guard. The label is fixed text: it never holds any of the path.
 */
export function classifyVaultStorage(
  rawPath: string,
  platform: { isDesktopApp?: boolean; isIosApp?: boolean; isAndroidApp?: boolean },
): { ok: boolean | null; label: string } {
  if (platform.isDesktopApp) return { ok: true, label: "desktop" };
  const path = rawPath.replace(/^file:\/\//, "");
  if (platform.isIosApp) {
    // eslint-disable-next-line no-control-regex -- control characters are refused on purpose
    const safe = !/(^|\/)\.\.(\/|$)/.test(path) && !/[\x00-\x1f]/.test(path);
    if (safe && /^(?:\/private)?\/var\/mobile\/Containers\/Data\/Application\/[^/]+\/Documents\/[^/]/.test(path)) {
      return { ok: true, label: "iOS local (On My iPhone/iPad)" };
    }
    if (/\/Mobile Documents\//.test(path) || path.includes("iCloud~md~obsidian")) {
      return { ok: false, label: "iOS iCloud Drive (unsupported — move vault to On My iPhone/iPad)" };
    }
    return { ok: false, label: "iOS other location (unsupported)" };
  }
  if (platform.isAndroidApp) {
    return /^\/storage\/emulated\/\d+\//.test(path)
      ? { ok: true, label: "Android internal shared storage" }
      : { ok: false, label: "Android other location (unsupported)" };
  }
  return { ok: null, label: "unknown" };
}

const MB = 1024 * 1024;
const PROGRESS_FILE = "progress.json";
/**
 * The draft releases Diagnostics created and the owner hasn't forgotten yet.
 * A draft is added before its creation request (and read back), so a lost
 * answer can't leave one unlisted. Progress saves never rewrite it.
 */
const DRAFTS_FILE = "drafts.json";
const DRAFT_NAME = "Forge Vault Sync diagnostics (safe to delete)";

class TestDataGenerator {
  private x: number;

  constructor(seed: number) {
    this.x = seed >>> 0 || 1;
  }

  nextWords(count: number): Uint32Array<ArrayBuffer> {
    const words = new Uint32Array(count);
    let x = this.x;
    for (let i = 0; i < words.length; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      words[i] = x >>> 0;
    }
    this.x = x;
    return words;
  }
}

/** Deterministic test bytes, so a download can be checked against what was uploaded. */
export function testData(bytes: number, seed: number): Uint8Array {
  const words = new TestDataGenerator(seed).nextWords(Math.ceil(bytes / 4));
  return new Uint8Array(words.buffer, 0, bytes);
}

/**
 * The bytes of `testData(…, seed)`, produced and compared a piece at a time, so
 * a download of any size can be checked as it arrives without holding a copy.
 */
export class TestDataStream {
  private readonly generator: TestDataGenerator;
  private block = new Uint8Array(0);
  private at = 0;

  constructor(seed: number) {
    this.generator = new TestDataGenerator(seed);
  }

  /** Whether `chunk` equals the next bytes of the test data; consumes them either way. */
  matches(chunk: Uint8Array): boolean {
    let same = true;
    let i = 0;
    while (i < chunk.byteLength) {
      if (this.at === this.block.byteLength) this.refill();
      const n = Math.min(chunk.byteLength - i, this.block.byteLength - this.at);
      for (let k = 0; k < n && same; k++) if (chunk[i + k] !== this.block[this.at + k]) same = false;
      i += n;
      this.at += n;
    }
    return same;
  }

  private refill(): void {
    const words = this.generator.nextWords(64 * 1024);
    this.block = new Uint8Array(words.buffer);
    this.at = 0;
  }
}

/** The seed of the test data uploaded as the `sizeMB` asset. */
const assetSeed = (sizeMB: number) => 1000 + sizeMB;

/**
 * An error's name and message only (never its request or headers). Redacted
 * before it's shortened, so a cut can't leave part of a key behind.
 */
function errorText(error: unknown, secrets: readonly string[]): string {
  return safeText(error instanceof Error ? `${error.name}: ${error.message}` : String(error), secrets, 300);
}

/** The only error names `errorType` reports: anything else could be private text. */
const STANDARD_ERRORS: ReadonlySet<string> = new Set([
  "Error", "TypeError", "RangeError", "SyntaxError", "URIError", "AbortError", "NetworkError", "SecurityError", "NotAllowedError",
  "NotFoundError", "NotReadableError", "NotSupportedError", "InvalidStateError", "QuotaExceededError", "DataError", "TimeoutError", "DOMException",
]);

/** An error's standard type only, for errors whose message or name may quote any part of a private path or URL. */
function errorType(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return STANDARD_ERRORS.has(name) ? name : "Error";
}

/** The status and GitHub's `message`, rather than the raw body. */
function responseText(response: HttpResponse, secrets: readonly string[]): string {
  let message = "";
  try {
    const parsed = (JSON.parse(response.text) as { message?: unknown } | null)?.message;
    message = typeof parsed === "string" ? safeText(parsed, secrets, 200) : "";
  } catch {
    // Not JSON (an HTML error page, say): only the status is reported, never the raw body.
    message = "";
  }
  return `HTTP ${response.status}${message ? `: ${message}` : ""}`;
}

function failureText(result: { error?: unknown; value?: HttpResponse }, secrets: readonly string[]): string {
  return result.error ? errorText(result.error, secrets) : responseText(result.value!, secrets);
}

/** The parsed body, or null if it isn't JSON. Never throws an error that quotes the body. */
function parseJson<T>(response: HttpResponse): T | null {
  try {
    return JSON.parse(response.text) as T;
  } catch {
    return null;
  }
}

/** A random suffix, so no two runs (and no other release) share a tag. */
function runId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

interface ReleaseInfo {
  id?: unknown;
  tag_name?: unknown;
  name?: unknown;
  draft?: unknown;
}

function isReleaseId(id: unknown): id is number {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}


function rate(bytes: number, ms: number): string {
  return ms > 0 ? `${((bytes / MB) / (ms / 1000)).toFixed(1)} MB/s` : "";
}

/** Copies a view into a standalone ArrayBuffer of exactly its length. */
function exactBuffer(data: Uint8Array): ArrayBuffer {
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength && data.buffer instanceof ArrayBuffer) return data.buffer;
  return data.slice().buffer;
}

export class DiagnosticsRunner {
  private readonly checks: Check[] = [];
  private readonly progressPath: string;
  private readonly draftsPath: string;
  private secrets: string[] = [];
  private report: DiagnosticsReport | null = null;

  constructor(private readonly host: DiagnosticsHost) {
    this.progressPath = `${host.scratchDir}/${PROGRESS_FILE}`;
    this.draftsPath = `${host.scratchDir}/${DRAFTS_FILE}`;
  }

  /**
   * The checkpoint of a run that never finished, if any: its partial report,
   * with `previousRunStoppedAt` set.
   */
  async loadCheckpoint(): Promise<Checkpoint | null> {
    const checkpoint = await this.readCheckpoint();
    if (checkpoint) {
      checkpoint.report.previousRunStoppedAt = null;
      checkpoint.report.checks.push({
        section: "Stopped",
        name: "the run stopped without finishing",
        ok: false,
        detail: `during: ${checkpoint.step} (${checkpoint.at})`,
      });
    }
    return checkpoint;
  }

  /** The checkpoint as saved, or null if there is none (or it's unreadable: progress is a nicety). */
  private async readCheckpoint(): Promise<Checkpoint | null> {
    try {
      if (!(await this.host.files.exists(this.progressPath))) return null;
      const saved = JSON.parse(await this.host.files.read(this.progressPath)) as Checkpoint;
      return saved.report && Array.isArray(saved.report.checks) ? { step: saved.step, at: saved.at, report: saved.report } : null;
    } catch {
      return null;
    }
  }

  /**
   * The list of draft releases left on GitHub. `absent` only when its file
   * verifiably doesn't exist: a read error or damaged content is
   * `unreadable`, never taken for "none", so the list is never overwritten.
   */
  async loadDrafts(): Promise<DraftsRead> {
    let text: string;
    try {
      if (!(await this.host.files.exists(this.draftsPath))) return { state: "absent" };
      text = await this.host.files.read(this.draftsPath);
    } catch (error) {
      return { state: "unreadable", reason: `couldn't read ${this.draftsPath} (${errorText(error, this.secrets)})` };
    }
    let saved: { releases?: unknown } | null;
    try {
      saved = JSON.parse(text) as { releases?: unknown } | null;
    } catch {
      saved = null;
    }
    const list = saved?.releases;
    const valid = (r: unknown): r is ReleaseRecord => {
      const x = r as Partial<ReleaseRecord> | null;
      return !!x && typeof x.owner === "string" && typeof x.repo === "string" && typeof x.tag === "string" && !!x.tag && (x.id === undefined || isReleaseId(x.id));
    };
    if (!Array.isArray(list) || !list.every(valid)) return { state: "unreadable", reason: `${this.draftsPath} is damaged` };
    return { state: "found", releases: list.map((r) => ({ owner: r.owner, repo: r.repo, tag: r.tag, ...(r.id === undefined ? {} : { id: r.id }) })) };
  }

  /** Saves the list and returns whether it reads back exactly. */
  private async saveDrafts(releases: ReleaseRecord[]): Promise<boolean> {
    try {
      await this.host.files.write(this.draftsPath, JSON.stringify({ releases }));
      const back = await this.loadDrafts();
      return back.state === "found" && JSON.stringify(back.releases) === JSON.stringify(releases);
    } catch {
      return false;
    }
  }

  /**
   * Forgets every listed draft, deleting nothing on GitHub: for after the
   * owner has deleted them there. Returns null once the list is verifiably
   * gone, or why it's still there.
   */
  async forgetDrafts(): Promise<string | null> {
    const files = this.host.files;
    try {
      if (await files.exists(this.draftsPath)) await files.remove(this.draftsPath);
      if (await files.exists(this.draftsPath)) return `${this.draftsPath} is still there after removing it`;
    } catch (error) {
      return `couldn't remove ${this.draftsPath} (${errorText(error, this.secrets)})`;
    }
    return null;
  }

  async run(options: DiagnosticsOptions): Promise<DiagnosticsReport> {
    this.secrets = [options.token];
    const startedAt = new Date(this.host.now()).toISOString();
    await this.ensureScratch();
    const previous = await this.readCheckpoint();
    const report: DiagnosticsReport = {
      startedAt,
      environment: this.host.environment,
      checks: this.checks,
      largestUploadMB: null,
      largestDownloadMB: null,
      previousRunStoppedAt: previous ? `${previous.step} (${previous.at})` : null,
    };
    this.report = report;

    this.checkSecrets();
    this.add("Protocol handler", "obsidian:// handler registered", this.host.protocolRegistered, this.host.protocolRegistered ? "tap the test link to confirm it opens" : "");
    const fileOk = await this.checkFiles(options.fileSizesMB ?? options.sizesMB.filter((s) => s <= 100));
    await this.checkBrowser();
    await this.checkGitHub(options, report, fileOk);

    const drafts = await this.loadDrafts();
    if (drafts.state === "found" && drafts.releases.length > 0) report.draftsLeft = drafts.releases.map(describeDraft);
    await this.mark(null);
    return report;
  }

  // ---- bookkeeping -------------------------------------------------------

  private add(section: string, name: string, ok: boolean | null, detail: string, ms?: number): Check {
    const check: Check = { section, name, ok, detail: redact(detail, this.secrets), ...(ms === undefined ? {} : { ms: Math.round(ms) }) };
    this.checks.push(check);
    return check;
  }

  private async timed<T>(fn: () => Promise<T>): Promise<{ value?: T; error?: unknown; ms: number }> {
    const start = this.host.now();
    try {
      const value = await fn();
      return { value, ms: this.host.now() - start };
    } catch (error) {
      return { error, ms: this.host.now() - start };
    }
  }

  private async ensureScratch(): Promise<void> {
    if (!(await this.host.files.exists(this.host.scratchDir))) await this.host.files.mkdir(this.host.scratchDir);
  }

  /**
   * Saves the current step, the results so far and any draft release on disk,
   * so a crash (e.g. out of memory) is visible as soon as Diagnostics opens
   * again. Removed when the run finishes.
   */
  private async mark(step: string | null): Promise<void> {
    this.host.progress(step ?? "Done");
    try {
      if (step) await this.writeCheckpoint(step);
      else if (await this.host.files.exists(this.progressPath)) await this.host.files.remove(this.progressPath);
    } catch {
      // Progress is a nicety; the run continues without it.
    }
  }

  private async writeCheckpoint(step: string): Promise<void> {
    if (!this.report) return;
    // The draft release has its own files; a cut-short progress save can't lose it.
    const checkpoint: Checkpoint = { step, at: new Date(this.host.now()).toISOString(), report: this.report };
    await this.host.files.write(this.progressPath, JSON.stringify(checkpoint));
  }

  // ---- secret storage ----------------------------------------------------

  private checkSecrets(): void {
    const s = "Secret storage";
    const secrets = this.host.secrets;
    if (!secrets) {
      this.add(s, "app.secretStorage", false, "not available (needs Obsidian 1.11.4 or later)");
      return;
    }
    try {
      const id = "forge-vault-sync-diagnostics";
      const value = `check-${this.host.now()}`;
      secrets.setSecret(id, value);
      const back = secrets.getSecret(id);
      const listed = secrets.listSecrets().includes(id);
      // A mismatch is described, never quoted: the value read back could be any stored secret.
      const detail = back === value ? (listed ? "round trip ok" : "not listed") : back === null ? "read back nothing" : "read back a different value";
      this.add(s, "set, get and list a secret", back === value && listed, detail);
      secrets.setSecret(id, "");
    } catch (error) {
      this.add(s, "set, get and list a secret", false, errorText(error, this.secrets));
    }
  }

  // ---- file API ------------------------------------------------------------

  /** Returns the largest size in MB that wrote and read back correctly. */
  private async checkFiles(sizesMB: number[]): Promise<number> {
    const s = "Files";
    const files = this.host.files;
    const path = `${this.host.scratchDir}/file-test.bin`;
    let largest = 0;
    for (const size of sizesMB) {
      await this.mark(`writeBinary/readBinary ${size} MB`);
      const data = testData(size * MB, 7 + size);
      const expected = await sha256Hex(data);
      const write = await this.timed(() => files.writeBinary(path, exactBuffer(data)));
      if (write.error) {
        this.add(s, `writeBinary ${size} MB`, false, errorText(write.error, this.secrets), write.ms);
        break;
      }
      const read = await this.timed(() => files.readBinary(path));
      if (read.error || !read.value) {
        this.add(s, `writeBinary + readBinary ${size} MB`, false, `read failed: ${errorText(read.error, this.secrets)}`, write.ms + read.ms);
        break;
      }
      const same = read.value.byteLength === data.byteLength && (await sha256Hex(read.value)) === expected;
      this.add(s, `writeBinary + readBinary ${size} MB`, same, `write ${Math.round(write.ms)} ms, read ${Math.round(read.ms)} ms${same ? "" : ", content differs"}`, write.ms + read.ms);
      if (!same) break;
      largest = size;
    }
    if (files.appendBinary) {
      await this.mark("appendBinary");
      const append = files.appendBinary;
      // Four different chunks, so the readback shows each landed intact and in order, not just the length.
      const chunks = [0, 1, 2, 3].map((i) => testData(MB, 99 + i));
      const result = await this.timed(async () => {
        await files.writeBinary(path, new ArrayBuffer(0));
        for (const chunk of chunks) await append(path, exactBuffer(chunk));
        const back = new Uint8Array(await files.readBinary(path));
        if (back.byteLength !== 4 * MB) return `${back.byteLength} bytes, expected ${4 * MB}`;
        for (let i = 0; i < chunks.length; i++) {
          if (!bytesEqual(back.subarray(i * MB, (i + 1) * MB), chunks[i]!)) return `${back.byteLength} bytes, but chunk ${i + 1} differs`;
        }
        return null;
      });
      const ok = !result.error && result.value === null;
      const detail = result.error ? errorText(result.error, this.secrets) : (result.value ?? `${4 * MB} bytes, each chunk intact and in order`);
      this.add(s, "appendBinary 4 × 1 MB", ok, detail, result.ms);
    } else {
      this.add(s, "appendBinary", false, "not available (needs Obsidian 1.12.3 or later)");
    }
    try {
      await files.remove(path);
    } catch {
      // already gone
    }
    await this.checkResource();
    return largest;
  }

  /**
   * Whether the WebView serves a vault file over its local URL, which is how
   * library files are hashed on mobile. The URL holds the vault's full path,
   * so only its scheme and host are ever reported.
   */
  private async checkResource(): Promise<void> {
    const { files, fetch: fetchFn } = this.host;
    if (!files.getResourcePath || !fetchFn) return;
    const s = "Files";
    const name = "stream a 1 MB file from its resource URL";
    const path = `${this.host.scratchDir}/resource-test.bin`;
    await this.mark(name);
    const data = testData(MB, 211);
    let origin = "";
    let step = "writing the file";
    try {
      const result = await this.timed(async (): Promise<string | null> => {
        await files.writeBinary(path, exactBuffer(data));
        step = "getting its URL";
        const url = new URL(files.getResourcePath!(path));
        origin = `${url.protocol}//${url.hostname}`;
        // As in Notes.localHash: only the app's own resource handler is asked.
        if (url.hostname !== "localhost" || !["http:", "https:", "capacitor:"].includes(url.protocol)) return "unsupported scheme or host";
        step = "fetching it";
        const response = await fetchFn(url, { redirect: "error", credentials: "omit", cache: "no-store" });
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel().catch(() => {});
          return `HTTP ${response.status}${response.body ? "" : ", no body stream"}`;
        }
        step = "reading the stream";
        const reader = response.body.getReader();
        const received = new Uint8Array(MB);
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (total + value.byteLength > MB) return `more than the expected ${MB} bytes`;
            received.set(value, total);
            total += value.byteLength;
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
        step = "comparing the content";
        if (total !== MB) return `${total} bytes, expected ${MB}`;
        return (await sha256Hex(received)) === (await sha256Hex(data)) ? null : "content differs";
      });
      const ok = result.value === null;
      const outcome = "error" in result ? `${step} failed (${errorType(result.error)})` : (result.value ?? `${MB} bytes, content matches`);
      this.add(s, name, ok, origin ? `${origin}: ${outcome}` : outcome, result.ms);
    } finally {
      try {
        await files.remove(path);
      } catch {
        // already gone
      }
    }
  }

  // ---- storage and browser APIs --------------------------------------------

  private async checkBrowser(): Promise<void> {
    const s = "Storage and browser APIs";
    const { vaultStorage, browserChecks: checks } = this.host;
    if (vaultStorage) this.add(s, "vault location", vaultStorage.ok, vaultStorage.detail);
    if (!checks) return;
    /** `thrown` is the result if the check itself throws. */
    const run = async (name: string, check: (() => { ok: boolean | null; detail: string } | Promise<{ ok: boolean | null; detail: string }>) | undefined, thrown: false | null = false) => {
      if (!check) return;
      await this.mark(name);
      const result = await this.timed(async () => check());
      if (result.value) this.add(s, name, result.value.ok, result.value.detail, result.ms);
      else this.add(s, name, thrown, errorText(result.error, this.secrets), result.ms);
    };
    await run("IndexedDB strict durability", checks.indexedDbStrict);
    await run("Web Locks", checks.webLocks);
    await run("persistent storage", checks.storagePersisted);
    await run("share a file", checks.shareFile, null); // informational: sync doesn't need it
  }

  // ---- GitHub ----------------------------------------------------------------

  private async api(method: string, path: string, token: string, body?: unknown, accept?: string): Promise<HttpResponse> {
    return this.host.http({
      url: `${API}${path}`,
      method,
      headers: apiHeaders(token, accept),
      ...(body === undefined ? {} : { body: JSON.stringify(body), contentType: "application/json" }),
    });
  }

  private async checkGitHub(options: DiagnosticsOptions, report: DiagnosticsReport, fileLimitMB: number): Promise<void> {
    const s = "GitHub";
    const { owner, repo, token } = options;
    const base = `/repos/${owner}/${repo}`;

    await this.mark("repository access");
    const access = await this.timed(() => this.api("GET", base, token));
    if (access.error || access.value!.status !== 200) {
      const detail = failureText(access, this.secrets);
      this.add(s, "read the test repository", false, detail, access.ms);
      return;
    }
    const info = parseJson<{ private?: boolean; permissions?: { push?: boolean } }>(access.value!) ?? {};
    const expires = header(access.value!, "github-authentication-token-expiration");
    this.add(s, "read the test repository", true, `private: ${info.private}, can write: ${info.permissions?.push}, key expires: ${expires ?? "not reported"}`, access.ms);

    // A new list would overwrite the only one of drafts that may still be on GitHub.
    const listed = await this.loadDrafts();
    if (listed.state === "unreadable") {
      this.add(
        s,
        "create a draft release",
        false,
        `not created: the list of earlier test releases ${listed.reason}, and it's kept. Reopen Diagnostics to try reading it again, or, once you've deleted every "${DRAFT_NAME}" draft on GitHub, tap Forget it`,
      );
      return;
    }
    const earlier = listed.state === "found" ? listed.releases : [];

    // A tag unique to this run, listed on disk before the request: if the answer
    // is lost, the list still tells the owner which draft to look for on GitHub.
    const tag = `forge-vault-sync-diagnostics-${this.host.now()}-${runId()}`;
    await this.mark("create draft release");
    if (!(await this.saveDrafts([...earlier, { owner, repo, tag }]))) {
      this.add(s, "create a draft release", false, "not created: couldn't list it on this device first, and without that a lost answer could leave it on GitHub unnoticed");
      return;
    }
    const created = await this.timed(() => this.api("POST", `${base}/releases`, token, { tag_name: tag, name: DRAFT_NAME, draft: true }));
    const status = created.error ? null : created.value!.status;
    const createdInfo = status === 201 ? parseJson<ReleaseInfo>(created.value!) : null;
    const createdId = createdInfo?.id;
    if (!isReleaseId(createdId) || createdInfo?.tag_name !== tag || createdInfo.draft !== true) {
      if (status === 201) this.add(s, "create a draft release", false, "created, but GitHub's answer couldn't be read", created.ms);
      else this.add(s, "create a draft release", false, failureText(created, this.secrets), created.ms);
      // GitHub refused it: there is no draft, so it comes off the list. Otherwise (no answer, a server
      // error, an unreadable answer) it may exist, and stays listed for the owner to check.
      if (status !== null && status >= 400 && status < 500) await this.saveDrafts(earlier);
      return;
    }
    const release = { id: createdId };
    // If this save fails, the draft is still listed by its tag, which is how the owner finds it on GitHub.
    await this.saveDrafts([...earlier, { owner, repo, tag, id: release.id }]);
    this.add(s, "create a draft release", true, `release ${release.id}, left on GitHub for you to delete`, created.ms);

    const assets = await this.uploads(options, release.id, report);
    await this.downloads(options, assets, report, fileLimitMB, info.private === true);
    await this.fetchUpload(options, release.id);
  }

  private async uploads(options: DiagnosticsOptions, releaseId: number, report: DiagnosticsReport): Promise<{ id: number; sizeMB: number; sha256: string }[]> {
    const s = "Upload (requestUrl)";
    const assets: { id: number; sizeMB: number; sha256: string }[] = [];
    for (const size of options.sizesMB) {
      await this.mark(`requestUrl upload ${size} MB`);
      let data: Uint8Array | null = testData(size * MB, assetSeed(size));
      const sha256 = await sha256Hex(data);
      const url = `${UPLOADS}/repos/${options.owner}/${options.repo}/releases/${releaseId}/assets?name=${encodeURIComponent(`diagnostics-${size}MB.bin`)}`;
      const body = exactBuffer(data);
      data = null;
      const result = await this.timed(() =>
        this.host.http({ url, method: "POST", headers: apiHeaders(options.token), contentType: "application/octet-stream", body }),
      );
      if (result.error || result.value!.status !== 201) {
        const detail = failureText(result, this.secrets);
        this.add(s, `${size} MB`, false, detail, result.ms);
        break;
      }
      const asset = parseJson<{ id: number; size: number }>(result.value!);
      if (!asset) {
        this.add(s, `${size} MB`, false, "GitHub's answer couldn't be read", result.ms);
        break;
      }
      const ok = asset.size === size * MB;
      this.add(s, `${size} MB`, ok, `${rate(size * MB, result.ms)}${ok ? "" : `, GitHub stored ${asset.size} bytes`}`, result.ms);
      if (!ok) break;
      assets.push({ id: asset.id, sizeMB: size, sha256 });
      report.largestUploadMB = size;
    }
    return assets;
  }

  private async downloads(
    options: DiagnosticsOptions,
    assets: { id: number; sizeMB: number; sha256: string }[],
    report: DiagnosticsReport,
    fileLimitMB: number,
    repoIsPrivate: boolean,
  ): Promise<void> {
    const s = "Download (requestUrl)";
    const assetUrl = (id: number) => `${API}/repos/${options.owner}/${options.repo}/releases/assets/${id}`;
    /** The headers of the first intact requestUrl download: the only evidence of where its bytes came from. */
    let firstHeaders: Record<string, string> | null = null;
    for (const asset of assets) {
      await this.mark(`requestUrl download ${asset.sizeMB} MB`);
      const result = await this.timed(() =>
        this.host.http({ url: assetUrl(asset.id), method: "GET", headers: apiHeaders(options.token, "application/octet-stream") }),
      );
      if (result.error || result.value!.status !== 200) {
        const detail = failureText(result, this.secrets);
        this.add(s, `${asset.sizeMB} MB`, false, detail, result.ms);
        break;
      }
      const ok = (await sha256Hex(result.value!.arrayBuffer)) === asset.sha256;
      this.add(s, `${asset.sizeMB} MB`, ok, `${rate(asset.sizeMB * MB, result.ms)}${ok ? ", content matches" : ", content differs"}`, result.ms);
      if (!ok) break;
      if (asset === assets[0]) firstHeaders = result.value!.headers;
      report.largestDownloadMB = asset.sizeMB;
    }

    const largest = assets[assets.length - 1];
    if (!largest) return;
    if (firstHeaders) await this.checkRedirect(options, assetUrl(assets[0]!.id), repoIsPrivate, firstHeaders);

    // Range requests would let a download resume and be fetched in pieces.
    await this.mark("requestUrl range request");
    const range = await this.timed(() =>
      this.host.http({
        url: assetUrl(largest.id),
        method: "GET",
        headers: { ...apiHeaders(options.token, "application/octet-stream"), Range: `bytes=0-${MB - 1}` },
      }),
    );
    if (range.error) this.add("Chunks and streaming", "requestUrl Range: first 1 MB", false, errorText(range.error, this.secrets), range.ms);
    else {
      const r = range.value!;
      // The right status and length aren't enough: it must be the requested bytes.
      const contentRange = header(r, "content-range");
      const rangeOk = contentRange === undefined || new RegExp(`^bytes 0-${MB - 1}/(\\d+|\\*)$`).test(contentRange.trim());
      const sized = r.status === 206 && r.arrayBuffer.byteLength === MB;
      const same = sized && new TestDataStream(assetSeed(largest.sizeMB)).matches(new Uint8Array(r.arrayBuffer));
      const ok = sized && rangeOk && same;
      const detail =
        `HTTP ${r.status}, ${r.arrayBuffer.byteLength} bytes` +
        (contentRange === undefined ? "" : rangeOk ? "" : ", Content-Range isn't the requested range") +
        (sized ? (same ? ", content matches" : ", content differs") : "");
      this.add("Chunks and streaming", "requestUrl Range: first 1 MB", ok, detail, range.ms);
    }

    await this.fetchDownload(options, assetUrl(largest.id), largest, fileLimitMB);
  }

  /**
   * GitHub answers an asset download either with the bytes or with a redirect
   * to a signed URL on a storage host, and `requestUrl` follows a redirect
   * without saying so. The evidence has to come from `requestUrl`'s own
   * response, and it has to be positive: headers only a storage host sends
   * (Azure Blob's `x-ms-*` or S3's `x-amz-*`), with no `X-GitHub-Request-Id`,
   * which every answer from api.github.com carries. Generic headers alone don't
   * say where the bytes came from, so the redirect handling is then reported
   * as not verified. A separate `fetch` that doesn't follow redirects only adds
   * context: GitHub may answer it differently.
   */
  private async checkRedirect(options: DiagnosticsOptions, url: string, repoIsPrivate: boolean, nativeHeaders: Record<string, string>): Promise<void> {
    const s = "Download (requestUrl)";
    const name = "private asset through GitHub's redirect";
    if (!repoIsPrivate) {
      this.add(s, name, null, "not verified: the test repository isn't private, so its downloads don't show that private ones work");
      return;
    }
    const names = Object.keys(nativeHeaders).map((k) => k.toLowerCase());
    const hasHeaders = names.length > 0;
    const fromApi = names.includes("x-github-request-id");
    const storage = names.find((k) => k.startsWith("x-ms-") || k.startsWith("x-amz-"));
    if (storage && !fromApi) {
      this.add(s, name, true, `requestUrl's download came from GitHub's storage host (its answer has ${storage} and no X-GitHub-Request-Id), so it followed GitHub's redirect to the right content`);
      return;
    }
    const why = fromApi
      ? "requestUrl's answer came from api.github.com itself, or from a host that looks like it"
      : hasHeaders
        ? "requestUrl's answer has no header that shows which host sent it"
        : "requestUrl's answer has no headers to tell where it came from";
    const fetchFn = this.host.fetch;
    if (!fetchFn) {
      this.add(s, name, null, `not verified: ${why}`);
      return;
    }
    await this.mark("check for GitHub's download redirect");
    const probe = await this.timed(() => fetchFn(url, { headers: apiHeaders(options.token, "application/octet-stream"), redirect: "manual" }));
    let seen: string;
    if (probe.error) seen = `a separate fetch couldn't check (${errorText(probe.error, this.secrets)})`;
    else {
      const r = probe.value!;
      try {
        await r.body?.cancel();
      } catch {
        // nothing to free
      }
      seen =
        r.type === "opaqueredirect" || (r.status >= 300 && r.status < 400)
          ? "a separate fetch was redirected, but that doesn't show what requestUrl got"
          : r.status === 200
            ? "a separate fetch got the file directly, without a redirect"
            : `a separate fetch got HTTP ${r.status}`;
    }
    this.add(s, name, null, `not verified: ${why}; ${seen}`, probe.ms);
  }

  /** `fetch` can stream a response body; if it works here, large downloads needn't fit in memory. */
  private async fetchDownload(
    options: DiagnosticsOptions,
    url: string,
    asset: { sizeMB: number; sha256: string },
    fileLimitMB: number,
  ): Promise<void> {
    const s = "Chunks and streaming";
    const name = `fetch streamed download ${asset.sizeMB} MB`;
    const fileName = `${name} to a file`;
    const fetchFn = this.host.fetch;
    const append = this.host.files.appendBinary;
    if (!fetchFn) {
      this.add(s, name, null, "fetch not available");
      return;
    }
    if (!append) {
      this.add(s, name, null, "skipped: appendBinary not available");
      return;
    }
    await this.mark(`fetch streamed download ${asset.sizeMB} MB`);
    const path = `${this.host.scratchDir}/stream-test.bin`;
    try {
      const result = await this.timed(async () => {
        const response = await fetchFn(url, { headers: apiHeaders(options.token, "application/octet-stream") });
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}${response.body ? "" : ", no body stream"}`);
        await this.host.files.writeBinary(path, new ArrayBuffer(0));
        const reader = response.body.getReader();
        // Every byte is checked as it arrives, so the network's integrity is known at any size.
        const expected = new TestDataStream(assetSeed(asset.sizeMB));
        let same = true;
        let pending: Uint8Array[] = [];
        let pendingBytes = 0;
        let total = 0;
        const flush = async () => {
          if (!pendingBytes) return;
          const joined = new Uint8Array(pendingBytes);
          let o = 0;
          for (const p of pending) {
            joined.set(p, o);
            o += p.byteLength;
          }
          await append(path, joined.buffer);
          pending = [];
          pendingBytes = 0;
        };
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (same && !expected.matches(value)) same = false;
          pending.push(value);
          pendingBytes += value.byteLength;
          total += value.byteLength;
          if (pendingBytes >= 4 * MB) await flush();
        }
        await flush();
        return { total, same };
      });
      if (result.error) {
        this.add(s, name, false, errorText(result.error, this.secrets), result.ms);
        return;
      }
      // What came over the network, checked as it streamed.
      const { total, same } = result.value!;
      const received = total === asset.sizeMB * MB && same;
      this.add(s, name, received, `${total} bytes, ${rate(total, result.ms)}, ${same ? "content matches as streamed" : "content differs"}`, result.ms);
      if (!received) return;
      // What landed on disk: read back only up to the size the file check showed works.
      if (asset.sizeMB > fileLimitMB) {
        this.add(s, fileName, null, `not verified: the file wasn't read back (bigger than the ${fileLimitMB} MB the file check read)`);
        return;
      }
      const back = await this.timed(async () => sha256Hex(await this.host.files.readBinary(path)));
      if (back.error) this.add(s, fileName, false, `reading the file back failed: ${errorText(back.error, this.secrets)}`, back.ms);
      else if (back.value === asset.sha256) this.add(s, fileName, true, "the file reads back intact", back.ms);
      else this.add(s, fileName, false, "the file reads back different", back.ms);
    } finally {
      try {
        await this.host.files.remove(path);
      } catch {
        // already gone
      }
    }
  }

  /** Whether `fetch` can upload too (it needs CORS on uploads.github.com). */
  private async fetchUpload(options: DiagnosticsOptions, releaseId: number): Promise<void> {
    const fetchFn = this.host.fetch;
    if (!fetchFn) return;
    await this.mark("fetch upload 1 MB");
    const url = `${UPLOADS}/repos/${options.owner}/${options.repo}/releases/${releaseId}/assets?name=fetch-1MB.bin`;
    const result = await this.timed(async () => {
      const response = await fetchFn(url, {
        method: "POST",
        headers: { ...apiHeaders(options.token), "Content-Type": "application/octet-stream" },
        body: exactBuffer(testData(MB, 5)),
      });
      return response.status;
    });
    const ok = result.value === 201;
    this.add("Chunks and streaming", "fetch upload 1 MB", ok, result.error ? errorText(result.error, this.secrets) : `HTTP ${result.value}`, result.ms);
  }
}

export function formatReport(report: DiagnosticsReport, protocolReceived: string | null): string {
  const lines: string[] = [];
  lines.push(`## Forge Vault Sync diagnostics`);
  lines.push("");
  lines.push(`Run at ${report.startedAt}`);
  lines.push("");
  for (const [key, value] of Object.entries(report.environment)) lines.push(`- ${key}: ${value}`);
  lines.push(`- Largest upload that worked: ${report.largestUploadMB === null ? "none" : `${report.largestUploadMB} MB`}`);
  lines.push(`- Largest download that worked: ${report.largestDownloadMB === null ? "none" : `${report.largestDownloadMB} MB`}`);
  lines.push(`- obsidian:// link: ${protocolReceived ? `opened Obsidian (${protocolReceived})` : "not tapped yet"}`);
  if (report.previousRunStoppedAt) lines.push(`- **The previous run stopped without finishing during: ${report.previousRunStoppedAt}**`);
  if (report.draftsLeft?.length) {
    lines.push("- Test releases left on GitHub: delete them on the repository's Releases page, then tap Forget it:");
    for (const d of report.draftsLeft) lines.push(`  - ${d}`);
  }
  let section = "";
  for (const c of report.checks) {
    if (c.section !== section) {
      section = c.section;
      lines.push("", `### ${section}`, "", "| Check | Result | Time | Detail |", "| --- | --- | --- | --- |");
    }
    const result = c.ok === null ? "skipped" : c.ok ? "ok" : "FAILED";
    const time = c.ms === undefined ? "" : `${c.ms} ms`;
    lines.push(`| ${c.name} | ${result} | ${time} | ${c.detail.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
  }
  return redact(lines.join("\n") + "\n");
}
