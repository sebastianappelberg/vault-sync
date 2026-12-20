import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const REQUIRED_NATIVE_TESTS = {
  linux: [
    { file: "test/manual.test.ts", title: "F9 owner replacement at link survives and never becomes the note" },
    { file: "test/manual.test.ts", title: "F9 owner replacement at unlink survives and never becomes the note" },
    { file: "test/manual.test.ts", title: "Linux unnamed publication falls back to python3 linkat and never falls through on failure" },
    { file: "test/manual.test.ts", title: "Linux rejects corrupt books and occupied destinations before publication" },
    { file: "test/manual.test.ts", title: "linux desktop PDF and EPUB placement and no-op retry" },
    { file: "test/manual.test.ts", title: "desktop book recovery before publication reuses the saved download" },
    { file: "test/manual.test.ts", title: "linux root note recovery on host filesystem (before)" },
    { file: "test/release-workflow.test.ts", title: "publishes the draft once every file uploaded with 201" },
  ],
  darwin: [
    { file: "test/macProbe.test.ts", title: "Mac inspection refuses a symlink in the directory path" },
    { file: "test/macProbe.test.ts", title: "native Mac file creation probe passes on APFS" },
    { file: "test/macTrial.test.ts", title: "native Mac blocks moving a streaming stage or its directory into the vault" },
    { file: "test/macTrial.test.ts", title: "native disposable journal abort, retry, substitution and occupied target" },
    { file: "test/macTrial.test.ts", title: "native Mac placement trial passes on APFS" },
    { file: "test/macChange.test.ts", title: "native Mac update and deletion of Dir/Sub/Nested.md" },
    { file: "test/macChange.test.ts", title: "native Mac update rescues an edit made just before the swap" },
    { file: "test/macChange.test.ts", title: "native Mac deletion rescues an edit made just before the move" },
    { file: "test/macChange.test.ts", title: "native Mac update puts back a folder moved into the slot" },
    { file: "test/macChange.test.ts", title: "native Mac deletion puts back a folder moved into the slot" },
    { file: "test/macChange.test.ts", title: "native Mac deletion waits for an Obsidian save in progress" },
    { file: "test/macChange.test.ts", title: "native Mac interrupted update recovers a note emptied just before it moved" },
    { file: "test/macChange.test.ts", title: "native Mac interrupted deletion recovers a note emptied just before it moved" },
    { file: "test/macChange.test.ts", title: "native Mac update interrupted at stream rescues nothing" },
    { file: "test/macChange.test.ts", title: "native Mac recovery of a held FIFO fails promptly and names it" },
    { file: "test/macChange.test.ts", title: "native Mac update releases Obsidian from a FIFO that took the note" },
    { file: "test/macChange.test.ts", title: "native Mac recovery of an update (main: remote) waits for a helper alive at move" },
    { file: "test/macChange.test.ts", title: "native Mac recovery of an update before the move without its folder" },
    { file: "test/macChange.test.ts", title: "native Mac recovery of an update after the move without its folder" },
    { file: "test/macChange.test.ts", title: "native Mac recovery of an update after the move without its files" },
    { file: "test/macChange.test.ts", title: "native Mac creation, update and deletion create and use the folder in Application Support" },
    { file: "test/macChange.test.ts", title: "native Mac refuses a base that is a link before it touches a note" },
    { file: "test/macChange.test.ts", title: "native Mac refuses a base that is too open before it touches a note" },
    { file: "test/macChange.test.ts", title: "native Mac never creates its base inside the vault" },
    { file: "test/macChange.test.ts", title: "native Mac recovery opens only old folders and folders directly in the base" },
    { file: "test/macChange.test.ts", title: "native Mac interrupted update recovers from an old folder in /private/tmp" },
    { file: "test/macChange.test.ts", title: "native Mac interrupted deletion recovers from an old folder in /private/tmp" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup removes settled folders and nothing else" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps the folder a pending intent names" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps a folder whose helper is alive" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps the folder of a creation under way" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps a whole folder that holds bytes" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps a whole folder that holds an unexpected name" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps bytes and files that arrive while it runs" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps a file that took a verified name" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup leaves a folder that is no longer empty protected" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps a whole folder that changed after it was listed" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup stopped at unlink finishes next time" },
    { file: "test/macChange.test.ts", title: "native Mac change refuses a base that became too open after its folder was made" },
    { file: "test/macChange.test.ts", title: "native Mac recovery refuses a base that became too open and keeps what it holds" },
    { file: "test/macChange.test.ts", title: "native Mac recovery refuses a base that became a link and keeps what it holds" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup stops reading unexpected folders at its deadline" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup starts no last batch after its deadline" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps folders that belong to another user" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup leaves a stage that gained bytes protected" },
    { file: "test/macChange.test.ts", title: "native Mac recovery of an old folder never needs the new location" },
    { file: "test/macChange.test.ts", title: "native Mac cleanup keeps files and folders whose id is only dashes" },
    { file: "test/placement.test.ts", title: "native APFS fclonefileat with private stage and edit" },
    { file: "test/manual.test.ts", title: "darwin desktop PDF and EPUB placement and no-op retry" },
    { file: "test/manual.test.ts", title: "desktop book recovery before publication reuses the saved download" },
    { file: "test/manual.test.ts", title: "darwin root note recovery on host filesystem (before)" },
    { file: "test/release-workflow.test.ts", title: "publishes the draft once every file uploaded with 201" },
  ],
  win32: [
    { file: "test/placement.test.ts", title: "native NTFS exclusive placement and junction refusal" },
    { file: "test/manual.test.ts", title: "win32 desktop PDF and EPUB placement and no-op retry" },
    { file: "test/manual.test.ts", title: "desktop book recovery before publication reuses the saved download" },
    { file: "test/manual.test.ts", title: "win32 root note recovery on host filesystem (before)" },
  ],
};

/**
 * Verifies that every required native test for `platform` ran and passed in a Vitest JSON report.
 */
export function verifyNativeTests(report, platform = process.platform) {
  if (!Object.hasOwn(REQUIRED_NATIVE_TESTS, platform)) {
    const supported = Object.keys(REQUIRED_NATIVE_TESTS).join(", ");
    throw new Error(`Unsupported platform "${platform}". Supported platforms: ${supported}`);
  }
  if (!Array.isArray(report?.testResults)) {
    throw new Error("Invalid Vitest JSON report: expected testResults array.");
  }

  const required = REQUIRED_NATIVE_TESTS[platform];
  const problems = [];

  for (const { file, title } of required) {
    const matches = [];
    for (const suite of report.testResults) {
      const normalizedName = String(suite?.name ?? "").replace(/\\/g, "/");
      if (normalizedName !== file && !normalizedName.endsWith("/" + file)) continue;
      for (const assertion of suite?.assertionResults ?? []) {
        if (assertion?.title === title) matches.push(assertion);
      }
    }

    if (matches.length === 0) {
      problems.push({ file, title, status: "missing" });
    } else if (!matches.some(assertion => assertion.status === "passed")) {
      const status = matches.map(assertion => assertion.status ?? "unknown").join(", ");
      problems.push({ file, title, status });
    }
  }

  return { ok: problems.length === 0, checked: required.length, problems };
}

function parseCliArgs(argv) {
  let platform = process.platform;
  let reportPath = process.env.VITEST_REPORT ?? "";
  for (const arg of argv) {
    if (arg.startsWith("--platform=")) platform = arg.slice("--platform=".length);
    else if (arg.startsWith("--report=")) reportPath = arg.slice("--report=".length);
    else if (!arg.startsWith("-") && !reportPath) reportPath = arg;
  }
  return { platform, reportPath };
}

function main() {
  const { platform, reportPath } = parseCliArgs(process.argv.slice(2));
  if (!reportPath) {
    console.error("Missing Vitest JSON report path. Set VITEST_REPORT or pass --report=<path>.");
    process.exit(1);
  }

  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to read Vitest JSON report at ${reportPath}: ${message}`);
    process.exit(1);
  }

  let result;
  try {
    result = verifyNativeTests(report, platform);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exit(1);
  }

  if (!result.ok) {
    console.error(`Required native tests did not pass on ${platform}:`);
    for (const problem of result.problems) {
      console.error(`- ${problem.file} :: ${problem.title} (${problem.status})`);
    }
    process.exit(1);
  }

  console.log(`Verified ${result.checked} required native tests passed on ${platform}.`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main();
}
