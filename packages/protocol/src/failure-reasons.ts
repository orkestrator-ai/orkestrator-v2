/**
 * Why unread work ended badly: the one fixed list of reasons an environment's
 * record may hold beside a failure, and the few words each is shown as
 * (`docs/architecture/unread-attention.md`, "Why it failed").
 *
 * A stored reason is a code from this list, never text: no prompt, path,
 * account, credential or provider message can reach a record, another machine
 * or the sidebar through it. A cause that is not on the list stores nothing,
 * and the failure keeps its general words. It is never guessed.
 *
 * On the wire a reason is an open string. An older client ignores it, and
 * `failureReason` reads a code this version does not know as none, so both
 * show the general words. Interrupted work keeps the unread reason
 * `agent_failed` for the same sake: a client that predates the code still
 * shows the mark.
 */
import type { BuildPipeline, ResumableBuildPhase } from "./build-pipeline.js";
import type { ProviderFailureReason } from "./provider-failures.js";

/** Work a planned stop of Orkestrator cut off. The code is the whole line, not a failure's cause. */
const INTERRUPTION_WORDS = {
  "interrupted-update": "Interrupted by an app update",
  "interrupted-restart": "Interrupted by a restart",
} as const;

export type InterruptionReason = keyof typeof INTERRUPTION_WORDS;

const CAUSE_WORDS = {
  authentication: "sign-in needed",
  "usage-limit": "usage limit reached",
  "rate-limit": "rate limited",
  billing: "billing problem",
  "model-unavailable": "model unavailable",
  "context-exhausted": "conversation too long",
  "provider-unavailable": "provider unavailable",
  "network-problem": "network problem",
  "connection-lost": "lost connection to the agent",
  "tests-failed": "tests failed",
} as const satisfies Record<Exclude<ProviderFailureReason, "turn-failed">, string> &
  Record<string, string>;

/** The step a build stopped in, when its record names no better cause. */
const STEP_WORDS = {
  "step-environment": "while starting the environment",
  "step-setup": "during setup",
  "step-build": "in the Build step",
  "step-review": "in the Review step",
  "step-fix": "in the Fix step",
  "step-tests": "in the Test step",
  "step-verify": "in the Verify step",
  "step-pull-request": "while opening the pull request",
  "step-conflicts": "while resolving conflicts",
} as const;

export type BuildStepReason = keyof typeof STEP_WORDS;
export type FailureCause = keyof typeof CAUSE_WORDS;

/**
 * A review's failure names itself, because older owners never said which
 * source an environment-wide failure had: `review`, or `review:<cause>`.
 */
export type ReviewFailureReason = "review" | `review:${FailureCause}`;

export type FailureReason =
  InterruptionReason | FailureCause | BuildStepReason | ReviewFailureReason;

const REVIEW_PREFIX = "review:";

const isInterruptionCode = (value: string): value is InterruptionReason =>
  Object.hasOwn(INTERRUPTION_WORDS, value);
const isCauseCode = (value: string): value is FailureCause => Object.hasOwn(CAUSE_WORDS, value);
const isStepCode = (value: string): value is BuildStepReason => Object.hasOwn(STEP_WORDS, value);

/** A stored or received reason, or undefined for anything this version does not know. */
export function failureReason(value: unknown): FailureReason | undefined {
  if (typeof value !== "string") return undefined;
  if (value === "review" || isInterruptionCode(value) || isCauseCode(value) || isStepCode(value))
    return value;
  const cause = reviewCause(value);
  return cause && reviewFailureReason(cause);
}

function reviewCause(value: string): FailureCause | undefined {
  if (!value.startsWith(REVIEW_PREFIX)) return undefined;
  const cause = value.slice(REVIEW_PREFIX.length);
  return isCauseCode(cause) ? cause : undefined;
}

/** Whether the work was cut off by Orkestrator's own update or restart, which is no failure. */
export function isInterruption(reason: unknown): reason is InterruptionReason {
  return typeof reason === "string" && isInterruptionCode(reason);
}

/** A review's failure, with its cause when the review's record has one. */
export function reviewFailureReason(cause?: FailureCause): ReviewFailureReason {
  return cause ? `${REVIEW_PREFIX}${cause}` : "review";
}

/** `lead` ("Agent failed") with the reason's words, or the reason's own line. */
export function withFailureReason(lead: string, value: unknown): string {
  const reason = failureReason(value);
  if (!reason) return lead;
  if (isInterruptionCode(reason)) return INTERRUPTION_WORDS[reason];
  if (isStepCode(reason)) return `${lead} ${STEP_WORDS[reason]}`;
  if (isCauseCode(reason)) return `${lead}: ${CAUSE_WORDS[reason]}`;
  const cause = reviewCause(reason);
  return cause ? `Review failed: ${CAUSE_WORDS[cause]}` : "Review failed";
}

const PHASE_STEPS: Record<ResumableBuildPhase, BuildStepReason> = {
  "creating-environment": "step-environment",
  "starting-environment": "step-environment",
  "waiting-for-setup": "step-setup",
  building: "step-build",
  "preparing-package": "step-review",
  reviewing: "step-review",
  "addressing-findings": "step-fix",
  reworking: "step-fix",
  verifying: "step-verify",
  "creating-pr": "step-pull-request",
  "resolving-conflicts": "step-conflicts",
};

/**
 * The step a build stopped in. In a build that tests after its fixes, the
 * `preparing-package` phase is the Test step.
 */
export function buildStepReason(
  phase: ResumableBuildPhase,
  pipeline: Pick<BuildPipeline, "testOrder">,
): BuildStepReason {
  return phase === "preparing-package" && pipeline.testOrder === "after-fixes"
    ? "step-tests"
    : PHASE_STEPS[phase];
}
