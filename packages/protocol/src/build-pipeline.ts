import {
  isAddressFindingsPreExistingFailurePolicy,
  type AddressFindingsPreExistingFailurePolicy,
} from "./address-findings-pre-existing.js";
import {
  DEFAULT_REVIEW_TEST_COVERAGE_MODE,
  isReviewTestCoverageMode,
  type ReviewTestCoverageMode,
} from "./review-test-coverage.js";
import { isWorkspaceGitBaseline, type WorkspaceGitBaseline } from "./workspace-guard.js";
import { isReviewValidationRun, type ReviewValidationRun } from "./review-validation.js";
import { isPipelineLongCheckList, type PipelineLongCheck } from "./build-pipeline-long-checks.js";
import { isChangeTestState, type ChangeTestState } from "./change-tests.js";
import {
  isPipelineSessionActivity,
  type PipelineSessionActivity,
} from "./build-pipeline-session-activity.js";
import { isStructuredReviewReport, type StructuredReviewReport } from "./structured-review.js";
import { isPersistedReviewPackage, type PersistedReviewPackage } from "./review-workflow.js";
import {
  isValidationFailureSummary,
  type ValidationFailureSummary,
} from "./validation-failure-triage.js";
import {
  REVIEW_FANOUT_MAX_REVIEWERS,
  REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS,
  REVIEW_FANOUT_MIN_REVIEWERS,
  isReviewFanoutState,
  isReviewPanelOverlap,
  type ReviewFanoutState,
  type ReviewPanelOverlapV1,
} from "./review-fanout.js";
import {
  AGENT_INTERACTION_KINDS,
  AGENT_INTERACTION_LIMITS,
  AGENT_INTERACTION_PROVIDERS,
  isAgentInteractionPolicy,
  isAgentInteractionWorkflowSummary,
  isWithinTextLowerBound,
  type AgentInteractionKind,
  type AgentInteractionProvider,
  type AgentInteractionWorkflowSummary,
} from "./agent-interactions.js";
import { isWorkflowResultSubmissionState } from "./workflow-results.js";
import {
  isBuildPipelineKeyInformation,
  type BuildPipelineKeyInformation,
} from "./build-pipeline-key-information.js";
import {
  ACCEPTANCE_CRITERION_STATUSES,
  DELIVERY_POLICY_LABELS,
  effectiveDeliveryPolicy,
  isAcceptanceCriterionStatus,
  isDeliveryPolicy,
  isTicketKind,
  sectionsFromTicketText,
  TICKET_SECTION_LIMITS,
  type AcceptanceCriterionStatus,
  type DeliveryPolicy,
  type TicketKind,
} from "./ticket-sections.js";
import { isNativeAgentModelSubstitution } from "./native-agent.js";
import {
  PIPELINE_ADDRESS_FINDINGS_REPORT_KIND,
  isPipelineAddressFindingsResult,
  type PipelineAddressFindingsReportKind,
  type PipelineAddressFindingsResult,
} from "./build-pipeline-address-findings-report.js";
import { isBuildStepInstructions } from "./build-pipeline-stage-instructions.js";
import {
  BUILD_STEP_KEYS,
  MAX_BUILD_PIPELINE_ITERATIONS,
  type BuildStepKey,
} from "./build-pipeline-steps.js";
import {
  isPipelineBuildOutcome,
  type PipelineBuildOutcome,
} from "./build-pipeline-build-outcome.js";
import { isReviewLens, type ReviewLens } from "./review-lens.js";
import { planDecisions } from "./worker-plans.js";

export const BUILD_PIPELINE_VERSION = 2;

/**
 * Every platform the native agent service runs. The name is historical: the
 * same union keys native sessions everywhere, so it includes platforms that
 * may not run a pipeline step (`isPipelineQualifiedAgent`).
 */
export type BuildPipelineAgent =
  "claude" | "opencode" | "codex" | "cursor" | "grok" | "pi" | "antigravity";

/** The one list every agent check is built from. */
export const BUILD_PIPELINE_AGENTS: readonly BuildPipelineAgent[] = Object.freeze([
  "claude",
  "opencode",
  "codex",
  "cursor",
  "grok",
  "pi",
  "antigravity",
]);

/**
 * Native platforms that may not run a build pipeline step or Multi Review.
 *
 * Antigravity is an interactive platform whose structured-result delivery and
 * terminal outcome have not been qualified against the pinned `agy` runtime
 * (docs/architecture/agent-engines.md, "Antigravity"). Registering a platform
 * must not qualify it for unattended workflows.
 */
export const PIPELINE_UNQUALIFIED_AGENTS: readonly BuildPipelineAgent[] = Object.freeze([
  "antigravity",
]);

/**
 * The first agent a start request names that may not run a pipeline step,
 * across its build agent, step rows, reviewers and review preparation.
 */
export function unqualifiedPipelineAgent(input: {
  agentType: BuildPipelineAgent;
  steps?: Partial<Record<string, { agent?: BuildPipelineAgent } | undefined>>;
  reviewers?: readonly { agent?: BuildPipelineAgent }[];
  reviewPreparation?: { agent?: BuildPipelineAgent };
}): BuildPipelineAgent | undefined {
  const named = [
    input.agentType,
    ...Object.values(input.steps ?? {}).map((step) => step?.agent),
    ...(input.reviewers ?? []).map((reviewer) => reviewer.agent),
    input.reviewPreparation?.agent,
  ];
  return named.find(
    (agent): agent is BuildPipelineAgent =>
      agent !== undefined && PIPELINE_UNQUALIFIED_AGENTS.includes(agent),
  );
}

/** Whether `value` may run a build pipeline step (see `PIPELINE_UNQUALIFIED_AGENTS`). */
export function isPipelineQualifiedAgent(
  value: unknown,
): value is Exclude<BuildPipelineAgent, "antigravity"> {
  return (
    BUILD_PIPELINE_AGENTS.includes(value as BuildPipelineAgent) &&
    !PIPELINE_UNQUALIFIED_AGENTS.includes(value as BuildPipelineAgent)
  );
}

export type BuildPipelineEnvironmentType = "containerized" | "local";

export type BuildPipelineNetworkAccessMode = "restricted" | "full";

export interface BuildPipelinePortMapping {
  containerPort: number;
  hostPort: number;
  protocol: "tcp" | "udp";
}

/**
 * Environment shaping a launcher chose before the pipeline existed.
 *
 * The pipeline creates its own environment, so a launcher that also collects a
 * name, a network mode or port mappings has nowhere else to put them. Absent
 * fields keep the pipeline's own defaults: a name derived from the task title,
 * and a restricted network for containers.
 */
export interface BuildPipelineEnvironmentOptions {
  name?: string;
  networkAccessMode?: BuildPipelineNetworkAccessMode;
  portMappings?: BuildPipelinePortMapping[];
}

export const MAX_BUILD_PIPELINE_PORT_MAPPINGS = 64;

export type TaskSnapshotImage = {
  filename: string;
  data: string;
};

/** One acceptance criterion as the pipeline started with it. */
export interface TaskSnapshotCriterion {
  /** The ticket's own criterion id, so Verify results can be written back. */
  id: string;
  /** Full original text, including legacy criteria beyond the tool input limit. */
  text: string;
}

export type TaskSnapshot = {
  /** Source timestamp when the owning backend froze the content. */
  sourceRevision?: string;
  title: string;
  description: string;
  acceptanceCriteria: string;
  comments: Array<{ text: string }>;
  images: TaskSnapshotImage[];
  /** Supplementary guidance captured at a coordinator launch. */
  coordinatorBrief?: string;
  /** The ticket's kind. Absent on snapshots taken before kinds existed. */
  kind?: TicketKind;
  /**
   * The criteria Verify checks, with the ticket's ids. Absent on snapshots
   * taken before this existed and when the ticket was not found; see
   * {@link taskSnapshotCriteria}.
   */
  acceptanceCriteriaItems?: TaskSnapshotCriterion[];
};

/**
 * The criteria Verify checks for this snapshot. A snapshot without stored
 * items has them derived from its text, deterministically, so the verify
 * prompt and the inspector agree on the ids.
 */
export function taskSnapshotCriteria(snapshot: TaskSnapshot): TaskSnapshotCriterion[] {
  if (snapshot.acceptanceCriteriaItems) {
    return snapshot.acceptanceCriteriaItems.slice(0, TICKET_SECTION_LIMITS.maxAcceptanceCriteria);
  }
  // The same derivation a legacy ticket gets, so criteria a description lists
  // under its own heading are checked too.
  return (
    sectionsFromTicketText(snapshot.description ?? "", snapshot.acceptanceCriteria ?? "", {
      now: "1970-01-01T00:00:00.000Z",
    }).acceptanceCriteria ?? []
  )
    .slice(0, TICKET_SECTION_LIMITS.maxAcceptanceCriteria)
    .map(({ id, text }) => ({ id, text }));
}

/** Verify's judgement of one criterion, as the session stores it. */
export interface PipelineCriterionResult {
  id: string;
  status: AcceptanceCriterionStatus;
  /** At most {@link TICKET_SECTION_LIMITS.maxEvidenceLength} characters. */
  evidence: string;
}

function isPipelineCriterionResult(value: unknown): value is PipelineCriterionResult {
  return (
    isRecord(value) &&
    isNonBlankString(value.id) &&
    value.id.length <= 64 &&
    isAcceptanceCriterionStatus(value.status) &&
    typeof value.evidence === "string" &&
    value.evidence.length <= TICKET_SECTION_LIMITS.maxEvidenceLength
  );
}

function isPipelineCriterionResults(value: unknown): value is PipelineCriterionResult[] {
  return (
    Array.isArray(value) &&
    value.length <= TICKET_SECTION_LIMITS.maxAcceptanceCriteria &&
    value.every(isPipelineCriterionResult)
  );
}

export type BuildPhase =
  | "creating-environment"
  | "starting-environment"
  | "waiting-for-setup"
  | "building"
  | "reviewing"
  | "addressing-findings"
  | "verifying"
  | "reworking"
  | "preparing-package"
  | "creating-pr"
  | "resolving-conflicts"
  | "paused"
  | "complete"
  | "failed";

export type ResumableBuildPhase = Exclude<BuildPhase, "paused" | "complete" | "failed">;
/**
 * The stage a pipeline session runs. `package-preparation` is the dedicated
 * review-package preparation session ({@link REVIEW_PACKAGE_SESSION_LABEL}),
 * which runs while the pipeline is `preparing-package`.
 */
export type PipelineSessionPhase =
  | "build"
  | "review"
  | "address-findings"
  | "verify"
  | "rework"
  | "package-preparation"
  | "pr"
  | "resolve-conflicts";

/**
 * Durable handoff from an explicit UI restart to the background supervisor.
 *
 * Package preparation restarts as `review-package`, never as a `session`
 * restart: its session needs the preparation prompt. `implementationPhase` is
 * the round's implementation step (Build in the first round, Rework after
 * it); the preparation and the validation it plans run `preparing-package`.
 */
export type PipelineRestartRequest =
  | { kind: "session"; phase: Exclude<PipelineSessionPhase, "package-preparation"> }
  | { kind: "review-package"; implementationPhase: "build" | "rework" }
  | { kind: "validation"; implementationPhase: "build" | "rework" };

/**
 * Durable handoff from an explicit UI skip to the background supervisor: the
 * stage that was stopped, whose successor the supervisor opens next. Package
 * preparation cannot be skipped: the review reads the package it prepares.
 */
export type PipelineSkipRequest = {
  phase: Exclude<PipelineSessionPhase, "pr" | "resolve-conflicts" | "package-preparation">;
};

/**
 * One restart that rewound the pipeline to an earlier point of its loop.
 *
 * Restarting a step returns the pipeline to that step's own round
 * (`iteration`) and phase. Every session at or after that point is kept but
 * marked with this rewind's {@link id} in {@link PipelineSession.supersededBy}:
 * it is history, readable but excluded from the live loop, results and
 * verdicts. The code is not rewound; the new run continues on the current
 * worktree.
 */
export interface PipelineRewind {
  /** Named by {@link PipelineSession.supersededBy} on every session it superseded. */
  id: string;
  at: string;
  /** Where the pipeline was when the restart was requested. */
  fromPhase: BuildPhase;
  fromIteration: number;
  /** The round the pipeline rewound to. */
  iteration: number;
  /** The step that runs again; an earlier step of the same round when its inputs were gone. */
  step: PipelineRestartRequest;
  /** The session the restart named, when it named one. */
  sessionKey?: string;
  /** How many sessions this rewind superseded. */
  supersededSessions: number;
  /** Validation evidence invalidated by this rewind, retained with its history. */
  validationRun?: ReviewValidationRun;
  /** Replacement generation used to deduplicate current-step validation restarts. */
  replacementValidationRunId?: string;
  /** Set when the user also reset the worktree to the step's starting commit. */
  code?: PipelineCodeRewind;
}

/**
 * The worktree reset a "Rewind code to here" made alongside its rewind.
 *
 * The branch was moved from {@link from} to {@link to} with `git reset --hard`
 * after the user confirmed the commits it drops. The old tip stays reachable
 * at {@link backupRef}, so the dropped commits can be recovered.
 */
export interface PipelineCodeRewind {
  /** Durable reset intent; cleared only after Git and the restart record agree. */
  pending?: boolean;
  /** HEAD before the reset. */
  from: string;
  /** The commit the rewound step started from, HEAD after the reset. */
  to: string;
  /** Commits between {@link to} and {@link from} that left the branch. */
  droppedCommits: number;
  /** A ref under `refs/orkestrator/` that keeps {@link from} reachable. */
  backupRef: string;
  /**
   * The branch's upstream when it had one, and how many of its commits are not
   * in {@link to}. A non-zero count means the next push must force-push (with
   * lease) to update the existing branch and pull request.
   */
  upstream?: string;
  upstreamCommitsDropped?: number;
}

/** Commits a code-rewind preview lists; the total is reported separately. */
export const MAX_CODE_REWIND_PREVIEW_COMMITS = 50;
/** Uncommitted paths a code-rewind preview names when it refuses a dirty worktree. */
export const MAX_CODE_REWIND_PREVIEW_PATHS = 20;
/** Longest commit subject a code-rewind preview carries. */
export const MAX_CODE_REWIND_COMMIT_SUBJECT_LENGTH = 200;

/** What "Rewind code to here" would do, shown before the user confirms it. */
export interface BuildPipelineCodeRewindPreview {
  pipelineId: string;
  /** The session key of the step the code would rewind to. */
  sessionKey: string;
  /** The round the step belongs to. */
  iteration: number;
  /** The commit the step started from. */
  targetCommit?: string;
  /** The worktree HEAD the preview read; the confirmed rewind must still find it. */
  head?: string;
  /** Commits the reset drops, newest first, at most {@link MAX_CODE_REWIND_PREVIEW_COMMITS}. */
  commits: { sha: string; subject: string }[];
  commitCount: number;
  /** The branch's upstream and how many of its commits a force push would remove. */
  upstream?: { ref: string; droppedCommits: number };
  /** The environment's pull request, when this pipeline shipped one. */
  pullRequest?: { url: string; state: string };
  /** Uncommitted paths that block the reset, at most {@link MAX_CODE_REWIND_PREVIEW_PATHS}. */
  uncommittedPaths?: string[];
  /** Why the rewind cannot run now; the confirmation is disabled when set. */
  blocked?: string;
}

/**
 * What an older forward pass's validation run keeps once a later pass
 * replaced {@link BuildPipeline.validationRun}: enough for its Prepare node's
 * chips and a read-only Tests view. Output is not kept; its files belong to
 * the environment and may not outlive the run.
 */
export interface PipelineValidationSummary {
  /** The run's own id (`ReviewValidationRun.id`). */
  runId: string;
  /** The round the run validated. */
  iteration: number;
  /** A run archived while planned or running was stopped, so it reads `cancelled`. */
  status: "completed" | "cancelled" | "failed";
  /** The commit the plan was discovered at. */
  headRef: string;
  startedAt: string;
  completedAt?: string;
  /** Bounded to {@link MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH}. */
  error?: string;
  /** Set when the user skipped the run. */
  skipped?: boolean;
  commands: PipelineValidationCommandSummary[];
  /**
   * The failing tests the run's review package classified
   * (`ReviewPackageReference.failureSummary`). The loop breaker compares
   * rounds with it, and other pipelines on the same merge-base read it.
   */
  failures?: ValidationFailureSummary;
}

export interface PipelineValidationCommandSummary {
  id: string;
  /** Bounded to {@link MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH}. */
  command: string;
  /** What ran instead of {@link command}, when that differed; bounded like it. */
  executedCommand?: string;
  status: ReviewValidationRun["results"][number]["status"];
  exitCode: number | null;
  /** Running time; {@link queuedMs} is not in it. */
  durationMs: number;
  /** Time it waited for the machine; absent when the run recorded none. */
  queuedMs?: number;
}

/** The newest replaced validation runs a record keeps; older summaries are dropped. */
export const MAX_PIPELINE_VALIDATION_HISTORY = 20;
/** The longest command line or error a validation summary copies. */
export const MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH = 1_000;

/**
 * One round's accepted consolidated review report, kept so restarting that
 * round's Address can rerun alone after a later round replaced
 * {@link BuildPipeline.structuredReview}.
 */
export interface PipelineRoundReviewReport {
  iteration: number;
  /** The review (or consolidation) session that filed the report. */
  sessionKey: string;
  report: StructuredReviewReport;
}

/**
 * Bytes of serialized reports {@link BuildPipeline.roundReviewReports} may hold
 * in total. The oldest rounds' copies are dropped first; a report larger than
 * the budget is not copied, and restarting its Address reruns the review.
 */
export const MAX_PIPELINE_ROUND_REVIEW_REPORT_BYTES = 1024 * 1024;
/** Rounds run from 0 to `maxIterations`, so a record has at most this many. */
export const MAX_PIPELINE_ROUND_REVIEW_REPORTS = 11;

/** The newest rewinds a record keeps; older entries are dropped, their sessions stay superseded. */
export const MAX_PIPELINE_REWINDS = 50;
/** The longest verification rationale copied onto a verify session. */
export const MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH = 16_000;

/** Whether a rewind superseded this session: history, never the live run. */
export function isSupersededPipelineSession(
  session: Pick<PipelineSession, "supersededBy"> | undefined,
): boolean {
  return session?.supersededBy !== undefined;
}

export { BUILD_STEP_KEYS, type BuildStepKey } from "./build-pipeline-steps.js";

/**
 * The harness, model and reasoning effort one step runs under.
 *
 * Held per step rather than per pipeline because a build may run one agent and
 * its review another. {@link BuildPipeline.agentType} stays the build step's
 * agent: that is the one the environment's default is configured for.
 */
export interface BuildStepConfig {
  agent: BuildPipelineAgent;
  model?: string;
  reasoningEffort?: string;
  /** Fast/Normal choice retained for exact prompt recovery. */
  fastMode?: boolean;
  /**
   * The user's own instructions for this step, at most 16 KiB of UTF-8
   * (`MAX_BUILD_STEP_INSTRUCTIONS_BYTES`). Rendered as a framed
   * section after the stage's contract (`build-pipeline-stage-instructions.ts`);
   * Fix reads Build's.
   */
  instructions?: string;
  /**
   * A reviewer's focus (`review-lens.ts`): read on the review step and on each
   * `reviewers` entry only, and dropped from every other step when stored.
   * Rendered after the reviewer's panel position and before its instructions.
   */
  lens?: ReviewLens;
}

export type BuildStepConfigs = Partial<Record<BuildStepKey, BuildStepConfig>>;

/**
 * The reviewers the review step fans out to.
 *
 * One entry is the single-reviewer pipeline this has always been. More than one
 * turns the review stage into the same fan-out Multi Review runs: every
 * reviewer answers the structured-review contract independently against one
 * pinned worktree state, and a consolidation turn merges their reports into the
 * single {@link BuildPipeline.structuredReview} the address stage already
 * consumes. Nothing downstream of the review stage learns that there was more
 * than one reviewer.
 *
 * Held apart from `steps.review` because a step is one decision and this is a
 * list. `steps.review` remains the first reviewer, so a launcher that knows
 * nothing about fan-out still configures reviewer one.
 */
export const MAX_BUILD_PIPELINE_REVIEWERS = REVIEW_FANOUT_MAX_REVIEWERS;

/**
 * The effective reviewer list for a pipeline.
 *
 * A pipeline started before fan-out existed has no `reviewers`, so its review
 * step is the whole list. Reading it through here means no caller has to decide
 * what an absent list means.
 */
export function pipelineReviewerConfigs(
  pipeline: Pick<BuildPipeline, "reviewers" | "steps" | "agentType">,
): BuildStepConfig[] {
  if (pipeline.reviewers && pipeline.reviewers.length > 0) return pipeline.reviewers;
  return [pipeline.steps?.review ?? { agent: pipeline.agentType }];
}

/** True when the review stage has to run the shared reviewer fan-out. */
export function usesReviewFanout(
  pipeline: Pick<BuildPipeline, "reviewers" | "steps" | "agentType">,
): boolean {
  return pipelineReviewerConfigs(pipeline).length > 1;
}

/**
 * Backend label for one independent fan-out reviewer.
 *
 * Classic one-model reviews keep the distinct `Review Session` label, so the
 * build tab can tell the two apart without an extra session field.
 */
export function pipelineIndependentReviewLabel(index: number): string {
  return `Review ${index + 1}`;
}

const INDEPENDENT_REVIEW_LABEL = /^Review (\d+)$/;

/**
 * Zero-based reviewer slot encoded in {@link pipelineIndependentReviewLabel}.
 *
 * Identity stays attached to that slot even when an earlier reviewer never
 * created a session, or when a retry leaves leftover tiles in the same
 * iteration.
 */
export function pipelineIndependentReviewSlot(label: string): number | null {
  const match = INDEPENDENT_REVIEW_LABEL.exec(label);
  if (!match) return null;
  const slot = Number(match[1]) - 1;
  return Number.isInteger(slot) && slot >= 0 ? slot : null;
}

export function isPipelineIndependentReviewLabel(label: string): boolean {
  return pipelineIndependentReviewSlot(label) !== null;
}

/**
 * Which configured step owns a session phase.
 *
 * Every phase maps to its own step except two. `rework` re-implements against
 * verification feedback, which is build work, and it has no launcher control of
 * its own. Falling back to a repository default there would ignore the harness
 * the user just chose for the build. `package-preparation` runs under
 * {@link BuildPipeline.reviewPreparation} when one is configured, and
 * otherwise under the Address Findings step.
 */
export function stepKeyForSessionPhase(phase: PipelineSessionPhase): BuildStepKey {
  if (phase === "rework") return "build";
  if (phase === "package-preparation") return "address-findings";
  return phase;
}

/** How much of the workspace a stage may touch. */
export type BuildExecutionMode = "plan" | "build";

/**
 * The execution mode a session phase runs under on one harness.
 *
 * Validation in any phase may write compiler output, snapshots, coverage data,
 * generated artifacts, or tool caches. Every unattended pipeline session
 * therefore runs in build mode on every harness. Phase prompts remain
 * responsible for forbidding source edits and commits in review-only stages.
 */
export function executionModeForSessionPhase(
  _phase: PipelineSessionPhase,
  _agent: BuildPipelineAgent,
): BuildExecutionMode {
  return "build";
}

/**
 * The one declaration both the schema and the guard are built from.
 *
 * Sharing the *schema object* alone would not have prevented drift: a guard
 * that hardcoded its own field list would still fall silently out of step the
 * day a field is added here. Deriving both from this map is what makes the
 * contract single-sourced.
 */
const VERIFICATION_VERDICT_FIELDS = {
  complete: "boolean",
  rationale: "string",
} as const satisfies Record<string, "boolean" | "string">;

type VerificationVerdictField = keyof typeof VERIFICATION_VERDICT_FIELDS;
type VerificationVerdictFieldType<T extends "boolean" | "string"> = T extends "boolean"
  ? boolean
  : string;

/** Verify's judgement of one ticket criterion, as the model reports it. */
export interface VerificationCriterionVerdict {
  id: string;
  status: AcceptanceCriterionStatus;
  evidence: string;
}

/**
 * The verification turn's answer: did the committed branch meet the ticket,
 * and how did each acceptance criterion fare?
 *
 * Shared rather than declared at the point of use so the supervisor that
 * enforces the schema and the transcript that renders the answer cannot drift
 * apart — a renderer guessing at the shape would silently fall back to raw JSON
 * the day a field is added.
 *
 * `acceptanceCriteria` is required by the schema the provider enforces, but a
 * verdict without it still parses: a verify turn started before the field
 * existed answers in the old two-field shape.
 */
export type VerificationVerdict = {
  -readonly [Field in VerificationVerdictField]: VerificationVerdictFieldType<
    (typeof VERIFICATION_VERDICT_FIELDS)[Field]
  >;
} & { acceptanceCriteria?: VerificationCriterionVerdict[] };

const VERIFICATION_VERDICT_FIELD_ENTRIES = Object.entries(VERIFICATION_VERDICT_FIELDS) as [
  VerificationVerdictField,
  "boolean" | "string",
][];

// No `maxItems`: several providers' structured output rejects or strips it
// (see structured-review/budgets.ts). The guard enforces the bound instead.
const VERIFICATION_CRITERIA_SCHEMA = Object.freeze({
  type: "array",
  items: Object.freeze({
    type: "object",
    additionalProperties: false,
    required: Object.freeze(["id", "status", "evidence"]),
    properties: Object.freeze({
      id: Object.freeze({ type: "string" }),
      status: Object.freeze({ type: "string", enum: ACCEPTANCE_CRITERION_STATUSES }),
      evidence: Object.freeze({ type: "string" }),
    }),
  }),
});

/**
 * Frozen because the supervisor hands this exact object to the provider that
 * constrains the turn; a consumer mutating it would change what the model is
 * asked for everywhere at once.
 */
const VERIFICATION_VERDICT_REQUIRED = Object.freeze([
  ...VERIFICATION_VERDICT_FIELD_ENTRIES.map(([field]) => field),
  "acceptanceCriteria",
]);
const VERIFICATION_VERDICT_PROPERTIES = Object.freeze({
  ...Object.fromEntries(
    VERIFICATION_VERDICT_FIELD_ENTRIES.map(([field, type]) => [field, Object.freeze({ type })]),
  ),
  acceptanceCriteria: VERIFICATION_CRITERIA_SCHEMA,
});

export const VERIFICATION_VERDICT_SCHEMA: Record<string, unknown> = Object.freeze({
  type: "object",
  additionalProperties: false,
  required: VERIFICATION_VERDICT_REQUIRED,
  properties: VERIFICATION_VERDICT_PROPERTIES,
});

function isVerificationCriterionVerdict(value: unknown): value is VerificationCriterionVerdict {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).length === 3 &&
    typeof record.id === "string" &&
    isAcceptanceCriterionStatus(record.status) &&
    typeof record.evidence === "string"
  );
}

/**
 * Exactly the contract fields and nothing else, so an unrelated payload that
 * happens to carry a `complete` flag is not mistaken for a verification
 * verdict. The key count mirrors the schema's `additionalProperties: false`;
 * the old two-field shape is the one allowed omission.
 */
export function isVerificationVerdict(value: unknown): value is VerificationVerdict {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const hasCriteria = record.acceptanceCriteria !== undefined;
  if (
    Object.keys(record).length !==
    VERIFICATION_VERDICT_FIELD_ENTRIES.length + (hasCriteria ? 1 : 0)
  ) {
    return false;
  }
  if (
    hasCriteria &&
    !(
      Array.isArray(record.acceptanceCriteria) &&
      record.acceptanceCriteria.length <= TICKET_SECTION_LIMITS.maxAcceptanceCriteria &&
      record.acceptanceCriteria.every(isVerificationCriterionVerdict)
    )
  ) {
    return false;
  }
  return VERIFICATION_VERDICT_FIELD_ENTRIES.every(([field, type]) => typeof record[field] === type);
}

/** A verdict in the shape written before per-criterion results existed. */
export function isLegacyVerificationVerdict(value: unknown): boolean {
  return (
    isVerificationVerdict(value) &&
    (value as Record<string, unknown>).acceptanceCriteria === undefined
  );
}

/**
 * The session's per-criterion results from a verdict: one entry per snapshot
 * criterion, in snapshot order. A criterion the verdict skipped is recorded as
 * not checked, never as passed; ids the snapshot does not have are dropped.
 * Old verdicts explicitly leave every snapshot criterion not checked.
 */
export function verificationCriterionResults(
  criteria: readonly TaskSnapshotCriterion[],
  verdict: VerificationVerdict,
): PipelineCriterionResult[] {
  const reported = new Map((verdict.acceptanceCriteria ?? []).map((entry) => [entry.id, entry]));
  const limit = TICKET_SECTION_LIMITS.maxEvidenceLength;
  return criteria.map(({ id }) => {
    const entry = reported.get(id);
    if (!entry) {
      return { id, status: "not-checked", evidence: "Verify did not report on this criterion." };
    }
    const evidence = entry.evidence.trim();
    return {
      id,
      status: entry.status,
      evidence: evidence.length <= limit ? evidence : `${evidence.slice(0, limit - 1)}…`,
    };
  });
}

/**
 * Display label the backend assigns to the dedicated review-package session,
 * whose phase is `package-preparation`.
 *
 * Fan-out and review-preparation pipelines create that session every round;
 * single-review pipelines reuse the build or rework session instead, and open
 * the dedicated one only to prepare again. Callers that need to recognize
 * every preparation turn should use {@link isReviewPackagePreparationSession}.
 */
export const REVIEW_PACKAGE_SESSION_LABEL = "Package Preparation Session";

/**
 * The label of a delivery session that only pushes (`push-no-pr`). It runs in the
 * `pr` phase, so retry, restart, pause and the transcript work as for PR creation,
 * but it opens no pull request: {@link pipelineReachedPullRequestStage} is what
 * tells the two apart.
 */
export const BRANCH_PUSH_SESSION_LABEL = "Branch Push Session";

export function isBranchPushSession(session: Pick<PipelineSession, "phase" | "label">): boolean {
  return session.phase === "pr" && session.label === BRANCH_PUSH_SESSION_LABEL;
}

/**
 * Whether the pipeline ran a PR session beyond an unpublished conflict. A pull
 * request on the environment without one belongs to a reused environment, not
 * to this pipeline.
 */
export function pipelineReachedPullRequestStage(
  pipeline: Pick<BuildPipeline, "sessions">,
): boolean {
  return pipeline.sessions.some(
    (session) =>
      session.phase === "pr" &&
      session.prPublication !== "conflict" &&
      !isBranchPushSession(session),
  );
}

/**
 * The newest live PR session. A reverse scan rather than `findLast`: this
 * file is compiled by bridges whose TypeScript library predates ES2023.
 */
export function latestPrSession(
  pipeline: Pick<BuildPipeline, "sessions">,
): PipelineSession | undefined {
  for (let index = pipeline.sessions.length - 1; index >= 0; index -= 1) {
    const session = pipeline.sessions[index]!;
    if (session.phase === "pr" && !isSupersededPipelineSession(session)) return session;
  }
  return undefined;
}

/** A local resolution must hand back to the PR stage, including across retries. */
export function pendingPrPublication(pipeline: Pick<BuildPipeline, "sessions">): boolean {
  return latestPrSession(pipeline)?.prPublication === "conflict";
}

/** Forgets a PR session's publication evidence, so the next finish checks again. */
export function clearPrPublication(session: PipelineSession): void {
  delete session.prPublication;
  delete session.prPublishedHead;
  delete session.prRemoteHead;
  delete session.prCheckedAt;
  delete session.prTrackedBaseline;
}

/**
 * What the latest passing Verify decided, from the ticket's policy at that
 * moment. Once set, a policy edit no longer affects this run; a restart at or
 * before Verify clears it and the next pass decides again.
 */
export interface PipelineDelivery {
  policy: DeliveryPolicy;
  decidedAt: string;
  /** The configured base selected for the current PR attempt. */
  targetBranch?: string;
  /** `commit-only`: uncommitted non-ignored paths left in the worktree. */
  uncommittedPaths?: number;
}

function isPipelineDelivery(value: unknown): value is PipelineDelivery {
  return (
    isRecord(value) &&
    isDeliveryPolicy(value.policy) &&
    isIsoDate(value.decidedAt) &&
    (value.targetBranch === undefined ||
      (value.policy === "open-pr" &&
        typeof value.targetBranch === "string" &&
        value.targetBranch.trim().length > 0)) &&
    (value.uncommittedPaths === undefined ||
      (Number.isSafeInteger(value.uncommittedPaths) && (value.uncommittedPaths as number) >= 0))
  );
}

/**
 * How a finished run that opened no pull request ended, in one sentence, for
 * the ticket, the pipeline view and the coordinator. Undefined for `open-pr`.
 */
export function pipelineDeliverySummary(
  delivery: Pick<PipelineDelivery, "policy" | "uncommittedPaths">,
): string | undefined {
  if (delivery.policy === "push-no-pr") {
    return "The branch was pushed and no pull request was opened.";
  }
  if (delivery.policy !== "commit-only") return undefined;
  const uncommitted = delivery.uncommittedPaths ?? 0;
  return [
    "The commits were kept in the environment: nothing was pushed and no pull request was opened.",
    uncommitted > 0
      ? `${uncommitted} uncommitted ${uncommitted === 1 ? "path also remains" : "paths also remain"} in the worktree.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * The note for a ticket whose policy now differs from what the run already
 * decided, or undefined when the run still follows the ticket. A cancelled run
 * delivers nothing, so an edit cannot come too late for it.
 */
export function pipelineDeliveryTooLateNote(
  pipeline: Pick<BuildPipeline, "delivery" | "phase" | "error"> &
    Partial<Pick<BuildPipeline, "pausedFromPhase">>,
  ticketPolicy: DeliveryPolicy | undefined,
): string | undefined {
  if (pipeline.phase === "complete" || pipeline.phase === "failed") return undefined;
  const phase = pipeline.phase === "paused" ? pipeline.pausedFromPhase : pipeline.phase;
  const legacyShip = phase === "creating-pr" || phase === "resolving-conflicts";
  const delivery = pipeline.delivery ?? (legacyShip ? { policy: "open-pr" as const } : undefined);
  if (!delivery || pipeline.error?.startsWith("Build cancelled")) return undefined;
  const wanted = effectiveDeliveryPolicy(ticketPolicy);
  if (wanted === delivery.policy) return undefined;
  return `Too late for this build: Verify has already passed and it went ahead with "${DELIVERY_POLICY_LABELS[delivery.policy]}", which this change cannot undo. "${DELIVERY_POLICY_LABELS[wanted]}" applies to the next build, or after restarting this one from Verify.`;
}

export const PIPELINE_TRANSCRIPT_REFERENCE_VERSION = 1;

/**
 * Control-record pointer to a session's separately stored display transcript.
 *
 * The transcript chunks and their manifest are committed before the workflow
 * record that references them, so a reference always names a manifest
 * revision that was durable when the reference was written. Everything here is
 * small and content-free; the body is read on demand.
 */
export interface PipelineTranscriptReference {
  version: typeof PIPELINE_TRANSCRIPT_REFERENCE_VERSION;
  /** Provider session whose display transcript the stored record holds. */
  sdkSessionId: string;
  /** Committed manifest revision this workflow record points at. */
  manifestRevision: number;
  /** Display revision of that manifest; equals the session's `messageRevision`. */
  revision: number;
  /** Messages retained in the stored transcript. */
  messageCount: number;
  /** Serialized bytes retained in the stored transcript. */
  bytes: number;
  /**
   * False when some messages could not be retained (one message beyond the
   * chunk bound, or history beyond the per-session bound). The workflow record
   * and its dispatch evidence are saved either way.
   */
  complete: boolean;
  /** Messages the stored transcript omits when {@link complete} is false. */
  omittedMessages?: number;
  committedAt: string;
}

export function isPipelineTranscriptReference(
  value: unknown,
): value is PipelineTranscriptReference {
  return (
    isRecord(value) &&
    value.version === PIPELINE_TRANSCRIPT_REFERENCE_VERSION &&
    typeof value.sdkSessionId === "string" &&
    value.sdkSessionId.length > 0 &&
    Number.isSafeInteger(value.manifestRevision) &&
    (value.manifestRevision as number) >= 1 &&
    isNonNegativeInteger(value.revision) &&
    isNonNegativeInteger(value.messageCount) &&
    isNonNegativeInteger(value.bytes) &&
    typeof value.complete === "boolean" &&
    (value.omittedMessages === undefined || isNonNegativeInteger(value.omittedMessages)) &&
    isIsoDate(value.committedAt)
  );
}

export interface PipelineSession {
  /** Preparation result contract retained across turn completion and mail follow-ups. */
  validationPlan?: boolean;
  /** One durable continuation after a provider restart cut the turn short. */
  restartContinuationSent?: boolean;
  /** Times this stage turn was resent after the weekly limit stopped it. */
  usageLimitResends?: number;
  /**
   * The one automatic reminder to submit a missing tool-mode result was
   * already spent, so a stage that ignores it fails instead of looping.
   */
  resultReminderSent?: boolean;
  /**
   * The agent's turn ended but background work it started is still live or owes
   * a continuation. `status` stays `running` because the stage is not finished,
   * so this is what says no model turn is in progress: nothing can be steered,
   * and a user message goes out as a new turn.
   */
  awaitingBackgroundWork?: boolean;
  /**
   * What the agent is doing that the transcript does not show: its background
   * tasks and, while a turn runs, what that turn is busy with. Taken from the
   * provider snapshot the supervisor reads on each pass, so the stage view can
   * draw what an interactive tab draws. Bounded; see `PipelineSessionActivity`.
   */
  activity?: PipelineSessionActivity;
  /** Earliest next try for a user message the bridge refused during that wait. */
  backgroundMessageRetryAt?: string;
  backgroundMessageRefusal?: string;
  phase: PipelineSessionPhase;
  /**
   * The harness this session was created on.
   *
   * Recorded because steps may run different agents: status, transcript and
   * abort calls have to reach the provider that actually owns the session, and
   * `agentType` alone only describes the build step. Absent on snapshots written
   * before per-step harnesses existed, which fall back to `agentType`.
   */
  agent?: BuildPipelineAgent;
  /** True when an absent model is deliberately unpinned, rather than legacy metadata. */
  modelSelectionResolved?: boolean;
  /** Exact prompt-level selection, retained so ambiguous dispatch can retry faithfully. */
  model?: string;
  /**
   * Set when {@link model} replaced a configured default the runtime reported
   * it cannot serve, such as an OpenCode provider this login has not
   * connected. Shown on the stage so the substitution is never silent.
   */
  modelSubstitution?: import("./native-agent.js").NativeAgentModelSubstitution;
  reasoningEffort?: string;
  /** Fast/Normal choice retained for exact prompt recovery. */
  fastMode?: boolean;
  /**
   * Request ids of the recent agent-mail turns the pipeline gave this session
   * (newest 20), recorded in the same save that journals each one, so a
   * delivery claimed before a restart can be told apart from one never sent.
   */
  mailDeliveries?: string[];
  /** Persisted interaction authority for backend-owned workflow sessions. */
  origin?: import("./agent-interactions.js").AgentInteractionOrigin;
  interactionPolicy?: import("./agent-interactions.js").AgentInteractionPolicy;
  /** Plans the coordinator accepted or sent back in this step, newest last. */
  planDecisions?: import("./worker-plans.js").PlanDecision[];
  iteration: number;
  sessionKey: string;
  sdkSessionId: string;
  /** Original prompt tab retained as the first Build attempt after promotion. */
  adoptedFromTabId?: string;
  /** The session was created with a policy the container worker can enforce. */
  detachedLongChecksAllowed?: boolean;
  /** Immutable original Build handoff, retained across later brief updates. */
  adoptedBuildNotes?: import("./build-pipeline-key-information.js").KeyInformationPatch;
  /** Immutable admission identity, retained when the transcript leaves the snapshot. */
  adoptedAttemptDigest?: string;
  status: "running" | "idle" | "error";
  startedAt: string;
  /** End of this stage attempt, retained for settled runtime presentation. */
  completedAt?: string;
  /**
   * Cumulative provider-session token usage, the latest the provider reported.
   * Written while the turn runs, on the transcript persist cadence, and at turn
   * end, for every stage session: reviewers mirror their fan-out record, every
   * other stage is metered from the pipeline's own status observation.
   */
  tokenCount?: number;
  /** Bounded terminal observations waiting for delayed cumulative usage. */
  usageFinalizationPolls?: number;
  /** The reviewer's prompt-cache read count; see `ReviewerRecord.cacheReadTokens`. */
  cacheReadTokens?: number;
  label: string;
  /**
   * Display transcript body.
   *
   * The backend no longer keeps it in the workflow control record: bodies live
   * in separately stored chunks named by {@link transcript}. A record written
   * before that split still carries the array inline and is read through the
   * backend's legacy adapter until it is migrated. Clients attach the body they
   * fetched here for rendering only.
   */
  messages?: unknown[];
  /** Display revision of the committed transcript; bumps on every checkpoint. */
  messageRevision?: number;
  /**
   * Cheap change detector for the committed transcript: a fixed-size digest of
   * the length plus the tail entry, which is what an append-or-stream-the-last-
   * entry transcript actually varies. Records written before the digest form
   * carry the raw key, which the backend normalizes to the same digest.
   */
  messagesFingerprint?: string;
  /** Versioned reference to the separately stored display transcript. */
  transcript?: PipelineTranscriptReference;
  /**
   * Content-free reason (for example `quota`) the newest observed transcript
   * could not be stored, so {@link transcript} is older than the provider's.
   * The workflow still advanced; the next successful checkpoint clears it.
   */
  transcriptCheckpointError?: string;
  /**
   * Structured request identity recovered from a legacy inline transcript for
   * a session that predates {@link structuredRequestId}. Persisted when the
   * transcript moves out of the control record so recovery never needs to read
   * transcript bodies. Deliberately separate from `structuredRequestId`, whose
   * presence also classifies review-package preparation turns.
   */
  legacyStructuredRequestId?: string;
  /** Last time a transcript-only delta was persisted, used to throttle writes. */
  messagesPersistedAt?: string;
  /** Start of the current provider turn, used by liveness and stall timing. */
  turnStartedAt?: string;
  /** Stable structured-output key for review and verification turns. */
  structuredRequestId?: string;
  /** Result channel selected when this session's structured attempt was admitted. */
  resultTransport?: import("./workflow-results.js").WorkflowResultTransport;
  /** Bounded backend-projected delivery state for the tool-mode result slot. */
  resultSubmission?: import("./workflow-results.js").WorkflowResultSubmissionState;
  /**
   * Accepted report produced by this review session.
   *
   * Kept on the session so a multi-model build can render every independent
   * reviewer and its consolidation after the live fan-out record is retired.
   * The backend discards these copies when the next review attempt starts, so
   * report payloads do not accumulate across retries and fix-loop iterations.
   * Optional for snapshots written before per-session reports existed.
   */
  reviewReport?: StructuredReviewReport;
  /**
   * Reviewer overlap in a consolidation session's {@link reviewReport}. Kept
   * here because the fan-out record that computed it is dropped afterwards,
   * and, like {@link tokenCount}, kept when the report copy is discarded.
   */
  reviewOverlap?: ReviewPanelOverlapV1;
  /**
   * Issues by severity in the report this session filed. Unlike
   * {@link reviewReport}, it is kept when the report copy is discarded, so a
   * superseded review pass still says what it found. Optional: absent for a
   * session that filed no report and for snapshots written before it existed.
   */
  reviewIssueCounts?: PipelineReviewIssueCounts;
  /**
   * How a fan-out reviewer's attempt ended. The live fan-out record holds the
   * reviewer's status only while its pass runs; this keeps the outcome once
   * that record is retired. Absent while the reviewer runs, for non-reviewer
   * sessions, and for snapshots written before it existed.
   */
  reviewerOutcome?: PipelineReviewerOutcome;
  /** Identity of a full fan-out launch, shared by its reviewers and consolidation. */
  reviewPassId?: string;
  /** Failed reviewers that never acquired a provider session, retained on consolidation. */
  sessionlessReviewers?: PipelineSessionlessReviewer[];
  /** This consolidation was discarded by a reviewer retry; its result is no longer usable. */
  superseded?: boolean;
  /** The user skipped this stage; the pipeline moved on without its result. */
  skipped?: boolean;
  /**
   * The worktree changed during this review. The review carried on and its report
   * stands; this says the report may not describe the code as it is now.
   */
  reviewWorktreeChanged?: boolean;
  reviewWorkspaceBaseline?: WorkspaceGitBaseline;
  /**
   * The {@link PipelineRewind.id} of the restart that superseded this session.
   *
   * Set on the restarted step's old session and on every session after it
   * when a restart rewinds the pipeline. The session stays in the record so
   * its transcript is readable, but the live loop, results, verdicts and
   * late tool submissions ignore it. Absent on live sessions and on records
   * written before rewinds existed. Distinct from {@link superseded}, which
   * only marks a consolidation a reviewer retry replaced inside one pass.
   */
  supersededBy?: string;
  /** When {@link supersededBy} was set. */
  supersededAt?: string;
  /**
   * The worktree HEAD when this step started, best effort. "Rewind code to
   * here" resets the branch to it. Absent when the probe failed, for fan-out
   * reviewers and consolidation, and on records written before it existed.
   */
  headAtStart?: string;
  /** PR preflight handoff, or proof of push while waiting for GitHub to index it. */
  prPublication?: "conflict" | "pushed";
  /**
   * The workspace commit the publication check judged. A `pushed` proof holds
   * only while the workspace and origin still have this commit, and GitHub's
   * mergeability counts only when the pull request's head is this commit.
   */
  prPublishedHead?: string;
  /**
   * Origin's commit for the branch at the publication check; absent when the
   * branch was not on origin. Equal to {@link prPublishedHead} when the session
   * pushed before it stopped, which consumes a code rewind's force-push.
   */
  prRemoteHead?: string;
  /** When the publication check first recorded {@link prPublishedHead}; bounds the wait for GitHub. */
  prCheckedAt?: string;
  /**
   * SHA-256 of the tracked paths that were already uncommitted when this
   * session handed a conflict to the resolver. Paths in this set are not
   * resolution work, so they do not block the return to the PR stage.
   */
  prTrackedBaseline?: string;
  /**
   * The verdict this verify session returned, kept so a rewind to the fix
   * that followed it can hand that fix its own round's feedback. The pipeline
   * fields hold only the newest verdict. Absent on other phases and on
   * records written before it existed.
   */
  verificationResult?: "pass" | "fail";
  /** At most {@link MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH} characters. */
  verificationFeedback?: string;
  /**
   * Verify's result for each criterion of the snapshot, by id, in snapshot
   * order. Absent on other phases, on records written before it existed, and
   * when the verdict did not report criteria.
   */
  acceptanceCriteriaResults?: PipelineCriterionResult[];
  /**
   * The result kind this Address session was opened to submit
   * (`build-pipeline-address-findings-report.ts`). It is the recorded marker of the
   * typed Address → Verify handoff: Verify reads {@link addressFindingsResult} from a
   * session that has it, and the last assistant text from an Address session
   * without it (one started before the typed handoff existed). Absent on other
   * phases.
   */
  addressFindingsReportKind?: PipelineAddressFindingsReportKind;
  /**
   * The bounded copy of the `address-findings-result` this Address session submitted and
   * the backend accepted. Absent until then, on other phases, and on Address
   * sessions without {@link addressFindingsReportKind}.
   */
  addressFindingsResult?: PipelineAddressFindingsResult;
  /**
   * The bounded report of a Build or Fix turn in a build that tests after its
   * fixes. The test list it came with is on {@link BuildPipeline.changeTests}.
   */
  implementationReport?: PipelineAddressFindingsResult;
  /**
   * What this Address session was told to do with recorded failures that
   * already fail on the base branch, from Settings → Review when it opened
   * (`address-findings-pre-existing.ts`). Verify of the same round reads it.
   * Absent on other phases and on records written before it existed, which
   * read as `excuse`.
   */
  addressFindingsPreExistingFailures?: AddressFindingsPreExistingFailurePolicy;
  /**
   * How strongly this review session was told to ask for tests
   * (`review-test-coverage.ts`). Absent on other phases and on records written
   * before it existed, which were `strict`.
   */
  reviewTestCoverage?: ReviewTestCoverageMode;
  /**
   * The Build turn's decision on whether review and the stages after it run
   * (`build-pipeline-build-outcome.ts`). Absent when the agent reported none,
   * which continues as before, and on other phases.
   */
  buildOutcome?: PipelineBuildOutcome;
  /**
   * Why this session's attempt failed, at most
   * {@link MAX_PIPELINE_SESSION_ERROR_LENGTH} characters. Set for a fan-out
   * reviewer or stage that failed, retained when the pipeline moves on.
   */
  error?: string;
  /**
   * Whether the backend is still waiting for this request's schema result or
   * has validated and accepted it.
   *
   * Provider activity cannot answer this: pause and cancellation both leave a
   * session idle without making its last schema-shaped progress message
   * authoritative. Optional so snapshots written before this field still load.
   */
  structuredResultStatus?: "pending" | "accepted";
  /**
   * Immutable Git state captured before a guarded turn starts: a verification
   * turn, or a single review over an immutable package (the read-only guard,
   * `apps/backend/src/core/workspace-read-only-guard.ts`).
   *
   * Verification may write ignored compiler output and caches, but its result
   * is certified only if HEAD and the set of Git-visible uncommitted paths stay
   * unchanged. Addressing can leave paths in this baseline; verification must
   * preserve them. Persisting it keeps the guard valid across backend restarts.
   * A panel review keeps one baseline for the whole pass on
   * `reviewFanout.workspaceBaseline` instead.
   */
  validationHeadAtStart?: string;
  validationWorktreeStatusAtStart?: "clean" | "dirty" | "unknown";
  validationUncommittedPathsAtStart?: string[];
  /**
   * Content fingerprint of the worktree (HEAD, status, diff and untracked
   * files) taken when the first fix attempt in this iteration started and
   * carried across retries and restarts of that stage.
   *
   * A fix that leaves the worktree byte-identical would send the same code
   * back through review and verification, which repeats the same verdict until
   * the iteration cap. Comparing against this at the end of the turn lets the
   * supervisor pause instead. All attempts' copies are cleared once compared,
   * and absent when the initial probe could not establish a fingerprint, which
   * disables the check for that stage.
   */
  reworkWorktreeFingerprintAtStart?: string;
  /**
   * First tick at which this session was idle with no structured result yet.
   * A turn that ends without ever producing one would otherwise poll forever.
   */
  structuredWaitStartedAt?: string;
  /**
   * How many times this session has been asked to re-emit a structured report
   * that failed contract validation.
   *
   * Counted on the session rather than the pipeline because a repair replaces
   * one session's report: a retried or later review stage opens a new session
   * and starts from zero, while a model that cannot satisfy the contract inside
   * this one is stopped after a bounded number of attempts.
   */
  structuredReportRepairAttempts?: number;
  /** Durable, content-free interaction totals for this stage attempt. */
  interactionSummary?: AgentInteractionWorkflowSummary;
  /** Convenience projection used by stage badges and completion summaries. */
  autoDeclineCount?: number;
  /** Reviewer-visible history owned by the workflow, not by provider cards. */
  interactionTranscript?: PipelineInteractionTranscriptEntry[];
  /**
   * Sticky record that this session produced, or is producing, the review-package
   * plan. Live `structuredRequestId` / `structuredResultStatus` are cleared when
   * a queued user message is dispatched and are also stamped on resume of an
   * ordinary build, so they cannot be the durable classification.
   */
  producedReviewPackagePlan?: boolean;
}

/** Issue counts by severity, as a review session's report filed them. */
export interface PipelineReviewIssueCounts {
  P0: number;
  P1: number;
  P2: number;
}

export type PipelineReviewerOutcome = "completed" | "failed" | "cancelled";

/** Bounded history for a failed reviewer without a mirrored pipeline session row. */
export interface PipelineSessionlessReviewer {
  startFailed?: boolean;
  id: string;
  slot: number;
  agent: BuildPipelineAgent;
  model?: string;
  reasoningEffort?: string;
  /** The Fast/Normal choice the slot launched with, so a later rerun keeps it. */
  fastMode?: boolean;
  error: string;
}

function isPipelineSessionlessReviewer(value: unknown): value is PipelineSessionlessReviewer {
  return (
    isRecord(value) &&
    isNonBlankString(value.id) &&
    value.id.length <= 128 &&
    (value.startFailed === undefined || typeof value.startFailed === "boolean") &&
    isNonNegativeInteger(value.slot) &&
    value.slot < MAX_BUILD_PIPELINE_REVIEWERS &&
    BUILD_PIPELINE_AGENTS.includes(value.agent as BuildPipelineAgent) &&
    (value.model === undefined || (isNonBlankString(value.model) && value.model.length <= 256)) &&
    (value.reasoningEffort === undefined ||
      (isNonBlankString(value.reasoningEffort) && value.reasoningEffort.length <= 128)) &&
    (value.fastMode === undefined || typeof value.fastMode === "boolean") &&
    isNonBlankString(value.error) &&
    value.error.length <= MAX_PIPELINE_SESSION_ERROR_LENGTH
  );
}

/** The longest per-session error kept on the record. */
export const MAX_PIPELINE_SESSION_ERROR_LENGTH = 2_000;

/** Counts a report's issues by severity. */
export function pipelineReviewIssueCounts(report: {
  issues: readonly { severity: "P0" | "P1" | "P2" }[];
}): PipelineReviewIssueCounts {
  const counts: PipelineReviewIssueCounts = { P0: 0, P1: 0, P2: 0 };
  for (const issue of report.issues) counts[issue.severity] += 1;
  return counts;
}

/** Normalizes an error to nonblank, bounded text for {@link PipelineSession.error}. */
export function boundedPipelineSessionError(error: string): string {
  const trimmed = error.trim() || "Provider failed without an error message";
  return trimmed.length <= MAX_PIPELINE_SESSION_ERROR_LENGTH
    ? trimmed
    : `${trimmed.slice(0, MAX_PIPELINE_SESSION_ERROR_LENGTH - 1)}…`;
}

function isPipelineReviewIssueCounts(value: unknown): value is PipelineReviewIssueCounts {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value.P0) &&
    isNonNegativeInteger(value.P1) &&
    isNonNegativeInteger(value.P2)
  );
}

/**
 * Whether this session is the turn that produced the review-package plan.
 *
 * The dedicated session runs in the `package-preparation` phase. The
 * default single-review path reuses a build or rework session and records that
 * with {@link PipelineSession.producedReviewPackagePlan}. Older snapshots
 * without that field still fall back to live structured-request bookkeeping,
 * but only on the single-review path: fan-out and explicit review-preparation
 * pipelines stamp those fields on resume of ordinary build turns.
 */
export function isReviewPackagePreparationSession(
  session:
    | Pick<
        PipelineSession,
        | "label"
        | "phase"
        | "producedReviewPackagePlan"
        | "structuredRequestId"
        | "structuredResultStatus"
      >
    | undefined,
  pipeline?: Pick<
    BuildPipeline,
    "reviewers" | "steps" | "agentType" | "reviewPreparation" | "testOrder"
  >,
): boolean {
  if (!session) return false;
  if (session.phase === "package-preparation") return true;
  if (session.phase !== "build" && session.phase !== "rework") return false;
  // These turns hand over a test list; the backend prepares the package.
  if (pipeline && testsRunAfterFixes(pipeline)) return false;
  if (session.producedReviewPackagePlan === true) return true;
  if (pipeline && (usesReviewFanout(pipeline) || pipeline.reviewPreparation)) {
    return false;
  }
  return session.structuredRequestId !== undefined || session.structuredResultStatus !== undefined;
}

/** Whether this build runs its tests once, after the fixes. */
export function testsRunAfterFixes(pipeline: Pick<BuildPipeline, "testOrder">): boolean {
  return pipeline.testOrder === "after-fixes";
}

/**
 * Whether the build is on (or paused in) the Test step. In a build that tests
 * after the fixes the `preparing-package` phase is only ever that step: its
 * review package needs no session or run of its own.
 */
export function isTestStep(
  pipeline: Pick<BuildPipeline, "testOrder" | "phase" | "pausedFromPhase">,
): boolean {
  return (
    testsRunAfterFixes(pipeline) &&
    (pipeline.phase === "paused" ? pipeline.pausedFromPhase : pipeline.phase) ===
      "preparing-package"
  );
}

/**
 * The active work of package preparation once it planned a validation run:
 * the run itself, or preparing again when the run was cancelled or a review
 * retry asked for a new package. Both happen in the `preparing-package`
 * phase, after the preparation session that planned the run. In a build that
 * tests after the fixes, that phase is the Test step from start to end.
 */
export function reviewValidationStage(
  pipeline: Pick<
    BuildPipeline,
    | "validationRun"
    | "reviewPackage"
    | "reviewRetryRequested"
    | "skippedValidationRunId"
    | "testOrder"
  >,
  phase: ResumableBuildPhase | undefined,
): "validation" | "review-package" | null {
  if (testsRunAfterFixes(pipeline) && phase === "preparing-package") {
    return pipeline.reviewRetryRequested ? "review-package" : "validation";
  }
  if (!pipeline.validationRun || pipeline.reviewPackage || phase !== "preparing-package") {
    return null;
  }
  if (pipeline.reviewRetryRequested) return "review-package";
  // A skipped run is sealed with the results it had, even once it is cancelled.
  if (pipeline.skippedValidationRunId === pipeline.validationRun.id) return "validation";
  return pipeline.validationRun.status === "cancelled" ? "review-package" : "validation";
}

export interface PipelineInteractionTranscriptQuestion {
  prompt: string;
  options: string[];
}

export interface PipelineInteractionTranscriptEntry {
  /** Stable provider interaction identity; also makes recording idempotent. */
  id: string;
  provider: AgentInteractionProvider;
  kind: AgentInteractionKind;
  phase: PipelineSessionPhase;
  requestedAt: number;
  resolvedAt: number;
  outcome: "auto-declined-headless";
  title: string;
  body?: string;
  questions: PipelineInteractionTranscriptQuestion[];
}

/**
 * Crash-recovery envelope written after the journal claim and before touching
 * the provider. It intentionally contains presentation labels only: exact
 * provider values, answers, commands, paths and form values never enter it.
 */
export interface PendingPipelineInteractionResolution {
  journalId: string;
  sessionKey: string;
  sessionId: string;
  interactionId: string;
  provider: AgentInteractionProvider;
  kind: AgentInteractionKind;
  phase: PipelineSessionPhase;
  requestedAt: number;
  claimedAt: number;
  action: "decline-and-continue" | "deny-and-fail";
  title: string;
  body?: string;
  questions: PipelineInteractionTranscriptQuestion[];
}

/** A message the user sent into a running pipeline, awaiting dispatch. */
export interface PipelineUserMessage {
  id: string;
  text: string;
  createdAt: string;
}

/** A message the user steered into a running turn, kept until its fate is known. */
export interface PipelineUserSteer extends PipelineUserMessage {
  requestId: string;
  /**
   * The turn holds it and the agent has not read it. The supervisor asks the
   * provider until it is read (removed) or proven unread (back to the queue).
   * Absent: it may have been delivered, and is kept for inspection only.
   */
  waiting?: {
    /** The provider session and turn it was handed to. */
    sessionId: string;
    runId?: string;
    /** Passes the finished turn has been held for it. */
    checks?: number;
  };
}

/**
 * What became of a queued message the user asked to steer into the running turn:
 * - `steered`: it is in the turn and out of the queue. If the turn stops before
 *   the agent reads it, it returns to the queue;
 * - `queued`: nothing was sent and it is still queued;
 * - `next-turn`: there was no running turn to steer, so it stays queued and goes
 *   out as a new turn;
 * - `unconfirmed`: it may have reached the agent, so it left the queue rather
 *   than risk a second delivery;
 * - `gone`: it had already left the queue, as the agent's next turn.
 */
export type PipelineQueuedSteerDelivery =
  "steered" | "queued" | "next-turn" | "unconfirmed" | "gone";

export const MAX_PIPELINE_USER_MESSAGES = 20;
export const MAX_PIPELINE_USER_MESSAGE_LENGTH = 16_000;
export { MAX_BUILD_PIPELINE_ITERATIONS } from "./build-pipeline-steps.js";

export type BuildPipelineSource =
  | { type: "kanban"; taskId: string }
  | {
      type: "linear";
      issueId: string;
      issueIdentifier: string;
      issueUrl?: string;
      status?: string;
      teamKey?: string;
      updatedAt?: string;
    }
  | {
      type: "github";
      repositoryOwner: string;
      repositoryName: string;
      issueNumber: number;
      issueUrl: string;
      status: string;
      updatedAt?: string;
    };

export type CompletionCommentStatus = "posting" | "posted" | "failed";
export type PipelineFailureKind = "prompt-dispatch" | "stage-transition" | "interactive-request";

export interface PipelineFailureContext {
  validationPlan?: boolean;
  phase: ResumableBuildPhase;
  kind: PipelineFailureKind;
  sessionId?: string;
  prompt?: string;
  useTaskImages?: boolean;
  requestId?: string;
  structuredReview?: boolean;
  resultTransport?: import("./workflow-results.js").WorkflowResultTransport;
}

export interface PipelineReconnectAttempt extends PipelineFailureContext {
  id: string;
  startedAt: string;
  /**
   * The harness that was unreachable.
   *
   * Recorded because steps may run different agents: a stage transition
   * resolves the *next* step's provider before it records that step's session,
   * so the failure belongs to a harness no session names yet. Without this the
   * supervisor clears the attempt as soon as the *previous* stage's still-healthy
   * harness answers, which restarts the reconnect deadline on every retry and
   * leaves the pipeline retrying an unreachable bridge forever. Absent on
   * attempts written before per-step harnesses existed.
   */
  agent?: BuildPipelineAgent;
}

/** Durable rollback for a user message refused while background work owns the session. */
export interface PipelineBackgroundMessage {
  message: PipelineUserMessage;
  context?: PipelineFailureContext;
  stallWarning?: BuildPipeline["stallWarning"];
  session: Pick<
    PipelineSession,
    | "validationPlan"
    | "structuredRequestId"
    | "structuredResultStatus"
    | "structuredWaitStartedAt"
    | "turnStartedAt"
    | "completedAt"
    | "usageFinalizationPolls"
  >;
}

export interface PipelinePromptAttempt {
  backgroundMessage?: PipelineBackgroundMessage;
  /** Version 1 distinguishes newly prepared attempts from legacy ambiguous sends. */
  dispatchVersion?: 1;
  /** Persist the preparation contract so a restart dispatches the same schema. */
  validationPlan?: boolean;
  id: string;
  sessionId: string;
  requestId: string;
  phase: ResumableBuildPhase;
  prompt: string;
  useTaskImages: boolean;
  structuredReview?: boolean;
  resultTransport?: import("./workflow-results.js").WorkflowResultTransport;
  startedAt: string;
  /**
   * Written durably just before the send, so a later pass knows the prompt may
   * have reached the provider and re-sends it under the same id only on the
   * provider's proof that it did not (`absent`). Only a versioned attempt
   * without this timestamp is known to be prepared and safe to send immediately.
   */
  dispatchingAt?: string;
}

/** The mode one round's review started with. */
export interface PipelineReviewTestCoverage {
  iteration: number;
  mode: ReviewTestCoverageMode;
}

function isPipelineReviewTestCoverage(value: unknown): value is PipelineReviewTestCoverage {
  return (
    isRecord(value) &&
    typeof value.iteration === "number" &&
    Number.isSafeInteger(value.iteration) &&
    value.iteration >= 0 &&
    isReviewTestCoverageMode(value.mode)
  );
}

/** The mode of the current round's review; `strict` for one that recorded none. */
export function pipelineReviewTestCoverage(
  pipeline: Pick<BuildPipeline, "iteration" | "reviewTestCoverage">,
): ReviewTestCoverageMode {
  const recorded = pipeline.reviewTestCoverage;
  return recorded?.iteration === pipeline.iteration
    ? recorded.mode
    : DEFAULT_REVIEW_TEST_COVERAGE_MODE;
}

export interface BuildPipeline {
  /** Durable coordinator launch receipt installed at initial admission only. */
  coordinatorLaunchId?: string;
  /** Authoritative cancellation transition, independent of earlier session completion. */
  cancelledAt?: string;
  id: string;
  taskId: string;
  projectId: string;
  environmentId: string;
  environmentType: BuildPipelineEnvironmentType;
  /** Immutable source revision selected when a coordinator delegated the work. */
  delegationBaseBranch?: string;
  delegationBaseCommit?: string;
  agentType: BuildPipelineAgent;
  /**
   * Per-step launch configuration. A missing step, or a missing field within
   * one, falls back to the repository and global defaults.
   */
  steps?: BuildStepConfigs;
  /** Resolved at start. See {@link pipelineReviewerConfigs}. */
  reviewers?: BuildStepConfig[];
  /** One model used to prepare the immutable review package and consolidate fan-out reports. */
  reviewPreparation?: BuildStepConfig;
  /** Kept until the environment exists, then no longer consulted. */
  environmentOptions?: BuildPipelineEnvironmentOptions;
  /**
   * Live state of the reviewer fan-out, while the review stage is running it.
   *
   * Only present for a multi-reviewer pipeline. It is cleared when the stage
   * finishes, because everything downstream reads `structuredReview`.
   */
  reviewFanout?: ReviewFanoutState;
  /**
   * Reviewers of the live pass the user stopped. A pause or a failure cancels
   * reviewers too, and those run again when the review carries on; these do not.
   * Kept here rather than on the reviewer record, whose guard refuses a key an
   * older client does not know.
   */
  stoppedReviewerIds?: string[];
  /**
   * The test coverage mode the round's review started with. Its retries,
   * resumes and consolidation read this rather than the settings; a later
   * round or an explicit restart of the review takes the mode in force then.
   */
  reviewTestCoverage?: PipelineReviewTestCoverage;
  /**
   * The mode of the project a build was started for on another machine. Every
   * review of this pipeline uses it instead of this machine's settings.
   */
  launchReviewTestCoverage?: ReviewTestCoverageMode;
  /**
   * Set at start when this build runs its tests after the fixes (Build,
   * Review, Fix, Test, Verify, PR). Absent on a build that takes the order
   * with full validation before every review, which includes every build
   * started before the setting existed: a build keeps the order it began with.
   *
   * The Test step runs in the `preparing-package` phase, which older clients
   * know, with the run in {@link validationRun}. See
   * `docs/architecture/test-step.md`.
   */
  testOrder?: "after-fixes";
  /** The change's tests: the handed-over and checked list, and its results. */
  changeTests?: ChangeTestState;
  phase: BuildPhase;
  sessions: PipelineSession[];
  currentSessionIndex: number;
  iteration: number;
  maxIterations: number;
  verificationResult?: "pass" | "fail";
  verificationFeedback?: string;
  structuredReview?: StructuredReviewReport;
  /** Backend projection of this iteration's environment-owned validation. */
  validationRun?: ReviewValidationRun;
  /**
   * Slow checks stage agents handed to the pipeline (`start_long_check`), run
   * on the environment's validation worker and held against their stage until
   * their result reaches it (`build-pipeline-long-checks.ts`).
   */
  longChecks?: PipelineLongCheck[];
  /** Immutable Git evidence shared by this iteration's reviewers. */
  reviewPackage?: PersistedReviewPackage;
  structuredReviewRequestId?: string;
  pausedFromPhase?: ResumableBuildPhase;
  pauseCause?: "requested" | "supervisor";
  error?: string;
  failureContext?: PipelineFailureContext;
  reconnectAttempt?: PipelineReconnectAttempt;
  pendingPromptAttempt?: PipelinePromptAttempt;
  activePromptContext?: PipelineFailureContext;
  /** Accepted result keys whose domain transition is durable but consumption is pending. */
  pendingResultConsumptions?: string[];
  /** One exact-once interaction currently crossing the provider boundary. */
  pendingInteractionResolution?: PendingPipelineInteractionResolution;
  /** A plan the current step waits on, for the coordinator that started the pipeline. */
  planWaiting?: { sessionKey: string; interactionId: string; since: string };
  /** Content-free totals across every stage attempt in this pipeline/ticket. */
  interactionSummary?: AgentInteractionWorkflowSummary;
  autoDeclineCount?: number;
  /** Warning only: the backend never aborts a long turn for transcript silence. */
  stallWarning?: { sessionId: string; detectedAt: string };
  /** Explicit safe retry for an interaction-triggered terminal failure. */
  interactionRetryRequested?: boolean;
  /** Starts a fresh session for the non-interactive stage that failed. */
  stageRetryRequested?: boolean;
  /**
   * User messages queued for the current session, dispatched one at a time by
   * the supervisor once the agent goes idle. Queued rather than sent directly
   * so a message survives an unmounted tab, a paused pipeline and a restart.
   */
  pendingUserMessages?: PipelineUserMessage[];
  /**
   * Steers the agent has not read (`waiting`), and attempts whose delivery is
   * unconfirmed, which are kept for inspection and never dispatched again.
   */
  pendingUserSteers?: PipelineUserSteer[];
  /** Set by the retry-review control; consumed by the next supervisor pass. */
  reviewRetryRequested?: boolean;
  /** Selected historical stage to start again on the next supervisor pass. */
  restartRequest?: PipelineRestartRequest;
  /** Bounded durable coordinator deduplication; never evict identities of prior mutations. */
  coordinatorRestarts?: Array<{
    key: string;
    intent: string;
    step: { phase: string; round: number; sessionKey?: string; label?: string };
  }>;
  /** Skipped stage whose successor opens on the next supervisor pass. */
  skipRequest?: PipelineSkipRequest;
  /**
   * The validation run the user skipped. The supervisor stops it and seals the
   * review package with the results it had, rather than preparing again.
   */
  skippedValidationRunId?: string;
  /** Retried independently of stage dispatch until the active ticket is reconciled. */
  pendingKanbanReactivation?: boolean;
  /** An admitted ticket still owes its initial In progress transition. */
  pendingKanbanAdmission?: true;
  /** Earliest retry after a failed Kanban reactivation, persisted across reloads. */
  kanbanReactivationRetryAt?: string;
  /** Restarts that rewound the pipeline, oldest first, at most {@link MAX_PIPELINE_REWINDS}. */
  rewinds?: PipelineRewind[];
  /**
   * Accepted consolidated review reports by round, at most one per round and
   * {@link MAX_PIPELINE_ROUND_REVIEW_REPORT_BYTES} in total. A copy counts only
   * while its session is the newest live review session of its round.
   */
  roundReviewReports?: PipelineRoundReviewReport[];
  /**
   * Validation runs earlier forward passes replaced, oldest first, at most
   * {@link MAX_PIPELINE_VALIDATION_HISTORY}. A run a rewind invalidated is
   * kept on its rewind instead ({@link PipelineRewind.validationRun}).
   */
  validationHistory?: PipelineValidationSummary[];
  /**
   * The running brief behind the header's Key information panel, written by
   * the stages through the key information tools and by the backend as review
   * issues and verdicts arrive (`build-pipeline-key-information.ts`).
   */
  keyInformation?: BuildPipelineKeyInformation;
  /**
   * The delivery policy last seen: captured at launch and refreshed when the
   * ticket changes. A Linear or GitHub ticket has nowhere to hold one, so this
   * is its only copy; a Kanban ticket's own policy wins while the ticket exists.
   */
  deliveryPolicy?: DeliveryPolicy;
  /** Set when Verify passes: see {@link PipelineDelivery}. */
  delivery?: PipelineDelivery;
  createdAt: string;
  taskTitle: string;
  taskSnapshot: TaskSnapshot;
  /** PR observed by this pipeline's PR stage, never inherited from its environment. */
  shippedPullRequestUrl?: string;
  source?: BuildPipelineSource;
  /** Optional feature-plan association maintained by the backend supervisor. */
  featurePlanId?: string;
  /** Stable backend admission identity for concurrent equivalent starts. */
  admissionKey?: string;
  /** Correlation for a command-node reservation, never an authorization. */
  ticketOperationId?: string;
  /** Set after all source/task/feature associations have committed. */
  sourceLinkedAt?: string;
  completionCommentStatus?: CompletionCommentStatus;
  completionCommentError?: string;
  completionCommentId?: string;
  completionCommentPostedAt?: string;
  /** Revision of the latest successful completion, stable through terminal reconciliation. */
  completionRevision?: number;
  backendRevision: number;
  /** Identifies snapshots whose state machine is exclusively backend-owned. */
  controller: "backend";
}

export interface StartBuildPipelineInput {
  taskId: string;
  projectId: string;
  environmentType: BuildPipelineEnvironmentType;
  /** Coordinator-only delegation context, resolved before the workflow starts. */
  delegationBaseBranch?: string;
  delegationBaseCommit?: string;
  agentType: BuildPipelineAgent;
  /** Per-step harness, model and reasoning chosen in the build launcher. */
  steps?: BuildStepConfigs;
  /**
   * Reviewers for the review step. Absent or single-entry keeps the classic
   * one-reviewer stage; more than one runs the shared reviewer fan-out.
   */
  reviewers?: BuildStepConfig[];
  /** Preparation/consolidation model for a multi-reviewer stage. */
  reviewPreparation?: BuildStepConfig;
  taskTitle: string;
  taskSnapshot: TaskSnapshot;
  source?: BuildPipelineSource;
  /** Applied when the pipeline creates its own environment. */
  environmentOptions?: BuildPipelineEnvironmentOptions;
  namingPrompt?: string;
  existingEnvironmentId?: string;
  maxIterations?: number;
  featurePlanId?: string;
  /**
   * The launch dialog's "When verified" choice. `launch_ticket_build` writes
   * it to a Kanban ticket; a Linear or GitHub build keeps it on the pipeline.
   * The coordinator's tools do not offer it: they use the ticket's policy.
   */
  deliveryPolicy?: DeliveryPolicy;
}

export function isActiveBuildPhase(phase: BuildPhase): boolean {
  return phase !== "paused" && phase !== "complete" && phase !== "failed";
}

/** The start of the error a cancelled pipeline records; cancel has no phase of its own. */
export const BUILD_CANCELLED_ERROR = "Build cancelled";

/**
 * True when a `failed` pipeline was stopped by someone's cancel rather than by
 * an error. A cancellation marker remains authoritative even if a preceding
 * step failure left a failure context.
 */
export function isCancelledBuildPipeline(
  pipeline: Pick<BuildPipeline, "phase" | "error" | "failureContext" | "cancelledAt">,
): boolean {
  return (
    pipeline.phase === "failed" &&
    (Boolean(pipeline.cancelledAt) || (pipeline.error?.startsWith(BUILD_CANCELLED_ERROR) ?? false))
  );
}

const SETUP_BUILD_PHASES = new Set<BuildPhase>([
  "creating-environment",
  "starting-environment",
  "waiting-for-setup",
]);

/**
 * A stall warning measures transcript silence. After a turn ends, the
 * supervisor can still be waiting for its background work or continuation
 * even when there is nothing new to write to the transcript.
 */
export function isWorkingBuildPipeline(
  pipeline: Pick<BuildPipeline, "phase" | "stallWarning"> &
    Partial<Pick<BuildPipeline, "sessions">>,
): boolean {
  if (!isActiveBuildPhase(pipeline.phase) || SETUP_BUILD_PHASES.has(pipeline.phase)) return false;
  const { stallWarning, sessions } = pipeline;
  if (stallWarning === undefined) return true;
  // Node summaries can also read partial persisted snapshots.
  const sessionId = stallWarning?.sessionId;
  return (
    isNonBlankString(sessionId) &&
    Array.isArray(sessions) &&
    sessions.some(
      (session) =>
        session?.status === "running" &&
        session.awaitingBackgroundWork === true &&
        session.sdkSessionId === sessionId &&
        !session.superseded &&
        !isSupersededPipelineSession(session),
    )
  );
}

const BUILD_PHASES = new Set<BuildPhase>([
  "creating-environment",
  "starting-environment",
  "waiting-for-setup",
  "building",
  "reviewing",
  "addressing-findings",
  "verifying",
  "reworking",
  "preparing-package",
  "creating-pr",
  "resolving-conflicts",
  "paused",
  "complete",
  "failed",
]);
const AGENTS = new Set<BuildPipelineAgent>(BUILD_PIPELINE_AGENTS);
const ENVIRONMENT_TYPES = new Set<BuildPipelineEnvironmentType>(["containerized", "local"]);
const SESSION_PHASES = new Set<PipelineSessionPhase>([
  "build",
  "review",
  "address-findings",
  "verify",
  "rework",
  "package-preparation",
  "pr",
  "resolve-conflicts",
]);
const RESUMABLE_PHASES = new Set<ResumableBuildPhase>(
  Array.from(BUILD_PHASES).filter(
    (phase): phase is ResumableBuildPhase =>
      phase !== "paused" && phase !== "complete" && phase !== "failed",
  ),
);
const FAILURE_KINDS = new Set<PipelineFailureKind>([
  "prompt-dispatch",
  "stage-transition",
  "interactive-request",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Largest epoch millisecond value accepted by `Date` and `toISOString`. */
const MAX_RENDERABLE_EPOCH_MS = 8.64e15;

function isRenderableEpoch(value: unknown): value is number {
  return isNonNegativeInteger(value) && value <= MAX_RENDERABLE_EPOCH_MS;
}

/** Reused rather than reallocated: this runs on every snapshot validation. */
const INTERACTION_PAYLOAD_ENCODER = new TextEncoder();

/**
 * Derived from the protocol vocabularies rather than restated.
 *
 * A literal copy silently rejects any provider or kind added upstream, and a
 * rejected entry fails the whole pipeline snapshot — which the supervisor then
 * skips and the renderer treats as a deletion.
 */
const INTERACTION_PROVIDERS: ReadonlySet<AgentInteractionProvider> = new Set(
  AGENT_INTERACTION_PROVIDERS,
);
const INTERACTION_KINDS: ReadonlySet<AgentInteractionKind> = new Set(AGENT_INTERACTION_KINDS);

/**
 * UTF-16 code units are never more numerous than UTF-8 bytes, so summing the
 * bounded text fields gives a lower bound on the serialized size.
 *
 * The per-field maximums alone permit a structurally valid transcript of
 * roughly 530 MB (64 entries x 16 questions x 32 options x 16 KB of text).
 * Serializing that just to discover it overflows a 256 KB budget allocates
 * ~1.6 GB, and the text arrives from a provider. This can never reject a value
 * that would have passed: anything within the byte limit is within the lower
 * bound too.
 */
function interactionPresentationTextLength(value: Record<string, unknown>): number {
  let total = (value.title as string | undefined)?.length ?? 0;
  total += (value.body as string | undefined)?.length ?? 0;
  const questions = value.questions;
  if (!Array.isArray(questions)) return total;
  for (const question of questions) {
    if (!isRecord(question)) continue;
    total += (question.prompt as string | undefined)?.length ?? 0;
    const options = question.options;
    if (!Array.isArray(options)) continue;
    for (const option of options) {
      if (typeof option === "string") total += option.length;
    }
  }
  return total;
}

function isWithinInteractionPayloadLimit(value: unknown): boolean {
  try {
    return (
      INTERACTION_PAYLOAD_ENCODER.encode(JSON.stringify(value)).byteLength <=
      AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes
    );
  } catch {
    return false;
  }
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string";
}

function isOptionalNonBlankString(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length > 0);
}

/**
 * Every timestamp in a snapshot is produced by {@link Date.toISOString}, so the
 * guard requires that shape rather than whatever `Date.parse` happens to accept.
 * A bare `Date.parse` check passes strings like "March 5 2020", which would let
 * a hand-edited or legacy record through and then compare wrongly against the
 * deadlines the supervisor derives from these fields.
 */
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function isIsoDate(value: unknown): value is string {
  return (
    typeof value === "string" && ISO_DATE_PATTERN.test(value) && Number.isFinite(Date.parse(value))
  );
}

function isBuildStepConfig(value: unknown): value is BuildStepConfig {
  if (!isRecord(value)) return false;
  return (
    AGENTS.has(value.agent as BuildPipelineAgent) &&
    isOptionalNonBlankString(value.model) &&
    isOptionalNonBlankString(value.reasoningEffort) &&
    (value.fastMode === undefined || typeof value.fastMode === "boolean") &&
    (value.instructions === undefined || isBuildStepInstructions(value.instructions)) &&
    (value.lens === undefined || isReviewLens(value.lens))
  );
}

/**
 * A baseline is either absent, unestablished, or complete — never half-written.
 *
 * The path list is optional even alongside a head so that a snapshot persisted
 * before the list existed still loads: `save` refuses to persist a pipeline
 * that fails validation, so tightening this further would strand a live
 * pipeline mid-upgrade rather than protect it.
 */
function hasValidValidationWorktreeBaseline(value: Record<string, unknown>): boolean {
  const head = value.validationHeadAtStart;
  const status = value.validationWorktreeStatusAtStart;
  const paths = value.validationUncommittedPathsAtStart;
  if (
    paths !== undefined &&
    (!Array.isArray(paths) || paths.some((entry) => typeof entry !== "string"))
  ) {
    return false;
  }
  if (head === undefined) {
    return (status === undefined || status === "unknown") && paths === undefined;
  }
  return (
    typeof head === "string" &&
    /^[0-9a-f]{40,64}$/i.test(head) &&
    (status === "clean" || status === "dirty")
  );
}

/**
 * Only the keys in {@link BUILD_STEP_KEYS} are accepted. An unknown key would be
 * carried through the snapshot and silently never consulted, which reads as a
 * setting that was applied when it was not.
 */
function isPortNumber(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 65_535;
}

export function isBuildPipelineEnvironmentOptions(
  value: unknown,
): value is BuildPipelineEnvironmentOptions {
  if (!isRecord(value)) return false;
  if (
    Object.keys(value).some((key) => !["name", "networkAccessMode", "portMappings"].includes(key))
  )
    return false;
  if (value.name !== undefined && (typeof value.name !== "string" || value.name.length > 256)) {
    return false;
  }
  if (
    value.networkAccessMode !== undefined &&
    value.networkAccessMode !== "restricted" &&
    value.networkAccessMode !== "full"
  ) {
    return false;
  }
  if (value.portMappings === undefined) return true;
  return (
    Array.isArray(value.portMappings) &&
    value.portMappings.length <= MAX_BUILD_PIPELINE_PORT_MAPPINGS &&
    value.portMappings.every(
      (entry) =>
        isRecord(entry) &&
        isPortNumber(entry.containerPort) &&
        isPortNumber(entry.hostPort) &&
        (entry.protocol === "tcp" || entry.protocol === "udp"),
    )
  );
}

export function isBuildStepConfigList(value: unknown): value is BuildStepConfig[] {
  return (
    Array.isArray(value) &&
    value.length >= REVIEW_FANOUT_MIN_REVIEWERS &&
    value.length <= REVIEW_FANOUT_MAX_REVIEWERS &&
    value.every(isBuildStepConfig)
  );
}

export function isBuildStepConfigs(value: unknown): value is BuildStepConfigs {
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([key, config]) =>
      BUILD_STEP_KEYS.includes(key as BuildStepKey) &&
      (config === undefined || isBuildStepConfig(config)),
  );
}

function isPipelineSession(value: unknown): value is PipelineSession {
  if (!isRecord(value)) return false;
  return (
    SESSION_PHASES.has(value.phase as PipelineSessionPhase) &&
    (value.agent === undefined || AGENTS.has(value.agent as BuildPipelineAgent)) &&
    (value.model === undefined || isNonBlankString(value.model)) &&
    (value.modelSelectionResolved === undefined ||
      typeof value.modelSelectionResolved === "boolean") &&
    (value.modelSubstitution === undefined ||
      isNativeAgentModelSubstitution(value.modelSubstitution)) &&
    (value.reasoningEffort === undefined || isNonBlankString(value.reasoningEffort)) &&
    (value.fastMode === undefined || typeof value.fastMode === "boolean") &&
    (value.mailDeliveries === undefined ||
      (Array.isArray(value.mailDeliveries) &&
        value.mailDeliveries.length <= 20 &&
        value.mailDeliveries.every(
          (entry: unknown) => isNonBlankString(entry) && entry.length <= 256,
        ))) &&
    ((value.origin === undefined && value.interactionPolicy === undefined) ||
      (value.origin === "build-pipeline" &&
        isAgentInteractionPolicy(value.interactionPolicy) &&
        value.interactionPolicy.mode === "unattended")) &&
    (value.planDecisions === undefined ||
      (Array.isArray(value.planDecisions) &&
        planDecisions(value.planDecisions).length === value.planDecisions.length)) &&
    isNonNegativeInteger(value.iteration) &&
    typeof value.sessionKey === "string" &&
    value.sessionKey.length > 0 &&
    typeof value.sdkSessionId === "string" &&
    value.sdkSessionId.length > 0 &&
    (value.adoptedAttemptDigest === undefined ||
      (typeof value.adoptedAttemptDigest === "string" &&
        /^[a-f0-9]{64}$/.test(value.adoptedAttemptDigest))) &&
    (value.detachedLongChecksAllowed === undefined ||
      typeof value.detachedLongChecksAllowed === "boolean") &&
    (value.adoptedFromTabId === undefined ||
      (isNonBlankString(value.adoptedFromTabId) &&
        value.adoptedFromTabId.trim().length > 0 &&
        value.adoptedFromTabId.length <= 256)) &&
    (value.status === "running" || value.status === "idle" || value.status === "error") &&
    isIsoDate(value.startedAt) &&
    (value.completedAt === undefined || isIsoDate(value.completedAt)) &&
    (value.validationPlan === undefined || typeof value.validationPlan === "boolean") &&
    (value.tokenCount === undefined || isNonNegativeInteger(value.tokenCount)) &&
    (value.usageFinalizationPolls === undefined ||
      (isNonNegativeInteger(value.usageFinalizationPolls) &&
        value.usageFinalizationPolls <= REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS)) &&
    (value.cacheReadTokens === undefined || isNonNegativeInteger(value.cacheReadTokens)) &&
    typeof value.label === "string" &&
    (value.messages === undefined || Array.isArray(value.messages)) &&
    (value.messageRevision === undefined || isNonNegativeInteger(value.messageRevision)) &&
    isOptionalNonBlankString(value.messagesFingerprint) &&
    (value.messagesPersistedAt === undefined || isIsoDate(value.messagesPersistedAt)) &&
    (value.transcript === undefined || isPipelineTranscriptReference(value.transcript)) &&
    (value.transcriptCheckpointError === undefined ||
      (isNonBlankString(value.transcriptCheckpointError) &&
        value.transcriptCheckpointError.length <= 128)) &&
    isOptionalNonBlankString(value.legacyStructuredRequestId) &&
    (value.turnStartedAt === undefined || isIsoDate(value.turnStartedAt)) &&
    isOptionalNonBlankString(value.structuredRequestId) &&
    (value.resultTransport === undefined ||
      value.resultTransport === "tool-v1" ||
      value.resultTransport === "structured-output-v1") &&
    (value.resultSubmission === undefined ||
      isWorkflowResultSubmissionState(value.resultSubmission)) &&
    (value.reviewReport === undefined ||
      (value.phase === "review" && isStructuredReviewReport(value.reviewReport))) &&
    (value.reviewOverlap === undefined || isReviewPanelOverlap(value.reviewOverlap)) &&
    (value.reviewIssueCounts === undefined ||
      isPipelineReviewIssueCounts(value.reviewIssueCounts)) &&
    (value.reviewerOutcome === undefined ||
      value.reviewerOutcome === "completed" ||
      value.reviewerOutcome === "failed" ||
      value.reviewerOutcome === "cancelled") &&
    isOptionalNonBlankString(value.reviewPassId) &&
    (value.sessionlessReviewers === undefined ||
      (value.phase === "review" &&
        Array.isArray(value.sessionlessReviewers) &&
        value.sessionlessReviewers.length <= MAX_BUILD_PIPELINE_REVIEWERS &&
        value.sessionlessReviewers.every(isPipelineSessionlessReviewer))) &&
    (value.superseded === undefined || typeof value.superseded === "boolean") &&
    (value.skipped === undefined || typeof value.skipped === "boolean") &&
    (value.reviewWorkspaceBaseline === undefined ||
      isWorkspaceGitBaseline(value.reviewWorkspaceBaseline)) &&
    (value.reviewWorktreeChanged === undefined ||
      typeof value.reviewWorktreeChanged === "boolean") &&
    (value.supersededBy === undefined ||
      (isNonBlankString(value.supersededBy) && value.supersededBy.length <= 128)) &&
    (value.supersededAt === undefined || isIsoDate(value.supersededAt)) &&
    (value.prPublication === undefined ||
      (value.phase === "pr" &&
        (value.prPublication === "conflict" || value.prPublication === "pushed"))) &&
    (value.prPublishedHead === undefined ||
      (value.phase === "pr" && isCommitId(value.prPublishedHead))) &&
    (value.prRemoteHead === undefined ||
      (value.phase === "pr" && isCommitId(value.prRemoteHead))) &&
    (value.prCheckedAt === undefined || (value.phase === "pr" && isIsoDate(value.prCheckedAt))) &&
    (value.prTrackedBaseline === undefined ||
      (value.phase === "pr" &&
        typeof value.prTrackedBaseline === "string" &&
        /^[0-9a-f]{64}$/.test(value.prTrackedBaseline))) &&
    (value.headAtStart === undefined || isCommitId(value.headAtStart)) &&
    (value.verificationResult === undefined ||
      (value.phase === "verify" &&
        (value.verificationResult === "pass" || value.verificationResult === "fail"))) &&
    (value.verificationFeedback === undefined ||
      (value.phase === "verify" &&
        typeof value.verificationFeedback === "string" &&
        value.verificationFeedback.length <= MAX_PIPELINE_SESSION_VERIFICATION_FEEDBACK_LENGTH)) &&
    (value.acceptanceCriteriaResults === undefined ||
      (value.phase === "verify" && isPipelineCriterionResults(value.acceptanceCriteriaResults))) &&
    (value.addressFindingsReportKind === undefined ||
      (value.phase === "address-findings" &&
        value.addressFindingsReportKind === PIPELINE_ADDRESS_FINDINGS_REPORT_KIND)) &&
    (value.addressFindingsResult === undefined ||
      (value.phase === "address-findings" &&
        value.addressFindingsReportKind !== undefined &&
        isPipelineAddressFindingsResult(value.addressFindingsResult))) &&
    (value.implementationReport === undefined ||
      isPipelineAddressFindingsResult(value.implementationReport)) &&
    (value.addressFindingsPreExistingFailures === undefined ||
      (value.phase === "address-findings" &&
        isAddressFindingsPreExistingFailurePolicy(value.addressFindingsPreExistingFailures))) &&
    (value.reviewTestCoverage === undefined ||
      (value.phase === "review" && isReviewTestCoverageMode(value.reviewTestCoverage))) &&
    (value.buildOutcome === undefined ||
      (value.phase === "build" && isPipelineBuildOutcome(value.buildOutcome))) &&
    (value.error === undefined ||
      (isNonBlankString(value.error) && value.error.length <= MAX_PIPELINE_SESSION_ERROR_LENGTH)) &&
    (value.structuredResultStatus === undefined ||
      value.structuredResultStatus === "pending" ||
      value.structuredResultStatus === "accepted") &&
    (value.producedReviewPackagePlan === undefined ||
      typeof value.producedReviewPackagePlan === "boolean") &&
    hasValidValidationWorktreeBaseline(value) &&
    (value.reworkWorktreeFingerprintAtStart === undefined ||
      (typeof value.reworkWorktreeFingerprintAtStart === "string" &&
        /^[0-9a-f]{64}$/i.test(value.reworkWorktreeFingerprintAtStart))) &&
    (value.structuredWaitStartedAt === undefined || isIsoDate(value.structuredWaitStartedAt)) &&
    (value.restartContinuationSent === undefined ||
      typeof value.restartContinuationSent === "boolean") &&
    (value.usageLimitResends === undefined || isNonNegativeInteger(value.usageLimitResends)) &&
    (value.resultReminderSent === undefined || typeof value.resultReminderSent === "boolean") &&
    (value.awaitingBackgroundWork === undefined ||
      typeof value.awaitingBackgroundWork === "boolean") &&
    (value.activity === undefined || isPipelineSessionActivity(value.activity)) &&
    (value.backgroundMessageRetryAt === undefined || isIsoDate(value.backgroundMessageRetryAt)) &&
    (value.backgroundMessageRefusal === undefined ||
      typeof value.backgroundMessageRefusal === "string") &&
    (value.structuredReportRepairAttempts === undefined ||
      isNonNegativeInteger(value.structuredReportRepairAttempts)) &&
    (value.interactionSummary === undefined ||
      isAgentInteractionWorkflowSummary(value.interactionSummary)) &&
    (value.autoDeclineCount === undefined || isNonNegativeInteger(value.autoDeclineCount)) &&
    (value.interactionTranscript === undefined ||
      (Array.isArray(value.interactionTranscript) &&
        value.interactionTranscript.length <= AGENT_INTERACTION_LIMITS.maxWorkflowSummaries &&
        value.interactionTranscript.every(isPipelineInteractionTranscriptEntry) &&
        // Cheap lower bound first: the per-field maximums permit a structurally
        // valid transcript far larger than the byte budget, and serializing one
        // to find that out is the amplification this guard exists to prevent.
        isWithinTextLowerBound(
          value.interactionTranscript.reduce(
            (total: number, entry: unknown) =>
              total + (isRecord(entry) ? interactionPresentationTextLength(entry) : 0),
            0,
          ),
        ) &&
        isWithinInteractionPayloadLimit(value.interactionTranscript)))
  );
}

function isPipelineInteractionQuestion(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === "prompt" || key === "options") &&
    typeof value.prompt === "string" &&
    value.prompt.length > 0 &&
    value.prompt.length <= AGENT_INTERACTION_LIMITS.maxTextLength &&
    Array.isArray(value.options) &&
    value.options.length <= AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion &&
    value.options.every(
      (option) =>
        typeof option === "string" &&
        option.length > 0 &&
        option.length <= AGENT_INTERACTION_LIMITS.maxTextLength,
    )
  );
}

function isPipelineInteractionPresentation(value: Record<string, unknown>): boolean {
  return (
    typeof value.interactionId === "string" &&
    value.interactionId.length > 0 &&
    value.interactionId.length <= AGENT_INTERACTION_LIMITS.maxIdLength &&
    INTERACTION_PROVIDERS.has(value.provider as AgentInteractionProvider) &&
    INTERACTION_KINDS.has(value.kind as AgentInteractionKind) &&
    SESSION_PHASES.has(value.phase as PipelineSessionPhase) &&
    isRenderableEpoch(value.requestedAt) &&
    typeof value.title === "string" &&
    value.title.length > 0 &&
    value.title.length <= AGENT_INTERACTION_LIMITS.maxTextLength &&
    (value.body === undefined ||
      (typeof value.body === "string" &&
        value.body.length > 0 &&
        value.body.length <= AGENT_INTERACTION_LIMITS.maxTextLength)) &&
    Array.isArray(value.questions) &&
    value.questions.length <= AGENT_INTERACTION_LIMITS.maxQuestionsPerRequest &&
    value.questions.every(isPipelineInteractionQuestion)
  );
}

function isPipelineInteractionTranscriptEntry(
  value: unknown,
): value is PipelineInteractionTranscriptEntry {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) =>
      [
        "id",
        "provider",
        "kind",
        "phase",
        "requestedAt",
        "resolvedAt",
        "outcome",
        "title",
        "body",
        "questions",
      ].includes(key),
    ) &&
    isNonBlankString(value.id) &&
    value.id.length <= AGENT_INTERACTION_LIMITS.maxIdLength &&
    isPipelineInteractionPresentation({ ...value, interactionId: value.id }) &&
    // Deliberately *not* cross-checked against the live unattended policy. This
    // is an immutable record of something that already happened; reclassifying
    // a kind (say, making `mcp-url` an authorization) would otherwise make every
    // snapshot that recorded it unparseable, which the supervisor reads as a
    // pipeline to skip and the renderer as a pipeline to delete. The recorded
    // `outcome` below is what pins the entry's meaning.
    isRenderableEpoch(value.resolvedAt) &&
    (value.resolvedAt as number) >= (value.requestedAt as number) &&
    value.outcome === "auto-declined-headless"
  );
}

function isPendingPipelineInteractionResolution(
  value: unknown,
): value is PendingPipelineInteractionResolution {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) =>
      [
        "journalId",
        "sessionKey",
        "interactionId",
        "provider",
        "kind",
        "phase",
        "sessionId",
        "requestedAt",
        "claimedAt",
        "action",
        "title",
        "body",
        "questions",
      ].includes(key),
    ) &&
    isPipelineInteractionPresentation(value) &&
    isNonBlankString(value.journalId) &&
    value.journalId.length <= AGENT_INTERACTION_LIMITS.maxIdLength &&
    isNonBlankString(value.sessionKey) &&
    value.sessionKey.length <= AGENT_INTERACTION_LIMITS.maxIdLength &&
    isNonBlankString(value.sessionId) &&
    value.sessionId.length <= AGENT_INTERACTION_LIMITS.maxIdLength &&
    isRenderableEpoch(value.claimedAt) &&
    (value.claimedAt as number) >= (value.requestedAt as number) &&
    // Same reasoning as the transcript entry: an in-flight envelope written
    // before a policy change must still parse after the upgrade, or the
    // pipeline it belongs to disappears instead of finishing its interaction.
    (value.action === "decline-and-continue" || value.action === "deny-and-fail") &&
    isWithinTextLowerBound(interactionPresentationTextLength(value)) &&
    isWithinInteractionPayloadLimit(value)
  );
}

function isUserMessage(value: unknown): value is PipelineUserMessage {
  if (!isRecord(value)) return false;
  return (
    isNonBlankString(value.id) &&
    typeof value.text === "string" &&
    value.text.length > 0 &&
    value.text.length <= MAX_PIPELINE_USER_MESSAGE_LENGTH &&
    isIsoDate(value.createdAt)
  );
}

function isTaskSnapshotCriteria(value: unknown): value is TaskSnapshotCriterion[] {
  return (
    Array.isArray(value) &&
    value.length <= TICKET_SECTION_LIMITS.maxAcceptanceCriteria &&
    value.every(
      (item) =>
        isRecord(item) &&
        isNonBlankString(item.id) &&
        item.id.length <= 64 &&
        typeof item.text === "string",
    )
  );
}

function isTaskSnapshot(value: unknown): value is TaskSnapshot {
  if (!isRecord(value)) return false;
  return (
    (value.kind === undefined || isTicketKind(value.kind)) &&
    (value.acceptanceCriteriaItems === undefined ||
      isTaskSnapshotCriteria(value.acceptanceCriteriaItems)) &&
    typeof value.title === "string" &&
    typeof value.description === "string" &&
    typeof value.acceptanceCriteria === "string" &&
    isOptionalString(value.sourceRevision) &&
    isOptionalString(value.coordinatorBrief) &&
    Array.isArray(value.comments) &&
    value.comments.every((comment) => isRecord(comment) && typeof comment.text === "string") &&
    Array.isArray(value.images) &&
    value.images.every(
      (image) =>
        isRecord(image) && typeof image.filename === "string" && typeof image.data === "string",
    )
  );
}

function isFailureContext(value: unknown): value is PipelineFailureContext {
  if (!isRecord(value)) return false;
  return (
    RESUMABLE_PHASES.has(value.phase as ResumableBuildPhase) &&
    FAILURE_KINDS.has(value.kind as PipelineFailureKind) &&
    isOptionalNonBlankString(value.sessionId) &&
    isOptionalString(value.prompt) &&
    (value.useTaskImages === undefined || typeof value.useTaskImages === "boolean") &&
    isOptionalNonBlankString(value.requestId) &&
    (value.structuredReview === undefined || typeof value.structuredReview === "boolean") &&
    (value.resultTransport === undefined ||
      value.resultTransport === "tool-v1" ||
      value.resultTransport === "structured-output-v1") &&
    (value.validationPlan === undefined || typeof value.validationPlan === "boolean")
  );
}

function isReconnectAttempt(value: unknown): value is PipelineReconnectAttempt {
  if (!isRecord(value) || !isFailureContext(value)) return false;
  return (
    isNonBlankString(value.id) &&
    isIsoDate(value.startedAt) &&
    (value.agent === undefined || AGENTS.has(value.agent as BuildPipelineAgent))
  );
}

function isBackgroundMessage(value: unknown): value is PipelineBackgroundMessage {
  if (!isRecord(value) || !isRecord(value.session)) return false;
  const session = value.session;
  return (
    isUserMessage(value.message) &&
    (value.context === undefined || isFailureContext(value.context)) &&
    (value.stallWarning === undefined ||
      (isRecord(value.stallWarning) &&
        isNonBlankString(value.stallWarning.sessionId) &&
        isIsoDate(value.stallWarning.detectedAt))) &&
    (session.validationPlan === undefined || typeof session.validationPlan === "boolean") &&
    (session.structuredRequestId === undefined || isNonBlankString(session.structuredRequestId)) &&
    (session.structuredResultStatus === undefined ||
      session.structuredResultStatus === "pending" ||
      session.structuredResultStatus === "accepted") &&
    [session.structuredWaitStartedAt, session.turnStartedAt, session.completedAt].every(
      (v) => v === undefined || isIsoDate(v),
    ) &&
    (session.usageFinalizationPolls === undefined ||
      isNonNegativeInteger(session.usageFinalizationPolls))
  );
}

function isPromptAttempt(value: unknown): value is PipelinePromptAttempt {
  if (!isRecord(value)) return false;
  return (
    (value.backgroundMessage === undefined || isBackgroundMessage(value.backgroundMessage)) &&
    isNonBlankString(value.id) &&
    isNonBlankString(value.sessionId) &&
    isNonBlankString(value.requestId) &&
    RESUMABLE_PHASES.has(value.phase as ResumableBuildPhase) &&
    typeof value.prompt === "string" &&
    typeof value.useTaskImages === "boolean" &&
    (value.structuredReview === undefined || typeof value.structuredReview === "boolean") &&
    (value.resultTransport === undefined ||
      value.resultTransport === "tool-v1" ||
      value.resultTransport === "structured-output-v1") &&
    (value.validationPlan === undefined || typeof value.validationPlan === "boolean") &&
    isIsoDate(value.startedAt) &&
    (value.dispatchVersion === undefined || value.dispatchVersion === 1) &&
    (value.dispatchingAt === undefined || isIsoDate(value.dispatchingAt))
  );
}

function isPipelineRestartRequest(value: unknown): value is PipelineRestartRequest {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  if (value.kind === "session") {
    return (
      Object.keys(value).every((key) => key === "kind" || key === "phase") &&
      SESSION_PHASES.has(value.phase as PipelineSessionPhase) &&
      value.phase !== "package-preparation"
    );
  }
  return (
    (value.kind === "review-package" || value.kind === "validation") &&
    Object.keys(value).every((key) => key === "kind" || key === "implementationPhase") &&
    (value.implementationPhase === "build" || value.implementationPhase === "rework")
  );
}

function isPipelineSkipRequest(value: unknown): value is PipelineSkipRequest {
  return (
    isRecord(value) &&
    Object.keys(value).every((key) => key === "phase") &&
    SESSION_PHASES.has(value.phase as PipelineSessionPhase) &&
    value.phase !== "pr" &&
    value.phase !== "resolve-conflicts" &&
    value.phase !== "package-preparation"
  );
}

function isPipelineRewind(value: unknown): value is PipelineRewind {
  return (
    isRecord(value) &&
    isNonBlankString(value.id) &&
    value.id.length <= 128 &&
    isIsoDate(value.at) &&
    BUILD_PHASES.has(value.fromPhase as BuildPhase) &&
    isNonNegativeInteger(value.fromIteration) &&
    isNonNegativeInteger(value.iteration) &&
    isPipelineRestartRequest(value.step) &&
    (value.sessionKey === undefined ||
      (isNonBlankString(value.sessionKey) && value.sessionKey.length <= 512)) &&
    isNonNegativeInteger(value.supersededSessions) &&
    (value.replacementValidationRunId === undefined ||
      (isNonBlankString(value.replacementValidationRunId) &&
        value.replacementValidationRunId.length <= 512)) &&
    (value.validationRun === undefined || isReviewValidationRun(value.validationRun)) &&
    (value.code === undefined || isPipelineCodeRewind(value.code))
  );
}

function isCommitId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40,64}$/i.test(value);
}

function isPipelineCodeRewind(value: unknown): value is PipelineCodeRewind {
  return (
    isRecord(value) &&
    (value.pending === undefined || typeof value.pending === "boolean") &&
    isCommitId(value.from) &&
    isCommitId(value.to) &&
    isNonNegativeInteger(value.droppedCommits) &&
    isNonBlankString(value.backupRef) &&
    value.backupRef.startsWith("refs/orkestrator/") &&
    value.backupRef.length <= 256 &&
    (value.upstream === undefined ||
      (isNonBlankString(value.upstream) && value.upstream.length <= 256)) &&
    (value.upstreamCommitsDropped === undefined ||
      isNonNegativeInteger(value.upstreamCommitsDropped))
  );
}

const VALIDATION_RESULT_STATUSES = new Set<string>([
  "pending",
  "queued",
  "running",
  "passed",
  "failed",
  "skipped",
  "incomplete",
]);

function isBoundedSummaryText(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH;
}

function isPipelineValidationCommandSummary(
  value: unknown,
): value is PipelineValidationCommandSummary {
  return (
    isRecord(value) &&
    isNonBlankString(value.id) &&
    value.id.length <= 64 &&
    isBoundedSummaryText(value.command) &&
    (value.executedCommand === undefined || isBoundedSummaryText(value.executedCommand)) &&
    VALIDATION_RESULT_STATUSES.has(value.status as string) &&
    (value.exitCode === null || Number.isSafeInteger(value.exitCode)) &&
    isNonNegativeInteger(value.durationMs) &&
    (value.queuedMs === undefined || isNonNegativeInteger(value.queuedMs))
  );
}

export function isPipelineValidationSummary(value: unknown): value is PipelineValidationSummary {
  return (
    isRecord(value) &&
    isNonBlankString(value.runId) &&
    value.runId.length <= 200 &&
    /^[a-zA-Z0-9_-]+$/.test(value.runId) &&
    isNonNegativeInteger(value.iteration) &&
    (value.status === "completed" || value.status === "cancelled" || value.status === "failed") &&
    typeof value.headRef === "string" &&
    value.headRef.length <= 64 &&
    isIsoDate(value.startedAt) &&
    (value.completedAt === undefined || isIsoDate(value.completedAt)) &&
    (value.error === undefined || isBoundedSummaryText(value.error)) &&
    (value.skipped === undefined || typeof value.skipped === "boolean") &&
    Array.isArray(value.commands) &&
    value.commands.length <= 32 &&
    value.commands.every(isPipelineValidationCommandSummary) &&
    (value.failures === undefined || isValidationFailureSummary(value.failures))
  );
}

function isPipelineRoundReviewReport(value: unknown): value is PipelineRoundReviewReport {
  return (
    isRecord(value) &&
    isNonNegativeInteger(value.iteration) &&
    isNonBlankString(value.sessionKey) &&
    value.sessionKey.length <= 512 &&
    isStructuredReviewReport(value.report)
  );
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Runtime guard for snapshots crossing the backend/client boundary.
 *
 * It intentionally requires the backend controller marker. A client-authored
 * legacy snapshot cannot enter the current read model.
 */
function isStoppedReviewerIds(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= REVIEW_FANOUT_MAX_REVIEWERS &&
    value.every((id) => isNonBlankString(id))
  );
}

export function isBuildPipeline(value: unknown): value is BuildPipeline {
  if (!isRecord(value)) return false;
  if (
    value.controller !== "backend" ||
    typeof value.id !== "string" ||
    value.id.length === 0 ||
    typeof value.taskId !== "string" ||
    value.taskId.length === 0 ||
    typeof value.projectId !== "string" ||
    value.projectId.length === 0 ||
    typeof value.environmentId !== "string" ||
    !ENVIRONMENT_TYPES.has(value.environmentType as BuildPipelineEnvironmentType) ||
    !isOptionalNonBlankString(value.delegationBaseBranch) ||
    (value.delegationBaseCommit !== undefined &&
      (typeof value.delegationBaseCommit !== "string" ||
        !/^[0-9a-f]{40}$/i.test(value.delegationBaseCommit))) ||
    !AGENTS.has(value.agentType as BuildPipelineAgent) ||
    (value.steps !== undefined && !isBuildStepConfigs(value.steps)) ||
    !BUILD_PHASES.has(value.phase as BuildPhase) ||
    !Array.isArray(value.sessions) ||
    !value.sessions.every(isPipelineSession) ||
    !isNonNegativeInteger(value.iteration) ||
    !Number.isSafeInteger(value.maxIterations) ||
    (value.maxIterations as number) < 1 ||
    // Kept in step with isStartBuildPipelineInput: no legitimate record can
    // exceed the bound the gateway enforces on the way in.
    (value.maxIterations as number) > MAX_BUILD_PIPELINE_ITERATIONS ||
    !isNonNegativeInteger(value.backendRevision) ||
    (value.completionRevision !== undefined && !isNonNegativeInteger(value.completionRevision)) ||
    !isIsoDate(value.createdAt) ||
    (value.cancelledAt !== undefined && !isIsoDate(value.cancelledAt)) ||
    typeof value.taskTitle !== "string" ||
    !isTaskSnapshot(value.taskSnapshot) ||
    (value.verificationResult !== undefined &&
      value.verificationResult !== "pass" &&
      value.verificationResult !== "fail") ||
    !isOptionalString(value.verificationFeedback) ||
    (value.structuredReview !== undefined && !isStructuredReviewReport(value.structuredReview)) ||
    (value.validationRun !== undefined && !isReviewValidationRun(value.validationRun)) ||
    (value.longChecks !== undefined && !isPipelineLongCheckList(value.longChecks)) ||
    (value.reviewPackage !== undefined && !isPersistedReviewPackage(value.reviewPackage)) ||
    !isOptionalNonBlankString(value.structuredReviewRequestId) ||
    (value.pausedFromPhase !== undefined &&
      !RESUMABLE_PHASES.has(value.pausedFromPhase as ResumableBuildPhase)) ||
    (value.pauseCause !== undefined &&
      value.pauseCause !== "requested" &&
      value.pauseCause !== "supervisor") ||
    !isOptionalString(value.error) ||
    (value.failureContext !== undefined && !isFailureContext(value.failureContext)) ||
    (value.reconnectAttempt !== undefined && !isReconnectAttempt(value.reconnectAttempt)) ||
    (value.pendingPromptAttempt !== undefined && !isPromptAttempt(value.pendingPromptAttempt)) ||
    (value.activePromptContext !== undefined && !isFailureContext(value.activePromptContext)) ||
    (value.pendingResultConsumptions !== undefined &&
      (!Array.isArray(value.pendingResultConsumptions) ||
        value.pendingResultConsumptions.length > 64 ||
        !value.pendingResultConsumptions.every(
          (key) => isNonBlankString(key) && key.length <= 512,
        ))) ||
    (value.pendingInteractionResolution !== undefined &&
      !isPendingPipelineInteractionResolution(value.pendingInteractionResolution)) ||
    (value.interactionSummary !== undefined &&
      !isAgentInteractionWorkflowSummary(value.interactionSummary)) ||
    (value.autoDeclineCount !== undefined && !isNonNegativeInteger(value.autoDeclineCount)) ||
    (value.stallWarning !== undefined &&
      (!isRecord(value.stallWarning) ||
        !isNonBlankString(value.stallWarning.sessionId) ||
        !isIsoDate(value.stallWarning.detectedAt))) ||
    (value.planWaiting !== undefined &&
      (!isRecord(value.planWaiting) ||
        !isNonBlankString(value.planWaiting.sessionKey) ||
        !isNonBlankString(value.planWaiting.interactionId) ||
        !isIsoDate(value.planWaiting.since))) ||
    (value.interactionRetryRequested !== undefined &&
      typeof value.interactionRetryRequested !== "boolean") ||
    (value.stageRetryRequested !== undefined && typeof value.stageRetryRequested !== "boolean") ||
    (value.pendingUserMessages !== undefined &&
      (!Array.isArray(value.pendingUserMessages) ||
        value.pendingUserMessages.length > MAX_PIPELINE_USER_MESSAGES ||
        !value.pendingUserMessages.every(isUserMessage))) ||
    (value.pendingUserSteers !== undefined &&
      (!Array.isArray(value.pendingUserSteers) ||
        value.pendingUserSteers.length > MAX_PIPELINE_USER_MESSAGES ||
        !value.pendingUserSteers.every(
          (entry: unknown) =>
            isUserMessage(entry) &&
            isRecord(entry) &&
            isNonBlankString(entry.requestId) &&
            (entry.waiting === undefined ||
              (isRecord(entry.waiting) &&
                isNonBlankString(entry.waiting.sessionId) &&
                (entry.waiting.runId === undefined || isNonBlankString(entry.waiting.runId)) &&
                (entry.waiting.checks === undefined ||
                  isNonNegativeInteger(entry.waiting.checks)))),
        ))) ||
    (value.reviewRetryRequested !== undefined && typeof value.reviewRetryRequested !== "boolean") ||
    (value.coordinatorRestarts !== undefined &&
      (!Array.isArray(value.coordinatorRestarts) ||
        value.coordinatorRestarts.length > 1024 ||
        !value.coordinatorRestarts.every((entry: unknown) => {
          if (!isRecord(entry) || !isRecord(entry.step)) return false;
          return (
            typeof entry.key === "string" &&
            /^[a-f0-9]{64}$/.test(entry.key) &&
            typeof entry.intent === "string" &&
            /^[a-f0-9]{64}$/.test(entry.intent) &&
            typeof entry.step.phase === "string" &&
            entry.step.phase.length <= 100 &&
            Number.isInteger(entry.step.round) &&
            (entry.step.round as number) > 0 &&
            (entry.step.sessionKey === undefined ||
              (typeof entry.step.sessionKey === "string" &&
                entry.step.sessionKey.length <= 1024)) &&
            (entry.step.label === undefined ||
              (typeof entry.step.label === "string" && entry.step.label.length <= 1024))
          );
        }))) ||
    (value.restartRequest !== undefined && !isPipelineRestartRequest(value.restartRequest)) ||
    (value.skipRequest !== undefined && !isPipelineSkipRequest(value.skipRequest)) ||
    !isOptionalNonBlankString(value.skippedValidationRunId) ||
    (value.kanbanReactivationRetryAt !== undefined &&
      !isIsoDate(value.kanbanReactivationRetryAt)) ||
    (value.pendingKanbanAdmission !== undefined && value.pendingKanbanAdmission !== true) ||
    (value.pendingKanbanReactivation !== undefined &&
      typeof value.pendingKanbanReactivation !== "boolean") ||
    (value.rewinds !== undefined &&
      (!Array.isArray(value.rewinds) ||
        value.rewinds.length > MAX_PIPELINE_REWINDS ||
        !value.rewinds.every(isPipelineRewind))) ||
    (value.roundReviewReports !== undefined &&
      (!Array.isArray(value.roundReviewReports) ||
        value.roundReviewReports.length > MAX_PIPELINE_ROUND_REVIEW_REPORTS ||
        !value.roundReviewReports.every(isPipelineRoundReviewReport))) ||
    (value.validationHistory !== undefined &&
      (!Array.isArray(value.validationHistory) ||
        value.validationHistory.length > MAX_PIPELINE_VALIDATION_HISTORY ||
        !value.validationHistory.every(isPipelineValidationSummary))) ||
    (value.keyInformation !== undefined && !isBuildPipelineKeyInformation(value.keyInformation)) ||
    (value.deliveryPolicy !== undefined && !isDeliveryPolicy(value.deliveryPolicy)) ||
    (value.delivery !== undefined && !isPipelineDelivery(value.delivery)) ||
    (value.reviewers !== undefined && !isBuildStepConfigList(value.reviewers)) ||
    (value.reviewPreparation !== undefined && !isBuildStepConfig(value.reviewPreparation)) ||
    (value.environmentOptions !== undefined &&
      !isBuildPipelineEnvironmentOptions(value.environmentOptions)) ||
    (value.reviewFanout !== undefined && !isReviewFanoutState(value.reviewFanout)) ||
    (value.stoppedReviewerIds !== undefined && !isStoppedReviewerIds(value.stoppedReviewerIds)) ||
    (value.reviewTestCoverage !== undefined &&
      !isPipelineReviewTestCoverage(value.reviewTestCoverage)) ||
    (value.launchReviewTestCoverage !== undefined &&
      !isReviewTestCoverageMode(value.launchReviewTestCoverage)) ||
    (value.testOrder !== undefined && value.testOrder !== "after-fixes") ||
    (value.changeTests !== undefined && !isChangeTestState(value.changeTests)) ||
    (value.source !== undefined && !isPipelineSource(value.source)) ||
    !isOptionalNonBlankString(value.featurePlanId) ||
    !isOptionalNonBlankString(value.admissionKey) ||
    (value.sourceLinkedAt !== undefined && !isIsoDate(value.sourceLinkedAt)) ||
    (value.completionCommentStatus !== undefined &&
      value.completionCommentStatus !== "posting" &&
      value.completionCommentStatus !== "posted" &&
      value.completionCommentStatus !== "failed") ||
    !isOptionalString(value.completionCommentError) ||
    !isOptionalNonBlankString(value.completionCommentId) ||
    (value.completionCommentPostedAt !== undefined && !isIsoDate(value.completionCommentPostedAt))
  ) {
    return false;
  }
  const index = value.currentSessionIndex;
  return (
    Number.isSafeInteger(index) &&
    (value.sessions.length === 0
      ? index === -1
      : (index as number) >= 0 && (index as number) < value.sessions.length)
  );
}

export function isPipelineSource(value: unknown): value is BuildPipelineSource {
  if (!isRecord(value) || typeof value.type !== "string") return false;
  if (value.type === "kanban") {
    return typeof value.taskId === "string" && value.taskId.length > 0;
  }
  if (value.type === "linear") {
    return (
      typeof value.issueId === "string" &&
      value.issueId.length > 0 &&
      typeof value.issueIdentifier === "string" &&
      value.issueIdentifier.length > 0 &&
      isOptionalString(value.issueUrl) &&
      isOptionalString(value.status) &&
      isOptionalString(value.teamKey) &&
      (value.updatedAt === undefined || isIsoDate(value.updatedAt))
    );
  }
  return (
    value.type === "github" &&
    typeof value.repositoryOwner === "string" &&
    value.repositoryOwner.length > 0 &&
    typeof value.repositoryName === "string" &&
    value.repositoryName.length > 0 &&
    Number.isSafeInteger(value.issueNumber) &&
    (value.issueNumber as number) > 0 &&
    typeof value.issueUrl === "string" &&
    typeof value.status === "string" &&
    (value.updatedAt === undefined || isIsoDate(value.updatedAt))
  );
}

/** Strict gateway guard for starting backend-owned work. */
export function isStartBuildPipelineInput(value: unknown): value is StartBuildPipelineInput {
  if (!isRecord(value)) return false;
  return (
    typeof value.taskId === "string" &&
    value.taskId.length > 0 &&
    typeof value.projectId === "string" &&
    value.projectId.length > 0 &&
    typeof value.taskTitle === "string" &&
    value.taskTitle.length > 0 &&
    ENVIRONMENT_TYPES.has(value.environmentType as BuildPipelineEnvironmentType) &&
    (value.delegationBaseBranch === undefined ||
      (typeof value.delegationBaseBranch === "string" && value.delegationBaseBranch.length > 0)) &&
    (value.delegationBaseCommit === undefined ||
      (typeof value.delegationBaseCommit === "string" &&
        /^[0-9a-f]{40}$/i.test(value.delegationBaseCommit))) &&
    AGENTS.has(value.agentType as BuildPipelineAgent) &&
    (value.steps === undefined || isBuildStepConfigs(value.steps)) &&
    (value.reviewers === undefined || isBuildStepConfigList(value.reviewers)) &&
    (value.reviewPreparation === undefined || isBuildStepConfig(value.reviewPreparation)) &&
    (value.environmentOptions === undefined ||
      isBuildPipelineEnvironmentOptions(value.environmentOptions)) &&
    isTaskSnapshot(value.taskSnapshot) &&
    (value.source === undefined || isPipelineSource(value.source)) &&
    (value.namingPrompt === undefined || typeof value.namingPrompt === "string") &&
    (value.existingEnvironmentId === undefined ||
      (typeof value.existingEnvironmentId === "string" &&
        value.existingEnvironmentId.length > 0)) &&
    (value.featurePlanId === undefined ||
      (typeof value.featurePlanId === "string" && value.featurePlanId.length > 0)) &&
    (value.deliveryPolicy === undefined || isDeliveryPolicy(value.deliveryPolicy)) &&
    (value.maxIterations === undefined ||
      (Number.isSafeInteger(value.maxIterations) &&
        (value.maxIterations as number) >= 1 &&
        (value.maxIterations as number) <= MAX_BUILD_PIPELINE_ITERATIONS))
  );
}

export * from "./auto-pipeline.js";
