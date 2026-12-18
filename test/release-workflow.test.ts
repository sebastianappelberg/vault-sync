import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** The shell script of a workflow step, as GitHub Actions runs it. */
function stepScript(name: string): string {
  const yaml = readFileSync(join(import.meta.dirname, "../.github/workflows/release.yml"), "utf8").replace(/\r\n/g, "\n");
  const start = yaml.indexOf("run: |\n", yaml.indexOf(`- name: ${name}`)) + "run: |\n".length;
  const lines: string[] = [];
  for (const line of yaml.slice(start).split("\n")) {
    if (line && !line.startsWith("          ")) break;
    lines.push(line.slice(10));
  }
  return lines.join("\n");
}

/** Runs the publish step with stand-ins for `gh` and `curl`; `uploadStatus` is what uploading manifest.json answers. */
function publish(uploadStatus: string): { ok: boolean; calls: string; output: string } {
  const dir = mkdtempSync(join(tmpdir(), "release-step-"));
  try {
    writeFileSync(join(dir, "step.sh"), stepScript("Publish the release"));
    writeFileSync(
      join(dir, "gh"),
      `#!/bin/sh\necho "gh $*" >> "${dir}/calls"\ncase "$*" in\n  *"-X PATCH"*) exit 0;;\n  *"releases -f tag_name"*) echo 77; exit 0;;\nesac\nexit 3\n`,
    );
    writeFileSync(
      join(dir, "curl"),
      `#!/bin/sh\necho "curl" >> "${dir}/calls"\ncase "$*" in *manifest.json*) printf "${uploadStatus}"; exit 0;; esac\nprintf 201\n`,
    );
    writeFileSync(join(dir, "calls"), "");
    chmodSync(join(dir, "gh"), 0o755);
    chmodSync(join(dir, "curl"), 0o755);
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_SHA: "abc", VERSION: "1.2.3", PRERELEASE: "false" };
    try {
      const output = execFileSync("bash", ["-e", join(dir, "step.sh")], { env, encoding: "utf8", stdio: "pipe" });
      return { ok: true, calls: readFileSync(join(dir, "calls"), "utf8"), output };
    } catch (error) {
      return { ok: false, calls: readFileSync(join(dir, "calls"), "utf8"), output: String((error as { stdout?: string }).stdout ?? "") };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// release.yml runs on ubuntu-latest only; skip the bash stub execution on Windows.
describe.skipIf(process.platform === "win32")("release workflow publish step", () => {
  it("publishes the draft once every file uploaded with 201", () => {
    const run = publish("201");
    expect(run.ok).toBe(true);
    expect(run.calls).toContain("-X PATCH repos/o/r/releases/77 -F draft=false");
  });

  it("never publishes a draft whose upload was redirected or failed", () => {
    for (const status of ["307", "500"]) {
      const run = publish(status);
      expect(run.ok).toBe(false);
      expect(run.calls).not.toContain("PATCH");
      expect(run.output).toContain(`got ${status}, not 201`);
    }
  });
});
