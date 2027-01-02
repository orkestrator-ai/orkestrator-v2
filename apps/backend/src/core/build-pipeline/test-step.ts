/**
 * The order Build, Review, Fix, Test, Verify, PR: the hand-over of a test list
 * at the end of Build and Fix, the review package without test results, and
 * the Test step itself (`docs/architecture/test-step.md`).
 *
 * Choosing, checking, running and recording the tests is
 * `core/test-selection/`, which knows nothing about pipelines and serves Multi
 * Review as well. The run is the detached validation worker's, as for the
 * other order: it queues for the machine, survives a backend restart and keeps
 * finished commands. This module only moves the pipeline between the two.
 *
 * Everything the step needs is on the pipeline record, so each pass re-derives
 * what to do next: a restart, a pause or an unreachable workspace costs at most
 * the tests that were running.
 */
import { randomUUID } from "node:crypto";
import { addressFindingsPreExistingFailurePolicy } from "@orkestrator/protocol/address-findings-pre-existing";
import {
  isSupersededPipelineSession,
  pipelineRoundsUsed,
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
  askFixFor,
  handOverTests,
  holdingChangeTests,
  needsChangeTestPass,
  newChangeTestState,
  requiresChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { defaultPrTargetBranch } from "@orkestrator/protocol/git-workflow-prompts";
import {
  IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
  parseImplementationHandover,
  type ImplementationHandover,
} from "@orkestrator/protocol/implementation-handover";
import {
  holdsReviewPackage,
  PIPELINE_REVIEW_PACKAGE_PREFIX,
} from "@orkestrator/protocol/pipeline-test-order";
import { createLogger } from "@orkestrator/protocol/logger";
import type { JsonSchema } from "@orkestrator/protocol/structured-output";
import { promptNotesText } from "../prompt-project-notes.js";
import {
  createGitEnvironmentCommandRunner,
  writeEnvironmentReviewArtifact,
} from "../commands/review.js";
import { parseReviewPackageReference } from "../review/index.js";
import { acceptedFixReport } from "./address-findings-report.js";
import {
  buildTicketChecks,
  goOnUnrepaired,
  nameItems,
  recordTestGaps,
  requeueForRetry,
  resumeCapacityWait,
} from "../test-selection/index.js";
import {
  advanceChangeTests,
  forgetChangeTestRun,
  isTestRunPackage,
  requeueEveryTest,
  stopChangeTestRun,
  type ChangeTestSubject,
} from "../test-selection/run.js";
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
  /**
   * Completes a build whose pull request merged with the commit the tests just
   * ran on, as it may while a resolved conflict is tested. Returns whether it did.
   */
  finishMergedPullRequest(pipeline: BuildPipeline): Promise<boolean>;
}

/** The package of the newest finished test run, or undefined before one. */
export function testedPackagePath(
  pipeline: Pick<BuildPipeline, "reviewPackage">,
): string | undefined {
  const reviewPackage = pipeline.reviewPackage;
  return reviewPackage && "kind" in reviewPackage && isTestRunPackage(reviewPackage)
    ? reviewPackage.filePath
    : undefined;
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

/** Drops the run a restart, a review retry or a new step replaces. */
export function forgetTestRun(pipeline: BuildPipeline): void {
  forgetChangeTestRun({
    tests: pipeline.changeTests,
    run: pipeline.validationRun,
    archiveRun: (run) => archiveValidationRun(pipeline, run),
  });
}

/** A person asked for the Test step again: every entry runs again, and says so. */
export function restartTestStep(pipeline: BuildPipeline): void {
  forgetTestRun(pipeline);
  requeueEveryTest(pipeline.changeTests);
}

/** A rewind to an earlier round takes back the later gap rounds, spent ones included. */
export function rewindGapRounds(state: ChangeTestState | undefined, iteration: number): void {
  if (!state) return;
  const kept = (state.gapIterations ?? []).filter((round) => round <= iteration);
  delete state.gapRounds;
  delete state.gapIterations;
  if (kept.length === 0) return;
  state.gapRounds = kept.length;
  state.gapIterations = kept;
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
        // Tests may have failed, or given no result, for a reason outside the
        // code: run them again before Fix is asked about them.
        requeueForRetry(state);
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
      const packageId = `${PIPELINE_REVIEW_PACKAGE_PREFIX}${randomUUID()}`;
      const round = pipeline.iteration + 1;
      const notes = await promptNotesText(this.ctx.storage, pipeline.projectId);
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
    const state = pipeline.changeTests ?? newChangeTestState(pipeline.testRules);
    state.attempts = 0;
    state.status = "listed";
    resumeCapacityWait(state);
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
    session.implementationReport = boundPipelineAddressFindingsResult(
      acceptedFixReport(session, handover.result),
    );
    if (session.phase === "address-findings") {
      session.addressFindingsReportKind = PIPELINE_ADDRESS_FINDINGS_REPORT_KIND;
      session.addressFindingsResult = session.implementationReport;
    }
    const building = pipeline.phase === "building";
    pipeline.changeTests = handOverTests(
      pipeline.changeTests ?? newChangeTestState(pipeline.testRules),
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
  private stopRun(pipeline: BuildPipeline): Promise<void> {
    return stopChangeTestRun(this.subject(pipeline), {
      invoke: (command, args) => this.ctx.invoke(command, args),
    });
  }

  private async advanceTests(pipeline: BuildPipeline): Promise<void> {
    const stopped = pipeline.changeTests?.capacityStop !== undefined;
    const advanced = await advanceChangeTests(this.subject(pipeline), {
      invoke: (command, args) => this.ctx.invoke(command, args),
      environment: () => this.ctx.storage.getEnvironment(pipeline.environmentId),
      writeArtifact: async (environmentId, path, contents) => {
        const environment = await this.ctx.storage.getEnvironment(environmentId);
        if (!environment) throw new Error("The Test step's workspace is unavailable");
        await writeEnvironmentReviewArtifact(
          environment,
          createGitEnvironmentCommandRunner(environment, this.ctx.workspaceFence),
          path,
          contents,
        );
      },
      log,
      logFields: { pipelineId: pipeline.id },
    });
    if (advanced.kind === "waiting") return;
    if (advanced.kind === "settled" || advanced.kind === "failures") {
      await this.finish(pipeline, advanced.kind === "failures");
      return;
    }
    if (advanced.kind === "no-capacity") {
      // The change is not tested, so nothing after this step may start. The
      // step stays the current one and queues its tests again by itself. Only
      // a pull request someone merged meanwhile leaves nothing to wait for.
      if (!stopped) await this.host.finishMergedPullRequest(pipeline);
      return;
    }
    if (advanced.repeated) {
      throw new Error(
        `${advanced.problem} The Fix step was asked for it and did not provide it, so the build cannot pass. Retry the stage to ask again.`,
      );
    }
    await this.askForList(
      pipeline,
      pipeline.changeTests!,
      advanced.problem,
      await this.targetBranch(pipeline),
    );
  }

  private subject(pipeline: BuildPipeline): ChangeTestSubject {
    return {
      archiveRun: (run) => archiveValidationRun(pipeline, run),
      environmentId: pipeline.environmentId,
      round: pipeline.iteration + 1,
      ticketChecks: buildTicketChecks(pipeline),
      get tests() {
        return pipeline.changeTests;
      },
      set tests(tests) {
        pipeline.changeTests = tests;
      },
      get run() {
        return pipeline.validationRun;
      },
      set run(run) {
        pipeline.validationRun = run;
      },
      get resultPackage() {
        const reviewPackage = pipeline.reviewPackage;
        return reviewPackage && "kind" in reviewPackage ? reviewPackage : undefined;
      },
      set resultPackage(reviewPackage) {
        if (reviewPackage) pipeline.reviewPackage = reviewPackage;
        else delete pipeline.reviewPackage;
      },
      save: () => this.ctx.save(pipeline, pipeline.backendRevision),
      targetBranch: () => this.targetBranch(pipeline),
      limitations: async () => {
        const notes = await promptNotesText(this.ctx.storage, pipeline.projectId);
        return buildPipelineReviewPackageContext(pipeline, notes).limitations;
      },
    };
  }

  /**
   * Every entry has its result, or none can be had: Verify, or back to Fix.
   * Only what the change has to answer for can stop the build here. Under the
   * rules for required checks everything else without a pass becomes a gap,
   * after at most one Fix.
   *
   * While others still wait for the machine (`waiting`) a failure goes to Fix all
   * the same, and they run against the repaired code. Nothing but Fix, or a stop
   * for the failure itself, may follow then: the change is not tested yet.
   *
   * A format, lint, type or guard check the change broke stops nothing once no Fix
   * is left for it: the pull request opens, says what is wrong and is not ready.
   */
  private async finish(pipeline: BuildPipeline, waiting = false): Promise<void> {
    const state = pipeline.changeTests!;
    if (!waiting) state.status = "finished";
    if (await this.host.finishMergedPullRequest(pipeline)) return;
    const strict = requiresChangeTests(state);
    if (strict) recordTestGaps(state);
    const config = await this.ctx.storage.loadConfig();
    const repairsBroken = addressFindingsPreExistingFailurePolicy(config.global) === "repair";
    const asked = new Set(state.repair?.targets ?? []);
    const open = holdingChangeTests(state).filter((item) => !waiting || item.status !== "pending");
    // Fix has to resolve these however often they come back.
    const required = open.filter((item) =>
      strict ? needsChangeTestPass(item) : item.status !== "failed" || item.verdict === "related",
    );
    // Fix gets one look at these; what it leaves is a gap, or Verify's to judge.
    const once = [
      ...open.filter((item) => !required.includes(item)),
      ...(repairsBroken ? state.items.filter((item) => item.alreadyBroken) : []),
    ].filter((item) => !asked.has(item.target) || (strict && !item.alreadyBroken));
    const goOn = async (): Promise<void> => {
      // What gets no Fix any more is a gap. What waits goes on waiting.
      recordTestGaps(state, true);
      if (waiting) {
        await this.ctx.save(pipeline, pipeline.backendRevision);
        return;
      }
      await this.host.startStage(pipeline, "verify", "verifying");
    };
    // Nothing is left that stops the build without a Fix.
    const mayGoOn = required.every(
      (item) => strict && item.kind === "check" && item.status === "failed",
    );
    if (required.length === 0 && once.length === 0) {
      delete state.repair;
      await goOn();
      return;
    }
    if (state.repair && state.repair.headRef === state.headRef) {
      if (mayGoOn) {
        goOnUnrepaired(required);
        await goOn();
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
    // A round for gaps alone does not count, but there are no more of them
    // than of the others.
    const forGaps =
      strict && required.length === 0 && once.some((item) => item.alreadyBroken !== true);
    const spent = forGaps ? (state.gapRounds ?? 0) : pipelineRoundsUsed(pipeline);
    if (spent >= pipeline.maxIterations) {
      if (mayGoOn) {
        goOnUnrepaired(required);
        await goOn();
        return;
      }
      await this.ctx.save(pipeline, pipeline.backendRevision);
      throw new Error(
        `Tests still fail or give no result after ${pipeline.maxIterations} fix rounds: ${nameItems(required)}.`,
      );
    }
    if (forGaps) {
      state.gapRounds = (state.gapRounds ?? 0) + 1;
      state.gapIterations = [...(state.gapIterations ?? []), pipeline.iteration + 1];
    }
    await this.returnToFix(pipeline, state, [...required, ...once]);
  }

  private async returnToFix(
    pipeline: BuildPipeline,
    state: ChangeTestState,
    items: ChangeTestItem[],
  ): Promise<void> {
    if (requiresChangeTests(state)) {
      askFixFor(items);
    }
    state.repair = {
      headRef: state.headRef!,
      targets: [
        ...new Set([...(state.repair?.targets ?? []), ...items.map((item) => item.target)]),
      ].slice(-1_000),
    };
    // Tests that waited for the machine keep that time, and wait on after the repair.
    state.status = "finished";
    resumeCapacityWait(state);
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
    const notes = await promptNotesText(this.ctx.storage, pipeline.projectId);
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
