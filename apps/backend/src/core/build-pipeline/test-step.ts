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
  isRefusedTicketCheck,
  newChangeTestState,
  openChangeTests,
  requiresChangeTests,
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
import {
  holdsReviewPackage,
  PIPELINE_REVIEW_PACKAGE_PREFIX,
} from "@orkestrator/protocol/pipeline-test-order";
import { createLogger } from "@orkestrator/protocol/logger";
import type { JsonSchema } from "@orkestrator/protocol/structured-output";
import {
  createGitEnvironmentCommandRunner,
  writeEnvironmentReviewArtifact,
} from "../commands/review.js";
import { parseReviewPackageReference } from "../review/index.js";
import {
  machineProblemReason,
  nameItems,
  requeueForRetry,
  ticketNamedChecks,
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

/** What a stopped build offers beside another try. */
const ACCEPT_BY_NAME =
  "You can also accept a named check in the Test step, with a reason, to go on without it";

const MACHINE_PAUSE = "Paused: a problem on this machine, not a failing test.";

/** For commands of the ticket Orkestrator does not run: no step can settle those. */
const refusedText = (items: readonly ChangeTestItem[]): string =>
  `The ticket asks for checks Orkestrator did not run: ${nameItems(items, 5)}. Run them yourself if they matter, then accept each one in the Test step, with a reason, to go on.`;

/** What still stops a build at the Test step, or undefined once nothing does. */
export function testStopReason(state: ChangeTestState): string | undefined {
  const open = openChangeTests(state);
  if (open.length === 0) return undefined;
  const refused = open.filter(isRefusedTicketCheck);
  const rest = open.filter((item) => !isRefusedTicketCheck(item));
  const machine = machineProblemReason(state);
  if (machine) {
    return `${MACHINE_PAUSE} ${machine} Put it right and resume to run them again. ${ACCEPT_BY_NAME}.${refused.length > 0 ? ` ${refusedText(refused)}` : ""}`;
  }
  return [
    "Paused: checks this change needs have no pass.",
    rest.length > 0 ? `${nameItems(rest, 5)}. ${ACCEPT_BY_NAME}.` : "",
    refused.length > 0 ? refusedText(refused) : "",
  ]
    .filter(Boolean)
    .join(" ");
}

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
    const state = pipeline.changeTests ?? newChangeTestState(pipeline.testRules);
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
    const advanced = await advanceChangeTests(this.subject(pipeline), {
      invoke: (command, args) => this.ctx.invoke(command, args),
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
    if (advanced.kind === "settled") {
      await this.finish(pipeline);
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
      // A Linear or GitHub issue is text other people can write.
      ticketChecks: ticketNamedChecks(pipeline.taskSnapshot, {
        external: pipeline.source !== undefined && pipeline.source.type !== "kanban",
      }),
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
        const notes = (await this.ctx.storage.kanban.getProjectNotes(pipeline.projectId)).content;
        return buildPipelineReviewPackageContext(pipeline, notes).limitations;
      },
    };
  }

  /** Every entry has its result, or none can be had: Verify, or back to Fix. */
  private async finish(pipeline: BuildPipeline): Promise<void> {
    const state = pipeline.changeTests!;
    state.status = "finished";
    const strict = requiresChangeTests(state);
    if (strict && machineProblemReason(state)) {
      // Nothing in the code repairs this, so Fix is not asked.
      delete state.repair;
      await this.pause(pipeline, testStopReason(state)!);
      return;
    }
    const config = await this.ctx.storage.loadConfig();
    const repairsBroken = addressFindingsPreExistingFailurePolicy(config.global) === "repair";
    const asked = new Set(state.repair?.targets ?? []);
    const unsettled = unsettledChangeTests(state);
    // Only the user settles these, so Fix is not asked about them.
    const refused = strict ? unsettled.filter(isRefusedTicketCheck) : [];
    const open = unsettled.filter((item) => !refused.includes(item));
    const goOn = async (): Promise<void> => {
      // What Fix was asked stays on the record, so a resume does not ask it again.
      if (refused.length > 0) await this.pause(pipeline, testStopReason(state)!);
      else await this.host.startStage(pipeline, "verify", "verifying");
    };
    const failed = blockingChangeTestFailures(state);
    // Fix has to resolve these however often they come back. A failure whose
    // cause is unclear is one of them, unless the build predates that rule.
    const blocks = (item: ChangeTestItem): boolean => strict || item.verdict === "related";
    const required = [...open, ...failed.filter(blocks)];
    // Fix gets one look at these; what it leaves, Verify judges.
    const once = [
      ...failed.filter((item) => !blocks(item)),
      ...(repairsBroken ? state.items.filter((item) => item.alreadyBroken) : []),
    ].filter((item) => !asked.has(item.target));
    if (required.length === 0 && once.length === 0) {
      if (refused.length === 0) delete state.repair;
      await goOn();
      return;
    }
    if (state.repair && state.repair.headRef === state.headRef) {
      if (required.length === 0) {
        await goOn();
        return;
      }
      // Another round on the same commit ends the same way. Resume asks again.
      delete state.repair;
      await this.pause(
        pipeline,
        `${FIX_CHANGED_NOTHING_MESSAGE} ${nameItems(required, 5)}. Resume to send them to Fix again, restart an earlier step, or cancel the build.${strict ? ` ${ACCEPT_BY_NAME}.` : ""}`,
      );
      return;
    }
    if (pipeline.iteration >= pipeline.maxIterations) {
      if (required.length === 0) {
        await goOn();
        return;
      }
      await this.ctx.save(pipeline, pipeline.backendRevision);
      throw new Error(
        `Tests still fail or give no result after ${pipeline.maxIterations} fix rounds: ${nameItems(required)}.${strict ? ` ${ACCEPT_BY_NAME}.` : ""}`,
      );
    }
    await this.returnToFix(pipeline, state, [...required, ...once]);
  }

  /** Stops at the Test step for the user. */
  private async pause(pipeline: BuildPipeline, reason: string): Promise<void> {
    pipeline.pausedFromPhase = "preparing-package";
    pipeline.phase = "paused";
    pipeline.pauseCause = "supervisor";
    pipeline.error = reason;
    await this.ctx.save(pipeline, pipeline.backendRevision);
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
