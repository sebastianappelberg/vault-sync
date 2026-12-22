import { describe, expect, it } from "vitest";
import { DiagnosticsRunner, formatReport, testData, TestDataStream, type DiagnosticsFiles, type DiagnosticsHost } from "../src/diagnostics/runner";
import { DiagnosticsSession } from "../src/diagnostics/session";
import type { Http } from "../src/github/http";
import { respond } from "./fakeHttp";

const MB = 1024 * 1024;

class MemoryFiles implements DiagnosticsFiles {
  files = new Map<string, Uint8Array>();
  async exists(p: string) {
    return this.files.has(p) || [...this.files.keys()].some((k) => k.startsWith(p + "/"));
  }
  async read(p: string) {
    return new TextDecoder().decode(this.files.get(p));
  }
  async write(p: string, t: string) {
    this.files.set(p, new TextEncoder().encode(t));
  }
  async readBinary(p: string) {
    return this.files.get(p)!.slice().buffer as ArrayBuffer;
  }
  async writeBinary(p: string, d: ArrayBuffer) {
    this.files.set(p, new Uint8Array(d.slice(0)));
  }
  appendBinary = async (p: string, d: ArrayBuffer) => {
    const old = this.files.get(p) ?? new Uint8Array();
    const out = new Uint8Array(old.byteLength + d.byteLength);
    out.set(old);
    out.set(new Uint8Array(d), old.byteLength);
    this.files.set(p, out);
  };
  async remove(p: string) {
    this.files.delete(p);
  }
  async mkdir() {}
}

/** Releases on a fake GitHub. Uploads above `limitMB` fail like an out-of-memory error would. */
function fakeGitHub(limitMB: number) {
  const assets = new Map<number, Uint8Array>();
  let nextId = 1;
  let nextRelease = 100;
  /** Every release, draft or published. */
  const releases = new Map<number, { tag: string; draft: boolean; name: string }>();
  /** The ids of the draft releases (what the tests check is cleaned up). */
  const released = {
    get size() {
      return [...releases.values()].filter((r) => r.draft).length;
    },
    has: (id: number) => releases.get(id)?.draft === true,
  };
  let hung: () => void = () => {};
  const control = {
    /** False: the key can't see the repository, so GitHub answers 404 to everything about it. */
    canRead: true,
    /** False: the key can read but not write, so GitHub hides draft releases from it. */
    canWrite: true,
    /** The draft is created but the response never arrives. */
    loseCreateResponse: false,
    /** GitHub creates the draft, then answers with this status (say, 502) instead of 201. */
    createAnswer: null as number | null,
    /** GitHub refuses the creation with 422, e.g. because the tag is taken. */
    rejectCreate: false,
    /** DELETE answers 404 without deleting anything, as for a key that can't see the release. */
    deleteAnswers404: false,
    pageSize: 100,
    /** Whether the test repository is private. */
    isPrivate: true,
    /** Whether requestUrl's asset downloads redirect to a signed URL (GitHub may also answer 200 directly). */
    redirectAssets: true,
    /** Whether a fetch with `redirect: "manual"` sees the redirect (GitHub may answer it differently). */
    fetchRedirects: true,
    hangAboveMB: Infinity,
    uploadError: null as Error | null,
    /** Resolves once an upload hangs, i.e. the simulated app has died. */
    hung: new Promise<void>((r) => (hung = r)),
  };
  const http: Http = async (req) => {
    const url = new URL(req.url);
    const method = req.method ?? "GET";
    if (url.host === "uploads.github.com") {
      const data = new Uint8Array(req.body as ArrayBuffer);
      if (control.uploadError) throw control.uploadError;
      if (data.byteLength > control.hangAboveMB * MB) {
        hung();
        return new Promise<never>(() => {}); // the app died here
      }
      if (data.byteLength > limitMB * MB) throw new Error("Out of memory");
      const id = nextId++;
      assets.set(id, data);
      return respond(201, { id, size: data.byteLength });
    }
    if (!control.canRead && url.pathname.startsWith("/repos/o/test")) return respond(404, { message: "Not Found" });
    const visible = (id: number) => releases.has(id) && (control.canWrite || !releases.get(id)!.draft);
    const json = (id: number) => {
      const r = releases.get(id)!;
      return { id, tag_name: r.tag, name: r.name, draft: r.draft };
    };
    if (method === "GET" && url.pathname === "/repos/o/test/releases") {
      const all = [...releases.keys()].filter(visible).sort((a, b) => b - a);
      const page = Number(url.searchParams.get("page") ?? "1");
      const size = Math.min(control.pageSize, Number(url.searchParams.get("per_page") ?? "30"));
      return respond(200, all.slice((page - 1) * size, page * size).map(json));
    }
    if (method === "GET" && url.pathname === "/repos/o/test") {
      return respond(
        200,
        { private: control.isPrivate, permissions: { push: control.canWrite } },
        { "GitHub-Authentication-Token-Expiration": "2026-11-30 12:00:00 UTC" },
      );
    }
    if (method === "POST" && url.pathname === "/repos/o/test/releases") {
      const body = JSON.parse(req.body as string) as { tag_name: string; name: string; draft: boolean };
      if (control.rejectCreate) return respond(422, { message: "Validation Failed" });
      const id = nextRelease++;
      releases.set(id, { tag: body.tag_name, name: body.name, draft: body.draft });
      if (control.loseCreateResponse) throw new Error("net::ERR_CONNECTION_RESET");
      if (control.createAnswer !== null) return respond(control.createAnswer, "<html>Bad gateway</html>");
      return respond(201, json(id));
    }
    const one = url.pathname.match(/^\/repos\/o\/test\/releases\/(\d+)$/);
    if (method === "GET" && one) {
      const id = Number(one[1]);
      return visible(id) ? respond(200, json(id)) : respond(404, { message: "Not Found" });
    }
    if (method === "DELETE" && one) {
      const id = Number(one[1]);
      if (control.deleteAnswers404 || !visible(id) || !control.canWrite) return respond(404, { message: "Not Found" });
      releases.delete(id);
      return respond(204);
    }
    const m = url.pathname.match(/\/releases\/assets\/(\d+)$/);
    if (method === "GET" && m) {
      const data = assets.get(Number(m[1]))!;
      const range = req.headers?.Range?.match(/bytes=(\d+)-(\d+)/);
      if (range) return respond(206, data.slice(Number(range[1]), Number(range[2]) + 1));
      // Followed to the storage host, whose answer lacks the API's request id; or sent by the API itself.
      return respond(
        200,
        data,
        control.redirectAssets
          ? { "Content-Type": "application/octet-stream", "x-ms-request-id": "storage-1" }
          : { "Content-Type": "application/octet-stream", "X-GitHub-Request-Id": "API:1" },
      );
    }
    return respond(404, { message: "Not Found" });
  };
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "uploads.github.com") throw new TypeError("Failed to fetch"); // as CORS would
    const id = Number(url.pathname.split("/").pop());
    const data = assets.get(id)!;
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer FAKE_TOKEN_123");
    if (init?.redirect === "manual" && control.fetchRedirects) {
      return new Response(null, { status: 302, headers: { Location: "https://objects.githubusercontent.com/x?X-Amz-Signature=abc" } });
    }
    return new Response(new Blob([data.slice()]).stream(), { status: 200 });
  }) as typeof fetch;
  /** A release someone else made, e.g. a published one. */
  const addRelease = (tag: string, draft: boolean, name = "Someone's release") => {
    const id = nextRelease++;
    releases.set(id, { tag, draft, name });
    return id;
  };
  return { http, fetchFn, released, releases, addRelease, control };
}

function host(limitMB: number, files = new MemoryFiles()) {
  const gh = fakeGitHub(limitMB);
  const progress: string[] = [];
  let t = 0;
  const h: DiagnosticsHost = {
    http: gh.http,
    fetch: gh.fetchFn,
    files,
    secrets: (() => {
      const m = new Map<string, string>();
      return { setSecret: (k, v) => void m.set(k, v), getSecret: (k) => m.get(k) ?? null, listSecrets: () => [...m.keys()] };
    })(),
    scratchDir: ".obsidian/plugins/forge-vault-sync/diagnostics",
    environment: { Platform: "test" },
    protocolRegistered: true,
    now: () => (t += 10),
    progress: (s) => progress.push(s),
  };
  return { h, gh, files, progress };
}

describe("diagnostics", () => {
  it("generates repeatable test data", () => {
    expect(testData(1000, 3)).toEqual(testData(1000, 3));
    expect(testData(1000, 3)).not.toEqual(testData(1000, 4));
    expect(testData(1001, 3).byteLength).toBe(1001);
  });

  it.each([
    [0, [270369, 67634689, 2647435461], [437906867, 3529265892, 1478435428]],
    [-1, [253983, 4228382207, 1958451267], [4087747422, 141868216, 1671273065]],
  ] as const)("preserves test bytes across word and block boundaries for seed %i", (seed, first, boundary) => {
    const block = 256 * 1024;
    const data = testData(block + 7, seed);
    expect(data.slice(0, 12)).toEqual(new Uint8Array(new Uint32Array(first).buffer));
    expect(data.slice(block - 4)).toEqual(new Uint8Array(new Uint32Array(boundary).buffer, 0, 11));

    const stream = new TestDataStream(seed + 2 ** 32);
    let start = 0;
    for (const end of [1, 6, block - 1, block + 2, data.length]) {
      expect(stream.matches(data.subarray(start, end))).toBe(true);
      start = end;
    }
  });

  it("reports the largest size that worked, and lists its draft release for the owner to delete", async () => {
    const { h, gh, files } = host(2);
    const methods: string[] = [];
    const http = h.http;
    h.http = async (req) => {
      methods.push(req.method ?? "GET");
      return http(req);
    };
    const report = await new DiagnosticsRunner(h).run({ owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1, 2, 3] });
    expect(report.largestUploadMB).toBe(2);
    expect(report.largestDownloadMB).toBe(2);
    expect(methods).not.toContain("DELETE"); // Diagnostics never deletes anything on GitHub
    expect(gh.released.has(100)).toBe(true);
    expect([...files.files.keys()]).toEqual([`${h.scratchDir}/drafts.json`]); // no progress or scratch files left
    const byName = Object.fromEntries(report.checks.map((c) => [`${c.section}: ${c.name}`, c.ok]));
    expect(byName).toMatchObject({
      "Secret storage: set, get and list a secret": true,
      "Files: writeBinary + readBinary 1 MB": true,
      "Files: appendBinary 4 × 1 MB": true,
      "GitHub: read the test repository": true,
      "GitHub: create a draft release": true,
      "Upload (requestUrl): 1 MB": true,
      "Upload (requestUrl): 2 MB": true,
      "Upload (requestUrl): 3 MB": false,
      "Download (requestUrl): 2 MB": true,
      "Download (requestUrl): private asset through GitHub's redirect": true,
      "Chunks and streaming: requestUrl Range: first 1 MB": true,
      "Chunks and streaming: fetch streamed download 2 MB": true,
      "Chunks and streaming: fetch streamed download 2 MB to a file": true,
      "Chunks and streaming: fetch upload 1 MB": false,
    });
    const text = formatReport(report, null);
    expect(text).toContain("Largest upload that worked: 2 MB");
    expect(text).toContain("Out of memory");
    expect(text).toContain("Test releases left on GitHub");
    expect(text).toMatch(/o\/test: draft "Forge Vault Sync diagnostics \(safe to delete\)" tagged forge-vault-sync-diagnostics-\S+ \(release 100\)/);
    expect(text).not.toContain("FAKE_TOKEN_123");
  });

  it("shows a crashed run's partial report on the next open, and lists its draft along with the next run's", async () => {
    const { h, gh, files } = host(10);
    gh.control.hangAboveMB = 1;
    void new DiagnosticsRunner(h).run({ owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1, 2] });
    await gh.control.hung; // the app is gone, mid-upload of 2 MB

    const checkpoint = await new DiagnosticsRunner(h).loadCheckpoint();
    expect(checkpoint!.step).toBe("requestUrl upload 2 MB");
    const partial = formatReport(checkpoint!.report, null);
    expect(partial).toContain("| 1 MB | ok |");
    expect(partial).toContain("during: requestUrl upload 2 MB");
    const drafts = await new DiagnosticsRunner(h).loadDrafts();
    expect(drafts).toMatchObject({ state: "found", releases: [{ owner: "o", repo: "test", id: 100 }] });

    gh.control.hangAboveMB = Infinity;
    const report = await new DiagnosticsRunner(h).run({ owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1] });
    expect(report.previousRunStoppedAt).toMatch(/^requestUrl upload 2 MB/);
    expect(gh.released.size).toBe(2);
    expect(report.draftsLeft).toHaveLength(2);
    expect(await new DiagnosticsRunner(h).loadCheckpoint()).toBeNull();
    expect([...files.files.keys()]).toEqual([`${h.scratchDir}/drafts.json`]);
    expect(formatReport(report, "2026-11-23T10:00:00Z")).toContain("opened Obsidian");
  });

  it("never puts the key or a signed URL in the report", async () => {
    const { h, gh } = host(10);
    gh.control.uploadError = new Error(
      "net::ERR_FAILED POST https://uploads.github.com/x?name=a headers {Authorization: Bearer FAKE_TOKEN_123} " +
        "redirect https://objects.githubusercontent.com/a?X-Amz-Signature=abc&X-Amz-Credential=def github_pat_11ABCDEFG0123456789_xyz",
    );
    const report = await new DiagnosticsRunner(h).run({ owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1] });
    const text = formatReport(report, null);
    expect(text).toContain("ERR_FAILED");
    expect(text).not.toContain("FAKE_TOKEN_123");
    expect(text).not.toContain("X-Amz-Signature");
    expect(text).not.toContain("github_pat_11");
    const saved = JSON.stringify(report);
    expect(saved).not.toContain("FAKE_TOKEN_123");
  });

  it("stops the GitHub part cleanly when the key is wrong", async () => {
    const { h } = host(1);
    h.http = async () => respond(401, { message: "Bad credentials" });
    const report = await new DiagnosticsRunner(h).run({ owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1] });
    expect(report.checks.find((c) => c.name === "read the test repository")).toMatchObject({ ok: false });
    expect(report.largestUploadMB).toBeNull();
  });
});

describe("redact", async () => {
  const { redact } = await import("../src/github/redact");
  it("removes keys, authorization headers and signed query strings", () => {
    expect(redact("Authorization: token abcdefgh12345")).toBe("Authorization: [key]");
    expect(redact('{"authorization":"Bearer abc.def-123456"}')).toBe('{"authorization":"[key]"}');
    expect(redact("ghp_abcdefghijklmnopqrstuvwxyz0123")).toBe("[key]");
    expect(redact("see https://example.com/file?sig=1&x=2 now")).toBe("see https://example.com/file?[query removed] now");
    expect(redact("my-secret-value here", ["my-secret-value"])).toBe("[key] here");
    expect(redact("HTTP 404: Not Found")).toBe("HTTP 404: Not Found");
  });
});

describe("draft releases left on GitHub", () => {
  const options = { owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1] };
  const draftsPath = ".obsidian/plugins/forge-vault-sync/diagnostics/drafts.json";

  it("lists a draft whose creation answer was lost, without its id", async () => {
    const { h, gh } = host(10);
    gh.control.loseCreateResponse = true;
    const report = await new DiagnosticsRunner(h).run(options);
    expect(gh.released.size).toBe(1);
    expect(report.checks.find((c) => c.name === "create a draft release")).toMatchObject({ ok: false });
    const drafts = await new DiagnosticsRunner(h).loadDrafts();
    expect(drafts).toMatchObject({ state: "found", releases: [{ owner: "o", repo: "test" }] });
    expect(drafts.state === "found" && drafts.releases[0]!.id).toBeUndefined();
    expect(report.draftsLeft![0]).toContain("may not exist");
  });

  it("lists a draft whose creation got a server error", async () => {
    const { h, gh } = host(10);
    gh.control.createAnswer = 502;
    await new DiagnosticsRunner(h).run(options);
    expect(gh.released.size).toBe(1);
    expect(await new DiagnosticsRunner(h).loadDrafts()).toMatchObject({ state: "found", releases: [{ repo: "test" }] });
  });

  it("takes a draft GitHub refused to create off the list", async () => {
    const { h, gh } = host(10);
    await new DiagnosticsRunner(h).run(options);
    gh.control.rejectCreate = true;
    const report = await new DiagnosticsRunner(h).run(options);
    expect(report.checks.filter((c) => c.name === "create a draft release").at(-1)).toMatchObject({ ok: false });
    const drafts = await new DiagnosticsRunner(h).loadDrafts();
    expect(drafts.state === "found" && drafts.releases.map((r) => r.id)).toEqual([100]);
  });

  it("creates no draft when it can't list it first", async () => {
    const { h, gh, files } = host(10);
    const requests: string[] = [];
    const http = h.http;
    h.http = async (req) => {
      requests.push(`${req.method ?? "GET"} ${new URL(req.url).pathname}`);
      return http(req);
    };
    files.write = async () => {
      throw new Error("disk full");
    };
    const report = await new DiagnosticsRunner(h).run(options);
    expect(report.checks.find((c) => c.name === "create a draft release")).toMatchObject({ ok: false });
    expect(requests).not.toContain("POST /repos/o/test/releases");
    expect(gh.releases.size).toBe(0);
  });

  it("keeps an unreadable list, and makes no new draft over it", async () => {
    const { h, gh, files } = host(10);
    await new DiagnosticsRunner(h).run(options);
    const saved = files.files.get(draftsPath)!;
    const read = files.read.bind(files);
    let failReads = true;
    files.read = async (p: string) => {
      if (failReads && p === draftsPath) throw new Error("EIO: i/o error");
      return read(p);
    };
    const session = new DiagnosticsSession((progress) => ({ ...h, progress }));
    await session.loadLeftover();
    expect(session.draftsUnreadable).toContain("couldn't read");
    expect(session.hasDrafts).toBe(true);

    const report = await new DiagnosticsRunner(h).run(options);
    expect(report.checks.find((c) => c.name === "create a draft release")).toMatchObject({ ok: false, detail: expect.stringContaining("Forget it") });
    expect(files.files.get(draftsPath)).toEqual(saved);
    expect(gh.releases.size).toBe(1);

    failReads = false;
    await new DiagnosticsRunner(h).run(options);
    expect(gh.releases.size).toBe(2);
  });

  it("keeps a damaged list rather than taking it for none", async () => {
    const { h, gh, files } = host(10);
    files.files.set(draftsPath, new TextEncoder().encode('{"releases":[{"owner":"o","re'));
    expect(await new DiagnosticsRunner(h).loadDrafts()).toMatchObject({ state: "unreadable", reason: expect.stringContaining("damaged") });
    await new DiagnosticsRunner(h).run(options);
    expect(gh.releases.size).toBe(0);
    expect(new TextDecoder().decode(files.files.get(draftsPath))).toBe('{"releases":[{"owner":"o","re');
  });

  it("keeps the draft listed when a later progress save is cut short", async () => {
    const { h, gh, files } = host(10);
    gh.control.hangAboveMB = 0;
    const write = files.write.bind(files);
    files.write = async (p: string, t: string) => {
      // Once the draft exists, every progress save is cut short.
      if (p.endsWith("/progress.json") && gh.releases.size > 0) return write(p, t.slice(0, 10));
      return write(p, t);
    };
    void new DiagnosticsRunner(h).run(options);
    await gh.control.hung;
    expect(await new DiagnosticsRunner(h).loadDrafts()).toMatchObject({ state: "found", releases: [{ id: 100 }] });
  });

  it("gives every run its own tag", async () => {
    const { h } = host(10);
    h.now = () => 1000; // the same clock reading for both runs
    const tags: string[] = [];
    const http = h.http;
    h.http = async (req) => {
      if (req.method === "POST" && req.url.endsWith("/releases")) tags.push(JSON.parse(req.body as string).tag_name);
      return http(req);
    };
    await new DiagnosticsRunner(h).run(options);
    await new DiagnosticsRunner(h).run(options);
    expect(tags).toHaveLength(2);
    expect(tags[0]).toMatch(/^forge-vault-sync-diagnostics-1000-[0-9a-f]{12}$/);
    expect(tags[1]).not.toBe(tags[0]);
  });

  it("redacts an error before shortening it, so no part of the key is left", async () => {
    const { h, gh } = host(10);
    // "Error: " + padding puts the key across the 300-character cut.
    gh.control.uploadError = new Error(`${"x".repeat(290)}FAKE_TOKEN_123`);
    const report = await new DiagnosticsRunner(h).run(options);
    const text = formatReport(report, null) + JSON.stringify(report);
    expect(text).not.toContain("xFAK");
  });
});

describe("DiagnosticsSession", () => {
  const options = { owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1, 2] };

  it("keeps one run for the plugin's lifetime and refuses Forget it while it runs", async () => {
    const { h, gh } = host(10);
    gh.control.hangAboveMB = 1;
    const session = new DiagnosticsSession((progress) => ({ ...h, progress }));
    const first = session.start(options);
    await gh.control.hung;
    // A dialog closed and reopened: it attaches to the run instead of starting another.
    expect(session.running).toBe(true);
    expect(session.start(options)).toBe(first);
    expect(await session.loadLeftover()).toBeNull();
    expect(await session.forgetDrafts()).toBe(false);
    expect(gh.released.size).toBe(1);
    expect(session.status).toBe("requestUrl upload 2 MB");
  });

  it("shows a stopped run's partial report and the draft it left", async () => {
    const { h, gh } = host(10);
    gh.control.hangAboveMB = 1;
    void new DiagnosticsRunner(h).run(options);
    await gh.control.hung; // that app instance died
    const session = new DiagnosticsSession((progress) => ({ ...h, progress }));
    expect(await session.loadLeftover()).not.toBeNull();
    expect(session.report!.checks.some((c) => c.name === "1 MB" && c.ok)).toBe(true);
    expect(session.drafts).toMatchObject([{ id: 100 }]);
  });

  it("lists a finished run's draft straight away, and Forget it clears the list without deleting anything", async () => {
    const { h, gh } = host(10);
    const session = new DiagnosticsSession((progress) => ({ ...h, progress }));
    let notified = 0;
    session.subscribe(() => notified++);
    await session.start({ ...options, sizesMB: [1] });
    expect(session.drafts).toMatchObject([{ id: 100 }]);
    expect(session.hasDrafts).toBe(true);
    expect(await session.forgetDrafts()).toBe(true);
    expect(session.drafts).toEqual([]);
    expect(session.status).toContain("Nothing was deleted on GitHub");
    expect(gh.released.has(100)).toBe(true);
    expect(await new DiagnosticsRunner(h).loadDrafts()).toEqual({ state: "absent" });
    expect(notified).toBeGreaterThan(0);
  });

  it("reports a failed Forget it, keeping the list and the control", async () => {
    const files = new MemoryFiles();
    const { h } = host(10, files);
    const session = new DiagnosticsSession((progress) => ({ ...h, progress }));
    await session.start({ ...options, sizesMB: [1] });
    const remove = files.remove.bind(files);
    files.remove = async (p: string) => {
      if (p.endsWith("/drafts.json")) throw new Error("EACCES");
      return remove(p);
    };
    expect(await session.forgetDrafts()).toBe(false);
    expect(session.status).toContain("EACCES");
    expect(session.drafts).toMatchObject([{ id: 100 }]);
    files.remove = remove;
    expect(await session.forgetDrafts()).toBe(true);
    expect(session.hasDrafts).toBe(false);
  });
});

describe("diagnostics reports and records, fourth review", () => {
  const options = { owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1] };

  it("never quotes a raw HTTP error body", async () => {
    const { h, gh } = host(10);
    gh.control.createAnswer = 502; // answered with an HTML page
    const report = await new DiagnosticsRunner(h).run(options);
    expect(report.checks.find((c) => c.name === "create a draft release")!.detail).toBe("HTTP 502");
    expect(formatReport(report, null)).not.toContain("html");
  });

  it("describes a secret mismatch without quoting the value", async () => {
    const { h } = host(10);
    h.secrets = { setSecret: () => {}, getSecret: () => "someone-elses-secret", listSecrets: () => ["forge-vault-sync-diagnostics"] };
    const report = await new DiagnosticsRunner(h).run(options);
    const check = report.checks.find((c) => c.name === "set, get and list a secret")!;
    expect(check).toMatchObject({ ok: false, detail: "read back a different value" });
    expect(JSON.stringify(report)).not.toContain("someone-elses");
  });

  it("verifies the redirect only when GitHub actually redirected", async () => {
    const name = "private asset through GitHub's redirect";
    const direct = host(10);
    direct.gh.control.redirectAssets = false;
    direct.gh.control.fetchRedirects = false;
    const r1 = await new DiagnosticsRunner(direct.h).run(options);
    expect(r1.checks.find((c) => c.name === name)).toMatchObject({ ok: null, detail: expect.stringContaining("directly") });

    // A separate fetch was redirected, but requestUrl got the file straight from the API: not evidence.
    const onlyFetch = host(10);
    onlyFetch.gh.control.redirectAssets = false;
    const r4 = await new DiagnosticsRunner(onlyFetch.h).run(options);
    expect(r4.checks.find((c) => c.name === name)).toMatchObject({ ok: null, detail: expect.stringContaining("not verified") });

    // requestUrl's own answer came from the storage host: verified, whatever fetch saw.
    const nativeOnly = host(10);
    nativeOnly.gh.control.fetchRedirects = false;
    const r5 = await new DiagnosticsRunner(nativeOnly.h).run(options);
    expect(r5.checks.find((c) => c.name === name)).toMatchObject({ ok: true });

    // No headers at all can't tell where the bytes came from.
    const bare = host(10);
    const bareHttp = bare.h.http;
    bare.h.http = async (req) => {
      const r = await bareHttp(req);
      return req.url.includes("/releases/assets/") ? { ...r, headers: {} } : r;
    };
    const r6 = await new DiagnosticsRunner(bare.h).run(options);
    expect(r6.checks.find((c) => c.name === name)).toMatchObject({ ok: null });

    const publicRepo = host(10);
    publicRepo.gh.control.isPrivate = false;
    const r2 = await new DiagnosticsRunner(publicRepo.h).run(options);
    expect(r2.checks.find((c) => c.name === name)).toMatchObject({ ok: null, detail: expect.stringContaining("isn't private") });

    const noFetch = host(10);
    noFetch.gh.control.redirectAssets = false;
    delete noFetch.h.fetch;
    const r3 = await new DiagnosticsRunner(noFetch.h).run(options);
    expect(r3.checks.find((c) => c.name === name)).toMatchObject({ ok: null });
  });
});

describe("diagnostics transfer checks, sixth review", () => {
  const options = { owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1, 2] };
  const rangeName = "requestUrl Range: first 1 MB";
  const streamName = "fetch streamed download 2 MB";
  const fileName = "fetch streamed download 2 MB to a file";

  /** A host whose file API can't read back more than 1 MB, so the 2 MB streamed file is never read back. */
  function smallFiles() {
    const files = new MemoryFiles();
    const readBinary = files.readBinary.bind(files);
    files.readBinary = async (p: string) => {
      const data = await readBinary(p);
      if (data.byteLength > MB) throw new Error("Out of memory");
      return data;
    };
    return host(10, files);
  }

  it("fails a 206 answer with the wrong bytes", async () => {
    const t = host(10);
    const http = t.h.http;
    t.h.http = async (req) => {
      if (!req.headers?.Range) return http(req);
      const shifted = await http({ ...req, headers: { ...req.headers, Range: `bytes=1-${MB}` } });
      return { ...shifted, status: 206 };
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === rangeName)).toMatchObject({ ok: false, detail: expect.stringContaining("content differs") });
  });

  it("fails a 206 answer whose Content-Range isn't the requested range", async () => {
    const t = host(10);
    const http = t.h.http;
    t.h.http = async (req) => {
      const r = await http(req);
      return req.headers?.Range ? { ...r, headers: { ...r.headers, "Content-Range": `bytes ${MB}-${2 * MB - 1}/${2 * MB}` } } : r;
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === rangeName)).toMatchObject({ ok: false, detail: expect.stringContaining("Content-Range") });
  });

  it("passes a 206 answer with the requested range", async () => {
    const t = host(10);
    const http = t.h.http;
    t.h.http = async (req) => {
      const r = await http(req);
      return req.headers?.Range ? { ...r, headers: { ...r.headers, "Content-Range": `bytes 0-${MB - 1}/${2 * MB}` } } : r;
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === rangeName)).toMatchObject({ ok: true, detail: expect.stringContaining("content matches") });
  });

  it("fails a corrupted streamed download too big to read back", async () => {
    const t = smallFiles();
    const fetchFn = t.h.fetch!;
    t.h.fetch = (async (input: string | URL, init?: RequestInit) => {
      const r = await fetchFn(input, init);
      if (init?.redirect === "manual") return r;
      const data = new Uint8Array(await r.arrayBuffer());
      data[data.byteLength - 1] = data[data.byteLength - 1]! ^ 0xff;
      return new Response(new Blob([data]).stream(), { status: 200 });
    }) as typeof fetch;
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === streamName)).toMatchObject({ ok: false, detail: expect.stringContaining("content differs") });
    expect(report.checks.find((c) => c.name === fileName)).toBeUndefined();
  });

  it("verifies the network bytes of a streamed download too big to read back, and leaves the file unverified", async () => {
    const t = smallFiles();
    const append = t.files.appendBinary;
    // A disk adapter that corrupts what it writes: past the readback limit this can't be seen.
    t.files.appendBinary = async (p: string, d: ArrayBuffer) => {
      const bytes = new Uint8Array(d.slice(0));
      if (p.endsWith("stream-test.bin")) bytes[0] = bytes[0]! ^ 0xff;
      return append(p, bytes.buffer);
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === streamName)).toMatchObject({ ok: true, detail: expect.stringContaining("content matches as streamed") });
    expect(report.checks.find((c) => c.name === fileName)).toMatchObject({ ok: null, detail: expect.stringContaining("not verified") });
  });

  it("fails a streamed file that reads back different", async () => {
    const t = host(10);
    const append = t.files.appendBinary;
    t.files.appendBinary = async (p: string, d: ArrayBuffer) => {
      const bytes = new Uint8Array(d.slice(0));
      if (p.endsWith("stream-test.bin")) bytes[0] = bytes[0]! ^ 0xff;
      return append(p, bytes.buffer);
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === streamName)).toMatchObject({ ok: true });
    expect(report.checks.find((c) => c.name === fileName)).toMatchObject({ ok: false, detail: "the file reads back different" });
  });

  it("reports a failed readback of the streamed file and still finishes, leaving no scratch file", async () => {
    const t = host(10);
    const readBinary = t.files.readBinary.bind(t.files);
    t.files.readBinary = async (p: string) => {
      if (p.endsWith("stream-test.bin")) throw new Error("EIO: read failed");
      return readBinary(p);
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === fileName)).toMatchObject({ ok: false, detail: expect.stringContaining("EIO") });
    expect([...t.files.files.keys()]).toEqual([`${t.h.scratchDir}/drafts.json`]);
  });
});

describe("the appendBinary check, eighth review", () => {
  const options = { owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1] };
  const name = "appendBinary 4 × 1 MB";

  it("fails an adapter that writes corrupt bytes of the right length", async () => {
    const t = host(10);
    const append = t.files.appendBinary;
    t.files.appendBinary = async (p: string, d: ArrayBuffer) => {
      const bytes = new Uint8Array(d.slice(0));
      if (p.endsWith("file-test.bin")) bytes[100] = bytes[100]! ^ 0xff;
      return append(p, bytes.buffer);
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === name)).toMatchObject({ ok: false, detail: expect.stringContaining("chunk 1 differs") });
  });

  it("fails an adapter that appends the chunks out of order", async () => {
    const t = host(10);
    t.files.appendBinary = async (p: string, d: ArrayBuffer) => {
      const old = t.files.files.get(p) ?? new Uint8Array();
      const out = new Uint8Array(old.byteLength + d.byteLength);
      out.set(new Uint8Array(d)); // prepends instead of appending
      out.set(old, d.byteLength);
      t.files.files.set(p, out);
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === name)).toMatchObject({ ok: false, detail: expect.stringContaining("differs") });
  });

  it("passes an adapter that appends correctly", async () => {
    const t = host(10);
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === name)).toMatchObject({ ok: true, detail: expect.stringContaining("in order") });
  });
});

describe("redirect evidence, ninth review", () => {
  const options = { owner: "o", repo: "test", token: "FAKE_TOKEN_123", sizesMB: [1] };

  it("doesn't verify the redirect from generic headers alone", async () => {
    const t = host(10);
    const http = t.h.http;
    t.h.http = async (req) => {
      const r = await http(req);
      return req.url.includes("/releases/assets/") && !req.headers?.Range ? { ...r, headers: { "Content-Type": "application/octet-stream" } } : r;
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === "private asset through GitHub's redirect")).toMatchObject({ ok: null });
  });

  it("verifies the redirect from a storage host's own header", async () => {
    const t = host(10);
    const http = t.h.http;
    t.h.http = async (req) => {
      const r = await http(req);
      return req.url.includes("/releases/assets/") && !req.headers?.Range ? { ...r, headers: { "x-amz-request-id": "s3-1" } } : r;
    };
    const report = await new DiagnosticsRunner(t.h).run(options);
    expect(report.checks.find((c) => c.name === "private asset through GitHub's redirect")).toMatchObject({ ok: true, detail: expect.stringContaining("x-amz-request-id") });
  });
});
