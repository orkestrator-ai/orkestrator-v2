/**
 * Whether an environment's pull request is waiting only for the user to merge.
 *
 * The sidebar, search results and title make a ready environment's name
 * shimmer, so a user can see at a glance which pull requests are waiting for
 * them. This module is the one place that decides "ready". Every surface,
 * including another machine's rows on a command node, asks it.
 *
 * The rule is conservative: a missing, unknown or stale signal means "not
 * ready". A name that shimmers and then turns out not to be mergeable would
 * teach the user to ignore the shimmer.
 *
 * Signals, and where they come from:
 * - `prState` and `hasMergeConflicts`: the PR monitor's GitHub reading
 *   (`mergeable`), persisted on the environment.
 * - `mergeability`: the same reading's `mergeStateStatus` (and `isDraft`),
 *   persisted as `prMergeability`. GitHub computes it from branch protection,
 *   so `clean` already means required reviews and required checks are
 *   satisfied, the branch is not behind a base that must be up to date, and
 *   the pull request is not a draft. `unstable` (a non-required check failing
 *   or still running) is not ready unless the caller passes
 *   `requireChecks: false`. The shimmer, auto-merge and coordinator status all
 *   pass the "Require checks to pass" setting of the machine the environment
 *   is on.
 * - `pipelineResult`: how the environment's own build pipeline or Multi Review
 *   ended. It counts only while `requireChecks` is `false`: then it, not
 *   GitHub's checks, says whether the change is good
 *   (`docs/architecture/merge-decisions.md`). One exception counts either way: a
 *   check that build left failing at this commit ({@link leftCheckFailing}),
 *   because GitHub need not run that check at all.
 * - `checkSummary`: the separately fetched check rollup, when the monitor has
 *   one. It can only veto: any failing or pending check means "not ready".
 * - `viewerCanMerge`: whether the credential Orkestrator merges with has push,
 *   maintain or admin on the repository. The monitor caches it per repository
 *   and credential for an hour, because the PR lookup does not return it. Only
 *   `false` vetoes: an unknown permission (cold cache, older backend) does not
 *   hide the shimmer. Push access does not prove a ruleset lets this user merge.
 * - `fresh`: decided by the caller from the monitor's sync state, because only
 *   the caller knows whether its mirror is current. The monitor half of it is
 *   {@link isPrReadingConfirmedByMonitor}, shared with the backend that relays
 *   it to command nodes.
 */

import type { GitHubPullRequestMergeability } from "./github-pull-requests.js";
import type { PrCheckSummary, PrMonitorEnvironmentState, PrState } from "./pr-monitor.js";

export const PR_MERGEABILITY_VALUES: readonly GitHubPullRequestMergeability[] = [
  "clean",
  "blocked",
  "dirty",
  "behind",
  "unstable",
  "unknown",
  "unavailable",
];

const MERGEABILITY_SET: ReadonlySet<string> = new Set(PR_MERGEABILITY_VALUES);

export function isPrMergeability(value: unknown): value is GitHubPullRequestMergeability {
  return typeof value === "string" && MERGEABILITY_SET.has(value);
}

/**
 * Maps `gh`'s GraphQL `mergeStateStatus` (and `isDraft`) onto the vocabulary
 * the pull-request viewer already uses for REST `mergeable_state`. Returns
 * null when GitHub sent neither field, so an older reading stays "unknown"
 * rather than being guessed.
 */
export function mergeabilityFromMergeStateStatus(
  mergeStateStatus: unknown,
  isDraft: unknown,
): GitHubPullRequestMergeability | null {
  if (isDraft === true) return "unavailable";
  if (typeof mergeStateStatus !== "string") return null;
  switch (mergeStateStatus.toUpperCase()) {
    case "CLEAN":
    case "HAS_HOOKS":
      return "clean";
    case "BLOCKED":
      return "blocked";
    case "DIRTY":
      return "dirty";
    case "BEHIND":
      return "behind";
    case "UNSTABLE":
      return "unstable";
    case "DRAFT":
      return "unavailable";
    default:
      return "unknown";
  }
}

/**
 * How the newest work that tested an environment's pull request ended.
 *
 * - `passed`: it ended successfully and no failure the change caused is left.
 * - `running`: a pipeline, a Multi Review or a merge check still works on it.
 * - `failed`: it ended without success, or the change caused a failure.
 * - `untested`: the pull request has commits none of them tested. It can still
 *   be merged: the merge runs the affected tests first.
 */
export const PR_PIPELINE_STATUSES = ["passed", "running", "failed", "untested"] as const;
export type PrPipelineStatus = (typeof PR_PIPELINE_STATUSES)[number];

/** How far the tests of a running merge check are. */
export interface PrPipelineTests {
  done: number;
  total: number;
  /** How many run at this moment. Absent from a record that predates it, like the rest. */
  running?: number;
  /** How many of the finished ones failed, a failure that runs again on its own included. */
  failed?: number;
  /** The one that has run longest, and since when (ISO time). */
  now?: { name: string; since?: string };
}

export interface PrPipelineResult {
  status: PrPipelineStatus;
  /** The pull request this describes; a result for another one is ignored. */
  prUrl: string;
  source: "build-pipeline" | "multi-review" | "merge-check";
  /** The commit the result is for, when known. */
  headSha?: string;
  /** The commit it had before that check merged the target branch in. */
  mergedFrom?: string;
  /** The check could not run yet and is tried again, whatever `status` says. */
  held?: boolean;
  /** The newest merge check, so what follows it is news again. */
  checkId?: string;
  /** Why it failed or what it waits for, in a sentence or two. */
  reason?: string;
  /** When that running check started (ISO time). */
  since?: string;
  /** What that running check has to run, and how much of it is done. Absent until known. */
  tests?: PrPipelineTests;
  /** When a check on hold is tried again (ISO time). */
  retryAt?: string;
}

const isTime = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));

/** Longest name of a running test that is stored: a file's path, or a command's start. */
export const PR_PIPELINE_TEST_NAME_MAX = 200;

const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

function parseRunningTest(value: unknown): PrPipelineTests["now"] {
  if (typeof value !== "object" || value === null) return undefined;
  const { name, since } = value as Record<string, unknown>;
  if (typeof name !== "string" || !name.trim()) return undefined;
  return {
    name: name.slice(0, PR_PIPELINE_TEST_NAME_MAX),
    ...(isTime(since) ? { since } : {}),
  };
}

function parsePipelineTests(value: unknown): PrPipelineResult["tests"] {
  if (typeof value !== "object" || value === null) return undefined;
  const { done, total, running, failed, now } = value as Record<string, unknown>;
  if (!isCount(done) || !isCount(total) || done > total) return undefined;
  const current = parseRunningTest(now);
  return {
    done,
    total,
    ...(isCount(running) && done + running <= total ? { running } : {}),
    ...(isCount(failed) && failed <= total ? { failed } : {}),
    ...(current ? { now: current } : {}),
  };
}

const PIPELINE_STATUS_SET: ReadonlySet<unknown> = new Set(PR_PIPELINE_STATUSES);
const PIPELINE_SOURCES: ReadonlySet<unknown> = new Set([
  "build-pipeline",
  "multi-review",
  "merge-check",
]);
export const PR_PIPELINE_REASON_MAX = 1_000;
/** The reason of a merge check whose tests simply run: nothing else is in their way. */
export const MERGE_CHECK_RUNNING_REASON = "The affected tests are running.";

/** Reads a stored or relayed result; anything malformed is null. */
export function parsePrPipelineResult(value: unknown): PrPipelineResult | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const { status, prUrl, source, headSha, mergedFrom, held, checkId, reason } = record;
  const tests = parsePipelineTests(record.tests);
  if (
    !PIPELINE_STATUS_SET.has(status) ||
    !PIPELINE_SOURCES.has(source) ||
    typeof prUrl !== "string" ||
    prUrl.length === 0 ||
    prUrl.length > 2_048
  )
    return null;
  return {
    status: status as PrPipelineStatus,
    prUrl,
    source: source as PrPipelineResult["source"],
    ...(typeof headSha === "string" && /^[a-f0-9]{40,64}$/.test(headSha) ? { headSha } : {}),
    ...(typeof mergedFrom === "string" && /^[a-f0-9]{40,64}$/.test(mergedFrom)
      ? { mergedFrom }
      : {}),
    ...(held === true ? { held } : {}),
    ...(typeof checkId === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(checkId) ? { checkId } : {}),
    ...(typeof reason === "string" && reason
      ? { reason: reason.slice(0, PR_PIPELINE_REASON_MAX) }
      : {}),
    ...(isTime(record.since) ? { since: record.since } : {}),
    ...(tests ? { tests } : {}),
    ...(isTime(record.retryAt) ? { retryAt: record.retryAt } : {}),
  };
}

/**
 * Reads the result a node summary relays, which names no pull request
 * (`NodePrPipelineResult`): it belongs to the row that carries it. A result
 * that does name one is a record's own, and null here.
 */
export function parseRelayedPrPipelineResult(
  value: unknown,
): Omit<PrPipelineResult, "prUrl"> | null {
  if (typeof value !== "object" || value === null || "prUrl" in value) return null;
  const result = parsePrPipelineResult({ ...value, prUrl: "relayed" });
  if (!result) return null;
  const { prUrl: _prUrl, ...rest } = result;
  return rest;
}

/**
 * Whether the build left a format, lint, type or guard check failing that its
 * change broke, also while it still delivers the pull request. Only then does a
 * failed result of the build itself name the commit it is for: a build that did
 * not end well has none that counts.
 */
export function leftCheckFailing(
  result: Partial<Pick<PrPipelineResult, "status" | "source" | "headSha">> | null | undefined,
): boolean {
  return (
    result?.status === "failed" &&
    result.source === "build-pipeline" &&
    result.headSha !== undefined
  );
}

export interface PrMergeReadinessSignals {
  prState: PrState | null | undefined;
  hasMergeConflicts: boolean | null | undefined;
  mergeability: GitHubPullRequestMergeability | null | undefined;
  /** Optional rollup; when present it must show every check passed. */
  checkSummary?: PrCheckSummary | null;
  /** Only `false` vetoes; null or absent means unknown. */
  viewerCanMerge?: boolean | null;
  /**
   * Only `false` relaxes the rule: failing or pending checks GitHub does not
   * require (`unstable`, a vetoing `checkSummary`) no longer block. Required
   * checks still block, because GitHub reports them as `blocked`.
   */
  requireChecks?: boolean;
  /**
   * Read only while `requireChecks` is `false`, except for {@link leftCheckFailing};
   * absent when nothing tested the PR.
   */
  pipelineResult?:
    | (Pick<PrPipelineResult, "status"> & Partial<Pick<PrPipelineResult, "source" | "headSha">>)
    | null;
  /** The caller's mirror of these signals is current. */
  fresh: boolean;
}

export type PrNotReadyReason =
  | "stale"
  | "no-pull-request"
  | "not-open"
  | "conflicts"
  | "mergeability-unknown"
  | "draft"
  | "blocked"
  | "behind"
  /** GitHub reports a non-required check failing or still running. */
  | "checks-not-passing"
  | "checks-failing"
  | "checks-pending"
  /** With checks not required: its pipeline or Multi Review has not ended. */
  | "pipeline-running"
  /**
   * Its build left a check failing that the change broke. With checks not required
   * also: its pipeline or Multi Review did not end successfully.
   */
  | "pipeline-failed"
  /** Everything else is ready, but the merging credential lacks push access. */
  | "no-merge-permission";

export type PrMergeReadiness = { ready: true } | { ready: false; reason: PrNotReadyReason };

/** The first unmet condition, in the order a user would fix them. */
export function evaluatePrMergeReadiness(signals: PrMergeReadinessSignals): PrMergeReadiness {
  if (!signals.fresh) return { ready: false, reason: "stale" };
  if (!signals.prState) return { ready: false, reason: "no-pull-request" };
  if (signals.prState !== "open") return { ready: false, reason: "not-open" };
  if (signals.hasMergeConflicts === true) return { ready: false, reason: "conflicts" };
  // GitHub has not finished computing mergeability yet.
  if (signals.hasMergeConflicts !== false) return { ready: false, reason: "mergeability-unknown" };
  switch (signals.mergeability) {
    case "clean":
      break;
    case "dirty":
      return { ready: false, reason: "conflicts" };
    case "unavailable":
      return { ready: false, reason: "draft" };
    case "blocked":
      return { ready: false, reason: "blocked" };
    case "behind":
      return { ready: false, reason: "behind" };
    case "unstable":
      if (signals.requireChecks === false) break;
      return { ready: false, reason: "checks-not-passing" };
    default:
      return { ready: false, reason: "mergeability-unknown" };
  }
  const { pipelineResult } = signals;
  if (leftCheckFailing(pipelineResult)) return { ready: false, reason: "pipeline-failed" };
  const checks = signals.requireChecks === false ? null : signals.checkSummary;
  if (checks) {
    if (checks.passed + checks.pending < checks.total) {
      return { ready: false, reason: "checks-failing" };
    }
    if (checks.pending > 0) return { ready: false, reason: "checks-pending" };
  }
  if (signals.requireChecks === false) {
    const status = signals.pipelineResult?.status;
    if (status === "running") return { ready: false, reason: "pipeline-running" };
    if (status === "failed") return { ready: false, reason: "pipeline-failed" };
  }
  // Last, so conflicts and failing checks still read as such for a viewer who
  // could not merge anyway.
  if (signals.viewerCanMerge === false) return { ready: false, reason: "no-merge-permission" };
  return { ready: true };
}

export function isPrReadyToMerge(signals: PrMergeReadinessSignals): boolean {
  return evaluatePrMergeReadiness(signals).ready;
}

/**
 * The monitor can only ask GitHub while it can run `gh`: a local worktree
 * always, a container only while it runs. A stopped container's reading is
 * whatever was true when it stopped.
 */
export function isPrMonitorPolled(
  environmentType: string | null | undefined,
  status: string | null | undefined,
): boolean {
  return environmentType === "local" || status === "running";
}

export interface PrMonitorConfirmationEnvironment {
  prUrl?: string | null;
  prState?: PrState | null;
  hasMergeConflicts?: boolean | null;
  environmentType?: string | null;
  status?: string | null;
}

/**
 * The monitor half of `fresh`: the monitor answered a check for this exact PR
 * in its current lifetime (a pause clears that), the latest check did not
 * fail, it agrees with the persisted reading, and it can still poll.
 *
 * The renderer adds its own mirror's sync state for this machine's rows. A
 * leaf evaluates it against its own monitor and relays the result to command
 * nodes as `prMonitorConfirmed`, so both apply one rule without comparing
 * clocks across machines.
 */
export function isPrReadingConfirmedByMonitor(
  environment: PrMonitorConfirmationEnvironment,
  monitor: PrMonitorEnvironmentState | null | undefined,
): boolean {
  return (
    monitor != null &&
    monitor.prUrl != null &&
    monitor.prUrl === (environment.prUrl ?? null) &&
    monitor.prState === (environment.prState ?? null) &&
    typeof environment.hasMergeConflicts === "boolean" &&
    monitor.hasMergeConflicts === environment.hasMergeConflicts &&
    monitor.consecutiveErrors === 0 &&
    monitor.lastSuccessfulCheckAt != null &&
    isPrMonitorPolled(environment.environmentType, environment.status)
  );
}

/** Shown in tooltips and announced to assistive technology. */
export const PR_READY_TO_MERGE_LABEL = "Ready to merge";
