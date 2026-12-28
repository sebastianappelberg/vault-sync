import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = join(import.meta.dirname, "..");
const testWorkflowPath = join(repoRoot, ".github/workflows/test.yml");
const macosWorkflowPath = join(repoRoot, ".github/workflows/test-macos.yml");
const obsidianWorkflowPath = join(repoRoot, ".github/workflows/obsidian.yml");
const releaseWorkflowPath = join(repoRoot, ".github/workflows/release.yml");
const verifyScriptPath = join(repoRoot, "scripts/verify-native-tests.mjs");

type RequiredEntry = { file: string; title: string };
type RequiredMap = Record<"linux" | "darwin" | "win32", RequiredEntry[]>;

function readNormalized(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

function loadRequiredTests(): RequiredMap {
  const scriptUrl = JSON.stringify(pathToFileURL(verifyScriptPath).href);
  const raw = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", `import { REQUIRED_NATIVE_TESTS } from ${scriptUrl}; process.stdout.write(JSON.stringify(REQUIRED_NATIVE_TESTS));`],
    { encoding: "utf8" },
  );
  return JSON.parse(raw) as RequiredMap;
}

function makeReport(platform: "linux" | "darwin" | "win32", entries: RequiredEntry[], override?: { index: number; status?: string; omit?: boolean }) {
  const byFile = new Map<string, Array<{ title: string; status: string }>>();
  entries.forEach((entry, index) => {
    if (override?.index === index && override.omit) return;
    const status = override?.index === index && override.status ? override.status : "passed";
    const list = byFile.get(entry.file) ?? [];
    list.push({ title: entry.title, status });
    byFile.set(entry.file, list);
  });

  const testResults = [...byFile.entries()].map(([file, assertionResults]) => ({
    name: platform === "win32"
      ? `D:\\a\\vault-sync\\vault-sync\\${file.replaceAll("/", "\\")}`
      : `/home/runner/work/vault-sync/vault-sync/${file}`,
    assertionResults,
  }));
  return { testResults };
}

function runVerifier(args: string[], report?: object): { ok: boolean; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "verify-native-"));
  try {
    const cliArgs = [verifyScriptPath, ...args];
    if (report !== undefined) {
      const reportPath = join(dir, "vitest-report.json");
      writeFileSync(reportPath, JSON.stringify(report));
      cliArgs.push(`--report=${reportPath}`);
    }
    try {
      const stdout = execFileSync(process.execPath, cliArgs, { encoding: "utf8", stdio: "pipe" });
      return { ok: true, stdout, stderr: "" };
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string };
      return { ok: false, stdout: String(err.stdout ?? ""), stderr: String(err.stderr ?? "") };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("CI workflow configuration", () => {
  const testYaml = readNormalized(testWorkflowPath);
  const macosYaml = readNormalized(macosWorkflowPath);
  const obsidianYaml = readNormalized(obsidianWorkflowPath);
  const releaseYaml = readNormalized(releaseWorkflowPath);

  it.each([["test.yml", testYaml], ["test-macos.yml", macosYaml], ["obsidian.yml", obsidianYaml]])("configures read-only triggers, concurrency and timeouts without secrets in %s", (_, yaml) => {
    expect(yaml).toMatch(/^on:\n[\s\S]*?\bpush:\n\s+branches:\s*\[main\]/m);
    expect(yaml).toMatch(/^on:\n[\s\S]*?\bpull_request:/m);
    expect(yaml).toContain("permissions:\n  contents: read");
    expect(yaml).not.toMatch(/\bwrite\b/);
    expect(yaml).not.toContain("${{ secrets.");
    expect(yaml).toMatch(/\bconcurrency:\n[\s\S]*?\bcancel-in-progress:/);
    expect(yaml).toMatch(/\btimeout-minutes:\s*\d+/);
  });

  it("tests on Linux and Windows, and waits for the macOS workflow", () => {
    expect(testYaml).toMatch(/\bfail-fast:\s*false\b/);
    expect(testYaml).toContain("os: [ubuntu-latest, windows-latest]");
    expect(testYaml).toContain("run: node scripts/macos-result.mjs\n");
    expect(testYaml).toContain("actions: read");
    expect(testYaml).toContain("run: npm run lint\n");
    expect(macosYaml).toContain("runs-on: macos-latest");
  });

  it("runs the plugin in Obsidian on every desktop system, without holding up a release", () => {
    expect(obsidianYaml).toContain("os: [ubuntu-latest, windows-latest, macos-latest]");
    expect(obsidianYaml).toContain("npm run test:obsidian");
    expect(releaseYaml).toContain("workflows: [Test]\n");
  });

  it("gives every Test run a macOS run of its own, found by the same title", () => {
    const triggers = (yaml: string) => yaml.match(/^on:\n(?: .*\n)+/m)?.[0];
    expect(triggers(testYaml)).toBe("on:\n  push:\n    branches: [main]\n  pull_request:\n");
    expect(triggers(macosYaml)).toBe(triggers(testYaml));
    const title = macosYaml.match(/^run-name: (.+)$/m)?.[1];
    expect(title).toContain("github.event.pull_request.number");
    expect(testYaml).toContain(`          RUN_TITLE: ${title}\n`);
  });

  it.each([["test.yml", testYaml], ["test-macos.yml", macosYaml]])("matches release workflow Node setup and runs ci, tests, native verifier and build in %s", (_, yaml) => {
    const releaseNode = releaseYaml.match(/uses:\s*(actions\/setup-node@\S+)\n(?:\s+if:.*\n)?\s+with:\n\s+node-version:\s*(\S+)\n\s+cache:\s*(\S+)/);
    expect(releaseNode).not.toBeNull();
    expect(yaml).toContain("uses: actions/checkout@v4");
    expect(yaml).toContain(`uses: ${releaseNode![1]}`);
    expect(yaml).toContain(`node-version: ${releaseNode![2]}`);
    expect(yaml).toContain(`cache: ${releaseNode![3]}`);
    expect(yaml).toContain("run: npm ci");
    expect(yaml).toContain("npm test -- --reporter=default --reporter=github-actions --reporter=json ");
    expect(yaml).toContain("node scripts/verify-native-tests.mjs");
    expect(yaml).toContain("run: npm run build");
  });
});

describe("native test execution verifier", () => {
  const required = loadRequiredTests();

  it("references existing test files for every platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(required[platform].length).toBeGreaterThan(0);
      for (const entry of required[platform]) {
        expect(existsSync(join(repoRoot, entry.file)), `${platform}: ${entry.file}`).toBe(true);
      }
    }
  });

  it.skipIf(process.platform === "win32")("requires current Mac recovery tests by their collected titles", () => {
    const file = "test/macChange.test.ts";
    // Collect without running the native helpers. Static parsing misses parameterized titles.
    const raw = execFileSync(process.execPath, [
      join(repoRoot, "node_modules/vitest/vitest.mjs"), "list", file, "--no-staticParse", "--json",
    ], { cwd: repoRoot, encoding: "utf8" });
    const collected = (JSON.parse(raw) as { name: string }[]).map(t => t.name.split(" > ").at(-1));
    const titles = required.darwin.filter(t => t.file === file).map(t => t.title);
    expect(titles).toContain("native Mac recovery opens only folders directly in the base");
    expect(titles.filter(title => !collected.includes(title))).toEqual([]);
  }, 30000);

  it.each(["linux", "darwin", "win32"] as const)("passes on %s when every required native test passed", platform => {
    const entries = required[platform];
    const run = runVerifier([`--platform=${platform}`], makeReport(platform, entries));
    expect(run.ok, run.stderr).toBe(true);
    expect(run.stdout).toContain(`Verified ${entries.length} required native tests passed on ${platform}.`);
  });

  it.each(["linux", "darwin", "win32"] as const)("fails on %s when a required native test is skipped or missing", platform => {
    const entries = required[platform];
    const skipped = runVerifier([`--platform=${platform}`], makeReport(platform, entries, { index: 0, status: "skipped" }));
    expect(skipped.ok).toBe(false);
    expect(skipped.stderr).toContain(entries[0]!.title);
    expect(skipped.stderr).toContain("skipped");

    const missing = runVerifier([`--platform=${platform}`], makeReport(platform, entries, { index: 0, omit: true }));
    expect(missing.ok).toBe(false);
    expect(missing.stderr).toContain(entries[0]!.title);
    expect(missing.stderr).toContain("missing");
  });

  it("rejects unsupported platforms", () => {
    const run = runVerifier(["--platform=freebsd"], { testResults: [] });
    expect(run.ok).toBe(false);
    expect(run.stderr).toContain('Unsupported platform "freebsd"');
  });
});
