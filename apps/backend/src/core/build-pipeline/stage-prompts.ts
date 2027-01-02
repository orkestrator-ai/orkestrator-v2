import { createHash } from "node:crypto";
import { promptNotesText } from "../prompt-project-notes.js";
import {
  createGitEnvironmentCommandRunner,
  writeEnvironmentReviewArtifact,
} from "../commands/review.js";
/**
 * What each Build Pipeline stage is told when its session opens.
 *
 * The stage contracts live in `prompts.ts`; this reads the
 * inputs they need (project notes, the review instruction, the target branch,
 * the review handoff, the Address report, the pull request a restart updates)
 * and appends the user's per-step instructions after the contract.
 */
import {
  defaultPrTargetBranch,
  resolvePrTargetBranch,
} from "@orkestrator/protocol/git-workflow-prompts";
import { pipelineFollowUps } from "@orkestrator/protocol/build-pipeline-notes";
import { buildTestResults, pullRequestResultRule } from "@orkestrator/protocol/test-results";
import {
  type BuildPipeline,
  type BuildPipelineAgent,
  type PipelineSessionPhase,
  isSupersededPipelineSession,
  pipelineReachedPullRequestStage,
  pendingPrPublication,
  testsRunAfterFixes,
  stepKeyForSessionPhase,
  pipelineReviewTestCoverage,
} from "@orkestrator/protocol/build-pipeline";
import {
  pipelineStepInstructions,
  withBuildStepInstructions,
} from "@orkestrator/protocol/build-pipeline-stage-instructions";
import { withReviewLens } from "@orkestrator/protocol/review-lens-prompt";
import type { ReviewPackageReference } from "@orkestrator/protocol/review-workflow";
import { STRUCTURED_REVIEW_REPORT_JSON_SCHEMA } from "@orkestrator/protocol/structured-review";
import type { JsonSchema } from "@orkestrator/protocol/structured-output";
import { sessionAgent, VERIFICATION_SCHEMA } from "./service-helpers.js";
import { longChecksAvailable } from "./long-checks.js";
import { detachedLongCheckPolicyAllows } from "../native-agent/index.js";
import { forcePushExpectedHead, forcePushUpstream } from "./code-rewind.js";
import {
  addressFindingsReportPrompt,
  addressFindingsValidationInstruction,
  buildPipelineReviewPackageContext,
  buildPrompt,
  reworkPrompt,
  keyInformationInstruction,
  prPrompt,
  pullRequestFollowUpEvidence,
  pushBranchPrompt,
  resolveConflictsPrompt,
  resolveConflictsLocallyPrompt,
  verificationPrompt,
  type ReviewWorktreeSnapshot,
  type ValidationAncestry,
} from "./prompts.js";
import {
  BUILD_PIPELINE_HANDOFF_TAIL_MESSAGES,
  buildReviewHandoffPrompt,
  prependReviewHandoff,
} from "./handoff.js";
import {
  createDiscoveryPrompt,
  REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA,
  REVIEW_PREPARATION_RESULT_JSON_SCHEMA,
} from "../review/index.js";
import type { BuildPipelineContext } from "./context.js";
import {
  roundAddressFindingsSession,
  verificationAddressFindingsReport,
} from "./address-findings-report.js";
import {
  addressFindingsPreExistingFailurePolicy,
  type AddressFindingsPreExistingFailurePolicy,
} from "@orkestrator/protocol/address-findings-pre-existing";
import { readsReviewPackage, usesPackagePreparationSession } from "./stages.js";
import { withReviewerShell } from "../reviewer-shell-instructions.js";
import { IMPLEMENTATION_HANDOVER_JSON_SCHEMA } from "@orkestrator/protocol/implementation-handover";
import { latestFixReport, testedPackagePath } from "./test-step.js";
import {
  buildThenReviewPrompt,
  fixAfterTestPrompt,
  fixFindingsPrompt,
  pullRequestTestResults,
  verifyTestedChangePrompt,
} from "./test-step-prompts.js";

/** A stage's opening prompt, its result schema and the images it is sent with. */
export interface StagePrompt {
  prompt: string;
  schema?: JsonSchema;
  images: BuildPipeline["taskSnapshot"]["images"];
  /**
   * An Address prompt's pre-existing failure policy, read from Settings →
   * Review as the session opens. The supervisor records it on the session so
   * the prompt can be reproduced and Verify reads the same choice.
   */
  addressFindingsPreExistingFailures?: AddressFindingsPreExistingFailurePolicy;
}

export class BuildPipelineStagePrompts {
  constructor(
    private readonly ctx: BuildPipelineContext,
    /** Throws when the package or one of its artifacts changed since it was sealed. */
    private readonly verifyReviewPackage: (
      environmentId: string,
      reviewPackage: ReviewPackageReference,
    ) => Promise<unknown>,
  ) {}

  /**
   * The prompt that opens a stage's session: the stage's own contract, the
   * key information instruction of a stage that keeps the brief, then the
   * user's instructions for the step it runs under (Fix runs under Build).
   *
   * The baseline is passed in rather than probed here: the same observation has
   * to reach both the prompt the verifier reads and the session field the guard
   * later compares against, and two probes could disagree.
   */
  async promptFor(
    pipeline: BuildPipeline,
    phase: PipelineSessionPhase,
    agent: BuildPipelineAgent,
    worktree?: ReviewWorktreeSnapshot,
  ): Promise<StagePrompt> {
    const stage = await this.contractFor(pipeline, phase, agent, worktree);
    const keyInformation = keyInformationInstruction(phase);
    return {
      ...stage,
      prompt: withBuildStepInstructions(
        keyInformation ? `${stage.prompt}\n\n${keyInformation}` : stage.prompt,
        pipelineStepInstructions(pipeline, stepKeyForSessionPhase(phase)),
      ),
    };
  }

  private async contractFor(
    pipeline: BuildPipeline,
    phase: PipelineSessionPhase,
    agent: BuildPipelineAgent,
    worktree?: ReviewWorktreeSnapshot,
  ): Promise<StagePrompt> {
    const notes = await promptNotesText(this.ctx.storage, pipeline.projectId);
    const config = await this.ctx.storage.loadConfig();
    const repository = await this.ctx.storage.getRepositoryConfig(pipeline.projectId);
    const target = defaultPrTargetBranch(repository);
    const reviewTarget = pipeline.reviewPackage?.targetBranch ?? target;
    const testsLast = testsRunAfterFixes(pipeline);
    if (testsLast && phase === "build") {
      return {
        prompt: buildThenReviewPrompt(pipeline, notes, target),
        schema: IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
        images: pipeline.taskSnapshot.images,
      };
    }
    if (phase === "build") {
      return {
        prompt: buildPrompt(pipeline, notes, target),
        schema: usesPackagePreparationSession(pipeline)
          ? undefined
          : REVIEW_PREPARATION_RESULT_JSON_SCHEMA,
        images: pipeline.taskSnapshot.images,
      };
    }
    // Address can mutate workspace evidence after review. Check the package
    // and its artifacts again at every consuming stage, especially verification.
    if (
      (phase === "review" || phase === "address-findings" || phase === "verify") &&
      pipeline.reviewPackage &&
      "kind" in pipeline.reviewPackage
    ) {
      await this.verifyReviewPackage(pipeline.environmentId, pipeline.reviewPackage);
    }
    if (phase === "review") {
      if (!pipeline.reviewPackage) {
        throw new Error("Cannot review without an immutable review package");
      }
      // A single reviewer has no panel position, but it may have a lens: it
      // follows the review contract and precedes the step's instructions.
      const prompt = withReviewLens(
        createDiscoveryPrompt({
          reviewPackage: pipeline.reviewPackage,
          reviewInstruction: config.global.reviewInstruction,
          context: buildPipelineReviewPackageContext(pipeline, notes).context,
          testCoverage: pipelineReviewTestCoverage(pipeline),
          testsRunLater: testsLast,
        }),
        pipeline.steps?.review?.lens,
        pipelineReviewTestCoverage(pipeline),
      );
      return {
        // With a sealed package the turn gets a reviewer's shell, under the
        // policy `prompt-dispatch.ts` sends it with.
        prompt:
          (agent === "opencode" || agent === "codex") && readsReviewPackage(pipeline, "review")
            ? withReviewerShell(agent, prompt, await this.ctx.executionPolicy(pipeline))
            : prompt,
        schema: STRUCTURED_REVIEW_REPORT_JSON_SCHEMA,
        images: pipeline.taskSnapshot.images,
      };
    }
    if (phase === "address-findings") {
      if (!pipeline.structuredReview) {
        throw new Error("Cannot address issues without the structured review");
      }
      const sourceSession = [...pipeline.sessions]
        .reverse()
        .find((session) => session.phase === "review" && !isSupersededPipelineSession(session));
      if (!sourceSession) {
        throw new Error("Cannot address issues without the review session");
      }
      const handoff = buildReviewHandoffPrompt({
        environmentId: pipeline.environmentId,
        sourceAgent: sessionAgent(pipeline, sourceSession),
        destinationAgent: agent,
        sourceSession,
        sourceTranscript: await this.ctx.transcriptCheckpoints.window(
          pipeline.id,
          sourceSession,
          BUILD_PIPELINE_HANDOFF_TAIL_MESSAGES,
        ),
      });
      // The value in force now: a change made while this pipeline was
      // reviewing applies, and the choice is recorded with the session.
      const preExisting = addressFindingsPreExistingFailurePolicy(config.global);
      if (testsLast) {
        return {
          prompt: prependReviewHandoff(
            handoff,
            fixFindingsPrompt(pipeline.structuredReview, pipeline.changeTests, reviewTarget),
          ),
          schema: IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
          images: [],
        };
      }
      return {
        prompt: prependReviewHandoff(
          handoff,
          addressFindingsReportPrompt(
            pipeline.structuredReview,
            addressFindingsValidationInstruction(pipeline.reviewPackage, reviewTarget, preExisting),
          ),
        ),
        schema: REVIEW_ADDRESS_FINDINGS_RESULT_JSON_SCHEMA,
        images: [],
        addressFindingsPreExistingFailures: preExisting,
      };
    }
    if (testsLast && phase === "verify") {
      const fixReport = latestFixReport(pipeline);
      return {
        prompt: verifyTestedChangePrompt({
          task: pipeline.taskSnapshot,
          notes,
          targetBranch: reviewTarget,
          worktree,
          fixReport: fixReport && { kind: "address-findings-result", result: fixReport },
          state: pipeline.changeTests,
          packagePath: testedPackagePath(pipeline),
        }),
        schema: VERIFICATION_SCHEMA,
        images: pipeline.taskSnapshot.images,
      };
    }
    if (testsLast && phase === "rework") {
      return {
        prompt: fixAfterTestPrompt({
          task: pipeline.taskSnapshot,
          notes,
          targetBranch: target,
          verificationFeedback:
            pipeline.verificationResult === "fail" ? pipeline.verificationFeedback : undefined,
          state: pipeline.changeTests,
          packagePath: testedPackagePath(pipeline),
          preExisting: addressFindingsPreExistingFailurePolicy(config.global),
        }),
        schema: IMPLEMENTATION_HANDOVER_JSON_SCHEMA,
        images: pipeline.taskSnapshot.images,
      };
    }
    if (phase === "verify") {
      return {
        prompt: verificationPrompt(
          pipeline,
          notes,
          reviewTarget,
          worktree,
          verificationAddressFindingsReport(pipeline),
          await this.validationAncestry(pipeline, worktree),
          roundAddressFindingsSession(pipeline)?.addressFindingsPreExistingFailures,
          longChecksAvailable(pipeline, await this.detachedChecksAllowed(pipeline)),
        ),
        schema: VERIFICATION_SCHEMA,
        images: pipeline.taskSnapshot.images,
      };
    }
    if (phase === "rework") {
      return {
        prompt: reworkPrompt(
          pipeline,
          notes,
          pipeline.verificationFeedback ?? "The verification did not pass.",
          target,
        ),
        schema: usesPackagePreparationSession(pipeline)
          ? undefined
          : REVIEW_PREPARATION_RESULT_JSON_SCHEMA,
        images: pipeline.taskSnapshot.images,
      };
    }
    if (phase === "package-preparation") {
      // `startReviewPackagePreparation` supplies this stage's prompt and schema.
      throw new Error("Package preparation has no default stage prompt");
    }
    if (phase === "pr") {
      if (pipeline.delivery?.policy === "push-no-pr") {
        const forcePush = forcePushUpstream(pipeline);
        return {
          prompt: pushBranchPrompt(forcePush ? { forcePushUpstream: forcePush } : {}),
          images: [],
        };
      }
      // A repeat PR session must update a known pull request. A local
      // conflict alone does not claim an older PR on a reused environment.
      const shippedBefore = pipelineReachedPullRequestStage(pipeline);
      const existingPullRequestUrl = shippedBefore
        ? ((await this.ctx.storage.getEnvironment(pipeline.environmentId))?.prUrl ?? undefined)
        : undefined;
      const forcePush = forcePushUpstream(pipeline);
      const forcePushExpected = forcePushExpectedHead(pipeline);
      const followUps = pipelineFollowUps(pipeline);
      const evidence = pullRequestFollowUpEvidence(followUps);
      let followUpsPath: string | undefined;
      if (evidence.omitted > 0) {
        const environment = await this.ctx.storage.getEnvironment(pipeline.environmentId);
        if (!environment) throw new Error("PR follow-up workspace is unavailable");
        const contents = Buffer.from(JSON.stringify(evidence.full, null, 2) + "\n");
        const digest = createHash("sha256").update(contents).digest("hex");
        followUpsPath = `.orkestrator/review-artifacts/ship-follow-ups/${digest}.json`;
        await writeEnvironmentReviewArtifact(
          environment,
          createGitEnvironmentCommandRunner(environment, this.ctx.workspaceFence),
          followUpsPath,
          contents,
        );
      }
      return {
        prompt: prPrompt(pipeline.delivery?.targetBranch ?? target, {
          ...(existingPullRequestUrl ? { existingPullRequestUrl } : {}),
          ...(forcePush ? { forcePushUpstream: forcePush } : {}),
          ...(forcePushExpected ? { forcePushExpected } : {}),
          followUps,
          followUpsPath,
          ...(testsLast && pipeline.changeTests
            ? {
                testResults: `${pullRequestTestResults(pipeline.changeTests)}\n\n${pullRequestResultRule(
                  pipeline.changeTests,
                  buildTestResults(pipeline)!,
                )}`,
              }
            : {}),
        }),
        images: [],
      };
    }
    const environment = await this.ctx.storage.getEnvironment(pipeline.environmentId);
    const baseBranch =
      pipeline.delivery?.targetBranch ??
      resolvePrTargetBranch({ environmentBase: environment?.prBaseBranch, repository });
    return {
      prompt: pendingPrPublication(pipeline)
        ? resolveConflictsLocallyPrompt(baseBranch, "pr")
        : resolveConflictsPrompt(baseBranch),
      images: [],
    };
  }

  /**
   * Whether the environment's policy lets this pipeline's Verify hand slow
   * checks to the pipeline. A policy that cannot be read offers nothing: the
   * prompt must not name a tool the session would not have.
   */
  private async detachedChecksAllowed(pipeline: BuildPipeline): Promise<boolean> {
    try {
      return detachedLongCheckPolicyAllows(await this.ctx.executionPolicy(pipeline));
    } catch {
      return false;
    }
  }

  /**
   * Whether the validated commit is in the history of the HEAD Verify starts
   * from. It is checked against the captured HEAD, not the live one, so it
   * describes the same commit the certification baseline names. Undefined when
   * there is nothing to compare or Git cannot say; the verifier then checks
   * the ancestry itself, as before.
   */
  private async validationAncestry(
    pipeline: BuildPipeline,
    worktree: ReviewWorktreeSnapshot | undefined,
  ): Promise<ValidationAncestry | undefined> {
    const headRef = pipeline.reviewPackage?.headRef;
    if (!headRef || !worktree || worktree.status === "unknown") return undefined;
    const head = worktree.head;
    if (headRef.toLowerCase() === head.toLowerCase()) return { headRef, head, isAncestor: true };
    try {
      const result = await this.ctx.invoke<{ isAncestor?: unknown }>(
        "get_environment_commit_ancestry",
        { environmentId: pipeline.environmentId, ancestor: headRef, descendant: head },
      );
      return typeof result?.isAncestor === "boolean"
        ? { headRef, head, isAncestor: result.isAncestor }
        : undefined;
    } catch {
      return undefined;
    }
  }
}
