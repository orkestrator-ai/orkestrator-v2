import { defaultPrTargetBranch } from "@orkestrator/protocol/git-workflow-prompts";
import { randomUUID } from "node:crypto";
import { isEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import {
  evaluatePrMergeReadiness,
  isPrReadingConfirmedByMonitor,
  type PrNotReadyReason,
} from "@orkestrator/protocol/pr-merge-readiness";
import type { PrMonitorEnvironmentState, PrMonitorEvent } from "@orkestrator/protocol/pr-monitor";
import { createResolveConflictsPrompt } from "@orkestrator/protocol/pr-prompt";
import { resolveEnvironmentActionDefault } from "../action-default-selection.js";
import type { CommandInvoker } from "../build-pipeline/index.js";
import type { PrDetection } from "./pr-monitor.js";
import type { ResolveOutcome } from "./pr-resolve-retry.js";
import type { Environment } from "../models.js";
import { isProjectHomeEnvironment } from "../project-home-environment.js";
import type { StorageService } from "../storage/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";

const log = createLogger("pull-request");
const DESTINATION_HOLD =
  "Pull request destination changed. Review the branch, then turn auto-merge off and on to confirm it again.";

/**
 * Auto-merge: the backend merges an environment's open pull request as soon
 * as GitHub reports it ready, and launches the Resolve agent when it
 * conflicts.
 *
 * The switch is the environment's durable `autoMerge` flag, so it keeps
 * working with no window open and across a backend restart. Decisions are
 * driven by the PR monitor's announced readings, never by a renderer, and use
 * the same conservative readiness rule as the "ready to merge" shimmer
 * (`@orkestrator/protocol/pr-merge-readiness`): an unknown or stale signal
 * waits rather than merging. Failing or pending checks GitHub does not
 * require hold a merge back only while the machine's `autoMergeRequireChecks`
 * setting is on, and the shimmer follows the same setting; required checks
 * always do.
 *
 * A Resolve, automatic or pressed by hand, holds the armed re-check token
 * while it works. Once every Resolve tab has settled, a conflict reading that
 * started at least 30 seconds later (`PR_AUTO_MERGE_RESOLVE_SETTLE_MS`)
 * must be confirmed against both remote commits. Interrupted, failed or
 * unconfirmed turns stop automatic retries. Two unchanged pairs, three
 * attempts without progress or ten conflicting episodes stop the loop.
 *
 * A merge GitHub refuses because a branch moved under it ("Base branch was
 * modified") is a race, not a failure: it is retried from the next reading,
 * which also notices any conflict the new base brought, without an error.
 *
 * There is one Resolve tab per environment. A later conflict episode sends
 * the prompt again to the open Resolve tab (manual or automatic) through the
 * job tab reuse path (`native-agent/job-tab-reuse.ts`): a settled tab runs it
 * now, a busy one queues it until its current work ends. With no Resolve tab
 * open, the conversation a build pipeline's Resolve Conflicts step had is
 * reopened as the Resolve tab (`native-agent/job-pipeline-resolve.ts`). A new
 * tab opens only when neither exists or the open one cannot take a prompt.
 */

/**
 * First retry delay after a failed merge or launch; doubles per failure. Also
 * how long a successful attempt holds off repeating itself: a merge GitHub
 * accepted but has not completed (`pending`) still reads as open and clean.
 */
export const PR_AUTO_MERGE_RETRY_BASE_MS = 60_000;
/** Ceiling of the retry delay. */
export const PR_AUTO_MERGE_RETRY_MAX_MS = 15 * 60_000;
/**
 * How long after a Resolve settles a conflict reading must start before it
 * counts as "Resolve did not fix it": GitHub recomputes mergeability
 * asynchronously after a push, so an earlier reading can still show the old
 * conflict.
 */
export const PR_AUTO_MERGE_RESOLVE_SETTLE_MS = 30_000;
/** Completed Resolve attempts that still leave conflicts before integration stops. */
export const PR_AUTO_MERGE_RESOLVE_MAX_ATTEMPTS = 3;
/** Pane title of an automatically launched Resolve, matching the button's. */
export const PR_AUTO_MERGE_RESOLVE_TAB_TITLE = "Resolve";

export type PrAutoMergeDecision =
  | { kind: "merge" }
  | { kind: "resolve" }
  | {
      kind: "wait";
      reason: PrNotReadyReason | "disabled" | "busy" | "resolve-pending";
    };

/** A full commit SHA, as the PR monitor reports a head. */
function isCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/i.test(value);
}

/**
 * GitHub refused the merge because the base or head branch moved between the
 * reading and the merge (HTTP 405). Nothing is wrong with the pull request;
 * the next reading decides again.
 */
export function isMergeBranchRace(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:base|head) branch was modified\b/i.test(message);
}

export interface PrAutoMergePolicy {
  /** Wait for checks GitHub does not require to pass. On by default. */
  requireChecks?: boolean;
}

/** What auto-merge should do for one environment given the monitor's reading. */
export function decideAutoMerge(
  environment: Environment,
  monitor: PrMonitorEnvironmentState | null,
  policy: PrAutoMergePolicy = {},
): PrAutoMergeDecision {
  if (environment.autoMerge !== true) return { kind: "wait", reason: "disabled" };
  if (environment.prState !== "open") return { kind: "wait", reason: "not-open" };
  if (environment.autoMergePrUrl !== environment.prUrl) return { kind: "wait", reason: "disabled" };
  const checkedAt = Date.parse(monitor?.lastSuccessfulCheckStartedAt ?? "");
  const enabledAt = Date.parse(environment.autoMergeEnabledAt ?? "");
  if (
    !Number.isFinite(checkedAt) ||
    !Number.isFinite(enabledAt) ||
    checkedAt <= enabledAt ||
    Date.now() - checkedAt > PR_AUTO_MERGE_RETRY_BASE_MS
  ) {
    return { kind: "wait", reason: "stale" };
  }
  if (environment.deletionRequestedAt || environment.lifecycleOperation) {
    return { kind: "wait", reason: "busy" };
  }
  if ((monitor?.mergeability ?? null) !== (environment.prMergeability ?? null))
    return { kind: "wait", reason: "stale" };
  const readiness = evaluatePrMergeReadiness({
    prState: environment.prState,
    hasMergeConflicts: environment.hasMergeConflicts,
    mergeability: environment.prMergeability,
    checkSummary: monitor?.checkSummary ?? null,
    viewerCanMerge: monitor?.viewerCanMerge ?? null,
    fresh: isPrReadingConfirmedByMonitor(environment, monitor),
    requireChecks: policy.requireChecks !== false,
  });
  if (readiness.ready)
    return isCommitSha(monitor?.headSha) ? { kind: "merge" } : { kind: "wait", reason: "stale" };
  if (readiness.reason !== "conflicts") return { kind: "wait", reason: readiness.reason };
  // Only an explicit conflict reading arms the Resolve token below; a `dirty`
  // merge state alone would launch Resolve again on every attempt.
  if (environment.hasMergeConflicts !== true) return { kind: "wait", reason: "conflicts" };
  if (!isEnvironmentReadyForAgents(environment)) {
    return { kind: "wait", reason: "busy" };
  }
  return environment.prRecheckAfterAgentCompletionArmedAt
    ? { kind: "wait", reason: "resolve-pending" }
    : { kind: "resolve" };
}

export interface PrAutoMergeOptions {
  storage: Pick<
    StorageService,
    | "getEnvironment"
    | "loadConfig"
    | "getRepositoryConfig"
    | "loadEnvironments"
    | "updateEnvironment"
  >;
  invoke: CommandInvoker;
  resumeMonitoring?: () => Promise<void>;
  /** In-process PR monitor events; returns an unsubscribe function. */
  subscribe: (listener: (event: PrMonitorEvent) => void) => () => void;
  /** The monitor's announced state for one environment, or null. */
  monitorState: (environmentId: string) => PrMonitorEnvironmentState | null;
  /**
   * Whether every open Resolve tab has finished its work
   * (`resolveTabsSettled`). Absent, a Resolve's end is learned only from the
   * completion edge of an automatic launch.
   */
  resolveSettled?: (environmentId: string) => Promise<boolean>;
  resolveOutcome?: (environmentId: string, requestId: string) => Promise<ResolveOutcome>;
  confirmConflict?: (environment: Environment) => Promise<PrDetection | null>;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  cancel?: (timer: unknown) => void;
  onWarning?: (warning: PrAutoMergeWarning, error: unknown) => void;
}

/** A failed step. `event` is a `pull-request` log event; the environment is the only detail. */
export interface PrAutoMergeWarning {
  event: "auto-merge.evaluation-failed" | "auto-merge.merge-failed" | "auto-merge.resolve-failed";
  environmentId: string;
}

interface RetryState {
  /** `kind\0prUrl` of the last attempt; a different attempt is not delayed. */
  key: string;
  /** Consecutive failures of this attempt; 0 after a success. */
  failures: number;
  /** True until the retry timer fires. */
  waiting: boolean;
  timer: unknown;
}

export class PrAutoMergeController {
  private unsubscribe: (() => void) | null = null;
  private closed = false;
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly recheck = new Set<string>();
  private readonly retries = new Map<string, RetryState>();
  private readonly schedule: (callback: () => void, delayMs: number) => unknown;
  private readonly cancel: (timer: unknown) => void;

  constructor(private readonly options: PrAutoMergeOptions) {
    this.schedule =
      options.schedule ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        (timer as { unref?: () => void }).unref?.();
        return timer;
      });
    this.cancel =
      options.cancel ?? ((timer) => clearTimeout(timer as Parameters<typeof clearTimeout>[0]));
  }

  /** Starts acting on monitor events. Idempotent. */
  start(): void {
    if (this.closed || this.unsubscribe) return;
    this.unsubscribe = this.options.subscribe((event) => {
      if ("removed" in event) {
        this.clearRetry(event.environmentId);
        return;
      }
      void this.evaluate(event.environmentId);
    });
  }

  /** Resume persisted intent without a renderer request. Subscribe before hydration. */
  async resume(): Promise<void> {
    this.start();
    const environments = await this.options.storage.loadEnvironments();
    if (this.closed) return;
    for (const environment of environments) {
      if (environment.autoMerge && !environment.autoMergePrUrl) {
        await this.options.storage.updateEnvironment(
          environment.id,
          {
            autoMerge: true,
            autoMergeBaseRef: environment.autoMergeBaseRef,
            autoMergeTargetBranch: environment.autoMergeTargetBranch,
          },
          (current) =>
            current.autoMerge === true &&
            !current.autoMergePrUrl &&
            current.autoMergeEnabledAt === environment.autoMergeEnabledAt &&
            current.prUrl === environment.prUrl,
        );
      }
    }
    if (this.closed) return;
    // Restore monitoring for ordinary PRs too. Summary-only clients read the
    // announced state and never trigger monitor recovery themselves.
    await this.options.resumeMonitoring?.();
    for (const environment of environments) {
      if (environment.autoMerge) await this.evaluate(environment.id);
    }
  }

  isActive(): boolean {
    return !this.closed;
  }

  /**
   * Re-evaluates one environment now. Serialised per environment: a request
   * that arrives while one runs is folded into a single follow-up pass.
   * Never rejects.
   */
  evaluate(environmentId: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    const running = this.inFlight.get(environmentId);
    if (running) {
      this.recheck.add(environmentId);
      return running;
    }
    const run = this.run(environmentId)
      .catch((error) => this.warn("auto-merge.evaluation-failed", environmentId, error))
      .finally(() => {
        this.inFlight.delete(environmentId);
        if (this.recheck.delete(environmentId)) void this.evaluate(environmentId);
      });
    this.inFlight.set(environmentId, run);
    return run;
  }

  dispose(): void {
    this.closed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const environmentId of Array.from(this.retries.keys())) this.clearRetry(environmentId);
    this.recheck.clear();
  }

  private async run(environmentId: string): Promise<void> {
    const environment = await this.options.storage.getEnvironment(environmentId);
    if (this.closed || !environment) return;
    // A conflict-free reading ends the Resolve episode, and with it the hold or
    // backoff of its launch, so the next conflict is acted on at once.
    if (environment.hasMergeConflicts === false) this.clearRetry(environmentId, "resolve");
    const reading = this.options.monitorState(environmentId);
    const decision = decideAutoMerge(environment, reading, await this.policy());
    if (decision.kind === "wait" && decision.reason === "resolve-pending") {
      await this.followResolve(environment, reading);
      return;
    }
    if (decision.kind === "wait") {
      if (decision.reason === "disabled" || decision.reason === "not-open") {
        this.clearRetry(environmentId);
      }
      return;
    }
    const target = await this.authorizedTarget(environment);
    if (!target) {
      if (environment.autoMergeError !== DESTINATION_HOLD) {
        await this.recordError(environment, DESTINATION_HOLD);
      }
      return;
    }
    const key = `${decision.kind}\0${environment.prUrl}`;
    const retry = this.retries.get(environmentId);
    if (retry?.waiting && retry.key === key) return;
    try {
      const attempted =
        decision.kind === "merge"
          ? await this.merge(environment, target)
          : await this.launchResolve(environment);
      if (!attempted || this.closed) return;
      // Merge cleanup can remove the environment before the command returns.
      if (!(await this.options.storage.getEnvironment(environmentId))) {
        this.clearRetry(environmentId);
        return;
      }
      await this.recordError(environment, null);
      this.holdAttempt(environmentId, key, false);
    } catch (error) {
      if (this.closed) return;
      if (decision.kind === "merge" && isMergeBranchRace(error)) {
        // Not a failure to show or back off from: hold for the next reading,
        // which merges, or finds the conflicts the new base brought.
        this.holdAttempt(environmentId, key, false);
        this.warn("auto-merge.merge-failed", environmentId, error);
        return;
      }
      await this.recordError(environment, error instanceof Error ? error.message : String(error));
      this.holdAttempt(environmentId, key, true);
      this.warn(
        decision.kind === "merge" ? "auto-merge.merge-failed" : "auto-merge.resolve-failed",
        environmentId,
        error,
      );
    }
  }

  /**
   * A conflicting PR whose re-check token is armed: a Resolve, manual or
   * automatic, owns the conflict. Once every Resolve tab has settled this
   * records the completion time; a reading that started at least
   * `PR_AUTO_MERGE_RESOLVE_SETTLE_MS` later and still reports conflicts
   * must agree with a fresh PR read before a retry can consume the token.
   * Keep the token if GitHub is still recomputing or either ref changed.
   */
  private async followResolve(
    environment: Environment,
    reading: PrMonitorEnvironmentState | null,
  ): Promise<void> {
    const settled = this.options.resolveSettled
      ? await this.options.resolveSettled(environment.id)
      : null;
    if (this.closed) return;
    const environmentId = environment.id;
    const completedAt = Date.parse(environment.autoMergeResolveCompletedAt ?? "");
    // Every write below is computed from the snapshot `run()` read, the
    // attempt count included, so each one applies only while that snapshot
    // still holds; a write that loses leaves the stored state for the
    // follow-up pass to decide from.
    const unchanged = (current: Environment): boolean =>
      current.autoMerge === true &&
      current.prUrl === environment.prUrl &&
      current.prBaseBranch === environment.prBaseBranch &&
      current.hasMergeConflicts === true &&
      current.autoMergeEnabledAt === environment.autoMergeEnabledAt &&
      current.prRecheckAfterAgentCompletionArmedAt ===
        environment.prRecheckAfterAgentCompletionArmedAt &&
      current.autoMergeResolveCompletedAt === environment.autoMergeResolveCompletedAt &&
      current.autoMergeResolveBaseSha === environment.autoMergeResolveBaseSha &&
      current.autoMergeResolveRequestId === environment.autoMergeResolveRequestId &&
      current.manualResolveRequestId === environment.manualResolveRequestId &&
      current.autoMergeResolveHeadSha === environment.autoMergeResolveHeadSha &&
      (current.autoMergeResolveEpisodes ?? 0) === (environment.autoMergeResolveEpisodes ?? 0) &&
      (current.autoMergeResolveAttempts ?? 0) === (environment.autoMergeResolveAttempts ?? 0);
    // A Resolve still working has not pushed yet, so the head now is the one
    // its progress is measured from. An automatic launch records it at launch.
    const startHead =
      settled !== true && !environment.autoMergeResolveHeadSha && isCommitSha(reading?.headSha)
        ? {
            autoMergeResolveHeadSha: reading.headSha,
            autoMergeResolveBaseSha: reading.baseSha ?? undefined,
          }
        : {};
    if (!Number.isFinite(completedAt)) {
      if (settled === true) {
        await this.options.storage.updateEnvironment(
          environmentId,
          { autoMergeResolveCompletedAt: new Date().toISOString() },
          unchanged,
        );
      } else if (Object.keys(startHead).length > 0) {
        await this.options.storage.updateEnvironment(environmentId, startHead, unchanged);
      }
      return;
    }
    if (settled === false) {
      // Working again (a launch caught before its tab showed it, or more work
      // sent to the tab): the settle window restarts when it ends.
      await this.options.storage.updateEnvironment(
        environmentId,
        { autoMergeResolveCompletedAt: undefined, ...startHead },
        unchanged,
      );
      return;
    }
    const checkedAt = Date.parse(reading?.lastSuccessfulCheckStartedAt ?? "");
    if (!(checkedAt >= completedAt + PR_AUTO_MERGE_RESOLVE_SETTLE_MS)) return;
    const requestId = environment.autoMergeResolveRequestId ?? environment.manualResolveRequestId;
    if (this.options.resolveOutcome) {
      const outcome = requestId
        ? await this.options.resolveOutcome(environmentId, requestId)
        : "unknown";
      if (this.closed) return;
      if (outcome !== "completed") {
        const reason =
          outcome === "interrupted"
            ? "was interrupted"
            : outcome === "failed"
              ? "failed"
              : "has no confirmed outcome";
        await this.options.storage.updateEnvironment(
          environmentId,
          {
            autoMerge: false,
            autoMergeError: `Resolve ${reason}. Inspect the Resolve tab and enable auto-merge to resume.`,
            prRecheckAfterAgentCompletionArmedAt: undefined,
          },
          unchanged,
        );
        return;
      }
    }
    // A monitor reading may still describe an earlier push. Confirm both refs
    // in an independent, uncached PR read before spending another turn.
    if (this.options.confirmConflict) {
      if (!isCommitSha(reading?.headSha) || !isCommitSha(reading?.baseSha)) return;
      const remote = await this.options.confirmConflict(environment);
      if (
        this.closed ||
        remote?.state !== "open" ||
        remote.url !== environment.prUrl ||
        remote.hasMergeConflicts !== true ||
        remote.headSha !== reading.headSha ||
        remote.baseSha !== reading.baseSha ||
        remote.baseBranch !== environment.prBaseBranch
      )
        return;
      const latest = this.options.monitorState(environmentId);
      if (
        latest?.headSha !== reading.headSha ||
        latest.baseSha !== reading.baseSha ||
        latest.lastSuccessfulCheckStartedAt !== reading.lastSuccessfulCheckStartedAt ||
        (await this.options.resolveSettled?.(environmentId)) === false
      )
        return;
    }
    const startedAt = environment.autoMergeResolveHeadSha;
    const headMoved =
      isCommitSha(startedAt) && isCommitSha(reading?.headSha) && reading.headSha !== startedAt;
    const episodes = (environment.autoMergeResolveEpisodes ?? 0) + 1;
    const knownBase =
      isCommitSha(environment.autoMergeResolveBaseSha) && isCommitSha(reading?.baseSha);
    const baseMoved = knownBase && environment.autoMergeResolveBaseSha !== reading?.baseSha;
    const samePair =
      knownBase && !baseMoved && isCommitSha(startedAt) && startedAt === reading?.headSha;
    const reason = baseMoved
      ? "base"
      : samePair
        ? "unchanged"
        : headMoved && knownBase
          ? "head"
          : "unknown";
    const repeated = samePair && environment.autoMergeResolveRetryReason === "unchanged";
    const attempts =
      headMoved && (!knownBase || baseMoved) ? 0 : (environment.autoMergeResolveAttempts ?? 0) + 1;
    let stopReason: string | undefined;
    if (episodes >= 10) stopReason = "Resolve still reports conflicts after ten episodes.";
    else if (repeated) stopReason = "Two Resolve attempts left both branches unchanged.";
    else if (attempts >= PR_AUTO_MERGE_RESOLVE_MAX_ATTEMPTS) {
      stopReason =
        "Resolve stopped after three attempts that did not change the pull request or left conflicts against the same target.";
    }
    await this.options.storage.updateEnvironment(
      environmentId,
      {
        ...(stopReason
          ? {
              autoMerge: false,
              autoMergeError: `${stopReason} Inspect the Resolve tab, then turn auto-merge on again to retry.`,
            }
          : {}),
        autoMergeResolveAttempts: attempts,
        autoMergeResolveEpisodes: episodes,
        autoMergeResolveCompletedAt: undefined,
        autoMergeResolveHeadSha: undefined,
        autoMergeResolveBaseSha: undefined,
        autoMergeResolveRetryReason: reason,
        prRecheckAfterAgentCompletionArmedAt: undefined,
      },
      unchanged,
    );
    if (this.closed) return;
    // The finished launch's hold must not delay the next one; the follow-up
    // pass decides from the stored state, so a lost race launches nothing.
    this.clearRetry(environmentId, "resolve");
    this.recheck.add(environmentId);
  }

  /**
   * Revalidate the decision after asynchronous preparation, returning the
   * environment as stored now, or null when the decision no longer holds.
   */
  private async authorized(
    environment: Environment,
    kind: "merge" | "resolve",
    expectedHeadSha?: string,
  ): Promise<Environment | null> {
    const policy = await this.policy();
    const current = await this.options.storage.getEnvironment(environment.id);
    const reading = this.options.monitorState(environment.id);
    return !this.closed &&
      !!current &&
      current.prUrl === environment.prUrl &&
      current.autoMergeEnabledAt === environment.autoMergeEnabledAt &&
      (expectedHeadSha === undefined || reading?.headSha === expectedHeadSha) &&
      decideAutoMerge(current, reading, policy).kind === kind
      ? current
      : null;
  }

  private async authorizedTarget(environment: Environment): Promise<string | null> {
    const repository = await this.options.storage.getRepositoryConfig(environment.projectId);
    const configured = defaultPrTargetBranch(repository);
    // Older intents without pins used the configured PR base or main.
    const legacyTarget = defaultPrTargetBranch({ prBaseBranch: repository.prBaseBranch });
    const accepted =
      environment.autoMergeBaseRef ?? environment.autoMergeTargetBranch ?? legacyTarget;
    if (
      (environment.autoMergeTargetBranch ?? legacyTarget) !== configured ||
      (environment.prBaseBranch && environment.prBaseBranch !== accepted)
    )
      return null;
    return configured;
  }

  /** Read per decision, so a settings change applies at the next reading. */
  private async policy(): Promise<PrAutoMergePolicy> {
    const config = await this.options.storage.loadConfig();
    return { requireChecks: config.global.autoMergeRequireChecks !== false };
  }

  private async recordError(environment: Environment, error: string | null): Promise<void> {
    await this.options.storage.updateEnvironment(
      environment.id,
      { autoMergeError: error },
      (current) =>
        current.autoMerge === true &&
        current.prUrl === environment.prUrl &&
        current.autoMergeEnabledAt === environment.autoMergeEnabledAt,
    );
  }

  /**
   * The Merge PR button's command, pinned to the observed PR and head. The
   * pin makes the command refuse effects that differ from the ones it would
   * apply, so ask for exactly those: a project's home checkout keeps its
   * branch, and a cleanup the user already requested, through Merge &
   * Cleanup or by turning auto-merge on with cleanup, still runs.
   */
  private async merge(environment: Environment, target: string): Promise<boolean> {
    const headSha = this.options.monitorState(environment.id)?.headSha;
    if (!headSha) return false;
    const current = await this.authorized(environment, "merge", headSha);
    if (!current || this.closed) return false;
    await this.options.invoke("merge_environment_pr", {
      environmentId: environment.id,
      method: "squash",
      deleteBranch: !isProjectHomeEnvironment(current),
      cleanupAfterMerge:
        Boolean(current.cleanupAfterMergeRequestedAt) || current.autoMergeCleanup === true,
      autoMergeEnabledAt: current.autoMergeEnabledAt,
      expectedHeadSha: headSha,
      expectedPrUrl: environment.prUrl,
      expectedBaseRef: current.autoMergeBaseRef ?? target,
      expectedTargetBranch: target,
    });
    return true;
  }

  /** The Resolve button's launch, in the background and without taking focus. */
  private async launchResolve(environment: Environment): Promise<boolean> {
    const action = await resolveEnvironmentActionDefault(
      this.options.storage,
      environment,
      "resolve",
    );
    const current = await this.authorized(environment, "resolve");
    if (!current) return false;
    const configured = await this.authorizedTarget(current);
    if (!configured || this.closed) return false;
    // Read before the launch: by the time it returns, the Resolve may have pushed.
    const reading = this.options.monitorState(environment.id);
    const headSha = reading?.headSha;
    const targetBranch = current.prBaseBranch?.trim() || current.autoMergeBaseRef || configured;
    const result = await this.options.invoke<{ status?: unknown; error?: unknown }>(
      "launch_native_agent_job",
      {
        requestId: `auto-merge-resolve-${randomUUID()}`,
        environmentId: environment.id,
        autoMergePrUrl: environment.prUrl,
        autoMergeEnabledAt: environment.autoMergeEnabledAt,
        agent: action.agent,
        prompt: createResolveConflictsPrompt(targetBranch),
        title: PR_AUTO_MERGE_RESOLVE_TAB_TITLE,
        conversationMode: "build",
        completionAction: "refresh-pr-after-agent-completion",
        // A later episode reuses the open Resolve tab instead of adding one.
        tabReuse: "any-agent",
        activateTab: false,
        ...(action.model ? { modelId: action.model } : {}),
        ...(action.reasoningEffort ? { reasoningId: action.reasoningEffort } : {}),
        ...(typeof action.fastMode === "boolean" ? { fastMode: action.fastMode } : {}),
      },
    );
    if (result?.status === "skipped") return false;
    if (result?.status === "unknown")
      throw new Error("Resolve dispatch is unconfirmed; check the Resolve tab before retrying");
    if (result?.status === "rejected") {
      throw new Error(
        typeof result.error === "string" && result.error
          ? result.error
          : "The conflict-resolution agent rejected the prompt",
      );
    }
    await this.recordResolveStart(environment, headSha, reading?.baseSha);
    return true;
  }

  /**
   * The head this Resolve episode starts from, which `followResolve` measures
   * its progress against. Written only while the launch's token is armed and
   * no head is recorded yet, so it never replaces the head of a Resolve
   * already running.
   */
  private async recordResolveStart(
    environment: Environment,
    headSha: string | null | undefined,
    baseSha: string | null | undefined,
  ): Promise<void> {
    if (!isCommitSha(headSha)) return;
    await this.options.storage.updateEnvironment(
      environment.id,
      { autoMergeResolveHeadSha: headSha, autoMergeResolveBaseSha: baseSha ?? undefined },
      (current) =>
        current.autoMerge === true &&
        current.prUrl === environment.prUrl &&
        current.autoMergeEnabledAt === environment.autoMergeEnabledAt &&
        !!current.prRecheckAfterAgentCompletionArmedAt &&
        current.autoMergeResolveRequestId !== undefined &&
        !current.autoMergeResolveHeadSha,
    );
  }

  /** Holds this attempt off until a timer re-evaluates, backing off on failure. */
  private holdAttempt(environmentId: string, key: string, failed: boolean): void {
    if (this.closed) return;
    const previous = this.retries.get(environmentId);
    if (previous) this.cancel(previous.timer);
    const failures = failed ? (previous?.key === key ? previous.failures : 0) + 1 : 0;
    const delayMs = Math.min(
      PR_AUTO_MERGE_RETRY_BASE_MS * 2 ** Math.max(failures - 1, 0),
      PR_AUTO_MERGE_RETRY_MAX_MS,
    );
    const state: RetryState = { key, failures, waiting: true, timer: undefined };
    state.timer = this.schedule(() => {
      if (this.retries.get(environmentId) !== state) return;
      state.waiting = false;
      void this.evaluate(environmentId);
    }, delayMs);
    this.retries.set(environmentId, state);
  }

  private clearRetry(environmentId: string, kind?: "merge" | "resolve"): void {
    const retry = this.retries.get(environmentId);
    if (!retry || (kind && !retry.key.startsWith(`${kind}\0`))) return;
    this.cancel(retry.timer);
    this.retries.delete(environmentId);
  }

  private warn(event: PrAutoMergeWarning["event"], environmentId: string, error: unknown): void {
    if (this.options.onWarning) {
      this.options.onWarning({ event, environmentId }, error);
      return;
    }
    log.warn(event, {
      environmentId,
      ...classifyCommandFailure(error, { tools: ["gh"] }),
      error: formatLogError(error),
    });
  }
}
