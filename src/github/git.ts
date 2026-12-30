import { blobSha, type Git, type Change, type Tree, type RemoteEntry } from "../engine";
import { MAX_BLOB_CONCURRENCY, runBounded } from "../engine/reconcile";
import { API, apiHeaders, freshHeaders, header, parseRepository, type Http } from "./http";
import { SyncError } from "../sync/error";

function check(valid: unknown): asserts valid {
  if (!valid) throw new SyncError("Incomplete or unexpected GitHub response. Sync stopped.");
}
function sha(value: unknown): string {
  check(typeof value === "string" && /^[a-f0-9]{40}$/.test(value));
  return value;
}
function encode(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 24576)
    result += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
  return result;
}

// GitHub's answers, as far as they are used. Nothing in them is trusted before it is checked.
interface Ref { ref?: unknown; object?: { type?: unknown; sha?: unknown } }
interface Repository { id?: unknown; full_name?: unknown; private?: unknown; archived?: unknown; permissions?: { push?: unknown } }
interface Commit { sha?: unknown; tree?: { sha?: unknown }; parents?: { sha?: unknown }[] }
interface Listed { sha?: unknown; truncated?: unknown; tree?: { path?: unknown; type?: unknown; mode?: unknown; sha?: unknown }[] }
interface Blob { sha?: unknown; encoding?: unknown; content?: unknown; size?: unknown }
interface Comparison { status?: unknown; base_commit?: { sha?: unknown }; merge_base_commit?: { sha?: unknown } }

// The original error may hold request details, so it goes no further.
async function send(http: Http, request: Parameters<Http>[0]) {
  try { return await http(request); }
  catch { throw new SyncError("Could not reach GitHub. Check the network connection."); }
}

export interface MainRef { head: string; etag?: string }

async function readMain(http: Http, name: string, token: string, previous?: MainRef): Promise<MainRef> {
  const headers = freshHeaders(token);
  if (previous?.etag) headers["If-None-Match"] = previous.etag;
  const response = await send(http, { url: API + "/repos/" + name + "/git/ref/heads/main", method: "GET", headers });
  if (response.status === 304 && previous?.etag) return previous;
  if (response.status !== 200) throw new SyncError(`GitHub HTTP ${response.status}. Check main, access and rate limits.`);
  const ref = JSON.parse(response.text) as Ref | null;
  check(ref?.ref === "refs/heads/main" && ref.object?.type === "commit");
  return { head: sha(ref.object.sha), etag: header(response, "etag") };
}

interface Listing extends Tree {
  root: string;
  leaves: Map<string, string>;
}

/** One client per run. Only immutable objects are cached. The head is always revalidated. */
export class GitHub implements Git {
  private snapshot?: Listing;
  private constructor(private http: Http, readonly name: string, private token: string, private id?: number) {}

  static async connect(http: Http, input: string, token: string, expectedId?: number) {
    const repo = parseRepository(input);
    if (!repo || /^\.+$/.test(repo.repo) || !token)
      throw new SyncError("Enter owner/repository and a separate sync key.");
    const git = new GitHub(http, repo.owner + "/" + repo.repo, token, expectedId);
    await git.identity();
    // permissions.push describes the user. Probe Contents write with an
    // unreferenced empty blob before any vault mutation or note upload.
    await git.upload(new Uint8Array());
    await git.tree();
    return git;
  }
  get repositoryId() { return this.id!; }

  private async request<T extends object | null>(path: string, method = "GET", data?: unknown): Promise<T> {
    const response = await send(this.http, {
      url: API + "/repos/" + this.name + path, method,
      // Only the repository itself can change here. The rest is addressed by SHA.
      headers: path ? apiHeaders(this.token) : freshHeaders(this.token),
      ...(data ? { body: JSON.stringify(data), contentType: "application/json" } : {}),
    });
    if (method === "PATCH" && [409, 422].includes(response.status)) {
      this.refusal = `GitHub HTTP ${response.status}. GitHub refused to update main. Check branch protection and rules.`;
      return null as T;
    }
    if (response.status !== (method === "POST" ? 201 : 200))
      throw new SyncError(`GitHub HTTP ${response.status}. Check the repository, main, Contents write permission and rate limits.`);
    const value = JSON.parse(response.text) as T;
    check(value && typeof value === "object");
    return value;
  }

  async identity() {
    const meta = await this.request<Repository>("");
    if (meta.private !== true || meta.archived !== false || meta.permissions?.push !== true ||
        typeof meta.full_name !== "string" || meta.full_name.toLowerCase() !== this.name.toLowerCase() ||
        typeof meta.id !== "number" || !Number.isSafeInteger(meta.id) ||
        (this.id !== undefined && this.id !== meta.id))
      throw new SyncError("Expected the same writable private repository. Check access and repository identity.");
    this.id = meta.id;
  }

  private async listing(head: string): Promise<Listing> {
    const commit = await this.request<Commit>("/git/commits/" + head);
    check(commit.sha === head);
    const root = sha(commit.tree?.sha);
    const result = await this.request<Listed>("/git/trees/" + root + "?recursive=1");
    check(result.sha === root && result.truncated === false && Array.isArray(result.tree));
    const entries: RemoteEntry[] = [], leaves = new Map<string, string>(), seen = new Set<string>();
    for (const { path, type, mode, sha: value } of result.tree) {
      check(typeof path === "string" && !seen.has(path) && !path.includes("\uFFFD") &&
        path.split("/").every(p => p && p !== "." && p !== ".."));
      seen.add(path);
      const hash = sha(value);
      if (type === "tree" && mode === "040000") entries.push({ path, kind: "folder" });
      else {
        check(typeof mode === "string");
        leaves.set(path, mode + hash);
        if (type === "blob" && (mode === "100644" || mode === "100755"))
          entries.push({ path, kind: "file", sha: hash });
        else if (type === "blob" && mode === "120000") entries.push({ path, kind: "symlink" });
        else if (type === "commit" && mode === "160000") entries.push({ path, kind: "submodule" });
        else check(false);
      }
    }
    for (const path of seen) {
      const parent = path.slice(0, path.lastIndexOf("/"));
      if (path.includes("/")) check(seen.has(parent) && !leaves.has(parent));
    }
    return { head, entries, root, leaves };
  }

  main?: MainRef;
  refusal?: string;

  static async poll(http: Http, name: string, token: string, previous: MainRef) {
    const repo = parseRepository(name);
    check(repo && !/^\.+$/.test(repo.repo) && name === repo.owner + "/" + repo.repo && token);
    return readMain(http, name, token, previous);
  }

  async tree() {
    // The ETag keeps repeated checks off the rate limit: GitHub doesn't count a 304.
    this.main = await readMain(this.http, this.name, this.token, this.main);
    const { head } = this.main;
    if (this.snapshot?.head !== head) this.snapshot = await this.listing(head);
    return this.snapshot;
  }

  async blob(hash: string) {
    const result = await this.request<Blob>("/git/blobs/" + sha(hash));
    check(result.sha === hash && result.encoding === "base64" && typeof result.content === "string");
    const bytes = Uint8Array.from(atob(result.content), c => c.charCodeAt(0));
    check(bytes.length === result.size);
    return bytes; // reconcile checks the Git hash
  }

  private async upload(bytes: Uint8Array, expectedSha?: string) {
    const expected = expectedSha ?? await blobSha(bytes);
    const result = await this.request<Blob>("/git/blobs", "POST", { encoding: "base64", content: encode(bytes) });
    check(result.sha === expected);
    return expected;
  }

  async prepare(parent: string, changes: Change[], message: string) {
    await this.identity();
    const base = this.snapshot;
    check(base?.head === parent);
    const existingBlobs = new Set<string>();
    for (const value of base.leaves.values()) {
      if (value.startsWith("100644") || value.startsWith("100755"))
        existingBlobs.add(value.slice(6));
    }
    const expected = new Map(base.leaves);
    const tree: { path: string; mode: string; type: "blob"; sha: string | null }[] = [];
    const uploads = new Map<string, Uint8Array>();
    for (const { path, bytes } of changes) {
      const mode = expected.get(path)?.slice(0, 6) ?? "100644";
      check(mode === "100644" || mode === "100755");
      if (bytes) {
        const hash = await blobSha(bytes);
        if (!existingBlobs.has(hash) && !uploads.has(hash)) uploads.set(hash, bytes);
        expected.set(path, mode + hash);
        tree.push({ path, mode, type: "blob", sha: hash });
      } else {
        check(expected.delete(path));
        tree.push({ path, mode, type: "blob", sha: null });
      }
    }
    await runBounded([...uploads], MAX_BLOB_CONCURRENCY, async ([hash, bytes]) => {
      await this.upload(bytes, hash);
    });
    const root = sha((await this.request<Listed>("/git/trees", "POST", { base_tree: base.root, tree })).sha);
    const result = await this.request<Commit>("/git/commits", "POST", { message, tree: root, parents: [parent] });
    check(result.parents?.length === 1 && result.parents[0]?.sha === parent);
    const candidate = await this.listing(sha(result.sha));
    check(candidate.root === root && expected.size === candidate.leaves.size);
    for (const [path, value] of expected) check(candidate.leaves.get(path) === value);
    return candidate.head;
  }

  async publish(commit: string, start?: () => void) {
    await this.identity();
    start?.();
    const result = await this.request<Ref | null>("/git/refs/heads/main", "PATCH", { sha: sha(commit), force: false });
    if (!result) return false;
    check(result.ref === "refs/heads/main" && result.object?.sha === commit);
    return true;
  }

  async contains(head: string, commit: string) {
    if (head === commit) return true;
    const comparison = await this.request<Comparison>(`/compare/${sha(commit)}...${sha(head)}?per_page=1`);
    check(comparison.base_commit?.sha === commit && typeof comparison.status === "string" &&
      ["ahead", "behind", "diverged", "identical"].includes(comparison.status));
    return sha(comparison.merge_base_commit?.sha) === commit;
  }
}
