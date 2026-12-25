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

/** The fake GitHub of the other tests, behind HTTPS and with GitHub's caching headers. */
export async function startGitHub() {
  const repo = await server();
  const requests: string[] = [];
  const errors: string[] = [];
  let hold: Hold | undefined;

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

  async function answer(req: IncomingMessage, body: string) {
    if (req.headers.authorization !== "Bearer " + KEY) return respond(401);
    const response = await repo.http({ url: "https://" + req.headers.host + req.url, method: req.method, body: body || undefined });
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
  const pem = await generate([{ name: "commonName", value: "api.github.com" }]);
  const https = createServer({ key: pem.private, cert: pem.cert }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async () => {
      requests.push(req.method + " " + req.url);
      await sleep(fake.delay);
      const held = hold && hold.method === req.method && hold.path.test(req.url!) && hold.when() ? hold : undefined;
      if (held) {
        hold = undefined;
        if (!held.answered) return held.reached();
      }
      try {
        const response = await answer(req, Buffer.concat(chunks).toString());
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
    repo, requests, errors,
    /** How long every answer takes, in milliseconds. */
    delay: 0,
    /** The one certificate Obsidian has to accept, as Chromium names it. */
    certificate: createHash("sha256").update(new X509Certificate(pem.cert).publicKey.export({ type: "spki", format: "der" })).digest("base64"),
    port: (https.address() as AddressInfo).port,
    paths: () => repo.entries().filter(e => e.type === "blob").map(e => e.path).sort(),
    /**
     * Never answers the next matching request, and resolves once it arrives. With `answered`,
     * GitHub carries it out first and only the answer is lost.
     */
    hold: (method: string, path: RegExp, answered = false, when = () => true) =>
      new Promise<void>(reached => { hold = { method, path, answered, when, reached }; }),
    close: () => new Promise<void>(resolve => { https.close(() => resolve()); https.closeAllConnections(); }),
  };
  return fake;
}

export type FakeGitHub = Awaited<ReturnType<typeof startGitHub>>;
