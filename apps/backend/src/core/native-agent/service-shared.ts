import type { ClaudeDefaultModelResolver } from "../claude-default-model.js";
import type { ChangeEvidencePosition } from "@orkestrator/protocol/session-activity-batch";
import type { CapabilitySessionPlugin } from "@orkestrator/protocol/capability-resources";
import type { CheckedContainerBridge } from "../container-bridge-connection-memo.js";
import type { NativeAgentSuborkBatchView } from "@orkestrator/protocol/suborks";
import { createHash, randomUUID } from "node:crypto";
import { Data } from "effect";
import { isEnvironmentReadyForAgents as isSharedEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import type { NativeSessionInvalidationCause } from "@orkestrator/protocol/native-agent-observation";
import type { EnvironmentMutationFence } from "../environments/index.js";
import type { UsageLimitStops } from "./usage-limit-resend.js";
import type { OpenCode2ServerConnection } from "../opencode2/index.js";
import type { PlanUsageState } from "../plan-usage/index.js";
import type {
  BuildPipelineAgent,
  PipelineSessionPhase,
  TaskSnapshotImage,
} from "@orkestrator/protocol/build-pipeline";
import {
  BUILD_PIPELINE_AGENTS,
  isActiveBuildPhase,
  isBuildPipeline,
} from "@orkestrator/protocol/build-pipeline";
import {
  aggregateAgentActivityState,
  type AgentActivityState,
} from "@orkestrator/protocol/agent-activity";
import {
  AGENT_INTERACTION_ORIGINS,
  INTERACTIVE_AGENT_INTERACTION_POLICY,
  UNATTENDED_AGENT_INTERACTION_POLICY,
  isAgentInteractionPolicy,
  type AgentInteractionKind,
  type AgentInteractionApplyOutcome,
  type AgentInteractionOrigin,
  type AgentInteractionPolicy,
  type AgentInteractionResolution,
} from "@orkestrator/protocol/agent-interactions";
import type {
  AgentModel,
  AgentModelParameter,
  NativeAgentAuthStatus,
  NativeAgentCapabilities,
  NativeAgentComposerControl,
  NativeAgentComposerState,
  NativeAgentControlUpdate,
  NativeAgentExecutionPolicy,
  NativeAgentDispatchOutcome,
  NativeAgentForkOutcome,
  NativeAgentMessageWindow,
  NativeAgentLiveWindow,
  NativeAgentMessagePage,
  NativeAgentReadiness,
  NativeAgentResumeEntry,
  NativeAgentSessionProjection,
  NativeAgentSessionAction,
  NativeAgentSessionActionOutcome,
  NativeAgentSessionBranchList,
  NativeAgentCommandIntent,
  NativeAgentSlashCommand,
  NativeAgentSlashCommandSource,
  NativeAgentMcpServer,
  NativeAgentMcpServerAction,
  NativeAgentToolDetails,
  NativeAgentTranscriptUpdate,
  NativeAgentSessionStateUpdate,
  NativeAgentDiscoveryUpdate,
  NativeAgentDiscoverySection,
  NativeAgentViewIdentity,
} from "@orkestrator/protocol/native-agent";
import {
  isFallbackExecutionProfileId,
  nativeAgentCapabilities,
  resolveReasoningId,
  withResolvedNativeComposerModel,
} from "@orkestrator/protocol/native-agent";
import type { GoalCheckRun, GoalVerifierHost } from "./goal-service.js";
import { withSessionActionSlashCommands } from "@orkestrator/protocol/agent-slash-commands";
import { boundTranscriptResponse } from "@orkestrator/protocol/node/transcript-window";
import { resolveStartupLaunchFromSettings } from "@orkestrator/protocol/startup-launch";
import { resolveAgentPlatformSettings } from "@orkestrator/protocol/agent-settings";
import { AGENT_PLATFORM_LABELS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { JsonSchema } from "@orkestrator/protocol/structured-output";
import type {
  Environment,
  IncompleteTurnNotice,
  PersistedNativeAgentSession,
  PersistedNativeAgentPendingDispatch,
  PersistedNativeAgentPendingSteer,
  PersistedNativeAgentWaitingSteer,
} from "../models.js";
import type { AgentSessionOwner } from "@orkestrator/protocol/coordinator";
import type { CoordinatorWorkReadings, ReadMergeTarget } from "../coordinator/index.js";
import type { ViewRevisionStamp } from "@orkestrator/protocol/view-sync";
import type { TrustedUserPromptPresentation } from "@orkestrator/protocol/review-evidence-frames";
import {
  type StorageService,
  PendingNativeAgentDispatchError,
  PendingNativeAgentSteerError,
  RecoverableDispatchChangedError,
} from "../storage/index.js";
import type { CheckoutChanges } from "../project-git-service.js";
import type { PlannedStops } from "../planned-stop.js";
import type { DirectHistoryPageCacheLimits } from "./direct-history.js";
import type { ProjectedMessageCacheLimits } from "./projection-entries.js";
import type { ArtifactLedgerReader } from "./service-projection-artifacts.js";
import type { ArtifactTurnDispatch } from "../workflows/index.js";
import {
  AmbiguousPromptDispatchError,
  createNativeAgentProvider,
  PromptRejectedError,
  ProviderUnavailableError,
  readProviderStatus,
  type BridgeConnection,
  type NativeAgentRuntimeProvider,
  type ProviderNativeAgentSessionAction,
  type ProviderInteractiveSnapshot,
  type ProviderSessionStateSnapshot,
  type ProviderTranscriptSnapshot,
  type ProviderExecutionMode,
} from "./provider.js";
import {
  assertValidPromptAttachments,
  INITIAL_PROMPT_STAGING_DIRECTORY,
  stagePromptImages,
  type PromptAttachment,
} from "../prompt-attachments.js";

/** The message of {@link NativeAgentProviderSessionMissingError}; older renderers match its words. */
export const NATIVE_AGENT_PROVIDER_SESSION_MISSING_MESSAGE =
  "Native agent provider session was not found";

/**
 * An authoritative provider probe proved that a session no longer exists.
 * Code `native-agent-provider-session-missing` (`contract/ipc-error.ts`),
 * which reaches the renderer over the gateway and Electron IPC; the renderer
 * may replace the session only on this code (or, from an older backend, on
 * the message's words).
 */
export class NativeAgentProviderSessionMissingError extends Data.TaggedError(
  "NativeAgentProviderSessionMissingError",
)<{ readonly message: string }> {
  readonly code = "native-agent-provider-session-missing" as const;

  constructor() {
    super({ message: NATIVE_AGENT_PROVIDER_SESSION_MISSING_MESSAGE });
  }
}

/**
 * The message of {@link NativeAgentConversationOpenElsewhereError}. Renderers
 * and the public CLI recognize the refusal by these words.
 */
export const NATIVE_AGENT_CONVERSATION_OPEN_ELSEWHERE_MESSAGE =
  "This conversation is already open in another tab";

/**
 * A resume named a conversation another open tab of the same environment
 * already holds. Binding it to a second tab would leave both tabs driving one
 * provider session, each rendering the other's turns, so the resume is refused
 * and nothing about either tab changes. Callers send the user to the holding
 * tab instead (docs/architecture/native-agent-service.md, "Resume and the tab
 * that holds a conversation").
 */
export class NativeAgentConversationOpenElsewhereError extends Data.TaggedError(
  "NativeAgentConversationOpenElsewhereError",
)<{ readonly message: string; readonly holderTabId: string }> {
  constructor(holderTabId: string) {
    super({
      message: `${NATIVE_AGENT_CONVERSATION_OPEN_ELSEWHERE_MESSAGE} [tab=${encodeURIComponent(holderTabId)}]`,
      holderTabId,
    });
  }
}

export function isNativeAgentConversationOpenElsewhereError(error: unknown): boolean {
  if (error instanceof NativeAgentConversationOpenElsewhereError) return true;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return message.includes(NATIVE_AGENT_CONVERSATION_OPEN_ELSEWHERE_MESSAGE);
}

export type CommandInvoker = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

export const REQUIRED_CONVERSATION_CHANGED =
  "The destination conversation changed or is unavailable. Cancel this queued correction and choose a started agent chat.";

export interface EnsureNativeAgentSessionInput {
  /** A queued follow-up may only use the conversation the user chose. */
  requireProviderSessionId?: string;
  environmentId: string;
  agent: BuildPipelineAgent;
  logicalSessionKey: string;
  /** Persisted once with the logical session; omitted callers are interactive. */
  origin?: AgentInteractionOrigin;
  /** Metadata only in Milestone 1; enforcement is introduced later. */
  interactionPolicy?: AgentInteractionPolicy;
  title?: string;
  model?: string;
  /** Only inherited defaults may be substituted when their provider is disconnected. */
  modelSource?: "default" | "explicit";
  reasoningEffort?: string;
  phase?: PipelineSessionPhase;
  /**
   * Execution mode for the session, overriding what the phase implies.
   *
   * Review workflows collapse several distinct steps onto `review`, and one of
   * them (preparation) has to commit changes — so a phase-derived read-only
   * Codex session would make that round fail.
   */
  sessionMode?: ProviderExecutionMode;
  /** Cursor/Grok speed toggle applied at session create. */
  fastMode?: boolean;
  /** Primary execution profile to persist before the first interactive prompt. */
  executionProfileId?: string;
  /** Generic provider parameters to persist before the first prompt. */
  parameterValues?: Record<string, string | boolean>;
  /** Composer approval mode to persist before the first prompt. */
  approvalMode?: string;
  /** Trusted backend ownership. Renderer-supplied values are replaced. */
  owner?: AgentSessionOwner;
  executionPolicy?: "coordinator-read-only";
  /** Backend-computed policy. Caller values are replaced at the trust boundary. */
  policy?: NativeAgentExecutionPolicy;
  /** Backend-authenticated presentation metadata for the session's initial prompt. */
  initialPromptPresentation?: TrustedUserPromptPresentation;
}

export interface DispatchNativeAgentPromptInput extends EnsureNativeAgentSessionInput {
  /** A prompt submitted by the user in the composer. */
  userInteraction?: boolean;
  /**
   * Internal: a prompt a person queued, now delivered by the queue. The turn is
   * theirs, as with `userInteraction`, but the delivery is not a new action.
   */
  queuedByPerson?: boolean;
  /**
   * Internal: the prompt is only what a person typed and sent before this turn
   * began, from the queue or as a steer that missed its turn. Such a message can
   * ask for a merge (`coordinator/sent-merges.ts`). Never taken from a caller.
   */
  ownWords?: true;
  /** Internal opt-in for composer sends and the new turn of a missed steer. */
  queueOnBusy?: boolean;
  /** Internal only. The initial Claude request refused before sign-in. */
  signInResendOf?: string;
  /** Retry must still be targeting this provider session at admission. */
  failureSessionId?: string;
  prompt: string;
  /**
   * The fixed coordinator rules for the provider's system channel
   * (network-bytes 3007). Backend-computed: caller values are dropped at the
   * trust boundary.
   */
  coordinatorInstructions?: string;
  requestId: string;
  /** Base64 images that still need staging into the workspace. */
  images?: TaskSnapshotImage[];
  /** Attachments the caller already staged, carrying workspace paths. */
  attachments?: PromptAttachment[];
  schema?: JsonSchema;
  mode?: ProviderExecutionMode;
  /**
   * The agent may not switch itself to plan mode on this Build turn. Callers
   * that need it in every environment set it; `withPlanModeGuard` adds it to
   * the rest by who sent the turn.
   */
  preventPlanMode?: boolean;
  /** Queued and reviewed prompts can require the durable session mode. */
  requireSessionMode?: "plan" | "build";
  /** Last dispatch at review time. Null requires no earlier dispatch. */
  reviewedAfterRequestId?: string | null;
  fastMode?: boolean;
  subAgent?: string;
  /**
   * OpenCode execution agent for this prompt (`build`, `plan`, or a custom
   * agent). Distinct from {@link EnsureNativeAgentSessionInput.agent}, which
   * selects the provider. Incomplete-turn recovery uses this to continue a
   * stalled turn under the same agent it originally ran with.
   */
  executionAgent?: string;
  includeLocalSettings?: boolean;
  promptSuggestions?: boolean;
  /** Explicit literal-text override for backend-authored prompts such as mail. */
  allowProviderCommands?: boolean;
  /**
   * How to interpret a leading command token. Absent: interactive sessions
   * resolve typed commands, every other origin is literal.
   */
  command?: NativeAgentCommandIntent;
  /**
   * The IANA zone of the renderer that sent this prompt. A coordinator
   * conversation records it as the user's zone when the user started the turn
   * (`CoordinatorWorkspace.userTimeZone`); nothing else reads it.
   */
  clientTimeZone?: string;
  machineFilter?: readonly string[];
  /** Mail injection only: this turn answers a status question and may not act. */
  statusQuestion?: true;
}

export type MailInjectDispatchOutcome =
  | { outcome: "accepted"; requestId: string }
  | { outcome: "held"; reason: "parked" | "queue" | "draft" | "busy" }
  | { outcome: "unknown"; requestId: string; error: string }
  | { outcome: "rejected"; error: string };

/** What became of mail offered to the turn that is running now (Deliver now). */
export type MailSteerDispatchOutcome =
  /**
   * The turn holds it. `reading: "waiting"`: the agent has not read it yet, so
   * a stop can still drop it. Only a pipeline or Multi Review worker says so:
   * a native session follows its own waiting steers.
   */
  | { outcome: "applied"; reading?: "waiting" }
  /** No turn is running: deliver it the ordinary way. */
  | { outcome: "idle" }
  /** Provably not delivered. */
  | { outcome: "refused"; reason: "steer-unsupported" | "steer-refused" }
  /** Handed to the provider without an answer: confirm it before resending. */
  | { outcome: "unknown" };
export interface AdoptNativeAgentSessionInput extends EnsureNativeAgentSessionInput {
  providerSessionId: string;
  expectedProviderSessionId?: string;
  controls?: NativeAgentControlUpdate;
  /**
   * Refuse with {@link NativeAgentConversationOpenElsewhereError} when another
   * open tab already holds `providerSessionId`. Checked under the provider
   * session's lifecycle fence, so two tabs resuming one conversation at once
   * cannot both bind it. Set by resume only, never from a renderer.
   */
  exclusiveToTab?: boolean;
  /** Stable provider history identity established by a successful resume. */
  resumableSessionId?: string;
}

/**
 * A provider session that should be projected without becoming a durable
 * native-tab session. Backend workflows already own these sessions; inspection
 * must not enroll them in the native-agent reconciler.
 */
export interface InspectNativeAgentSessionInput extends AdoptNativeAgentSessionInput {
  refreshUsage?: boolean;
}

export interface NativeAgentProjectionInput {
  environmentId: string;
  agent: BuildPipelineAgent;
  logicalSessionKey: string;
  /**
   * Newest messages this projection may carry.
   *
   * Omitted means "keep whatever window this session already had", so a caller
   * that only wants status — the agent-information panel, the reconciler —
   * cannot shrink a transcript the tab has expanded.
   */
  messageLimit?: number;
  /** Explicit panel-open read of provider billing/quota data. */
  refreshUsage?: boolean;
  /**
   * Internal cache namespace for the tool-detail recovery read: the fixed
   * live tail `getProjectionToolDetails` re-projects so an evicted detail
   * reference resolves again.
   */
  representation?: "detail-recovery";
}

export interface NativeAgentProgressiveInput {
  environmentId: string;
  agent: BuildPipelineAgent;
  logicalSessionKey: string;
  viewVersion: 1;
  knownToken?: string;
  forceSnapshot?: boolean;
  /** Confirm a rendered unread result using source work started after this request. */
  freshSource?: boolean;
  /** Internal only. Never resolve or start a provider for a first-open seed. */
  seedSession?: import("./projection-context.js").ResolvedProjectionSession;
  /** Internal push observer source read. */
  pushObservation?: boolean;
}

export interface NativeAgentTranscriptUpdateInput extends NativeAgentProgressiveInput {
  firstWindow?: true;
  liveWindow: NativeAgentLiveWindow;
  /** Part-level message patches the client can apply (step 14); absent: none. */
  patchVersion?: 2;
}

export interface NativeAgentLiveUpdateInput {
  environmentId: string;
  agent: BuildPipelineAgent;
  logicalSessionKey: string;
  viewVersion: 1;
  liveWindow: NativeAgentLiveWindow;
  transcriptToken?: string;
  stateToken?: string;
  /** Part-level message patches the client can apply (step 14); absent: none. */
  patchVersion?: 2;
  /** Lean parts the client can expand (network-bytes 2006); absent: the whole form. */
  leanVersion?: 1;
  /** Internal push observer source read. */
  pushObservation?: boolean;
  /**
   * Internal, push observation only: read just these parts, the ones a
   * bridge hint named (efficiency report T-4). A part left out is answered
   * `pending` without being read.
   */
  parts?: readonly ("state" | "transcript")[];
}

export interface NativeAgentDiscoveryUpdateInput extends NativeAgentProgressiveInput {
  sections: NativeAgentDiscoverySection[];
  /**
   * The client's token per section (network-bytes 2011). When present, the
   * answer carries `sectionTokens` and a snapshot holds only the sections
   * whose token differs.
   */
  sectionTokens?: Partial<Record<NativeAgentDiscoverySection, string>>;
}

export type NativeAgentProgressiveProtocolTypes = [
  NativeAgentTranscriptUpdate,
  NativeAgentSessionStateUpdate,
  NativeAgentDiscoveryUpdate,
  NativeAgentViewIdentity,
];

export interface NativeAgentMessagePageInput {
  environmentId: string;
  agent: BuildPipelineAgent;
  logicalSessionKey: string;
  syncVersion: 1;
  before: string;
  limit?: number;
  targetBytes?: number;
}

export function controlsFromSessionInput(
  input: EnsureNativeAgentSessionInput,
): NativeAgentControlUpdate | undefined {
  const controls: NativeAgentControlUpdate = {
    ...(input.model ? { modelId: input.model } : {}),
    ...(input.reasoningEffort ? { reasoningId: input.reasoningEffort } : {}),
    ...(typeof input.fastMode === "boolean" ? { fastMode: input.fastMode } : {}),
    ...(input.sessionMode ? { mode: input.sessionMode } : {}),
    ...(input.executionProfileId ? { executionProfileId: input.executionProfileId } : {}),
    ...(input.parameterValues ? { parameterValues: input.parameterValues } : {}),
    ...(input.approvalMode ? { approvalMode: input.approvalMode } : {}),
  };
  return Object.keys(controls).length > 0 ? controls : undefined;
}

export type NativeAgentProjectionCacheEntry = {
  input: NativeAgentProjectionInput;
  projection: NativeAgentSessionProjection;
  fingerprint: string;
  generation: string;
};

export function isValidInteractionMetadata(input: {
  origin?: AgentInteractionOrigin;
  interactionPolicy?: AgentInteractionPolicy;
}): boolean {
  if (input.origin !== undefined && !AGENT_INTERACTION_ORIGINS.includes(input.origin)) return false;
  if (input.interactionPolicy !== undefined && !isAgentInteractionPolicy(input.interactionPolicy))
    return false;
  const origin = input.origin ?? "interactive-native";
  const policyMode =
    input.interactionPolicy?.mode ??
    (origin === "build-pipeline" || origin === "automated-review" ? "unattended" : "interactive");
  return (
    (origin === "build-pipeline" || origin === "automated-review") === (policyMode === "unattended")
  );
}

/** One session's observed activity change, as reported to `onActivityTransition`. */
export interface NativeAgentActivityTransition {
  environmentId: string;
  sessionKey: string;
  providerSessionId: string;
  previousState?: AgentActivityState;
  state: AgentActivityState;
  /**
   * The session's addressable identity.
   *
   * `sessionKey` is a hash and cannot be taken apart, so a consumer that needs
   * the prompt-queue key or the mailbox tab — both derived from these two —
   * would otherwise have to read the session back out of storage on an edge it
   * was just handed.
   */
  agent?: BuildPipelineAgent;
  logicalSessionKey?: string;
  /**
   * Which runtime the session belongs to.
   *
   * A coordinator runtime has no `Environment` row, so a consumer that reaches
   * for one — the PR probe, the environment activity aggregate — has to know
   * not to. Absent means environment, so existing consumers keep their
   * behaviour without a migration.
   */
  owner?: "environment" | "coordinator";
  /**
   * Observation stamp for this announced transition: the observer's lifetime
   * and a revision that increases by exactly one per announced transition, so
   * a client can detect a missed invalidation as a gap (step 07/11 contract).
   */
  observation?: ViewRevisionStamp;
}

/** See `NativeAgentServiceOptions.onObservationInvalidation`. */
export interface NativeAgentObservationInvalidation {
  environmentId: string;
  sessionKey: string;
  providerSessionId: string;
  /** Unchanged since the previous observation. */
  state: AgentActivityState;
  agent: BuildPipelineAgent;
  logicalSessionKey: string;
  owner: "environment" | "coordinator";
  observation: ViewRevisionStamp;
  /** Which observer path announced it; content-free (#1659). */
  cause: Extract<
    NativeSessionInvalidationCause,
    "content-revision" | "session-content" | "runtime-stopped"
  >;
}

/**
 * A turn ended, or started again, while the work the session left in the
 * background kept its activity `working`. No transition reports either one.
 */
export interface NativeAgentBackgroundTurnEdge {
  turn: "ended" | "resumed";
  environmentId: string;
  sessionKey: string;
  logicalSessionKey: string;
  owner: "environment" | "coordinator";
}

/**
 * Whether a transition means an agent turn just ended in this backend. A turn
 * that ends with background work still running makes no transition; that one is
 * a {@link NativeAgentBackgroundTurnEdge}.
 *
 * Shared with the composition root so one-shot PR discovery hangs off exactly
 * this edge. A first observation (no previous state) is a backend restart or a
 * newly adopted session, not a turn that finished here, and `working`/`waiting`
 * are both live turns that have now stopped.
 */
export function isAgentTurnEndTransition(
  transition: Pick<NativeAgentActivityTransition, "previousState" | "state">,
): boolean {
  return (
    transition.state === "idle" &&
    (transition.previousState === "working" || transition.previousState === "waiting")
  );
}

export interface NativeAgentServiceOptions {
  onPushObservationHint?: (
    environmentId: string,
    agent: BuildPipelineAgent,
    providerSessionId?: string,
    parts?: readonly ("state" | "transcript")[],
  ) => void;
  onConversationRetired?: (
    environmentId: string,
    logicalSessionKey: string,
    retiredProviderSessionId: string,
  ) => void;
  provider?: (
    input: EnsureNativeAgentSessionInput,
    environment: Environment,
  ) => Promise<NativeAgentRuntimeProvider>;
  /** Graceful-interrupt window before provider hard-stop escalation. */
  abortGraceMs?: number;
  /**
   * The environment's OpenCode server: the host one of a local environment
   * (`opencode2/host-server.ts`) or the in-container one
   * (`opencode2/container-server-lifecycle.ts`). `start: false` never spawns one.
   */
  openCodeServer?: (
    environmentId: string,
    options: { start: boolean },
  ) => Promise<OpenCode2ServerConnection | undefined>;
  /**
   * What a tab says instead of the bridge's sign-in message when a provider's
   * login lapses (`containerSignInGuidance`), or undefined to keep it.
   */
  signInGuidance?: (environmentId: string, agent: string) => Promise<string | undefined>;
  /**
   * Clock for the activity sweep's backoff. Injectable so a test can prove the
   * retry schedule without sleeping through a 60-second ceiling.
   */
  now?: () => number;
  /** Injectable for bounded provider-start retries. */
  delay?: (milliseconds: number) => Promise<void>;
  /** Launch/queue sweep cadence. Injectable so tests do not sleep through 2 s. */
  launchReconcileIntervalMs?: number;
  onActivityTransition?: (event: NativeAgentActivityTransition) => void;
  /**
   * The turn edges `onActivityTransition` cannot show, each reported once.
   * What waits for a worker's answer hangs off this as well as the turn end.
   */
  onBackgroundTurnEdge?: (event: NativeAgentBackgroundTurnEdge) => void;
  /** The environment-side work of the goal loop; the composition root has the context it needs. */
  goalEnvironment?: {
    runCheck(input: {
      environmentId: string;
      goalId: string;
      command: string;
      timeoutMs: number;
      iteration: number;
      signal: AbortSignal;
    }): Promise<GoalCheckRun>;
    workspaceFingerprint(environmentId: string): Promise<string | undefined>;
    /** Absent: a goal cannot ask for a verifier session on this backend. */
    verifier?: GoalVerifierHost;
  };
  /** Suborks, owned by the composition root because their bridges need its invoker. */
  suborks?: {
    views(sessionKey: string): NativeAgentSuborkBatchView[] | undefined;
    stopForSession(sessionKey: string, batchId?: string): Promise<void>;
    sweep(): void;
  };
  /** A goal stopped: run the turn-end work it was holding back. */
  onGoalReleasedTurnEnd?: (session: PersistedNativeAgentSession) => Promise<void> | void;
  /**
   * An idle (or released) session's view changed without an activity
   * transition: its provider's content revision moved. Stamped from the same
   * sequence as transitions. Only a view invalidation; nothing that hangs off
   * turn edges (workflows, PR probes, mail) may consume it.
   */
  onObservationInvalidation?: (event: NativeAgentObservationInvalidation) => void;
  /**
   * Backend change tracking (docs/architecture/change-tracking.md). A getter
   * because the tracking service is attached after this one is built.
   */
  changeTracking?: () => NativeAgentChangeTrackingHooks | null | undefined;
  /** Stops Orkestrator was asked to make, which are no failure of the turns they cut off. */
  plannedStops?: Pick<PlannedStops, "stopping" | "previous">;
  /** Account a live local Claude or Codex bridge (`<agent>:<environmentId>`) was launched on. */
  localBridgeAccountId?: (key: string) => string | undefined;
  /**
   * The container bridge connection a start checked within the reuse window,
   * if any (`runtime.localServers.containerConnections`). Reads resolve
   * through it instead of re-running the start command; dispatch never does.
   */
  checkedContainerBridgeConnection?: (
    agent: string,
    containerId: string,
  ) => CheckedContainerBridge | undefined;
  /** Drops the remembered connection after a failed or unauthorised bridge request. */
  forgetContainerBridgeConnection?: (
    agent: string,
    containerId: string,
    connection: CheckedContainerBridge,
  ) => void;
  /** This backend's plan usage (`runtime.accounts.planUsage`); sessions report into it. */
  planUsage?: PlanUsageState;
  /** The model Claude's "Default" stands for in an environment (`readClaudeDefaultModel`). */
  claudeDefaultModel?: ClaudeDefaultModelResolver;
  /** Automatic account switching, which a weekly-limit stop in a native tab consults. */
  usageLimitStops?: UsageLimitStops;
  /**
   * The backend's replacement and move fence (`runtime.environments.fence`),
   * which admits each prompt. A service built without one gets a private fence
   * that nothing else closes.
   */
  environmentFence?: Pick<EnvironmentMutationFence, "beginAgentWork" | "assertAcceptsAgentWork"> &
    Partial<Pick<EnvironmentMutationFence, "runtimeGeneration">>;
  /** Reports newly persisted, content-free background questions to the shell. */
  onAsyncQuestionAttention?: (event: {
    environmentId: string;
    sessionKey: string;
    /** The asking agent; the renderer names it in the notification. */
    agent?: BuildPipelineAgent;
  }) => void;
  /** Atomically admits a coordinator prompt against checkout mutations. */
  beginCoordinatorTurn?: (projectId: string) => (() => void) | Promise<() => void>;
  waitForMergeSync?: (projectId: string) => Promise<void>;
  /** Bound the upstream check before constructing a typed main prompt. */
  beforeCoordinatorMessage?: (
    projectId: string,
  ) => Promise<import("@orkestrator/protocol/coordinator").CoordinatorWorkspace["lastMessageSync"]>;
  /**
   * Runs before agent mail is injected as a new turn
   * (`coordinator/mail-upstream.ts`): fast-forwards the main coordinator's
   * checkout to its upstream when Git can do it cleanly, so the mail is
   * answered from current code. Bounded, and never throws.
   */
  beforeMailInject?: (environmentId: string) => Promise<unknown>;
  /**
   * The commits and paths between two commits of a project's checkout
   * (`ProjectGitService.checkoutChanges`), for the checkout-update notice a
   * coordinator conversation gets on its first turn after the checkout moved
   * (`coordinator/checkout-update.ts`). Without it the notice names the
   * commits only.
   */
  coordinatorCheckoutChanges?: (
    projectId: string,
    from: string,
    to: string,
  ) => Promise<CheckoutChanges | null>;
  /**
   * The user `!` commands this tab's agent has not been told about yet
   * (`user-commands.ts`): a block to start the next ordinary prompt with, and
   * a commit once that prompt was dispatched.
   */
  userCommandContext?: {
    take(environmentId: string, tabId: string): { block: string; ids: string[] };
    delivered(ids: readonly string[], requestId: string): void;
  };
  /**
   * Agent Capabilities launch preflight (docs/architecture/agent-capabilities-management.md,
   * "Runtime connection points"): resolves the session's effective
   * manifest before its provider session is created, and throws, with the
   * reason, when a component the session's setups mark required cannot be
   * delivered. Optional components never block.
   */
  capabilityPreflight?: (input: {
    environmentId: string;
    environmentIncarnation?: string;
    accountHomeId?: string;
    projectId?: string;
    agent: string;
    logicalSessionKey: string;
    policy?: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy;
  }) => Promise<void>;
  /**
   * The verified private plugins a session's turns pass: what its launch
   * delivered to it alone (Agent Capabilities). Throws when the session's
   * recorded plugin can no longer be produced.
   */
  capabilitySessionPlugins?: (
    logicalSessionKey: string,
    environmentId: string,
    provider: AgentPlatform,
  ) => Promise<CapabilitySessionPlugin[]>;
  /** `conversation` is the provider session, or null while it is being created. */
  resolveAgentToolConnection?: (
    environmentId: string,
    projectId: string,
    tabId: string,
    target: "host" | "container",
    conversation: string | null,
  ) => { url: string; token: string } | Promise<{ url: string; token: string }>;
  /**
   * Transcript-artifact turn bookkeeping. `beginTurn` attributes the
   * conversation's artifact tool calls to the dispatched turn and, for a
   * provider whose Orkestrator tool connection is environment-wide (no
   * per-tab credential), returns an artifact-only grant the dispatch passes
   * to the agent as trusted instructions. `settleTurn` revokes that turn's
   * grants; already-admitted artifact work continues.
   */
  artifactDispatch?: ArtifactTurnDispatch;
  /**
   * Writes session titles (`session-title-service.ts`). Absent, every session
   * keeps the first-message fallback, which is what tests want: no title run
   * may reach a real agent login.
   */
  sessionTitles?: import("../session-title-service.js").SessionTitleGenerator;
  /**
   * The transcript-artifact publication ledger, read by projection to place
   * each publication beside the call that published it. A getter because the
   * artifact service is constructed after this one; absent or null means no
   * artifact parts are projected (the renderer's own merge still runs).
   */
  artifactLedger?: () => ArtifactLedgerReader | null | undefined;
  /** Authoritative availability of the scoped worker-delegation MCP. */
  /**
   * Whether this conversation can actually reach the delegation tools.
   *
   * Platform-aware because it is not only a Control MCP question: Pi ships no
   * MCP client at all, so a prompt telling it to call `launch_environment`
   * would be instructing it to use a tool it does not have.
   */
  coordinatorDelegationAvailable?: (platform: AgentPlatform) => Promise<boolean>;
  /** The coordinator's machine name and node-role lines (leaf mode or command node), or null. */
  coordinatorNodeContext?: () => Promise<string | null>;
  /** What coordinator work on other machines last said, for the "Waiting on" line. */
  coordinatorWorkReadings?: CoordinatorWorkReadings;
  /** A pull request a user's message asks to merge; without it no message permits a merge. */
  readMergeTarget?: ReadMergeTarget;
  /** Test seam for exercising deterministic detail-cache capacity eviction. */
  toolDetailCacheMaxEntries?: number;
  /** Test seam for exercising deterministic detail-cache byte eviction. */
  toolDetailCacheMaxBytes?: number;
  /** Test seam for the per-part detail-reference memo; `maxEntries: 0` disables it. */
  toolDetailMemoLimits?: Partial<import("./tool-detail-memo.js").ToolDetailMemoLimits>;
  /** Test seam for projected-row reuse bounds; `maxEntries: 0` disables reuse. */
  projectedMessageCacheLimits?: Partial<ProjectedMessageCacheLimits>;
  /**
   * Least time between two exact head-row recovery reads of one transcript
   * view (`PROGRESSIVE_HYDRATION_SETTLE_MS`). Test seam.
   */
  progressiveHydrationSettleMs?: number;
  /** Test seam for direct history page cache bounds; `ttlMs: 0` disables it. */
  directHistoryPageCacheLimits?: Partial<DirectHistoryPageCacheLimits>;
  /** Test seam for the obsolete-provider disposal grace period. */
  providerRetirementGraceMs?: number;
  /** Safety discovery for the keyed launch/queue driver. */
  queueDiscoveryIntervalMs?: number;
  /** Test seam: the keyed launch/queue driver's monotonic clock and timers. */
  queueSchedulerClock?: {
    now: () => number;
    timers: import("../recurring/index.js").RecurringTimerFactory;
  };
}

/** What native dispatch and the activity sweep need from change tracking. */
export interface NativeAgentChangeTrackingHooks {
  /**
   * Capture the turn's fresh start before the provider runs. Bounded and
   * never throwing; `held` only in strict-checkpoint mode.
   */
  prepareTurnStart(context: {
    environmentId: string;
    logicalSessionKey: string;
    requestId: string;
    provider: string;
    /** The provider conversation this turn runs in (joins provider evidence). */
    providerSessionId: string;
  }): Promise<{ kind: "ready" | "degraded" | "untracked" } | { kind: "held"; reason: string }>;
  markTurnDispatched(
    environmentId: string,
    logicalSessionKey: string,
    requestId: string,
    outcome: "accepted" | "rejected" | "uncertain",
  ): void;
  /**
   * One bridge connection was just observed; pull its change evidence. With
   * the spool position the activity answers agreed on, the pull is skipped
   * while the backend already holds that position; without one it always
   * pulls (older bridges).
   */
  noteProviderObserved(
    provider: NativeAgentRuntimeProvider,
    environmentId: string,
    position?: ChangeEvidencePosition,
  ): void;
  /** A conversation was forked; its child inherits history by reference. */
  noteFork(input: {
    environmentId: string;
    provider: string;
    parentLogicalSessionKey: string;
    childProviderSessionId: string;
  }): void;
}

export const QUEUE_RETRY_BASE_MS = 2_000;
export const QUEUE_RETRY_CEILING_MS = 60_000;
export const MAX_QUEUE_DISPATCH_ATTEMPTS = 5;
export const LAUNCH_RETRY_MS = 10_000;
export const ACP_SESSION_CREATE_ATTEMPTS = 4;
export const ACP_SESSION_CREATE_RETRY_BASE_MS = 250;
export const ACTIVITY_STATUS_CONCURRENCY = 8;
export const ACTIVITY_RETRY_BASE_MS = 2_000;
export const ACTIVITY_RETRY_CEILING_MS = 60_000;
/**
 * Shown when a new prompt collides with a dispatch that is still parked.
 *
 * Names both ways out, because the storage-level refusal it replaces described
 * an internal invariant rather than anything the user could act on.
 */
export const PARKED_DISPATCH_CONFLICT_MESSAGE =
  "An earlier message is still awaiting confirmation." +
  " Retry or discard it before sending another.";

/**
 * Whether a refused dispatch was a temporary provider refusal with nothing
 * sent, so the same prompt may succeed under a new request id (#2060).
 *
 * Only a `ProviderUnavailableError` that is not ambiguous qualifies: a bridge's
 * 503 before dispatch, an unreachable bridge, a failed attach. The caller must
 * also have cleared the request's dispatch record; a recovery retry that keeps
 * its parked record is not transient, because the parked record still blocks
 * every new id until it is retried or discarded.
 */
export function isTransientDispatchRefusal(error: unknown): boolean {
  return (
    error instanceof ProviderUnavailableError && !(error instanceof AmbiguousPromptDispatchError)
  );
}

/** How long "no bridge is running" is trusted before it is re-probed. */
export const ABSENT_BRIDGE_RECHECK_MS = 15_000;
/**
 * How long an evicted or replaced provider is kept before it is disposed,
 * counted from the moment no dispatch it sent is still in flight. Long enough
 * for an in-flight projection read or interaction answer to finish.
 */
export const PROVIDER_RETIREMENT_GRACE_MS = 30_000;
/**
 * How long a tab stays `connecting` while the provider reports `missing`.
 *
 * A bridge that is restarting, restoring its state file or re-attaching an
 * idle-detached session answers `missing` for a moment on a session that is
 * about to come back, and reporting that as a failure flashed Connection
 * Failed on a tab that went on to connect perfectly well.
 *
 * The grace has to be bounded, though: `connecting` renders a spinner with no
 * retry control, and no read path re-creates a provider session, so a session
 * that is genuinely gone would leave the tab with no way back. Past this the
 * projection reports the failure, which is the state that carries the control.
 *
 * Elapsed time rather than a count of reads, because the read rate is not a
 * property of the outage: a tab polls at one cadence while `recovering`, a
 * second reader or a burst of resource-changed events can spend a read budget
 * in a fraction of the time an ordinary reconnect needs.
 */
export const NATIVE_MISSING_SESSION_GRACE_MS = 15_000;
export const NATIVE_PROJECTION_CACHE_LIMIT = 1_024;
/**
 * Retained shared revision counters, one per logical session.
 *
 * Deliberately larger than the projection cache: an evicted counter is
 * re-seeded from whatever remains cached for that session, and holding the
 * cheap `{generation, revision}` pair for longer keeps that re-seed exact.
 */
export const NATIVE_PROJECTION_REVISION_LIMIT = 4_096;
export const NATIVE_PROJECTION_MAX_MESSAGES = 512;
/**
 * Ceiling for an explicitly expanded transcript window.
 *
 * The default window keeps ordinary refreshes small; a user who asks to see
 * earlier messages can raise it up to here, which is still bounded by
 * `NATIVE_PROJECTION_MAX_BYTES`.
 */
export const NATIVE_PROJECTION_MAX_WINDOW_MESSAGES = 4_096;
export const NATIVE_PROJECTION_MAX_BYTES = 16 * 1024 * 1024;
/** The tail the tool-detail recovery read re-projects (`representation: "detail-recovery"`). */
export const NATIVE_DETAIL_RECOVERY_TAIL_MESSAGES = 100;
export const NATIVE_DETAIL_RECOVERY_TAIL_TARGET_BYTES = 512 * 1024;
/**
 * Rows a refresh whose result nobody reads asks for (after a dispatch, an
 * interaction answer). It exists for the turn state and side caches, which do
 * not depend on the transcript's length.
 */
export const NATIVE_PROJECTION_TAIL_REFRESH_MESSAGES = 32;
export const NATIVE_SYNC_MAX_SNAPSHOT_BYTES = 20 * 1024 * 1024;
export const NATIVE_HISTORY_PAGE_MAX_MESSAGES = 200;
export const NATIVE_HISTORY_PAGE_DEFAULT_MESSAGES = 100;
export const NATIVE_HISTORY_PAGE_DEFAULT_BYTES = 512 * 1024;
export const NATIVE_HISTORY_PAGE_MAX_TARGET_BYTES = 1024 * 1024;
/**
 * Direct (provider-positioned) history pages kept for repeat reads; see
 * `DirectHistoryPageCache`. A page is at most about one target's worth of
 * summaries, so a session holds its sixteen most recent pages.
 */
export const NATIVE_DIRECT_PAGE_CACHE_MAX_ENTRIES = 64;
export const NATIVE_DIRECT_PAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const NATIVE_DIRECT_PAGE_CACHE_MAX_SESSION_ENTRIES = 16;
export const NATIVE_DIRECT_PAGE_CACHE_MAX_SESSION_BYTES = 8 * 1024 * 1024;
export const NATIVE_DIRECT_PAGE_CACHE_TTL_MS = 5 * 60_000;
/**
 * Projected rows reused across changed reads; see `ProjectedMessageCache`.
 * Bytes count the private source copy and the projected encoding. A session
 * may hold the widest window (`NATIVE_PROJECTION_MAX_WINDOW_MESSAGES`) of
 * ordinary rows; a row over the per-entry ceiling is projected every read.
 */
export const NATIVE_PROJECTED_MESSAGE_CACHE_MAX_ENTRIES = 8_192;
export const NATIVE_PROJECTED_MESSAGE_CACHE_MAX_BYTES = 48 * 1024 * 1024;
export const NATIVE_PROJECTED_MESSAGE_CACHE_MAX_SESSION_ENTRIES = 4_096;
export const NATIVE_PROJECTED_MESSAGE_CACHE_MAX_SESSION_BYTES = 24 * 1024 * 1024;
export const NATIVE_PROJECTED_MESSAGE_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
export const NATIVE_TOOL_DETAIL_CACHE_MAX_ENTRIES = 4_096;
export const NATIVE_TOOL_DETAIL_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const NATIVE_TOOL_DETAIL_MAX_BYTES = 4 * 1024 * 1024;
export {
  inlineFileContentLabel,
  inlineFileUrlDisposition,
  NATIVE_FILE_DETAIL_MAX_BYTES,
} from "./inline-files.js";
/**
 * Rows from before the live window a transcript view carries because they
 * changed recently (`revisedMessages`). The count is the protocol's bound; the
 * bytes match what a bridge sends, after projection moved heavy bodies out.
 */
export const NATIVE_REVISED_MESSAGES_MAX_BYTES = 256 * 1024;
export const NATIVE_MODEL_CATALOG_TTL_MS = 30_000;
export const NATIVE_MODEL_CATALOG_CACHE_LIMIT = 128;
export const NATIVE_SLASH_COMMAND_TTL_MS = 30_000;
export const NATIVE_SLASH_COMMAND_CACHE_LIMIT = 256;
/** Prevent a failed optional discovery endpoint from being retried every poll. */
export const NATIVE_DISCOVERY_RETRY_MS = 5_000;

/**
 * Shared with the renderer rather than reimplemented here. The projection's
 * `capabilities.queue` and the composer's decision to enqueue have to agree, so
 * they read the same protocol table instead of two copies that can drift.
 */
export function nativeCapabilities(agent: BuildPipelineAgent): NativeAgentCapabilities {
  return nativeAgentCapabilities(agent);
}

/**
 * Why compaction instructions cannot be sent to this platform, or `undefined`
 * when there are none or the platform honours them
 * (`actions.compactInstructions`). Both compact paths — the composer's
 * projection action and a `/compact` prompt dispatch — ask this before the
 * provider, so instructions are refused rather than silently dropped.
 */
export function compactInstructionsRefusal(
  agent: BuildPipelineAgent,
  instructions: string | undefined,
): string | undefined {
  if (!instructions) return undefined;
  if (nativeCapabilities(agent).actions?.compactInstructions === true) return undefined;
  const label = AGENT_PLATFORM_LABELS[agent] ?? agent;
  return `${label} cannot take compaction instructions. Run /compact on its own.`;
}

/**
 * Build the composer control list for one projection.
 *
 * Capabilities are a required argument rather than an optional refinement: the
 * generated array used to be derived from composer *state* alone, so a provider
 * that happened to report execution profiles, local settings or prompt
 * suggestions produced a control for a platform whose table says it has none.
 * State decides whether a permitted control has anything to show; the table
 * decides whether it is permitted at all.
 */
export function nativeComposerControls(
  composer: NativeAgentComposerState | undefined,
  disabled: boolean,
  capabilities: NativeAgentCapabilities,
  platform?: AgentPlatform,
): NativeAgentComposerControl[] {
  if (!composer) return [];
  const resolvedModels = withResolvedNativeComposerModel(
    composer.models,
    composer.selectedModelId,
    platform,
  );
  const selectedModel = resolvedModels.selectedModel;
  const models = resolvedModels.models;
  const controls: NativeAgentComposerControl[] = [];
  if (models.length > 0) {
    controls.push({
      kind: "select",
      id: "model",
      label: "Model",
      value: selectedModel?.id ?? resolvedModels.selectedModelId,
      options: models.map((model) => ({ id: model.id, label: model.label })),
      disabled,
    });
  }
  const parameters = selectedModel?.parameters ?? [];
  for (const parameter of parameters) {
    if (parameter.kind === "select" && (parameter.options?.length ?? 0) > 0) {
      const value = composer.parameterValues?.[parameter.id] ?? parameter.defaultValue;
      controls.push({
        kind: "select",
        id: `parameter:${parameter.id}`,
        label: parameter.label,
        ...(typeof value === "string" ? { value } : {}),
        options: parameter.options!.map((option) => ({ ...option })),
        disabled,
      });
    } else if (parameter.kind === "toggle") {
      const value = composer.parameterValues?.[parameter.id] ?? parameter.defaultValue;
      controls.push({
        kind: "toggle",
        id: `parameter:${parameter.id}`,
        label: parameter.label,
        value: typeof value === "boolean" ? value : false,
        disabled,
      });
    }
  }
  if (
    !parameters.some((parameter) => parameter.id === "reasoning") &&
    (selectedModel?.reasoning?.length ?? 0) > 0
  ) {
    controls.push({
      kind: "select",
      id: "reasoning",
      label: "Reasoning",
      value: composer.selectedReasoningId ?? selectedModel?.defaultReasoningId,
      options: selectedModel!.reasoning!.map((option) => ({
        id: option.id,
        label: option.label,
        description: option.description,
      })),
      disabled,
    });
  }
  if (
    !parameters.some((parameter) => parameter.id === "speed") &&
    capabilities.composer.speed &&
    composer.fastModeAvailable &&
    composer.fastModeEnabled !== null
  ) {
    controls.push({
      kind: "toggle",
      id: "speed",
      label: "Fast mode",
      value: composer.fastModeEnabled,
      disabled,
    });
  }
  if (capabilities.composer.mode && composer.modes.length > 0) {
    controls.push({
      kind: "segmented",
      id: "mode",
      label: "Mode",
      value: composer.selectedModeId,
      options: composer.modes,
      disabled,
    });
  }
  if (capabilities.composer.executionProfile && (composer.executionProfiles?.length ?? 0) > 0) {
    controls.push({
      kind: "select",
      id: "execution-profile",
      label: "Execution profile",
      value: composer.selectedExecutionProfileId,
      options: composer.executionProfiles!.map((profile) => ({
        id: profile.id,
        label: profile.label,
        description: profile.description,
      })),
      disabled,
    });
  }
  if (capabilities.composer.localSettings && typeof composer.includeLocalSettings === "boolean") {
    controls.push({
      kind: "toggle",
      id: "local-settings",
      label: "Include local Claude settings",
      value: composer.includeLocalSettings,
      disabled,
    });
  }
  if (
    capabilities.composer.promptSuggestions &&
    typeof composer.promptSuggestionsEnabled === "boolean"
  ) {
    controls.push({
      kind: "toggle",
      id: "prompt-suggestions",
      label: "Suggest a follow-up after each turn",
      value: composer.promptSuggestionsEnabled,
      disabled,
    });
  }
  return controls;
}

export function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * An agent can only be driven once its environment is running and its setup
 * scripts have finished, or the user overrode a failed setup. This is the shared
 * protocol predicate, so the drain and the launch commands cannot disagree.
 *
 * The launch path has always checked this. The drain path must too: without it a
 * stopped or still-provisioning environment with a leftover queued prompt makes
 * the backend spawn bridge servers and attempt dispatch every two seconds.
 */
export function isEnvironmentReadyForAgents(environment: Environment): boolean {
  return isSharedEnvironmentReadyForAgents(environment);
}

export {
  COMPACT_TIMESTAMP_ENVIRONMENT_NAME,
  isGeneratedEnvironmentName,
  LEGACY_TIMESTAMP_ENVIRONMENT_NAME,
} from "../environments/index.js";

export { nativeAgentSessionStorageKey } from "./session-key.js";

export type PromptDispatchPreparation =
  | { dispatch: false; notice?: IncompleteTurnNotice }
  | {
      dispatch: true;
      /** Prompt replacement assembled while the durable dispatch lock is held. */
      prompt?: string;
      model?: string;
      effort?: string;
      executionAgent?: string;
      /**
       * Synchronous last word, asked after every await in the dispatch window
       * and immediately before the provider sees the prompt. `false` sends
       * nothing and releases the durable pending record like a refused
       * preparation. Returning to a draft during turn preparation pauses
       * both agent mail and queued prompts.
       */
      stillEligible?: () => boolean;
    };

/**
 * Backend authority for provider-session creation and prompt dispatch.
 *
 * Renderers may ask for the same logical session concurrently. Storage holds
 * its cross-process lock across providers that cannot create deterministically
 * (OpenCode), while Claude/Codex also receive the logical key as a second layer
 * of idempotency at their bridges.
 */

export {
  createHash,
  randomUUID,
  BUILD_PIPELINE_AGENTS,
  isActiveBuildPhase,
  isBuildPipeline,
  aggregateAgentActivityState,
  AGENT_INTERACTION_ORIGINS,
  INTERACTIVE_AGENT_INTERACTION_POLICY,
  UNATTENDED_AGENT_INTERACTION_POLICY,
  isAgentInteractionPolicy,
  isFallbackExecutionProfileId,
  nativeAgentCapabilities,
  resolveReasoningId,
  withSessionActionSlashCommands,
  boundTranscriptResponse,
  resolveStartupLaunchFromSettings,
  resolveAgentPlatformSettings,
  PendingNativeAgentDispatchError,
  PendingNativeAgentSteerError,
  RecoverableDispatchChangedError,
  AmbiguousPromptDispatchError,
  createNativeAgentProvider,
  PromptRejectedError,
  ProviderUnavailableError,
  readProviderStatus,
  assertValidPromptAttachments,
  INITIAL_PROMPT_STAGING_DIRECTORY,
  stagePromptImages,
};

export type {
  BuildPipelineAgent,
  PipelineSessionPhase,
  TaskSnapshotImage,
  AgentActivityState,
  AgentInteractionKind,
  AgentInteractionApplyOutcome,
  AgentInteractionOrigin,
  AgentInteractionPolicy,
  AgentInteractionResolution,
  AgentModel,
  AgentModelParameter,
  NativeAgentAuthStatus,
  NativeAgentCapabilities,
  NativeAgentComposerControl,
  NativeAgentComposerState,
  NativeAgentControlUpdate,
  NativeAgentDispatchOutcome,
  NativeAgentForkOutcome,
  NativeAgentMessageWindow,
  NativeAgentMessagePage,
  NativeAgentReadiness,
  NativeAgentResumeEntry,
  NativeAgentSessionProjection,
  NativeAgentSessionAction,
  NativeAgentSessionActionOutcome,
  NativeAgentSessionBranchList,
  NativeAgentSlashCommand,
  NativeAgentSlashCommandSource,
  NativeAgentMcpServer,
  NativeAgentMcpServerAction,
  NativeAgentToolDetails,
  JsonSchema,
  Environment,
  IncompleteTurnNotice,
  PersistedNativeAgentSession,
  PersistedNativeAgentPendingDispatch,
  PersistedNativeAgentPendingSteer,
  PersistedNativeAgentWaitingSteer,
  StorageService,
  BridgeConnection,
  NativeAgentRuntimeProvider,
  ProviderNativeAgentSessionAction,
  ProviderInteractiveSnapshot,
  ProviderSessionStateSnapshot,
  ProviderTranscriptSnapshot,
  ProviderExecutionMode,
  PromptAttachment,
};
