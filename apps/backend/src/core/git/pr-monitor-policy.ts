import { createHash } from "node:crypto";
import {
  PR_MONITOR_INTERVALS_MS,
  getEffectivePrMonitorInterval,
  type PrMonitorMode,
} from "@orkestrator/protocol/pr-monitor";
import type { RecurringPriorityClass } from "@orkestrator/protocol/recurring-work";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";

/**
 * Lifecycle observation policy for the backend PR monitor.
 *
 * The public {@link PrMonitorMode} is the *user intent* a client asked for
 * (normal, create-pending, merge-pending). How often and how an entry is
 * observed also depends on where its pull request is in its lifecycle, which
 * clients never choose. Keeping the two separate means a merged PR can be
 * observed rarely without inventing a new mode on the wire, and a pending
 * intent always wins over the quiet lifecycle cadence.
 *
 * | Policy               | When                                                        | Next action           | Cadence                        |
 * | -------------------- | ----------------------------------------------------------- | --------------------- | ------------------------------ |
 * | `paused`             | the environment cannot run `gh` (stopped container)         | none                  | none                           |
 * | `merge-pending`      | a client asked for merge confirmation                       | detection             | 1 s                            |
 * | `create-pending`     | a client asked for creation confirmation                    | detection             | 5 s                            |
 * | `provisional`        | one-shot discovery after an agent completion edge           | detection             | immediate, then retired        |
 * | `awaiting-pr`        | no PR yet, and its build pipeline stopped before it had one | branch discovery      | 1 min, doubling hourly to 15 min |
 * | `open`               | an open PR (or one whose persistence is still pending)      | detection             | 20 s; 2 min once quiet (below) |
 * | `terminal-repair`    | merged/closed, local obligations not yet confirmed settled  | local repair (no gh)  | 20 s, own backoff              |
 * | `terminal-discovery` | merged/closed and every obligation settled                  | branch discovery      | 5 min, doubling hourly to 40 min |
 *
 * Terminal discovery slows as the finished pull request ages: its period
 * doubles for every `terminalDiscoveryBackoffStepMs` since the monitor first
 * settled it, up to `terminalDiscoveryMaxIntervalMs`. Entries whose `gh` calls
 * share one host credential (`terminalDiscoveryScheduleGroup`) fall due on one
 * grid per host, so one batched query (`pr-branch-discovery-batch.ts`) answers
 * them all; others keep a bounded per-entry jitter.
 *
 * An `awaiting-pr` entry looks for a pull request that an agent or a person
 * opens after the pipeline gave up, for example once an expired GitHub sign-in
 * was renewed. Clients hear nothing of it until it finds one. Its period grows
 * with the time since anything happened in it; a failed check backs off for at
 * most five minutes, so a renewed sign-in is used soon.
 *
 * An open PR is *quiet* when its reading has not moved for `quietAfterMs`, its
 * last rollup succeeded with nothing pending, its mergeability is known and no
 * auto-merge (Orkestrator's or GitHub's) waits on it. Quiet PRs are polled at
 * `quietIntervalMs`; any wake, a changed reading, or a change seen in a
 * shared batch reading returns them to 20 s at once.
 *
 * Every policy is recomputed from runtime state after each action; nothing
 * here is persisted. An immediate explicit refresh, a new pending intent and an
 * agent-completion edge reset the due time of any policy.
 */
export type PrObservationPolicy =
  | "paused"
  | "merge-pending"
  | "create-pending"
  | "provisional"
  | "awaiting-pr"
  | "open"
  | "terminal-repair"
  | "terminal-discovery";

/** Why a check was requested; decides admission priority and cooldown bypass. */
export type PrMonitorWakeReason =
  /** A client pressed refresh, create or merge: a user is waiting. */
  | "interactive"
  /** An agent turn ended; the agent may have pushed or opened a PR. */
  | "completion";

export interface PrMonitorPolicyConfig {
  /** Branch discovery period for a settled terminal entry. Trial value. */
  terminalDiscoveryIntervalMs: number;
  /** Bounded jitter added to every ungrouped terminal discovery so periods never re-align. */
  terminalDiscoveryJitterMs: number;
  /** Longest branch discovery period of a settled terminal entry, however old. */
  terminalDiscoveryMaxIntervalMs: number;
  /** The discovery period doubles once per this much time since the entry settled; 0 never. */
  terminalDiscoveryBackoffStepMs: number;
  /** First and longest branch discovery period of an environment that awaits its PR. */
  awaitingPrIntervalMs: number;
  awaitingPrMaxIntervalMs: number;
  /** The awaiting period doubles once per this much quiet time; 0 never. */
  awaitingPrBackoffStepMs: number;
  /** Ordinary entries restored by reconciliation spread over this window. */
  startupJitterMs: number;
  /** Error backoff jitter: a fraction of the backed-off delay, capped. */
  errorJitterRatio: number;
  errorJitterMaxMs: number;
  /**
   * Cooldown after a rate-limit failure when `gh` gives no retry timing. It
   * doubles for each further rate limit in the same scope before a check
   * there succeeds, up to {@link rateLimitCooldownMaxMs}.
   */
  rateLimitCooldownMs: number;
  rateLimitCooldownMaxMs: number;
  /**
   * Checks a cooldown held resume spread over this window, so a scope's
   * entries do not all ask GitHub in the same second when it ends.
   */
  rateLimitResumeJitterMs: number;
  /**
   * How long a confirmed reading stays confirmed while rate limits stop the
   * monitor from re-reading it. Past this, it counts as a failed check.
   */
  rateLimitGraceMs: number;
  /**
   * Hold on the background checks of a network scope after one of its checks
   * could not reach GitHub (a network failure or a timeout). It doubles for
   * each further such failure in the scope before a check there succeeds, up
   * to {@link networkHoldMaxMs}. Without it every entry found the outage on its
   * own and each attempt counted as a failed detection.
   */
  networkHoldMs: number;
  networkHoldMaxMs: number;
  /** Upper bound applied to any retry timing reported by the boundary. */
  maxRetryAfterMs: number;
  /** Per-entry bound on remembered task-reconciliation progress keys. */
  maxReconciliationKeys: number;
  /** Bound on remembered shared cooldown scopes. */
  maxCooldownScopes: number;
  /** An open PR whose reading has not moved for this long may be polled slowly. */
  quietAfterMs: number;
  /** Poll interval of a quiet open PR. Never below the normal interval. */
  quietIntervalMs: number;
  /** Bounded jitter added to every quiet poll so quiet PRs do not align. */
  quietJitterMs: number;
}

export const DEFAULT_PR_MONITOR_POLICY: Readonly<PrMonitorPolicyConfig> = {
  terminalDiscoveryIntervalMs: 5 * 60_000,
  terminalDiscoveryJitterMs: 30_000,
  terminalDiscoveryMaxIntervalMs: 40 * 60_000,
  terminalDiscoveryBackoffStepMs: 60 * 60_000,
  awaitingPrIntervalMs: 60_000,
  awaitingPrMaxIntervalMs: 15 * 60_000,
  awaitingPrBackoffStepMs: 60 * 60_000,
  startupJitterMs: PR_MONITOR_INTERVALS_MS.normal,
  errorJitterRatio: 0.1,
  errorJitterMaxMs: 30_000,
  rateLimitCooldownMs: 2 * 60_000,
  rateLimitCooldownMaxMs: 30 * 60_000,
  rateLimitResumeJitterMs: 30_000,
  rateLimitGraceMs: 15 * 60_000,
  networkHoldMs: 30_000,
  networkHoldMaxMs: 5 * 60_000,
  maxRetryAfterMs: 60 * 60_000,
  maxReconciliationKeys: 8,
  maxCooldownScopes: 64,
  quietAfterMs: 15 * 60_000,
  quietIntervalMs: 2 * 60_000,
  quietJitterMs: 15_000,
};

export function resolvePrMonitorPolicy(
  overrides: Partial<PrMonitorPolicyConfig> | undefined,
): PrMonitorPolicyConfig {
  const merged = { ...DEFAULT_PR_MONITOR_POLICY, ...overrides };
  const nonNegative = (value: number, fallback: number) =>
    Number.isFinite(value) && value >= 0 ? value : fallback;
  const positiveInteger = (value: number, fallback: number) =>
    Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
  const defaults = DEFAULT_PR_MONITOR_POLICY;
  const rateLimitCooldownMs = nonNegative(merged.rateLimitCooldownMs, defaults.rateLimitCooldownMs);
  const networkHoldMs = nonNegative(merged.networkHoldMs, defaults.networkHoldMs);
  const terminalDiscoveryIntervalMs = Math.max(
    PR_MONITOR_INTERVALS_MS.normal,
    nonNegative(merged.terminalDiscoveryIntervalMs, defaults.terminalDiscoveryIntervalMs),
  );
  const awaitingPrIntervalMs = Math.max(
    PR_MONITOR_INTERVALS_MS.normal,
    nonNegative(merged.awaitingPrIntervalMs, defaults.awaitingPrIntervalMs),
  );
  return {
    awaitingPrIntervalMs,
    awaitingPrMaxIntervalMs: Math.max(
      awaitingPrIntervalMs,
      nonNegative(merged.awaitingPrMaxIntervalMs, defaults.awaitingPrMaxIntervalMs),
    ),
    awaitingPrBackoffStepMs: nonNegative(
      merged.awaitingPrBackoffStepMs,
      defaults.awaitingPrBackoffStepMs,
    ),
    terminalDiscoveryIntervalMs,
    terminalDiscoveryJitterMs: nonNegative(
      merged.terminalDiscoveryJitterMs,
      defaults.terminalDiscoveryJitterMs,
    ),
    terminalDiscoveryMaxIntervalMs: Math.max(
      terminalDiscoveryIntervalMs,
      nonNegative(merged.terminalDiscoveryMaxIntervalMs, defaults.terminalDiscoveryMaxIntervalMs),
    ),
    terminalDiscoveryBackoffStepMs: nonNegative(
      merged.terminalDiscoveryBackoffStepMs,
      defaults.terminalDiscoveryBackoffStepMs,
    ),
    startupJitterMs: nonNegative(merged.startupJitterMs, defaults.startupJitterMs),
    errorJitterRatio: Math.min(1, nonNegative(merged.errorJitterRatio, defaults.errorJitterRatio)),
    errorJitterMaxMs: nonNegative(merged.errorJitterMaxMs, defaults.errorJitterMaxMs),
    rateLimitCooldownMs,
    rateLimitCooldownMaxMs: Math.max(
      rateLimitCooldownMs,
      nonNegative(merged.rateLimitCooldownMaxMs, defaults.rateLimitCooldownMaxMs),
    ),
    rateLimitResumeJitterMs: nonNegative(
      merged.rateLimitResumeJitterMs,
      defaults.rateLimitResumeJitterMs,
    ),
    rateLimitGraceMs: nonNegative(merged.rateLimitGraceMs, defaults.rateLimitGraceMs),
    networkHoldMs,
    networkHoldMaxMs: Math.max(
      networkHoldMs,
      nonNegative(merged.networkHoldMaxMs, defaults.networkHoldMaxMs),
    ),
    maxRetryAfterMs: nonNegative(merged.maxRetryAfterMs, defaults.maxRetryAfterMs),
    maxReconciliationKeys: positiveInteger(
      merged.maxReconciliationKeys,
      defaults.maxReconciliationKeys,
    ),
    maxCooldownScopes: positiveInteger(merged.maxCooldownScopes, defaults.maxCooldownScopes),
    quietAfterMs: nonNegative(merged.quietAfterMs, defaults.quietAfterMs),
    quietIntervalMs: Math.max(
      PR_MONITOR_INTERVALS_MS.normal,
      nonNegative(merged.quietIntervalMs, defaults.quietIntervalMs),
    ),
    quietJitterMs: nonNegative(merged.quietJitterMs, defaults.quietJitterMs),
  };
}

/** Admission priority for a detection, user intent ahead of quiet discovery. */
export function detectionPriority(
  policy: PrObservationPolicy,
  wake: PrMonitorWakeReason | null,
  persistencePending: boolean,
): Exclude<RecurringPriorityClass, "critical"> {
  if (wake === "interactive" || policy === "merge-pending" || policy === "create-pending") {
    return "interactive";
  }
  // A confirmed observation that storage has not accepted yet is a durable
  // obligation, not discovery.
  if (persistencePending) return "recovery";
  if (wake === "completion" || policy === "provisional") return "progress";
  if (policy === "terminal-discovery" || policy === "terminal-repair") return "maintenance";
  return "discovery";
}

export interface DelayInput {
  policy: PrObservationPolicy;
  mode: PrMonitorMode;
  consecutiveErrors: number;
  repairFailures: number;
  /** First schedule after reconciliation restored or resumed the entry. */
  restored: boolean;
  /** An open PR nobody is acting on (see the table above); only `open` reads it. */
  quiet?: boolean;
  /** Time since a `terminal-discovery` entry settled; lengthens its period. */
  terminalAgeMs?: number;
  /** Time since anything happened in an `awaiting-pr` entry; lengthens its period. */
  awaitingAgeMs?: number;
  /** A uniform sample in [0, 1). */
  random: number;
}

/**
 * Background due delay for a policy. Explicit wakes schedule `0` directly and
 * never pass through here, so user feedback never inherits background jitter.
 */
/**
 * Branch discovery period of a settled terminal entry this old: the base
 * period, doubled once per backoff step, capped.
 */
export function terminalDiscoveryInterval(ageMs: number, config: PrMonitorPolicyConfig): number {
  return agedInterval(
    ageMs,
    config.terminalDiscoveryIntervalMs,
    config.terminalDiscoveryBackoffStepMs,
    config.terminalDiscoveryMaxIntervalMs,
  );
}

function agedInterval(ageMs: number, base: number, stepMs: number, max: number): number {
  if (stepMs <= 0 || !(ageMs > 0)) return base;
  return Math.min(base * 2 ** Math.min(Math.floor(ageMs / stepMs), 16), max);
}

/**
 * Time until the next point of a grid of `intervalMs` offset by `phaseMs`.
 * Entries of one group share a phase, so their checks fall due together; a
 * longer interval that is a whole multiple of a shorter one lands on a subset
 * of its points.
 */
export function alignedDelay(nowMs: number, intervalMs: number, phaseMs: number): number {
  const interval = Math.max(1, intervalMs);
  const relative = nowMs - phaseMs;
  return (Math.floor(relative / interval) + 1) * interval - relative;
}

/** A group's fixed offset on a grid of `intervalMs`, derived from its name. */
export function groupPhase(group: string, intervalMs: number): number {
  return createHash("sha256").update(group).digest().readUInt32BE() % Math.max(1, intervalMs);
}

export function backgroundDelay(input: DelayInput, config: PrMonitorPolicyConfig): number {
  const sample = Math.min(Math.max(input.random, 0), 0.999_999);
  if (input.policy === "open" && input.quiet && input.consecutiveErrors <= 0) {
    return config.quietIntervalMs + Math.floor(sample * config.quietJitterMs);
  }
  switch (input.policy) {
    case "terminal-discovery": {
      const backedOff = getEffectivePrMonitorInterval("normal", input.consecutiveErrors);
      if (input.restored) {
        // A backend restart restores every terminal entry at once. Spread their
        // first discovery over one whole period instead of aligning them all a
        // period later; the per-entry cadence then keeps its own phase.
        return Math.max(
          PR_MONITOR_INTERVALS_MS.normal,
          Math.floor(sample * config.terminalDiscoveryIntervalMs),
        );
      }
      return (
        Math.max(terminalDiscoveryInterval(input.terminalAgeMs ?? 0, config), backedOff) +
        Math.floor(sample * config.terminalDiscoveryJitterMs)
      );
    }
    case "awaiting-pr": {
      const interval = agedInterval(
        input.awaitingAgeMs ?? 0,
        config.awaitingPrIntervalMs,
        config.awaitingPrBackoffStepMs,
        config.awaitingPrMaxIntervalMs,
      );
      const backedOff = getEffectivePrMonitorInterval("normal", input.consecutiveErrors);
      // The age does not count after a failure, or a renewed sign-in would wait
      // as long as a search that has been quiet for hours.
      const base =
        input.consecutiveErrors > 0 ? Math.max(config.awaitingPrIntervalMs, backedOff) : interval;
      return (
        base +
        errorJitter(backedOff, input.consecutiveErrors, sample, config) +
        restoreJitter(input, config)
      );
    }
    case "terminal-repair": {
      const failures = Math.max(input.consecutiveErrors, input.repairFailures);
      const base = getEffectivePrMonitorInterval("normal", failures);
      return base + errorJitter(base, failures, sample, config) + restoreJitter(input, config);
    }
    default: {
      const mode =
        input.policy === "open" || input.policy === "provisional" ? "normal" : input.mode;
      const base = getEffectivePrMonitorInterval(mode, input.consecutiveErrors);
      return (
        base +
        errorJitter(base, input.consecutiveErrors, sample, config) +
        (mode === "normal" ? restoreJitter(input, config) : 0)
      );
    }
  }
}

function errorJitter(
  base: number,
  failures: number,
  sample: number,
  config: PrMonitorPolicyConfig,
): number {
  if (failures <= 0) return 0;
  return Math.floor(sample * Math.min(base * config.errorJitterRatio, config.errorJitterMaxMs));
}

function restoreJitter(input: DelayInput, config: PrMonitorPolicyConfig): number {
  return input.restored ? Math.floor(input.random * config.startupJitterMs) : 0;
}

/**
 * Length of a rate-limit cooldown. Retry timing from the boundary wins
 * (bounded); otherwise the default doubles per rate limit in a row
 * (`strikes`, at least 1) in the scope, capped.
 */
export function rateLimitCooldown(
  retryAfterMs: number | null,
  strikes: number,
  config: PrMonitorPolicyConfig,
): number {
  if (retryAfterMs !== null) return Math.min(retryAfterMs, config.maxRetryAfterMs);
  const doublings = Math.min(Math.max(strikes, 1) - 1, 16);
  return Math.min(config.rateLimitCooldownMs * 2 ** doublings, config.rateLimitCooldownMaxMs);
}

/** Length of a network hold: doubles per failure in a row (`strikes`, at least 1), capped. */
export function networkHold(strikes: number, config: PrMonitorPolicyConfig): number {
  const doublings = Math.min(Math.max(strikes, 1) - 1, 16);
  return Math.min(config.networkHoldMs * 2 ** doublings, config.networkHoldMaxMs);
}

export type PrDetectionFailure =
  { kind: "rate-limited"; retryAfterMs: number | null } | { kind: "timeout" } | { kind: "failed" };

const RATE_LIMIT_PATTERN =
  /\b(?:api rate limit exceeded|secondary rate limit|rate limit(?:ed)?|abuse detection|http 429|too many requests)\b/i;

/**
 * Classifies a failure at the `gh` boundary without retaining its text.
 *
 * `gh pr view`/`gh pr list` do not surface GitHub's `Retry-After` or
 * `x-ratelimit-reset` headers, so a plain CLI failure has no reliable retry
 * timing and gets the configured cooldown. An error object that does carry a
 * numeric `retryAfterMs` (a structured boundary error) is honoured, bounded.
 */
export function classifyPrDetectionFailure(error: unknown): PrDetectionFailure {
  const record =
    typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  // `CommandFailedError` (shell.ts) carries the child-process outcome.
  if (record.timedOut === true) return { kind: "timeout" };
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const retryAfter =
    typeof record.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs)
      ? Math.max(0, record.retryAfterMs)
      : null;
  if (
    retryAfter !== null ||
    record.category === "rate-limited" ||
    RATE_LIMIT_PATTERN.test(message)
  ) {
    return { kind: "rate-limited", retryAfterMs: retryAfter };
  }
  return { kind: "failed" };
}

/**
 * Whether a failed detection says GitHub could not be reached from where the
 * check ran, rather than that GitHub refused or the command was wrong: a
 * timeout, or output naming a network failure. A network hold is the only
 * thing this decides, so a misread costs at most a delayed background check.
 * Never treats a rate limit as a network failure: that has its own cooldown.
 */
export function isPrNetworkFailure(error: unknown, failure: PrDetectionFailure): boolean {
  if (failure.kind === "timeout") return true;
  if (failure.kind !== "failed") return false;
  return classifyCommandFailure(error, { tools: ["docker", "gh"] }).reason === "network-failed";
}

/**
 * Rate-limit cooldowns shared only inside a proven compatible host/auth scope.
 *
 * The scope is an opaque string chosen by the composition root. It must name a
 * credential boundary the backend can prove, never a hash of a token: when no
 * such boundary is observable the target has no scope and its cooldown stays
 * per entry. Bounded; expired scopes are pruned on every write.
 */
export class PrCooldownScopes {
  private readonly until = new Map<string, number>();
  /** Rate limits in a row per scope since a check in it last succeeded. Bounded. */
  private readonly strikes = new Map<string, { count: number; through: number }>();

  constructor(private readonly maxScopes: number) {}

  set(scope: string, untilMs: number, nowMs: number): void {
    for (const [key, value] of Array.from(this.until)) {
      if (value <= nowMs) this.until.delete(key);
    }
    const existing = this.until.get(scope);
    if (existing !== undefined && existing >= untilMs) return;
    this.until.delete(scope);
    if (this.until.size >= this.maxScopes) {
      const oldest = this.until.keys().next().value;
      if (oldest !== undefined) this.until.delete(oldest);
    }
    this.until.set(scope, untilMs);
  }

  /** Counts one more rate limit in a scope and returns how many in a row. */
  strike(scope: string, detectionSequence?: number, latestDetectionSequence = 0): number {
    const previous = this.strikes.get(scope);
    // Every detection already in flight when a refusal arrives belongs to the
    // same event (including readers of one rejected batch). A detection started
    // afterwards can escalate, even when an interactive wake bypassed cooldown.
    if (previous && detectionSequence !== undefined && detectionSequence <= previous.through) {
      return previous.count;
    }
    const count = (previous?.count ?? 0) + 1;
    this.strikes.delete(scope);
    if (this.strikes.size >= this.maxScopes) {
      const oldest = this.strikes.keys().next().value;
      if (oldest !== undefined) this.strikes.delete(oldest);
    }
    this.strikes.set(scope, { count, through: latestDetectionSequence });
    return count;
  }

  /** A check in the scope succeeded: the next rate limit starts afresh. */
  clearStrikes(scope: string): void {
    this.strikes.delete(scope);
  }

  /**
   * A check in the scope succeeded: ends its hold and its strikes, unless the
   * check was already in flight when the latest strike was counted. Such a
   * check says nothing about whether the scope has recovered since. Returns
   * whether a hold that had not yet run out ended, so the caller can resume
   * the checks it postponed.
   */
  release(scope: string, detectionSequence: number, nowMs: number): boolean {
    const strike = this.strikes.get(scope);
    if (strike && detectionSequence <= strike.through) return false;
    const until = this.until.get(scope);
    this.until.delete(scope);
    this.strikes.delete(scope);
    return until !== undefined && until > nowMs;
  }

  /** Remaining cooldown in milliseconds, 0 when the scope may run. */
  remaining(scope: string | null, nowMs: number): number {
    if (!scope) return 0;
    const value = this.until.get(scope);
    if (value === undefined) return 0;
    if (value <= nowMs) {
      this.until.delete(scope);
      return 0;
    }
    return value - nowMs;
  }

  get size(): number {
    return this.until.size;
  }

  clear(): void {
    this.until.clear();
    this.strikes.clear();
  }
}
