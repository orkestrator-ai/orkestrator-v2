/**
 * Why a build or a Multi Review failed, from its own record, as the reason its
 * environment's unread failure keeps
 * (`docs/architecture/unread-attention.md`, "Why it failed").
 */
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import {
  blockingChangeTestFailures,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import {
  buildStepReason,
  reviewFailureReason,
  type FailureReason,
} from "@orkestrator/protocol/failure-reasons";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import { sessionFailureCause } from "./provider-stop.js";

const testsFailed = (tests: ChangeTestState | undefined): boolean =>
  tests !== undefined && blockingChangeTestFailures(tests).length > 0;

/** The cause where the record has one, else the step the build stopped in. */
export function buildFailureReason(
  pipeline: Pick<BuildPipeline, "phase" | "error" | "failureContext" | "testOrder" | "changeTests">,
): FailureReason | undefined {
  const failure = pipeline.failureContext;
  if (pipeline.phase !== "failed" || !failure) return undefined;
  const step = buildStepReason(failure.phase, pipeline);
  // The Test step's error lists test names, so only its results name a cause.
  if (step === "step-tests") return testsFailed(pipeline.changeTests) ? "tests-failed" : step;
  return (failure.kind !== "interactive-request" && sessionFailureCause(pipeline.error)) || step;
}

/** That it was the review, and the cause where its record has one. */
export function reviewWorkflowFailureReason(
  workflow: Pick<MultiReviewWorkflow, "phase" | "error" | "testing" | "addressFindingsSession">,
): FailureReason {
  if (workflow.phase !== "failed" && workflow.testing?.outcome === "blocked") {
    return reviewFailureReason(testsFailed(workflow.testing.tests) ? "tests-failed" : undefined);
  }
  const session = workflow.addressFindingsSession;
  return reviewFailureReason(
    sessionFailureCause(workflow.error) ??
      (session?.status === "failed" ? sessionFailureCause(session.error) : undefined),
  );
}
