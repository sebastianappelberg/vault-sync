import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { afterAll } from "vitest";

// Obsidian's window has the timers and, on desktop, Node's modules.
Object.defineProperty(globalThis, "window", { value: globalThis, configurable: true, writable: true });
globalThis.require = createRequire(import.meta.url);

// No test may touch the real user's Library folder. This is not a spy, so
// vi.restoreAllMocks cannot bring the real home back.
if (process.platform !== "win32") {
  const native = process.platform === "darwin";
  const home = mkdtempSync(native
    ? (process.env.FORGE_TRIAL_PARENT ?? "/private/tmp") + "/forge-home-"
    : realpathSync(os.tmpdir()) + "/forge-home-");
  mkdirSync(home + "/Library/Application Support", { recursive: true });
  os.userInfo = (() => ({ homedir: home })) as never;
  afterAll(() => {
    try {
      if (native) execFileSync("/bin/chmod", ["-R", "-N", home]);
      rmSync(home, { recursive: true, force: true });
    } catch { /* a leftover in the temporary folder */ }
  });
}
