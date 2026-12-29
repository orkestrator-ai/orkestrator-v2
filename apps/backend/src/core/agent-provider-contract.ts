import type { CompactionNotes, CompactionNotesGiven } from "@orkestrator/protocol/compaction-notes";
import type { CapabilitySessionPlugin } from "@orkestrator/protocol/capability-resources";
import type {
  NativeAgentToolOutputRead,
  ToolOutputReadRequest,
} from "@orkestrator/protocol/native-agent-tool-output";
import type { AgentActivityState } from "@orkestrator/protocol/agent-activity";
import type { TurnFailureKind } from "@orkestrator/protocol/agent-usage-limits";
import type { ProviderFailureReason } from "@orkestrator/protocol/provider-failures";
import type {
  AgentInteractionApplyOutcome,
  AgentInteractionOrigin,
  AgentInteractionPolicy,
  AgentInteractionProvider,
  AgentInteractionResolution,
  AgentInteractionQuestionAnswer,
  AgentInteractionSnapshot,
} from "@orkestrator/protocol/agent-interactions";
import type { PermissionRuleSubject } from "@orkestrator/protocol/permission-rules";
import type {
  AgentModel,
  NativeAgentBackgroundTaskSummary,
  NativeAgentCapabilities,
  NativeAgentComposerState,
  NativeAgentContextUsage,
  NativeAgentExecutionPolicy,
  NativeAgentControlUpdate,
  NativeAgentForkOutcome,
  NativeAgentNotice,
  NativeAgentQueueSnapshot,
  NativeAgentAuthStatus,
  NativeAgentMcpServer,
  NativeAgentMcpServerAction,
  NativeAgentDefaultModelResolution,
  NativeAgentReadiness,
  NativeAgentRateLimitWindow,
  NativeAgentResumeEntry,
  NativeAgentRuntimeNotice,
  NativeAgentRuntimeSummary,
  NativeAgentSessionAction,
  NativeAgentSessionActionOutcome,
  NativeAgentSessionBranchList,
  NativeAgentSlashCommand,
  NativeAgentTurnActivity,
  NativeAgentTurnPhase,
} from "@orkestrator/protocol/native-agent";
import type { ChangeEvidencePosition } from "@orkestrator/protocol/session-activity-batch";
import type { JsonSchema, StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import type { NativeAgentBridgeCommandInvocation } from "@orkestrator/protocol/agent-command-catalogue";
import type { NativeAgentCommandRefreshOutcome } from "@orkestrator/protocol/native-agent";
import type { WorkflowResultTurnSlot } from "@orkestrator/protocol/workflow-results";
import type { PromptAttachment } from "./prompt-attachments.js";

export type ProviderStatus = "running" | "blocked" | "idle" | "error" | "missing";
export type ProviderActivityState = AgentActivityState | "missing";

export interface ProviderActivityObservation {
  state: ProviderActivityState;
  /** Content-free provider item ids that require attention in this session. */
  asyncQuestionItemIds?: string[];
  /** See `SessionActivityObservation.asyncQuestionEpoch`. */
  asyncQuestionEpoch?: string;
  /** The composer can accept input even if background work keeps `state` working. */
  readyForInput?: boolean;
  /** A released root turn still owes a response, independently of composer readiness. */
  completionPending?: boolean;
  /** See `SessionActivityObservation.turnFailed`: the latest turn ended on an error. */
  turnFailed?: true;
  /**
   * Opaque revision of what the session view shows beyond its activity
   * (`SessionActivityObservation.contentRevision`). A bridge that reports it
   * lets the backend announce a change to an idle session's view.
   */
  contentRevision?: string;
  /**
   * Where the bridge's change-evidence spool stands
   * (`SessionActivityObservation.changeEvidence`). Absent from older bridges,
   * whose evidence is then read after every sweep as before.
   */
  changeEvidence?: ChangeEvidencePosition;
  /**
   * Changes whenever the bridge saw the model's context rewritten
   * (`SessionActivityObservation.contextGeneration`). Absent: unknown.
   */
  contextGeneration?: string;
}

/**
 * One session's answer from {@link NativeAgentRuntimeProvider.observeActivityBatch}.
 * `unavailable`: the bridge could not read it — uncertainty, never evidence of
 * idleness or deletion. `deferred`: it did not fit the batch response budget
 * and must be read through the single-session route.
 */
export type ProviderActivityBatchEntry = ProviderActivityObservation | "unavailable" | "deferred";
export type ProviderExecutionMode = "plan" | "build";
export type ProviderAgent = AgentInteractionProvider;

/** See {@link ProviderSessionObservation.activity}. */
export interface ProviderSessionActivity {
  /** Absent when the read carried no task record; empty when it reported none. */
  backgroundTasks?: NativeAgentBackgroundTaskSummary[];
  turn?: NativeAgentTurnActivity;
}

export interface ProviderSessionObservation {
  status: ProviderStatus;
  /** Request-scoped completion proof; never evidence of prompt dispatch. */
  turnSettled?: boolean;
  /** Cumulative session consumption only; context-window occupancy is not interchangeable. */
  contextUsage?: NativeAgentContextUsage;
  /** A terminal provider is still reconciling its exact cumulative total. */
  usagePending?: boolean;
  /**
   * This idle turn still has live background work or a retained continuation
   * for the current request. The composer can take input, but a workflow
   * awaiting this turn's result must keep supervising it.
   */
  backgroundWorkLive?: boolean;
  /**
   * What the session is doing beyond its transcript, as the snapshot that
   * answered this read reported it: background tasks and the running turn's
   * activity. Present only from a provider whose read carries the snapshot
   * (the HTTP bridges); a workflow keeps it so its view can draw what an
   * interactive tab draws. Absent when the read reported neither.
   */
  activity?: ProviderSessionActivity;
  /** Released Claude dispatches whose query is still awaiting its root continuation. */
  retainedContinuationRequestIds?: string[];
  /**
   * Set beside `status: "error"` when the provider itself stopped the turn
   * partway, not the model: `restart` means a provider restart cut it short
   * and the same session can continue it. The Codex, Claude and Pi bridges
   * and the OpenCode provider report one; an unknown value is dropped, so that turn fails as before.
   */
  interruption?: ProviderTurnInterruption;
  /**
   * The request id of the turn `interruption` cut short, when the provider
   * knows it. Session status is per session, not per request: until the next
   * turn starts, the notice still describes the earlier one. A bridge that
   * predates this field leaves it unset, and the notice is then taken to be
   * about whichever request the caller is watching, as before.
   */
  interruptedRequestId?: string;
  /**
   * Why the session's latest read-only turn ran its commands without the
   * provider's command sandbox, which cannot run where the session runs (a
   * container, or Linux without a working bubblewrap): the read-only command
   * filter was the whole boundary. Reported by the Claude bridge
   * and recorded on the Multi Review step it belongs to.
   */
  commandSandboxOff?: string;
}

/**
 * What {@link AgentSessionProvider.turnTerminalError} answers for a turn the
 * user stopped. A workflow reads it as a failed turn; the unread bell does not.
 */
export const TURN_STOPPED_BY_USER_MESSAGE = "Query stopped by user.";

/** A provider-caused stop of a turn the same session can continue. */
export type ProviderTurnInterruption = "restart";

export interface ProviderPromptImage {
  filename: string;
  data: string;
}

export interface ProviderSessionRegistration {
  origin: AgentInteractionOrigin;
  interactionPolicy: AgentInteractionPolicy;
  /** Backend-owned leaf-review identity, reconstructed from durable workflow state. */
  reviewerSession?: boolean;
  phase?: string;
  workflowId?: string;
  provider?: ProviderAgent;
  fence?: string | number;
}

export interface AgentInteractionProviderCapability {
  listPendingInteractions(sessionId: string): Promise<AgentInteractionSnapshot>;
  resolveInteraction(
    sessionId: string,
    interactionId: string,
    resolution: AgentInteractionResolution,
  ): Promise<AgentInteractionApplyOutcome>;
  watchInteractions?(sessionId: string, onRevision: (revision: number) => void): () => void;
  /**
   * Pause (`held`) or resume a request's deadline where it is enforced.
   * Absent where no provider deadline exists to pause (OpenCode).
   */
  holdInteraction?(
    sessionId: string,
    interactionId: string,
    held: boolean,
  ): Promise<AgentInteractionApplyOutcome>;
  /**
   * What an Orkestrator permission rule may match for one pending request
   * (todo 0723 (retired)), read from the provider's own payload when the request was last
   * listed. `null` when the request is not one a rule may answer: the bridge
   * did not mark it exact, a detail was truncated, or no allow-once answer
   * exists. Absent on adapters with nothing a rule could answer.
   */
  permissionRuleDetail?(
    sessionId: string,
    interactionId: string,
  ): PermissionRuleRequestDetail | null;
}

/**
 * The structured operation behind one approval, and how to answer it once.
 * Never logged: it holds commands and paths.
 */
export interface PermissionRuleRequestDetail {
  subject: PermissionRuleSubject;
  /** The provider's own suggested command prefix, a preselection hint only. */
  proposal?: string[];
  /**
   * The question answers that select the provider's allow-once option, for
   * a request that asks its choice as a question (ACP). Empty otherwise.
   */
  allowOnceAnswers: AgentInteractionQuestionAnswer[];
}

export class PromptRejectedError extends Error {
  /**
   * The bridge restored a claim for this request id without its outcome and cannot say
   * whether its turn ran. It refuses the id for good, so retrying it can never
   * succeed; a resend needs a new id.
   */
  readonly requestIdRetired: boolean;

  constructor(message: string, options?: { requestIdRetired?: boolean }) {
    super(message);
    this.name = "PromptRejectedError";
    this.requestIdRetired = options?.requestIdRetired === true;
  }
}

/**
 * A bridge refused a wider execution policy for a session live on it. Only a
 * bridge restart applies one, which is the backend's call to make: a session
 * loaded from disk has no live policy and takes the one it is given.
 */
export class BridgePolicyWideningRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgePolicyWideningRefusedError";
  }
}

export class ProviderUnavailableError extends Error {
  /** Delay the next dispatch while a request's terminal evidence is still settling. */
  readonly retryAfterMs?: number;
  /**
   * The bridge answered the prompt route with a transient refusal (503, 408,
   * 425 or 429): it did not process the prompt and the same request id may be
   * sent again. Set only from a received answer, never from a transport
   * failure, which stays ambiguous (`AmbiguousPromptDispatchError`).
   */
  readonly transientPromptRefusal?: boolean;
  /** The prompt route definitively refused this send because another turn is running. */
  readonly sessionBusy?: boolean;

  constructor(
    message: string,
    options?: {
      cause?: unknown;
      retryAfterMs?: number;
      transientPromptRefusal?: boolean;
      sessionBusy?: boolean;
    },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProviderUnavailableError";
    this.retryAfterMs = options?.retryAfterMs;
    if (options?.transientPromptRefusal) this.transientPromptRefusal = true;
    if (options?.sessionBusy) this.sessionBusy = true;
  }
}

/**
 * The request provably never reached the provider.
 *
 * This is a strict subset of "unavailable": the transport failed while opening
 * the connection, so no byte of the request was written. That distinction is
 * the difference between a retryable rejection and a dispatch whose outcome is
 * genuinely unknown — see `AmbiguousPromptDispatchError`. Only failures that
 * can be proven to precede the first written byte may use this class; anything
 * that could have been observed by the provider stays ambiguous.
 */
export class ProviderUnreachableError extends ProviderUnavailableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderUnreachableError";
  }
}

/**
 * Provider setup failed before the prompt request was written.
 *
 * MCP registration and permission preparation happen outside the prompt
 * request. A failure here is unambiguously retryable: callers may reset a
 * durable `dispatching` marker and send the same request id again.
 */
export class ProviderDispatchPreparationError extends ProviderUnavailableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ProviderDispatchPreparationError";
  }
}

export class ProviderSessionFailedError extends Error {
  readonly agent: ProviderAgent;
  readonly detail: string;
  readonly interruption?: ProviderTurnInterruption;
  /** See {@link ProviderSessionObservation.interruptedRequestId}. */
  readonly interruptedRequestId?: string;
  /**
   * The bridge's structured `errorCode` for the failure: `usage-limit` when the
   * provider said the plan allowance is used up. Older bridges never send it.
   */
  readonly failureKind?: TurnFailureKind;
  /** The bridge's structured `failureReason`, when its provider's error names the class. */
  readonly failureReason?: ProviderFailureReason;
  readonly activity?: ProviderSessionActivity;
  /**
   * The session's cumulative meter when the read that found the failure
   * already had it, so a workflow keeps the turn's tokens (an OpenCode
   * restart that cut a turn whose result was already submitted).
   */
  readonly contextUsage?: NativeAgentContextUsage;

  constructor(
    agent: ProviderAgent,
    detail: string,
    options: {
      interruption?: ProviderTurnInterruption;
      interruptedRequestId?: string;
      failureKind?: TurnFailureKind;
      failureReason?: ProviderFailureReason;
      activity?: ProviderSessionActivity;
      contextUsage?: NativeAgentContextUsage;
    } = {},
  ) {
    super(`The ${agent} session failed: ${detail}`);
    this.name = "ProviderSessionFailedError";
    this.agent = agent;
    this.detail = detail;
    if (options.failureKind) this.failureKind = options.failureKind;
    if (options.failureReason) this.failureReason = options.failureReason;
    if (options.activity) this.activity = options.activity;
    if (options.contextUsage) this.contextUsage = options.contextUsage;
    if (options.interruption) this.interruption = options.interruption;
    if (options.interruption && options.interruptedRequestId) {
      this.interruptedRequestId = options.interruptedRequestId;
    }
  }
}

/**
 * Whether a restart notice is about an earlier request than `requestId`.
 *
 * Bridges clear the notice when the next turn starts, so a notice naming
 * another request, while the provider confirms `requestId` is still pending,
 * means its own turn was accepted and has not started yet. Both halves are
 * needed: a name can be stale (Claude rewrites its turn-in-flight mark after
 * the turn starts, so a bridge killed in between restores the previous
 * request's name), and a provider that restarted no longer holds the request
 * it lost. Anything short of both reads the notice at face value.
 */
async function interruptionSuperseded(
  provider: Pick<AgentSessionProvider, "dispatchStatus">,
  sessionId: string,
  observation: Pick<ProviderSessionObservation, "status" | "interruption" | "interruptedRequestId">,
  requestId: string | undefined,
): Promise<boolean> {
  if (
    requestId === undefined ||
    observation.status !== "error" ||
    observation.interruption === undefined ||
    observation.interruptedRequestId === undefined ||
    observation.interruptedRequestId === requestId ||
    !provider.dispatchStatus
  ) {
    return false;
  }
  const accepted = await provider
    .dispatchStatus(sessionId, requestId)
    .catch(() => "unknown" as const);
  return accepted === "pending";
}

/**
 * The superseded notice read as what it says about `requestId`: its turn has
 * not settled. Idle rather than error, so no caller fails or continues the
 * request on another turn's outcome; `turnSettled: false` makes every workflow
 * owner wait for the turn instead of reading its result.
 */
function supersededInterruption(
  observation: ProviderSessionObservation,
): ProviderSessionObservation {
  const superseded: ProviderSessionObservation = {
    ...observation,
    status: "idle",
    turnSettled: false,
  };
  delete superseded.interruption;
  delete superseded.interruptedRequestId;
  return superseded;
}

export async function readProviderStatus(
  provider: Pick<
    AgentSessionProvider,
    "status" | "observeSession" | "settleTurn" | "dispatchStatus"
  >,
  sessionId: string,
  requestId?: string,
  /**
   * `provider.observeSession(sessionId)` already in flight, started by a
   * caller that reads it beside another read of the same session (the
   * build-pipeline pass, `observePipelinePass`). Its failure is handled here
   * exactly as a failure of the read made here would be.
   */
  started?: Promise<ProviderSessionObservation>,
): Promise<
  ProviderSessionObservation & {
    error?: string;
    failureKind?: TurnFailureKind;
    failureReason?: ProviderFailureReason;
  }
> {
  try {
    const observation = started
      ? await started
      : provider.observeSession
        ? await provider.observeSession(sessionId)
        : { status: await provider.status(sessionId) };
    if (await interruptionSuperseded(provider, sessionId, observation, requestId)) {
      return supersededInterruption(observation);
    }
    if (
      requestId &&
      observation.status === "idle" &&
      observation.retainedContinuationRequestIds?.includes(requestId)
    ) {
      return { ...observation, backgroundWorkLive: true };
    }
    // Only workflow owners supply a durable request id. UI/status observers
    // must never change another caller's turn permissions.
    if (requestId && (observation.status === "idle" || observation.status === "error")) {
      const settled = await provider.settleTurn?.(sessionId, requestId);
      // Keep lifecycle truthful: an unproven completion is NOT positive
      // evidence of a dispatch, especially while a prompt is parked.
      if (settled !== undefined) return { ...observation, turnSettled: settled };
    }
    return observation;
  } catch (error) {
    if (error instanceof ProviderSessionFailedError) {
      const failed: ProviderSessionObservation = {
        status: "error",
        ...(error.activity ? { activity: error.activity } : {}),
        ...(error.contextUsage ? { contextUsage: error.contextUsage } : {}),
        ...(error.interruption ? { interruption: error.interruption } : {}),
        ...(error.interruptedRequestId ? { interruptedRequestId: error.interruptedRequestId } : {}),
      };
      if (await interruptionSuperseded(provider, sessionId, failed, requestId)) {
        return supersededInterruption(failed);
      }
      const settled = requestId ? await provider.settleTurn?.(sessionId, requestId) : undefined;
      return {
        ...failed,
        ...(settled !== undefined ? { turnSettled: settled } : {}),
        error: error.detail,
        ...(error.failureKind ? { failureKind: error.failureKind } : {}),
        ...(error.failureReason ? { failureReason: error.failureReason } : {}),
      };
    }
    throw error;
  }
}

export class AmbiguousPromptDispatchError extends ProviderUnavailableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AmbiguousPromptDispatchError";
  }
}

/**
 * What a provider can still prove about one dispatch request id.
 *
 * `dispatched` is an assertion, not a guess: the provider holds a durable
 * record that this exact id was accepted, including a completed request.
 * `pending` additionally proves the accepted request has not finished yet;
 * only that stronger evidence can supersede another request's restart notice.
 * `lost` is the other assertion: an
 * earlier provider process recorded the id, this one cannot tell whether its
 * turn ran, and it will refuse the id for good (the read-only twin of a prompt
 * refused with `requestIdRetired`). Neither is "never sent". `absent` is the
 * only negative and an assertion too: the provider can prove the id never
 * reached it and that a send under it now would be its first delivery, so a
 * recovered `dispatching` request may be re-sent under the same id (to-do 0223, retired). A
 * provider answers it only while its journal is complete for the session.
 * Everything else — no record, an unreadable or incomplete journal, a provider
 * that predates `lost` or `absent` — is `unknown`, so a lost record can never
 * be mistaken for a prompt that was never sent.
 */
export type ProviderDispatchStatus = "dispatched" | "pending" | "unknown" | "lost" | "absent";
/**
 * Steering reports positive evidence that a queued instruction was removed,
 * and never `lost`: a steer journal has no retired state. `waiting` is a
 * delivered instruction the agent has not read yet (Claude holds it until the
 * current step ends); it ends as `dispatched` or `absent`.
 */
export type ProviderSteerDispatchStatus = "dispatched" | "waiting" | "unknown" | "absent";

/** The provider run a backend-owned steer may still target. */
export type ProviderActiveSteerRun =
  | { state: "running"; runId: string }
  | { state: "idle" }
  | { state: "unknown" }
  | { state: "unsupported" };

/**
 * Private action shape used only after the backend has persisted admission.
 * The public renderer action deliberately carries neither identity nor a run.
 */
export type ProviderNativeAgentSessionAction =
  | Exclude<NativeAgentSessionAction, { kind: "steer" }>
  | {
      kind: "steer";
      text: string;
      requestId: string;
      expectedRunId: string;
      /**
       * `user`: the user typed it for this run, so a stop before it lands
       * withdraws it where the provider holds steers (OpenCode's inbox; to-do
       * 8100 (retired)). Mail and queued steers leave it out and are never withdrawn.
       */
      origin?: "user";
      /** Stop the running step first; only where `steerInterruptSupported`. */
      interrupt?: true;
    };

export interface ProviderCreateSessionOptions {
  /** Verified private plugin directories from the owning launch. */
  capabilityPlugins?: CapabilitySessionPlugin[];
  /** Explicit tool restriction for providers without a native read-only mode. */
  readOnly?: boolean;
  /**
   * Backend-owned identity for one leaf review session.
   *
   * OpenCode persists this marker with the session so a recreated provider can
   * distinguish a reviewer from a coordinator before temporarily granting the
   * reviewer's constrained shell rules.
   */
  reviewerSession?: boolean;
  clientSessionKey?: string;
  mode?: ProviderExecutionMode;
  model?: string;
  /**
   * The session's reasoning effort. Omitted, a provider may fill it from its
   * connection defaults; `null` states that this session has none, so the
   * runtime's own default applies and no connection default is inherited.
   */
  effort?: string | null;
  fastMode?: boolean;
  /** Tab-scoped Orkestrator MCP credential for bridges with per-session config. */
  agentMcp?: Pick<
    NonNullable<ProviderSendOptions["agentMcp"]>,
    "url" | "token" | "readOnlyToken" | "design"
  >;
  interaction?: ProviderSessionRegistration;
  /** Immutable backend-owned execution policy for this provider session. */
  policy?: NativeAgentExecutionPolicy;
}

/**
 * The agent tab a turn runs in, for providers whose Orkestrator tool
 * connection is environment-wide (OpenCode): the agent names this mailbox
 * on its mail calls instead of guessing among the environment's tabs.
 */
export interface ProviderTabMail {
  environmentId: string;
  tabId: string;
}

/** One pipeline worker's mailbox and the signed capability that acts as it. */
export interface ProviderWorkerMail {
  environmentId: string;
  tabId: string;
  capability: string;
}

export interface ProviderSendOptions {
  /**
   * The project whose notes this session's agent follows. The provider keeps
   * them ready for a compaction (`native-agent/compaction-notes.ts`); the
   * prompt itself carries them or not as its sender decided. Absent for an
   * agent that gets none: a subork, a goal check, the top-level coordinator.
   */
  notesProjectId?: string;
  /** Keep this automated Build request from switching to a plan approval. */
  preventPlanMode?: boolean;
  /** Per-turn mutation boundary; independent of plan/build response semantics. */
  readOnly?: boolean;
  /**
   * The fixed coordinator rules, for a provider that can hold them in its
   * system channel (network-bytes 3007). Sent on every coordinator turn; a
   * provider that holds them says so through
   * {@link NativeAgentRuntimeProvider.holdsCoordinatorInstructions}.
   */
  coordinatorInstructions?: string;
  /**
   * OpenCode reviewer exception: allow a constrained set of read-only shell
   * commands under this backend policy while readOnly disables mutation tools.
   * Resupplied on dispatch, but applied only to a durably marked reviewer.
   */
  reviewShellPolicy?: NativeAgentExecutionPolicy;
  /**
   * Exact workflow-result MCP tool to expose for this turn, when present: a
   * kind's tool, or a graph output port's own `submit_<port>`.
   */
  workflowResultTool?: string;
  /**
   * Artifact-only `scopeCapability` for this turn, for providers whose
   * Orkestrator tool connection is environment-wide. Delivered to the agent
   * as trusted dispatch instructions; never logged or shown in transcripts.
   */
  artifactGrant?: string;
  /**
   * A build pipeline worker's own mail identity, for providers whose
   * Orkestrator tool connection is environment-wide (OpenCode), on a turn
   * with no workflow-result capability. Delivered to the agent as trusted
   * dispatch instructions; never logged or shown in transcripts.
   */
  workerMail?: ProviderWorkerMail;
  /**
   * The agent tab this turn runs in, for providers whose Orkestrator tool
   * connection is environment-wide (OpenCode). Delivered to the agent as
   * trusted dispatch instructions.
   */
  tabMail?: ProviderTabMail;
  /**
   * The result key of the attempt `workflowResultTool` belongs to. Bridges that
   * gate tools themselves (Claude, Cursor, Grok, Pi; Codex checks the tools are
   * listed) let that attempt's tools through a read-only turn only for calls
   * naming this key.
   */
  workflowResultKey?: string;
  /**
   * Every output slot of a graph activation turn (1 to 16, distinct keys).
   * `workflowResultTool` / `workflowResultKey` are its first entry, so a
   * bridge that predates slots still sees one. A slot's tool is a port's own
   * `submit_<port>`, or on OpenCode the shared `submit_graph_output`.
   */
  workflowResultSlots?: WorkflowResultTurnSlot[];
  /**
   * The graph activation tools this turn's credential lists beside its slots:
   * a subset of `GRAPH_ACTIVATION_EXTRA_TOOLS` (`report_progress`,
   * `read_artifact`, `ask_human`).
   */
  workflowResultExtraTools?: string[];
  requestId: string;
  attachments?: PromptAttachment[];
  images?: ProviderPromptImage[];
  schema?: JsonSchema;
  mode?: ProviderExecutionMode;
  fastMode?: boolean;
  subAgent?: string;
  executionAgent?: string;
  includeLocalSettings?: boolean;
  promptSuggestions?: boolean;
  model?: string;
  effort?: string;
  parameterValues?: Record<string, string | boolean>;
  persistDefaults?: boolean;
  /**
   * The session's approval mode, in the provider's own vocabulary. Absent
   * means the execution policy alone decides, as it always did.
   */
  approvalMode?: string;
  /**
   * False is literal intent: the provider must not interpret the prompt as a
   * command. Providers without a native suppression mechanism are guarded by
   * the backend before dispatch (see `literalCommandSuppression`).
   */
  allowProviderCommands?: boolean;
  /**
   * The command the backend resolved against this provider's own enhanced
   * catalogue. Only ever set for a descriptor that came from that catalogue;
   * the provider revalidates it against its private registry and refuses
   * (never downgrades to plain text) when it no longer matches.
   */
  command?: NativeAgentBridgeCommandInvocation;
  /** Scoped Orkestrator MCP connection for providers with a qualified delivery path. */
  agentMcp?: {
    design?: boolean;
    url: string;
    token: string;
    /** Alternate authentication for a read-only turn, with credential tools and Linear file writes disabled. */
    readOnlyToken?: string;
    /** Signed one-attempt argument for providers using a persistent MCP broker. */
    workflowResultCapability?: string;
    /**
     * A backend workflow turn's artifact-only connection: the bridge adds an
     * `orkestrator-artifacts` MCP server at this connection's origin
     * (`/artifact-mcp`) authenticated by `token`, the turn's artifact grant.
     * Never logged or shown in transcripts.
     */
    artifacts?: { token: string };
  };
  /** Verified private capability plugins from this session's launch record. */
  capabilityPlugins?: CapabilitySessionPlugin[];
}

export type ProviderPrepareDispatchOptions = {
  capabilityPlugins?: ProviderSendOptions["capabilityPlugins"];
  readOnly?: boolean;
  /**
   * The tab-scoped Orkestrator MCP credential this turn will use.
   *
   * Supplied so a warm-up attach can connect the right identity instead of
   * the process-env one, which would force the prompt to rebuild the
   * session. Best-effort, like the attach itself.
   */
  agentMcp?: ProviderSendOptions["agentMcp"];
  /** Exact workflow-result MCP tool this turn will expose, when present. */
  workflowResultTool?: string;
  /** A graph activation's result slots; see `ProviderSendOptions`. */
  workflowResultSlots?: ProviderSendOptions["workflowResultSlots"];
  /** A graph activation's extra tools; see `ProviderSendOptions`. */
  workflowResultExtraTools?: ProviderSendOptions["workflowResultExtraTools"];
};

/**
 * What one session cannot do although its platform's table says the platform
 * may. The projection narrows the advertised capabilities by it, so a control
 * the session would refuse is not offered. An OpenCode 2.x preview session is
 * why it exists: the platform is `opencode` either way, and the 1.x actions
 * (compact, undo, redo, fork, attachments, slash commands) are not built for
 * 2.x yet.
 */
export interface ProviderCapabilityLimits {
  /** Platform actions this session does not offer. */
  withoutActions?: ReadonlyArray<keyof NonNullable<NativeAgentCapabilities["actions"]>>;
  /** Neither files nor images can be attached. */
  withoutAttachments?: true;
  withoutSlashCommands?: true;
  withoutFork?: true;
}

export interface ProviderInteractiveSnapshot {
  status: ProviderStatus;
  /** Narrows the platform's capabilities for this session; see {@link ProviderCapabilityLimits}. */
  capabilityLimits?: ProviderCapabilityLimits;
  messages: unknown[];
  /** Stable provider identity accepted by list/resume, when distinct from the live handle. */
  resumableSessionId?: string;
  /** False when the provider supplied only a bounded transcript tail. */
  messagesComplete?: boolean;
  title?: string;
  shareUrl?: string | null;
  composer?: NativeAgentComposerState;
  /**
   * Provider-owned session model, distinct from the catalog default that
   * `composer.selectedModelId` may still advertise.
   */
  sessionModelId?: string;
  sessionReasoningId?: string;
  /** Compact transcript evidence for body-free progressive state reads. */
  lastAssistantModelId?: string;
  lastAssistantReasoningId?: string;
  readiness?: NativeAgentReadiness;
  controls?: NativeAgentControlUpdate;
  providerRevision?: number;
  providerGeneration?: string | number;
  /**
   * The bridge's own command-inventory revision, when it tracks one. A change
   * tells the backend its cached catalogue is out of date — push freshness
   * carried by a read the projection already makes, never a new poll.
   */
  commandCatalogueRevision?: number;
  phase?: NativeAgentTurnPhase;
  turnStartedAt?: number;
  /** What the provider reports doing inside the running turn, when it does. */
  turnActivity?: NativeAgentTurnActivity;
  /**
   * The running turn's id, the same one {@link NativeAgentRuntimeProvider.activeSteerRun}
   * answers, while the turn runs. The projection publishes it so a steer is
   * bound to the turn the view showed (to-do 8107 (retired)).
   */
  turnRunId?: string;
  contextUsage?: NativeAgentContextUsage;
  policy?: NativeAgentExecutionPolicy;
  rateLimits?: NativeAgentRateLimitWindow[];
  runtime?: NativeAgentRuntimeSummary;
  /** False when optional runtime health could not be read for this snapshot. */
  runtimeHealthAuthoritative?: boolean;
  providerQueue?: NativeAgentQueueSnapshot;
  /**
   * The interaction kinds this *session* can raise, when the provider reports.
   *
   * Overrides the platform table: a Pi session with its approval gate off
   * raises nothing, and the table says only what the platform may raise.
   * Absent leaves the table standing; present-and-empty is a real "never asks".
   */
  interactionKinds?: string[];
  notices?: NativeAgentNotice[];
  backgroundTasks?: NativeAgentBackgroundTaskSummary[];
  suggestedPrompt?: string;
  completionBlockedByBackgroundTasks?: boolean;
  error?: string;
  /**
   * Identity and provider-reported timing for this failed turn: when an
   * exhausted window resets, and how long the provider asked callers to wait
   * (`retryAfterMs`, bounded to a day).
   */
  failedTurn?: { id: string; occurredAt: string; resetsAt?: string; retryAfterMs?: number };
  /**
   * The provider-neutral reason for `error`, when the bridge translated one
   * from the provider's own code. Absent: `error`'s text classifies it.
   */
  failureReason?: ProviderFailureReason;
}

/** Transcript-only provider read. Optional metadata must never be fetched here. */
export interface ProviderTranscriptSnapshot {
  messages: unknown[];
  /** Absolute position of the first message within the current history epoch. */
  historyStartIndex?: number;
  /** Parts omitted from the first retained message by the provider's byte bound. */
  omittedParts?: number;
  /**
   * Whole messages the provider's byte bound dropped ahead of this window. Set
   * only for a byte trim: one oversized turn can leave a short tail that is
   * nonetheless missing real, pageable history.
   */
  byteOmittedMessages?: number;
  /** False when the provider supplied only a bounded retained tail. */
  complete?: boolean;
  title?: string;
  revision?: number;
  generation?: string | number;
  /** Stable across ordinary edits; changes when history continuity resets. */
  historyEpoch?: string;
  /** A bridge/backend cache may be displayed while exact recovery continues. */
  freshness?: "cached" | "current";
  /** Provider/bridge conditional token; scoped to this source session/window. */
  sourceToken?: string;
  /**
   * `summary` when the provider already replaced large bodies with detail
   * locators before windowing (bridge transcript v2). The window then measures
   * lightweight rows, so a short one is not a sign of a raw artifact having
   * pushed messages out, and details resolve through `transcriptDetail`.
   */
  representation?: "summary";
  /** Source supports direct history pages, even when this window starts at the first message. */
  historyPageable?: boolean;
  /**
   * Provider page cursor for history before the first message, scoped to
   * `historyEpoch`. A provider that pages by message rather than by absolute
   * position (OpenCode) sends one without `historyStartIndex`.
   */
  historyCursor?: string;
  /**
   * A provider page cursor for the history before the row of `messages` with
   * this id, in the same epoch as `historyCursor`; undefined for a row that
   * cannot name one (not in `messages`, or not where a page can end). A
   * reader that holds fewer rows than the snapshot sent names its first kept
   * row this way, since `historyCursor` would page from before rows it dropped.
   * Present whenever the source pages, including a window that starts at the
   * first message and so carries no `historyCursor` (#2285).
   */
  historyCursorBefore?: (messageId: string) => string | undefined;
  /**
   * A provider page cursor for the history before the end of `messages`, in
   * the same epoch: its first page holds the window's newest rows again, and
   * the reader deduplicates them by id. It names the window's own end, never
   * "the newest rows": appends do not move the epoch, and the backend caches a
   * page under its cursor as immutable within one. The last resort for a reader none of
   * whose kept rows can name a cursor, such as one left holding only the
   * error row of a response whose main row its byte bound dropped (#2285).
   */
  historyCursorAtEnd?: string;
  /**
   * Rows from before `messages` that changed recently, newest change first,
   * in the same representation as `messages`. A row is one model response,
   * so a late tool result or subagent report can land on a row newer ones
   * have pushed out of the window; readers replace their copies of these.
   */
  revisedMessages?: unknown[];
  /** Changed recovery signal invalidates retained history, which remains pageable. */
  historyReconciliationToken?: string;
}

/** One provider-served history page, positioned within a history epoch. */
export type ProviderTranscriptPage =
  | {
      status: "page";
      messages: unknown[];
      /** Absent when the provider pages by message rather than by position. */
      historyStartIndex?: number;
      /** Cursor for the page before this one; absent when this page starts history. */
      historyCursor?: string;
      /** True when nothing before this page was ever lost. */
      complete: boolean;
      truncated: boolean;
      historyEpoch: string;
      /** Absent when the page carries bodies inline rather than detail locators. */
      representation?: "summary";
    }
  /** The cursor's epoch or generation is gone; the reader must start over. */
  | { status: "expired" };

/** Exact detail behind a summary locator, or why it cannot be served. */
export type ProviderTranscriptDetail =
  | {
      status: "ok";
      detail: {
        toolOutput?: string;
        toolError?: string;
        toolDiff?: Record<string, unknown>;
        fileDataUrl?: string;
      };
    }
  | { status: "missing" | "expired" | "too-large" };

/**
 * Action-critical provider state without transcript or catalogue discovery.
 * This intentionally reuses the established normalized fields while making a
 * message array impossible to attach by accident.
 */
export type ProviderSessionStateSnapshot = Omit<ProviderInteractiveSnapshot, "messages">;

/** Provider operations shared by workflows and interactive native-agent tabs. */
export interface AgentSessionProvider {
  readonly agent: ProviderAgent;
  /** Whether the switcher already classified this request and returned "wait". */
  hasPendingLimitStop?(requestId: string): boolean;
  /**
   * What a workflow's turn that ended in an error does next, under automatic
   * account switching (`AgentAccountAutoSwitcher.handleLimitStop`). A provider
   * without accounts always answers `stop`. It answers `stop` for every other
   * failure too. A usage-limit stop is also reported to the coordinators.
   */
  usageLimitStop?(input: {
    environmentId: string;
    requestId: string;
    error: string | undefined;
    /** The bridge's structured kind beside `error`, when it sent one. */
    failureKind?: TurnFailureKind;
    resends: number;
    /** When the turn is known to have been running by; see `UsageLimitStopInput`. */
    turnStartedAt?: string;
    /** The workflow's own name for the session, for the coordinator's notice. */
    session?: { label?: string };
  }): Promise<import("@orkestrator/protocol/agent-account-auto-switch").UsageLimitStopVerdict>;
  /**
   * Register a session restored from durable workflow state. Providers that
   * monitor environment-wide event streams must ignore requests for every
   * session not registered here or created through createSession().
   */
  registerSession?(sessionId: string, interaction?: ProviderSessionRegistration): void;
  createSession(
    phase: string,
    label: string,
    options?: ProviderCreateSessionOptions,
  ): Promise<string>;
  send(sessionId: string, prompt: string, options: ProviderSendOptions): Promise<void>;
  /**
   * Whether the provider session's last accepted prompt put exactly these
   * coordinator rules in its system channel (network-bytes 3007), and its
   * context has not been rewritten (compacted, rewound, reset) since. Only
   * then may a coordinator turn leave them out of its message. Absent, false
   * or a rejection: keep them in the message.
   */
  holdsCoordinatorInstructions?(sessionId: string, instructions: string): Promise<boolean>;
  /**
   * Do the provider's cold-start work *before* the at-most-once dispatch window
   * opens.
   *
   * Attaching an agent process can take longer than a prompt request is allowed
   * to, and every second of it is spent inside the window where a lost
   * acknowledgement becomes an ambiguous dispatch the user has to resolve by
   * hand. Failing here is unambiguous by construction — nothing was journaled
   * and no prompt was written — so callers may treat it as a plain rejection.
   *
   * Optional, and best-effort: a provider that has no cold start omits it, and
   * a failure must never block the dispatch that follows, because the prompt
   * request performs the same work itself.
   */
  prepareDispatch?(sessionId: string, options?: ProviderPrepareDispatchOptions): Promise<void>;
  /**
   * Ask whether the provider already holds this request id.
   *
   * Read-only. It exists so an ambiguous dispatch can be settled from the
   * provider's own durable journal instead of being parked for the user:
   * `dispatched` and `pending` confirm it, `lost` retires it, `absent` lets the
   * caller re-send it under the same id, `unknown` leaves it parked.
   */
  dispatchStatus?(sessionId: string, requestId: string): Promise<ProviderDispatchStatus>;
  /**
   * Settle a completed request's temporary permissions. Returns false while
   * completion is unproven; stale requests are successful no-ops. Status-only
   * observers must not call this; the backend workflow supplies its request id.
   */
  settleTurn?(sessionId: string, requestId: string): Promise<boolean>;
  /**
   * The terminal error recorded for one request's turn, or null when that
   * turn visibly finished without one. For providers whose lifecycle reads
   * idle after a failed turn because the failure is kept in the transcript
   * instead (OpenCode). Throws while no finished answer is visible, so an
   * early idle read is never taken as success. A stop the user asked for
   * answers {@link TURN_STOPPED_BY_USER_MESSAGE}.
   */
  turnTerminalError?(sessionId: string, requestId: string): Promise<string | null>;
  status(sessionId: string): Promise<ProviderStatus>;
  /**
   * Read lifecycle and cumulative usage from one authoritative provider
   * snapshot. Providers should implement this only when both values come from
   * the same upstream read; callers otherwise fall back to status().
   */
  observeSession?(
    sessionId: string,
    options?: { fresh?: boolean },
  ): Promise<ProviderSessionObservation>;
  /** Whether an interaction read can share a concurrent status observation. */
  canJoinInteractionObservation?(): boolean;
  /**
   * Ask the provider for its most detailed usage/account snapshot.
   * Optional because several providers expose usage only on ordinary status reads.
   */
  refreshUsage?(sessionId: string): Promise<NativeAgentContextUsage | undefined>;
  /**
   * Usage with a per-response entry for each of the session's recent
   * responses (the same bounded window a full projection reports), read
   * without the transcript. For a provider whose lightweight state reads
   * carry only the newest response (OpenCode), so a settled turn that made
   * several model calls is counted whole. Providers whose state snapshot
   * already lists recent turns leave it out.
   */
  recentTurnUsage?(sessionId: string): Promise<NativeAgentContextUsage | undefined>;
  /**
   * Authoritative activity including input parked at the provider. Optional so
   * narrow test providers and non-interactive integrations can fall back to
   * the coarser status contract.
   */
  /** No-touch bounded shell output; never hydrates or attaches a session. */
  humanPromptOutput?(
    sessionId: string,
  ): Promise<{ messages?: unknown; backgroundTasks?: unknown } | null>;
  activity?(sessionId: string): Promise<ProviderActivityState>;
  /**
   * Activity plus content-free attention metadata from the same no-touch read.
   * The background reconciler prefers this when available.
   */
  observeActivity?(sessionId: string): Promise<ProviderActivityObservation>;
  /**
   * A token that changes whenever what the model was told earlier may have
   * dropped out of its context: a compaction, an undo, a restarted runtime.
   * `undefined`, or no such method: the provider gives no such signal.
   */
  contextGeneration?(sessionId: string): Promise<string | undefined>;
  /**
   * Hold the project notes this session is given after its next compaction,
   * replacing what it held; `null` holds nothing. Changes nothing the agent
   * sees and never starts or touches a turn. A provider with no way to add
   * them during a turn omits it, or resolves without effect (an older bridge).
   */
  holdCompactionNotes?(sessionId: string, notes: CompactionNotes | null): Promise<void>;
  /** The notes added after the session's latest compaction; undefined: none, or unknown. */
  compactionNotesGiven?(sessionId: string): Promise<CompactionNotesGiven | undefined>;
  /**
   * Read authoritative activity for several sessions from one provider
   * snapshot. Providers whose upstream API is session-scoped may omit this and
   * let callers fall back to activity()/status() per session.
   */
  activityBatch?(sessionIds: readonly string[]): Promise<Map<string, ProviderActivityState>>;
  /**
   * {@link observeActivity} for a bounded set of sessions (at most
   * `SESSION_ACTIVITY_BATCH_LIMITS.maxSessions` batchable ids) in one no-touch
   * read, carrying the complete per-session observation. Every requested id is
   * answered. Resolves `"unsupported"` when the bridge predates the batch
   * route; callers then read each session individually. A rejection (timeout,
   * 5xx, malformed answer) is not evidence about any session: callers fall
   * back to individual reads for that sweep only.
   */
  observeActivityBatch?(
    sessionIds: readonly string[],
  ): Promise<ReadonlyMap<string, ProviderActivityBatchEntry> | "unsupported">;
  /**
   * This provider's canonical change-evidence producer (a bridge spool or the
   * backend OpenCode adapter), pulled by change tracking after each activity
   * read. See docs/architecture/change-tracking.md.
   */
  changeEvidenceSource?(environmentId: string): ChangeEvidenceSourceLike | null;
  /**
   * Whether this provider's backend-held event stream is connected right now,
   * so a turn started by anyone else will be reported through
   * `ProviderCommonDependencies.onObservationHint`. Only a provider that
   * answers `true` here may have its stably idle sessions observed less than
   * every sweep; absent or `false` keeps the full cadence.
   */
  observationStreamLive?(): boolean;
  /**
   * Whether that stream is live and carries each session's state and
   * transcript revisions (push-events.md, design D7), so every change of what a
   * session's state or transcript read returns is announced through
   * `onObservationHint`. Only then may the push observer stop polling a
   * subscribed session on a timer, running or idle; absent or `false` keeps
   * its cadence.
   */
  observationStreamRevisions?(): boolean;
  /**
   * Derive cumulative session usage from an already-read transcript. The
   * function must never reinterpret current context occupancy as consumption.
   */
  usageFromMessages?(messages: readonly unknown[]): NativeAgentContextUsage | undefined;
  /** Minimum transcript tail needed by usageFromMessages; undefined means all messages. */
  readonly usageMessageLimit?: number;
  /** Largest `messages` limit the provider accepts; undefined means no ceiling. */
  readonly messageReadLimit?: number;
  readonly interactions?: AgentInteractionProviderCapability;
  messages(sessionId: string, options?: { limit?: number }): Promise<unknown[]>;
  structured<T>(sessionId: string, requestId: string): Promise<StructuredOutputResult<T> | null>;
  /** Request a graceful interrupt of the active turn. */
  abort(sessionId: string): Promise<void>;
  /** Escalate a turn which did not settle after the bounded grace period. */
  hardAbort?(sessionId: string): Promise<void>;
  /**
   * Ordinary, non-destructive close: stop this session's owned work, deny what
   * is parked, and release the runtime resources and mapping held for it. The
   * vendor conversation is always retained and stays resumable. Resolves only
   * on affirmative evidence the close happened (or that nothing was held);
   * rejects when it cannot be confirmed, so a durable caller can retry. It must
   * never fall back to an operation that deletes history. There is deliberately
   * no provider-neutral "delete history" operation: permanent deletion is a
   * separately named, provider-specific action.
   */
  closeSession?(sessionId: string): Promise<void>;
  /**
   * Forget in-memory registration for a session another path has already
   * closed (tab teardown). Synchronous, local only, and a no-op for unknown ids.
   */
  releaseSession?(sessionId: string): void;
  dispose?(): Promise<void> | void;
}

/**
 * Interactive, provider-neutral session surface consumed by NativeAgentService.
 * Build-pipeline callers retain the deliberately smaller interface above.
 */
export interface NativeAgentRuntimeProvider extends AgentSessionProvider {
  /** Foreground establishment only. Return undefined if unsupported, "missing"
   * only on confirmed absence, and throw on a failed lookup. */
  sessionLiveness?(sessionId: string): Promise<ProviderStatus | undefined>;

  /** Highest-priority bounded display read; never performs optional discovery. */
  transcriptSnapshot?(
    sessionId: string,
    options: {
      limit: number;
      targetBytes: number;
      knownSourceToken?: string;
      /**
       * Ask for lightweight summaries where the provider supports them. Only
       * the native projection, which resolves detail locators, may ask: other
       * consumers render the bodies inline.
       */
      representation?: "summary";
    },
  ): Promise<ProviderTranscriptSnapshot | { unchanged: true; sourceToken: string }>;
  /**
   * The exact body behind a summary part's locator. Undefined when this
   * provider connection does not serve details (an older bridge).
   */
  transcriptDetail?(
    sessionId: string,
    locator: string,
  ): Promise<ProviderTranscriptDetail | undefined>;
  /** A bounded read of the output behind a transcript detail locator. */
  transcriptOutput?(
    sessionId: string,
    locator: string,
    request: ToolOutputReadRequest,
  ): Promise<NativeAgentToolOutputRead | undefined>;
  /**
   * History before a snapshot's `historyCursor`, served directly by the
   * provider. Undefined when this provider connection cannot page.
   */
  transcriptPage?(
    sessionId: string,
    options: { cursor: string; limit: number; targetBytes: number },
  ): Promise<ProviderTranscriptPage | undefined>;
  /** Action-critical state read; never fetches transcript or optional discovery. */
  sessionStateSnapshot?(
    sessionId: string,
    options?: { deferRuntimeHealth?: boolean },
  ): Promise<ProviderSessionStateSnapshot>;
  /** Live, bounded model discovery for launch surfaces without a session yet. */
  modelCatalog?(): Promise<AgentModel[]>;
  /**
   * Backend-only bounded discovery for the durable OpenCode cache. Unlike
   * `modelCatalog`, this retains an unfiltered bounded source catalogue so a
   * later allowlist expansion can work before another bridge is started. It
   * must never be returned directly to a renderer.
   *
   * "Unfiltered" covers provider connectivity as well as the allowlist: a
   * provider the user authenticates *after* this cache was written must still
   * be offered by launch dialogs before another bridge starts.
   */
  rawModelCatalog?(): Promise<AgentModel[]>;
  /**
   * The models this runtime's own login offers, with their reasoning choices,
   * read live from its running bridge. For model capability checks that must
   * not trust a catalogue cached for a different login (`codex-launch-effort.ts`).
   * Resolves `undefined` when the bridge cannot answer live and its login is
   * the host's, so the environment catalogue applies. Rejects when a
   * container's login cannot answer.
   */
  loginModelCatalog?(): Promise<AgentModel[] | undefined>;
  /**
   * Providers the runtime reports as able to serve a prompt right now, or
   * undefined when it does not report connectivity. Backend-only: it is
   * persisted beside the durable catalogue so reads made before a bridge starts
   * know which providers were connected.
   */
  connectedModelProviders?(): Promise<string[] | undefined>;
  /**
   * The model to run for a configured default, set or unset: a set model the
   * runtime positively reports it cannot serve is replaced, and an unset one
   * resolves to the runtime's effective default. Callers resolve at session or
   * stage creation and never write the answer back to the user's
   * configuration.
   */
  resolveDefaultModel?(modelId: string | undefined): Promise<NativeAgentDefaultModelResolution>;
  /**
   * `limit` asks for only the newest messages. A provider with its own history
   * bound may ignore it, so the caller still applies its own window.
   */
  interactiveSnapshot?(
    sessionId: string,
    options?: { limit?: number },
  ): Promise<ProviderInteractiveSnapshot>;
  updateInteractiveControls?(
    sessionId: string,
    update: NativeAgentControlUpdate,
  ): Promise<NativeAgentComposerState | undefined>;
  listResumableSessions?(options?: {
    includeArchived?: boolean;
  }): Promise<NativeAgentResumeEntry[]>;
  /**
   * Take a resume-list conversation out of the list, or put it back. Keeps the
   * provider's history: implementations must never delete a conversation.
   */
  setResumableSessionArchived?(resumableSessionId: string, archived: boolean): Promise<void>;
  /**
   * Restate trusted session-held permissions before dispatch and after restart.
   * Process-held authority is refreshed by the launcher instead.
   */
  /** Applies a trusted reporter policy upgrade to the same bridge conversation. */
  synchronizeBugReportSessionPolicy?(
    sessionId: string,
    policy: NativeAgentExecutionPolicy,
  ): Promise<void>;
  synchronizeSessionPolicy?(sessionId: string, policy: NativeAgentExecutionPolicy): Promise<void>;
  resumeSession?(
    sessionId: string,
    controls?: NativeAgentControlUpdate,
    policy?: NativeAgentExecutionPolicy,
  ): Promise<string>;
  forkSession?(sessionId: string, messageId?: string): Promise<NativeAgentForkOutcome>;
  slashCommands?(sessionId?: string): Promise<NativeAgentSlashCommand[]>;
  /**
   * Catalogue read with freshness and execution identity. Preferred over
   * {@link slashCommands}. Must never touch liveness, hydrate a transcript or
   * re-attach an idle session.
   */
  commandCatalogue?(sessionId?: string): Promise<ProviderCommandCatalogue>;
  /** Explicit command refresh; reports what it actually did. */
  refreshCommands?(sessionId?: string): Promise<ProviderCommandRefreshResult>;
  mcpServers?(sessionId: string, options?: ProviderReadOptions): Promise<NativeAgentMcpServer[]>;
  mcpServerAction?(
    sessionId: string,
    serverId: string,
    action: NativeAgentMcpServerAction,
  ): Promise<{ url?: string }>;
  /**
   * Bridge-level MCP configuration reload that never starts an agent process:
   * `not-running` when nothing is running to reload, `unsupported` when the
   * bridge predates the route, `busy` when the provider itself refused
   * because work is running (OpenCode's directory instance is only disposed
   * while idle). Session-free, so it survives a bridge restart.
   */
  reloadMcpConfiguration?(): Promise<"reloaded" | "not-running" | "unsupported" | "busy">;
  /** `sessionId` names the session a tab is asking for, when there is one. */
  authStatus?(sessionId?: string): Promise<NativeAgentAuthStatus>;
  /**
   * `deviceCode` asks for a flow without a loopback callback, for a browser
   * that is not on the agent's machine. A platform without one ignores it.
   */
  beginSignIn?(options?: { deviceCode?: boolean }): Promise<{ url?: string; code?: string }>;
  /**
   * Abandon the sign-in `beginSignIn` started, releasing the provider's side
   * of it. `cancelled` is false when nothing was open or the platform has no
   * cancel; either way the pending sign-in is gone afterwards.
   */
  cancelSignIn?(): Promise<{ cancelled: boolean }>;
  signOut?(): Promise<void>;
  setSessionTitle?(sessionId: string, title: string): Promise<void>;
  /** Drop provider-side model/command caches so the next read re-discovers. */
  refreshCatalog?(): Promise<void> | void;
  stopBackgroundTask?(sessionId: string, taskId: string): Promise<void>;
  dismissSuggestedPrompt?(sessionId: string): Promise<void>;
  /** User-initiated authoritative snapshot used before opening a steer barrier. */
  activeSteerRun?(sessionId: string): Promise<ProviderActiveSteerRun>;
  /** No-touch runtime qualification for this exact bridge/session surface. */
  steerSupported?(sessionId: string): Promise<boolean>;
  /** Whether that surface can stop the running step for a steer (Claude). */
  steerInterruptSupported?(sessionId: string): Promise<boolean>;
  /** Whether it can also do that for a steer already waiting to be read. */
  waitingSteerInterruptSupported?(sessionId: string): Promise<boolean>;
  /**
   * Stop the running step so a steer that is already waiting is read next.
   * Never sends its text again: the bridge holds the one copy. `idle` means
   * proven unread, `mismatch` that its turn is not the running one.
   */
  interruptForWaitingSteer?(
    sessionId: string,
    requestId: string,
    expectedRunId: string,
  ): Promise<NativeAgentSessionActionOutcome>;
  /**
   * No-touch reconciliation; never attaches, hydrates, or changes liveness.
   * `expectedRunId` asks about the attempt made for that run: a steer returned
   * to the queue unread can be steered again under the same request id.
   */
  steerStatus?(
    sessionId: string,
    requestId: string,
    expectedRunId?: string,
  ): Promise<ProviderSteerDispatchStatus>;
  performSessionAction?(
    sessionId: string,
    action: ProviderNativeAgentSessionAction,
  ): Promise<NativeAgentSessionActionOutcome>;
  /**
   * The conversation's branches other than the active one (Pi only), by the
   * entry ids `switch-branch` takes. A user-initiated read: it may attach the
   * session, so nothing polls it.
   */
  listSessionBranches?(sessionId: string): Promise<NativeAgentSessionBranchList>;
  /**
   * Bounded inventory, drift and provider diagnostics for one session.
   *
   * Every bridge answers this, including for a session it does not have: an
   * unknown session is `{ summary: {}, notices: [] }` in band, never a 404,
   * because the backend reads a 404 on a shared route as "this bridge predates
   * the route" and fails the environment. A provider with nothing to say
   * returns an empty summary rather than omitting the method.
   */
  runtimeHealth?(sessionId: string): Promise<ProviderRuntimeHealth>;
  /**
   * Which saved MCP configuration the session's live runtime was built from,
   * read from the same no-touch `/session/:id/runtime-health` route. Backend
   * only: the digests are unkeyed hashes of files that can hold secrets, so
   * this never feeds a projection. `unsupported` is a bridge too old to
   * report; `none` is a current bridge with nothing loaded yet, or a failed read.
   */
  mcpConfigEvidence?(
    sessionId: string,
    options?: ProviderReadOptions,
  ): Promise<ProviderMcpConfigReport>;
  /**
   * Agent Capabilities runtime proof: what the session's provider reported
   * loading and invoking, from the no-touch `/session/:id/capability-evidence`
   * route (`http-bridge/capability-evidence.ts`). Backend only.
   */
  capabilityEvidence?(
    sessionId: string,
    options?: ProviderReadOptions,
  ): Promise<import("@orkestrator/protocol/capability-evidence").CapabilitySessionEvidenceRead>;
}

/**
 * Options for a provider read a caller bounds with a deadline. When `signal`
 * aborts (the caller's deadline fired or it stopped waiting), a provider that
 * honours it stops the read and releases its request; one that does not keeps
 * reading and the caller discards the late answer. Only reads take it: a
 * mutation's outcome is ambiguous once sent, so aborting one stops nothing.
 */
export interface ProviderReadOptions {
  readonly signal?: AbortSignal;
}

/** One `/runtime-health` read, as MCP apply evidence. */
export type ProviderMcpConfigReport =
  { state: "evidence"; evidence: ProviderMcpConfigEvidence } | { state: "none" };

/** See {@link NativeAgentRuntimeProvider.mcpConfigEvidence}. */
export interface ProviderMcpConfigEvidence {
  /**
   * `sha256:<base64url>`, `absent` or `excluded` per reported file. `local`
   * repeats Claude's `user` digest only when that query also loaded the
   * private-local map inside the same file (its source scope was `all`).
   */
  sources: { user?: string; project?: string; local?: string };
  /** When the runtime read that configuration. */
  observedAt: string;
  /** `process` when the bridge reports one load for every session (Grok). */
  scope: "session" | "process";
  /**
   * Servers the configuration dropped that the runtime still runs (Claude: a
   * CLI kept alive by background work that could not unload them). Absent
   * when there are none or the bridge predates the field.
   */
  staleServers?: string[];
}

export type ProviderMcpConfigEvidenceRead = ProviderMcpConfigReport | { state: "not-running" };

export interface ProviderCommandCatalogue {
  /** Descriptors carry execution identity negotiated with this provider. */
  enhanced: boolean;
  commands: NativeAgentSlashCommand[];
  /**
   * `ready` is authoritative (including empty). `stale` is a retained list the
   * provider could not refresh. `unsupported` means the integration exposes no
   * provider commands. `missing` means the provider does not hold the session.
   */
  status: "ready" | "stale" | "unsupported" | "missing";
  truncated?: boolean;
  revision?: number;
  generation?: string;
  freshness?: "push" | "ttl";
  /** A `stale` list the provider completes when its session attaches. */
  attachPending?: boolean;
}

export interface ProviderCommandRefreshResult {
  outcome: NativeAgentCommandRefreshOutcome;
  message?: string;
}

export interface ProviderRuntimeHealth {
  summary: NativeAgentRuntimeSummary;
  notices: NativeAgentRuntimeNotice[];
  /** Whether the empty/non-empty result came from a successful provider read. */
  authoritative?: boolean;
}

export interface BridgeConnection {
  agent: ProviderAgent;
  containerId?: string;
  accountId?: string;
  baseUrl: string;
  authToken: string;
  /**
   * Where the bridge process runs. `host` is a bridge this backend spawned on
   * the same machine, so its answers never leave loopback and are not worth a
   * gzip and a gunzip. Absent is treated like `container`: the hop may cross a
   * user-space proxy (Docker Desktop) where fewer bytes can still pay.
   */
  placement?: "host" | "container";
  directory?: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  requestTimeoutMs?: number;
}

export interface ProviderCommonDependencies {
  stageImages?: (images: readonly ProviderPromptImage[]) => Promise<PromptAttachment[]>;
  /**
   * Content-free hint that an owned session's activity or pending input may
   * have changed (`sessionId`), or that the event stream lost continuity
   * (`undefined`). `parts` names what moved when the bridge carries revisions
   * (`state`, `transcript`); absent means unknown. Hints only make the next
   * observation due; they are never applied as activity themselves. Must not
   * throw or await.
   */
  onObservationHint?: (
    sessionId: string | undefined,
    parts?: readonly ("state" | "transcript")[],
  ) => void;
}

/**
 * Structural twin of change tracking's `EvidenceSource`, declared here so the
 * provider contract does not import the change-tracking service.
 */
export interface ChangeEvidenceSourceLike {
  sourceKey: string;
  environmentId: string;
  provider: string;
  read(
    cursor: number,
    epoch: string | null,
  ): Promise<
    import("@orkestrator/protocol/change-evidence").ChangeEvidenceReadResponse | "unsupported"
  >;
  body(id: string): Promise<Uint8Array | null>;
  ack(
    request: import("@orkestrator/protocol/change-evidence").ChangeEvidenceAckRequest,
  ): Promise<void>;
}
