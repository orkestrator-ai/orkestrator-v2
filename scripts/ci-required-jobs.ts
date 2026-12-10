/**
 * The summary gate of a workflow run: every job it needs must have passed,
 * or been skipped by its path flag, or be a macOS leg GitHub never started.
 *
 * GitHub's hosted macOS runners are scarce (the Free plan allows five at
 * once, and GitHub reports capacity constraints on macOS arm64). A macOS job
 * that no runner picks up is cancelled after several attempts ("The job was
 * not acquired by Runner of type hosted even after multiple attempts"), and
 * its matrix job's `needs` result reads `abandoned`. Counting that as a
 * failure turned whole runs red with every test passing (CI runs 48656106209
 * and 48134908687, Validate Bun runtime run 48355342306).
 *
 * So a job named with `--macos-job` is judged leg by leg from the run's own
 * job list (GitHub's REST API, which reports each leg's real conclusion even
 * where a job-level `continue-on-error` hides it from `needs`). A leg passes
 * when it succeeded. It is excused, with a `::warning::` naming it, only when
 * all of these hold: it ran on a macOS label, it ended `cancelled`, and it
 * never got a runner (no runner id or name, no steps). Everything else stays
 * fatal: any `failure`, a macOS leg cancelled after it started, any
 * `cancelled` or `abandoned` job that is not a named macOS job, and an
 * unreadable job list (the gate fails closed rather than guess).
 *
 * The gate job runs under `if: !cancelled()`, so it never judges a run that
 * was itself cancelled; a cancelled run also cancels its other jobs, which
 * are fatal here regardless.
 *
 * Usage (in the gate job, after checking out the repository):
 *   bun scripts/ci-required-jobs.ts \
 *     [--path-flag <job-id>=<flag>]... [--macos-job <job-id>=<job name>]...
 *
 * `--path-flag` lets a job that its path flag (the `changes` job's output,
 * scripts/ci-changes.ts) set to `false` be skipped. `--macos-job` names a job
 * whose macOS legs may go unstarted; `<job name>` is its `name:` before any
 * matrix suffix, so `Bundled Bun` matches `Bundled Bun (macos-arm64)`.
 *
 * Environment: NEEDS (`${{ toJSON(needs) }}`), GITHUB_TOKEN (with
 * `actions: read`), and GitHub's own GITHUB_API_URL, GITHUB_REPOSITORY,
 * GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT and GITHUB_STEP_SUMMARY.
 */

import { appendFileSync } from "node:fs";

export type NeedsContext = Record<string, { result?: string; outputs?: Record<string, string> }>;

/** The fields of a `GET /actions/runs/{id}/attempts/{n}/jobs` entry the gate reads. */
export interface RunJob {
  name: string;
  status?: string | null;
  conclusion?: string | null;
  labels?: string[] | null;
  runner_id?: number | null;
  runner_name?: string | null;
  steps?: unknown[] | null;
}

export interface GateConfig {
  /** Job id to the `changes` output whose `false` lets it be skipped. */
  pathFlags: Record<string, string>;
  /** Job id to its display name before any matrix suffix. */
  macosJobs: Record<string, string>;
}

export interface GateVerdict {
  failures: string[];
  warnings: string[];
}

export function parseGateArgs(args: readonly string[]): GateConfig {
  const config: GateConfig = { pathFlags: {}, macosJobs: {} };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    const value = args[index + 1];
    const target =
      flag === "--path-flag"
        ? config.pathFlags
        : flag === "--macos-job"
          ? config.macosJobs
          : undefined;
    if (!target) throw new Error(`unknown argument: ${flag}`);
    const separator = value?.indexOf("=") ?? -1;
    if (!value || separator <= 0 || separator === value.length - 1) {
      throw new Error(`${flag} needs <job-id>=<value>`);
    }
    target[value.slice(0, separator)] = value.slice(separator + 1);
    index += 1;
  }
  return config;
}

/** The legs of one job: the job itself, or its matrix legs `<name> (<values>)`. */
export function legsOf(name: string, runJobs: readonly RunJob[]): RunJob[] {
  return runJobs.filter((job) => job.name === name || job.name.startsWith(`${name} (`));
}

/** Cancelled on a macOS label before any runner took it: no capacity. */
export function neverAcquiredMacosLeg(job: RunJob): boolean {
  const macos = (job.labels ?? []).some((label) => /^macos-/i.test(label));
  const noRunner = !job.runner_id && !job.runner_name;
  const noSteps = (job.steps ?? []).length === 0;
  return macos && job.conclusion === "cancelled" && noRunner && noSteps;
}

/** A job its path flag skipped: it passes without being looked at further. */
function skippedByFlag(id: string, needs: NeedsContext, config: GateConfig): boolean {
  const flag = config.pathFlags[id];
  const flags = needs.changes?.outputs ?? {};
  return needs[id]?.result === "skipped" && flag !== undefined && flags[flag] === "false";
}

/**
 * The `--macos-job` jobs that have to be judged from their legs. A real
 * failure is fatal whatever the job list says and a skip is judged by its
 * path flag, so neither needs the list. Every other result does, `success`
 * included: a job-level continue-on-error can report a failed leg as success
 * in `needs`.
 */
export function jobsNeedingLegs(needs: NeedsContext, config: GateConfig): string[] {
  return Object.keys(config.macosJobs).filter((id) => {
    const result = needs[id]?.result;
    return result !== undefined && result !== "failure" && result !== "skipped";
  });
}

/**
 * Judges a run's jobs. `runJobs` is only consulted for the jobs
 * `jobsNeedingLegs` names; `undefined` means the job list could not be read,
 * which fails those jobs.
 */
export function evaluateGate(
  needs: NeedsContext,
  config: GateConfig,
  runJobs: readonly RunJob[] | undefined,
): GateVerdict {
  const failures: string[] = [];
  const warnings: string[] = [];
  const jobs = Object.entries(needs);
  if (jobs.length === 0) return { failures: ["no jobs to check"], warnings };
  const byLegs = new Set(jobsNeedingLegs(needs, config));

  for (const [id, { result }] of jobs) {
    if (skippedByFlag(id, needs, config)) continue;
    if (!byLegs.has(id)) {
      if (result !== "success") failures.push(`${id}: ${result}`);
      continue;
    }
    if (!runJobs) {
      failures.push(`${id}: ${result} (the run's job list could not be read to check its legs)`);
      continue;
    }
    const name = config.macosJobs[id]!;
    const legs = legsOf(name, runJobs);
    if (legs.length === 0) {
      failures.push(`${id}: ${result} (no job named "${name}" in this run attempt)`);
      continue;
    }
    for (const leg of legs) {
      if (leg.status === "completed" && leg.conclusion === "success") continue;
      if (neverAcquiredMacosLeg(leg)) {
        warnings.push(
          `${leg.name} did not run: GitHub assigned it no hosted macOS runner (runner capacity), ` +
            "so its checks were not performed in this run.",
        );
        continue;
      }
      failures.push(`${id}: ${leg.name}: ${leg.conclusion ?? leg.status ?? "unknown"}`);
    }
  }
  return { failures, warnings };
}

async function fetchRunJobs(env: Record<string, string | undefined>): Promise<RunJob[]> {
  const api = env.GITHUB_API_URL ?? "https://api.github.com";
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId, GITHUB_TOKEN: token } = env;
  const attempt = env.GITHUB_RUN_ATTEMPT ?? "1";
  if (!repo || !runId || !token) {
    throw new Error("GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_TOKEN are required");
  }
  const jobs: RunJob[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `${api}/repos/${repo}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100&page=${page}`;
    const body = await fetchJson(url, token);
    const batch = (body as { jobs?: RunJob[] }).jobs ?? [];
    jobs.push(...batch);
    if (batch.length < 100) return jobs;
  }
  throw new Error("the run lists more than 1000 jobs");
}

async function fetchJson(url: string, token: string): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "x-github-api-version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) return await response.json();
      lastError = new Error(`GitHub answered ${response.status}`);
      if (response.status < 500 && response.status !== 429) break;
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(attempt * 2_000);
  }
  throw lastError;
}

async function main(): Promise<number> {
  const config = parseGateArgs(process.argv.slice(2));
  const needs = JSON.parse(process.env.NEEDS ?? "{}") as NeedsContext;
  let runJobs: RunJob[] | undefined;
  if (jobsNeedingLegs(needs, config).length > 0) {
    try {
      runJobs = await fetchRunJobs(process.env);
    } catch (error) {
      console.error(
        `Could not read this run's jobs: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const { failures, warnings } = evaluateGate(needs, config, runJobs);
  for (const warning of warnings) console.log(`::warning title=macOS job did not run::${warning}`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary && warnings.length > 0) {
    const lines = ["### Jobs that did not run", "", ...warnings.map((line) => `- ${line}`), ""];
    appendFileSync(summary, lines.join("\n"));
  }
  if (failures.length > 0) {
    console.error(failures.join("\n"));
    return 1;
  }
  console.log(
    warnings.length > 0
      ? "Every job passed or was skipped by its path flag, except the macOS legs above that no runner started."
      : "Every job passed or was skipped by its path flag.",
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main();
}
