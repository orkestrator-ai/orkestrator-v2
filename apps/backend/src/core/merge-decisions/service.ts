/**
 * Decides whether a pull request may merge while "Require checks to pass" is
 * off: the pipeline's own results decide, and GitHub's checks never block
 * (`docs/architecture/merge-decisions.md`).
 *
 * A merge attempt asks {@link MergeDecisionService.decide} about one commit.
 * When something has to be tested first, the answer is `testing` and a merge
 * check starts by itself. The check lives on its own stored record, so it goes
 * on across a restart and with no window open, and whoever wanted the merge
 * hears once it ended.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  blockingChangeTestFailures,
  isPreExistingChangeTestFailure,
  newChangeTestState,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { defaultPrTargetBranch } from "@orkestrator/protocol/git-workflow-prompts";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  PR_PIPELINE_REASON_MAX,
  type PrPipelineResult,
} from "@orkestrator/protocol/pr-merge-readiness";
import type { ResourceChange } from "@orkestrator/protocol/resource-events";
import type { ReviewValidationTestReport } from "@orkestrator/protocol/review-workflow";
import type { Environment } from "../models.js";
import { isProjectHomeEnvironment } from "../project-home-environment.js";
import type { StorageService } from "../storage/index.js";
import {
  advanceChangeTests,
  type ChangeTestRunIo,
  type ChangeTestSubject,
} from "../test-selection/run.js";
import { nameItems } from "../test-selection/index.js";
import { mergeTestGaps, readPipelineEvidence, type PipelineEvidence } from "./evidence.js";
import { MergeLanes } from "./lane.js";
import {
  MAX_ALONE_RERUNS,
  MERGE_CHECK_VERSION,
  type MergeCheckOutcome,
  type MergeCheckRecord,
} from "./record.js";
import { relevantTargetChange, type TargetChanges } from "./target-changes.js";
import { MergeWorkspaceError, type MergeWorkspace } from "./workspace.js";

const log = createLogger("pull-request");

export const MERGE_CHECK_POLL_MS = 5_000;
export const MERGE_CHECK_RETRY_MS = 30_000;
/** Passes in a row that may fail before the check gives up. */
export const MERGE_CHECK_MAX_ERRORS = 5;
/** How long a check waits for an agent to leave the workspace. */
export const MERGE_CHECK_MAX_WAIT_MS = 60 * 60_000;
/** After this a merge attempt starts a check that could not run once more. */
export const MERGE_CHECK_RESTART_MS = 5 * 60_000;
const REFRESH_DEBOUNCE_MS = 500;
/** Lines a merge report keeps, and the length of each. */
export const MERGE_REPORT_LIMITS = Object.freeze({ lines: 12, line: 300 });

export const NOT_TESTED_REPORT =
  "No build pipeline or Multi Review tested this pull request. It merged on the setting alone.";

/**
 * - `checks-required`: the setting is on, so GitHub's checks decide as well.
 * - `ready`: merge now; `report` says what the merge leaves open.
 * - `testing`: affected tests run first. Nobody has to start or retry them.
 * - `refused`: it does not merge by itself.
 */
export type MergeDecision =
  | { kind: "checks-required" }
  | { kind: "ready"; report: string[] }
  | { kind: "testing"; reason: string }
  | { kind: "refused"; reason: string };

export interface MergeDecisionInput {
  environmentId: string;
  prUrl: string;
  /** The commit that would merge. */
  headSha: string;
  /** The branch it merges into; the environment's own reading otherwise. */
  baseRef?: string;
}

export interface MergeDecisionDependencies {
  storage: Pick<
    StorageService,
    | "addResourceChangeListener"
    | "getBuildPipeline"
    | "getEnvironment"
    | "getMultiReviewWorkflow"
    | "getRepositoryConfig"
    | "listBuildPipelinesForEnvironment"
    | "listMultiReviewWorkflows"
    | "loadConfig"
    | "loadEnvironments"
    | "mergeChecks"
    | "updateEnvironment"
  >;
  invoke: ChangeTestRunIo["invoke"];
  writeArtifact: ChangeTestRunIo["writeArtifact"];
  workspace: Pick<MergeWorkspace, "checkoutHead" | "ensureCommit" | "fetch" | "mergeTarget">;
  targetChanges(
    environment: Environment,
    input: { headRef: string; targetRef: string; tests: string[] },
  ): Promise<TargetChanges>;
  /** Whether an agent or a workflow is using the environment's workspace. */
  workspaceBusy(environmentId: string): Promise<boolean>;
  /** The pull request's commit in the monitor's last reading, or null. */
  monitoredHead(environmentId: string): string | null;
  onMonitorChange(listener: (environmentId: string) => void): () => void;
  /** A check ended: whoever waits to merge this environment can try again. */
  onCheckEnded?(environmentId: string): void;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  cancel?: (timer: unknown) => void;
}

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

function boundedReport(lines: string[]): string[] {
  const { lines: max, line } = MERGE_REPORT_LIMITS;
  const unique = [...new Set(lines)].map((entry) => clip(entry.replace(/\s+/g, " ").trim(), line));
  return unique.length <= max
    ? unique
    : [...unique.slice(0, max - 1), `And ${unique.length - max + 1} more.`];
}

function errorLine(error: unknown): string {
  return clip((error instanceof Error ? error.message : String(error)).split("\n")[0]!, 300);
}

/** What stands in the way after the failures were run again. */
function repeatedFailure(record: MergeCheckRecord, items: ChangeTestItem[]): string {
  const known = items.every((item) => record.passOnTarget.includes(item.target));
  return `${items.length === 1 ? "A test fails" : "Tests fail"} each time ${items.length === 1 ? "it runs" : "they run"} on this branch ${known ? "and not on the target branch, so the change causes it" : "and nothing shows that the target branch has the same failure"}: ${nameItems(items, 5)}.`;
}

export class MergeDecisionService {
  readonly lanes = new MergeLanes();
  private readonly timers = new Map<string, unknown>();
  private readonly passes = new Set<string>();
  /** The monitored commit each environment's stored result was computed for. */
  private readonly heads = new Map<string, string | null>();
  private readonly changed = new Map<string, ResourceChange>();
  private changeTimer: unknown;
  private readonly unsubscribe: Array<() => void> = [];
  private stopped = false;
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, delayMs: number) => unknown;
  private readonly cancel: (timer: unknown) => void;

  constructor(private readonly deps: MergeDecisionDependencies) {
    this.now = deps.now ?? Date.now;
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
        const head = this.deps.monitoredHead(environmentId);
        if (this.heads.has(environmentId) && this.heads.get(environmentId) === head) return;
        void this.refresh(environmentId);
      }),
    );
    for (const record of await this.deps.storage.mergeChecks.listMergeChecks()) {
      if (record.status === "running") this.plan(record.environmentId, 0);
    }
    for (const environment of await this.deps.storage.loadEnvironments()) {
      if (this.stopped) return;
      if (environment.prUrl && environment.prState === "open") await this.refresh(environment.id);
    }
  }

  /** Starts nothing more. A running check stays on its record and goes on after the next start. */
  stop(): void {
    this.stopped = true;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    for (const timer of this.timers.values()) this.cancel(timer);
    this.timers.clear();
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
    if (await this.requiresChecks()) return { kind: "checks-required" };
    const { storage } = this.deps;
    const environment = await storage.getEnvironment(input.environmentId);
    if (!environment || environment.prUrl?.toLowerCase() !== input.prUrl.toLowerCase())
      return { kind: "refused", reason: "The environment has another pull request now." };
    const evidence = await readPipelineEvidence(storage, environment);
    if (!evidence) return { kind: "ready", report: [NOT_TESTED_REPORT] };
    if (evidence.status !== "passed")
      return { kind: "refused", reason: evidence.reason ?? "Its pipeline has not passed." };

    const targetBranch =
      input.baseRef ??
      environment.prBaseBranch ??
      defaultPrTargetBranch(await storage.getRepositoryConfig(environment.projectId));
    const check = this.checkFor(environment, evidence);
    const begin = (reason: string, updateTarget = false): MergeDecision => {
      this.begin(environment, evidence, check, { ...input, targetBranch, updateTarget });
      return { kind: "testing", reason };
    };
    if (check?.status === "running")
      return { kind: "testing", reason: "The affected tests are running." };
    if (check?.mergedFrom === input.headSha && check.headSha !== input.headSha)
      return {
        kind: "testing",
        reason: "The latest target branch was merged in. GitHub does not show that commit yet.",
      };
    const checked = check?.headSha === input.headSha ? check : undefined;
    if (checked && checked.outcome !== "passed") {
      const reason = checked.reason ?? "The affected tests did not pass.";
      const retry =
        checked.outcome !== "failed" &&
        this.now() - Date.parse(checked.finishedAt ?? "") >= MERGE_CHECK_RESTART_MS;
      return retry
        ? begin("The affected tests start again.", checked.updateTarget)
        : { kind: "refused", reason };
    }
    if (!checked) {
      if ((check?.headSha ?? evidence.headSha) !== input.headSha)
        return begin("The pull request has commits the pipeline did not test.");
      if (evidence.tests && blockingChangeTestFailures(evidence.tests).length > 0)
        return begin("A failed test runs again on its own, to see whether the change causes it.");
    }

    const tests = checked?.tests ?? evidence.tests;
    const report = mergeReport(tests, checked);
    if (isProjectHomeEnvironment(environment) || environment.branch === targetBranch)
      return { kind: "ready", report: boundedReport(report) };
    try {
      await this.deps.workspace.ensureCommit(environment, input.headSha);
      const targetRef = await this.deps.workspace.fetch(environment, targetBranch);
      const changes = await this.deps.targetChanges(environment, {
        headRef: input.headSha,
        targetRef,
        tests: (tests?.items ?? []).filter((item) => item.kind === "file").map((i) => i.target),
      });
      const relevant = relevantTargetChange(
        changes,
        (tests?.items ?? []).filter((item) => item.kind === "command").map((item) => item.target),
      );
      if (relevant)
        return begin(`${relevant} It is merged in and the affected tests run again.`, true);
      if (changes.incomplete)
        report.push(
          "The comparison with the target branch ran out of time, so it is not complete.",
        );
    } catch (error) {
      log.warn("merge-check.compare-failed", {
        environmentId: environment.id,
        error: formatLogError(error),
      });
      report.push("The latest target branch could not be compared with this change.");
    }
    return { kind: "ready", report: boundedReport(report) };
  }

  /** The newest check, while it continues this evidence for this pull request. */
  private checkFor(
    environment: Environment,
    evidence: PipelineEvidence,
  ): MergeCheckRecord | undefined {
    const check = this.deps.storage.mergeChecks.getMergeCheck(environment.id);
    return check && check.prUrl === environment.prUrl && check.basis === evidence.basis
      ? check
      : undefined;
  }

  private begin(
    environment: Environment,
    evidence: PipelineEvidence,
    previous: MergeCheckRecord | undefined,
    input: { headSha: string; targetBranch: string; updateTarget: boolean },
  ): void {
    const known = previous?.tests ?? evidence.tests;
    let tests: ChangeTestState | undefined;
    if (known) {
      tests = { ...structuredClone(known), status: "listed", attempts: 0 };
      delete tests.repair;
      delete tests.listProblem;
      delete tests.handovers;
    }
    const at = new Date(this.now()).toISOString();
    const record: MergeCheckRecord = {
      version: MERGE_CHECK_VERSION,
      id: randomUUID(),
      environmentId: environment.id,
      projectId: environment.projectId,
      prUrl: environment.prUrl!,
      targetBranch: input.targetBranch,
      basis: evidence.basis,
      status: "running",
      headSha: input.headSha,
      updateTarget: input.updateTarget,
      round: (previous?.round ?? 0) + 1,
      ...(tests ? { tests } : {}),
      withoutList: evidence.withoutList,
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

  private plan(environmentId: string, delayMs: number): void {
    if (this.stopped) return;
    const known = this.timers.get(environmentId);
    if (known !== undefined) this.cancel(known);
    this.timers.set(
      environmentId,
      this.schedule(() => {
        this.timers.delete(environmentId);
        void this.pass(environmentId);
      }, delayMs),
    );
  }

  /** One pass of an environment's check. Never rejects. */
  async pass(environmentId: string): Promise<void> {
    if (this.stopped || this.passes.has(environmentId)) return;
    this.passes.add(environmentId);
    let next: number | null = null;
    try {
      const record = this.deps.storage.mergeChecks.getMergeCheck(environmentId);
      if (record?.status === "running") next = await this.advance(record);
    } catch (error) {
      log.warn("merge-check.pass-failed", { environmentId, error: formatLogError(error) });
      next = MERGE_CHECK_RETRY_MS;
    } finally {
      this.passes.delete(environmentId);
    }
    if (next !== null) this.plan(environmentId, next);
  }

  /** Moves a check on. Resolves to the delay before its next pass, or null once it ended. */
  private async advance(record: MergeCheckRecord): Promise<number | null> {
    try {
      const environment = await this.deps.storage.getEnvironment(record.environmentId);
      if (!environment || environment.deletionRequestedAt) {
        this.deps.storage.mergeChecks.deleteMergeCheck(record.environmentId, record.id);
        return null;
      }
      if (environment.prUrl !== record.prUrl || environment.prState !== "open")
        return await this.finish(record, "blocked", "The pull request is no longer open.");
      if (!runInProgress(record)) {
        if (await this.deps.workspaceBusy(environment.id)) {
          if (this.now() - Date.parse(record.updatedAt) < MERGE_CHECK_MAX_WAIT_MS)
            return MERGE_CHECK_RETRY_MS;
          return await this.finish(
            record,
            "blocked",
            "The affected tests could not start, because an agent kept working in the environment.",
          );
        }
        if (record.updateTarget) {
          const target = await this.deps.workspace.fetch(environment, record.targetBranch);
          const merged = await this.deps.workspace.mergeTarget(
            environment,
            record.headSha,
            target,
            record.targetBranch,
          );
          if (merged === null)
            return await this.finish(
              record,
              "conflict",
              `The latest ${record.targetBranch} conflicts with this pull request. Resolve the conflicts first.`,
            );
          record.mergedFrom = record.headSha;
          record.headSha = merged;
          record.updateTarget = false;
          this.save(record);
        } else {
          await this.deps.workspace.checkoutHead(environment, record.headSha);
        }
      }
      const advanced = await advanceChangeTests(this.subject(record), this.io(record));
      record.errors = 0;
      if (advanced.kind === "waiting") {
        this.save(record);
        return MERGE_CHECK_POLL_MS;
      }
      if (advanced.kind === "list-problem") {
        // Nobody is there to correct a list, and a gap does not hold a merge.
        const tests = record.tests!;
        tests.notCovered = [
          "Orkestrator found no test it could run for the commits the pipeline did not test.",
          ...tests.notCovered,
        ].slice(0, 20);
        return await this.finish(record, "passed");
      }
      return await this.settleFailures(record);
    } catch (error) {
      if (error instanceof MergeWorkspaceError)
        return this.finish(record, "blocked", error.message);
      record.errors += 1;
      log.warn("merge-check.pass-failed", {
        environmentId: record.environmentId,
        checkId: record.id,
        error: formatLogError(error),
      });
      if (record.errors >= MERGE_CHECK_MAX_ERRORS)
        return this.finish(
          record,
          "blocked",
          `The affected tests could not run: ${errorLine(error)}`,
        );
      this.save(record);
      return MERGE_CHECK_RETRY_MS;
    }
  }

  /**
   * Settles what failed with evidence: each failure runs once more alone. One
   * that then passes is unreliable and only reported; one that fails again
   * holds the merge, unless the target branch fails it too.
   */
  private async settleFailures(record: MergeCheckRecord): Promise<number | null> {
    const tests = record.tests!;
    const alone = tests.items.find((item) => item.id === record.aloneId);
    delete record.aloneId;
    if (alone) {
      const others = blockingChangeTestFailures(tests).some(
        (item) => item.id !== alone.id && item.runId === alone.runId,
      );
      if (alone.status === "failed" ? !isPreExistingChangeTestFailure(alone) : false) {
        if (record.passOnTarget.includes(alone.target)) alone.verdict = "related";
        record.settled.push({ target: alone.target, result: "repeats" });
        return this.finish(record, "failed", repeatedFailure(record, [alone]));
      }
      if (alone.status === "passed" && !others)
        record.settled.push({ target: alone.target, result: "unreliable" });
      else if (alone.status !== "failed" && alone.status !== "passed")
        return this.finish(
          record,
          "failed",
          `A failed test gave no result when it ran again alone: ${nameItems([alone])}.`,
        );
    }
    const open = blockingChangeTestFailures(tests);
    if (open.length === 0) return this.finish(record, "passed");
    if (record.settled.length + open.length > MAX_ALONE_RERUNS)
      return this.finish(
        record,
        "failed",
        `${open.length} tests fail, too many to run again one by one: ${nameItems(open, 5)}.`,
      );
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
    if (!this.save(record)) return null;
    log.info("merge-check.finished", {
      environmentId: record.environmentId,
      checkId: record.id,
      outcome,
    });
    await this.refresh(record.environmentId);
    this.deps.onCheckEnded?.(record.environmentId);
    return null;
  }

  /** False when another check replaced this one, or its environment is gone. */
  private save(record: MergeCheckRecord): boolean {
    record.updatedAt = new Date(this.now()).toISOString();
    return this.deps.storage.mergeChecks.saveMergeCheck(record);
  }

  private subject(record: MergeCheckRecord): ChangeTestSubject {
    return {
      environmentId: record.environmentId,
      round: record.round,
      withoutList: record.withoutList,
      get tests() {
        return record.tests;
      },
      set tests(tests) {
        record.tests = tests ?? newChangeTestState();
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
        if (!this.save(record)) throw new MergeWorkspaceError("Another check replaced this one.");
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
      writeArtifact: this.deps.writeArtifact,
      log,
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
      this.heads.set(environmentId, head);
      if (this.heads.size > 5_000) this.heads.delete(this.heads.keys().next().value!);
      const evidence = await readPipelineEvidence(this.deps.storage, environment);
      const result = evidence
        ? pipelineResult(prUrl, evidence, this.checkFor(environment, evidence), head)
        : null;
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

const runInProgress = (record: MergeCheckRecord): boolean => {
  const run = record.validationRun;
  return (
    run !== undefined &&
    record.tests?.runs.some((entry) => entry.runId === run.id && !entry.completedAt) === true
  );
};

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
  check: Pick<MergeCheckRecord, "settled"> | undefined,
): string[] {
  const unreliable = (check?.settled ?? []).filter((entry) => entry.result === "unreliable");
  const existing = (tests?.items ?? []).filter(isPreExistingChangeTestFailure);
  return [
    ...unreliable.map(
      ({ target }) => `Unreliable test: \`${target}\` failed, then passed when it ran alone.`,
    ),
    ...existing.map((item) => `\`${item.target}\` fails, but not because of this change.`),
    ...mergeTestGaps(tests).map((gap) => `Test gap: ${gap}`),
  ];
}

export function pipelineResult(
  prUrl: string,
  evidence: PipelineEvidence,
  check: MergeCheckRecord | undefined,
  head: string | null,
): PrPipelineResult {
  if (evidence.status !== "passed")
    return {
      status: evidence.status,
      prUrl,
      source: evidence.source,
      ...(evidence.reason ? { reason: evidence.reason } : {}),
    };
  if (!check) {
    const tested =
      evidence.headSha !== undefined &&
      (head === null || head === evidence.headSha) &&
      !(evidence.tests && blockingChangeTestFailures(evidence.tests).length > 0);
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
    checkId: check.id,
  };
  if (check.status === "running")
    return { ...base, status: "running", reason: "The affected tests are running." };
  const current = head === null || head === check.headSha || head === check.mergedFrom;
  // A check that could not run says nothing about the change: the next merge
  // attempt names the reason, and starts it again after a while.
  if (!current || check.outcome === "blocked") return { ...base, status: "untested" };
  return check.outcome === "passed"
    ? { ...base, status: "passed" }
    : { ...base, status: "failed", ...(check.reason ? { reason: check.reason } : {}) };
}
