import "fake-indexeddb/auto";
import { expect, test, vi } from "vitest";
import type VaultSyncPlugin from "../src/main";
import { blobSha } from "../src/engine";
import type { Http } from "../src/github/http";
import { KeyExpiry } from "../src/github/keyExpiry";
import { Manual } from "../src/sync/manual";
import { replaceSyncKey } from "../src/sync/connectionKey";
import { activate, connection, Journal, MissingJournal } from "../src/sync/store";
import { respond } from "./fakeHttp";

const expiry = "2030-01-15 00:00:00 UTC";
const now = Date.UTC(2030, 0, 1);

test("expiry warning covers exactly 14 days, ignores missing and invalid headers and stays quiet on repeats", async () => {
  const keys = new KeyExpiry();
  const read = (value?: string) => keys.observe(async () =>
    respond(200, {}, value ? { "github-authentication-TOKEN-expiration": value } : {}))({ url: "mock" });
  await read();
  await read("invalid");
  expect(keys.warning(false, now)).toBeUndefined();
  await read(expiry);
  await read();
  expect(keys.warning(true, now - 1)).toBeUndefined();
  expect(keys.warning(true, now)).toContain("2030-01-15");
  expect(keys.warning(true, now)).toBeUndefined();
  expect(keys.warning(false, now)).toContain("expires");
  expect(keys.warning(false, Date.UTC(2030, 0, 16))).toContain("expired");
});

function fixture() {
  let slot: unknown = null;
  const app = {
    loadLocalStorage: () => slot,
    saveLocalStorage: vi.fn((_name: string, value: unknown) => { slot = value; }),
  };
  const server = { id: 1, write: true, main: true, expires: expiry };
  const hash = "a".repeat(40);
  const http: Http = async req => {
    expect(req.url).not.toContain("synthetic-key");
    const path = new URL(req.url).pathname;
    if (path === "/repos/me/test") return respond(200, {
      full_name: "me/test", private: true, archived: false, permissions: { push: true }, id: server.id,
    }, { "GitHub-Authentication-Token-Expiration": server.expires });
    if (path.endsWith("/git/blobs")) {
      expect(JSON.parse(String(req.body)).content).toBe("");
      return server.write ? respond(201, { sha: await blobSha(new Uint8Array()) }) : respond(403);
    }
    if (path.endsWith("/heads/main")) return server.main
      ? respond(200, { ref: "refs/heads/main", object: { type: "commit", sha: hash } }) : respond(409);
    if (path.endsWith("/commits/" + hash)) return respond(200, { sha: hash, tree: { sha: hash } });
    if (path.endsWith("/trees/" + hash)) return respond(200, { sha: hash, truncated: false, tree: [] });
    throw Error("Unexpected request");
  };
  const manual = new Manual(app, http);
  const save = vi.fn(() => {});
  const setup = () => manual.setup("https://github.com/me/test.git", "synthetic-key", save);
  return { app, server, manual, save, setup };
}

test("renewal verifies first and keeps the original generation and interrupted work", async () => {
  const { app, server, manual, setup, save } = fixture();
  await setup();
  const target = connection(app)!;
  const journal = new Journal(target);
  const state = { tracked: [], losses: ["note.md"] };
  await journal.save(state);
  server.expires = "";
  server.write = false;
  await expect(setup()).rejects.toThrow("403");
  server.write = true;
  server.main = false;
  await expect(setup()).rejects.toThrow("409");
  server.main = true;
  expect(save).toHaveBeenCalledOnce();
  expect(manual.expiry.warning(false, now)).toContain("2030");
  await setup();
  expect(save).toHaveBeenCalledTimes(2);
  expect(manual.expiry.warning(false, now)).toBeUndefined();
  expect(app.saveLocalStorage).toHaveBeenCalledOnce();
  expect(connection(app)).toEqual(target);
  expect(await journal.load()).toEqual(state);
  expect(JSON.stringify(app.saveLocalStorage.mock.calls)).not.toContain("synthetic-key");
});

test("a recreated repository goes through the switch guard before any confirmation or key change", async () => {
  const { app, server, manual, setup, save } = fixture();
  await setup();
  const original = connection(app)!;
  const journal = new Journal(original);
  const state = { tracked: [], losses: ["note.md"] };
  await journal.save(state);
  server.id++;
  const confirm = vi.fn(async () => {});
  await expect(manual.setup(original.name, "synthetic-key", save, undefined, confirm))
    .rejects.toThrow("Finish the interrupted sync");
  expect(confirm).not.toHaveBeenCalled();
  expect(save).toHaveBeenCalledOnce();
  expect(connection(app)).toEqual(original);
  expect(await journal.load()).toEqual(state);
});

test("a recreated repository with a clean journal starts a new generation only after approval", async () => {
  const { app, server, manual, setup, save } = fixture();
  await setup();
  const original = connection(app)!;
  server.id++;
  const confirm = vi.fn(async () => {}).mockRejectedValueOnce(Error("cancelled"));
  const reconnect = () => manual.setup(original.name, "synthetic-key", save, undefined, confirm);
  await expect(reconnect()).rejects.toThrow("cancelled");
  expect(connection(app)).toEqual(original);
  expect(save).toHaveBeenCalledOnce();
  await reconnect();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenCalledTimes(2);
  const next = connection(app)!;
  expect(next).toMatchObject({ name: original.name, id: server.id });
  expect(next.generation).not.toBe(original.generation);
  expect(await new Journal(next).load()).toEqual({ tracked: [] });
});

test("missing recovery never silently starts fresh", async () => {
  const { app, setup, save } = fixture();
  const target = { name: "me/test", generation: crypto.randomUUID(), id: 1 };
  app.saveLocalStorage("", target);
  await expect(setup()).rejects.toBeInstanceOf(MissingJournal);
  expect(save).not.toHaveBeenCalled();
  expect(connection(app)).toEqual(target);
});

test("switch failure preserves the previous connection and avoids saving before activation", async () => {
  const { app, setup, save } = fixture();
  await activate(app, "me/other", 2);
  const original = connection(app);
  app.saveLocalStorage.mockImplementationOnce(() => {});
  await expect(setup()).rejects.toThrow("save this connection");
  expect(save).not.toHaveBeenCalled();
  save.mockImplementationOnce(() => { throw Error("storage"); });
  await expect(setup()).rejects.toThrow("storage");
  expect(connection(app)).toEqual(original);
});

test.each(["throw", "ignore"])("restore memory and storage after a failed key write (%s)", mode => {
  let memory = "old", persisted = "old";
  const plugin = {
    app: { secretStorage: { getSecret: () => persisted } },
    hasSecretStorage: () => true,
    getSecret: () => persisted || memory,
    setSecret: (_id: string, value: string) => {
      memory = value;
      if (value === "synthetic-key" && mode === "ignore") return;
      persisted = value;
      if (value === "synthetic-key") throw Error(value);
    },
  } as unknown as VaultSyncPlugin;
  expect(() => replaceSyncKey(plugin, "synthetic-key")).toThrow(/^Could not save the new key. Previous key restored.$/);
  expect([memory, persisted]).toEqual(["old", "old"]);
});
