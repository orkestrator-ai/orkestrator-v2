/**
 * Backend-owned pull-request monitoring.
 *
 * PR polling used to live in each renderer and only ever watched the active
 * environment: switch tabs and the previous environment's merge went unnoticed
 * until it was selected again, and closing the last window stopped the work
 * entirely. A pull request is a fact about an environment's branch, not about a
 * window, so the backend owns the polling loop now and announces what it finds
 * here.
 *
 * Like `diff-stats`, the payload carries the state rather than only an
 * identifier: the state is a handful of scalars and it is the entire reason a
 * client subscribes. The persisted PR fields on the environment record still
 * flow through the ordinary `environment` resource-changed channel; this event
 * additionally carries the *monitoring* state (mode, errors) and the transition
 * that just happened, which no persisted record captures.
 */

import type { GitHubPullRequestMergeability } from "./github-pull-requests.js";
import {
  hasValidOptionalViewStamp,
  type ViewGeneration,
  type ViewSnapshotOutcome,
} from "./view-sync.js";

/** SSE/IPC event name carrying a {@link PrMonitorEvent}. */
export const PR_MONITOR_CHANGED_EVENT = "pr-monitor-changed";

/**
 * Mirror of the backend and frontend `PrState`. Declared here so the wire
 * contract cannot drift from either side without a type error at the boundary.
 */
export type PrState = "open" | "merged" | "closed";

/** Aggregate state of the GitHub checks attached to a pull request. */
export interface PrCheckSummary {
  /** Checks with a successful, neutral, or skipped terminal outcome. */
  passed: number;
  /** Every check GitHub currently reports for the pull request. */
  total: number;
  /** Checks that have not reached a terminal outcome yet. */
  pending: number;
  /**
   * How many of the failing checks GitHub marks required for this pull
   * request. Absent when no check fails or when GitHub did not say (an older
   * backend, a token that cannot read it, more checks than one page): every
   * failing check may then be required.
   */
  requiredFailed?: number;
}

/** The counts alone, plus `requiredFailed` only when it is a usable count. */
export function copyPrCheckSummary(summary: PrCheckSummary): PrCheckSummary {
  const { failed, required } = prRequiredCheckFailures(summary);
  return {
    passed: summary.passed,
    total: summary.total,
    pending: summary.pending,
    ...(failed > 0 && required !== null ? { requiredFailed: required } : {}),
  };
}

/**
 * Failing checks, and how many of them GitHub requires. A null `required`
 * means GitHub did not say, so every failing check may be required.
 */
export function prRequiredCheckFailures(summary: PrCheckSummary): {
  failed: number;
  required: number | null;
} {
  const failed = Math.max(0, summary.total - summary.passed - summary.pending);
  if (failed === 0) return { failed, required: 0 };
  const required = summary.requiredFailed;
  return {
    failed,
    required:
      typeof required === "number" && Number.isSafeInteger(required) && required >= 0
        ? Math.min(required, failed)
        : null,
  };
}

/**
 * Polling cadence for one monitored environment.
 * - normal: an open PR being tracked for merge/close
 * - create-pending: a PR creation was just requested; poll fast until it exists
 * - merge-pending: a merge was just requested; poll fastest until it lands
 */
export type PrMonitorMode = "normal" | "create-pending" | "merge-pending";

export const PR_MONITOR_MODES: readonly PrMonitorMode[] = [
  "normal",
  "create-pending",
  "merge-pending",
];

/** Base polling interval for each mode, before error backoff. */
export const PR_MONITOR_INTERVALS_MS: Record<PrMonitorMode, number> = {
  normal: 20_000,
  "create-pending": 5_000,
  "merge-pending": 1_000,
};

/**
 * How long a pending mode may run before reverting.
 *
 * merge-pending matches the renderer implementation this replaced. The
 * create-pending timeout is new: the renderer demoted create-pending when the
 * environment lost focus, but the backend has no focus, so an agent that never
 * opens a PR would otherwise be polled at the fast cadence forever.
 */
export const PR_MONITOR_MODE_TIMEOUTS_MS: Partial<Record<PrMonitorMode, number>> = {
  "merge-pending": 20_000,
  "create-pending": 10 * 60_000,
};

/** Exponential backoff configuration for consecutive detection errors. */
export const PR_MONITOR_BACKOFF = {
  /** Errors beyond this no longer grow the interval. */
  maxErrors: 5,
  /** Ceiling for the backed-off interval (5 minutes). */
  maxIntervalMs: 300_000,
} as const;

/**
 * Effective polling interval: baseInterval * 2^min(errors, maxErrors), capped.
 * Identical to the formula the renderer used, so the observable cadence of the
 * migration is unchanged.
 */
export function getEffectivePrMonitorInterval(
  mode: PrMonitorMode,
  consecutiveErrors: number,
): number {
  const base = PR_MONITOR_INTERVALS_MS[mode];
  if (consecutiveErrors <= 0) return base;
  const capped = Math.min(consecutiveErrors, PR_MONITOR_BACKOFF.maxErrors);
  return Math.min(base * 2 ** capped, PR_MONITOR_BACKOFF.maxIntervalMs);
}

/** Monitoring state for one environment, as owned by the backend service. */
export interface PrMonitorEnvironmentState {
  environmentId: string;
  mode: PrMonitorMode;
  /** True while a detection is running right now. */
  checkInProgress: boolean;
  consecutiveErrors: number;
  /** ISO timestamp of the last completed check, or null before the first. */
  lastCheckAt: string | null;
  /**
   * ISO timestamp of the last check GitHub actually answered, or null before
   * the first. Unlike `lastCheckAt` it does not move on a failed or
   * rate-limited attempt, so a client can tell "checked" from "fresh".
   * Optional: absent from backends before lifecycle-aware monitoring. Like
   * `lastCheckAt` it accompanies the announced observation.
   */
  lastSuccessfulCheckAt?: string | null;
  /** Head whose readiness was observed; absent on older backends. */
  headSha?: string | null;
  /** Base commit the latest PR detection reported. */
  baseSha?: string | null;
  /**
   * Head commit the latest PR detection reported, read together with
   * `baseSha`. Unlike `headSha` it does not wait for the check rollup, so a
   * throttled or failed rollup read leaves it set.
   */
  detectedHeadSha?: string | null;
  mergeability?: GitHubPullRequestMergeability | null;
  /** Start of the answered observation, used to fence pre-opt-in readings. */
  lastSuccessfulCheckStartedAt?: string | null;
  prUrl: string | null;
  prState: PrState | null;
  hasMergeConflicts: boolean | null;
  /** Null until GitHub has returned check-rollup data for this PR. */
  checkSummary: PrCheckSummary | null;
  /**
   * Whether the credential this environment merges with has push, maintain or
   * admin on the PR's repository: a cached reading, refreshed at most hourly
   * (`pr-viewer-permission.ts` in the backend). Null or absent when unknown,
   * including from backends that predate it; only `false` blocks readiness.
   */
  viewerCanMerge?: boolean | null;
  /**
   * The title of `prUrl`, from the lookup that reads its state. Null or absent
   * until one has answered, including from backends that predate it.
   */
  prTitle?: string | null;
}

/**
 * A confirmed change of the PR itself, distinct from monitoring bookkeeping.
 * Emitted exactly once per observed change so clients can notify without
 * diffing snapshots.
 *
 * Transitions are best-effort notifications, not state. A client that was
 * disconnected when one was announced does not receive it later; the current
 * PR state still converges through the snapshot. Clients deduplicate by
 * `(environmentId, url, state)` so a re-delivered transition never notifies
 * twice. See `docs/architecture/event-snapshot-recovery.md`.
 */
export interface PrMonitorTransition {
  url: string;
  state: PrState;
  previousState: PrState | null;
}

/**
 * Optional owner ordering carried by current backends (see `view-sync.ts`).
 *
 * `generation` identifies one lifetime of the backend PR monitor service and
 * `revision` increases by one per announced event within it. Both are absent
 * from legacy backends; clients then keep conservative reconnect hydration.
 */
export interface PrMonitorRevisionFields {
  generation?: ViewGeneration;
  revision?: number;
}

export interface PrMonitorStateEvent extends PrMonitorRevisionFields {
  environmentId: string;
  state: PrMonitorEnvironmentState;
  transition?: PrMonitorTransition;
}

/** Emitted when an environment stops being monitored. */
export interface PrMonitorRemovalEvent extends PrMonitorRevisionFields {
  environmentId: string;
  removed: true;
}

export type PrMonitorEvent = PrMonitorStateEvent | PrMonitorRemovalEvent;

/**
 * Full snapshot returned by the `get_pr_monitor_state` command.
 *
 * On a current backend `entries` is exactly the fold of every announced event
 * up to `revision` — announced state only, so an unannounced provisional probe
 * never appears in a snapshot it could later vanish from without an event.
 */
export interface PrMonitorSnapshot extends PrMonitorRevisionFields {
  entries: PrMonitorEnvironmentState[];
}

/**
 * Answer to `get_pr_monitor_state` called with `knownGeneration` and
 * `knownRevision`. Legacy backends ignore those arguments and return a plain
 * {@link PrMonitorSnapshot}.
 */
export type PrMonitorSnapshotOutcome = ViewSnapshotOutcome<PrMonitorSnapshot>;

const PR_STATES: ReadonlySet<string> = new Set(["open", "merged", "closed"]);
const MODE_SET: ReadonlySet<string> = new Set(PR_MONITOR_MODES);

export function isPrMonitorMode(value: unknown): value is PrMonitorMode {
  return typeof value === "string" && MODE_SET.has(value);
}

function isPrStateOrNull(value: unknown): value is PrState | null {
  return value === null || (typeof value === "string" && PR_STATES.has(value));
}

export function isPrCheckSummary(value: unknown): value is PrCheckSummary {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(candidate.passed) ||
    !Number.isSafeInteger(candidate.total) ||
    !Number.isSafeInteger(candidate.pending)
  ) {
    return false;
  }
  const passed = candidate.passed as number;
  const total = candidate.total as number;
  const pending = candidate.pending as number;
  return passed >= 0 && total >= 0 && pending >= 0 && passed + pending <= total;
}

export function isPrMonitorEnvironmentState(value: unknown): value is PrMonitorEnvironmentState {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.environmentId === "string" &&
    candidate.environmentId.length > 0 &&
    isPrMonitorMode(candidate.mode) &&
    typeof candidate.checkInProgress === "boolean" &&
    Number.isSafeInteger(candidate.consecutiveErrors) &&
    (candidate.consecutiveErrors as number) >= 0 &&
    (candidate.lastCheckAt === null || typeof candidate.lastCheckAt === "string") &&
    (candidate.lastSuccessfulCheckAt === undefined ||
      candidate.lastSuccessfulCheckAt === null ||
      typeof candidate.lastSuccessfulCheckAt === "string") &&
    (candidate.prUrl === null || typeof candidate.prUrl === "string") &&
    isPrStateOrNull(candidate.prState) &&
    (candidate.hasMergeConflicts === null || typeof candidate.hasMergeConflicts === "boolean") &&
    (candidate.checkSummary === null || isPrCheckSummary(candidate.checkSummary)) &&
    (candidate.viewerCanMerge === undefined ||
      candidate.viewerCanMerge === null ||
      typeof candidate.viewerCanMerge === "boolean") &&
    (candidate.prTitle === undefined ||
      candidate.prTitle === null ||
      typeof candidate.prTitle === "string")
  );
}

export function isPrMonitorTransition(value: unknown): value is PrMonitorTransition {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.url === "string" &&
    candidate.url.length > 0 &&
    typeof candidate.state === "string" &&
    PR_STATES.has(candidate.state) &&
    isPrStateOrNull(candidate.previousState)
  );
}

export function isPrMonitorEvent(value: unknown): value is PrMonitorEvent {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.environmentId !== "string" || candidate.environmentId.length === 0) {
    return false;
  }
  if (!hasValidOptionalViewStamp(candidate, "event")) return false;
  if (candidate.removed === true) return true;
  if (!isPrMonitorEnvironmentState(candidate.state)) return false;
  if (candidate.state.environmentId !== candidate.environmentId) return false;
  return candidate.transition === undefined || isPrMonitorTransition(candidate.transition);
}

export function isPrMonitorSnapshot(value: unknown): value is PrMonitorSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const entries = (value as Record<string, unknown>).entries;
  return (
    Array.isArray(entries) &&
    entries.every(isPrMonitorEnvironmentState) &&
    hasValidOptionalViewStamp(value, "snapshot")
  );
}
