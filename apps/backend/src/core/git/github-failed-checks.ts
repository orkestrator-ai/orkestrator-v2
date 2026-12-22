/**
 * What failed on a pull request's checks: the one reader of failed GitHub
 * Actions jobs and logs, used by the pull request viewer's log view and by
 * "Fix with agent". Automations that react to failing checks must use it too.
 *
 * It reads only the failed part of a job's log, bounds everything it returns,
 * and answers an unreadable log with the reason instead of throwing. Checks of
 * other CI systems have no log here; they keep their name, summary and link.
 *
 * Log text is untrusted and private: nothing here logs, and callers must not
 * put it in Orkestrator's logs or treat it as instructions.
 */
import {
  gitHubActionsJobOf,
  isFailingCheck,
  type GitHubActionsJobLink,
  type GitHubFailedCheckLog,
  type GitHubFailedChecksRerun,
} from "@orkestrator/protocol/github-pull-request-checks";
import type {
  GitHubPullRequestCheck,
  GitHubPullRequestRef,
} from "@orkestrator/protocol/github-pull-requests";
import {
  GitHubApiError,
  githubRequest,
  isRecord,
  numberValue,
  sanitizeGitHubError,
  stringValue,
  type GitHubFetch,
} from "./github.js";
import {
  getGitHubPullRequest,
  repoPath,
  type GitHubConditionalCache,
} from "./github-pull-requests.js";
import {
  downloadJobLogTail,
  GITHUB_REPOSITORY_LIMITS,
  readJobAnnotations,
  rerunWorkflowRun,
} from "./github-repository-access.js";

export const FAILED_CHECK_LIMITS = {
  /** Kept of each log: its failed steps' last lines. */
  logChars: GITHUB_REPOSITORY_LIMITS.logTailChars,
  /** Read from the end of the log to find the failed steps in. */
  logWindowChars: 256 * 1024,
  /** Failed steps kept from one log, the last ones first. */
  logSections: 4,
  /** Logs read for one report; later failing checks keep only their link. */
  logs: 20,
  concurrentLogs: 4,
  steps: 20,
  nameChars: 200,
} as const;

const L = FAILED_CHECK_LIMITS;
const CUT_LOG_REASON = `The log is longer than ${GITHUB_REPOSITORY_LIMITS.logDownloadBytes / (1024 * 1024)} MiB, so its end, where the failure is, was not read.`;

type Repository = { owner: string; repo: string };
type RequestOptions = { fetchImpl?: GitHubFetch };

/** One failing check with what could be learned about it. */
export type FailedCheckReport = {
  check: GitHubPullRequestCheck;
  /** The GitHub Actions run and job, or null for another CI system. */
  actions: GitHubActionsJobLink | null;
  /** Null for another CI system. */
  log: GitHubFailedCheckLog | null;
};

// ---------------------------------------------------------------------------
// Log text

const TIMESTAMP = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;
const ESCAPE_SEQUENCES =
  // oxlint-disable-next-line no-control-regex
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const STEP_START = "##[group]Run ";
const ERROR_MARKER = "##[error]";

function plainLine(line: string): string {
  return line.replace(TIMESTAMP, "").replace(ESCAPE_SEQUENCES, "").replace(CONTROL_CHARACTERS, "");
}

/** Runner markers as GitHub's own log view words them. */
function readableLine(line: string): string {
  return line
    .replace(/^##\[error\]/, "Error: ")
    .replace(/^##\[warning\]/, "Warning: ")
    .replace(/^##\[(?:group|section|command|debug|notice)\]/, "");
}

/** The end of `lines`, at most `maxChars`, starting on a whole line where one fits. */
function tailOf(lines: readonly string[], maxChars: number): { text: string; clipped: boolean } {
  const text = lines.join("\n").trimEnd();
  if (text.length <= maxChars) return { text, clipped: false };
  const tail = text.slice(-maxChars);
  const lineStart = tail.indexOf("\n") + 1;
  return { text: tail.slice(lineStart < tail.length ? lineStart : 0), clipped: true };
}

/**
 * The failed part of a job log: each step that reported an error, up to its
 * last error, leaving out the steps that passed and the clean-up after the
 * failure. A log without an error marker (a cancelled job) gives its end.
 *
 * `truncated` is about that part only: lines of a failed step are missing.
 * `startMissing` says `raw` begins somewhere inside the log.
 */
export function failedPartOfLog(
  raw: string,
  maxChars: number = L.logChars,
  startMissing = false,
): { text: string; truncated: boolean } {
  const steps: string[][] = [[]];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = plainLine(rawLine);
    if (line.startsWith(STEP_START)) steps.push([]);
    if (line !== "##[endgroup]") steps.at(-1)?.push(line);
  }
  let startsInFailedStep = false;
  const failed = steps.flatMap((lines, index) => {
    const last = lines.findLastIndex((line) => line.startsWith(ERROR_MARKER));
    if (last < 0) return [];
    if (index === 0) startsInFailedStep = true;
    return [lines.slice(0, last + 1).map(readableLine)];
  });
  if (failed.length === 0) {
    const { text, clipped } = tailOf(steps.flat().map(readableLine), maxChars);
    return { text, truncated: clipped || startMissing };
  }
  const kept = failed.slice(-L.logSections);
  const separator = "\n…\n";
  const share = Math.floor((maxChars - separator.length * (kept.length - 1)) / kept.length);
  const parts = kept.map((lines) => tailOf(lines, share));
  return {
    text: parts.map((part) => part.text).join(separator),
    truncated:
      failed.length > kept.length ||
      parts.some((part) => part.clipped) ||
      (startMissing && startsInFailedStep),
  };
}

// ---------------------------------------------------------------------------
// Jobs

function failedStepNames(job: Record<string, unknown>): string[] {
  const steps = Array.isArray(job.steps) ? job.steps.filter(isRecord) : [];
  const named = (conclusions: readonly string[]) =>
    steps
      .filter((step) => conclusions.includes(stringValue(step.conclusion)))
      .map((step) => stringValue(step.name).slice(0, L.nameChars))
      .filter(Boolean)
      .slice(0, L.steps);
  const failed = named(["failure", "timed_out"]);
  return failed.length > 0 ? failed : named(["cancelled"]);
}

function readFailure(error: unknown, token: string): string {
  if (error instanceof GitHubApiError) return sanitizeGitHubError(error, token);
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
    ? "GitHub took too long to send this log."
    : "GitHub could not be reached for this log.";
}

/** Where a check says its job ran. Whoever created the check chose its link. */
export type ExpectedJob = { runId: number; headSha: string };

/**
 * One failed GitHub Actions job: its failed steps, its annotations and the
 * failed part of its log. Never throws for a read GitHub refused or failed;
 * `unavailableReason` then says why there is no log.
 *
 * The job must be of the expected run and commit. Until GitHub confirms that,
 * nothing it wrote is read, so another commit's output is never taken for this
 * one's failure.
 */
export async function readFailedCheckLog(
  token: string,
  repository: Repository,
  jobId: number,
  expected: ExpectedJob,
  { fetchImpl = fetch }: RequestOptions = {},
): Promise<GitHubFailedCheckLog> {
  if (!Number.isSafeInteger(jobId) || jobId <= 0) {
    throw new GitHubApiError("jobId must be a positive integer.", { code: "validation" });
  }
  const access = { owner: repository.owner, name: repository.repo };
  const unread = (unavailableReason: string): GitHubFailedCheckLog => ({
    jobId,
    jobName: "",
    // GitHub redirects a check run's address to its job page.
    htmlUrl: `https://github.com/${repository.owner}/${repository.repo}/runs/${jobId}`,
    failedSteps: [],
    annotations: [],
    truncated: false,
    unavailableReason,
  });
  let job: Record<string, unknown>;
  try {
    const { data } = await githubRequest<unknown>(
      token,
      `${repoPath(repository)}/actions/jobs/${jobId}`,
      "read the job",
      {},
      fetchImpl,
    );
    job = isRecord(data) ? data : {};
  } catch (error) {
    return unread(readFailure(error, token));
  }
  if (numberValue(job.run_id) !== expected.runId || job.head_sha !== expected.headSha) {
    return unread("This check links to a job that did not run for the pull request's commit.");
  }
  const [annotations, tail] = await Promise.all([
    readJobAnnotations(token, access, jobId, fetchImpl).catch(() => null),
    downloadJobLogTail(token, access, jobId, L.logWindowChars, fetchImpl).catch(
      (error: unknown) => ({ status: "failed" as const, reason: readFailure(error, token) }),
    ),
  ]);
  const jobUrl = stringValue(job.html_url);
  const result: GitHubFailedCheckLog = {
    jobId,
    jobName: stringValue(job.name).slice(0, L.nameChars),
    ...(stringValue(job.workflow_name)
      ? { workflowName: stringValue(job.workflow_name).slice(0, L.nameChars) }
      : {}),
    htmlUrl: jobUrl.startsWith("https://github.com/") ? jobUrl : unread("").htmlUrl,
    failedSteps: failedStepNames(job),
    annotations: annotations?.annotations ?? [],
    truncated: false,
  };
  switch (tail.status) {
    case "available": {
      // The failure is at a log's end. What precedes the cut is mostly steps
      // that passed, which would read as the failure.
      if (tail.cut) return { ...result, unavailableReason: CUT_LOG_REASON };
      const part = failedPartOfLog(tail.text, L.logChars, tail.clipped);
      if (!part.text.trim()) return { ...result, unavailableReason: "The job wrote no log." };
      return { ...result, log: part.text, truncated: part.truncated };
    }
    case "missing":
      return {
        ...result,
        unavailableReason:
          stringValue(job.status) && job.status !== "completed"
            ? "The job is still running, so its log isn't ready."
            : "The log has expired or isn't available on GitHub.",
      };
    case "unavailable":
      return {
        ...result,
        unavailableReason: tail.httpStatus
          ? `GitHub refused to send this log (HTTP ${tail.httpStatus}).`
          : "GitHub did not send this log.",
      };
    case "failed":
      return { ...result, unavailableReason: tail.reason };
  }
}

function unreadLog(link: GitHubActionsJobLink, href: string, reason: string): GitHubFailedCheckLog {
  return {
    jobId: link.jobId ?? 0,
    jobName: "",
    htmlUrl: href,
    failedSteps: [],
    annotations: [],
    truncated: false,
    unavailableReason: reason,
  };
}

/**
 * The failing checks among `checks` of the commit `headSha`, in order, each
 * with its job and log. One unreadable log never fails the others.
 */
export async function readFailedChecks(
  token: string,
  repository: Repository,
  headSha: string,
  checks: readonly GitHubPullRequestCheck[],
  options: RequestOptions = {},
): Promise<FailedCheckReport[]> {
  const reports: FailedCheckReport[] = checks.filter(isFailingCheck).map((check) => ({
    check,
    actions: gitHubActionsJobOf(repository, check),
    log: null,
  }));
  const wanted: { report: FailedCheckReport; jobId: number; runId: number }[] = [];
  for (const report of reports) {
    const { actions, check } = report;
    if (!actions) continue;
    const href = check.detailsUrl ?? "";
    if (!actions.jobId) {
      report.log = unreadLog(actions, href, "GitHub did not say which job this check ran in.");
    } else if (wanted.length >= L.logs) {
      report.log = unreadLog(actions, href, `Only the first ${L.logs} failed logs are read.`);
    } else {
      wanted.push({ report, jobId: actions.jobId, runId: actions.runId });
    }
  }
  let next = 0;
  const work = async () => {
    for (let item = wanted[next++]; item; item = wanted[next++]) {
      const { report, jobId, runId } = item;
      const log = await readFailedCheckLog(token, repository, jobId, { runId, headSha }, options);
      // The check's own link still helps when its job could not be confirmed.
      report.log = log.jobName ? log : { ...log, htmlUrl: report.check.detailsUrl ?? log.htmlUrl };
    }
  };
  await Promise.all(Array.from({ length: L.concurrentLogs }, work));
  return reports;
}

/** Why "nothing is failing" cannot be claimed: GitHub did not show every check. */
export function unreadableChecksError(): GitHubApiError {
  return new GitHubApiError(
    "The GitHub credential can't read this repository's checks. Give it read access to checks and commit statuses, then try again.",
    { code: "permission" },
  );
}

// ---------------------------------------------------------------------------
// Re-run

/**
 * Runs the failed GitHub Actions jobs of the pull request's current commit
 * again. The checks are read now, and each run must belong to that commit: a
 * check's link is set by whoever created it. Throws when no run was accepted.
 */
export async function rerunFailedChecks(
  token: string,
  ref: GitHubPullRequestRef,
  options: RequestOptions & { cache?: GitHubConditionalCache | null } = {},
): Promise<GitHubFailedChecksRerun> {
  const { fetchImpl = fetch } = options;
  const detail = await getGitHubPullRequest(token, ref, options);
  /** The failed attempts of each workflow run, by their link. */
  const runs = new Map<number, string[]>();
  for (const check of detail.checks) {
    const link = isFailingCheck(check) ? gitHubActionsJobOf(ref, check) : null;
    if (!link || !check.detailsUrl) continue;
    const attempts = runs.get(link.runId) ?? [];
    runs.set(link.runId, [...attempts, check.detailsUrl]);
  }
  if (runs.size === 0) {
    if (detail.checksUnreadable) throw unreadableChecksError();
    throw new GitHubApiError("No GitHub Actions jobs are failing on the latest commit.", {
      code: "validation",
    });
  }
  const result: GitHubFailedChecksRerun = { runIds: [], attempts: [], failures: [] };
  for (const [runId, attempts] of runs) {
    try {
      const { data: run } = await githubRequest<unknown>(
        token,
        `${repoPath(ref)}/actions/runs/${runId}`,
        "read the workflow run",
        {},
        fetchImpl,
      );
      if (!isRecord(run) || numberValue(run.id) !== runId || run.head_sha !== detail.headSha) {
        throw new GitHubApiError("This workflow run is not for the pull request's latest commit.", {
          code: "validation",
        });
      }
      await rerunWorkflowRun(token, { owner: ref.owner, name: ref.repo }, runId, true, fetchImpl);
      result.runIds.push(runId);
      result.attempts.push(...attempts);
    } catch (error) {
      result.failures.push({ runId, message: sanitizeGitHubError(error, token) });
    }
  }
  const [first] = result.failures;
  if (result.runIds.length === 0 && first) {
    throw new GitHubApiError(first.message, { code: "github" });
  }
  return result;
}
