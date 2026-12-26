// What every end-to-end test needs. Importing this sets up and cleans up around each test of a file.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { Device, RESULTS } from "./app";
import { startGitHub, type FakeGitHub } from "./github";

/** The fake GitHub of the running test. */
export let github: FakeGitHub;
let devices: Device[];

/** Starts a device of the running test. Its name must be unique within the test. */
export async function device(name: string, before?: string) {
  const d = new Device(name, github, before);
  devices.push(d);
  await d.start();
  return d;
}

beforeEach(async () => {
  devices = [];
  github = await startGitHub();
});

afterEach(async ({ task }) => {
  try {
    if (task.result?.state === "fail") {
      mkdirSync(RESULTS, { recursive: true });
      const name = task.name.replace(/\W+/g, "-");
      writeFileSync(join(RESULTS, name + ".txt"), [...github.requests, ...github.errors].join("\n"));
      for (const d of devices) await d.screenshot(name + "-" + d.name);
    }
  } finally {
    // One device that can't be cleaned up must not leave the others running.
    const results = await Promise.allSettled(devices.map(d => d.dispose()));
    await github.close();
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
});
