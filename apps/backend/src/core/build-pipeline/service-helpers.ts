import type { DeliveryPolicy } from "@orkestrator/protocol/ticket-sections";
import { createHash } from "node:crypto";
import {
  resolveAgentPlatformSettings,
  type AgentSettingsTier,
} from "@orkestrator/protocol/agent-settings";
import type {
  BuildPhase,
  BuildPipeline,
  BuildPipelineAgent,
  BuildPipelineSource,
  BuildStepConfig,
  BuildStepConfigs,
  PipelineSession,
  PendingPipelineInteractionResolution,
  PipelineSessionPhase,
  ResumableBuildPhase,
  StartBuildPipelineInput,
  VerificationVerdict,
} from "@orkestrator/protocol/build-pipeline";
import {
  BUILD_STEP_KEYS,
  isActiveBuildPhase,
  isSupersededPipelineSession,
  VERIFICATION_VERDICT_SCHEMA,
  isTestStep,
  testsRunAfterFixes,
} from "@orkestrator/protocol/build-pipeline";
import type { JsonSchema } from "@orkestrator/protocol/structured-output";
import type { StructuredReviewFindings } from "@orkestrator/protocol/structured-review";
import {
  AGENT_INTERACTION_LIMITS,
  AGENT_INTERACTION_SUMMARY_VERSION,
  agentInteractionTextBody,
  type AgentInteractionOutcome,
  type AgentInteractionRequest,
  type AgentInteractionWorkflowSummary,
  UNATTENDED_POLICY_INSTRUCTION,
  withUnattendedPolicy,
} from "@orkestrator/protocol/agent-interactions";
import {
  nativeAgentCapabilities,
  type AgentModel,
  type NativeAgentModelSubstitution,
} from "@orkestrator/protocol/native-agent";
import { normalizeBuildStepInstructions } from "@orkestrator/protocol/build-pipeline-stage-instructions";
import { reviewLensField } from "@orkestrator/protocol/review-lens";
import type { AppConfig } from "../models.js";
import {
  BUILD_PIPELINE_SESSION_LABELS,
  handsOverTests,
  sessionPhaseForBuildPhase,
} from "./stages.js";
import {
  type BuildPipelineProvider,
  type ProviderExecutionMode,
  type ProviderPrepareDispatchOptions,
} from "./provider.js";
import {
  MERGE_RESOLUTION_VALIDATION_INSTRUCTION,
  PR_CONFLICT_HANDOFF,
  REVIEW_PREPARATION_OUTPUT_CONTRACT,
  pullRequestStageOnlyRule,
  shipPullRequestBaseRule,
} from "./prompts.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("build-pipeline");

/**
 * How many times the worktree probe is attempted before its result is treated
 * as unknown. One command round trip into a container can fail transiently, and
 * an unknown result is terminal for the stage, so a single failure should not
 * decide it.
 */
export const WORKTREE_PROBE_ATTEMPTS = 3;

export type CommandInvoker = <T>(
  command: string,
  args?: Record<string, unknown>,
  kanbanWrite?: { admissionPipelineId?: string },
) => Promise<T>;

// The transcript renderer recognizes a verification answer by the same contract
// the turn is constrained to, and the protocol package derives both that schema
// and its type guard from one field list, so neither can drift from the other.
export const VERIFICATION_SCHEMA: JsonSchema = VERIFICATION_VERDICT_SCHEMA;

/** Each session phase's label, from the stage table (`stages.ts`). */
export const SESSION_LABELS: Readonly<Record<PipelineSessionPhase, string>> =
  BUILD_PIPELINE_SESSION_LABELS;

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A stage failed before its new session was durably recorded.
 *
 * The durable current session still belongs to the preceding stage in this
 * case, so the terminal failure handler must not attribute the error to it.
 */
export class PreSessionStageStartError extends Error {
  constructor(
    error: unknown,
    readonly phase: ResumableBuildPhase,
  ) {
    super(errorMessage(error));
    this.name = "PreSessionStageStartError";
  }
}

export function canonicalAdmissionSource(
  source: BuildPipelineSource | undefined,
): Record<string, unknown> | null {
  if (!source) return null;
  if (source.type === "kanban") {
    return {
      type: source.type,
      taskId: source.taskId.trim(),
    };
  }
  if (source.type === "linear") {
    return {
      type: source.type,
      issueId: source.issueId.trim(),
    };
  }
  return {
    type: source.type,
    repositoryOwner: source.repositoryOwner.trim().toLowerCase(),
    repositoryName: source.repositoryName.trim().toLowerCase(),
    issueNumber: source.issueNumber,
  };
}

export function buildAdmissionKey(input: StartBuildPipelineInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: input.projectId.trim(),
        taskId: input.taskId.trim(),
        source: canonicalAdmissionSource(input.source),
        existingEnvironmentId: input.existingEnvironmentId?.trim() || null,
        featurePlanId: input.featurePlanId?.trim() || null,
        delegationBaseBranch: input.delegationBaseBranch?.trim() || null,
        delegationBaseCommit: input.delegationBaseCommit?.toLowerCase() || null,
      }),
    )
    .digest("hex");
}

/**
 * The session the pipeline is running. A session a restart superseded is
 * history, never current: between the rewind and the replacement's start the
 * phase has no session, as it would before a stage's first session.
 */
export function sessionForCurrentPhase(pipeline: BuildPipeline): PipelineSession | undefined {
  const session = pipeline.sessions[pipeline.currentSessionIndex];
  if (isSupersededPipelineSession(session)) return undefined;
  if (testsRunAfterFixes(pipeline)) {
    // The Test step and opening the review have no session: the current one is
    // the finished stage's before them.
    const phase = pipeline.phase === "paused" ? pipeline.pausedFromPhase : pipeline.phase;
    if (isTestStep(pipeline) || (phase === "reviewing" && session?.phase !== "review")) {
      return undefined;
    }
  }
  return session;
}

/**
 * Drops the duplicated report payloads from every superseded review attempt.
 *
 * The authoritative current report still lives on `pipeline.structuredReview`.
 * Session copies exist so the active fan-out's independent reports remain
 * readable after its transient record is retired, but retaining those copies
 * across retries and later iterations would grow the hot pipeline snapshot by
 * one full reviewer panel per attempt.
 */
export function discardSessionReviewReports(pipeline: BuildPipeline): void {
  for (const session of pipeline.sessions) {
    if (session.phase === "review") delete session.reviewReport;
  }
}

/**
 * The stage an accepted review hands over to. A report with issues or test
 * coverage gaps goes to Address; a clean one has nothing to address and goes
 * straight to Verify, unless `addressRecordedValidation` says Address Findings
 * has recorded validation failures to work on (see
 * {@link recordedValidationFailed}). The single reviewer's report and a
 * reviewer panel's consolidated report follow this one rule.
 */
export function stageAfterReview(
  report: StructuredReviewFindings,
  options: { addressRecordedValidation?: boolean } = {},
):
  | { sessionPhase: "address-findings"; phase: "addressing-findings" }
  | { sessionPhase: "verify"; phase: "verifying" } {
  return report.issues.length > 0 ||
    report.testCoverageGaps.length > 0 ||
    options.addressRecordedValidation === true
    ? { sessionPhase: "address-findings", phase: "addressing-findings" }
    : { sessionPhase: "verify", phase: "verifying" };
}

/**
 * Whether the round's recorded validation has a failed or incomplete check.
 *
 * A file-backed package is the sealed copy of the pipeline's own validation
 * run (the package id is the run id), so the run's results answer without
 * reading the package; a package whose run is gone falls back to the compact
 * failure summary its reference carries. An inline (legacy) package holds its
 * results itself.
 */
export function recordedValidationFailed(
  pipeline: Pick<BuildPipeline, "reviewPackage" | "validationRun">,
): boolean {
  const reviewPackage = pipeline.reviewPackage;
  if (!reviewPackage) return false;
  const failed = (status: string) => status === "failed" || status === "incomplete";
  if ("kind" in reviewPackage) {
    const run = pipeline.validationRun;
    if (run && run.id === reviewPackage.id) {
      return run.results.some((result) => failed(result.status));
    }
    const summary = reviewPackage.failureSummary;
    return summary !== undefined && (summary.ids.length > 0 || summary.unattributedCommands > 0);
  }
  return reviewPackage.validation.some((entry) => failed(entry.status));
}

/**
 * Whether a phase's turn submits a review package result (review preparation
 * or a validation plan) or a test list, which a message sent into the turn
 * invalidates.
 */
export function preparesReviewPackage(
  phase: ResumableBuildPhase | null | undefined,
  pipeline?: Pick<BuildPipeline, "testOrder">,
): boolean {
  if (pipeline && handsOverTests(pipeline, phase)) return true;
  return phase === "building" || phase === "reworking" || phase === "preparing-package";
}

/**
 * Forgets the structured preparation result of an implementation session.
 *
 * Any implementation follow-up — a queued message or a steer into the live
 * turn — can change HEAD, validation artifacts, or the uncommitted set, so the
 * earlier result no longer describes the state that will be packaged. Keeps
 * `producedReviewPackagePlan`: the transcript still contains that plan, and the
 * renderer keys redaction on the sticky fact.
 */
export function discardPreparationResult(session: PipelineSession): void {
  // Further implementation invalidates the earlier decision to skip review too.
  delete session.buildOutcome;
  delete session.structuredRequestId;
  delete session.structuredResultStatus;
  delete session.structuredWaitStartedAt;
}

/** The agent is no longer waiting on background work, or has a new turn to run. */
export function clearBackgroundWait(session: PipelineSession): void {
  delete session.awaitingBackgroundWork;
  delete session.backgroundMessageRetryAt;
  delete session.backgroundMessageRefusal;
}

export function resumablePhase(phase: BuildPhase): ResumableBuildPhase | null {
  return isActiveBuildPhase(phase) ? (phase as ResumableBuildPhase) : null;
}

/**
 * The agent a repository's `defaultModel` and `defaultEffort` were chosen for.
 *
 * Both are stored as a single value per repository rather than one per agent, so
 * they only describe the repository's own default agent. Since steps may now run
 * a harness the repository was never configured for, every read of them has to
 * be gated on this.
 */
export function repositoryAgent(
  global: { agentSettings?: AgentSettingsTier },
  repository: { agentSettings?: AgentSettingsTier },
): BuildPipelineAgent {
  return (repository.agentSettings?.defaultAgent ??
    global.agentSettings?.defaultAgent ??
    "claude") as BuildPipelineAgent;
}

/**
 * The connection-level model, reasoning effort, and speed for one harness.
 *
 * They come from the shared tier resolver, so a step that pinned a harness
 * other than the repository's default gets *that* harness's own model rather
 * than one from a catalogue it does not have. The `owns` guard this used to
 * need is gone: a model now lives in its own platform column, so there is no
 * longer a single repository field that could be handed to the wrong agent.
 *
 * `"default"` is still discarded. It is a placeholder id that no provider
 * knows, so sending it would suppress the harness's real default.
 */
export function connectionDefaultsFor(
  agent: BuildPipelineAgent,
  config: Pick<AppConfig, "global">,
  repository: { agentSettings?: AgentSettingsTier },
  environment?: { agentSettings?: AgentSettingsTier },
): { model?: string; effort?: string; fastMode?: boolean } {
  const resolved = resolveAgentPlatformSettings(
    {
      environment: environment?.agentSettings,
      repository: repository.agentSettings,
      global: config.global.agentSettings,
    },
    agent,
  );
  return {
    ...(resolved.model && resolved.model !== "default" ? { model: resolved.model } : {}),
    ...(resolved.reasoningEffort ? { effort: resolved.reasoningEffort } : {}),
    ...(typeof resolved.fastMode === "boolean" ? { fastMode: resolved.fastMode } : {}),
  };
}

/**
 * Apply a configured Fast/Normal choice only when the selected model can
 * honour it. Explicit Normal is always retained; Fast is omitted for a
 * platform or pinned model whose catalogue explicitly says the speed axis is
 * unavailable. A missing/stale catalogue must not silently turn a user's Fast
 * choice into Normal; the provider remains the authority in that case.
 */
export function fastModeForModel(
  agent: BuildPipelineAgent,
  configured: boolean | undefined,
  model: string | undefined,
  catalog: readonly AgentModel[] = [],
): boolean | undefined {
  if (configured !== true) return configured;
  if (!nativeAgentCapabilities(agent).composer.speed) return undefined;
  if (!model || model === "default") return true;
  const selected = catalog.find(
    (candidate) =>
      candidate.platform === agent &&
      (candidate.id === model || candidate.aliases?.includes(model) === true),
  );
  return selected && selected.supportsSpeed !== true ? undefined : true;
}

/**
 * One turn's harness, model, effort, and speed.
 *
 * Shared by every producer and consumer so a new axis cannot be added to one
 * of them and quietly dropped by another on the way to the provider.
 */
export interface BuildStepSelection {
  agent: BuildPipelineAgent;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  /** Set when `model` replaced a configured default the runtime cannot serve. */
  modelSubstitution?: NativeAgentModelSubstitution;
}

/** Reads the environment's model catalogue at most once, and never throws. */
export type AgentModelCatalogReader = () => Promise<readonly AgentModel[]>;

/**
 * Share one catalogue fetch across speed and reasoning checks.
 *
 * The underlying command can peek bridges and wait on live ACP catalogue
 * fetches, so a fan-out that resolves one selection per reviewer must not pay
 * for it once per reviewer. A failure resolves to an empty catalogue rather
 * than rejecting. Fast can defer to the provider without a catalogue.
 * Persistent requires a model that advertises it.
 */
export function createAgentModelCatalogReader(
  load: () => Promise<readonly AgentModel[]>,
): AgentModelCatalogReader {
  let pending: Promise<readonly AgentModel[]> | undefined;
  return () => {
    pending ??= (async () => {
      try {
        const models = await load();
        return Array.isArray(models) ? models : [];
      } catch {
        return [];
      }
    })();
    return pending;
  };
}

/**
 * `fastModeForModel`, with the catalogue read deferred until it can matter.
 *
 * Only a Fast choice on a speed-capable platform with a pinned model can be
 * changed by the catalogue. Every other case is decided without touching it,
 * which is what keeps a workflow that configured no speed off that path
 * entirely.
 */
export async function resolveFastMode(
  agent: BuildPipelineAgent,
  configured: boolean | undefined,
  model: string | undefined,
  readCatalog: AgentModelCatalogReader,
): Promise<boolean | undefined> {
  if (configured !== true) return configured;
  if (!nativeAgentCapabilities(agent).composer.speed) return undefined;
  if (!model || model === "default") return true;
  return fastModeForModel(agent, configured, model, await readCatalog());
}

/**
 * The harness a session runs on.
 *
 * Falls back to the pipeline agent for sessions recorded before steps could
 * choose their own, which all ran on that one agent.
 */
export function sessionAgent(
  pipeline: BuildPipeline,
  session: PipelineSession,
): BuildPipelineAgent {
  return session.agent ?? pipeline.agentType;
}

/** Every harness a pipeline may hold a provider for. */
export function pipelineAgents(pipeline: BuildPipeline): Set<BuildPipelineAgent> {
  const agents = new Set<BuildPipelineAgent>([pipeline.agentType]);
  for (const key of BUILD_STEP_KEYS) {
    const agent = pipeline.steps?.[key]?.agent;
    if (agent) agents.add(agent);
  }
  // A multi-reviewer pipeline holds a provider per reviewer harness, and those
  // are not reachable through `steps.review` alone.
  for (const reviewer of pipeline.reviewers ?? []) {
    agents.add(reviewer.agent);
  }
  if (pipeline.reviewPreparation) agents.add(pipeline.reviewPreparation.agent);
  for (const reviewer of pipeline.reviewFanout?.reviewers ?? []) {
    agents.add(reviewer.agent as BuildPipelineAgent);
  }
  for (const session of pipeline.sessions) {
    agents.add(sessionAgent(pipeline, session));
  }
  return agents;
}

/**
 * The model a step actually pinned, or `undefined` for "no selection".
 *
 * `"default"` is a **real Claude catalog id** — the bridge resolves it to Opus
 * with a 1M context — so discarding it there silently downgrades the run to the
 * global default and contradicts the model the launcher displayed. For Codex and
 * OpenCode the same string is only ever the placeholder the launcher shows when
 * that harness has no catalog yet, and no server would recognise it, so there it
 * does mean "unset". The same asymmetry is documented at the other consumer,
 * `CreateEnvironmentDialog`.
 */
export function stepModel(
  agent: BuildPipelineAgent,
  model: string | undefined,
): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  if (trimmed === "default" && agent !== "claude") return undefined;
  return trimmed;
}

/** A step's instructions, trimmed, kept only when there are some. */
function instructionsField(value: string | undefined): { instructions?: string } {
  const instructions = normalizeBuildStepInstructions(value);
  return instructions ? { instructions } : {};
}

/**
 * Drops empty selections so a step that only pinned a harness does not also pin
 * a placeholder as a model id or the string "default" as a reasoning effort.
 */
export function normalizeSteps(steps: BuildStepConfigs | undefined): BuildStepConfigs | undefined {
  if (!steps) return undefined;
  const normalized: BuildStepConfigs = {};
  for (const key of BUILD_STEP_KEYS) {
    const step = steps[key];
    if (!step) continue;
    const model = stepModel(step.agent, step.model);
    const reasoningEffort = step.reasoningEffort?.trim();
    normalized[key] = {
      agent: step.agent,
      ...(model ? { model } : {}),
      ...(reasoningEffort && reasoningEffort !== "default" ? { reasoningEffort } : {}),
      ...(typeof step.fastMode === "boolean" ? { fastMode: step.fastMode } : {}),
      ...instructionsField(step.instructions),
      // Only a reviewer has a focus; any other step's lens would be dormant.
      ...(key === "review" ? reviewLensField(step.lens) : {}),
    };
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/**
 * Drops empty selections from a reviewer list, and drops the list entirely when
 * it names one reviewer.
 *
 * A single-entry list is exactly the classic one-reviewer stage, and storing it
 * would make every such pipeline take the fan-out path for no benefit — a
 * second session, a consolidation turn, and a merge of one report into itself.
 */
export function normalizeReviewers(
  reviewers: BuildStepConfig[] | undefined,
): BuildStepConfig[] | undefined {
  if (!reviewers || reviewers.length <= 1) return undefined;
  return reviewers.map((reviewer) => {
    const model = stepModel(reviewer.agent, reviewer.model);
    const reasoningEffort = reviewer.reasoningEffort?.trim();
    return {
      agent: reviewer.agent,
      ...(model ? { model } : {}),
      ...(reasoningEffort && reasoningEffort !== "default" ? { reasoningEffort } : {}),
      ...(typeof reviewer.fastMode === "boolean" ? { fastMode: reviewer.fastMode } : {}),
      ...instructionsField(reviewer.instructions),
      ...reviewLensField(reviewer.lens),
    };
  });
}

export function normalizeReviewPreparation(
  selection: BuildStepConfig | undefined,
): BuildStepConfig | undefined {
  if (!selection) return undefined;
  // Preparation and consolidation are not reviewers, so a lens is dropped.
  const { lens: _lens, ...step } = selection;
  return normalizeSteps({ review: step })?.review;
}

export function sessionPhaseFor(phase: ResumableBuildPhase): PipelineSessionPhase | null {
  return sessionPhaseForBuildPhase(phase);
}

export function executionModeOverrideForPhase(
  phase: ResumableBuildPhase,
): ProviderExecutionMode | undefined {
  return phase === "addressing-findings" ? "build" : undefined;
}

/**
 * @param options.addressFindingsResult The Address session submits a typed fix result
 *   (`addressFindingsReportKind`); an older Address session has no result slot.
 */
export function resumePromptFor(
  phase: ResumableBuildPhase,
  options: {
    addressFindingsResult?: boolean;
    deliveryPolicy?: DeliveryPolicy;
    localResolution?: boolean;
    targetBranch?: string;
  } = {},
): string | null {
  const prRule = pullRequestStageOnlyRule(options.targetBranch);
  switch (phase) {
    case "building":
      return `${prRule}\n\nResume the build pipeline from where you left off. Continue implementing the original ticket, incorporate any messages sent while the pipeline was paused, validate the work as appropriate, and stop when the implementation is ready for review. If review should still not run (no work is needed, or you remain blocked), say so again with \`update_key_information\` (\`continueReview: false\`, \`stopKind\` and \`stopReason\`); otherwise the pipeline continues to review. ${REVIEW_PREPARATION_OUTPUT_CONTRACT} Do not ask questions; make sensible assumptions.`;
    case "reviewing":
      return "Resume the build pipeline review from where you left off. Continue reviewing the current changes against the original ticket and target branch, incorporate any messages sent while the pipeline was paused, and finish with the required structured review result. Use ordinary prose for interim progress and make the final assistant message the only structured report. Do not ask questions; make sensible assumptions.";
    case "addressing-findings":
      return `${prRule}\n\nResume addressing the review findings from where you left off. Incorporate any messages sent while the pipeline was paused, make the required code and test changes, and validate the result as appropriate.${options.addressFindingsResult ? " Commit every fix, then finish with the required fix result: the files you changed, the checks you ran with their results, the failures you fixed, and anything you left with its evidence." : ""} Do not ask questions; make sensible assumptions.`;
    case "verifying":
      return `${prRule}\n\nResume verification from where you left off. Re-check the current codebase against the original ticket and incorporate any messages sent while the pipeline was paused. Use ordinary prose for interim progress, never emit a provisional verdict, and make the final assistant message the only JSON object required by the verification instructions.`;
    case "reworking":
      return `${prRule}\n\nResume fixing the verification failures from where you left off. Incorporate any messages sent while the pipeline was paused, finish the requested fixes, and validate the result as appropriate. ${REVIEW_PREPARATION_OUTPUT_CONTRACT} Do not ask questions; make sensible assumptions.`;
    case "preparing-package":
      return `${prRule}\n\nResume preparing the review package from where you left off. Incorporate any messages sent while the pipeline was paused, finish discovering the validation plan for the committed change, and finish with the required validation plan. Do not ask questions; make sensible assumptions.`;
    case "creating-pr":
      if (options.deliveryPolicy === "push-no-pr") {
        return "Resume pushing the current branch to origin from where you left off. Incorporate messages sent while paused, commit the work as needed, and push the branch. Do not create, edit, or reopen a pull request. Do not merge. Do not ask questions; make sensible assumptions.";
      }
      return `Resume creating the pull request from where you left off. ${PR_CONFLICT_HANDOFF} Incorporate any messages sent while the pipeline was paused and recheck the exact remote base and head before every GitHub write. ${shipPullRequestBaseRule(options.targetBranch ?? "main")} Do not ask questions; make sensible assumptions.`;
    case "resolving-conflicts":
      return `Resume resolving PR merge conflicts from where you left off. Incorporate any messages sent while the pipeline was paused and finish the conflict resolution.${options.localResolution ? " Commit locally without bypassing hooks. Do not push or change any pull request. The PR stage will publish the branch." : ""}

${MERGE_RESOLUTION_VALIDATION_INSTRUCTION}

Do not ask questions; make sensible assumptions.`;
    case "creating-environment":
    case "starting-environment":
    case "waiting-for-setup":
      return null;
  }
}

/** The states pull request detection reports. */
export const PULL_REQUEST_DETECTION_STATES = ["open", "merged", "closed"] as const;

export type PullRequestDetection = {
  url: string;
  state: (typeof PULL_REQUEST_DETECTION_STATES)[number];
  hasMergeConflicts: boolean | null;
  baseBranch?: string;
  /** The commit GitHub reports as the PR's head; absent or null when it did not say. */
  headSha?: string | null;
};

/** Why this observation cannot be recorded against the PR stage's pinned base. */
export function pullRequestBaseMismatch(
  detection: Pick<PullRequestDetection, "url" | "state" | "baseBranch">,
  targetBranch: string,
): string | null {
  const base = detection.baseBranch?.trim();
  const target = targetBranch.trim();
  if (base === target) return null;
  if (!base) {
    return `Could not verify the base of pull request ${detection.url}. The PR stage requires ${target}. Retry after GitHub reports its base branch.`;
  }
  if (detection.state === "merged") {
    return `The pull request ${detection.url} already merged into ${base}, not this pipeline's target branch ${target}.`;
  }
  return `The pull request ${detection.url} targets ${base}, not this pipeline's target branch ${target}. Retry the PR stage to retarget it to ${target}, or change its base on GitHub.`;
}

/**
 * After publication: GitHub reports merge conflicts, so conflict resolution runs. An
 * unknown answer (null, still computing) is not a conflict.
 */
export function pullRequestNeedsConflictResolution(
  detection: Pick<PullRequestDetection, "hasMergeConflicts">,
): boolean {
  return detection.hasMergeConflicts === true;
}

/**
 * A verdict passes when it is complete and no acceptance criterion failed;
 * a passing verdict ships, any other starts another round or fails the run.
 */
export function verificationPassed(
  verdict: Pick<VerificationVerdict, "complete" | "acceptanceCriteria">,
): boolean {
  return verdict.complete && !verdict.acceptanceCriteria?.some((item) => item.status === "failed");
}

/**
 * How long a pipeline may stay in reconnect before it is failed.
 *
 * Without a bound, a bridge that starts but never answers keeps the pipeline in
 * "Reconnecting…" for the life of the process: every tick evicts the provider,
 * rebuilds it, fails again, and nothing ever escalates to the user.
 */
export const DEFAULT_RECONNECT_DEADLINE_MS = 5 * 60_000;

/**
 * How long a finished turn may withhold its structured result before the
 * pipeline fails.
 *
 * `provider.structured()` returning null means "not available yet", which is
 * normal for a tick or two. It is also what a bridge returns after it has
 * forgotten an in-memory result (a restart mid-turn), and there the session is
 * idle forever — so polling it without a deadline is a silent livelock.
 */
export const DEFAULT_STRUCTURED_RESULT_DEADLINE_MS = 2 * 60_000;

/**
 * How many times a review session may be asked to re-emit a report that failed
 * contract validation before the stage fails.
 *
 * A rejected report is not a rejected review: the analysis behind it took a full
 * turn and is usually sound, and only its shape is wrong. Asking the same
 * session for a corrected report is far cheaper than restarting the stage, and
 * the reviewer is told exactly which rules it broke. The count is bounded
 * because a model that cannot satisfy the contract will not start doing so on
 * the tenth attempt, and an unbounded loop is indistinguishable from a hang.
 */
export const MAX_STRUCTURED_REPORT_REPAIR_ATTEMPTS = 3;

/**
 * Minimum spacing between transcript-only snapshot writes for a running turn.
 *
 * Each checkpoint writes the transcript's new chunks and this pipeline's
 * control row, and the supervisor reads a session's whole transcript only at
 * these boundaries (and only when a bounded probe shows it moved), so
 * following a streaming transcript at the tick rate would turn every active
 * build into continuous whole-transcript reads and writes. Status changes and
 * phase transitions still persist immediately; only a pure transcript delta is
 * throttled.
 */
export const DEFAULT_TRANSCRIPT_PERSIST_INTERVAL_MS = 5_000;
export const DEFAULT_STALL_WARNING_MS = 2 * 5 * 60_000;
export const DEFAULT_INTERACTION_PROCESSING_LEASE_MS = 2 * 60_000;
// The policy text is shared with graph agent nodes (item 105), so it lives in
// the protocol; re-exported for the pipeline's callers.
export { UNATTENDED_POLICY_INSTRUCTION, withUnattendedPolicy };

/**
 * The content-bearing change key a transcript snapshot used to persist:
 * `<length>:<serialized tail entry>`.
 *
 * Retained only for progress digests persisted by older workflows. It cannot
 * certify a checkpoint: late tool and subagent updates rewrite earlier rows.
 * Never store this content-bearing string itself.
 */
export function legacyTranscriptFingerprint(messages: readonly unknown[]): string {
  if (messages.length === 0) return "0:";
  let tail: string;
  try {
    tail = JSON.stringify(messages[messages.length - 1]) ?? "";
  } catch {
    // A transcript that cannot be serialized cannot be persisted either; treat
    // every observation as a change so the save path reports the real error.
    tail = String(Date.now());
  }
  return `${messages.length}:${tail}`;
}

const TRANSCRIPT_FINGERPRINT_PREFIX = "tf3:";

/**
 * Fixed-size change detector covering every row in a whole transcript read.
 * Hash rows individually to avoid a second whole-transcript serialization.
 * Bounded probes gate these reads; once paid for, every retained row matters.
 */
export function transcriptFingerprint(messages: readonly unknown[]): string {
  return measuredTranscriptFingerprint(messages).fingerprint;
}

/**
 * {@link transcriptFingerprint} and the UTF-16 length of the rows it
 * serialized, from the same pass: a byte estimate for bounding a retained
 * copy without serializing the transcript a second time.
 */
export function measuredTranscriptFingerprint(messages: readonly unknown[]): {
  fingerprint: string;
  serializedLength: number;
} {
  const digest = createHash("sha256").update(String(messages.length));
  let serializedLength = 0;
  for (const message of messages) {
    const serialized = JSON.stringify(message) ?? "";
    serializedLength += serialized.length;
    digest.update("\0");
    digest.update(serialized);
  }
  return {
    fingerprint: `${TRANSCRIPT_FINGERPRINT_PREFIX}${messages.length}:${digest.digest("hex").slice(0, 32)}`,
    serializedLength,
  };
}

/**
 * Older raw and tf2 keys covered only the newest row. They cannot certify a
 * whole transcript unchanged: rebaseline from inline messages or the next
 * provider read instead of adopting their incomplete comparison.
 */
export function normalizeTranscriptFingerprint(stored: string | undefined): string | undefined {
  return stored?.startsWith(TRANSCRIPT_FINGERPRINT_PREFIX) ? stored : undefined;
}

/**
 * Attach the provider's agent process before a prompt is written.
 *
 * A cold agent process is the slowest thing a dispatch can wait on, and time
 * spent on it inside the request is time the outcome is unknowable if the
 * connection drops. The pipeline recovers from that — it keeps
 * `pendingPromptAttempt` and settles it on the provider's dispatch answer,
 * re-sending the same request id only when the provider proves it never
 * arrived — but recovery is a whole tick, and one that reports the stage as reconnecting on the way. Paying
 * the cold start here instead keeps the send short.
 *
 * Best-effort by contract: the prompt request performs the same work, so a
 * failure is left for it to report rather than pre-empting it here.
 */
export async function attachBeforeDispatch(
  provider: BuildPipelineProvider,
  sessionId: string,
  options?: ProviderPrepareDispatchOptions,
): Promise<void> {
  try {
    await provider.prepareDispatch?.(sessionId, options);
  } catch (error) {
    log.warn("dispatch.prepare-failed", { error: formatLogError(error) });
  }
}

export function elapsedSince(timestamp: string | undefined): number | null {
  if (!timestamp) return null;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? Date.now() - parsed : null;
}

export function elapsedSinceLatest(...timestamps: Array<string | undefined>): number | null {
  const parsed = timestamps
    .map((timestamp) => (timestamp ? Date.parse(timestamp) : Number.NaN))
    .filter(Number.isFinite);
  return parsed.length > 0 ? Date.now() - Math.max(...parsed) : null;
}

export function interactionPresentation(
  request: AgentInteractionRequest,
  session: PipelineSession,
  journalId: string,
  claimedAt: number,
  action: PendingPipelineInteractionResolution["action"],
): PendingPipelineInteractionResolution {
  const visible = action === "decline-and-continue";
  const truncate = (value: string, maximum: number): string =>
    value.length <= maximum ? value : `${value.slice(0, Math.max(0, maximum - 1))}…`;
  const textBody = agentInteractionTextBody(request);
  return {
    journalId,
    sessionKey: session.sessionKey,
    sessionId: session.sdkSessionId,
    interactionId: request.id,
    provider: request.provider,
    kind: request.kind,
    phase: session.phase,
    // A provider's `createdAt` is not durable: OpenCode and the bridges fall
    // back to `Date.now()` on a first-seen miss, so a restart re-dates a live
    // request to *after* the claim that recovery is rebuilding from. The
    // persisted envelope must satisfy `claimedAt >= requestedAt`, so anchor the
    // request to the claim whenever the provider reports a later time.
    requestedAt: Math.min(request.createdAt, claimedAt),
    claimedAt,
    action,
    title: visible
      ? truncate(request.presentation.title, 512)
      : `Unexpected ${request.provider} ${request.kind} authorization`,
    ...(visible && textBody ? { body: truncate(textBody, 1_024) } : {}),
    questions: visible
      ? request.presentation.questions.slice(0, 4).map((question) => ({
          prompt: truncate(question.prompt, 512),
          // Labels are sufficient for review. Provider values may carry secrets or
          // executable content and never belong in workflow-owned persistence.
          options: question.options.slice(0, 8).map((option) => truncate(option.label, 128)),
        }))
      : [],
  };
}

export function appendInteractionSummary(
  summary: AgentInteractionWorkflowSummary | undefined,
  pending: PendingPipelineInteractionResolution,
  outcome: AgentInteractionOutcome,
  rawResolvedAt: number,
): AgentInteractionWorkflowSummary {
  // The summary validator enforces `lastResolvedAt >= firstSeenAt`. A clock that
  // stepped backwards between the request and its resolution must degrade to an
  // equal timestamp, never to an unparseable snapshot.
  const resolvedAt = Math.max(rawResolvedAt, pending.requestedAt);
  const next: AgentInteractionWorkflowSummary = summary
    ? structuredClone(summary)
    : { version: AGENT_INTERACTION_SUMMARY_VERSION, entries: [] };
  const existing = next.entries.find(
    (entry) =>
      entry.provider === pending.provider &&
      entry.kind === pending.kind &&
      entry.phase === pending.phase &&
      entry.sessionId === pending.sessionId &&
      entry.outcome === outcome,
  );
  if (existing) {
    existing.count += 1;
    existing.firstSeenAt = Math.min(existing.firstSeenAt, pending.requestedAt);
    existing.lastResolvedAt = Math.max(existing.lastResolvedAt ?? 0, resolvedAt);
    return next;
  }
  if (next.entries.length >= AGENT_INTERACTION_LIMITS.maxWorkflowSummaries) {
    // Summary capacity is metadata-only and must not make resolution fail. Fold
    // into the oldest same-outcome entry when possible; transcript records stay
    // independently bounded and exact.
    const folded = next.entries.find((entry) => entry.outcome === outcome);
    if (folded) {
      folded.count += 1;
      folded.lastResolvedAt = Math.max(folded.lastResolvedAt ?? 0, resolvedAt);
    }
    return next;
  }
  next.entries.push({
    provider: pending.provider,
    kind: pending.kind,
    phase: pending.phase,
    sessionId: pending.sessionId,
    firstSeenAt: pending.requestedAt,
    lastResolvedAt: resolvedAt,
    outcome,
    count: 1,
  });
  return next;
}

export function logInteractionOutcome(
  pending: PendingPipelineInteractionResolution,
  outcome: AgentInteractionOutcome,
  resolvedAt: number,
  count: number,
): void {
  // Deliberately metadata-only. Never add title/body/options, provider values,
  // URLs, commands, paths, answers, session IDs or workflow IDs here.
  log.info("interaction.resolved", () => ({
    provider: pending.provider,
    kind: pending.kind,
    phase: pending.phase,
    outcome,
    latencyMs: Math.max(0, resolvedAt - pending.requestedAt),
    count,
  }));
}
