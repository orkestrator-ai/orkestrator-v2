/**
 * Decides whether a pull request may merge while "Require checks to pass" is
 * off: the pipeline's own results decide. GitHub's checks never block, but
 * once they all passed they can spare a run
 * (`docs/architecture/merge-decisions.md`).
 *
 * A merge attempt asks {@link MergeDecisionService.decide} about one commit.
 * When something has to be tested first, the answer is `testing` and a merge
 * check starts by itself. The check lives on its own stored record, so it goes
 * on across a restart and with no window open, and whoever wanted the merge
 * hears once it ended. What only keeps the tests from running (a busy or
 * changed workspace, an unreachable GitHub) does not end it: the check holds
 * and tries again by itself.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  blockingChangeTestFailures,
  changeTestHoldWords,
  type ChangeTestItem,
  type ChangeTestState,
  forgetFixAsked,
  isPreExistingChangeTestFailure,
  needsChangeTestPass,
  newChangeTestState,
  openChangeTests,
  unrepairedChecks,
} from "@orkestrator/protocol/change-tests";
import { unrepairedCheckLine } from "@orkestrator/protocol/test-gaps";
import { defaultPrTargetBranch } from "@orkestrator/protocol/git-workflow-prompts";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  MERGE_CHECK_RUNNING_REASON,
  PR_PIPELINE_REASON_MAX,
  type PrPipelineResult,
} from "@orkestrator/protocol/pr-merge-readiness";
import type { ResourceChange } from "@orkestrator/protocol/resource-events";
import {
  isReviewValidationRun,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { Environment } from "../models.js";
import { isProjectHomeEnvironment } from "../project-home-environment.js";
import type { StorageService } from "../storage/index.js";
import {
  advanceChangeTests,
  type ChangeTestRunIo,
  type ChangeTestSubject,
  forgetChangeTestRun,
} from "../test-selection/run.js";
import {
  nameItems,
  recordGap,
  recordKnownMachineGaps,
  runnableItems,
} from "../test-selection/index.js";
import { withdrawnRequest } from "./authorization.js";
import { mergeGapLine, readPipelineEvidence, type PipelineEvidence } from "./evidence.js";
import { errorLine, gitErrorLine } from "./git-error.js";
import { type GitHubChecksSource, GitHubChecks, SPARED_REPORT } from "./github-checks.js";
import { MergeLanes } from "./lane.js";
import { checkProgress, runningReason } from "./progress.js";
import {
  MERGE_CHECK_VERSION,
  type MergeCheckOutcome,
  type MergeCheckRecord,
  type MergeOrigin,
} from "./record.js";
import { hasReport, MergeReports } from "./reports.js";
import { relevantTargetChange, type TargetChanges } from "./target-changes.js";
import {
  mergeRounds,
  noteRound,
  roundFor,
  TARGET_MOVED_REPORT,
  TARGET_UNREAD_REPORT,
} from "./target-rounds.js";
import { MergeWorkspaceError, type MergeWorkspace } from "./workspace.js";

const log = createLogger("pull-request");

export const MERGE_CHECK_POLL_MS = 5_000;
export const MERGE_CHECK_RETRY_MS = 30_000;
/** Passes in a row that may fail before the check holds. */
export const MERGE_CHECK_MAX_ERRORS = 5;
/** How long a check waits for an agent to leave the workspace before it holds. */
export const MERGE_CHECK_MAX_WAIT_MS = 60 * 60_000;
/** The first wait of a check on hold; it doubles up to {@link MERGE_CHECK_MAX_HOLD_MS}. */
export const MERGE_CHECK_HOLD_MS = 5 * 60_000;
export const MERGE_CHECK_MAX_HOLD_MS = 60 * 60_000;
/** Holds in a row after which the pull request reads as not passed, while it still tries. */
export const MERGE_CHECK_SHOWN_HOLDS = 3;
/** After this a merge attempt asks again whether the target branch still conflicts. */
export const MERGE_CHECK_RESTART_MS = 5 * 60_000;
/** A check nobody wanted any more does not start again for the same commit sooner. */
const BLOCKED_PAUSE_MS = 60_000;
const REFRESH_DEBOUNCE_MS = 500;
/** Lines a merge report keeps, and the length of each. */
export const MERGE_REPORT_LIMITS = Object.freeze({ lines: 12, line: 300 });

export const NOT_TESTED_REPORT =
  "No build pipeline or Multi Review tested this pull request. It merged on the setting alone.";

/**
 * - `checks-required`: the setting is on, so GitHub's checks decide as well. Auto-merge
 *   is refused all the same at a commit whose build left a check failing.
 * - `ready`: merge now; `report` says what the merge leaves open.
 * - `testing`: affected tests run first. Nobody has to start or retry them.
 * - `refused`: it does not merge by itself.
 */
export type MergeDecision =
  | { kind: "checks-required" }
  | { kind: "ready"; report: string[] }
  | { kind: "testing"; reason: string }
  | {
      kind: "refused";
      reason: string;
      /** `held`: its tests wait and start by themselves. `failed`: they did not pass. */
      cause?: "held" | "failed";
    };

export interface MergeDecisionInput {
  environmentId: string;
  prUrl: string;
  /** The commit that would merge. */
  headSha: string;
  /** The branch it merges into; the environment's own reading otherwise. */
  baseRef?: string;
  /** The pull request's own branch; the one the environment is recorded on otherwise. */
  headBranch?: string;
  /** Who asks, which a check needs before it writes to the pull request. */
  origin: MergeOrigin;
}

/** GitHub's own answer about the pull request, read now. */
export interface PullRequestReading {
  url: string;
  state: string;
  baseBranch?: string;
  headSha?: string | null;
}

export interface MergeDecisionDependencies {
  storage: Pick<
    StorageService,
    | "addResourceChangeListener"
    | "coordinators"
    | "getBuildPipeline"
    | "getEnvironment"
    | "getMultiReviewWorkflow"
    | "getRepositoryConfig"
    | "listBuildPipelinesForEnvironment"
    | "listMultiReviewWorkflows"
    | "loadConfig"
    | "loadEnvironments"
    | "mergeChecks"
    | "mergeRequestEpoch"
    | "updateEnvironment"
  >;
  invoke: ChangeTestRunIo["invoke"];
  writeArtifact: ChangeTestRunIo["writeArtifact"];
  workspace: Pick<
    MergeWorkspace,
    | "assertAt"
    | "checkoutHead"
    | "contains"
    | "ensureCommit"
    | "fetch"
    | "mergeTarget"
    | "undoMerge"
  >;
  targetChanges(
    environment: Environment,
    input: { headRef: string; targetRef: string; tests: string[] },
  ): Promise<TargetChanges>;
  /** Whether an agent or a workflow is using the environment's workspace. */
  workspaceBusy(environmentId: string): Promise<boolean>;
  /** Asks GitHub about the pull request, past every cache; null when it gave no answer. */
  readPullRequest(environment: Environment): Promise<PullRequestReading | null>;
  /** What GitHub's checks say about exactly this commit, asked now. */
  readChecks: GitHubChecksSource["readChecks"];
  /** Whether every check of this commit passed in the monitor's last reading. */
  monitoredChecksPassed: GitHubChecksSource["monitoredChecksPassed"];
  /** The pull request's commit in the monitor's last reading, or null. */
  monitoredHead(environmentId: string): string | null;
  onMonitorChange(listener: (environmentId: string) => void): () => void;
  /** A check ended: whoever waits to merge this environment can try again. */
  onCheckEnded?(environmentId: string): void;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  cancel?: (timer: unknown) => void;
}

/**
 * The environment as Git sees it: on the pull request's branch, which an agent
 * may have switched its checkout to. The recorded branch stays what it is,
 * because cleanup deletes that one.
 */
const onBranch = (environment: Environment, branch: string | undefined): Environment =>
  branch && branch !== environment.branch ? { ...environment, branch } : environment;

/** Another check took this one's place; its pass ends without a trace. */
class MergeCheckReplaced extends Error {}

/** The merge is not wanted any more, or the pull request moved on; the message says which. */
class MergeRequestEnded extends Error {}

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

function boundedReport(lines: string[]): string[] {
  const { lines: max, line } = MERGE_REPORT_LIMITS;
  const unique = [...new Set(lines)].map((entry) => clip(entry.replace(/\s+/g, " ").trim(), line));
  return unique.length <= max
    ? unique
    : [...unique.slice(0, max - 1), `And ${unique.length - max + 1} more.`];
}

/** Why the workspace never got as far as a test, and what to do. */
function preparationFailure(record: MergeCheckRecord, error: unknown): string {
  const advice = record.updateTarget
    ? `Put that right where this environment runs, or merge ${record.targetBranch} into the branch yourself and push it.`
    : "Put that right where this environment runs.";
  return `The pull request could not be prepared for merging: ${gitErrorLine(error)}. ${advice}`;
}

/** What stands in the way after the failures were run again. */
function repeatedFailure(record: MergeCheckRecord, items: ChangeTestItem[]): string {
  const known = items.every((item) => record.passOnTarget.includes(item.target));
  return `${items.length === 1 ? "A test fails" : "Tests fail"} each time ${items.length === 1 ? "it runs" : "they run"} on this branch ${known ? "and not on the target branch, so the change causes it" : "and nothing shows that the target branch has the same failure"}: ${nameItems(items, 5)}.`;
}

export class MergeDecisionService {
  readonly lanes = new MergeLanes();
  readonly reports: MergeReports;
  private readonly timers = new Map<string, unknown>();
  private readonly passes = new Set<string>();
  /** Environments whose pass was asked for while one ran. */
  private readonly again = new Set<string>();
  /** The monitored commit each environment's stored result was computed for. */
  private readonly heads = new Map<string, string | null>();
  /** What each running check showed last, so only news is stored. */
  private readonly shown = new Map<string, string>();
  private readonly checks: GitHubChecks;
  private readonly changed = new Map<string, ResourceChange>();
  private changeTimer: unknown;
  private readonly unsubscribe: Array<() => void> = [];
  private stopped = false;
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, delayMs: number) => unknown;
  private readonly cancel: (timer: unknown) => void;

  constructor(private readonly deps: MergeDecisionDependencies) {
    this.reports = new MergeReports(deps.storage);
    this.now = deps.now ?? Date.now;
    this.checks = new GitHubChecks({
      readChecks: (environment, headSha) => deps.readChecks(environment, headSha),
      monitoredChecksPassed: (environmentId, headSha) =>
        deps.monitoredChecksPassed(environmentId, headSha),
      now: this.now,
    });
    this.schedule =
      deps.schedule ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs);
        timer.unref?.();
        return timer;
      });
    this.cancel = deps.cancel ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  /** Follows changes, carries on checks a restart interrupted and fills in stored results. */
  async start(): Promise<void> {
    if (this.stopped || this.unsubscribe.length > 0) return;
    this.unsubscribe.push(
      this.deps.storage.addResourceChangeListener((change) => this.noteChange(change)),
      this.deps.onMonitorChange((environmentId) => {
        this.noteChecks(environmentId);
        const head = this.deps.monitoredHead(environmentId);
        if (this.heads.has(environmentId) && this.heads.get(environmentId) === head) return;
        void this.refresh(environmentId);
      }),
    );
    for (const record of await this.deps.storage.mergeChecks.listMergeChecks()) {
      if (record.status !== "running") continue;
      const heldFor = record.hold ? Date.parse(record.hold.until) - this.now() : 0;
      this.plan(record.environmentId, Math.max(0, heldFor || 0));
    }
    for (const environment of await this.deps.storage.loadEnvironments()) {
      if (this.stopped) return;
      if (!environment.prUrl || environment.prState !== "open") continue;
      // A merge the restart cut off: the next one writes its own report.
      if (hasReport(environment)) await this.dropReport(environment.id, environment.prUrl);
      await this.refresh(environment.id);
    }
  }

  /** Starts nothing more. A running check stays on its record and goes on after the next start. */
  stop(): void {
    this.stopped = true;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    for (const timer of this.timers.values()) this.cancel(timer);
    this.timers.clear();
    this.again.clear();
    this.lanes.stop();
    if (this.changeTimer !== undefined) this.cancel(this.changeTimer);
    this.changeTimer = undefined;
    this.changed.clear();
  }

  /** This machine's "Require checks to pass" setting. */
  async requiresChecks(): Promise<boolean> {
    return (await this.deps.storage.loadConfig()).global.autoMergeRequireChecks !== false;
  }

  /** Whether this commit of the environment's pull request may merge now. */
  async decide(input: MergeDecisionInput): Promise<MergeDecision> {
    if (await this.requiresChecks())
      return (await this.refusedForCheck(input)) ?? { kind: "checks-required" };
    const { storage } = this.deps;
    const stored = await storage.getEnvironment(input.environmentId);
    if (!stored || stored.prUrl?.toLowerCase() !== input.prUrl.toLowerCase())
      return { kind: "refused", reason: "The environment has another pull request now." };
    const newest = storage.mergeChecks.getMergeCheck(stored.id);
    const headBranch =
      input.headBranch ?? (newest?.prUrl === stored.prUrl ? newest?.headBranch : undefined);
    const environment = onBranch(stored, headBranch);
    const evidence = await readPipelineEvidence(storage, environment);
    if (!evidence) return { kind: "ready", report: [NOT_TESTED_REPORT] };
    if (evidence.status !== "passed" && leavesCheckFailing(evidence, input.headSha))
      return { kind: "refused", reason: unrepairedReason(evidence), cause: "failed" };
    if (evidence.status !== "passed")
      return {
        kind: "refused",
        reason: evidence.reason ?? "Its pipeline has not passed.",
        ...(evidence.status === "failed" ? { cause: "failed" as const } : {}),
      };

    const targetBranch =
      input.baseRef ??
      environment.prBaseBranch ??
      defaultPrTargetBranch(await storage.getRepositoryConfig(environment.projectId));
    /** Kept with the check only when the record names another one. */
    const ownBranch = environment.branch === stored.branch ? undefined : environment.branch;
    let check = this.checkFor(environment, evidence);
    const begin = (reason: string, updateTarget = false): MergeDecision => {
      this.begin(environment, evidence, check, {
        ...input,
        targetBranch,
        updateTarget,
        headBranch: ownBranch,
      });
      return { kind: "testing", reason };
    };
    if (check?.status === "running") {
      const itsCommit = check.headSha === input.headSha || check.mergedFrom === input.headSha;
      if (check.hold && !itsCommit)
        return begin("The pull request has commits the pipeline did not test.");
      this.adopt(check, input.origin, ownBranch);
      if (check.headSha === input.headSha && canBeSpared(check)) {
        const { state } = await this.checks.read(environment, input.headSha);
        if (state === "passed") {
          await this.pass(environment.id, true);
          check = this.checkFor(environment, evidence);
        }
      }
      if (check?.status === "running")
        return check.hold
          ? {
              kind: "refused",
              reason: `${check.hold.reason} It is tried again by itself.`,
              cause: "held",
            }
          : { kind: "testing", reason: runningReason(check) };
    }
    if (check?.mergedFrom === input.headSha && check.headSha !== input.headSha) {
      let tip: string;
      try {
        tip = await this.deps.workspace.fetch(environment, environment.branch);
      } catch (error) {
        this.logCompareFailure(environment.id, error);
        return { kind: "refused", reason: "The pull request's branch could not be read." };
      }
      if (tip !== input.headSha)
        return {
          kind: "testing",
          reason: "The latest target branch was merged in. GitHub does not show that commit yet.",
        };
      // Someone took that merge back, so the check says nothing about this commit.
      check = undefined;
    }
    // The branch went back to the commit the pipeline itself tested.
    if (check && check.headSha !== input.headSha && evidence.headSha === input.headSha)
      check = undefined;
    const checked = check?.headSha === input.headSha ? check : undefined;
    /** Why this commit still needs a test, unless GitHub's checks stand in for it. */
    let owed: string | undefined;
    if (checked && checked.outcome !== "passed") {
      const reason = checked.reason ?? "The affected tests did not pass.";
      const since = this.now() - Date.parse(checked.finishedAt ?? "");
      const retry =
        checked.outcome === "blocked"
          ? since >= BLOCKED_PAUSE_MS || !sameRequest(checked.origin, input.origin)
          : checked.outcome === "conflict" && since >= MERGE_CHECK_RESTART_MS;
      if (!retry)
        return {
          kind: "refused",
          reason,
          ...(checked.outcome === "failed" ? { cause: "failed" as const } : {}),
        };
      owed = "The affected tests start again.";
      if (checked.updateTarget || checked.outcome === "conflict") return begin(owed, true);
    } else if (checked?.spared || (check?.headSha ?? evidence.headSha) !== input.headSha) {
      owed = "The pull request has commits the pipeline did not test.";
    } else if (!checked && unrepairedChecks(evidence.tests).length > 0)
      // The build asked Fix as often as it may, so the same commit fails again.
      return { kind: "refused", reason: unrepairedReason(evidence), cause: "failed" };
    else if (!checked && evidence.tests && blockingChangeTestFailures(evidence.tests).length > 0)
      return begin("A failed test runs again on its own, to see whether the change causes it.");
    if (owed) {
      // Asked again each time: a check can have started anew since the last answer.
      const spared =
        (checked?.spared || checksCanSpare(check, evidence)) &&
        (await this.checks.read(environment, input.headSha)).state === "passed";
      if (!spared) return begin(owed);
    }

    const tests = check?.tests ?? evidence.tests;
    const ready = (...first: string[]): MergeDecision => ({
      kind: "ready",
      report: boundedReport([
        ...first,
        ...(owed ? [SPARED_REPORT] : []),
        ...mergeReport(tests, checked),
      ]),
    });
    if (isProjectHomeEnvironment(environment) || environment.branch === targetBranch)
      return ready();
    /** This request already had this target branch brought in and tested. */
    const hadRound = async (): Promise<boolean> => {
      const round = roundFor(this.roundsOf(environment), input.origin, targetBranch);
      return (
        round !== undefined &&
        (round.headSha === input.headSha ||
          (await this.deps.workspace.contains(environment, input.headSha, round.headSha)))
      );
    };
    // Only a finished comparison lets it merge as it is. Otherwise the target
    // branch is merged in, which answers the same question by testing.
    let changes: TargetChanges;
    try {
      const { workspace } = this.deps;
      await workspace.ensureCommit(environment, input.headSha);
      const targetRef = await workspace.fetch(environment, targetBranch);
      if (await workspace.contains(environment, input.headSha, targetRef)) return ready();
      if (await hadRound()) return ready(TARGET_MOVED_REPORT);
      changes = await this.deps.targetChanges(environment, {
        headRef: input.headSha,
        targetRef,
        tests: (tests?.items ?? []).filter((item) => item.kind === "file").map((i) => i.target),
      });
    } catch (error) {
      this.logCompareFailure(environment.id, error);
      if (await hadRound()) return ready(TARGET_UNREAD_REPORT);
      return begin(
        "The latest target branch could not be compared with this change. It is merged in and the affected tests run again.",
        true,
      );
    }
    const relevant = relevantTargetChange(
      changes,
      (tests?.items ?? [])
        .filter((item) => item.kind === "command")
        .flatMap((item) => [item.target, ...(item.otherForms ?? [])]),
    );
    if (relevant)
      return begin(`${relevant} It is merged in and the affected tests run again.`, true);
    if (changes.incomplete)
      return begin(
        "The comparison with the target branch did not finish. It is merged in and the affected tests run again.",
        true,
      );
    return ready();
  }

  /**
   * GitHub need not run a check the build left failing, so its own checks do not
   * stop Auto-merge there. A person or a coordinator who asks for the merge
   * themselves is shown it and decides.
   */
  private async refusedForCheck(input: MergeDecisionInput): Promise<MergeDecision | undefined> {
    if (input.origin.kind !== "auto-merge") return undefined;
    const { storage } = this.deps;
    const environment = await storage.getEnvironment(input.environmentId);
    if (!environment || environment.prUrl?.toLowerCase() !== input.prUrl.toLowerCase())
      return undefined;
    const evidence = await readPipelineEvidence(storage, onBranch(environment, input.headBranch));
    if (!evidence || !leavesCheckFailing(evidence, input.headSha)) return undefined;
    return { kind: "refused", reason: unrepairedReason(evidence), cause: "failed" };
  }

  /** The rounds with the target branch this pull request had, whichever results they followed. */
  private roundsOf(environment: Environment): MergeCheckRecord["targetRounds"] {
    const check = this.deps.storage.mergeChecks.getMergeCheck(environment.id);
    return check?.prUrl === environment.prUrl ? check?.targetRounds : undefined;
  }

  private logCompareFailure(environmentId: string, error: unknown): void {
    log.warn("merge-check.compare-failed", { environmentId, error: formatLogError(error) });
  }

  /** The newest merge attempt is the one a running check works for. */
  private adopt(
    check: MergeCheckRecord,
    origin: MergeOrigin,
    headBranch: string | undefined,
  ): void {
    // One that began without the branch waits for a checkout that is right already.
    const branch = headBranch ?? check.headBranch;
    if (isDeepStrictEqual(check.origin, origin) && branch === check.headBranch) return;
    const adopted = { ...check, origin, ...(branch ? { headBranch: branch } : {}) };
    // It joins while the target branch already came in, so this is its round too.
    if (
      !check.updateTarget &&
      check.targetRounds?.some(
        (round) => round.headSha === check.headSha && round.targetBranch === check.targetBranch,
      )
    )
      noteRound(adopted, origin, check.headSha);
    // Not `save`: a wait counts from the check's own last step.
    this.deps.storage.mergeChecks.saveMergeCheck(adopted);
  }

  /** The newest check, while it continues this evidence for this pull request. */
  private checkFor(
    environment: Environment,
    evidence: PipelineEvidence,
  ): MergeCheckRecord | undefined {
    const check = this.deps.storage.mergeChecks.getMergeCheck(environment.id);
    return check &&
      check.prUrl === environment.prUrl &&
      check.basis === evidence.basis &&
      check.evidence === evidence.fingerprint
      ? check
      : undefined;
  }

  private begin(
    environment: Environment,
    evidence: PipelineEvidence,
    previous: MergeCheckRecord | undefined,
    input: {
      headSha: string;
      headBranch: string | undefined;
      targetBranch: string;
      updateTarget: boolean;
      origin: MergeOrigin;
    },
  ): void {
    const known = previous?.tests ?? evidence.tests;
    const ticketChecks = previous?.tests ? previous.ticketChecks : evidence.ticketChecks;
    // Judged by the rules for required checks, whichever the workflow began with.
    const tests: ChangeTestState = {
      ...(known ? structuredClone(known) : newChangeTestState()),
      rules: "required",
      status: "listed",
      attempts: 0,
    };
    delete tests.repair;
    delete tests.listProblem;
    delete tests.handovers;
    // Checked for the commit they were made at, and nobody looked at this one.
    delete tests.cannotRunHere;
    // The Fix an entry had was about what it still lacks, not about a new result.
    for (const item of tests.items) if (!item.gap) forgetFixAsked(item);
    const at = new Date(this.now()).toISOString();
    const targetRounds = this.roundsOf(environment);
    const record: MergeCheckRecord = {
      version: MERGE_CHECK_VERSION,
      id: randomUUID(),
      environmentId: environment.id,
      projectId: environment.projectId,
      prUrl: environment.prUrl!,
      targetBranch: input.targetBranch,
      ...(input.headBranch ? { headBranch: input.headBranch } : {}),
      basis: evidence.basis,
      evidence: evidence.fingerprint,
      origin: input.origin,
      status: "running",
      headSha: input.headSha,
      updateTarget: input.updateTarget,
      ...(targetRounds ? { targetRounds } : {}),
      ...(checksCanSpare(previous, evidence) ? { checksCanSpare: true as const } : {}),
      round: (previous?.round ?? 0) + 1,
      tests,
      withoutList: evidence.withoutList,
      ...(ticketChecks ? { ticketChecks } : {}),
      knownGaps: tests.items.flatMap((item) => (item.gap ? [item.id] : [])),
      settled: [],
      passOnTarget: [],
      errors: 0,
      startedAt: at,
      updatedAt: at,
    };
    // Two merge attempts at once share the check the first one started.
    if (!this.deps.storage.mergeChecks.createMergeCheck(record)) return;
    log.info("merge-check.started", {
      environmentId: environment.id,
      checkId: record.id,
      updateTarget: input.updateTarget,
    });
    void this.refresh(environment.id);
    this.plan(environment.id, 0);
  }

  // --- The running check -----------------------------------------------------

  private plan(environmentId: string, delayMs: number, checksOnly = false): void {
    if (this.stopped) return;
    const known = this.timers.get(environmentId);
    if (known !== undefined) this.cancel(known);
    this.timers.set(
      environmentId,
      this.schedule(() => {
        this.timers.delete(environmentId);
        void this.pass(environmentId, checksOnly);
      }, delayMs),
    );
  }

  /**
   * One pass of an environment's check. Never rejects. With `checksOnly` it
   * only looks whether GitHub's checks end it, and moves nothing else on.
   */
  async pass(environmentId: string, checksOnly = false): Promise<void> {
    if (this.stopped) return;
    if (this.passes.has(environmentId)) {
      this.again.add(environmentId);
      return;
    }
    this.passes.add(environmentId);
    let next: number | null = null;
    let id: string | undefined;
    try {
      const record = this.deps.storage.mergeChecks.getMergeCheck(environmentId);
      id = record?.id;
      if (record?.status === "running") next = await this.advance(record, checksOnly);
    } catch (error) {
      log.warn("merge-check.pass-failed", { environmentId, error: formatLogError(error) });
      next = MERGE_CHECK_RETRY_MS;
    } finally {
      this.passes.delete(environmentId);
    }
    if (this.again.delete(environmentId) || next === null) {
      // A check that took this one's place found this pass in its way.
      const stored = this.stored(environmentId);
      if (stored?.status === "running" && stored.id !== id) next = 0;
    }
    if (next !== null) this.plan(environmentId, next);
  }

  private stored(environmentId: string): MergeCheckRecord | null {
    try {
      return this.deps.storage.mergeChecks.getMergeCheck(environmentId);
    } catch (error) {
      log.warn("merge-check.pass-failed", { environmentId, error: formatLogError(error) });
      return null;
    }
  }

  /** Moves a check on. Resolves to the delay before its next pass, or null once it ended. */
  private async advance(record: MergeCheckRecord, checksOnly = false): Promise<number | null> {
    // Until the workspace is at the commit to test, no failure is about a test.
    let preparing = false;
    try {
      const stored = await this.deps.storage.getEnvironment(record.environmentId);
      if (!stored || stored.deletionRequestedAt) {
        this.deps.storage.mergeChecks.deleteMergeCheck(record.environmentId, record.id);
        return null;
      }
      const environment = onBranch(stored, record.headBranch);
      if (environment.prUrl !== record.prUrl || environment.prState !== "open")
        throw new MergeRequestEnded("The pull request is no longer open.");
      if (canBeSpared(record)) {
        const reading = await this.checks.follow(environment, record.headSha);
        if (reading.state === "passed" && (await this.stopRun(record))) {
          record.spared = true;
          return await this.finish(record, "passed");
        }
        if (reading.state === "unsettled" && !runInProgress(record) && !record.hold) {
          await this.waitFor(
            record,
            "GitHub's checks passed only just now, and another one may still follow. The affected tests run only if one does.",
          );
          return reading.waitMs;
        }
      }
      if (checksOnly)
        return record.hold
          ? Math.max(0, Date.parse(record.hold.until) - this.now())
          : MERGE_CHECK_POLL_MS;
      const wasRunning = runInProgress(record);
      if (!wasRunning) {
        preparing = true;
        if (record.hold) await this.requireWantedAfterHold(record, environment);
        if (await this.deps.workspaceBusy(environment.id)) {
          if (!record.hold && this.now() - Date.parse(record.updatedAt) < MERGE_CHECK_MAX_WAIT_MS) {
            await this.waitFor(
              record,
              "An agent is working in the environment. The affected tests start once it is done.",
            );
            return MERGE_CHECK_RETRY_MS;
          }
          return await this.hold(
            record,
            "The pull request could not be prepared for merging, because an agent kept working in the environment. Wait until it is done, or stop it.",
          );
        }
        delete record.waitsFor;
        if (!record.updateTarget) {
          await this.deps.workspace.checkoutHead(environment, record.headSha);
        } else if (!(await this.integrateTarget(record, environment))) {
          return await this.finish(
            record,
            "conflict",
            `The latest ${record.targetBranch} conflicts with this pull request. Resolve the conflicts first.`,
          );
        }
        preparing = false;
      }
      const advanced = await advanceChangeTests(this.subject(record), this.io(record));
      if ((wasRunning || advanced.kind === "settled") && !runInProgress(record))
        await this.confirmResults(record, environment);
      if (runInProgress(record)) noteRun(record);
      record.errors = 0;
      if (wasRunning && !runInProgress(record)) {
        const produced = gaveResults(record);
        if (produced) {
          record.produced = true;
          delete record.holds;
        }
        if (advanced.kind === "settled" && !produced && requeueAfterDeadRunner(record))
          return await this.hold(
            record,
            `The affected tests could not run: ${errorLine(record.validationRun?.error ?? "the test runner stopped")}`,
          );
      }
      delete record.hold;
      if (advanced.kind === "waiting") {
        this.save(record);
        if (this.shown.get(environment.id) !== shownBy(record)) await this.refresh(environment.id);
        return MERGE_CHECK_POLL_MS;
      }
      if (advanced.kind === "list-problem")
        return await this.finish(
          record,
          "failed",
          `The affected tests could not run: ${advanced.problem}`,
        );
      if (advanced.kind === "no-capacity")
        return await this.hold(record, advanced.reason, {
          until: Date.parse(advanced.retryAt),
          // Without a run that just ended this is the stop it already waits for.
          again: !wasRunning,
        });
      return await this.settleFailures(record, advanced.kind === "failures");
    } catch (error) {
      if (error instanceof MergeCheckReplaced) return null;
      if (error instanceof MergeRequestEnded) return this.finish(record, "blocked", error.message);
      if (error instanceof MergeWorkspaceError) return this.hold(record, error.message);
      record.errors += 1;
      log.warn("merge-check.pass-failed", {
        environmentId: record.environmentId,
        checkId: record.id,
        error: formatLogError(error),
      });
      if (record.errors >= MERGE_CHECK_MAX_ERRORS)
        return this.hold(
          record,
          preparing
            ? preparationFailure(record, error)
            : `The affected tests could not run: ${errorLine(error)}`,
        );
      this.save(record);
      return MERGE_CHECK_RETRY_MS;
    }
  }

  /**
   * Merges the target branch into the pull request and moves the check to the
   * new commit. False when the two conflict. Every write follows a look at
   * whether the merge is still wanted, because hours can have passed.
   */
  private async integrateTarget(
    record: MergeCheckRecord,
    environment: Environment,
  ): Promise<boolean> {
    await this.requireWanted(record, environment);
    const pull = await this.deps.readPullRequest(environment);
    if (!pull) throw new Error("GitHub gave no answer about the pull request.");
    if (pull.url.toLowerCase() !== record.prUrl.toLowerCase() || pull.state !== "open")
      throw new MergeRequestEnded("The pull request is no longer open.");
    if (pull.baseBranch !== record.targetBranch)
      throw new MergeRequestEnded("The pull request merges into another branch now.");
    if (pull.headSha && pull.headSha !== record.headSha && pull.headSha !== record.createdMerge)
      throw new MergeRequestEnded("The pull request has a new commit.");
    const { workspace } = this.deps;
    const merged = await workspace.mergeTarget(environment, {
      headSha: record.headSha,
      targetSha: await workspace.fetch(environment, record.targetBranch),
      targetBranch: record.targetBranch,
      ...(record.createdMerge ? { createdMerge: record.createdMerge } : {}),
      beforePush: async (sha) => {
        record.createdMerge = sha;
        if (!this.save(record)) {
          await workspace.undoMerge(environment, sha, record.headSha);
          throw new MergeCheckReplaced();
        }
        await this.requireWanted(record, environment);
      },
    });
    if (merged === null) return false;
    if (merged !== record.headSha) {
      record.mergedFrom = record.headSha;
      record.headSha = merged;
    }
    delete record.createdMerge;
    record.updateTarget = false;
    // The newest attempt may have taken the check over while Git worked.
    noteRound(record, this.originOf(record), record.headSha);
    this.save(record);
    return true;
  }

  /** The newest attempt's, which may have taken the check over meanwhile. */
  private originOf(record: MergeCheckRecord): MergeOrigin {
    const stored = this.deps.storage.mergeChecks.getMergeCheck(record.environmentId);
    return stored?.id === record.id ? stored.origin : record.origin;
  }

  /**
   * Ends the run GitHub's checks made needless, with every process it started,
   * and keeps what had failed until then for the merge report. False while the
   * end is not certain: the check then follows its run as before.
   */
  private async stopRun(record: MergeCheckRecord): Promise<boolean> {
    if (!runInProgress(record)) {
      noteUnexplained(record);
      return true;
    }
    try {
      const run = await this.deps.invoke<unknown>("cancel_review_validation", {
        environmentId: record.environmentId,
        run: record.validationRun,
      });
      if (!isReviewValidationRun(run) || run.status === "planned" || run.status === "running")
        return false;
      noteUnexplained(record, run);
      forgetChangeTestRun(this.subject(record), run);
      return true;
    } catch (error) {
      log.warn("merge-check.pass-failed", {
        environmentId: record.environmentId,
        checkId: record.id,
        error: formatLogError(error),
      });
      return false;
    }
  }

  /** The monitor saw every check pass: a check that waits hears it now, not at its next try. */
  private noteChecks(environmentId: string): void {
    const record = this.stored(environmentId);
    if (
      record?.status === "running" &&
      canBeSpared(record) &&
      this.deps.monitoredChecksPassed(environmentId, record.headSha)
    )
      this.plan(environmentId, 0, true);
  }

  /** Says what the check waits for, without counting it as a step of its own. */
  private async waitFor(record: MergeCheckRecord, reason: string): Promise<void> {
    if (record.waitsFor === reason) return;
    record.waitsFor = reason;
    // Not `save`: a wait counts from the check's own last step.
    this.takeOverJoined(record);
    this.deps.storage.mergeChecks.saveMergeCheck(record);
    await this.refresh(record.environmentId);
  }

  private async requireWanted(record: MergeCheckRecord, environment: Environment): Promise<void> {
    const withdrawn = await withdrawnRequest(
      this.deps.storage,
      this.originOf(record),
      environment,
      this.now(),
    );
    if (withdrawn) throw new MergeRequestEnded(withdrawn);
  }

  /** A hold does not go on for a commit or a request that is gone. */
  private async requireWantedAfterHold(
    record: MergeCheckRecord,
    environment: Environment,
  ): Promise<void> {
    if (movedOn(record, this.deps.monitoredHead(environment.id)))
      throw new MergeRequestEnded("The pull request has a new commit.");
    // Another machine's request lapses only where a write needs it.
    if (record.origin.kind !== "remote-coordinator") await this.requireWanted(record, environment);
  }

  /**
   * Results count only for the exact commit. When the workspace changed under
   * the run, everything it said about this commit runs again.
   */
  private async confirmResults(record: MergeCheckRecord, environment: Environment): Promise<void> {
    try {
      await this.deps.workspace.assertAt(environment, record.headSha);
    } catch (error) {
      if (error instanceof MergeWorkspaceError && record.tests) {
        for (const item of record.tests.items) {
          if (item.headRef !== record.headSha && item.status !== "unfinished") continue;
          item.status = "pending";
          item.rerunReason = "The workspace changed while it ran.";
          delete item.coveredBy;
          delete item.gap;
        }
        record.tests.attempts = 0;
        delete record.produced;
        record.settled = [];
        record.passOnTarget = [];
        delete record.aloneId;
      }
      throw error;
    }
  }

  /**
   * Waits for whatever is in the way, longer each time, and says so. A machine
   * without room names the time of the next try itself; reading the same stop
   * `again` before that is no further hold.
   */
  private async hold(
    record: MergeCheckRecord,
    reason: string,
    retry?: { until: number; again: boolean },
  ): Promise<number | null> {
    const count = retry?.again ? Math.max(1, record.holds ?? 0) : (record.holds ?? 0) + 1;
    record.holds = count;
    const delay = retry
      ? Math.max(0, retry.until - this.now())
      : Math.min(MERGE_CHECK_HOLD_MS * 2 ** (count - 1), MERGE_CHECK_MAX_HOLD_MS);
    record.hold = {
      reason: clip(reason, PR_PIPELINE_REASON_MAX),
      count,
      until: new Date(this.now() + delay).toISOString(),
    };
    record.errors = 0;
    delete record.waitsFor;
    if (!this.save(record)) return null;
    log.info("merge-check.held", {
      environmentId: record.environmentId,
      checkId: record.id,
      holds: count,
    });
    await this.refresh(record.environmentId);
    return delay;
  }

  /**
   * Settles what failed with evidence: each failure runs once more alone. One
   * that then passes is unreliable and only reported; one that fails again
   * holds the merge, unless the target branch fails it too. What only lacks a
   * pass is a test gap, which holds nothing. Others can still wait for the
   * machine meanwhile (`waiting`): the rerun leaves them alone, and a check
   * without a failure left goes on with them before it can pass.
   */
  private async settleFailures(record: MergeCheckRecord, waiting = false): Promise<number | null> {
    const tests = record.tests!;
    const alone = tests.items.find((item) => item.id === record.aloneId);
    // It has not run yet, so it says nothing.
    if (alone?.status === "pending") {
      this.save(record);
      return MERGE_CHECK_POLL_MS;
    }
    delete record.aloneId;
    if (alone) {
      const others = blockingChangeTestFailures(tests).some(
        (item) => item.id !== alone.id && item.runId === alone.runId,
      );
      const standing = alone.status !== "passed" && !isPreExistingChangeTestFailure(alone);
      if (standing && alone.status === "failed" && !ranNoTests(alone)) {
        if (record.passOnTarget.includes(alone.target)) alone.verdict = "related";
        record.settled.push({ target: alone.target, result: "repeats" });
        return this.finish(record, "failed", repeatedFailure(record, [alone]));
      }
      if (alone.status === "passed" && !others)
        record.settled.push({ target: alone.target, result: "unreliable" });
      else if (standing)
        return this.finish(
          record,
          "failed",
          `A failed test gave no result when it ran again alone: ${nameItems([alone])}.`,
        );
    }
    recordMergeGaps(record);
    const open = blockingChangeTestFailures(tests);
    if (open.length === 0 && (waiting || runnableItems(tests).length > 0)) {
      this.save(record);
      return 0;
    }
    if (open.length === 0) {
      const owed = openChangeTests(tests);
      return owed.length === 0
        ? this.finish(record, "passed")
        : this.finish(
            record,
            "failed",
            `The change broke tests that gave no result afterwards: ${nameItems(owed, 5)}.`,
          );
    }
    const [next] = open;
    next!.status = "pending";
    next!.rerunReason = "It failed, so it ran again alone to see whether the failure repeats.";
    delete next!.coveredBy;
    tests.attempts = 0;
    record.aloneId = next!.id;
    this.save(record);
    return 0;
  }

  private async finish(
    record: MergeCheckRecord,
    outcome: MergeCheckOutcome,
    reason?: string,
  ): Promise<null> {
    record.status = "finished";
    record.outcome = outcome;
    if (reason) record.reason = clip(reason, PR_PIPELINE_REASON_MAX);
    else delete record.reason;
    if (record.tests) record.tests.status = "finished";
    record.finishedAt = new Date(this.now()).toISOString();
    delete record.hold;
    delete record.waitsFor;
    const { createdMerge } = record;
    delete record.createdMerge;
    const saved = this.save(record);
    if (createdMerge) await this.takeBackMerge(record, createdMerge);
    if (!saved) return null;
    log.info("merge-check.finished", {
      environmentId: record.environmentId,
      checkId: record.id,
      outcome,
      spared: record.spared === true,
    });
    await this.refresh(record.environmentId);
    this.deps.onCheckEnded?.(record.environmentId);
    return null;
  }

  /** Leaves no unpushed merge behind, which the next check would stop at. */
  private async takeBackMerge(record: MergeCheckRecord, merged: string): Promise<void> {
    try {
      const environment = await this.deps.storage.getEnvironment(record.environmentId);
      if (environment)
        await this.deps.workspace.undoMerge(
          onBranch(environment, record.headBranch),
          merged,
          record.headSha,
        );
    } catch (error) {
      log.warn("merge-check.pass-failed", {
        environmentId: record.environmentId,
        checkId: record.id,
        error: formatLogError(error),
      });
    }
  }

  /**
   * Takes over what a merge attempt that joined meanwhile stored on the check.
   * Every write of a pass's own copy needs it, or that request is lost.
   */
  private takeOverJoined(record: MergeCheckRecord): void {
    const stored = this.deps.storage.mergeChecks.getMergeCheck(record.environmentId);
    if (stored?.id !== record.id) return;
    record.origin = stored.origin;
    if (stored.headBranch) record.headBranch = stored.headBranch;
    if (stored.targetRounds)
      record.targetRounds = mergeRounds(stored.targetRounds, record.targetRounds);
  }

  /** False when another check replaced this one, or its environment is gone. */
  private save(record: MergeCheckRecord): boolean {
    record.updatedAt = new Date(this.now()).toISOString();
    this.takeOverJoined(record);
    return this.deps.storage.mergeChecks.saveMergeCheck(record);
  }

  private subject(record: MergeCheckRecord): ChangeTestSubject {
    return {
      environmentId: record.environmentId,
      round: record.round,
      withoutList: record.withoutList,
      asksForList: false,
      fixFollows: false,
      get only() {
        return record.aloneId;
      },
      ...(record.ticketChecks ? { ticketChecks: record.ticketChecks } : {}),
      get tests() {
        return record.tests;
      },
      set tests(tests) {
        record.tests = tests ?? newChangeTestState("required");
      },
      get run() {
        return record.validationRun;
      },
      set run(run) {
        if (run) record.validationRun = run;
        else delete record.validationRun;
      },
      get resultPackage() {
        return record.resultPackage;
      },
      set resultPackage(reference) {
        if (reference) record.resultPackage = reference;
        else delete record.resultPackage;
      },
      archiveRun: () => {
        delete record.validationRun;
      },
      save: async () => {
        if (!this.save(record)) throw new MergeCheckReplaced();
      },
      targetBranch: async () => record.targetBranch,
      limitations: async () => ["These are the tests that ran again before a merge."],
    };
  }

  private io(record: MergeCheckRecord): ChangeTestRunIo {
    return {
      invoke: async <T>(command: string, args: Record<string, unknown>): Promise<T> => {
        const answer = await this.deps.invoke<T>(command, args);
        if (command === "get_review_validation_tests") notePassOnTarget(record, answer);
        return answer;
      },
      environment: () => this.deps.storage.getEnvironment(record.environmentId),
      writeArtifact: this.deps.writeArtifact,
      log,
      now: () => this.now(),
      logFields: { checkId: record.id },
    };
  }

  // --- The stored result -----------------------------------------------------

  private noteChange(change: ResourceChange): void {
    if (this.stopped || change.deleted) return;
    if (change.resource !== "build-pipeline" && change.resource !== "multi-review") return;
    // A working pipeline saves often: one read per burst is enough.
    this.changed.set(`${change.resource}:${change.id}`, change);
    this.changeTimer ??= this.schedule(() => {
      this.changeTimer = undefined;
      const changes = [...this.changed.values()];
      this.changed.clear();
      void this.refreshWorkflows(changes);
    }, REFRESH_DEBOUNCE_MS);
  }

  private async dropReport(environmentId: string, prUrl: string): Promise<void> {
    await this.reports.drop(environmentId, prUrl).catch((error: unknown) => {
      log.warn("merge-check.result-failed", { environmentId, error: formatLogError(error) });
    });
  }

  private async refreshWorkflows(changes: ResourceChange[]): Promise<void> {
    const environments = new Set<string>();
    for (const { resource, id } of changes) {
      const record = await (
        resource === "build-pipeline"
          ? this.deps.storage.getBuildPipeline(id)
          : this.deps.storage.getMultiReviewWorkflow(id)
      ).catch(() => null);
      if (record?.environmentId) environments.add(record.environmentId);
    }
    for (const environmentId of environments) await this.refresh(environmentId);
  }

  /**
   * Stores how the environment's pull request was tested, which the "ready to
   * merge" sign, Auto-merge and coordinators read. Never rejects.
   */
  async refresh(environmentId: string): Promise<void> {
    if (this.stopped) return;
    try {
      const environment = await this.deps.storage.getEnvironment(environmentId);
      const prUrl = environment?.prUrl;
      if (!environment || !prUrl || environment.prState !== "open") return;
      const head = this.deps.monitoredHead(environmentId);
      const before = this.heads.get(environmentId);
      this.heads.set(environmentId, head);
      if (before && head && before !== head && hasReport(environment))
        await this.reports.drop(environmentId, prUrl);
      if (this.heads.size > 5_000) this.heads.delete(this.heads.keys().next().value!);
      // A new commit ends a hold at once instead of at its next try. Only a
      // change says so: the monitor can still show the commit before.
      if (before !== undefined && before !== head) {
        const held = this.deps.storage.mergeChecks.getMergeCheck(environmentId);
        if (held?.status === "running" && held.hold && movedOn(held, head))
          this.plan(environmentId, 0);
      }
      const evidence = await readPipelineEvidence(this.deps.storage, environment);
      const check = evidence ? this.checkFor(environment, evidence) : undefined;
      const result = evidence ? pipelineResult(prUrl, evidence, check, head) : null;
      if (check?.status === "running") this.shown.set(environmentId, shownBy(check));
      else this.shown.delete(environmentId);
      if (isDeepStrictEqual(environment.prPipelineResult ?? null, result)) return;
      await this.deps.storage.updateEnvironment(
        environmentId,
        { prPipelineResult: result },
        (current) => current.prUrl === prUrl,
      );
    } catch (error) {
      log.warn("merge-check.result-failed", { environmentId, error: formatLogError(error) });
    }
  }
}

/** Whether the pull request shows a commit this check is not about. */
const movedOn = (record: MergeCheckRecord, head: string | null): boolean =>
  head !== null &&
  head !== record.headSha &&
  head !== record.mergedFrom &&
  head !== record.createdMerge;

/** The same request asked again; a remote one also says when it asked. */
const sameRequest = (left: MergeOrigin, right: MergeOrigin): boolean =>
  left.kind === "remote-coordinator"
    ? right.kind === left.kind && right.request === left.request
    : isDeepStrictEqual(left, right);

/**
 * Whether GitHub's passed checks can end this check. Not while it is there for
 * the target branch's changes or for a failure, which those checks say nothing about.
 */
const canBeSpared = (record: MergeCheckRecord): boolean =>
  !record.updateTarget && record.checksCanSpare === true;

/**
 * Whether GitHub's passed checks can stand in for the tests of commits newer than
 * these results. They add to a pass for a known earlier commit. Without one, or
 * with a failure nobody explained, only the tests themselves answer.
 */
function checksCanSpare(
  previous: MergeCheckRecord | undefined,
  evidence: PipelineEvidence,
): boolean {
  const tests = previous?.tests ?? evidence.tests;
  if (tests && blockingChangeTestFailures(tests).length > 0) return false;
  if (!previous) return evidence.headSha !== undefined;
  if (previous.outcome === "passed") return previous.unexplained === undefined;
  // It did not get to settle the failure it ran again alone.
  return previous.checksCanSpare === true && previous.aloneId === undefined;
}

/**
 * Keeps what failed in a check that GitHub's checks end. An entry gets its result
 * only when its run ends, and one that runs again alone waits for a new one, so
 * neither says that it failed. A command can run several files, and which of
 * them failed is not known yet.
 */
function noteUnexplained(record: MergeCheckRecord, run?: ReviewValidationRun): void {
  const items = record.tests?.items ?? [];
  const results = run?.results ?? [];
  const mine = run ? items.filter((item) => item.runId === run.id && !item.coveredBy) : [];
  const groups: string[][] = [];
  const alone = items.find((item) => item.id === record.aloneId);
  const again = mine.find((item) => item.id === record.aloneId)?.commandId;
  if (alone) {
    if (results.some((result) => result.id === again && result.status === "passed"))
      record.settled.push({ target: alone.target, result: "unreliable" });
    else groups.push([alone.target]);
  }
  for (const result of results) {
    if (result.status !== "failed" || result.id === again) continue;
    const targets = mine.filter((item) => item.commandId === result.id).map((item) => item.target);
    groups.push(targets.length > 0 ? targets : [result.command]);
  }
  delete record.aloneId;
  if (groups.length > 0) record.unexplained = groups;
}

/** One failed command's targets, short enough to leave room for what is said of them. */
function nameTargets(targets: readonly string[]): string {
  const names = targets.slice(0, 3).map((target) => `\`${target}\``);
  const rest = targets.length - names.length;
  return `${targets.length > 1 ? "At least one of " : ""}${names.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** Remembers the run in progress as one of this check's own. */
function noteRun(record: MergeCheckRecord): void {
  const { id } = record.validationRun!;
  if (!record.runIds?.includes(id)) record.runIds = [...(record.runIds ?? []), id];
}

/** What a running check shows, as one comparable value. */
const shownBy = (record: MergeCheckRecord): string => JSON.stringify(runningResult(record));

const runInProgress = (record: MergeCheckRecord): boolean => {
  const run = record.validationRun;
  return (
    run !== undefined &&
    record.tests?.runs.some((entry) => entry.runId === run.id && !entry.completedAt) === true
  );
};

/** Whether the newest run gave any command a result. */
const gaveResults = (record: MergeCheckRecord): boolean =>
  record.validationRun?.results.some(
    (result) => result.status === "passed" || result.status === "failed",
  ) === true;

/**
 * Queues the tests again after the runner itself ended before any result. That
 * says nothing about the tests, so it is no gap of theirs. False when some
 * other run of this check gave results: then the ones that stop it are gaps.
 */
function requeueAfterDeadRunner(record: MergeCheckRecord): boolean {
  const { tests, validationRun: run } = record;
  if (!tests || run?.status !== "failed" || (record.produced && !record.aloneId)) return false;
  for (const item of tests.items) {
    if (item.runId !== run.id || item.status !== "unfinished") continue;
    item.status = "pending";
    item.rerunReason = "The test runner stopped before it gave a result.";
    delete item.coveredBy;
    delete item.gap;
    delete item.machineProblem;
    delete item.machineRetried;
  }
  tests.attempts = 0;
  return true;
}

/** A command that exits without running a test shows no failure either. */
const ranNoTests = (item: ChangeTestItem): boolean => /^Ran no tests\b/.test(item.detail ?? "");

/**
 * Records what lacks a pass without a new failure as a test gap: no agent takes
 * part here, so nothing else can settle it. So is a failure this machine
 * explains. A failure that was a gap already stays one, unless the evidence now
 * places it with the change.
 */
function recordMergeGaps(record: MergeCheckRecord): void {
  recordKnownMachineGaps(record.tests!);
  for (const item of openChangeTests(record.tests!)) {
    if (item.status === "pending" || needsChangeTestPass(item)) continue;
    if (
      item.status !== "failed" ||
      item.machineProblem !== undefined ||
      ranNoTests(item) ||
      record.knownGaps.includes(item.id)
    )
      recordGap(item);
  }
}

/** Notes the failing files the target branch passes, from one command's report. */
function notePassOnTarget(record: MergeCheckRecord, answer: unknown): void {
  const verdicts = (answer as ReviewValidationTestReport | undefined)?.verdicts ?? [];
  for (const { file, outcome, reasons } of verdicts) {
    if (outcome !== "failed" || !file || !reasons.includes("passed-on-merge-base")) continue;
    const target = record.tests?.items.find((item) => item.target === file)?.target;
    if (target && !record.passOnTarget.includes(target)) record.passOnTarget.push(target);
  }
}

/** What the merge leaves open: gaps, unreliable tests and failures the target branch has too. */
export function mergeReport(
  tests: ChangeTestState | undefined,
  check: Pick<MergeCheckRecord, "settled" | "spared" | "unexplained"> | undefined,
): string[] {
  const unreliable = (check?.settled ?? []).filter((entry) => entry.result === "unreliable");
  // One that is a gap as well is named with the gaps.
  const existing = (tests?.items ?? []).filter(
    (item) => !item.gap && isPreExistingChangeTestFailure(item),
  );
  const gaps = mergeGapLine(tests, MERGE_REPORT_LIMITS.line);
  // The check ended before anyone could look at these again.
  const unexplained = check?.spared
    ? [
        ...(tests ? blockingChangeTestFailures(tests).map((item) => [item.target]) : []),
        ...(check.unexplained ?? []),
      ]
    : [];
  return [
    ...unexplained.map(
      (targets) =>
        `${nameTargets(targets)} failed here before GitHub's checks passed, and did not run again.`,
    ),
    ...unreliable.map(
      ({ target }) => `Unreliable test: \`${target}\` failed, then passed when it ran alone.`,
    ),
    ...existing.map((item) => `\`${item.target}\` fails, but not because of this change.`),
    ...(gaps ? [gaps] : []),
  ];
}

/** Which check the build left failing, and why. */
const unrepairedReason = ({ tests }: PipelineEvidence): string =>
  unrepairedCheckLine(tests, PR_PIPELINE_REASON_MAX) ?? "A check still fails.";

/** Whether the build tested this commit and a check still fails there because of the change. */
const leavesCheckFailing = (evidence: PipelineEvidence, head: string): boolean =>
  evidence.headSha === head && unrepairedChecks(evidence.tests).length > 0;

export function pipelineResult(
  prUrl: string,
  evidence: PipelineEvidence,
  check: MergeCheckRecord | undefined,
  head: string | null,
): PrPipelineResult {
  // First, whatever else is going on: a build that still writes its notes, or a check of
  // commits the branch no longer has, changes nothing about the commit shown now.
  const itsCommit = head ?? (check ? undefined : evidence.headSha);
  const checkedItself = head !== null && (check?.headSha === head || check?.mergedFrom === head);
  if (itsCommit && !checkedItself && leavesCheckFailing(evidence, itsCommit))
    return {
      status: "failed",
      prUrl,
      source: evidence.source,
      headSha: itsCommit,
      reason: unrepairedReason(evidence),
    };
  if (evidence.status !== "passed")
    return {
      status: evidence.status,
      prUrl,
      source: evidence.source,
      ...(evidence.reason ? { reason: evidence.reason } : {}),
    };
  if (!check) {
    const current = evidence.headSha !== undefined && (head === null || head === evidence.headSha);
    const tested =
      current && !(evidence.tests && blockingChangeTestFailures(evidence.tests).length > 0);
    return {
      status: tested ? "passed" : "untested",
      prUrl,
      source: evidence.source,
      ...(evidence.headSha ? { headSha: evidence.headSha } : {}),
    };
  }
  const base = {
    prUrl,
    source: "merge-check" as const,
    headSha: check.headSha,
    ...(check.mergedFrom ? { mergedFrom: check.mergedFrom } : {}),
    checkId: check.id,
  };
  if (check.status === "running") return { ...base, ...runningResult(check) };
  const current = head === null || head === check.headSha || head === check.mergedFrom;
  // Nobody wanted that check any more, so it says nothing about the change:
  // the next merge attempt starts another.
  if (!current || check.outcome === "blocked") return { ...base, status: "untested" };
  return check.outcome === "passed"
    ? { ...base, status: "passed" }
    : { ...base, status: "failed", ...(check.reason ? { reason: check.reason } : {}) };
}

function runningResult(
  check: MergeCheckRecord,
): Pick<PrPipelineResult, "status" | "held" | "reason" | "since" | "retryAt" | "tests"> {
  const { hold } = check;
  const tests = checkProgress(check);
  const progress = { since: check.startedAt, ...(tests ? { tests } : {}) };
  if (!hold) {
    const wait = changeTestHoldWords(check.tests);
    const reason = wait
      ? `The affected tests have not run: ${wait.because}. They are queued again by themselves.`
      : (check.waitsFor ?? MERGE_CHECK_RUNNING_REASON);
    return { status: "running", reason, ...progress };
  }
  // Never `untested`, which reads as ready to merge: it would only hold again.
  return {
    status: hold.count >= MERGE_CHECK_SHOWN_HOLDS ? "failed" : "running",
    held: true,
    reason: hold.reason,
    retryAt: hold.until,
    ...progress,
  };
}
