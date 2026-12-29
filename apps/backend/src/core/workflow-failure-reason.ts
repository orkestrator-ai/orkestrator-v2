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
  type FailureCause,
  type FailureReason,
} from "@orkestrator/protocol/failure-reasons";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import { turnFailureCause } from "@orkestrator/protocol/provider-failures";

/**
 * How a workflow words an error its step's session reported. Any other error
 * is Orkestrator's, git's or GitHub's, whose text says nothing about an agent.
 */
const SESSION_FAILURE = /^The [\s\S]+? session failed(?: before this prompt was sent)?: ([\s\S]+)$/;
const SOURCE_CONTROL_ERROR =
  /^(?:(?:git|gh)(?:\s|:)|github\s+(?:api|request)|fatal:\s+authentication failed for|remote:)/i;
/** Orkestrator's own bridge refused the call, which is no provider's answer. */
const BRIDGE_REJECTION = /^[\w-]+ rejected the prompt \(HTTP \d{3}\)/i;

/** The cause a step's session reported, or undefined when the error is not a session's. */
function sessionFailureCause(error: string | undefined): FailureCause | undefined {
  const text = SESSION_FAILURE.exec(error?.trim() ?? "")?.[1]?.trim();
  if (!text || SOURCE_CONTROL_ERROR.test(text) || BRIDGE_REJECTION.test(text)) return undefined;
  return turnFailureCause({ text, allowAmbiguousAuthentication: false });
}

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
