import { describe, expect, it } from "vitest";
import { blobSha } from "../src/engine";
import { GitHub } from "../src/github/git";
import { httpOver, parseRepository, type Http } from "../src/github/http";
import { keyTemplateUrl, syncKeyUrl } from "../src/github/keyTemplate";
import { respond } from "./fakeHttp";

describe("key template URL", () => {
  it("pre-fills name, owner, expiry and Contents: read and write", () => {
    const url = new URL(syncKeyUrl("someone", "notes", "Tablet"));
    expect(url.origin + url.pathname).toBe("https://github.com/settings/personal-access-tokens/new");
    expect(url.searchParams.get("name")).toBe("Forge Vault Sync Tablet");
    expect(url.searchParams.get("target_name")).toBe("someone");
    expect(url.searchParams.get("expires_in")).toBe("366");
    expect(url.searchParams.get("contents")).toBe("write");
    expect(url.searchParams.get("description")).toContain("Only select repositories");
  });

  it("clamps the name and expiry to GitHub's limits", () => {
    const url = new URL(keyTemplateUrl({ name: "x".repeat(60), expiresIn: 900, permissions: {} }));
    expect(url.searchParams.get("name")).toHaveLength(40);
    expect(url.searchParams.get("expires_in")).toBe("366");
  });
});

describe("parseRepository", () => {
  it("accepts owner/name and GitHub URLs", () => {
    for (const input of ["a-b/c.d", "https://github.com/a-b/c.d", "https://github.com/a-b/c.d.git", "git@github.com:a-b/c.d.git"]) {
      expect(parseRepository(input)).toEqual({ owner: "a-b", repo: "c.d" });
    }
    expect(parseRepository("nope")).toBeNull();
  });
});

describe("httpOver", () => {
  it("reads the response text only when asked, and only once", async () => {
    let reads = 0;
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    const http = httpOver(async () => ({
      status: 200,
      headers: {},
      arrayBuffer: buffer,
      get text(): string {
        reads++;
        return "decoded";
      },
    }));
    const response = await http({ url: "https://example.invalid/" });
    expect(response.arrayBuffer).toBe(buffer);
    expect(reads).toBe(0);
    expect(response.text).toBe("decoded");
    expect(response.text).toBe("decoded");
    expect(reads).toBe(1);
  });

  it("gives an empty text for a body that can't be decoded", async () => {
    const http = httpOver(async () => ({
      status: 200,
      headers: {},
      arrayBuffer: new ArrayBuffer(0),
      get text(): string {
        throw new Error("not text");
      },
    }));
    expect((await http({ url: "https://example.invalid/" })).text).toBe("");
  });
});

interface FakeTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
}

function fakeGitHub(
  initialEntries: FakeTreeEntry[],
  initialBlobs: ReadonlyMap<string, Uint8Array>,
  options: {
    onUpload?: (sha: string, bytes: Uint8Array, callIndex: number) => Promise<{ status?: number; sha?: string } | void>;
  } = {},
) {
  let seq = 1;
  const nextSha = () => (seq++).toString(16).padStart(40, "0");
  const blobs = new Map(initialBlobs);
  const trees = new Map<string, FakeTreeEntry[]>();
  const commits = new Map<string, { tree: string; parents: string[] }>();

  const rootSha = nextSha();
  trees.set(rootSha, [...initialEntries]);
  const head = nextSha();
  commits.set(head, { tree: rootSha, parents: [] });

  let uploadCalls = 0;
  const submittedTrees: { path: string; mode: string; type: string; sha: string | null }[][] = [];
  const submittedCommits: { message: string; tree: string; parents: string[] }[] = [];

  const http: Http = async req => {
    const url = new URL(req.url);
    const path = url.pathname;
    if (path === "/repos/me/vault" && (req.method ?? "GET") === "GET") {
      return respond(200, {
        full_name: "me/vault",
        private: true,
        archived: false,
        permissions: { push: true },
        id: 1,
      });
    }
    if (path === "/repos/me/vault/git/ref/heads/main" && (req.method ?? "GET") === "GET") {
      return respond(200, { ref: "refs/heads/main", object: { type: "commit", sha: head } });
    }
    if (path.startsWith("/repos/me/vault/git/commits/") && (req.method ?? "GET") === "GET") {
      const id = path.slice("/repos/me/vault/git/commits/".length);
      const commit = commits.get(id);
      if (!commit) return respond(404);
      return respond(200, {
        sha: id,
        tree: { sha: commit.tree },
        parents: commit.parents.map(sha => ({ sha })),
      });
    }
    if (path.startsWith("/repos/me/vault/git/trees/") && (req.method ?? "GET") === "GET") {
      const id = path.slice("/repos/me/vault/git/trees/".length);
      const tree = trees.get(id);
      if (!tree) return respond(404);
      return respond(200, { sha: id, truncated: false, tree });
    }
    if (path === "/repos/me/vault/git/blobs" && req.method === "POST") {
      const body = JSON.parse(String(req.body)) as { encoding: string; content: string };
      expect(body.encoding).toBe("base64");
      const bytes = Uint8Array.from(atob(body.content), c => c.charCodeAt(0));
      const hash = await blobSha(bytes);
      const callIndex = ++uploadCalls;
      const hook = await options.onUpload?.(hash, bytes, callIndex);
      if (hook?.status && hook.status !== 201) return respond(hook.status);
      const returnedSha = hook?.sha ?? hash;
      blobs.set(hash, bytes);
      return respond(201, { sha: returnedSha });
    }
    if (path === "/repos/me/vault/git/trees" && req.method === "POST") {
      const body = JSON.parse(String(req.body)) as {
        base_tree: string;
        tree: { path: string; mode: string; type: string; sha: string | null }[];
      };
      submittedTrees.push(body.tree);
      const base = trees.get(body.base_tree);
      if (!base) return respond(404);
      const map = new Map(base.map(entry => [entry.path, entry]));
      for (const item of body.tree) {
        if (item.sha === null) map.delete(item.path);
        else {
          if (!blobs.has(item.sha)) return respond(422);
          map.set(item.path, { path: item.path, mode: item.mode, type: "blob", sha: item.sha });
        }
      }
      const id = nextSha();
      trees.set(id, [...map.values()]);
      return respond(201, { sha: id });
    }
    if (path === "/repos/me/vault/git/commits" && req.method === "POST") {
      const body = JSON.parse(String(req.body)) as { message: string; tree: string; parents: string[] };
      submittedCommits.push(body);
      const id = nextSha();
      commits.set(id, { tree: body.tree, parents: body.parents });
      return respond(201, { sha: id, parents: body.parents.map(sha => ({ sha })) });
    }
    throw new Error(`Unexpected request: ${req.method ?? "GET"} ${req.url}`);
  };

  return {
    http,
    head,
    submittedTrees,
    submittedCommits,
    get uploadCalls() { return uploadCalls; },
    resetUploads() { uploadCalls = 0; },
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

describe("GitHub.prepare", () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  it("reuses existing 100644/100755 blob SHAs on move/copy and does not reuse symlink/submodule SHAs", async () => {
    const fileBytes = enc("movable note");
    const execBytes = enc("script body");
    const symlinkTarget = enc("target-note.md");
    const submoduleContent = enc("submodule-commit-content");
    const fileSha = await blobSha(fileBytes);
    const execSha = await blobSha(execBytes);
    const symlinkSha = await blobSha(symlinkTarget);
    const submoduleSha = await blobSha(submoduleContent);

    const server = fakeGitHub(
      [
        { path: "old.md", mode: "100644", type: "blob", sha: fileSha },
        { path: "run.sh", mode: "100755", type: "blob", sha: execSha },
        { path: "link", mode: "120000", type: "blob", sha: symlinkSha },
        { path: "sub", mode: "160000", type: "commit", sha: submoduleSha },
      ],
      new Map([[fileSha, fileBytes], [execSha, execBytes]]),
    );

    const git = await GitHub.connect(server.http, "me/vault", "token", 1);
    expect(server.uploadCalls).toBe(1); // empty-blob write probe
    server.resetUploads();

    const commit = await git.prepare(
      server.head,
      [
        { path: "old.md", bytes: null },
        { path: "moved.md", bytes: fileBytes },
        { path: "copied.sh", bytes: execBytes },
      ],
      "move and copy",
    );
    expect(commit).toMatch(/^[a-f0-9]{40}$/);
    expect(server.uploadCalls).toBe(0);
    expect(server.submittedTrees[0]).toEqual([
      { path: "old.md", mode: "100644", type: "blob", sha: null },
      { path: "moved.md", mode: "100644", type: "blob", sha: fileSha },
      { path: "copied.sh", mode: "100644", type: "blob", sha: execSha },
    ]);

    // Content matching a 120000 symlink leaf SHA must still be uploaded as a blob.
    await git.prepare(server.head, [{ path: "from-link.md", bytes: symlinkTarget }], "upload symlink content");
    expect(server.uploadCalls).toBe(1);
    expect(server.submittedTrees[1]).toEqual([
      { path: "from-link.md", mode: "100644", type: "blob", sha: symlinkSha },
    ]);

    // Content matching a 160000 submodule leaf SHA must still be uploaded as a blob.
    server.resetUploads();
    await git.prepare(server.head, [{ path: "from-sub.md", bytes: submoduleContent }], "upload submodule content");
    expect(server.uploadCalls).toBe(1);
    expect(server.submittedTrees[2]).toEqual([
      { path: "from-sub.md", mode: "100644", type: "blob", sha: submoduleSha },
    ]);
  });

  it("deduplicates identical new blobs within a single prepare() call", async () => {
    const shared = enc("same new content");
    const unique = enc("distinct content");
    const sharedSha = await blobSha(shared);
    const uniqueSha = await blobSha(unique);

    const server = fakeGitHub([], new Map());
    const git = await GitHub.connect(server.http, "me/vault", "token", 1);
    server.resetUploads();

    await git.prepare(
      server.head,
      [
        { path: "a.md", bytes: shared },
        { path: "b.md", bytes: unique },
        { path: "c.md", bytes: shared },
      ],
      "dedup new",
    );

    expect(server.uploadCalls).toBe(2);
    expect(server.submittedTrees[0]).toEqual([
      { path: "a.md", mode: "100644", type: "blob", sha: sharedSha },
      { path: "b.md", mode: "100644", type: "blob", sha: uniqueSha },
      { path: "c.md", mode: "100644", type: "blob", sha: sharedSha },
    ]);
  });

  it("uploads distinct new blobs with max 5 in flight and preserves tree order", async () => {
    const total = 12;
    const changes = Array.from({ length: total }, (_, i) => ({
      path: `note-${i.toString().padStart(2, "0")}.md`,
      bytes: enc(`content-${i}`),
    }));
    const expectedShas = await Promise.all(changes.map(c => blobSha(c.bytes)));

    let inFlight = 0;
    let maxInFlight = 0;
    let started = 0;
    const waiting: ReturnType<typeof deferred>[] = [];

    const server = fakeGitHub([], new Map(), {
      onUpload: async (_sha, _bytes, callIndex) => {
        if (callIndex === 1 && server.submittedTrees.length === 0 && started === 0 && _bytes.length === 0) return;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        started++;
        const gate = deferred();
        waiting.push(gate);
        if (waiting.length === 5 || started === total) {
          const batch = waiting.splice(0);
          for (const item of batch.reverse()) item.resolve();
        }
        try {
          await gate.promise;
        } finally {
          inFlight--;
        }
      },
    });

    const git = await GitHub.connect(server.http, "me/vault", "token", 1);
    server.resetUploads();
    inFlight = 0;
    maxInFlight = 0;
    started = 0;

    try {
      await git.prepare(server.head, changes, "parallel uploads");
    } finally {
      for (const item of waiting.splice(0)) item.resolve();
    }

    expect(maxInFlight).toBe(5);
    expect(server.uploadCalls).toBe(total);
    expect(server.submittedTrees[0]).toEqual(
      changes.map((c, i) => ({ path: c.path, mode: "100644", type: "blob", sha: expectedShas[i]! })),
    );
  });

  it("propagates upload HTTP errors after in-flight siblings settle and bounds retry concurrency", async () => {
    const total = 10;
    const changes = Array.from({ length: total }, (_, i) => ({
      path: `err-${i}.md`,
      bytes: enc(`err-content-${i}`),
    }));

    let mode: "idle" | "fail" | "retry" = "idle";
    let inFlight = 0;
    let maxInFlight = 0;
    let retryStarted = 0;
    const firstBatch: ReturnType<typeof deferred>[] = [];
    const retryWaiting: ReturnType<typeof deferred>[] = [];
    const batchFull = deferred();

    const server = fakeGitHub([], new Map(), {
      onUpload: async () => {
        if (mode === "idle") return;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const gate = deferred();
        if (mode === "fail") {
          const index = firstBatch.push(gate);
          if (index === 5) batchFull.resolve();
          try {
            await gate.promise;
            return index === 1 ? { status: 500 } : undefined;
          } finally {
            inFlight--;
          }
        }
        retryStarted++;
        retryWaiting.push(gate);
        if (retryWaiting.length === 5 || retryStarted === total) {
          const batch = retryWaiting.splice(0);
          for (const item of batch.reverse()) item.resolve();
        }
        try {
          await gate.promise;
        } finally {
          inFlight--;
        }
      },
    });

    const git = await GitHub.connect(server.http, "me/vault", "token", 1);
    server.resetUploads();
    mode = "fail";

    let settled = false;
    let inFlightAtReject = -1;
    const attempt = git.prepare(server.head, changes, "failing upload").then(
      () => {
        settled = true;
        return null;
      },
      err => {
        settled = true;
        inFlightAtReject = inFlight;
        return err as unknown;
      },
    );

    try {
      await batchFull.promise;
      expect(inFlight).toBe(5);
      // Release only the failing upload; the 4 siblings stay in flight.
      firstBatch[0]!.resolve();
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      expect(inFlight).toBe(4);

      for (const gate of firstBatch.slice(1)) gate.resolve();
      const error = await attempt;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("GitHub HTTP 500");
      expect(inFlightAtReject).toBe(0);
      expect(inFlight).toBe(0);
      expect(server.uploadCalls).toBe(5);
      expect(server.submittedTrees).toEqual([]);
      expect(server.submittedCommits).toEqual([]);

      // Immediate retry must stay within the concurrency bound.
      mode = "retry";
      await git.prepare(server.head, changes, "retry uploads");
      expect(maxInFlight).toBe(5);
      expect(server.submittedTrees).toHaveLength(1);
      expect(server.submittedTrees[0]).toHaveLength(total);
    } finally {
      for (const item of firstBatch) item.resolve();
      for (const item of retryWaiting.splice(0)) item.resolve();
    }
  });

  it("rejects when POST /git/blobs returns a mismatched SHA", async () => {
    let corrupt = false;
    const server = fakeGitHub([], new Map(), {
      onUpload: async () => corrupt ? { sha: "0".repeat(40) } : undefined,
    });

    const git = await GitHub.connect(server.http, "me/vault", "token", 1);
    server.resetUploads();
    corrupt = true;

    await expect(
      git.prepare(server.head, [{ path: "bad.md", bytes: enc("hello") }], "corrupt sha"),
    ).rejects.toThrow("Incomplete or unexpected GitHub response");
    expect(server.submittedTrees).toEqual([]);
    expect(server.submittedCommits).toEqual([]);
  });
});
