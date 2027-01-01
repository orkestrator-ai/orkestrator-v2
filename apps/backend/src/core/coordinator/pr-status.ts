/**
 * A worker's pull request as a coordinator sees it: the fields its
 * environment reads carry, and the statuses a followed PR wakes it for.
 *
 * Everything here is states, counts and the PR URL, never a check's log or the
 * PR's text. Two notices name what stands in the way, because nothing else
 * would: the checks branch protection requires, and the tests that failed
 * before a merge. "Ready to merge" is decided by
 * `@orkestrator/protocol/pr-merge-readiness`, the rule the sidebar shimmer
 * uses, with the monitor's confirmation as its freshness.
 */
import { createHash } from "node:crypto";
import type { GitHubPullRequestMergeability } from "@orkestrator/protocol/github-pull-requests";
import {
  evaluatePrMergeReadiness,
  isPrMergeability,
  parsePrPipelineResult,
  parseRelayedPrPipelineResult,
  type PrMergeReadiness,
  type PrNotReadyReason,
  type PrPipelineResult,
} from "@orkestrator/protocol/pr-merge-readiness";
import {
  copyPrCheckSummary,
  prRequiredCheckFailures,
  type PrCheckSummary,
  type PrState,
} from "@orkestrator/protocol/pr-monitor";
import type { CoordinatorStatus } from "./status-wakes.js";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** One environment's pull request reading, from its record and its node's PR monitor. */
export interface CoordinatorPrReading {
  prUrl: string | null;
  prState: PrState | null;
  hasMergeConflicts: boolean | null;
  mergeability: GitHubPullRequestMergeability | null;
  checkSummary: PrCheckSummary | null;
  viewerCanMerge: boolean | null;
  /** The PR monitor that owns the worker vouches for the reading (its freshness). */
  confirmed: boolean;
  /** A Resolve tab's automatic PR recheck is still armed on the environment. */
  recheckArmed: boolean;
  /**
   * The "Require checks to pass" setting of the worker's machine. A machine
   * that does not say keeps the older behaviour: checks have to pass.
   */
  requireChecks: boolean;
  /** How its pipeline, Multi Review or merge check ended; null when none tested it. */
  pipelineResult: Omit<PrPipelineResult, "prUrl"> | null;
  /** What an automatic merge had to say. */
  mergeReport: string[];
  /** When this node's monitor last had an answer from GitHub (ms); unknown for other nodes. */
  lastCheckAt?: number;
  /** When the check behind that answer began (ms): it saw nothing older. */
  lastCheckStartedAt?: number;
}

/** What a node summary or `RelayedPrMonitorHealth` carries about the monitor. */
export interface CoordinatorPrHealth {
  prMonitorConfirmed?: boolean;
  prCheckSummary?: PrCheckSummary | null;
  prViewerCanMerge?: boolean | null;
  prRequireChecks?: boolean;
  lastSuccessfulCheckAt?: string | null;
  lastSuccessfulCheckStartedAt?: string | null;
}

const PR_STATES: ReadonlySet<unknown> = new Set(["open", "closed", "merged"]);

function checkSummaryFrom(value: unknown): PrCheckSummary | null {
  if (!isRecord(value)) return null;
  const { passed, total, pending, requiredFailed } = value;
  if (
    typeof passed !== "number" ||
    typeof total !== "number" ||
    typeof pending !== "number" ||
    ![passed, total, pending].every((count) => Number.isSafeInteger(count) && count >= 0)
  )
    return null;
  return copyPrCheckSummary({
    passed,
    total,
    pending,
    ...(typeof requiredFailed === "number" ? { requiredFailed } : {}),
  });
}

/**
 * The reading of an environment record (`get_environment`), with the health
 * of the monitor that owns it. Accepts the record's own field names
 * (`hasMergeConflicts`) and a node summary's (`prHasMergeConflicts`).
 */
export function prReadingFrom(environment: JsonRecord, health: CoordinatorPrHealth = {}) {
  const conflicts = environment.hasMergeConflicts ?? environment.prHasMergeConflicts;
  const lastCheck = Date.parse(health.lastSuccessfulCheckAt ?? "");
  const lastCheckStarted = Date.parse(health.lastSuccessfulCheckStartedAt ?? "");
  // Another machine's row names no pull request, neither its own nor the result's.
  const own = parsePrPipelineResult(environment.prPipelineResult);
  const pipelineResult = own
    ? own.prUrl === environment.prUrl
      ? own
      : null
    : parseRelayedPrPipelineResult(environment.prPipelineResult);
  const reading: CoordinatorPrReading = {
    prUrl: typeof environment.prUrl === "string" && environment.prUrl ? environment.prUrl : null,
    prState: PR_STATES.has(environment.prState) ? (environment.prState as PrState) : null,
    hasMergeConflicts: typeof conflicts === "boolean" ? conflicts : null,
    mergeability: isPrMergeability(environment.prMergeability) ? environment.prMergeability : null,
    checkSummary: checkSummaryFrom(health.prCheckSummary ?? environment.prCheckSummary),
    viewerCanMerge:
      typeof health.prViewerCanMerge === "boolean"
        ? health.prViewerCanMerge
        : typeof environment.prViewerCanMerge === "boolean"
          ? environment.prViewerCanMerge
          : null,
    // The health, when given, decides: a relayed row's own flag is not enough.
    confirmed:
      typeof health.prMonitorConfirmed === "boolean"
        ? health.prMonitorConfirmed
        : environment.prMonitorConfirmed === true,
    recheckArmed:
      typeof environment.prRecheckAfterAgentCompletionArmedAt === "string" &&
      environment.prRecheckAfterAgentCompletionArmedAt.length > 0,
    requireChecks: (health.prRequireChecks ?? environment.prRequireChecks) !== false,
    pipelineResult,
    mergeReport: Array.isArray(environment.prMergeReport)
      ? environment.prMergeReport.filter((line): line is string => typeof line === "string")
      : [],
    ...(Number.isFinite(lastCheck) ? { lastCheckAt: lastCheck } : {}),
    ...(Number.isFinite(lastCheckStarted) ? { lastCheckStartedAt: lastCheckStarted } : {}),
  };
  return reading;
}

/**
 * A coordinator's check counts. `failed` is every failing check, as before;
 * `requiredFailed` is how many of those GitHub requires, or null when GitHub
 * did not say (then any of them may be required).
 */
export function prChecks(summary: PrCheckSummary | null): {
  passed: number;
  failed: number;
  requiredFailed: number | null;
  pending: number;
  total: number;
} | null {
  if (!summary || summary.total <= 0) return null;
  const { failed, required } = prRequiredCheckFailures(summary);
  return {
    passed: summary.passed,
    failed,
    requiredFailed: required,
    pending: summary.pending,
    total: summary.total,
  };
}

/**
 * The failing checks that wake a coordinator: the required ones, or every
 * failing check when GitHub did not say which are required.
 */
function blockingCheckFailures(checks: ReturnType<typeof prChecks>): number {
  return checks ? (checks.requiredFailed ?? checks.failed) : 0;
}

export function prReadiness(reading: CoordinatorPrReading): PrMergeReadiness {
  return evaluatePrMergeReadiness({
    prState: reading.prState,
    hasMergeConflicts: reading.hasMergeConflicts,
    mergeability: reading.mergeability,
    checkSummary: reading.checkSummary,
    viewerCanMerge: reading.viewerCanMerge,
    requireChecks: reading.requireChecks,
    pipelineResult: reading.pipelineResult,
    fresh: reading.confirmed,
  });
}

/**
 * The PR fields a coordinator's `get_environment` and `list_environments`
 * rows add to `prUrl` and `prState`; none for a worker without a pull request.
 */
export function coordinatorPrFields(reading: CoordinatorPrReading): JsonRecord {
  if (!reading.prUrl && !reading.prState) return {};
  const readiness = prReadiness(reading);
  return {
    prHasMergeConflicts: reading.hasMergeConflicts,
    prMergeability: reading.mergeability,
    prChecks: prChecks(reading.checkSummary),
    prReadyToMerge: readiness.ready,
    ...(readiness.ready ? {} : { prNotReadyReason: readiness.reason }),
    ...(reading.requireChecks
      ? {}
      : { prChecksRequired: false, prPipelineStatus: reading.pipelineResult?.status ?? "none" }),
  };
}

/**
 * How far the tests are that run again before this pull request may merge, for
 * `get_environment`. Empty unless such a check runs or is on hold, and while
 * GitHub's checks decide, because those tests then hold no merge.
 */
export function coordinatorMergeTests(reading: CoordinatorPrReading): JsonRecord {
  const result = reading.pipelineResult;
  if (
    reading.requireChecks ||
    reading.prState !== "open" ||
    result?.source !== "merge-check" ||
    (result.status !== "running" && !result.held)
  )
    return {};
  const { tests } = result;
  return {
    prMergeTests: {
      state: result.held ? "on-hold" : tests?.running ? "running" : "waiting",
      ...(result.since ? { startedAt: result.since } : {}),
      ...(tests
        ? {
            done: tests.done,
            // A machine with an older version does not say how many run.
            ...(tests.running === undefined ? {} : { running: tests.running }),
            left: tests.total - tests.done - (tests.running ?? 0),
            total: tests.total,
            ...(tests.failed === undefined ? {} : { failed: tests.failed }),
            ...(tests.now ? { now: tests.now } : {}),
          }
        : {}),
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.retryAt ? { retryAt: result.retryAt } : {}),
    },
  };
}

type Invoke = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * A `pull-request` association's follow for `list_workflows`: what started
 * it, the PR, whether it is still followed, the last state reported (the
 * state part of its status key) and a Resolve tab's progress. Content-free.
 */
export function pullRequestFollowSummary(association: JsonRecord): JsonRecord {
  const follow = isRecord(association.pullRequest) ? association.pullRequest : {};
  const notice = isRecord(association.statusNotice) ? association.statusNotice : null;
  const key = notice && typeof notice.key === "string" ? notice.key : null;
  const resolve = isRecord(follow.resolve) ? follow.resolve : null;
  return {
    source: follow.source ?? null,
    prUrl: typeof follow.prUrl === "string" ? follow.prUrl : null,
    following: !association.terminalNotifiedAt,
    lastReportedState: key ? `pr-${key.slice(0, key.indexOf(":"))}` : null,
    ...(resolve && typeof resolve.tabId === "string"
      ? {
          resolve: {
            tabId: resolve.tabId,
            state: resolve.notifiedAt ? "reported" : resolve.finishedAt ? "finished" : "running",
          },
        }
      : {}),
  };
}

/**
 * This node's monitor health for the listed rows that have a pull request,
 * in one read (`get_environment_pr_health`). Empty when it cannot be read: a
 * row then reports its PR fields but is never "ready to merge".
 */
export async function thisNodePrHealth(
  invoke: Invoke,
  projectId: string | undefined,
  environments: JsonRecord[],
): Promise<Map<string, CoordinatorPrHealth>> {
  const environmentIds = environments
    .filter((environment) => typeof environment.prUrl === "string" && environment.prUrl)
    .map((environment) => environment.id)
    .filter((id): id is string => typeof id === "string");
  if (!projectId || environmentIds.length === 0) return new Map();
  const health = await invoke<unknown>("get_environment_pr_health", {
    projectId,
    environmentIds,
  }).catch(() => null);
  if (!isRecord(health)) return new Map();
  return new Map(
    Object.entries(health).flatMap(([id, value]) =>
      isRecord(value) ? [[id, value as CoordinatorPrHealth] as const] : [],
    ),
  );
}

/**
 * The health another node relays for one of its rows (`NodeEnvironmentSummary`).
 * It vouches only while that node is connected and its summaries current, as
 * the renderer's own rows for that machine require.
 */
export function summaryPrHealth(node: JsonRecord, row: JsonRecord): CoordinatorPrHealth {
  return {
    prMonitorConfirmed:
      node.available === true &&
      node.freshness === "current" &&
      row.deleting !== true &&
      row.prMonitorConfirmed === true,
    prCheckSummary: checkSummaryFrom(row.prCheckSummary),
    prViewerCanMerge: typeof row.prViewerCanMerge === "boolean" ? row.prViewerCanMerge : null,
    ...(typeof row.prRequireChecks === "boolean" ? { prRequireChecks: row.prRequireChecks } : {}),
  };
}

/** Every row's relayed health on one connected node, from this node's summaries. */
export async function nodePrHealth(
  invoke: Invoke,
  nodeId: string,
): Promise<Map<string, CoordinatorPrHealth>> {
  const summaries = await invoke<unknown>("get_node_summaries").catch(() => null);
  const nodes = isRecord(summaries) && Array.isArray(summaries.nodes) ? summaries.nodes : [];
  const node = nodes.find(
    (entry): entry is JsonRecord => isRecord(entry) && entry.nodeId === nodeId,
  );
  if (!node || !Array.isArray(node.environments)) return new Map();
  return new Map(
    node.environments.flatMap((row: unknown) =>
      isRecord(row) && isRecord(row.ref) && typeof row.ref.environmentId === "string"
        ? [[row.ref.environmentId, summaryPrHealth(node, row)] as const]
        : [],
    ),
  );
}

/** What a followed PR's state amounts to, before any key is chosen. */
export type PrCondition =
  | "merged"
  | "closed"
  | "conflicts"
  | "checks-failed"
  /** Checks do not decide here, but the branch's protection blocks the merge. */
  | "blocked"
  /** Checks do not decide here, and the tests before the merge failed. */
  | "tests-failed"
  | "ready"
  /** Open, known, and nothing to act on (checks running, review required, behind). */
  | "quiet"
  /** Open, but the reading cannot tell yet (GitHub computing, monitor unconfirmed). */
  | "unknown"
  | "none";

export function prCondition(reading: CoordinatorPrReading): PrCondition {
  if (!reading.prUrl) return "none";
  if (reading.prState === "merged") return "merged";
  if (reading.prState === "closed") return "closed";
  if (reading.prState !== "open") return "unknown";
  if (reading.hasMergeConflicts === true || reading.mergeability === "dirty") return "conflicts";
  // A failing check GitHub does not require is not news: the PR stays quiet
  // (and not ready, the shimmer's rule) until a required one fails.
  if (reading.requireChecks) {
    if (blockingCheckFailures(prChecks(reading.checkSummary)) > 0) return "checks-failed";
  } else {
    if (reading.confirmed && reading.mergeability === "blocked") return "blocked";
    // A pipeline's own failure is reported by the pipeline.
    if (reading.pipelineResult?.status === "failed" && reading.pipelineResult.checkId)
      return "tests-failed";
  }
  const readiness = prReadiness(reading);
  if (readiness.ready) return "ready";
  if (
    !reading.confirmed ||
    readiness.reason === "stale" ||
    readiness.reason === "mergeability-unknown"
  )
    return "unknown";
  return "quiet";
}

/**
 * Why an open pull request with nothing to act on waits for a person or a new
 * commit: no notice comes until one of them moves it. Null while it moves by
 * itself (checks still running) or its state is news of its own; undefined
 * when the reading cannot tell, so what was known before still stands.
 */
export function prHeldReason(reading: CoordinatorPrReading): PrNotReadyReason | null | undefined {
  const condition = prCondition(reading);
  if (condition === "none" || condition === "unknown") return undefined;
  if (condition !== "quiet" && condition !== "blocked") return null;
  const readiness = prReadiness(reading);
  if (readiness.ready) return null;
  switch (readiness.reason) {
    case "draft":
    case "behind":
    case "no-merge-permission":
    case "pipeline-failed":
      return readiness.reason;
    case "blocked":
    case "checks-not-passing":
    case "checks-failing":
      return (reading.checkSummary?.pending ?? 0) > 0 ? null : readiness.reason;
    default:
      return null;
  }
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * What to say about a blocked pull request when GitHub names no check: the
 * monitor counted failing required ones, or null when it did not.
 */
export function failedRequiredChecksMessage(reading: CoordinatorPrReading): string | null {
  const failed = prChecks(reading.checkSummary)?.requiredFailed ?? 0;
  if (failed === 0) return null;
  return failed === 1
    ? "A check that GitHub requires failed."
    : `${failed} checks that GitHub requires failed.`;
}

/** Starts the status key of a pull request blocked by required checks. */
export const REQUIRED_CHECKS_KEY = "required-checks";

/** The suffix every status key of one pull request ends with. */
export function prKeyTag(prUrl: string): string {
  return hash(prUrl);
}

function bounded(value: string, limit = 400): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function failedDetail(checks: NonNullable<ReturnType<typeof prChecks>>): string {
  if (checks.failed === 0) return "";
  return checks.requiredFailed === null
    ? " (required unknown)"
    : ` (${checks.requiredFailed} required)`;
}

/** One line of the PR's state, for a notice. Content-free: states and counts. */
export function prStateLine(reading: CoordinatorPrReading): string {
  const checks = prChecks(reading.checkSummary);
  const readiness = prReadiness(reading);
  return [
    `State: ${reading.prState ?? "unknown"}`,
    `conflicts: ${reading.hasMergeConflicts === null ? "unknown" : reading.hasMergeConflicts ? "yes" : "no"}`,
    `mergeability: ${reading.mergeability ?? "unknown"}`,
    checks
      ? `checks: ${checks.passed} passed, ${checks.failed} failed${failedDetail(checks)}, ${checks.pending} pending of ${checks.total}`
      : "checks: none reported",
    `ready to merge: ${readiness.ready ? "yes" : `no (${readiness.reason})`}`,
  ].join("; ");
}

function tools(environmentId: string, conflicts: boolean): string[] {
  return [
    `get_environment { "environmentId": "${environmentId}" }`,
    ...(conflicts ? [`resolve_conflicts { "environmentId": "${environmentId}" }`] : []),
  ];
}

/**
 * The detail line of every merge, close and deletion notice: what it may mean
 * for other work. The notice's own ending says to start the next item.
 */
export const WORKER_OUTCOME_AWARENESS =
  "Check whether it affects or frees work you are tracking (dependent tasks, tickets, branches built on it, or work you meant to send there).";

/** A status recorded on the association without waking anyone. */
export interface PullRequestStatus {
  status: CoordinatorStatus;
  wake: boolean;
}

/**
 * The status of a followed pull request, or null while the reading says
 * nothing new (no PR yet, or GitHub still computing).
 *
 * Every wake is a change of state, keyed per PR URL: it opened, it
 * conflicts, a check failed, it is ready to merge, it merged, it closed.
 * Opened is sent once per PR; when the first reading is already conflicting,
 * failing or ready, that notice carries the URL instead. An open PR with
 * nothing to act on (`quiet`) is recorded without a wake, so the next failure
 * or conflict after a fix is news again, while an unknown reading in between
 * (GitHub recomputing after a push) is not a change at all.
 */
export function pullRequestStatus(
  reading: CoordinatorPrReading,
  environmentId: string,
  previousKey: string | undefined,
  /** The worker is being deleted, or is gone: a merge or close says so. */
  deleting = false,
  /** Names the required checks that block it (`requiredChecksMessage`), once known. */
  requiredChecks: string | null = null,
  /** The user already asked to merge it, and Orkestrator postponed that. */
  mergeRequested = false,
): PullRequestStatus | null {
  const condition = prCondition(reading);
  if (condition === "none" || !reading.prUrl) return null;
  const tag = prKeyTag(reading.prUrl);
  const told = previousKey?.endsWith(`:${tag}`) === true;
  const url = `Pull request: ${bounded(reading.prUrl)}`;
  const state = prStateLine(reading);
  const gone = deleting ? ["The worker environment is gone; do not send it more work."] : [];
  const make = (
    key: string,
    noticeState: string,
    tone: CoordinatorStatus["tone"],
    headline: string,
    details: string[],
    terminal = false,
  ): CoordinatorStatus => ({
    key: `${key}:${tag}`,
    state: noticeState,
    tone,
    terminal,
    headline,
    details: [url, ...details],
    tools: tools(environmentId, key === "conflicts"),
    mode: "settled",
  });
  const checkId = reading.requireChecks ? undefined : reading.pipelineResult?.checkId;
  const readyKey = checkId ? `ready:${checkId}` : "ready";
  const checksFailed = (): PullRequestStatus => {
    const known = prChecks(reading.checkSummary)?.requiredFailed !== null;
    return {
      wake: true,
      status: make(
        "checks-failed",
        "pr-checks-failed",
        "failure",
        known ? "has failing required checks" : "has failing checks",
        [
          state,
          ...(known
            ? []
            : [
                "A check failed (it may not be required): GitHub did not say which checks are required.",
              ]),
          "Read the failing checks in the pull request; a worker can fix them on its branch.",
        ],
      ),
    };
  };
  /** Nothing to act on: it is open, or it says nothing new. */
  const idle = (): PullRequestStatus | null => {
    if (reading.prState !== "open") return null;
    if (!told)
      return {
        wake: true,
        status: make("opened", "pr-opened", "success", "is open", [
          state,
          `You will be woken when it conflicts, fails its ${reading.requireChecks ? "checks" : "tests"}, becomes ready to merge, or is merged or closed.`,
        ]),
      };
    return condition === "quiet" || condition === "blocked"
      ? { wake: false, status: make("open", "pr-open", "info", "is open", [state]) }
      : null;
  };
  switch (condition) {
    case "merged":
      return {
        wake: true,
        status: make(
          "merged",
          "pr-merged",
          "success",
          `was merged${deleting ? " and its environment deleted" : ""}`,
          [
            ...(reading.mergeReport.length > 0
              ? [`Merge report: ${bounded(reading.mergeReport.join(" "), 1_200)}`]
              : []),
            ...gone,
            WORKER_OUTCOME_AWARENESS,
          ],
          true,
        ),
      };
    case "closed":
      return {
        wake: true,
        status: make(
          "closed",
          "pr-closed",
          "info",
          `was closed without merging${deleting ? " and its environment deleted" : ""}`,
          [
            "It is no longer followed; a reopened PR is reported again only when a project build pipeline published it and Authorized merge is Autonomous.",
            ...gone,
            WORKER_OUTCOME_AWARENESS,
          ],
          true,
        ),
      };
    case "conflicts":
      return {
        wake: true,
        status: make("conflicts", "pr-conflicts", "attention", "conflicts with its base branch", [
          state,
          "Resolve them with resolve_conflicts (the worker's Resolve tab), or tell the user.",
        ]),
      };
    case "tests-failed":
      return {
        wake: true,
        status: make(
          `tests-failed:${reading.pipelineResult!.checkId}`,
          "pr-tests-failed",
          "failure",
          "did not pass the check that runs before it merges",
          [
            state,
            bounded(reading.pipelineResult!.reason ?? "The affected tests did not pass.", 1_000),
            "It does not merge by itself. A worker can fix it on its branch; the next commit is tested again when you merge.",
          ],
        ),
      };
    case "blocked":
      if (requiredChecks)
        return {
          wake: true,
          status: make(
            REQUIRED_CHECKS_KEY,
            "pr-required-checks",
            "attention",
            "is blocked by required checks on GitHub",
            [
              state,
              bounded(requiredChecks, 1_000),
              "Orkestrator does not wait for GitHub's checks here, but GitHub refuses this merge until these pass. Tell the user once and do not retry; you are woken when it can merge.",
            ],
          ),
        };
      // Said once, with the check's name where GitHub gives one (`RequiredChecksWatch`).
      return idle();
    case "checks-failed":
      return checksFailed();
    case "ready":
      return {
        wake: true,
        // A merge check in between makes it news again, even one too quick to observe.
        status: make(readyKey, "pr-ready", "success", "is ready to merge", [
          state,
          ...(reading.requireChecks
            ? []
            : [
                reading.pipelineResult
                  ? "The pipeline's own results decide here; GitHub's checks are only reported."
                  : "No pipeline or Multi Review tested it, and GitHub's checks are not required here.",
              ]),
          mergeRequested
            ? "The user already asked you to merge it. Merge it now with github_write, without asking again. Only if that is refused, tell the user why."
            : "Follow Authorized merge. When Off or On request, tell the user it is ready and wait.",
        ]),
      };
    default:
      return idle();
  }
}

/**
 * The one report of a finished Resolve tab: what the pull request looks like
 * now. `refreshed` is false when the monitor had not rechecked it yet and
 * this is the last reading the report waited for.
 */
export function resolveFinishedStatus(
  reading: CoordinatorPrReading,
  environmentId: string,
  resolve: { tabId: string; requestedAt: string },
  refreshed: boolean,
): CoordinatorStatus {
  const condition = prCondition(reading);
  const headline =
    condition === "conflicts"
      ? "Resolve tab finished, but the pull request still conflicts"
      : condition === "merged"
        ? "Resolve tab finished; the pull request was merged"
        : condition === "closed"
          ? "Resolve tab finished; the pull request is closed"
          : condition === "checks-failed"
            ? "Resolve tab finished; the conflicts are gone but checks are failing"
            : condition === "ready"
              ? "Resolve tab finished; the pull request is ready to merge"
              : condition === "none"
                ? "Resolve tab finished; the worker has no pull request now"
                : "Resolve tab finished; the pull request no longer reports conflicts";
  return {
    key: `resolve:${hash(`${resolve.tabId}:${resolve.requestedAt}`)}`,
    state: "resolve-finished",
    tone:
      condition === "conflicts"
        ? "attention"
        : condition === "checks-failed"
          ? "failure"
          : condition === "ready" || condition === "merged"
            ? "success"
            : "info",
    terminal: false,
    headline,
    details: [
      ...(reading.prUrl ? [`Pull request: ${bounded(reading.prUrl)}`] : []),
      prStateLine(reading),
      `Resolve tab: ${resolve.tabId}.`,
      ...(refreshed ? [] : ["The PR monitor had not rechecked it yet; this is its last reading."]),
    ],
    tools: [
      ...tools(environmentId, condition === "conflicts"),
      `get_tab_transcript { "environmentId": "${environmentId}", "tabId": "${resolve.tabId}" }`,
    ],
    mode: "settled",
  };
}
