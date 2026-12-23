// Reports how the "Test macOS" workflow did for a commit.
//
// GitHub is often short of macOS runners, and its job timeouts don't cover the wait for one.
// So the macOS tests are a workflow of their own, and this script decides what they count for:
//   node scripts/macos-result.mjs        Waits. Tests that no Mac started within 5 minutes count
//                                        as passing, with a warning; tests started in time must pass.
//   node scripts/macos-result.mjs --now  Doesn't wait: writes macos=passed|failed|untested to
//                                        GITHUB_OUTPUT, for the release workflow.
// Needs GH_TOKEN, GITHUB_REPOSITORY and SHA (the commit the macOS tests ran for), and for a pull
// request RUN_TITLE (the title of its macOS run).
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const START_LIMIT_MS = 5 * 60_000;
const POLL_MS = 15_000;
const MAX_FAILED_READS = 8;

/**
 * What a run and the jobs of its latest attempt say: "waiting" (no Mac yet), "running", "passed",
 * "failed", or "untested" (it ended without a Mac ever starting it).
 */
export function macosState(run, jobs) {
  if (!run) return "waiting";
  if (run.status === "completed" && run.conclusion === "success") return "passed";
  // A job GitHub gave up on also has a start time, so only a runner or steps prove that it ran.
  const started = jobs.some(job => job.status === "in_progress" || job.runner_id > 0 || job.steps?.length > 0);
  if (run.status !== "completed") return started ? "running" : "waiting";
  const cancelled = jobs.length ? jobs.every(job => job.conclusion === "cancelled") : run.conclusion === "cancelled";
  return !started && cancelled ? "untested" : "failed";
}

/**
 * The macOS run of the same event, from the runs of one commit (newest first). Two pull requests can
 * share a commit but merge it into different bases, so theirs must match by title as well.
 */
export function selectRun(runs, eventName, title) {
  if (eventName !== "pull_request") return runs.find(run => run.event === "push");
  return runs.find(run => run.event === "pull_request" && run.display_title === title);
}

/** Waits for "passed", "failed" or "untested". `read` returns the latest run and its jobs. */
export async function waitForMacos({ read, now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const watchingSince = now();
  for (let failedReads = 0; ; await sleep(POLL_MS)) {
    const askedAt = now();
    let answer;
    try {
      answer = await read();
      failedReads = 0;
    } catch (error) {
      // An unanswered question is not an unstarted test: keep asking, and in the end fail.
      if (++failedReads >= MAX_FAILED_READS) throw error;
      continue;
    }
    const state = macosState(answer.run, answer.jobs);
    if (state === "passed" || state === "untested") return state;
    // The wait began when the macOS run did, if that was before this script.
    const queuedAt = Date.parse(answer.run?.run_started_at ?? "");
    const since = queuedAt < watchingSince ? queuedAt : watchingSince;
    const deadline = since + START_LIMIT_MS;
    if (state === "waiting") {
      if (askedAt >= deadline) return "untested";
      continue;
    }
    // Go by when the Mac started, not by when this noticed: a late start doesn't count.
    if (answer.jobs.some(job => Date.parse(job.started_at ?? "") > deadline)) return "untested";
    if (state === "failed") return state;
  }
}

async function readFromGitHub() {
  const { GH_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_NAME, SHA, RUN_TITLE } = process.env;
  const get = async path => {
    const response = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}/actions/${path}`, {
      headers: { Authorization: `Bearer ${GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "github-actions" },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to actions/${path}`);
    return response.json();
  };
  const { workflow_runs: runs } = await get(`workflows/test-macos.yml/runs?head_sha=${SHA}&per_page=100`);
  const run = selectRun(runs, GITHUB_EVENT_NAME, RUN_TITLE);
  return { run, jobs: run ? (await get(`runs/${run.id}/jobs?per_page=100`)).jobs : [] };
}

async function main() {
  const required = ["GH_TOKEN", "GITHUB_REPOSITORY", "SHA"];
  if (process.env.GITHUB_EVENT_NAME === "pull_request") required.push("RUN_TITLE");
  for (const name of required) {
    if (!process.env[name]) throw new Error(`${name} is not set`);
  }
  if (process.argv.includes("--now")) {
    const { run, jobs } = await readFromGitHub();
    const state = macosState(run, jobs);
    const result = state === "passed" || state === "failed" ? state : "untested";
    console.log(`macOS tests: ${result}`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `macos=${result}\n`);
    return;
  }
  const result = await waitForMacos({ read: readFromGitHub });
  if (result === "failed") {
    console.log("::error::The macOS tests failed. See the Test macOS workflow run of this commit.");
    process.exitCode = 1;
  } else if (result === "untested") {
    console.log("::warning::Not tested on macOS: no Mac runner started the tests within 5 minutes. This counts as passing.");
  } else {
    console.log("The macOS tests passed.");
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.log(`::error::Couldn't read the macOS test result: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
