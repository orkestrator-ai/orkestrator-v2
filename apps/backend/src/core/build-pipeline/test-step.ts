/**
 * The order Build, Review, Fix, Test, Verify, PR: the hand-over of a test list
 * at the end of Build and Fix, the review package without test results, and
 * the Test step itself (`docs/architecture/test-step.md`).
 *
 * Choosing, checking, planning and recording the tests is
 * `core/test-selection/`, which knows nothing about pipelines. The run is the
 * detached validation worker's, as for the other order: it queues for the
 * machine, survives a backend restart and keeps finished commands. This module
 * only moves the pipeline between the two.
 *
 * Everything the step needs is on the pipeline record, so each pass re-derives
 * what to do next: a restart, a pause or an unreachable workspace costs at most
 * the tests that were running.
 */
import { randomUUID } from "node:crypto";
import { addressFindingsPreExistingFailurePolicy } from "@orkestrator/protocol/address-findings-pre-existing";
import {
  isSupersededPipelineSession,
  testsRunAfterFixes,
  usesReviewFanout,
  type BuildPipeline,
  type PipelineSession,
  type PipelineSessionPhase,
  type ResumableBuildPhase,
} from "@orkestrator/protocol/build-pipeline";
import {
  boundPipelineAddressFindingsResult,
  PIPELINE_ADDRESS_FINDINGS_REPORT_KIND,
} from "@orkestrator/protocol/build-pipeline-address-findings-report";
import {
  blockingChangeTestFailures,
  handOverTests,
  isPreExistingChangeTestFailure,
  newChangeTestState,
  unsettledChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { defaultPrTargetBranch } from "@orkestrator/protocol/git-workflow-prompts";
import {
  IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
  parseImplementationHandover,
  type ImplementationHandover,
} from "@orkestrator/protocol/implementation-handover";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  isReviewValidationRun,
  newReviewValidationRun,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { JsonSchema } from "@orkestrator/protocol/structured-output";
import {
  createGitEnvironmentCommandRunner,
  writeEnvironmentReviewArtifact,
} from "../commands/review.js";
import { parseReviewPackageReference } from "../review/index.js";
import { validationPreparation } from "../review/validation-service.js";
import {
  checkTestList,
  earlierResults,
  listedTestFiles,
  MAX_TEST_RUN_ATTEMPTS,
  markRunStarted,
  nameItems,
  parseChangeTestConfig,
  planTestRun,
  requeueUnfinished,
  runnableItems,
  settleTestRun,
  type ChangeTestScan,
} from "../test-selection/index.js";
import type { BuildPipelineContext } from "./context.js";
import { buildPipelineReviewPackageContext } from "./prompts.js";
import type { BuildPipelineProvider } from "./provider.js";
import { errorMessage, sessionAgent, withUnattendedPolicy } from "./service-helpers.js";
import { FIX_SESSION_LABEL } from "./stages.js";
import { correctTestListPrompt, requestTestListPrompt } from "./test-step-prompts.js";
import { archiveValidationRun } from "./validation-history.js";

const log = createLogger("build-pipeline");

/** Named in the review package, where reviewers look for validation results. */
export const TESTS_NOT_RUN_LIMITATION =
  "Tests have not run yet. This build runs the tests the change needs once, after the review's findings are fixed.";

export const FIX_CHANGED_NOTHING_MESSAGE =
  "Paused: tests this change needs still fail or give no result, and the last Fix step committed nothing.";

const TEST_RUN_PREFIX = "change-tests-";
const REVIEW_PACKAGE_PREFIX = "review-package-";

/** The stage operations the step hands back to the supervisor. */
export interface BuildPipelineTestStepHost {
  startStage(
    pipeline: BuildPipeline,
    sessionPhase: PipelineSessionPhase,
    phase: ResumableBuildPhase,
    override?: {
      prompt: string;
      images: [];
      schema: JsonSchema;
      label: string;
    },
  ): Promise<void>;
  dispatchPending(pipeline: BuildPipeline, provider: BuildPipelineProvider): Promise<void>;
  awaitStructuredResult(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
    label: string,
  ): Promise<void>;
}

/** The package of the newest finished test run, or undefined before one. */
export function testedPackagePath(
  pipeline: Pick<BuildPipeline, "reviewPackage">,
): string | undefined {
  const reviewPackage = pipeline.reviewPackage;
  return reviewPackage && "kind" in reviewPackage && reviewPackage.id.startsWith(TEST_RUN_PREFIX)
    ? reviewPackage.filePath
    : undefined;
}

/** Whether the sealed package is still the one the review read, not a test run's. */
export function holdsReviewPackage(pipeline: Pick<BuildPipeline, "reviewPackage">): boolean {
  const reviewPackage = pipeline.reviewPackage;
  return (
    reviewPackage !== undefined &&
    "kind" in reviewPackage &&
    reviewPackage.id.startsWith(REVIEW_PACKAGE_PREFIX)
  );
}

/** What the newest live Fix session reported, for Verify. */
export function latestFixReport(
  pipeline: Pick<BuildPipeline, "sessions">,
): PipelineSession["implementationReport"] {
  return pipeline.sessions.findLast(
    (session) =>
      (session.phase === "rework" || session.phase === "address-findings") &&
      !isSupersededPipelineSession(session),
  )?.implementationReport;
}

/**
 * Drops the run a restart, a review retry or a new step replaces. Its entries
 * go back to the queue unless they already have a result.
 */
export function forgetTestRun(pipeline: BuildPipeline, run?: ReviewValidationRun): void {
  const current = run ?? pipeline.validationRun;
  const entry = pipeline.changeTests?.runs.find((candidate) => candidate.runId === current?.id);
  if (entry) entry.completedAt ??= new Date().toISOString();
  archiveValidationRun(pipeline, current);
}

/** A person asked for the Test step again: every entry runs again, and says so. */
export function restartTestStep(pipeline: BuildPipeline): void {
  forgetTestRun(pipeline);
  const state = pipeline.changeTests;
  if (!state) return;
  for (const item of state.items) {
    if (item.status !== "pending") item.rerunReason = "The Test step was started again.";
    item.status = "pending";
    delete item.coveredBy;
  }
  state.attempts = 0;
  state.status = "listed";
  delete state.repair;
  delete state.listProblem;
}

export class BuildPipelineTestStep {
  constructor(
    private readonly ctx: BuildPipelineContext,
    private readonly host: BuildPipelineTestStepHost,
  ) {}

  /**
   * The parts of this order that run without an agent: opening the review and
   * the Test step. Returns whether this pass was theirs.
   */
  async advance(pipeline: BuildPipeline): Promise<boolean> {
    if (!testsRunAfterFixes(pipeline)) return false;
    if (pipeline.phase === "reviewing") {
      const session = pipeline.sessions[pipeline.currentSessionIndex];
      // A retry of a live review waits for its session to stop, as before.
      const opened =
        (pipeline.reviewPackage !== undefined || pipeline.reviewRetryRequested === true) &&
        (usesReviewFanout(pipeline) ||
          (session?.phase === "review" && !isSupersededPipelineSession(session)));
      if (opened) return false;
      delete pipeline.stageRetryRequested;
      delete pipeline.reviewRetryRequested;
      await this.openReview(pipeline);
      return true;
    }
    if (pipeline.phase !== "preparing-package") return false;
    if (pipeline.reviewRetryRequested) {
      delete pipeline.reviewRetryRequested;
      await this.openReview(pipeline);
      return true;
    }
    if (pipeline.stageRetryRequested) {
      delete pipeline.stageRetryRequested;
      const state = pipeline.changeTests;
      if (state) {
        state.attempts = 0;
        // Tests may have failed for a reason outside the code: run them again.
        for (const item of state.items) {
          if (item.status !== "failed" || isPreExistingChangeTestFailure(item)) continue;
          item.status = "pending";
          item.rerunReason = "The Test step was retried.";
        }
        // Ask for a usable list again instead of failing on the old answer.
        delete state.listProblem;
        delete state.repair;
      }
    }
    await this.advanceTests(pipeline);
    return true;
  }

  /**
   * Seals a review package that holds the change and no test result, then
   * opens Review. The phase moves first, so a failure here is the review's to
   * retry and not Build's.
   */
  async openReview(pipeline: BuildPipeline): Promise<void> {
    await this.stopRun(pipeline);
    if (pipeline.phase !== "reviewing" || !holdsReviewPackage(pipeline)) {
      delete pipeline.reviewPackage;
      pipeline.phase = "reviewing";
      await this.ctx.save(pipeline, pipeline.backendRevision);
      const targetBranch = await this.targetBranch(pipeline);
      const packageId = `${REVIEW_PACKAGE_PREFIX}${randomUUID()}`;
      const round = pipeline.iteration + 1;
      const notes = (await this.ctx.storage.kanban.getProjectNotes(pipeline.projectId)).content;
      pipeline.reviewPackage = parseReviewPackageReference(
        await this.ctx.invoke<unknown>("generate_review_package", {
          environmentId: pipeline.environmentId,
          packageId,
          round,
          targetBranch,
          preparation: {
            validation: [],
            uncommittedFiles: [],
            limitations: [TESTS_NOT_RUN_LIMITATION],
          },
          additionalLimitations: buildPipelineReviewPackageContext(pipeline, notes).limitations,
          targetCi: false,
        }),
        { id: packageId, round, targetBranch },
      );
      await this.ctx.save(pipeline, pipeline.backendRevision);
    }
    await this.host.startStage(pipeline, "review", "reviewing");
  }

  /** Moves the build to the Test step; the next pass checks the list and starts the run. */
  async begin(pipeline: BuildPipeline): Promise<void> {
    await this.stopRun(pipeline);
    const state = pipeline.changeTests ?? newChangeTestState();
    state.attempts = 0;
    state.status = "listed";
    pipeline.changeTests = state;
    pipeline.phase = "preparing-package";
    delete pipeline.stallWarning;
    delete pipeline.pendingPromptAttempt;
    delete pipeline.activePromptContext;
    await this.ctx.save(pipeline, pipeline.backendRevision);
  }

  /**
   * Accepts what a finished Build or Fix turn hands over. A turn a message
   * reopened has no result left, so it is asked for one in its own session.
   */
  async finishHandover(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<void> {
    const requestId = session.structuredRequestId;
    if (!requestId) {
      await this.requestHandover(pipeline, provider, session);
      return;
    }
    const result = await this.ctx.readWorkflowResult<unknown>(provider, session, requestId);
    if (!result) {
      const label = pipeline.phase === "building" ? "Build stage" : "Fix stage";
      await this.host.awaitStructuredResult(pipeline, provider, session, label);
      return;
    }
    delete session.structuredWaitStartedAt;
    if (!result.ok) throw new Error(result.error.message);
    let handover: ImplementationHandover;
    try {
      handover = parseImplementationHandover(result.value);
    } catch (error) {
      throw new Error(`The step handed over a malformed result: ${errorMessage(error)}`);
    }
    session.structuredResultStatus = "accepted";
    session.implementationReport = boundPipelineAddressFindingsResult(handover.result);
    if (session.phase === "address-findings") {
      session.addressFindingsReportKind = PIPELINE_ADDRESS_FINDINGS_REPORT_KIND;
      session.addressFindingsResult = session.implementationReport;
    }
    const building = pipeline.phase === "building";
    pipeline.changeTests = handOverTests(
      pipeline.changeTests,
      building ? "build" : "fix",
      handover.testList,
    );
    this.ctx.stageWorkflowResultConsumption(pipeline, session, requestId);
    if (building) await this.openReview(pipeline);
    else await this.begin(pipeline);
    await this.ctx.consumeWorkflowResult(pipeline, session, requestId);
  }

  private async requestHandover(
    pipeline: BuildPipeline,
    provider: BuildPipelineProvider,
    session: PipelineSession,
  ): Promise<void> {
    await this.ctx.refreshWorkflowRollout();
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    session.structuredRequestId = requestId;
    session.resultTransport = this.ctx.workflowToolEnabled(
      sessionAgent(pipeline, session),
      "implementation-handover",
    )
      ? "tool-v1"
      : "structured-output-v1";
    session.resultSubmission = session.resultTransport === "tool-v1" ? "preparing" : undefined;
    session.structuredResultStatus = "pending";
    delete session.buildOutcome;
    session.turnStartedAt = startedAt;
    delete session.completedAt;
    delete session.usageFinalizationPolls;
    pipeline.pendingPromptAttempt = {
      dispatchVersion: 1,
      id: randomUUID(),
      sessionId: session.sdkSessionId,
      requestId,
      phase: pipeline.phase as ResumableBuildPhase,
      prompt: withUnattendedPolicy(requestTestListPrompt(await this.targetBranch(pipeline))),
      useTaskImages: false,
      structuredReview: true,
      resultTransport: session.resultTransport,
      startedAt,
    };
    await this.ctx.save(pipeline, pipeline.backendRevision);
    await this.host.dispatchPending(pipeline, provider);
  }

  private async targetBranch(pipeline: BuildPipeline): Promise<string> {
    return defaultPrTargetBranch(await this.ctx.storage.getRepositoryConfig(pipeline.projectId));
  }

  /** Stops a run this build no longer waits for and keeps its summary. */
  private async stopRun(pipeline: BuildPipeline): Promise<void> {
    const run = pipeline.validationRun;
    if (!run) return;
    let stopped = run;
    if (run.status === "planned" || run.status === "running") {
      const cancelled = await this.ctx.invoke<unknown>("cancel_review_validation", {
        environmentId: pipeline.environmentId,
        run,
      });
      if (isReviewValidationRun(cancelled)) stopped = cancelled;
    }
    forgetTestRun(pipeline, stopped);
  }

  private async advanceTests(pipeline: BuildPipeline): Promise<void> {
    const state = (pipeline.changeTests ??= newChangeTestState());
    const run = pipeline.validationRun;
    const started = run && state.runs.find((entry) => entry.runId === run.id);
    if (run && started && !started.completedAt) {
      if (!(await this.advanceRun(pipeline, state, run))) return;
    } else if (!(await this.startRun(pipeline, state))) {
      return;
    }
    await this.finish(pipeline);
  }

  private scan(
    pipeline: BuildPipeline,
    state: ChangeTestState,
    targetBranch: string,
  ): Promise<ChangeTestScan> {
    return this.ctx.invoke<ChangeTestScan>("scan_change_tests", {
      environmentId: pipeline.environmentId,
      targetBranch,
      listed: listedTestFiles(state),
      since: earlierResults(state),
    });
  }

  /**
   * Checks the list against the committed change and starts a run for what it
   * still needs. Resolves true when nothing is left to run.
   */
  private async startRun(pipeline: BuildPipeline, current: ChangeTestState): Promise<boolean> {
    const targetBranch = await this.targetBranch(pipeline);
    const scan = await this.scan(pipeline, current, targetBranch);
    // Between two runs of one step on one commit the list is already checked.
    const continues =
      current.status === "running" && current.headRef === scan.head && !current.handovers?.length;
    let state = current;
    let config = parseChangeTestConfig(scan.config);
    if (!continues) {
      const checked = checkTestList({ state: current, scan });
      if (checked.problem) {
        if (current.listProblem !== undefined) {
          pipeline.changeTests = checked.state;
          throw new Error(
            `${checked.problem} The Fix step was asked for it and did not provide it, so the build cannot pass. Retry the stage to ask again.`,
          );
        }
        checked.state.listProblem = checked.problem;
        pipeline.changeTests = checked.state;
        await this.askForList(pipeline, checked.state, checked.problem, targetBranch);
        return false;
      }
      ({ state, config } = checked);
      pipeline.changeTests = state;
    }
    if (runnableItems(state).length === 0) return true;

    const runId = `${TEST_RUN_PREFIX}${randomUUID()}`;
    const planned = planTestRun({
      state,
      scan,
      config,
      listDirectory: `.orkestrator/review-artifacts/${runId}-files`,
    })!;
    if (planned.listFiles.length > 0) {
      const environment = await this.ctx.storage.getEnvironment(pipeline.environmentId);
      if (!environment) throw new Error("The Test step's workspace is unavailable");
      const runner = createGitEnvironmentCommandRunner(environment, this.ctx.workspaceFence);
      for (const file of planned.listFiles) {
        await writeEnvironmentReviewArtifact(
          environment,
          runner,
          file.path,
          Buffer.from(file.contents),
        );
      }
    }
    archiveValidationRun(pipeline);
    const run = newReviewValidationRun(runId, planned.plan);
    markRunStarted(state, run, planned.itemsByCommand, this.runReason(state));
    pipeline.validationRun = run;
    delete pipeline.reviewPackage;
    // The run is on the record before the worker starts, so a restart between
    // the two finds it and starts it once.
    await this.ctx.save(pipeline, pipeline.backendRevision);
    log.info("test-step.run-started", {
      pipelineId: pipeline.id,
      runId,
      commands: planned.plan.commands.length,
      entries: state.runs.at(-1)?.items ?? 0,
    });
    return false;
  }

  /** Why there is more than one run, for the reader. */
  private runReason(state: ChangeTestState): string | undefined {
    const previous = state.runs.at(-1);
    if (!previous) return undefined;
    const waiting = runnableItems(state);
    return waiting.some((item) => item.rerunReason)
      ? "Some listed tests had to run again; each says why."
      : "It runs listed tests that had not run yet.";
  }

  /** Follows the run and records it once it ends. Resolves true when nothing is left to run. */
  private async advanceRun(
    pipeline: BuildPipeline,
    state: ChangeTestState,
    current: ReviewValidationRun,
  ): Promise<boolean> {
    let run = current;
    if (run.status === "planned" || run.status === "running") {
      const next = await this.ctx.invoke<ReviewValidationRun>(
        run.status === "planned" ? "start_review_validation" : "status_review_validation",
        { environmentId: pipeline.environmentId, run },
      );
      // A long list makes a large record: write it only when something moved.
      const changed = JSON.stringify(next) !== JSON.stringify(run);
      run = next;
      pipeline.validationRun = run;
      if (changed) await this.ctx.save(pipeline, pipeline.backendRevision);
      if (run.status === "planned" || run.status === "running") return false;
    }
    const sealed = pipeline.reviewPackage;
    if (!sealed || !("kind" in sealed) || sealed.id !== run.id) {
      if (!(await this.sealRun(pipeline, state, run))) return false;
    }
    settleTestRun(state, run, await this.testReports(pipeline, run));
    // A stop or a pause is not the tests' doing.
    if (run.status === "cancelled") state.attempts = Math.max(0, state.attempts - 1);
    const produced = run.results.some(
      (result) => result.status === "passed" || result.status === "failed",
    );
    if (run.status === "failed" && !produced && state.attempts >= MAX_TEST_RUN_ATTEMPTS) {
      await this.ctx.save(pipeline, pipeline.backendRevision);
      throw new Error(run.error ?? "The test runner stopped before any listed test finished");
    }
    requeueUnfinished(state);
    await this.ctx.save(pipeline, pipeline.backendRevision);
    return runnableItems(state).length === 0;
  }

  /**
   * Seals the run's evidence and classifies its failures against the merge
   * base, without asking GitHub. Resolves false when the commit moved under
   * the run, which makes its results nobody's.
   */
  private async sealRun(
    pipeline: BuildPipeline,
    state: ChangeTestState,
    run: ReviewValidationRun,
  ): Promise<boolean> {
    const targetBranch = await this.targetBranch(pipeline);
    const round = pipeline.iteration + 1;
    const notes = (await this.ctx.storage.kanban.getProjectNotes(pipeline.projectId)).content;
    let generated: unknown;
    try {
      generated = await this.ctx.invoke<unknown>("generate_review_package", {
        environmentId: pipeline.environmentId,
        packageId: run.id,
        round,
        targetBranch,
        // Whatever ended the run, its finished commands count.
        preparation: validationPreparation(
          run.status === "completed" ? run : { ...run, status: "cancelled" },
          { allowCancelled: true },
        ),
        expectedHead: run.plan.headRef,
        validationPlan: run.plan,
        additionalLimitations: buildPipelineReviewPackageContext(pipeline, notes).limitations,
        targetCi: false,
      });
    } catch (error) {
      if (!/HEAD changed/.test(errorMessage(error)) || state.attempts >= MAX_TEST_RUN_ATTEMPTS) {
        throw error;
      }
      log.warn("test-step.commit-moved", {
        pipelineId: pipeline.id,
        runId: run.id,
        error: formatLogError(error),
      });
      for (const item of state.items) {
        if (item.runId === run.id && item.status === "pending") {
          item.rerunReason = "The branch got a new commit while it ran.";
        }
      }
      forgetTestRun(pipeline, run);
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return false;
    }
    pipeline.reviewPackage = parseReviewPackageReference(generated, {
      id: run.id,
      round,
      targetBranch,
    });
    // The per-test reader finds the package through the saved pipeline.
    await this.ctx.save(pipeline, pipeline.backendRevision);
    return true;
  }

  private async testReports(
    pipeline: BuildPipeline,
    run: ReviewValidationRun,
  ): Promise<Map<string, ReviewValidationTestReport>> {
    const reports = new Map<string, ReviewValidationTestReport>();
    for (const result of run.results) {
      if (!result.stdoutPath) continue;
      try {
        reports.set(
          result.id,
          await this.ctx.invoke<ReviewValidationTestReport>("get_review_validation_tests", {
            environmentId: pipeline.environmentId,
            runId: run.id,
            resultId: result.id,
          }),
        );
      } catch (error) {
        // The exit status still decides; only the detail per test is missing.
        log.warn("test-step.report-unavailable", {
          pipelineId: pipeline.id,
          runId: run.id,
          resultId: result.id,
          error: formatLogError(error),
        });
      }
    }
    return reports;
  }

  /** Every entry has its result, or none can be had: Verify, or back to Fix. */
  private async finish(pipeline: BuildPipeline): Promise<void> {
    const state = pipeline.changeTests!;
    state.status = "finished";
    const config = await this.ctx.storage.loadConfig();
    const repairsBroken = addressFindingsPreExistingFailurePolicy(config.global) === "repair";
    const asked = new Set(state.repair?.targets ?? []);
    const open = unsettledChangeTests(state);
    const failed = blockingChangeTestFailures(state);
    // Fix has to resolve these however often they come back.
    const required = [...open, ...failed.filter((item) => item.verdict === "related")];
    // Fix gets one look at these; what it leaves, Verify judges.
    const once = [
      ...failed.filter((item) => item.verdict !== "related"),
      ...(repairsBroken ? state.items.filter((item) => item.alreadyBroken) : []),
    ].filter((item) => !asked.has(item.target));
    if (required.length === 0 && once.length === 0) {
      delete state.repair;
      await this.host.startStage(pipeline, "verify", "verifying");
      return;
    }
    if (state.repair && state.repair.headRef === state.headRef) {
      if (required.length === 0) {
        await this.host.startStage(pipeline, "verify", "verifying");
        return;
      }
      // Another round on the same commit ends the same way. Resume asks again.
      delete state.repair;
      pipeline.pausedFromPhase = "preparing-package";
      pipeline.phase = "paused";
      pipeline.pauseCause = "supervisor";
      pipeline.error = `${FIX_CHANGED_NOTHING_MESSAGE} ${nameItems(required, 5)}. Resume to send them to Fix again, restart an earlier step, or cancel the build.`;
      await this.ctx.save(pipeline, pipeline.backendRevision);
      return;
    }
    if (pipeline.iteration >= pipeline.maxIterations) {
      if (required.length === 0) {
        await this.host.startStage(pipeline, "verify", "verifying");
        return;
      }
      await this.ctx.save(pipeline, pipeline.backendRevision);
      throw new Error(
        `Tests still fail or give no result after ${pipeline.maxIterations} fix rounds: ${nameItems(required)}.`,
      );
    }
    await this.returnToFix(pipeline, state, [...required, ...once]);
  }

  private async returnToFix(
    pipeline: BuildPipeline,
    state: ChangeTestState,
    items: ChangeTestItem[],
  ): Promise<void> {
    state.repair = {
      headRef: state.headRef!,
      targets: [
        ...new Set([...(state.repair?.targets ?? []), ...items.map((item) => item.target)]),
      ].slice(-1_000),
    };
    archiveValidationRun(pipeline);
    // The Fix prompt reads these to tell a rejected verdict from failed tests.
    delete pipeline.verificationResult;
    delete pipeline.verificationFeedback;
    pipeline.iteration += 1;
    await this.host.startStage(pipeline, "rework", "reworking");
  }

  /** One Fix session that only completes the list. */
  private async askForList(
    pipeline: BuildPipeline,
    state: ChangeTestState,
    problem: string,
    targetBranch: string,
  ): Promise<void> {
    const notes = (await this.ctx.storage.kanban.getProjectNotes(pipeline.projectId)).content;
    const [sessionPhase, phase] =
      pipeline.iteration === 0
        ? (["address-findings", "addressing-findings"] as const)
        : (["rework", "reworking"] as const);
    await this.host.startStage(pipeline, sessionPhase, phase, {
      prompt: correctTestListPrompt({
        task: pipeline.taskSnapshot,
        notes,
        targetBranch,
        problem,
        state,
      }),
      images: [],
      schema: IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
      label: FIX_SESSION_LABEL,
    });
  }
}
