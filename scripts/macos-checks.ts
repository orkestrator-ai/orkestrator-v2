/**
 * Runs the checks that need a GitHub-hosted Mac and reports each as passed,
 * failed or not run. `.github/workflows/macos-checks.yml` calls it every night
 * and on demand.
 *
 * A hosted Mac is not always available. GitHub then cancels the job after 15
 * minutes or more ("The job was not acquired by Runner of type hosted even
 * after multiple attempts") and ends its whole run as `failure`, whatever the
 * job's `continue-on-error` says (runs 52640600680 and 52648808624). A run that
 * is cancelled while its Mac job still waits ends as `cancelled` instead (run
 * 52620281702). No API cancels a single job. So every check gets a run of its
 * own (`macos-check-leg.yml`), which this script starts and watches from Linux:
 *
 * - A leg no Mac has taken after ten minutes is cancelled, before GitHub fails
 *   it, and run again after a pause.
 * - A leg that never got a Mac in any attempt is reported as not run, with a
 *   warning and a line in the run summary, and its empty run is deleted: a
 *   cancelled job marks the commit it ran on as failed, although nothing ran.
 * - Everything else that is not a success fails this script, naming the check:
 *   a failed job, a Mac job cancelled after it started (also when this script's
 *   own cancel arrived just after a Mac took it), a run in which the Mac job is
 *   missing, a leg somebody else ran again, and a leg GitHub's API could not
 *   start or follow. The leg's run is then kept.
 *
 * A leg can only be started on a branch, whose tip can move, so each leg is told
 * to check out the commit this script's own run is for.
 *
 * Cancelling this script's own run leaves its legs unwatched.
 *
 * Usage: bun scripts/macos-checks.ts <all|check id>
 *
 * Environment: GITHUB_TOKEN (with `actions: write`), and GitHub's own
 * GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_REF_NAME, GITHUB_SHA and
 * GITHUB_STEP_SUMMARY.
 */

import { appendFileSync } from "node:fs";

export const LEG_WORKFLOW = "macos-check-leg.yml";

/** Every check, by the `check` input of the leg workflow. */
export const MACOS_CHECKS = {
  "preview-worker-parity": "Preview worker staging parity (macos-15)",
  "bundled-bun-arm64": "Bundled Bun (macos-arm64)",
  "bundled-bun-x64": "Bundled Bun (macos-x64)",
  "native-menu": "Native menu (macos-15)",
  "packaged-log-controls": "Packaged log controls (macos-15)",
} as const;
export type MacosCheck = keyof typeof MACOS_CHECKS;

const MINUTE = 60_000;
/** GitHub gave up after 15 minutes at the earliest; stay well below that. */
export const QUEUE_LIMIT_MS = 10 * MINUTE;
export const RETRY_PAUSE_MS = 10 * MINUTE;
export const MAX_ATTEMPTS = 4;
/** GITHUB_TOKEN allows 1,000 requests an hour; five legs use at most 600. */
export const POLL_MS = MINUTE;

/** The fields read from a `GET /actions/runs/{id}/attempts/{n}/jobs` entry. */
export interface RunJob {
  name: string;
  status?: string | null;
  conclusion?: string | null;
  labels?: string[] | null;
  runner_id?: number | null;
  runner_name?: string | null;
  steps?: { name?: string; conclusion?: string | null }[] | null;
}

export interface LegRun {
  status: string;
  conclusion: string | null;
  attempt: number;
}

export interface ActionsApi {
  /** Starts a leg and returns its run id. */
  start(check: MacosCheck): Promise<number>;
  run(id: number): Promise<LegRun>;
  jobs(id: number, attempt: number): Promise<RunJob[]>;
  cancel(id: number): Promise<void>;
  /** Starts the given attempt of a run, unless it has already begun. */
  rerun(id: number, attempt: number): Promise<void>;
  remove(id: number): Promise<void>;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface LegResult {
  check: MacosCheck;
  outcome: "passed" | "failed" | "not-run";
  detail: string;
  /** Null when the run could not be started, or was deleted. */
  runId: number | null;
}

const isMac = (job: RunJob) => (job.labels ?? []).some((label) => /^macos-/i.test(label));
const hasRunner = (job: RunJob) =>
  Boolean(job.runner_id) || Boolean(job.runner_name) || (job.steps ?? []).length > 0;
/** A leg run lists the jobs of the other checks as skipped. */
const relevant = (jobs: RunJob[]) => jobs.filter((job) => job.conclusion !== "skipped");

/** Cancelled on a macOS label before any runner took it: no capacity. */
export function neverAcquiredMacosJob(job: RunJob): boolean {
  return isMac(job) && job.conclusion === "cancelled" && !hasRunner(job);
}

/** The Mac job is the only thing the run still waits for, and no Mac has it. */
export function waitingForMac(jobs: RunJob[]): boolean {
  const open = relevant(jobs).filter((job) => job.status !== "completed");
  return (
    open.length > 0 &&
    open.every((job) => isMac(job) && job.status !== "in_progress" && !hasRunner(job))
  );
}

function describeJob(job: RunJob): string {
  const steps = (job.steps ?? []).filter(
    (step) => step.conclusion === "failure" || step.conclusion === "cancelled",
  );
  const conclusion =
    job.conclusion === "cancelled" && hasRunner(job)
      ? "cancelled after it started"
      : (job.conclusion ?? job.status ?? "unknown");
  const at = steps.length > 0 ? ` at "${steps.map((step) => step.name).join('", "')}"` : "";
  return `${job.name}: ${conclusion}${at}`;
}

/** Judges a finished attempt. Only a Mac job no runner took is `no-runner`. */
export function judgeAttempt(
  conclusion: string | null,
  allJobs: RunJob[],
): { verdict: "passed" | "failed" | "no-runner"; detail: string } {
  const jobs = relevant(allJobs);
  const problems = jobs.filter((job) => job.conclusion !== "success");
  if (!jobs.some(isMac) && problems.length === 0) {
    return { verdict: "failed", detail: "the run has no macOS job, so nothing was checked" };
  }
  if (problems.length === 0) {
    return conclusion === "success"
      ? { verdict: "passed", detail: "passed" }
      : { verdict: "failed", detail: `the run ended as ${conclusion}` };
  }
  if (problems.every(neverAcquiredMacosJob)) {
    return { verdict: "no-runner", detail: "GitHub had no hosted macOS runner" };
  }
  return { verdict: "failed", detail: problems.map(describeJob).join("; ") };
}

const startedElsewhere = (attempt: number) =>
  `somebody else started attempt ${attempt} of this run, which this script did not follow`;

/** Waits for one attempt to finish, cancelling it when no Mac takes it in time. */
async function followAttempt(
  api: ActionsApi,
  clock: Clock,
  id: number,
  attempt: number,
): Promise<ReturnType<typeof judgeAttempt>> {
  let waitingSince: number | undefined;
  let cancelled = false;
  let started = false;
  for (;;) {
    const run = await api.run(id);
    // The conclusion is the newer attempt's, so it says nothing about these jobs.
    if (run.attempt > attempt) return { verdict: "failed", detail: startedElsewhere(run.attempt) };
    // Just after a rerun GitHub can still answer with the attempt before it.
    if (run.attempt === attempt) {
      if (run.status === "completed") {
        return judgeAttempt(run.conclusion, await api.jobs(id, attempt));
      }
      if (!started && !cancelled) {
        const jobs = await api.jobs(id, attempt);
        started = jobs.some((job) => isMac(job) && hasRunner(job));
        if (waitingForMac(jobs)) {
          waitingSince ??= clock.now();
          if (clock.now() - waitingSince >= QUEUE_LIMIT_MS) {
            await api.cancel(id);
            cancelled = true;
          }
        } else {
          waitingSince = undefined;
        }
      }
    }
    await clock.sleep(POLL_MS);
  }
}

/** Starts one check and follows it to a result. Never throws. */
export async function runLeg(
  api: ActionsApi,
  clock: Clock,
  check: MacosCheck,
  log: (line: string) => void = () => {},
): Promise<LegResult> {
  let runId: number | null = null;
  try {
    runId = await api.start(check);
    log(`${MACOS_CHECKS[check]}: started run ${runId}`);
    for (let attempt = 1; ; attempt += 1) {
      const { verdict, detail } = await followAttempt(api, clock, runId, attempt);
      log(`${MACOS_CHECKS[check]}: attempt ${attempt}: ${detail}`);
      // Only an attempt no Mac took is repeated. A job that started and was cut
      // short may have been failing, so a later pass must not hide it.
      if (verdict !== "no-runner") return { check, outcome: verdict, detail, runId };
      if (attempt >= MAX_ATTEMPTS) break;
      await clock.sleep(RETRY_PAUSE_MS);
      await api.rerun(runId, attempt + 1);
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { check, outcome: "failed", detail: `could not be followed: ${reason}`, runId };
  }
  const detail = `GitHub had no hosted macOS runner in ${MAX_ATTEMPTS} attempts, so nothing was checked`;
  try {
    // Deleting the run would delete an attempt somebody else started since.
    const { attempt } = await api.run(runId);
    if (attempt > MAX_ATTEMPTS) {
      return { check, outcome: "failed", detail: startedElsewhere(attempt), runId };
    }
    await api.remove(runId);
    return { check, outcome: "not-run", detail, runId: null };
  } catch (error) {
    // Only the commit's colour depends on this, so the result stands.
    log(`${MACOS_CHECKS[check]}: could not delete the empty run ${runId}: ${String(error)}`);
    return { check, outcome: "not-run", detail, runId };
  }
}

const OUTCOME_LABEL = { passed: "Passed", failed: "Failed", "not-run": "Did not run" } as const;

/** The run summary, the annotations, and whether the workflow run fails. */
export function report(results: readonly LegResult[], runUrl: (id: number) => string) {
  const annotations = results.flatMap(({ check, outcome, detail }) => {
    if (outcome === "passed") return [];
    const [level, title] =
      outcome === "failed"
        ? ["error", "macOS check failed"]
        : ["warning", "macOS check did not run"];
    const message = `${MACOS_CHECKS[check]}: ${detail}`;
    const escaped = message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
    return [`::${level} title=${title}::${escaped}`];
  });
  const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll(/\s+/g, " ");
  const summary = [
    "### macOS checks",
    "",
    "| Check | Result | Detail | Run |",
    "| --- | --- | --- | --- |",
    ...results.map(
      ({ check, outcome, detail, runId }) =>
        `| ${MACOS_CHECKS[check]} | ${OUTCOME_LABEL[outcome]} | ${cell(detail)} | ` +
        `${runId === null ? "none" : `[${runId}](${runUrl(runId)})`} |`,
    ),
    "",
  ].join("\n");
  return { annotations, summary, failed: results.some(({ outcome }) => outcome === "failed") };
}

export function selectChecks(selection: string | undefined): MacosCheck[] {
  const checks = Object.keys(MACOS_CHECKS) as MacosCheck[];
  if (selection === "all") return checks;
  const check = checks.find((id) => id === selection);
  if (!check) throw new Error(`expected one of: all, ${checks.join(", ")}`);
  return [check];
}

/** GitHub's REST API with the job token. */
export function githubActionsApi(
  env: Record<string, string | undefined>,
  sleep: (ms: number) => Promise<void>,
  fetchImpl: typeof fetch = fetch,
): ActionsApi {
  const {
    GITHUB_REPOSITORY: repo,
    GITHUB_REF_NAME: ref,
    GITHUB_SHA: sha,
    GITHUB_TOKEN: token,
  } = env;
  if (!repo || !ref || !sha || !token) {
    throw new Error("GITHUB_REPOSITORY, GITHUB_REF_NAME, GITHUB_SHA and GITHUB_TOKEN are required");
  }
  const base = `${env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${repo}/actions`;

  async function request(
    method: string,
    path: string,
    {
      body,
      retry = true,
      accept = [],
    }: { body?: unknown; retry?: boolean; accept?: number[] } = {},
  ): Promise<{ status: number; body: unknown }> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= (retry ? 4 : 1); attempt += 1) {
      if (attempt > 1) await sleep(attempt * 5_000);
      try {
        const response = await fetchImpl(`${base}${path}`, {
          method,
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${token}`,
            // From this version on, starting a workflow returns its run id.
            "x-github-api-version": "2026-03-10",
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        if (response.ok || accept.includes(response.status)) {
          return { status: response.status, body: text ? JSON.parse(text) : null };
        }
        lastError = new Error(`GitHub answered ${response.status} to ${method} ${path}`);
        if (response.status < 500 && response.status !== 429) break;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError;
  }

  async function run(id: number): Promise<LegRun> {
    const body = (await request("GET", `/runs/${id}`)).body as {
      status: string;
      conclusion: string | null;
      run_attempt?: number;
    };
    return { status: body.status, conclusion: body.conclusion, attempt: body.run_attempt ?? 1 };
  }

  return {
    async start(check) {
      // Not repeated on an error: GitHub may have started the first one, and
      // nothing would watch it.
      const { body } = await request("POST", `/workflows/${LEG_WORKFLOW}/dispatches`, {
        // GitHub takes only a branch or tag here, and it may have moved on.
        body: { ref, inputs: { check, sha } },
        retry: false,
      });
      const id = (body as { workflow_run_id?: number } | null)?.workflow_run_id;
      if (!id) throw new Error("GitHub did not return the id of the run it started");
      return id;
    },
    run,
    async jobs(id, attempt) {
      const { body } = await request("GET", `/runs/${id}/attempts/${attempt}/jobs?per_page=100`);
      const jobs = (body as { jobs?: RunJob[] } | null)?.jobs;
      if (!Array.isArray(jobs)) throw new Error("GitHub did not return a jobs array");
      return jobs;
    },
    async cancel(id) {
      // 409: the run finished in the meantime.
      await request("POST", `/runs/${id}/cancel`, { accept: [409] });
    },
    async rerun(id, attempt) {
      const begun = async () => (await run(id)).attempt >= attempt;
      if (await begun()) return;
      let lastError: unknown;
      for (let tries = 1; tries <= 4; tries += 1) {
        try {
          await request("POST", `/runs/${id}/rerun`, { retry: false });
          return;
        } catch (error) {
          lastError = error;
        }
        // GitHub may have started the attempt although its answer was an error
        // or got lost. It then refuses a second request, so look before that.
        await sleep(tries * 5_000);
        if (await begun()) return;
      }
      throw lastError;
    },
    async remove(id) {
      await request("DELETE", `/runs/${id}`);
    },
  };
}

async function main(): Promise<number> {
  const checks = selectChecks(process.argv[2]);
  const api = githubActionsApi(process.env, Bun.sleep);
  const clock: Clock = { now: () => performance.now(), sleep: Bun.sleep };
  const results = await Promise.all(checks.map((check) => runLeg(api, clock, check, console.log)));
  const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  const { annotations, summary, failed } = report(
    results,
    (id) => `${server}/${process.env.GITHUB_REPOSITORY}/actions/runs/${id}`,
  );
  for (const annotation of annotations) console.log(annotation);
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  return failed ? 1 : 0;
}

if (import.meta.main) {
  process.exitCode = await main();
}
