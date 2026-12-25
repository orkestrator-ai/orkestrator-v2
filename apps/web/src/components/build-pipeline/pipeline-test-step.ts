/**
 * How a build that tests after its fixes reads in the interface: its steps
 * are Build, Review, Fix, Test, Verify and PR. The record keeps the phase and
 * session names the other order uses (`docs/architecture/test-step.md`), so
 * the wording is chosen here.
 */
import {
  isTestStep,
  testsRunAfterFixes,
  type BuildPipeline,
  type ResumableBuildPhase,
} from "@orkestrator/protocol/build-pipeline";
import {
  blockingChangeTestFailures,
  unsettledChangeTests,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type { ReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { passedWithoutTests } from "@orkestrator/protocol/test-results";

/** Step names that differ in this order, by flow node kind. */
const LATER_TITLES = { fix: "Fix", address: "Fix", prepare: "Test" } as const;

export function laterStepTitle(
  pipeline: Pick<BuildPipeline, "testOrder">,
  kind: string,
): string | undefined {
  return testsRunAfterFixes(pipeline)
    ? (LATER_TITLES as Record<string, string | undefined>)[kind]
    : undefined;
}

export type PipelinePhaseWording = "now" | "retry" | "restart";

const LATER_PHASES: Partial<Record<ResumableBuildPhase, Record<PipelinePhaseWording, string>>> = {
  "addressing-findings": {
    now: "Fixing",
    retry: "Retry fix stage",
    restart: "Restart fix stage",
  },
  reworking: { now: "Fixing", retry: "Retry fix stage", restart: "Restart fix stage" },
  "preparing-package": {
    now: "Testing",
    retry: "Retry test stage",
    restart: "Restart test stage",
  },
};

/** A phase's wording in this build, or undefined where both orders say the same. */
export function laterPhaseLabel(
  pipeline: Pick<BuildPipeline, "testOrder">,
  phase: string | undefined,
  wording: PipelinePhaseWording,
): string | undefined {
  return testsRunAfterFixes(pipeline)
    ? LATER_PHASES[phase as ResumableBuildPhase]?.[wording]
    : undefined;
}

/** Whether the build is on, paused in or failed in the Test step. */
export function atTestStep(
  pipeline: Pick<BuildPipeline, "testOrder" | "phase" | "pausedFromPhase" | "failureContext">,
): boolean {
  return (
    isTestStep(pipeline) ||
    (testsRunAfterFixes(pipeline) &&
      pipeline.phase === "failed" &&
      pipeline.failureContext?.phase === "preparing-package")
  );
}

/** The build waits for a person at its Test step, so a reader opens on it. */
export function stoppedAtTestStep(pipeline: Parameters<typeof atTestStep>[0]): boolean {
  return (pipeline.phase === "failed" || pipeline.phase === "paused") && atTestStep(pipeline);
}

/** Whether the recorded results let the build go on to Verify. */
export function changeTestsPassed(state: ChangeTestState | undefined): boolean {
  return (
    state !== undefined &&
    blockingChangeTestFailures(state).length === 0 &&
    unsettledChangeTests(state).length === 0
  );
}

/**
 * Whether a run left a failure behind. A Test step that sent the build back to
 * Fix did not pass, though its run completed; one that Verify followed did.
 * `required`: the build's checks are, so a command that ran no tests failed too.
 */
export function runHasFailure(
  run: Pick<ReviewValidationRun, "results">,
  required: boolean,
): boolean {
  return run.results.some(
    (result) =>
      result.status === "failed" ||
      result.status === "incomplete" ||
      (required && passedWithoutTests(result)),
  );
}
