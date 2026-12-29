// Verifies that desktop keeps automatic sync active even when document.hidden stays true,
// and that Android code paths pause when hidden yet recover from a missed visibilitychange event.
import { setTimeout as sleep } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { ANDROID_PATHS } from "./androidPaths";
import type { Device } from "./app";
import { device, github } from "./scenario";

const PLUGIN = "forge-vault-sync";
const status = (d: Device) => d.run<{ state: string; detail: string; lastSuccess?: number }>(
  `return app.plugins.plugins["${PLUGIN}"].scheduler.snapshot()`);
const until = (check: () => unknown, timeout = 45000) => vi.waitFor(check, { timeout, interval: 100 });

const installHiddenOverride = (d: Device) => d.run(`
  window.__forgeHidden = false;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get() { return window.__forgeHidden; },
  });`);

const setHidden = (d: Device, hidden: boolean, fire: boolean) => d.run(`
  window.__forgeHidden = ${hidden};
  if (${fire}) document.dispatchEvent(new Event("visibilitychange"));`);

const refGets = () => github.requests.filter(r => /^GET .*\/git\/ref\/heads\/main$/.test(r)).length;
const repoGets = () => github.requests.filter(r => /^GET \/repos\/[^/]+\/[^/]+$/.test(r)).length;
const commitGets = () => github.requests.filter(r => /^GET .*\/git\/commits\//.test(r)).length;

it("desktop keeps syncing while document.hidden is true and checks once on return", async () => {
  const a = await device("A");
  await installHiddenOverride(a);
  await a.connect();
  await a.turnOnAutomaticSync();
  await until(async () => expect((await status(a)).lastSuccess).toBeDefined());

  // Report the window as hidden; desktop must not pause automatic sync.
  await setHidden(a, true, true);
  expect((await status(a)).state).not.toBe("Paused in background");

  // Local edit uploads while hidden.
  await a.run(`await app.vault.create("From Hidden.md", "hidden upload\\n")`);
  await until(() => expect(github.repo.read("From Hidden.md")).toBe("hidden upload\n"));
  expect((await status(a)).state).not.toBe("Paused in background");

  // New root note on GitHub arrives via idle poll while hidden.
  await github.repo.put("From GitHub Hidden.md", "hidden poll\n");
  await until(() => expect(a.read("From GitHub Hidden.md")).toBe("hidden poll\n"));
  // Wait for Obsidian to register the new file and any follow-up sync it triggers to finish.
  await a.knows("From GitHub Hidden.md");
  await until(async () => expect((await status(a)).state).toBe("Idle"));
  await sleep(3000); // let the 2s edit debounce from Obsidian's watcher fire if it was scheduled
  await until(async () => expect((await status(a)).state).toBe("Idle"));

  // Wait past the 5s prompt-check cooldown while still well before the 20s idle poll.
  await sleep(5500);
  await github.repo.put("On Return.md", "prompt return\n");
  const beforeRepos = repoGets();
  const beforeCommits = commitGets();
  const started = Date.now();
  await a.run(`
    window.__forgeHidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));`);
  await until(() => expect(a.read("On Return.md")).toBe("prompt return\n"), 10000);
  expect(Date.now() - started).toBeLessThan(10000);
  await until(async () => expect((await status(a)).state).toBe("Idle"), 10000);
  // One commit fetch for the prompt return check (no duplicate pass from visibilitychange + focus).
  // At most one extra repo check if Obsidian's watcher reports the newly pulled file.
  expect(commitGets() - beforeCommits).toBe(1);
  expect(repoGets() - beforeRepos).toBeLessThanOrEqual(2);

  // An unchanged return fires visibilitychange + focus together and makes exactly one conditional ref poll.
  await a.knows("On Return.md");
  await sleep(3000);
  await until(async () => expect((await status(a)).state).toBe("Idle"));
  await sleep(5500);
  const beforeRefs = refGets();
  const beforeIdleRepos = repoGets();
  await a.run(`
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));`);
  await until(async () => expect(refGets() - beforeRefs).toBe(1), 10000);
  await sleep(500);
  expect(refGets() - beforeRefs).toBe(1);
  expect(repoGets() - beforeIdleRepos).toBe(0);
  expect(github.errors).toEqual([]);
});

it("mobile paths pause when hidden and recover from missed visibilitychange events", async () => {
  const m = await device("Mobile", ANDROID_PATHS);
  await installHiddenOverride(m);
  await m.connect();
  await m.turnOnAutomaticSync();
  await until(async () => expect((await status(m)).lastSuccess).toBeDefined());
  await until(async () => expect((await status(m)).state).toBe("Idle"));

  // 1. Pause when hidden, miss visibilitychange, recover when opening Show sync status.
  await setHidden(m, true, true);
  expect((await status(m)).state).toBe("Paused in background");
  await github.repo.put("Via Status.md", "status\n");
  await setHidden(m, false, false);
  expect((await status(m)).state).toBe("Paused in background");

  await m.run(`app.commands.executeCommandById("${PLUGIN}:sync-status")`);
  expect((await status(m)).state).not.toBe("Paused in background");
  await until(() => expect(m.read("Via Status.md")).toBe("status\n"));
  await until(async () => expect((await status(m)).state).toBe("Idle"));
  await m.run(`document.querySelectorAll(".modal-close-button").forEach(e => e.click())`);

  // 2. Pause when hidden, miss visibilitychange, recover on focus.
  await setHidden(m, true, true);
  expect((await status(m)).state).toBe("Paused in background");
  await github.repo.put("Via Focus.md", "focus\n");
  await setHidden(m, false, false);
  await m.run(`window.dispatchEvent(new Event("focus"))`);
  expect((await status(m)).state).not.toBe("Paused in background");
  await until(() => expect(m.read("Via Focus.md")).toBe("focus\n"));
  await until(async () => expect((await status(m)).state).toBe("Idle"));

  // 3. Pause when hidden, miss visibilitychange, recover on local edit.
  await setHidden(m, true, true);
  expect((await status(m)).state).toBe("Paused in background");
  await setHidden(m, false, false);
  await m.run(`await app.vault.create("Via Edit.md", "edit\\n")`);
  await until(() => expect(github.repo.read("Via Edit.md")).toBe("edit\n"));
  expect((await status(m)).state).not.toBe("Paused in background");
  expect(github.errors).toEqual([]);
});
