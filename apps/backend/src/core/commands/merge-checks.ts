/**
 * GitHub's checks right before a merge. The PR monitor's reading that started
 * it can be a minute old and carries no finish times, so this asks once more,
 * with the same `gh` read the monitor uses. With "Require checks to pass" on
 * they have to pass; off, they can only spare a run of the affected tests.
 */
import { ChecksUnsettledError, checksSettleWait } from "../git/index.js";
import type { GitHubChecksReading } from "../merge-decisions/index.js";
import { getPrMonitorCheckRequest, parsePrMonitorCheckRollup } from "./pr-monitor.js";
import { type GhCliRunner, prCheckOutcome } from "./review.js";

/**
 * Throws `ChecksUnsettledError` unless every check passed and no further one may
 * still appear, and another error for an answer that does not list the checks.
 */
export async function assertChecksSettled(
  prUrl: string,
  runGh: GhCliRunner,
  expectedHeadSha: string | undefined,
  now = Date.now(),
): Promise<void> {
  const stdout = await runGh(getPrMonitorCheckRequest(prUrl).args, 30_000);
  const { summary, known, latestAt } = parsePrMonitorCheckRollup(stdout, expectedHeadSha, now);
  if (!known) throw new Error("GitHub's answer does not say which checks the pull request has.");
  if (summary.passed < summary.total)
    throw new ChecksUnsettledError("GitHub checks are failing or pending.");
  const waitMs = checksSettleWait(latestAt, now);
  if (waitMs > 0) throw new ChecksUnsettledError(undefined, waitMs);
}

/** Names of jobs that publish or keep house. They say nothing about the code. */
const NO_TEST_JOB =
  /\b(?:deploy\w*|previews?|publish\w*|releases?|pages|label\w*|triage|stale|assign\w*|cla|title)\b/i;
/** A job named like this tests something, whatever else its name says. */
const TEST_JOB = /\b(?:ci|tests?|testing|e2e|unit|specs?|lint\w*|type-?checks?|verify|validate)\b/i;

/**
 * Whether a check is a CI job that ran and succeeded: a job of a GitHub Actions
 * workflow, and not one that by its name only deploys or keeps house. A commit
 * status and another app's check can stand for anything, a deployment
 * included, so they do not count as one.
 */
export function isPassedCiJob(value: unknown): boolean {
  const check = (typeof value === "object" && value !== null ? value : {}) as Record<
    string,
    unknown
  >;
  const { workflowName, name, conclusion } = check;
  if (typeof workflowName !== "string" || !workflowName.trim()) return false;
  if (String(conclusion).toUpperCase() !== "SUCCESS" || prCheckOutcome(check) !== "passed")
    return false;
  const names = `${workflowName} ${typeof name === "string" ? name : ""}`.replaceAll("_", " ");
  return TEST_JOB.test(names) || !NO_TEST_JOB.test(names);
}

/**
 * What GitHub's checks say about exactly this commit. Skipped and neutral ones
 * count as passed, as GitHub counts them. Rejects when GitHub gave no usable
 * answer or the pull request is at another commit by now.
 */
export async function readGitHubChecks(
  prUrl: string,
  runGh: GhCliRunner,
  headSha: string,
  now = Date.now(),
): Promise<GitHubChecksReading> {
  const stdout = await runGh(getPrMonitorCheckRequest(prUrl).args, 15_000);
  const { summary, known, latestAt } = parsePrMonitorCheckRollup(stdout, headSha, now);
  const { statusCheckRollup } = JSON.parse(stdout) as { statusCheckRollup: unknown };
  if (
    !known ||
    !Array.isArray(statusCheckRollup) ||
    summary.total === 0 ||
    summary.passed < summary.total ||
    !statusCheckRollup.some(isPassedCiJob)
  )
    return { state: "other" };
  const waitMs = checksSettleWait(latestAt, now);
  return waitMs > 0 ? { state: "unsettled", waitMs } : { state: "passed" };
}
