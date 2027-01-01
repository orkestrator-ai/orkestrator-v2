import { standingInstructionEndTold } from "@orkestrator/protocol/coordinator-standing-instruction";
import { coordinatorStandingContext, withStandingNotice } from "./coordinator-standing-context.js";
import {
  admittedMergeRequests,
  MERGE_SETTING_CHANGED,
  nothingPermitted,
  readStandingInstructionNotice,
  SentMergeInstructions,
  sentTextDigest,
  turnMayRequestMerge,
  turnMergeRequest,
  type SettledMerge,
} from "../coordinator/index.js";
import { mergeRequestRules, sameMergeUrl, standingMergeRequests } from "../merge-requests.js";
import type { CapabilitySessionPlugin } from "@orkestrator/protocol/capability-resources";
import { beginCapabilityTurn } from "../capabilities/index.js";
import { bugReportInitialApprovalMode, validBugReportApprovalMode } from "../bug-report-runtime.js";
import {
  PROVIDER_FAILURE_RETRY_ID_PREFIX,
  providerFailureRetryRequestId,
} from "@orkestrator/protocol/provider-failures";
import {
  rowReportsProviderFailure,
  withNativeTerminalMessages,
} from "@orkestrator/protocol/native-terminal-rows";
import { nativeTerminalMessages } from "./terminal-messages.js";
import { asRecord } from "../agent-provider-runtime.js";
import { withEnvironmentInteraction } from "@orkestrator/protocol/environment-interaction";
import { turnExecutionMode, withPlanModeGuard } from "./plan-mode-guard.js";
import {
  tabInitialPromptRequestId,
  STARTUP_AGENT_TAB_ID,
} from "@orkestrator/protocol/tab-initial-prompt";
import { isValidTimeZone } from "@orkestrator/protocol/schedule-time";
import type {
  NativeAgentControlUpdate,
  NativeAgentDispatchOutcome,
  NativeAgentSessionAction,
  NativeAgentSessionActionOutcome,
  Environment,
  PersistedNativeAgentSession,
  PersistedNativeAgentPendingDispatch,
  StorageService,
  NativeAgentRuntimeProvider,
  CommandInvoker,
  EnsureNativeAgentSessionInput,
  DispatchNativeAgentPromptInput,
  NativeAgentProjectionInput,
  NativeAgentServiceOptions,
  PromptDispatchPreparation,
  PersistedNativeAgentPendingSteer,
} from "./service-shared.js";
import {
  nativeAgentSessionStorageKey,
  REQUIRED_CONVERSATION_CHANGED,
  compactInstructionsRefusal,
  nativeCapabilities,
  nonBlank,
  readProviderStatus,
  AmbiguousPromptDispatchError,
  PARKED_DISPATCH_CONFLICT_MESSAGE,
  isTransientDispatchRefusal,
  PendingNativeAgentDispatchError,
  PendingNativeAgentSteerError,
  RecoverableDispatchChangedError,
  createHash,
  ProviderUnavailableError,
} from "./service-shared.js";
import {
  promptQueueMessageMatches,
  steerSentByPerson,
  type PromptQueueEditFinishResult,
} from "../storage/index.js";
import {
  ORKESTRATOR_WORKSPACE_ID,
  COORDINATOR_CONTEXT_CLOSE_TAG,
  COORDINATOR_CONTEXT_OPEN_TAG,
  stripCoordinatorContext,
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
  type CoordinatorConversation,
} from "@orkestrator/protocol/coordinator";
import {
  insertUserCommandContext,
  leadingUserCommandContext,
} from "@orkestrator/protocol/user-commands";
import {
  nativeAgentSteerRejectionMessage,
  dispatchOutcomeLostMessage,
  nativeAsyncQuestionItemId,
  resolveNativeAgentApprovalMode,
  nativeAgentCapabilities,
  type NativeAgentCommandIntent,
} from "@orkestrator/protocol/native-agent";
import { bugReportIdFromRuntimeId } from "@orkestrator/protocol/bug-report";
import { takesCapabilitySessionPlugins } from "@orkestrator/protocol/capability-resources";
import { nativeAgentObservationGroupKey } from "./observation.js";
import { pipelineReviewTurn } from "./pipeline-review-turn.js";
import { readSteerSupport } from "./steer-support.js";
import { deliverMissedSteer, MissedSteerRefusedError } from "./missed-steer.js";
import { busyPromptMessage } from "./queue-message.js";
import { queuedSentMessage } from "./queue-sender.js";
import { randomUUID } from "node:crypto";
import { PromptRejectedError, type ProviderSendOptions } from "../agent-provider-contract.js";
import { sessionTakesAgentTools } from "./opencode-server.js";
import { claudeReasoningSelection } from "@orkestrator/protocol/claude-model-catalog";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import { unsupportedCommandCatalogueState } from "@orkestrator/protocol/agent-command-catalogue";
import {
  isProjectHomeEnvironment,
  reconcileProjectHomeEnvironment,
} from "../project-home-environment.js";
import { isGeneratedEnvironmentName } from "../environments/index.js";
import { parseGoalCarrier } from "@orkestrator/protocol/native-agent-goal";
import { prepareGoalCarrier, queuedGoalCarrier, GoalCommandError } from "./goal-service.js";
import { withSessionActionSlashCommands } from "@orkestrator/protocol/agent-slash-commands";
import {
  parseSuborkRequestCarrier,
  renderSuborkRequestCarrier,
} from "@orkestrator/protocol/suborks";
import {
  commandDispatchNeedsCatalogue,
  planCommandDispatch,
  type CommandDispatchPlan,
} from "./command-dispatch.js";
import { beginChangeTrackingTurn } from "./change-tracking.js";
import {
  pendingHandoffCommandRefusal,
  coordinatorPromptWithAttachmentPaths,
  promptWithPendingAgentHandoff,
} from "./handoffs.js";
import { beginArtifactDispatchTurn } from "../workflows/index.js";
import { loginScopedModelCatalog, resolveLaunchEffort } from "../codex-launch-effort.js";
import { sessionHeldDispatchModelUpdate, sessionHeldReasoningEffort } from "./dispatch-model.js";
import type { NativeAgentCatalogCache } from "./catalog-cache.js";
import type {
  NativeAgentTranscriptProjection,
  ResolvedProjectionSession,
} from "./transcript-projection.js";
import type {
  NativeAgentPromptQueueDispatcher,
  NativeAgentPromptQueueDispatcherHost,
} from "./prompt-queue-dispatcher.js";
import type { NativeAgentObservationBroker } from "./observation.js";
import type { NativeAgentLaunchActivityReconciler } from "./launch-activity-reconciler.js";
import type { ProviderRegistry } from "./provider-registry.js";
import type { NativeAgentTurnRecovery } from "./turn-recovery.js";
import type { NativeAgentGoalService } from "./goal-service.js";
import type { NativeAgentHandoffs } from "./handoffs.js";
import {
  inCoordinatorContext,
  planProjectNotes,
  type ProjectNotesPlan,
} from "./project-notes-delivery.js";
import type { NativeAgentSignInResends } from "./sign-in-resend.js";
import type { EnsuredNativeAgentSession } from "./service.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("native-agent");

/**
 * The tab's pending teardown refuses new work: closing a tab must not race a
 * prompt still being admitted to it.
 */
export function hasPendingTabTeardown(
  environment: Environment | null,
  logicalSessionKey: string,
): boolean {
  return Object.keys(environment?.tabTeardownIntents ?? {}).some(
    (tabId) => logicalSessionKey === `env-${environment!.id}:${tabId}`,
  );
}

/** What prompt dispatch needs from the service that wires it. */
export interface NativeAgentPromptDispatchHost {
  storage: StorageService;
  invoke: CommandInvoker;
  options: NativeAgentServiceOptions;
  /** Admits each prompt against a replacement or move of its environment. */
  environmentFence: NonNullable<NativeAgentServiceOptions["environmentFence"]>;
  catalogs: Pick<NativeAgentCatalogCache, "readCommandsForDispatch" | "refreshModels">;
  projections: Pick<
    NativeAgentTranscriptProjection,
    "invalidateProjection" | "refreshProjectionState" | "advanceProjectionEpoch"
  >;
  /** The session mutation intent, mutation fence and work fence are taken here. */
  promptQueues: Pick<
    NativeAgentPromptQueueDispatcher,
    | "scheduleAmbiguousSteerSettle"
    | "withSessionMutationFence"
    | "withSessionMutationIntent"
    | "withSteerSend"
    | "withSessionWorkFence"
  >;
  observations: Pick<NativeAgentObservationBroker, "beginDispatch" | "recordDispatchAccepted">;
  launches: Pick<NativeAgentLaunchActivityReconciler, "recordObservedActivity">;
  providerRegistry: Pick<ProviderRegistry, "beginDispatch" | "endDispatch">;
  turnRecovery: Pick<
    NativeAgentTurnRecovery,
    "appliesTo" | "claimManualPrompt" | "releaseManualPrompt"
  >;
  goals: Pick<NativeAgentGoalService, "command">;
  handoffs: Pick<NativeAgentHandoffs, "markConsumed" | "pending">;
  signInResends: Pick<NativeAgentSignInResends, "remember">;
  now(): number;
  assertAcceptingWork(): void;
  assertEnvironmentLive(environmentId: string): Promise<Environment>;
  assertProjectionInput(input: NativeAgentProjectionInput): void;
  /** Reserve the bridge against a replacement; returns its release. */
  beginBridgeWork(input: NativeAgentProjectionInput): () => void;
  /** Resolve coordinator authority from persisted ownership, never caller metadata. */
  trustedSessionInput<T extends EnsureNativeAgentSessionInput>(
    input: T,
    message: boolean,
  ): Promise<T>;
  ensureSession(input: EnsureNativeAgentSessionInput): Promise<EnsuredNativeAgentSession>;
  /** Resolve a provider, starting its bridge if needed. */
  provider(input: EnsureNativeAgentSessionInput): Promise<NativeAgentRuntimeProvider>;
  resolveProjectionSession(
    input: NativeAgentProjectionInput,
  ): Promise<ResolvedProjectionSession | null>;
  applySessionHeldDispatchModel(
    input: DispatchNativeAgentPromptInput,
    session: PersistedNativeAgentSession,
    provider: NativeAgentRuntimeProvider,
  ): Promise<NativeAgentControlUpdate | undefined>;
  sessionTurnIsBusy(input: NativeAgentProjectionInput): boolean;
  recordObservedTurnOutcome: NativeAgentPromptQueueDispatcherHost["recordObservedTurnOutcome"];
  settleArtifactTurn(
    session: Pick<PersistedNativeAgentSession, "environmentId" | "logicalSessionKey" | "owner">,
    requestId: string,
  ): void;
  tabMailFor(
    durable: PersistedNativeAgentSession,
  ): Promise<{ environmentId: string; tabId: string } | undefined>;
  notifyPromptQueueChanged(queueKey: string): void;
  /** Follow a steer the provider accepted but the agent has not read. */
  wakeWaitingSteers(session: PersistedNativeAgentSession): void;
}

/**
 * What a coordinator is told beside a steer, framed as the context block of a
 * turn, which transcripts leave out.
 */
const besideSteer = (note: string, text: string): string =>
  `${COORDINATOR_CONTEXT_OPEN_TAG}\n${note}\n${COORDINATOR_CONTEXT_CLOSE_TAG}\n\n${text}`;

/** Thrown inside the dispatch window when `stillEligible` withdraws a send. */
class DispatchNoLongerEligible extends Error {}

/** A coordinator conversation's turn authority as admission wrote it, and what it replaced. */
interface CoordinatorTurnWrite {
  projectId: string;
  coordinatorId: string;
  conversationId: string;
  origin: "user" | "mail";
  startedAt: string;
  previous: {
    lastTurnOrigin?: "user" | "mail";
    lastTurnStartedAt?: string;
    lastUserTurnStartedAt?: string;
    requestedMerges?: CoordinatorConversation["requestedMerges"];
    homeMachineFilter?: readonly string[];
    statusTurn?: CoordinatorConversation["statusTurn"];
  };
}

/** Whether the turn being admitted only answers a status question (`CoordinatorConversation`). */
function nextStatusTurn(
  conversation: CoordinatorConversation,
  turn: { statusQuestion: boolean; replay: boolean },
): CoordinatorConversation["statusTurn"] {
  if (!turn.statusQuestion) return turn.replay ? conversation.statusTurn : undefined;
  const previousTurnStartedAt = conversation.statusTurn
    ? conversation.statusTurn.previousTurnStartedAt
    : conversation.lastTurnStartedAt;
  return previousTurnStartedAt ? { previousTurnStartedAt } : {};
}

/**
 * Prompt dispatch for native sessions: the intent path and its bounded
 * recovery retry, the at-most-once prompt path (`dispatchAdmittedPrompt`), the
 * parked-dispatch and parked-steer settles, retry and discard, and steer.
 *
 * Fence and lease order lives here and nowhere else. A prompt takes, in this
 * order: the bridge reservation, the environment agent-work fence, the
 * session mutation intent (intent path) or mutation fence (internal path) on
 * `NativeAgentPromptQueueDispatcher`, the storage lease
 * (`dispatchNativeAgentPromptOnce`, held across provider I/O) and, inside it,
 * the observation dispatch fence. A steer takes the mutation fence around
 * `dispatchNativeAgentSteerOnce`. Stop (`NativeAgentSessionOperations`) takes
 * the same dispatcher fences in the same order; the fence state itself lives
 * on the dispatcher, so neither class holds any.
 *
 * Mail injection (`NativeAgentMailInjection`) reaches dispatch only through
 * `dispatchPromptInternal`, `dispatchPersistedSteer` and the settles, so it
 * never takes a fence or lease of its own.
 *
 * In-memory state only coordinates concurrent requests and limits passive checks.
 */

export class NativeAgentPromptDispatch {
  /** Tail of each in-progress same-request dispatch chain; see `serializeSameRequest`. */
  private readonly sameRequestDispatches = new Map<string, Promise<void>>();
  private readonly codexSteerChecks = new Map<string, number>();
  private passiveSteerHold: { promise: Promise<void>; resolve: () => void } | null = null;

  /**
   * Holds background receipt checks until released. A check holds its
   * session's lease across a provider read that can need a cold bridge, and
   * startup's awaited activity sweep needs the same lease for a session whose
   * turn state changed. Interactive Retry and Discard are never held.
   */
  holdPassiveSteerChecks(): void {
    this.passiveSteerHold ??= Promise.withResolvers<void>();
  }

  /** Ends the GitHub reads for messages that ask for a merge. For shutdown. */
  stopSentMerges(): Promise<void> {
    return this.sentMerges.stop();
  }

  /**
   * Records what a queued message covers if it asks for a merge, before it
   * enters the queue. Only the user's own words count (`queue-sender.ts`).
   * `settled` is what it was found to cover when it was first sent.
   */
  async noteQueuedMessage(
    environmentId: string,
    message: unknown,
    sentAt = this.host.now(),
    settled?: SettledMerge,
  ): Promise<void> {
    const sent = queuedSentMessage(environmentId, message, sentAt);
    if (sent) await this.sentMerges.note({ ...sent, ...(settled ? { settled } : {}) }, false);
  }

  /** Saves an edit of a queued message, and records what the saved one covers. */
  async saveQueuedEdit(
    environmentId: string,
    messageId: string,
    save: () => Promise<PromptQueueEditFinishResult>,
  ): Promise<PromptQueueEditFinishResult> {
    const sentAt = this.host.now();
    return this.sentMerges.whileSaving(environmentId, async () => {
      const result = await save();
      if (result.status !== "committed") return result;
      const saved = result.queue?.messages.find((item) => asRecord(item)?.id === messageId);
      const sent = queuedSentMessage(environmentId, saved, sentAt);
      if (sent) await this.sentMerges.note({ ...sent, edited: true }, false);
      return result;
    });
  }

  releasePassiveSteerChecks(): void {
    this.passiveSteerHold?.resolve();
    this.passiveSteerHold = null;
  }

  /** Codex can confirm delivery but never proves a steer absent. A miss can
   * cost a scan of the entire rollout. Share one passive attempt across queue
   * and projection reads, and stop even across restarts once the steer is old.
   * Explicit Retry and Discard remain available from the first unknown answer. */
  private claimCodexSteerCheck(key: string, pending: PersistedNativeAgentPendingSteer): boolean {
    const now = this.host.now();
    const created = Date.parse(pending.createdAt);
    const expires = created + 5 * 60_000;
    if (!Number.isFinite(created) || created > now || expires <= now) return false;
    const id = createHash("sha256")
      .update(key)
      .update("\0")
      .update(pending.requestId)
      .digest("hex");
    if (this.codexSteerChecks.has(id)) return false;
    if (this.codexSteerChecks.size >= 1024) {
      for (const [entry, until] of Array.from(this.codexSteerChecks)) {
        if (until <= now) this.codexSteerChecks.delete(entry);
      }
      if (this.codexSteerChecks.size >= 1024) return false;
    }
    this.codexSteerChecks.set(id, expires);
    return true;
  }

  private readonly sentMerges: SentMergeInstructions;
  /**
   * What the merge instructions of direct sends under way covered when they
   * were first read, by environment and request id. Null where the setting gave
   * them no meaning. A send that has to wait in the queue keeps that.
   */
  private readonly directMerges = new Map<string, { sent?: SettledMerge | null }>();

  constructor(private readonly host: NativeAgentPromptDispatchHost) {
    this.sentMerges = new SentMergeInstructions({
      storage: host.storage,
      // Read on use: a service assembled from the prototype alone has no options
      // yet, and must still reach the real dispatch admission.
      get readTarget() {
        return host.options.readMergeTarget;
      },
      now: () => host.now(),
    });
  }

  async dispatchIntent(input: DispatchNativeAgentPromptInput): Promise<NativeAgentDispatchOutcome> {
    return this.dispatchIntentInternal(input, false);
  }

  /**
   * The intent path for a prompt the backend sends by itself: `prepare` is asked
   * under the session's lease and may still withdraw it. A withdrawn prompt also
   * answers `accepted`, so the caller reads the journal to learn what happened.
   */
  dispatchPreparedIntent(
    input: DispatchNativeAgentPromptInput,
    prepare: (
      session: PersistedNativeAgentSession,
      provider: NativeAgentRuntimeProvider,
    ) => Promise<PromptDispatchPreparation>,
  ): Promise<NativeAgentDispatchOutcome> {
    return this.dispatchIntentInternal(input, false, prepare);
  }

  /**
   * Whether an existing tab's session can take another prompt, for a caller
   * choosing between that tab and a new one. `busy` means the prompt has to wait
   * in the durable queue. `unavailable` means it would not run there: no session,
   * a tab being closed, a parked dispatch or queue (the queue parks a prompt
   * behind a terminal dispatch error rather than sending it), or a provider
   * session that is gone. A session whose last turn failed is `idle`: it takes
   * the next prompt as a user typing into it would, and a dispatch the provider
   * refuses still sends the caller to a new tab.
   * Never creates a session; a read that fails answers `unavailable`.
   */
  async promptReadiness(
    input: NativeAgentProjectionInput,
  ): Promise<"idle" | "busy" | "unavailable"> {
    try {
      const environment = await this.host.storage.getEnvironment(input.environmentId);
      if (hasPendingTabTeardown(environment, input.logicalSessionKey)) return "unavailable";
      const resolved = await this.host.resolveProjectionSession(input);
      if (!resolved) return "unavailable";
      const { provider } = resolved;
      let { session } = resolved;
      if (session.pendingDispatch)
        await this.settleAmbiguousDispatch(
          input,
          session.key,
          session.pendingDispatch.requestId,
          provider,
        );
      if (session.pendingSteer)
        await this.settleAmbiguousSteer(
          input,
          session.key,
          session.pendingSteer.requestId,
          provider,
          "background",
        );
      if (session.pendingDispatch || session.pendingSteer)
        session = (await this.host.storage.getNativeAgentSession(session.key)) ?? session;
      if (session.pendingDispatch || session.pendingSteer) return "unavailable";
      const queue = await this.host.storage.getPromptQueue(
        `${input.agent}\0${input.logicalSessionKey}`,
      );
      if (queue?.dispatchError) return "unavailable";
      const { status, contextUsage } = await readProviderStatus(
        provider,
        session.providerSessionId,
      );
      await this.host.recordObservedTurnOutcome(
        session,
        status,
        undefined,
        provider,
        undefined,
        contextUsage,
      );
      if (status === "running" || status === "blocked") return "busy";
      if (status !== "idle" && status !== "error") return "unavailable";
      // Sending past a backlog would overtake prompts the user queued first.
      const hasBacklog = queue && (queue.inFlight !== undefined || queue.messages.length > 0);
      // Ordinary queued prompts cannot recover a failed provider turn.
      if (status === "error" && hasBacklog) return "unavailable";
      return hasBacklog ? "busy" : "idle";
    } catch {
      return "unavailable";
    }
  }
  private async dispatchIntentInternal(
    input: DispatchNativeAgentPromptInput,
    preserveExistingPending: boolean,
    prepare?: (
      session: PersistedNativeAgentSession,
      provider: NativeAgentRuntimeProvider,
    ) => Promise<PromptDispatchPreparation>,
  ): Promise<NativeAgentDispatchOutcome> {
    let release: () => void;
    try {
      // Reserve before identity/session reads: a close must see even a prompt
      // whose asynchronous preflight has not reached provider dispatch yet.
      const releaseBridge = this.host.beginBridgeWork(input);
      try {
        const releaseEnvironment = this.host.environmentFence.beginAgentWork(input.environmentId);
        release = () => {
          releaseEnvironment();
          releaseBridge();
        };
      } catch (error) {
        releaseBridge();
        throw error;
      }
    } catch (error) {
      return { outcome: "rejected", error: error instanceof Error ? error.message : String(error) };
    }
    try {
      if (
        hasPendingTabTeardown(
          await this.host.storage.getEnvironment(input.environmentId),
          input.logicalSessionKey,
        )
      )
        return {
          outcome: "rejected",
          error: "This tab has pending teardown; finish closing it before sending more work",
        };
      return await this.host.promptQueues.withSessionMutationIntent(input, () =>
        this.serializeSameRequest(input, () =>
          this.dispatchIntentUnderIntent(input, preserveExistingPending, prepare),
        ),
      );
    } finally {
      release();
    }
  }

  /**
   * Run same-request dispatches one after another.
   *
   * A replay of a request id (a lost reply, a recovery retry) must not overlap
   * the attempt it replays. The session work fence is released between the
   * provider attempt and a refusal's cleanup, so an overlapping replay could
   * otherwise journal the id, lose its own acknowledgement, and then have the
   * first attempt's busy cleanup erase that record and publish the prompt as
   * unsent and steerable. Serialized, the replay starts only after the first
   * attempt has settled: it finds the queued copy, the delivery receipt, or a
   * parked record, exactly as a later retry would. Bounded by the number of
   * concurrent callers; the entry is removed when its chain drains.
   */
  private async serializeSameRequest<T>(
    input: DispatchNativeAgentPromptInput,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = [input.environmentId, input.agent, input.logicalSessionKey, input.requestId].join(
      "\0",
    );
    const previous = this.sameRequestDispatches.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.sameRequestDispatches.set(key, tail);
    try {
      await previous;
      return await operation();
    } finally {
      release();
      if (this.sameRequestDispatches.get(key) === tail) this.sameRequestDispatches.delete(key);
    }
  }

  private async dispatchIntentUnderIntent(
    input: DispatchNativeAgentPromptInput,
    preserveExistingPending: boolean,
    prepare?: (
      session: PersistedNativeAgentSession,
      provider: NativeAgentRuntimeProvider,
    ) => Promise<PromptDispatchPreparation>,
  ): Promise<NativeAgentDispatchOutcome> {
    const original = input;
    const sentAt = this.host.now();
    input = await this.host.trustedSessionInput(input, !preserveExistingPending);
    const mergeKey = `${input.environmentId}\0${input.requestId}`;
    const directMerge: { sent?: SettledMerge | null } = {};
    this.directMerges.set(mergeKey, directMerge);
    // A manual prompt to a session with automatic turn recovery claims it
    // first, so a stale automatic continuation cannot be sent alongside.
    let manualClaimSession: PersistedNativeAgentSession | null = null;
    try {
      if (this.host.turnRecovery.appliesTo(input)) {
        const ensured = await this.host.ensureSession(input);
        manualClaimSession = ensured;
        // Creating the session here replaced the model this prompt names (a new
        // OpenCode session); the later ensure finds it existing and cannot say so.
        const substitution = ensured.modelSubstitution;
        if (substitution && substitution.requestedModelId === input.model) {
          input = { ...input, model: substitution.modelId };
        }
        await this.host.turnRecovery.claimManualPrompt({
          environmentId: input.environmentId,
          agent: input.agent,
          logicalSessionKey: input.logicalSessionKey,
          providerSessionId: manualClaimSession.providerSessionId,
          requestId: input.requestId,
        });
      }
      const queueKey = `${input.agent}\0${input.logicalSessionKey}`;
      if (original.queueOnBusy) {
        // A lost reply must not let a replay bypass a queued copy or its edit lease.
        const queue = await this.host.storage.getPromptQueue(queueKey);
        if (
          queue?.environmentId === input.environmentId &&
          (queue.inFlight?.requestId === input.requestId ||
            queue.messages.some((message) => asRecord(message)?.id === input.requestId))
        ) {
          return { outcome: "accepted", requestId: input.requestId, deliveredAs: "queued" };
        }
      }
      const result = await this.attemptDispatch(input, true, preserveExistingPending, prepare);
      if (result.outcome !== "busy") return result;
      const queued = busyPromptMessage(original);
      // A missed steer was recorded when it was sent, and keeps that record.
      if (
        original.userInteraction &&
        !original.signInResendOf &&
        !original.failureSessionId &&
        directMerge.sent !== null
      )
        await this.noteQueuedMessage(original.environmentId, queued, sentAt, directMerge.sent);
      const { status } = await this.host.storage.enqueuePromptQueueMessageIfAbsent(
        queueKey,
        input.environmentId,
        queued,
      );
      if (status === "consumed") return { outcome: "accepted", requestId: input.requestId };
      if (status === "queued" && original.userInteraction) {
        // The user acted now, even though the turn starts later. Only the
        // insertion counts: a replay finds the copy present, and the drain
        // that delivers it is not a new user action.
        try {
          await this.host.storage.recordEnvironmentInteraction(
            input.environmentId,
            new Date(this.host.now()).toISOString(),
          );
        } catch {
          // Recency is advisory. The queue already owns the prompt, so this
          // must not report the send as rejected and invite a second copy.
        }
      }
      try {
        this.host.notifyPromptQueueChanged(queueKey);
      } catch {
        // A missed wakeup is covered by discovery. The queue already owns the prompt.
      }
      return { outcome: "accepted", requestId: input.requestId, deliveredAs: "queued" };
    } catch (error) {
      // Session creation, the manual-prompt claim or saving an unsent busy
      // prompt failed. A normal send has no earlier record to preserve;
      // an explicit recovery retry does, and must leave it parked on failure.
      const cleared = !preserveExistingPending && (await this.clearRefusedDispatch(input));
      const transient = cleared && isTransientDispatchRefusal(error);
      return {
        outcome: "rejected",
        error: error instanceof Error ? error.message : "Prompt dispatch failed",
        ...(transient ? { transient: true as const } : {}),
      };
    } finally {
      if (this.directMerges.get(mergeKey) === directMerge) this.directMerges.delete(mergeKey);
      if (manualClaimSession) {
        this.host.turnRecovery.releaseManualPrompt({
          environmentId: input.environmentId,
          agent: input.agent,
          logicalSessionKey: input.logicalSessionKey,
          providerSessionId: manualClaimSession.providerSessionId,
          requestId: input.requestId,
        });
      }
    }
  }

  /**
   * One dispatch attempt, plus a single bounded retry once a stale block has
   * been cleared.
   *
   * `allowRecoveryRetry` is what bounds it. A prompt refused because an earlier
   * dispatch is still parked can legitimately proceed the moment that parked
   * record is settled against the provider — but only once, so a session that
   * keeps re-parking cannot drive an unbounded dispatch loop.
   */
  private async attemptDispatch(
    input: DispatchNativeAgentPromptInput,
    allowRecoveryRetry: boolean,
    preserveExistingPending: boolean,
    /** An admission check under the dispatch fence; refusing it sends nothing. */
    prepare?: (
      session: PersistedNativeAgentSession,
      provider: NativeAgentRuntimeProvider,
    ) => Promise<PromptDispatchPreparation>,
  ): Promise<NativeAgentDispatchOutcome | { outcome: "busy" }> {
    const key = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    try {
      await this.dispatchPromptInternal(input, prepare, true);
      void this.host.projections.refreshProjectionState(input).catch(() => undefined);
      return { outcome: "accepted", requestId: input.requestId };
    } catch (error) {
      if (error instanceof PendingNativeAgentDispatchError) {
        // The only thing refusing this prompt is an older dispatch nobody has
        // resolved. If the provider can prove that one landed, or that it never
        // will (retired), the block was stale and this prompt was never in
        // conflict with anything. The same holds when the record is already
        // gone: a projection read settles parked dispatches in the background,
        // and one that confirmed it between this refusal and the settle here
        // leaves this settle nothing to clear.
        if (
          allowRecoveryRetry &&
          ((await this.settleAmbiguousDispatch(input, key, error.pendingRequestId)) ||
            (await this.parkedDispatchReleased(key, error.pendingRequestId)))
        ) {
          return this.attemptDispatch(input, false, preserveExistingPending, prepare);
        }
        void this.host.projections.refreshProjectionState(input).catch(() => undefined);
        return { outcome: "rejected", error: PARKED_DISPATCH_CONFLICT_MESSAGE };
      }
      if (error instanceof PendingNativeAgentSteerError) {
        if (
          allowRecoveryRetry &&
          (await this.settleAmbiguousSteer(input, key, error.pendingRequestId))
        ) {
          return this.attemptDispatch(input, false, preserveExistingPending, prepare);
        }
        void this.host.projections.refreshProjectionState(input).catch(() => undefined);
        return { outcome: "rejected", error: PARKED_DISPATCH_CONFLICT_MESSAGE };
      }
      if (error instanceof AmbiguousPromptDispatchError) {
        // Ask the provider before handing the ambiguity to the user. A lost
        // acknowledgement is not the same fact as a lost prompt, and the
        // provider's own dispatch journal can usually tell the two apart.
        const settled = await this.settleAmbiguousDispatch(input, key, input.requestId);
        if (settled === "confirmed") {
          void this.host.projections.refreshProjectionState(input).catch(() => undefined);
          return { outcome: "accepted", requestId: input.requestId };
        }
        if (settled === "retired") {
          // The bridge restarted under this very request and will refuse the
          // id for good: the same answer a retry would get, without the card.
          void this.host.projections.refreshProjectionState(input).catch(() => undefined);
          return {
            outcome: "rejected",
            error: dispatchOutcomeLostMessage(input.agent),
            requestIdRetired: true,
          };
        }
        void this.host.projections.refreshProjectionState(input).catch(() => undefined);
        return {
          outcome: "unknown",
          requestId: input.requestId,
          error: error.message,
        };
      }
      // A retry of an id the bridge has retired can never succeed, so the
      // parked record is resolved here too rather than left asking for one.
      const retired = error instanceof PromptRejectedError && error.requestIdRetired;
      const cleared =
        !preserveExistingPending || retired ? await this.clearRefusedDispatch(input) : false;
      if (
        input.queueOnBusy &&
        cleared &&
        error instanceof ProviderUnavailableError &&
        error.sessionBusy
      )
        return { outcome: "busy" };
      if (retired) void this.host.projections.refreshProjectionState(input).catch(() => undefined);
      return {
        outcome: "rejected",
        error: error instanceof Error ? error.message : "Prompt dispatch failed",
        ...(retired ? { requestIdRetired: true as const } : {}),
        // Nothing was sent and no record stays parked: a new id may succeed.
        ...(!preserveExistingPending && cleared && isTransientDispatchRefusal(error)
          ? { transient: true as const }
          : {}),
      };
    }
  }

  /** Reacquire the session fence before certifying cleanup; unreadable state is not retryable. */
  private async clearRefusedDispatch(input: DispatchNativeAgentPromptInput): Promise<boolean> {
    const key = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    try {
      return await this.host.promptQueues.withSessionWorkFence(input, async () => {
        await this.host.storage.clearPendingNativeAgentDispatch(key, input.requestId);
        const session = await this.host.storage.getNativeAgentSession(key);
        return !session?.pendingDispatch && !session?.pendingSteer;
      });
    } catch {
      return false;
    }
  }

  /**
   * Discard a parked dispatch without sending it.
   *
   * The other half of the recovery choice: retrying re-offers the prompt under
   * the same idempotency key, discarding accepts that it may have run and stops
   * blocking the session. Deliberately requires the exact request id the caller
   * was shown, so a stale tab cannot drop a newer parked dispatch it never saw.
   */
  async discardRecoverableDispatch(
    input: NativeAgentProjectionInput & { requestId: string },
  ): Promise<{ discarded: boolean }> {
    this.host.assertProjectionInput(input);
    if (!nonBlank(input.requestId)) {
      throw new Error("Recoverable native agent request ID must not be blank");
    }
    const key = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    const session = await this.host.storage.getNativeAgentSession(key);
    const discarded =
      session?.pendingSteer?.requestId === input.requestId
        ? await this.host.storage.clearPendingNativeAgentSteer(key, input.requestId, true)
        : await this.host.storage.clearPendingNativeAgentDispatch(key, input.requestId);
    if (discarded) {
      // A state read already in flight loaded the record before it was
      // cleared. Without a new epoch the caller's refresh could join it and
      // put the discarded request back on screen.
      this.host.projections.advanceProjectionEpoch(key);
      void this.host.projections.refreshProjectionState(input).catch(() => undefined);
      // The parked record held the queue (`prompt-queue-dispatcher.ts`).
      this.notifyQueue(`${input.agent}\0${input.logicalSessionKey}`);
    }
    return { discarded };
  }

  /**
   * Settle a parked dispatch against the provider's own journal.
   *
   * A dispatch becomes recoverable because Orkestrator lost the answer, not
   * because the provider lost the prompt — and every bridge keeps a durable
   * record keyed by the same request id. Asking it turns the common case (the
   * turn is running; only the acknowledgement went missing) back into a plain
   * accepted dispatch, instead of a banner the user has to act on.
   *
   * Read-only and strictly one-directional: it can only ever *clear* a pending
   * record, and only on an explicit answer. `dispatched` confirms it
   * (`confirmed`). `lost` means the provider recorded the id in an earlier
   * process and will refuse it for good, so a retry could only report that:
   * the record is retired instead (`retired`), with a content-free marker the
   * projection carries so every renderer releases the draft's id and shows
   * the message without a click. A parked prompt never belongs to a queue
   * item — the queue dispatches without parking and retries its own in-flight
   * id, which the bridge then refuses as retired. Providers with no journal to
   * ask, an unreachable bridge, and any failure at all leave the record exactly
   * where it was (`undefined`), because "I could not find out" must never read
   * as "it ran".
   */
  async settleAmbiguousDispatch(
    input: NativeAgentProjectionInput,
    key: string,
    requestId: string,
    resolved?: NativeAgentRuntimeProvider,
  ): Promise<"confirmed" | "retired" | undefined> {
    try {
      // Cheapest question first. Projection reads drive this on every refresh,
      // and a provider with no journal to ask must not cost a storage read each
      // time to establish that it still has nothing to say.
      const provider = resolved ?? (await this.host.provider(input));
      if (!provider.dispatchStatus) return undefined;
      // Re-read rather than trusting the caller's snapshot: a real
      // acknowledgement may have landed since, and confirming against a stale
      // record would resurrect a request id that is no longer parked.
      const session = await this.host.storage.getNativeAgentSession(key);
      if (session?.pendingDispatch?.requestId !== requestId) return undefined;
      const status = await provider.dispatchStatus(session.providerSessionId, requestId);
      if (status === "lost") {
        return (await this.host.storage.retireNativeAgentDispatch(key, requestId))
          ? "retired"
          : undefined;
      }
      if (status !== "dispatched" && status !== "pending") return undefined;
      return (await this.host.storage.confirmNativeAgentDispatch(key, requestId))
        ? "confirmed"
        : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether the parked dispatch `requestId` no longer blocks this session,
   * because something else settled or discarded it after it refused a prompt.
   * A failed read answers `false`: "I could not find out" keeps the block.
   */
  private async parkedDispatchReleased(key: string, requestId: string): Promise<boolean> {
    try {
      const session = await this.host.storage.getNativeAgentSession(key);
      return session?.pendingDispatch?.requestId !== requestId;
    } catch {
      return false;
    }
  }

  async settleAmbiguousSteer(
    input: NativeAgentProjectionInput,
    key: string,
    requestId: string,
    resolved?: NativeAgentRuntimeProvider,
    mode: "background" | "interactive" = "interactive",
  ): Promise<"dispatched" | "absent" | undefined> {
    try {
      // Before any read, so a released check sees the state it acts on.
      if (mode === "background" && this.passiveSteerHold) await this.passiveSteerHold.promise;
      await this.host.storage.recoverPromptQueueSteer(key, requestId);
      const session = await this.host.storage.getNativeAgentSession(key);
      if (session?.pendingSteer?.requestId !== requestId) {
        return session?.dispatchedRequestIds?.includes(requestId) ? "dispatched" : undefined;
      }
      const pending = session.pendingSteer;
      // Already proven absent and kept for its replacement turn: there is
      // nothing for a passive read to learn from the provider.
      if (mode === "background" && pending.replacementRequestId) return undefined;
      if (
        mode === "background" &&
        input.agent === "codex" &&
        !this.claimCodexSteerCheck(key, pending)
      )
        return undefined;
      const provider = resolved ?? (await this.host.provider(input));
      if (!provider.steerStatus) return undefined;
      const status = await this.host.storage.reconcileNativeAgentSteer(key, requestId, async () => {
        const evidence = await provider.steerStatus!(
          session.providerSessionId,
          requestId,
          pending.expectedRunId,
        );
        // Stop can withdraw a user's steer. A passive refresh must not erase
        // its only copy before Retry or Discard. Queue steers have a source
        // to restore, and a new prompt can still release a withdrawn steer.
        if (
          evidence === "absent" &&
          mode === "background" &&
          pending.origin === "user" &&
          pending.onMissedTurn !== "refuse"
        )
          return "unknown";
        return evidence;
      });
      if (status === "dispatched")
        await this.acknowledgeQueuedAsyncQuestionAnswer(input, requestId);
      // Confirmed as accepted, it may still be waiting to be read.
      if (status === "dispatched") this.host.wakeWaitingSteers(session);
      // The settled steer no longer holds the queue.
      if (status) this.notifyQueue(`${input.agent}\0${input.logicalSessionKey}`);
      return status;
    } catch {
      return undefined;
    }
  }

  /**
   * Retry of a parked steer. The record is the only copy of its text, so it is
   * released only once the text is somewhere else: delivered into its turn,
   * back in the queue it came from, or (for a user's redirect that missed its
   * turn) in the journal or the queue under its replacement turn's id.
   */
  private async retryRecoverableSteer(
    input: NativeAgentProjectionInput & { requestId: string },
    key: string,
    pendingSteer: PersistedNativeAgentPendingSteer,
  ): Promise<NativeAgentDispatchOutcome> {
    const resolved = await this.host.resolveProjectionSession(input);
    if (!resolved?.provider.performSessionAction || !resolved.provider.steerSupported) {
      return { outcome: "rejected", error: `${input.agent} does not support steer` };
    }
    const qualified = await resolved.provider
      .steerSupported(resolved.session.providerSessionId)
      .catch(() => false);
    if (!qualified) {
      return {
        outcome: "rejected",
        error: `${input.agent} bridge does not support reliable steering; recovery remains parked`,
      };
    }
    const queueKey = `${input.agent}\0${input.logicalSessionKey}`;
    try {
      return await this.retryQualifiedSteer(input, key, queueKey, resolved, pendingSteer);
    } catch (error) {
      // Another client's Retry or Discard won the session lease first.
      if (error instanceof RecoverableDispatchChangedError) {
        return { outcome: "rejected", error: error.message };
      }
      throw error;
    } finally {
      this.host.projections.invalidateProjection(key);
      // A parked steer holds the queue (`prompt-queue-dispatcher.ts`); whatever
      // this Retry settled, let the queue look again now.
      this.notifyQueue(queueKey);
    }
  }

  private async retryQualifiedSteer(
    input: NativeAgentProjectionInput & { requestId: string },
    key: string,
    queueKey: string,
    resolved: ResolvedProjectionSession,
    pendingSteer: PersistedNativeAgentPendingSteer,
  ): Promise<NativeAgentDispatchOutcome> {
    const { provider } = resolved;
    const providerSessionId = resolved.session.providerSessionId;
    // A redirect the user typed that missed its turn becomes a turn of its
    // own. Its record stays parked until that turn exists, under one id that
    // survives a refusal, an error or a restart (`replacementRequestId`).
    const handOff =
      pendingSteer.origin === "user" &&
      !pendingSteer.sourceQueue &&
      pendingSteer.onMissedTurn !== "refuse";
    const candidate = pendingSteer.turnRequestId ?? randomUUID();
    // A failed queue head the user steered: if the steer misses, the head goes
    // back to the queue, and this Retry is also the user's retry of that head.
    const failedSource = pendingSteer.sourceQueue
      ? await this.failedSteerSource(queueKey, input.requestId)
      : undefined;
    let missed: "idle" | "mismatch" | undefined;
    let missedOnDispatch = false;
    let replacement = pendingSteer.replacementRequestId;
    if (handOff) {
      const settled = await this.host.storage.handOffWithdrawnNativeAgentSteer(
        key,
        input.requestId,
        candidate,
        () =>
          provider.steerStatus
            ? provider.steerStatus(providerSessionId, input.requestId, pendingSteer.expectedRunId)
            : Promise.resolve("unknown" as const),
      );
      if (settled.status === "dispatched")
        return { outcome: "accepted", requestId: input.requestId };
      if (settled.status === "changed") throw new RecoverableDispatchChangedError();
      if (settled.status === "handoff") {
        replacement = settled.pendingSteer.replacementRequestId;
        missed = "idle";
      }
    } else {
      const settlement = await this.settleAmbiguousSteer(input, key, input.requestId, provider);
      if (settlement === "dispatched") {
        return { outcome: "accepted", requestId: input.requestId };
      }
      if (settlement === "absent") {
        missed = "idle";
      } else if (
        (await this.host.storage.getNativeAgentSession(key))?.pendingSteer?.requestId !==
        input.requestId
      ) {
        // A concurrent discard or another client's successful retry must never
        // recreate the steer.
        throw new RecoverableDispatchChangedError();
      }
    }
    if (!missed) {
      const outcome = await this.dispatchPersistedSteer(
        provider,
        providerSessionId,
        key,
        pendingSteer,
        { requirePending: true, ...(handOff ? { handOffMiss: candidate } : {}) },
      );
      if (outcome.outcome === "applied") {
        await this.acknowledgeQueuedAsyncQuestionAnswer(input, input.requestId);
        return { outcome: "accepted", requestId: input.requestId };
      }
      if (outcome.outcome === "rejected") {
        return { outcome: "rejected", error: nativeAgentSteerRejectionMessage(outcome) };
      }
      if (outcome.outcome === "unknown") {
        const ended = await this.releaseAbandonedSteer(
          resolved,
          key,
          pendingSteer,
          handOff ? candidate : undefined,
        );
        if (!ended) {
          return {
            outcome: "unknown",
            requestId: input.requestId,
            error: "The steering instruction is still being reconciled.",
          };
        }
        missed = ended;
      } else {
        missed = outcome.outcome === "mismatch" ? "mismatch" : "idle";
        missedOnDispatch = true;
      }
      if (handOff) replacement = candidate;
    }
    if (pendingSteer.onMissedTurn === "refuse") {
      return {
        outcome: "rejected",
        error: "The steering instruction missed its turn and was refused.",
      };
    }
    // Missed its turn. A steer taken from the queue was put back there, and
    // the queue sends it as the next turn: sending it here as well would
    // deliver it twice.
    if (pendingSteer.sourceQueue) {
      // Its own earlier failure would park it there again. The user asked for
      // it to run, so this is that head's retry, but only of that failure.
      if (failedSource) await this.host.storage.retryPromptQueueDispatch(queueKey, failedSource);
      return { outcome: "accepted", deliveredAs: "queued", requestId: input.requestId };
    }
    if (handOff && replacement) {
      return this.deliverHandedOffSteer(resolved, key, input.requestId, pendingSteer.text, {
        missed,
        replacement,
        byPerson: steerSentByPerson(pendingSteer),
      });
    }
    // Mail and pipeline steers carry no user mark. Proven absent, they are
    // not delivered; a turn that ended before they arrived still gets them.
    if (!missedOnDispatch) {
      return { outcome: "rejected", error: "The steering instruction was not delivered." };
    }
    let delivered: NativeAgentSessionActionOutcome;
    try {
      delivered = await this.deliverMissedSteer(
        resolved,
        pendingSteer.text,
        missed,
        steerSentByPerson(pendingSteer),
        pendingSteer.turnRequestId,
      );
    } catch (error) {
      // The steer is already settled. Report the refusal as this retry's
      // answer, so it is not mistaken for a response lost in transit.
      if (!(error instanceof MissedSteerRefusedError)) throw error;
      return {
        outcome: "rejected",
        error: `The steering instruction missed its turn and could not be sent as a new turn: ${error.message}`,
      };
    }
    if (delivered.outcome === "applied") {
      return {
        outcome: "accepted",
        requestId: delivered.requestId!,
        ...(delivered.deliveredAs ? { deliveredAs: delivered.deliveredAs } : {}),
      };
    }
    return {
      outcome: "unknown",
      requestId: delivered.requestId!,
      error: "The steering instruction was sent as a new turn and is still being reconciled.",
    };
  }

  /**
   * An explicit Retry of a steer the provider accepted and then lost track of:
   * its bridge restarted, and the conversation does not show the steer. The
   * journal answers `unknown` for good, so waiting for it would leave Retry
   * without effect. Once the turn it was for is over nothing can read it any
   * more, and the user has asked for it to be sent: a typed redirect is handed
   * to a new turn, a queued message returns to the queue. Answers how the turn
   * was missed, or undefined while that turn may still be running.
   */
  private async releaseAbandonedSteer(
    { provider, session }: ResolvedProjectionSession,
    key: string,
    steer: PersistedNativeAgentPendingSteer,
    replacementRequestId: string | undefined,
  ): Promise<"idle" | "mismatch" | undefined> {
    if (!steer.accepted) return undefined;
    const active = await provider.activeSteerRun?.(session.providerSessionId);
    const missed =
      active?.state === "idle"
        ? "idle"
        : active?.state === "running" && active.runId !== steer.expectedRunId
          ? "mismatch"
          : undefined;
    if (!missed) return undefined;
    if (replacementRequestId === undefined) {
      if (!(await this.host.storage.clearPendingNativeAgentSteer(key, steer.requestId)))
        throw new RecoverableDispatchChangedError();
      return missed;
    }
    const settled = await this.host.storage.handOffWithdrawnNativeAgentSteer(
      key,
      steer.requestId,
      replacementRequestId,
      () => Promise.resolve("absent" as const),
    );
    if (settled.status !== "handoff") throw new RecoverableDispatchChangedError();
    return missed;
  }

  /**
   * Send a handed-off steer's text as its replacement turn, then release the
   * steer. Anything that leaves the text neither journaled nor queued keeps the
   * steer parked, so the next Retry tries the same id again.
   */
  private async deliverHandedOffSteer(
    resolved: ResolvedProjectionSession,
    key: string,
    steerRequestId: string,
    text: string,
    handOff: { missed: "idle" | "mismatch"; replacement: string; byPerson: boolean },
  ): Promise<NativeAgentDispatchOutcome> {
    let delivered: NativeAgentSessionActionOutcome;
    try {
      delivered = await this.deliverMissedSteer(
        resolved,
        text,
        handOff.missed,
        handOff.byPerson,
        handOff.replacement,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        outcome: "rejected",
        error: `${reason} The steering instruction is kept: retry it or discard it.`,
      };
    }
    await this.host.storage.finishNativeAgentSteerHandoff(key, steerRequestId);
    if (delivered.outcome === "applied") {
      return {
        outcome: "accepted",
        requestId: handOff.replacement,
        ...(delivered.deliveredAs ? { deliveredAs: delivered.deliveredAs } : {}),
      };
    }
    return {
      outcome: "unknown",
      requestId: handOff.replacement,
      error: "The steering instruction was sent as a new turn and is still being reconciled.",
    };
  }

  /** The failure of the queue item a steer holds, when that item is the one that failed. */
  private async failedSteerSource(
    queueKey: string,
    requestId: string,
  ): Promise<{ requestId: string; messageFingerprint: string } | undefined> {
    const queue = await this.host.storage.getPromptQueue(queueKey).catch(() => null);
    const failure = queue?.dispatchError;
    if (
      !failure ||
      !queue.inFlight?.steer ||
      queue.inFlight.requestId !== requestId ||
      !promptQueueMessageMatches(queue.inFlight.message, failure)
    )
      return undefined;
    return { requestId: failure.requestId, messageFingerprint: failure.messageFingerprint };
  }

  private notifyQueue(queueKey: string): void {
    try {
      this.host.notifyPromptQueueChanged(queueKey);
    } catch {
      // The drainer's periodic sweep is the safety net for a missed wake-up.
    }
  }

  private async acknowledgeQueuedAsyncQuestionAnswer(
    input: NativeAgentProjectionInput,
    requestId: string,
  ): Promise<void> {
    if (!nativeAsyncQuestionItemId(requestId)) return;
    await this.host.storage.acknowledgePromptQueueDispatch(
      `${input.agent}\0${input.logicalSessionKey}`,
      requestId,
    );
  }

  async retryRecoverableDispatch(
    input: NativeAgentProjectionInput & { requestId: string },
  ): Promise<NativeAgentDispatchOutcome> {
    this.host.assertProjectionInput(input);
    if (!nonBlank(input.requestId)) {
      throw new Error("Recoverable native agent request ID must not be blank");
    }
    const key = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    const session = await this.host.storage.getNativeAgentSession(key);
    const pending = session?.pendingDispatch;
    const pendingSteer = session?.pendingSteer;
    if (!session || (!pending && !pendingSteer)) {
      return {
        outcome: "rejected",
        error: "There is no recoverable dispatch for this session",
        stale: true,
      };
    }
    if ((pending?.requestId ?? pendingSteer?.requestId) !== input.requestId) {
      return {
        outcome: "rejected",
        error: "The recoverable dispatch changed; refresh before retrying",
        stale: true,
      };
    }
    if (pendingSteer) return this.retryRecoverableSteer(input, key, pendingSteer);
    if (!pending) {
      return { outcome: "rejected", error: "There is no recoverable dispatch for this session" };
    }
    return this.dispatchIntentInternal(
      {
        environmentId: session.environmentId,
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
        origin: session.origin,
        interactionPolicy: session.interactionPolicy,
        prompt: pending.prompt,
        requestId: pending.requestId,
        images: pending.images,
        attachments: pending.attachments,
        schema: pending.schema,
        mode: pending.mode,
        ...(pending.preventPlanMode ? { preventPlanMode: true } : {}),
        ...(pending.userInteraction ? { queuedByPerson: true } : {}),
        fastMode: pending.fastMode,
        subAgent: pending.subAgent,
        executionAgent: pending.executionAgent,
        includeLocalSettings: pending.includeLocalSettings,
        promptSuggestions: pending.promptSuggestions,
        model: pending.model,
        reasoningEffort: pending.reasoningEffort,
        // The same resolved intent, never re-derived from the text: a retry of
        // a command must run that command or fail, not become a prompt.
        ...(pending.command ? { command: pending.command } : {}),
        // A reviewed prompt is still bound to the conversation, review
        // boundary and mode it was admitted under. The lease rechecks them.
        ...(pending.requireProviderSessionId
          ? { requireProviderSessionId: pending.requireProviderSessionId }
          : {}),
        ...(pending.requireSessionMode ? { requireSessionMode: pending.requireSessionMode } : {}),
        ...(pending.reviewedAfterRequestId !== undefined
          ? { reviewedAfterRequestId: pending.reviewedAfterRequestId }
          : {}),
      },
      true,
    );
  }

  /** One renderer request transfers a queue item into the backend-owned receipt. */
  async steerQueuedPrompt(
    input: NativeAgentProjectionInput & { messageId: string; interrupt?: boolean },
  ): Promise<NativeAgentSessionActionOutcome | null> {
    this.host.assertProjectionInput(input);
    if (!nonBlank(input.messageId)) throw new Error("Queued message ID must not be blank");
    const resolved = await this.host.resolveProjectionSession(input);
    if (!resolved) throw new Error("Native agent session was not found");
    const queueKey = `${input.agent}\0${input.logicalSessionKey}`;
    const queue = await this.host.storage.getPromptQueue(queueKey);
    if (queue?.inFlight?.steer) {
      await this.host.storage.recoverPromptQueueSteer(resolved.key, queue.inFlight.requestId);
      const latest = await this.host.storage.getNativeAgentSession(resolved.key);
      const item = queue.inFlight.message as { id?: string };
      if (
        item.id === input.messageId &&
        latest?.pendingSteer?.requestId === queue.inFlight.requestId
      ) {
        return { outcome: "unknown", requestId: queue.inFlight.requestId };
      }
      // A lost applied response can be replayed without another provider call.
      if (
        item.id === input.messageId &&
        latest?.dispatchedRequestIds?.includes(queue.inFlight.requestId)
      )
        return { outcome: "applied", requestId: queue.inFlight.requestId };
    }
    if (
      !resolved.provider.performSessionAction ||
      !resolved.provider.activeSteerRun ||
      !resolved.provider.steerSupported ||
      !resolved.provider.steerStatus ||
      !nativeCapabilities(input.agent).actions?.steer
    )
      throw new Error(`${input.agent} does not support reliable steering`);
    if (!(await resolved.provider.steerSupported(resolved.session.providerSessionId)))
      throw new Error(`${input.agent} bridge does not support reliable steering`);
    if (input.interrupt) await this.assertCanInterruptForSteer(input.agent, resolved);
    const active = await resolved.provider.activeSteerRun(resolved.session.providerSessionId);
    if (active.state === "idle") return { outcome: "idle" };
    if (active.state !== "running") throw new Error("The active turn is not ready to steer");
    const machineFilter = await this.homeMainMachineFilter(resolved.session.environmentId);
    const message = queue?.messages.find((item) => asRecord(item)?.id === input.messageId);
    const sent = queuedSentMessage(input.environmentId, message, this.host.now());
    const mergeNote = sent && (await this.sentMerges.note({ ...sent, earlier: true }, true));
    const pending = await this.host.storage.reservePromptQueueSteer(
      resolved.key,
      input.messageId,
      active.runId,
      {
        ...(machineFilter ? { machineFilter } : {}),
        interrupt: input.interrupt === true,
        ...(mergeNote
          ? { mergeNote: { textDigest: sentTextDigest(sent.text), note: mergeNote } }
          : {}),
      },
    );
    if (!pending) return null;
    const outcome = await this.dispatchPersistedSteer(
      resolved.provider,
      resolved.session.providerSessionId,
      resolved.key,
      pending,
    );
    this.host.projections.invalidateProjection(resolved.key);
    return outcome;
  }

  /**
   * "Interrupt and send" for a steer that is already waiting to be read. The
   * record stays on the waiting list whatever the bridge answers, and only the
   * watch takes it off, on the provider's own evidence: so a lost answer, a
   * restart or a second press sends nothing again. Null when it no longer waits.
   */
  async interruptWaitingSteer(
    input: NativeAgentProjectionInput & { requestId: string },
  ): Promise<NativeAgentSessionActionOutcome | null> {
    this.host.assertProjectionInput(input);
    const resolved = await this.host.resolveProjectionSession(input);
    if (!resolved) throw new Error("Native agent session was not found");
    const { key, provider } = resolved;
    const { interruptWaitingSteer } = await readSteerSupport(
      nativeCapabilities(input.agent),
      provider,
      resolved.session.providerSessionId,
    );
    if (!interruptWaitingSteer || !provider.interruptForWaitingSteer) {
      throw new Error(`${input.agent} cannot stop its current step for a waiting message`);
    }
    const outcome = await this.host.promptQueues.withSessionMutationFence(
      input,
      async () => {
        // Read under the fence: a steer ahead of this one may have settled it.
        const session = await this.host.storage.getNativeAgentSession(key);
        const waiting = session?.waitingSteers?.find(
          (steer) => steer.requestId === input.requestId,
        );
        if (!waiting) return null;
        if (waiting.unread) return { outcome: "idle" as const, requestId: input.requestId };
        return provider.interruptForWaitingSteer!(
          waiting.providerSessionId,
          waiting.requestId,
          waiting.expectedRunId,
        );
      },
      { steer: true },
    );
    this.host.wakeWaitingSteers(resolved.session);
    this.host.projections.invalidateProjection(key);
    return outcome;
  }

  /** "Interrupt and send" on a session that cannot do it is refused, never sent as a plain steer. */
  private async assertCanInterruptForSteer(
    agent: NativeAgentProjectionInput["agent"],
    resolved: { session: PersistedNativeAgentSession; provider: NativeAgentRuntimeProvider },
  ): Promise<void> {
    const support = await readSteerSupport(
      nativeCapabilities(agent),
      resolved.provider,
      resolved.session.providerSessionId,
    );
    if (!support.interruptAndSend) {
      throw new Error(`${agent} cannot stop its current step to read a message`);
    }
  }

  /**
   * The machine filter the home main conversation's running turn uses, or
   * undefined for any other conversation. Only an admitted user turn changes
   * it, so a queued message sent under another selection must not be steered
   * into this turn.
   */
  private async homeMainMachineFilter(
    environmentId: string,
  ): Promise<readonly string[] | undefined> {
    const coordinatorId = coordinatorIdFromRuntimeId(environmentId);
    const conversationId = coordinatorConversationIdFromRuntimeId(environmentId);
    if (!coordinatorId || !conversationId) return undefined;
    const workspace =
      await this.host.storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID);
    if (workspace?.id !== coordinatorId) return undefined;
    const conversation = workspace.conversations.find((entry) => entry.id === conversationId);
    if (conversation?.role !== "main") return undefined;
    return Array.isArray(conversation.homeMachineFilter) ? conversation.homeMachineFilter : [];
  }

  /**
   * The composer's `/steer`, the Agent Info steer box and the public CLI. A
   * steer that misses its turn starts a new turn or waits in the queue for the
   * next one (`missed-steer.ts`), unless the caller bound it to
   * one run and asked to be told instead (`onMissedTurn: "refuse"`).
   *
   * In a coordinator conversation the user's own steer can ask for a merge. It
   * is recorded first, for the turn it joins or the one it becomes.
   */
  async performProjectionSteer(
    input: NativeAgentProjectionInput,
    resolved: {
      key: string;
      session: PersistedNativeAgentSession;
      provider: NativeAgentRuntimeProvider;
    },
    action: Extract<NativeAgentSessionAction, { kind: "steer" }>,
  ): Promise<NativeAgentSessionActionOutcome> {
    const sentAt = this.host.now();
    const turnRequestId = action.turnRequestId;
    const steerRequestId = turnRequestId
      ? `steer:${createHash("sha256").update(turnRequestId).digest("hex")}`
      : randomUUID();
    if (turnRequestId) {
      const current = await this.host.storage.getNativeAgentSession(resolved.key);
      if (current?.dispatchedRequestIds?.includes(turnRequestId)) {
        return { outcome: "applied", deliveredAs: "new-turn", requestId: turnRequestId };
      }
      if (current?.dispatchedRequestIds?.includes(steerRequestId))
        return { outcome: "applied", requestId: steerRequestId };
      if (current?.pendingDispatch?.requestId === turnRequestId)
        return { outcome: "unknown", requestId: turnRequestId };
      const queue = await this.host.storage.getPromptQueue(
        `${input.agent}\0${input.logicalSessionKey}`,
      );
      if (
        queue?.messages.some((message) => asRecord(message)?.id === turnRequestId) ||
        queue?.inFlight?.requestId === turnRequestId
      ) {
        return { outcome: "applied", deliveredAs: "queued", requestId: turnRequestId };
      }
    }
    const missedTurnId = turnRequestId ?? randomUUID();
    const mergeNote =
      action.automated === true
        ? undefined
        : await this.sentMerges.note(
            {
              environmentId: input.environmentId,
              requestIds: [steerRequestId, missedTurnId],
              text: action.text,
              attachments: false,
              sentAt,
            },
            true,
          );
    const outcome = await this.steerProjectionOnce(
      input,
      resolved,
      // A parked steer names the turn its record is also for.
      mergeNote ? { ...action, turnRequestId: missedTurnId } : action,
      steerRequestId,
      { origin: "user", ...(mergeNote ? { mergeNote } : {}) },
    );
    if (
      (outcome.outcome !== "idle" && outcome.outcome !== "mismatch") ||
      action.onMissedTurn === "refuse"
    ) {
      return outcome;
    }
    return this.deliverMissedSteer(
      resolved,
      action.text.trim(),
      outcome.outcome,
      action.automated !== true,
      missedTurnId,
    );
  }

  private deliverMissedSteer(
    resolved: { key: string; session: PersistedNativeAgentSession },
    text: string,
    missed: "idle" | "mismatch",
    byPerson: boolean,
    requestId: string = randomUUID(),
  ): Promise<NativeAgentSessionActionOutcome> {
    return deliverMissedSteer(
      {
        storage: this.host.storage,
        dispatchIntent: (dispatch, prepare) =>
          this.dispatchIntentInternal(dispatch, false, prepare),
        notifyPromptQueueChanged: (queueKey) => this.host.notifyPromptQueueChanged(queueKey),
      },
      { session: resolved.session, key: resolved.key, text, missed, byPerson, requestId },
    );
  }

  private async steerProjectionOnce(
    input: NativeAgentProjectionInput,
    resolved: {
      key: string;
      session: PersistedNativeAgentSession;
      provider: NativeAgentRuntimeProvider;
    },
    action: Extract<NativeAgentSessionAction, { kind: "steer" }>,
    requestId: string = randomUUID(),
    sender: { origin?: "user"; mergeNote?: string } = {},
    stillEligible?: () => boolean,
  ): Promise<NativeAgentSessionActionOutcome> {
    const text = action.text.trim();
    if (!text) throw new Error("Steering text must not be blank");
    if (Buffer.byteLength(text, "utf8") > 64 * 1024) {
      throw new Error("Steering text exceeds the 64 KB limit");
    }
    if (
      !resolved.provider.activeSteerRun ||
      !resolved.provider.steerSupported ||
      !resolved.provider.steerStatus
    ) {
      throw new Error(`${input.agent} does not support reliable steering`);
    }
    if (resolved.session.pendingDispatch) {
      throw new PendingNativeAgentDispatchError(resolved.session.pendingDispatch.requestId);
    }
    if (resolved.session.pendingSteer) {
      if (resolved.session.pendingSteer.requestId !== requestId)
        throw new Error(PARKED_DISPATCH_CONFLICT_MESSAGE);
      this.host.promptQueues.scheduleAmbiguousSteerSettle(
        input,
        resolved.key,
        resolved.session.pendingSteer.requestId,
        resolved.provider,
      );
      return { outcome: "unknown", requestId: resolved.session.pendingSteer.requestId };
    }

    if (!(await resolved.provider.steerSupported(resolved.session.providerSessionId))) {
      throw new Error(`${input.agent} bridge does not support reliable steering`);
    }
    if (action.interrupt) await this.assertCanInterruptForSteer(input.agent, resolved);
    const active = await resolved.provider.activeSteerRun(resolved.session.providerSessionId);
    if (active.state === "unsupported") {
      throw new Error(`${input.agent} does not support reliable steering`);
    }
    if (active.state === "idle") return { outcome: "idle" };
    if (active.state === "unknown") {
      throw new Error(`${input.agent} active turn is not ready to steer`);
    }
    // Bound to the run the caller saw: a different run is a missed turn, so a
    // steer written for a turn that has ended never joins the next (to-do 8107 (retired)).
    if (action.expectedRunId !== undefined && action.expectedRunId !== active.runId) {
      return { outcome: "mismatch" };
    }

    const pending: PersistedNativeAgentPendingSteer = {
      requestId,
      text,
      inputDigest: createHash("sha256").update(text).digest("hex"),
      expectedRunId: active.runId,
      ...(action.onMissedTurn ? { onMissedTurn: action.onMissedTurn } : {}),
      ...(action.turnRequestId ? { turnRequestId: action.turnRequestId } : {}),
      ...sender,
      ...(action.automated ? { automated: true as const } : {}),
      ...(action.interrupt ? { interrupt: true as const } : {}),
      state: "prepared",
      createdAt: new Date().toISOString(),
    };
    const outcome = await this.dispatchPersistedSteer(
      resolved.provider,
      resolved.session.providerSessionId,
      resolved.key,
      pending,
      { stillEligible },
    );
    this.host.projections.invalidateProjection(resolved.key);
    return outcome;
  }

  async dispatchQueuedAsyncQuestionAnswer(
    input: NativeAgentProjectionInput,
    resolved: {
      key: string;
      session: PersistedNativeAgentSession;
      provider: NativeAgentRuntimeProvider;
    },
    text: string,
    requestId: string,
    stillEligible?: () => boolean,
  ): Promise<NativeAgentSessionActionOutcome> {
    if (!nativeAsyncQuestionItemId(requestId)) {
      throw new Error("Queued response is not an asynchronous-question answer");
    }
    // The queue owns this answer: a miss leaves it queued, never a second copy.
    // `stillEligible` is the queue's live draft check, asked again under the
    // session lease just before the provider call (`dispatchNativeAgentSteerOnce`).
    return this.steerProjectionOnce(
      input,
      resolved,
      { kind: "steer", text },
      requestId,
      {},
      stillEligible,
    );
  }

  async dispatchPersistedSteer(
    provider: NativeAgentRuntimeProvider,
    providerSessionId: string,
    key: string,
    pending: PersistedNativeAgentPendingSteer,
    options: { stillEligible?: () => boolean; requirePending?: boolean; handOffMiss?: string } = {},
  ): Promise<NativeAgentSessionActionOutcome> {
    if (!provider.performSessionAction) {
      throw new Error(`${provider.agent} does not support steer`);
    }
    try {
      const session = await this.host.storage.getNativeAgentSession(key);
      if (!session || session.providerSessionId !== providerSessionId) {
        await this.host.storage.clearPendingNativeAgentSteer(key, pending.requestId);
        return { outcome: "mismatch" };
      }
      const input = {
        environmentId: session.environmentId,
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
      };
      const send = () =>
        this.host.storage.dispatchNativeAgentSteerOnce(
          key,
          pending,
          async (live) => {
            const undoJoin = pending.mergeNote
              ? await this.sentMerges.join(live, pending)
              : undefined;
            const sent = await provider.performSessionAction!(providerSessionId, {
              kind: "steer",
              text: pending.mergeNote ? besideSteer(pending.mergeNote, pending.text) : pending.text,
              requestId: pending.requestId,
              expectedRunId: pending.expectedRunId,
              ...(pending.origin ? { origin: pending.origin } : {}),
              ...(pending.interrupt ? { interrupt: true as const } : {}),
            });
            // Uncertain, it may be in the turn: it stays tied to that one alone.
            if (sent.outcome !== "applied" && sent.outcome !== "unknown") await undoJoin?.();
            return sent;
          },
          options,
        );
      // A state read that starts before this steer must still see it when it
      // hands off its identity write (`progressive-session-state.ts`).
      const outcome = options.requirePending
        ? await this.host.promptQueues.withSessionMutationFence(input, send, { steer: true })
        : await this.host.promptQueues.withSteerSend(input, pending.requestId, send);
      if (outcome.outcome === "applied" && outcome.reading === "waiting") {
        this.host.wakeWaitingSteers(session);
      }
      return outcome;
    } catch (error) {
      if (
        error instanceof PendingNativeAgentDispatchError ||
        error instanceof PendingNativeAgentSteerError
      ) {
        throw new Error(PARKED_DISPATCH_CONFLICT_MESSAGE);
      }
      throw error;
    }
  }

  /**
   * Attribute this conversation's artifact tool calls to the turn being
   * dispatched and, when the provider's Orkestrator connection is
   * environment-wide (no per-tab credential), mint the turn's artifact-only
   * grant. Best-effort: artifact bookkeeping never blocks a prompt.
   */
  private beginArtifactTurn(
    durable: PersistedNativeAgentSession,
    requestId: string,
  ): string | undefined {
    if (durable.owner?.kind !== "environment") return undefined;
    return beginArtifactDispatchTurn(this.host.options.artifactDispatch, {
      environmentId: durable.environmentId,
      projectId: durable.owner.projectId,
      conversationKey: durable.logicalSessionKey,
      turnId: requestId,
      providerSessionId: durable.providerSessionId,
      needsGrant: nativeAgentCapabilities(durable.agent).agentTools !== true,
    });
  }

  async dispatchPrompt(
    input: DispatchNativeAgentPromptInput,
  ): Promise<PersistedNativeAgentSession> {
    return this.dispatchPromptInternal(input);
  }

  async dispatchPromptInternal(
    input: DispatchNativeAgentPromptInput,
    prepare?: (
      session: PersistedNativeAgentSession,
      provider: NativeAgentRuntimeProvider,
    ) => Promise<PromptDispatchPreparation>,
    persistAmbiguousDispatch = false,
    mailInject = false,
    recovery = false,
  ): Promise<PersistedNativeAgentSession> {
    // Admission comes first: a refused prompt reads and changes nothing.
    const releaseBridge = this.host.beginBridgeWork(input);
    let releaseAgentWork: (() => void) | undefined;
    try {
      releaseAgentWork = this.host.environmentFence.beginAgentWork(input.environmentId);
      const submittedAt = this.host.now();
      // A restart that begins after admission retires this generation: the
      // prompt must not wait it out and reach the replacement on its own.
      const runtimeGeneration = this.runtimeGeneration(input.environmentId);
      return await this.host.promptQueues.withSessionMutationFence(input, () =>
        this.dispatchAdmittedPrompt(
          input,
          prepare,
          persistAmbiguousDispatch,
          mailInject,
          recovery,
          runtimeGeneration,
          submittedAt,
        ),
      );
    } finally {
      releaseAgentWork?.();
      releaseBridge();
    }
  }

  private runtimeGeneration(environmentId: string): number {
    return this.host.environmentFence.runtimeGeneration?.(environmentId) ?? 0;
  }

  /** A restart since admission means the prompt was not sent, and must not be. */
  private assertRuntimeGeneration(environmentId: string, generation: number): void {
    if (this.runtimeGeneration(environmentId) !== generation)
      throw new PromptRejectedError(
        "The agent backend restarted before this prompt was sent. The prompt was not sent; send it again.",
      );
  }

  private async dispatchAdmittedPrompt(
    input: DispatchNativeAgentPromptInput,
    prepare:
      | ((
          session: PersistedNativeAgentSession,
          provider: NativeAgentRuntimeProvider,
        ) => Promise<PromptDispatchPreparation>)
      | undefined,
    persistAmbiguousDispatch: boolean,
    mailInject: boolean,
    recovery = false,
    runtimeGeneration = this.runtimeGeneration(input.environmentId),
    /** Before any wait: “Merge them all” covers what the user had been told by then. */
    submittedAt = this.host.now(),
  ): Promise<PersistedNativeAgentSession> {
    const queuedText = input.prompt;
    // Older sign-in holds may contain a brief carrier surrounded by the
    // handoff and interaction frames from the original provider prompt.
    const goalRequestId = input.signInResendOf ?? input.requestId;
    const goalText =
      input.signInResendOf && goalRequestId.startsWith("goal:")
        ? Array.from(
            queuedText.matchAll(/<orkestrator-goal version="1">[\s\S]*?<\/orkestrator-goal>/g),
          )
            .map(([frame]) => frame)
            .find((frame) => queuedGoalCarrier(frame, goalRequestId))
        : queuedText;
    const goalCarrier =
      recovery || goalText === undefined ? undefined : queuedGoalCarrier(goalText, goalRequestId);
    input = await this.host.trustedSessionInput(input, !mailInject && !recovery);
    const userPrompt =
      input.owner?.kind === "coordinator" ? stripCoordinatorContext(input.prompt) : "";
    const coordinatorContextRevision =
      input.owner?.kind === "coordinator"
        ? Number(input.prompt.match(/Repository context revision: (\d+)/)?.[1] ?? Number.NaN)
        : Number.NaN;
    const home =
      input.owner?.kind === "coordinator"
        ? null
        : await this.host.storage.getEnvironment(input.environmentId);
    const checkoutProjectId =
      input.owner?.kind === "coordinator"
        ? input.owner.projectId
        : isProjectHomeEnvironment(home)
          ? home!.projectId
          : undefined;
    const releaseCoordinatorTurn =
      checkoutProjectId && checkoutProjectId !== ORKESTRATOR_WORKSPACE_ID
        ? await this.host.options.beginCoordinatorTurn?.(checkoutProjectId)
        : undefined;
    try {
      if (isProjectHomeEnvironment(home))
        await reconcileProjectHomeEnvironment(home!, this.host.storage);
      this.host.assertAcceptingWork();
      // A rebuild or reset of this environment's runtime is in progress.
      this.host.environmentFence.assertAcceptsAgentWork(input.environmentId);
      this.assertRuntimeGeneration(input.environmentId, runtimeGeneration);
      if (hasPendingTabTeardown(home, input.logicalSessionKey))
        throw new PromptRejectedError(
          "This tab has pending teardown; finish closing it before sending more work",
        );
      const hasAttachments =
        (input.images?.length ?? 0) > 0 || (input.attachments?.length ?? 0) > 0;
      if ((!nonBlank(input.prompt) && !hasAttachments) || !nonBlank(input.requestId)) {
        throw new Error("Native agent prompt or attachment and request ID must not be blank");
      }
      const failureRetry =
        input.failureSessionId !== undefined ||
        input.requestId.startsWith(PROVIDER_FAILURE_RETRY_ID_PREFIX);
      if (failureRetry) input = { ...input, allowProviderCommands: false };
      const session: EnsuredNativeAgentSession = await this.host.ensureSession(input);
      const provider = await this.host.provider(input);
      // Whether this turn may still grant a merge is checked again at admission.
      const mergeTurn = {
        userInteraction: input.userInteraction === true || input.ownWords === true,
        mailInject,
        recovery,
        signInResend: Boolean(input.signInResendOf),
        failureRetry,
      };
      const directMerge = input.ownWords
        ? undefined
        : this.directMerges.get(`${input.environmentId}\0${input.requestId}`);
      const firstRead = directMerge?.sent;
      const mergeRequest =
        input.owner?.kind === "coordinator" &&
        input.owner.projectId !== ORKESTRATOR_WORKSPACE_ID &&
        input.prompt.startsWith(COORDINATOR_CONTEXT_OPEN_TAG)
          ? await turnMergeRequest(
              {
                storage: this.host.storage,
                readTarget: this.host.options.readMergeTarget,
                now: this.host.now(),
              },
              {
                projectId: input.owner.projectId,
                runtimeId: input.environmentId,
                prompt: userPrompt,
                attachments: hasAttachments,
                submittedAt,
                ...(input.ownWords
                  ? {
                      sentAnswer: (epoch) =>
                        this.sentMerges.answerFor(
                          input.environmentId,
                          input.requestId,
                          userPrompt,
                          epoch,
                        ),
                    }
                  : firstRead
                    ? {
                        // A second attempt of one send covers what the first did.
                        sentAnswer: async (epoch) =>
                          epoch === firstRead.epoch
                            ? firstRead.answer
                            : nothingPermitted(MERGE_SETTING_CHANGED),
                      }
                    : {}),
                onRead: (sent) => {
                  if (directMerge && directMerge.sent === undefined) directMerge.sent = sent;
                },
                mayGrant:
                  firstRead !== null &&
                  turnMayRequestMerge({
                    ...mergeTurn,
                    pendingDispatch: Boolean(session.pendingDispatch),
                  }),
              },
            )
          : null;
      if (mergeRequest)
        input = { ...input, prompt: inCoordinatorContext(mergeRequest.note)(input.prompt) };
      // Codex holds effort on the session. Do not journal or replay a stale
      // Persistent preference that the effective model did not accept.
      if (input.agent === "codex" && input.reasoningEffort === "persistent") {
        // An effort-only update keeps the session's model, so it is not a switch.
        const update = sessionHeldDispatchModelUpdate(input, session);
        const switchTo =
          update?.modelId && update.modelId !== session.controls?.modelId
            ? update.modelId
            : undefined;
        const reasoningEffort = switchTo
          ? await resolveLaunchEffort(
              input.agent,
              input.reasoningEffort,
              switchTo,
              loginScopedModelCatalog(provider, () =>
                this.host.catalogs.refreshModels(input.environmentId),
              ),
            )
          : await sessionHeldReasoningEffort(provider, session);
        input = { ...input, reasoningEffort };
      }
      // Freeze the effective inherited choice before preparing and journaling
      // dispatch. Retries replay this concrete model, never a stale default.
      if (input.modelSource === "default" || !input.model) {
        input = {
          ...input,
          model: session.controls?.modelId ?? input.model,
          reasoningEffort: input.reasoningEffort ?? session.controls?.reasoningId,
        };
      } else if (session.modelSubstitution?.requestedModelId === input.model) {
        // The session this dispatch created replaced the model it named (a
        // new OpenCode session); send the model the session runs on.
        input = { ...input, model: session.modelSubstitution.modelId };
      }
      provider.registerSession?.(session.providerSessionId, {
        origin: session.origin,
        interactionPolicy: session.interactionPolicy,
        phase: input.phase,
      });
      /*
       * Decide what this submission executes before anything is journaled or
       * attached. A command that no longer exists, changed, or cannot accept
       * this input is refused here with the draft intact; it is never sent as
       * ordinary text instead.
       */
      const planned = await this.planDispatchCommand(input, session, provider);
      if (planned.kind === "rejected") throw new PromptRejectedError(planned.message);
      // A "Continue in…" handoff travels with whatever reaches this tab first.
      const pendingHandoff = recovery
        ? undefined
        : await this.host.handoffs.pending(session, provider);
      const handoffRefusal = pendingHandoff && pendingHandoffCommandRefusal(planned);
      if (handoffRefusal) throw new PromptRejectedError(handoffRefusal);
      /*
       * `/subork` is an ordinary turn from here on: the carrier asks the agent to
       * call `ask_agents`, and a retry resends that literal text.
       */
      const commandPlan: Exclude<CommandDispatchPlan, { kind: "rejected" | "subork" }> =
        planned.kind === "subork"
          ? {
              kind: "prompt",
              allowProviderCommands: false,
              persistedIntent: { kind: "literal" },
              commandName: planned.commandName,
            }
          : planned;
      if (planned.kind === "subork") {
        // Environment tabs and coordinator conversations (whose key is a tab key
        // on their runtime id) each have `ask_agents` and a mailbox the answers
        // wake. A session Orkestrator runs itself (a pipeline worker, a reviewer,
        // a subork) has neither, so the request would only fail inside the turn.
        if (
          !session.logicalSessionKey.startsWith(`env-${session.environmentId}:`) &&
          session.owner?.kind !== "coordinator"
        ) {
          throw new PromptRejectedError(
            "/subork works in agent tabs and coordinator conversations. This session is run by Orkestrator itself (a pipeline, review or subork), which has no mailbox for the answers to wake.",
          );
        }
        input = { ...input, prompt: renderSuborkRequestCarrier(planned.request) };
      }
      if (commandPlan.kind === "goal") {
        // A queued /goal yields to a draft the person returned to while the
        // command resolved: asked last, just before the goal changes.
        if (prepare) {
          const preparation = await prepare(session, provider);
          if (!preparation.dispatch || preparation.stillEligible?.() === false) return session;
        }
        try {
          await this.host.goals.command(session, commandPlan.arguments, {
            busy: this.host.sessionTurnIsBusy(input),
          });
        } catch (error) {
          if (error instanceof GoalCommandError) throw new PromptRejectedError(error.message);
          throw error;
        }
        return session;
      }
      /*
       * Commands the user ran with `!` since the agent's last turn start this
       * prompt, after any coordinator block (which display strips first). Only
       * ordinary text: a provider command parses the prompt's start. Marked
       * delivered only once this prompt is dispatched, so a refused send
       * offers them again; an ambiguous one replays this exact prompt.
       */
      let userCommandTab = session.logicalSessionKey.startsWith(`env-${input.environmentId}:`)
        ? session.logicalSessionKey.slice(`env-${input.environmentId}:`.length)
        : "";
      if (!userCommandTab && session.owner?.kind === "coordinator") {
        const workspace = await this.host.storage.coordinators.getCoordinatorWorkspaceById(
          session.owner.coordinatorId,
        );
        userCommandTab =
          workspace?.conversations.find(
            (conversation) => conversation.logicalSessionKey === session.logicalSessionKey,
          )?.tabId ?? "";
      }
      const userCommands =
        commandPlan.kind !== "session-action" &&
        !commandPlan.command &&
        userCommandTab &&
        !leadingUserCommandContext(input.prompt)
          ? this.host.options.userCommandContext?.take(input.environmentId, userCommandTab)
          : undefined;
      if (commandPlan.kind === "session-action") {
        let preparation: PromptDispatchPreparation = { dispatch: true };
        const result = await this.host.storage.dispatchNativeAgentPromptOnce(
          session.key,
          input.requestId,
          async (durable) => {
            if (!preparation.dispatch) return { dispatched: false as const };
            try {
              await this.performCommandSessionAction(
                input,
                durable,
                provider,
                commandPlan,
                preparation.stillEligible,
              );
            } catch (error) {
              if (error instanceof DispatchNoLongerEligible) return { dispatched: false as const };
              throw error;
            }
          },
          undefined,
          async (durable) => {
            // A queued /compact yields to a draft the person returned to; the
            // last check sits after the status read, before the provider acts.
            if (prepare) preparation = await prepare(durable, provider);
            return preparation.dispatch ? undefined : "withheld";
          },
        );
        return result.session;
      }
      input = withPlanModeGuard(input, {
        environment: home,
        lastTurn: session.lastDispatchedTurn,
        failureRetry,
        commandName: commandPlan.allowProviderCommands ? commandPlan.commandName : undefined,
      });
      /*
       * Attach the provider before the at-most-once window opens.
       *
       * A cold agent process is the single most expensive thing the dispatch
       * request can be waiting on, and it used to run entirely inside the window
       * where a lost acknowledgement becomes an ambiguous dispatch the user has
       * to resolve by hand. Out here it is just a slow request that either works
       * or fails cleanly, and it is also outside the native-agent session
       * mutation queue, so one cold start no longer serializes every other
       * session's dispatch behind it.
       *
       * Best-effort by contract: the prompt request performs the same work, so a
       * failure here is left for it to report authoritatively rather than
       * pre-empting it with a second, less specific error.
       */
      /*
       * Resolve the tab-scoped MCP credential once, before the warm-up attach.
       *
       * The bridge rebuilds its SDK session when the credential it was attached
       * with differs from the one on the prompt, so handing the attach the same
       * connection the prompt will send keeps a restarted session from paying a
       * second cold start. A resolution failure is swallowed here: the prompt
       * path resolves it authoritatively inside the dispatch window.
       */
      const resolveAgentMcp = async (
        durable: PersistedNativeAgentSession,
      ): Promise<ProviderSendOptions["agentMcp"]> => {
        if (
          !sessionTakesAgentTools(durable.agent) ||
          durable.owner?.kind !== "environment" ||
          !this.host.options.resolveAgentToolConnection
        ) {
          return undefined;
        }
        const prefix = `env-${durable.environmentId}:`;
        const tabId = durable.logicalSessionKey.startsWith(prefix)
          ? durable.logicalSessionKey.slice(prefix.length)
          : "";
        const environment = tabId
          ? await this.host.storage.getEnvironment(durable.environmentId)
          : null;
        if (!environment) return undefined;
        return this.host.options.resolveAgentToolConnection(
          durable.environmentId,
          durable.owner.projectId,
          tabId,
          environment.environmentType === "local" ? "host" : "container",
          durable.providerSessionId,
        );
      };
      let dispatchAgentMcp: ProviderSendOptions["agentMcp"];
      let dispatchAgentMcpResolved = false;
      try {
        dispatchAgentMcp = await resolveAgentMcp(session);
        dispatchAgentMcpResolved = true;
      } catch {
        // Best-effort; the prompt request resolves it authoritatively below.
      }
      // What the session's launch delivered to it alone, before the at-most-once window.
      let capabilityPlugins: CapabilitySessionPlugin[] = [];
      if (
        takesCapabilitySessionPlugins(session.agent) &&
        this.host.options.capabilitySessionPlugins
      ) {
        try {
          capabilityPlugins = await this.host.options.capabilitySessionPlugins(
            session.logicalSessionKey,
            input.environmentId,
            session.agent,
          );
        } catch (error) {
          log.warn("dispatch.capability-plugins-failed", {
            agent: input.agent,
            error: formatLogError(error, { message: false }),
          });
          throw new PromptRejectedError(
            "This session's capabilities could not be prepared for this turn. Start a new session, or check the package in Capabilities.",
          );
        }
      }
      // A person typing into a tab attached to a pipeline's packaged reviewer
      // continues that review: it stays read-only, as every pipeline-owned
      // turn of the session is, and never becomes an interactive plan turn.
      const reviewTurn = await pipelineReviewTurn(session, (pipelineId) =>
        this.host.storage.getBuildPipeline(pipelineId),
      );
      await provider
        .prepareDispatch?.(session.providerSessionId, {
          agentMcp: dispatchAgentMcp,
          ...(reviewTurn ? { readOnly: true } : {}),
          ...(session.agent === "pi" && capabilityPlugins.length ? { capabilityPlugins } : {}),
        })
        .catch((error: unknown) => {
          log.warn("dispatch.attach-failed", { agent: input.agent, error: formatLogError(error) });
        });
      // Decided before the send (the transcript must still be empty), committed
      // only once the prompt is dispatched: a send withdrawn for a focused
      // draft can be cancelled, and must not leave its text as the name.
      const firstPromptName = await this.environmentFirstPromptName(input, session, provider);
      const commandContextBlock = userCommands?.block || leadingUserCommandContext(input.prompt);
      if (commandContextBlock) {
        input = { ...input, prompt: insertUserCommandContext(input.prompt, commandContextBlock) };
      }
      // Before the journal, so a replay of this request resends the same text.
      const notes: ProjectNotesPlan = await planProjectNotes(this.host.storage, {
        input,
        session,
        provider,
        environment: home,
        command:
          commandPlan.command !== undefined ||
          (commandPlan.allowProviderCommands && commandPlan.commandName !== undefined),
        goalCarrier: goalCarrier !== undefined,
        recovery,
      });
      if (notes.place) input = { ...input, prompt: notes.place(input.prompt) };
      /*
       * Validate liveness before opening the durable dispatch window, but do not
       * keep the global environments.json mutation lock across provider I/O.
       * The native-agent session lock below is the at-most-once fence; holding an
       * unrelated global lock here only stalls activity and deletion bookkeeping
       * for every environment while a provider is slow.
       *
       * Deletion may begin after this check, and physical teardown — the
       * container, the worktree — is no longer ordered behind this send at all.
       * That is the accepted trade: a send racing a teardown fails, and the user
       * asked for the environment to go away. What *is* still ordered is the part
       * that matters for at-most-once: an accepted request is confirmed
       * atomically under the native-agent lock, and deletion's session cleanup
       * queues behind that same lock, so it cannot remove the record mid-dispatch
       * and leave a confirmed turn unattributed.
       */
      const dispatchEnvironment = await this.host.assertEnvironmentLive(input.environmentId);
      this.host.providerRegistry.beginDispatch(provider);
      const releaseCapabilityTurn =
        dispatchEnvironment?.environmentType === "containerized"
          ? undefined
          : await beginCapabilityTurn(input.agent);
      try {
        let preparation: PromptDispatchPreparation = { dispatch: true };
        let userInteractionAt: string | undefined;
        // Set when `stillEligible` withdrew the send before the provider call.
        let withdrawn = false;
        // What admission wrote to a coordinator conversation, and what it
        // replaced, so a proven pre-send withdrawal can put it back.
        let coordinatorTurnWrite: CoordinatorTurnWrite | undefined;
        // The user can clear the standing instruction while this prompt is
        // prepared: admission reads it again, and the send says what it found.
        const standing = coordinatorStandingContext(input);
        let standingNotice = standing?.notice ?? null;
        /** The ended instruction whose end the sent prompt carried. */
        let toldStandingEnd: string | undefined;
        const result = await this.host.storage.dispatchNativeAgentPromptOnce(
          session.key,
          input.requestId,
          async (durable, sending) => {
            if (!preparation.dispatch) {
              return {
                dispatched: false as const,
                ...(preparation.notice ? { incompleteTurnNotice: preparation.notice } : {}),
              };
            }
            // Reuse the credential resolved for the warm-up attach when it
            // succeeded; otherwise resolve it here, inside the at-most-once
            // window, which is the authoritative path.
            const agentMcp = dispatchAgentMcpResolved
              ? dispatchAgentMcp
              : await resolveAgentMcp(durable);
            const tabMail = await this.host.tabMailFor(durable);
            /*
             * Fence every observation read that started before this point, or
             * runs while the send is in flight: its idle is the provider's
             * answer from before this turn and must never be applied after the
             * `working` recorded below (it would end a turn that just began).
             */
            const reviewOptions =
              reviewTurn?.providerSessionId === durable.providerSessionId ? reviewTurn : undefined;
            // Change tracking captures the turn's start before the provider can write.
            const settleChangeTurn = await beginChangeTrackingTurn(
              this.host.options.changeTracking?.(),
              durable,
              input.requestId,
            );
            const artifactGrant = this.beginArtifactTurn(durable, input.requestId);
            const groupKey = nativeAgentObservationGroupKey(durable.environmentId, durable.agent);
            const releaseDispatchFence = this.host.observations.beginDispatch(
              durable.key,
              groupKey,
            );
            let opening: Environment["openingInteraction"];
            try {
              opening =
                home?.interactionMode && !mailInject
                  ? await this.claimOpeningInteraction(input, durable)
                  : undefined;
              if (opening && commandPlan.commandName && commandPlan.allowProviderCommands) {
                throw new PromptRejectedError(
                  "Start with a regular prompt to apply the environment’s interaction mode, then run the provider command.",
                );
              }
              // A prompt replaced during preparation (a startup with files)
              // was built from the text without the notes.
              const preparedText = withStandingNotice(
                preparation.prompt === undefined
                  ? input.prompt
                  : (notes.place?.(preparation.prompt) ?? preparation.prompt),
                standing,
                standing?.notice ?? null,
                standingNotice,
              );
              let carrier: ReturnType<typeof prepareGoalCarrier> | undefined;
              if (goalCarrier && goalText !== undefined && preparedText.endsWith(queuedText)) {
                try {
                  carrier = prepareGoalCarrier(durable, goalCarrier);
                } catch (error) {
                  if (error instanceof GoalCommandError)
                    throw new PromptRejectedError(error.message);
                  throw error;
                }
              }
              const restoredGoalText = carrier?.text;
              const dispatchText =
                restoredGoalText && goalText !== undefined
                  ? preparedText.slice(0, -queuedText.length) +
                    queuedText.replace(goalText, () => restoredGoalText)
                  : preparedText;
              // The journal is re-read under this lease, so a delivery another
              // request settled while this one waited is not sent again.
              const outgoing = promptWithPendingAgentHandoff(
                coordinatorPromptWithAttachmentPaths(
                  insertUserCommandContext(dispatchText, commandContextBlock),
                  durable.environmentId,
                  commandPlan.command ? undefined : input.attachments,
                ),
                pendingHandoff,
                durable,
              );
              const providerPrompt = withEnvironmentInteraction(
                outgoing.prompt,
                opening?.mode,
                hasAttachments,
              );
              // Nothing below awaits before the send, so this answer holds
              // for the prompt the provider receives.
              if (preparation.dispatch && preparation.stillEligible?.() === false) {
                throw new DispatchNoLongerEligible();
              }
              // Rechecked here, after every await: nothing was sent yet.
              this.assertRuntimeGeneration(durable.environmentId, runtimeGeneration);
              const executionAgent =
                preparation.executionAgent ??
                input.executionAgent ??
                (input.mode === undefined
                  ? (durable.controls?.executionProfileId ?? undefined)
                  : undefined);
              const mode = reviewOptions
                ? reviewOptions.mode
                : turnExecutionMode(
                    input,
                    durable.controls?.mode,
                    goalRequestId.startsWith("goal:"),
                  );
              const turnAgent = executionAgent ?? input.subAgent;
              const limits = {
                ...(mode ? { mode } : {}),
                ...(turnAgent ? { executionAgent: turnAgent } : {}),
              };
              sending(limits);
              await provider.send(durable.providerSessionId, providerPrompt, {
                requestId: input.requestId,
                ...(notes.projectId ? { notesProjectId: notes.projectId } : {}),
                // Set only by the coordinator trust boundary (network-bytes 3007).
                ...(input.owner?.kind === "coordinator" && input.coordinatorInstructions
                  ? { coordinatorInstructions: input.coordinatorInstructions }
                  : {}),
                // Only a person typing into the composer can mean "run this
                // command"; workflow-authored prompts are literal text. The plan
                // above already applied that default and resolved any command.
                allowProviderCommands: commandPlan.allowProviderCommands,
                ...(commandPlan.command ? { command: commandPlan.command } : {}),
                images: input.images,
                attachments: input.attachments,
                schema: input.schema,
                // Resolve inheritance under the session lease: Claude's
                // permission payload treats an omitted mode as Build.
                mode,
                // Decided by `withPlanModeGuard`. A person's own turn in a tab
                // they set to Plan still plans: the provider body drops the
                // guard when `mode` is `plan`.
                ...(input.preventPlanMode ? { preventPlanMode: true } : {}),
                ...(reviewOptions
                  ? {
                      readOnly: true,
                      ...(reviewOptions.reviewShellPolicy
                        ? { reviewShellPolicy: reviewOptions.reviewShellPolicy }
                        : {}),
                    }
                  : {}),
                fastMode: input.fastMode,
                subAgent: input.subAgent,
                executionAgent,
                includeLocalSettings: input.includeLocalSettings,
                promptSuggestions: input.promptSuggestions,
                model: preparation.model ?? input.model,
                effort:
                  durable.agent === "claude"
                    ? claudeReasoningSelection(
                        preparation.effort ??
                          input.reasoningEffort ??
                          durable.controls?.reasoningId,
                        durable.controls?.parameterValues,
                      )
                    : (preparation.effort ?? input.reasoningEffort),
                parameterValues: durable.controls?.parameterValues,
                persistDefaults: durable.controls?.persistDefaults,
                approvalMode:
                  bugReportIdFromRuntimeId(durable.environmentId) &&
                  (durable.agent === "claude" || durable.agent === "codex")
                    ? (validBugReportApprovalMode(
                        durable.agent,
                        durable.policy,
                        durable.controls?.approvalMode,
                      ) ?? bugReportInitialApprovalMode(durable.agent))
                    : resolveNativeAgentApprovalMode(
                        durable.agent,
                        durable.policy,
                        durable.controls?.approvalMode,
                      ),
                agentMcp,
                ...(capabilityPlugins.length > 0 ? { capabilityPlugins } : {}),
                ...(artifactGrant ? { artifactGrant } : {}),
                ...(tabMail ? { tabMail } : {}),
              });
              // A send that was on the wire when its runtime restarted is still
              // recorded as dispatched (at most once), but the process that
              // accepted it is gone: never publish it as working.
              const runtimeReplaced =
                this.runtimeGeneration(durable.environmentId) !== runtimeGeneration;
              if (runtimeReplaced) {
                log.info("dispatch.accepted-by-retired-runtime", {
                  environmentId: durable.environmentId,
                  agent: durable.agent,
                });
              } else {
                // Provider acceptance is the authoritative working edge. Record it
                // before the durable dispatch bookkeeping completes so a newer
                // idle activity snapshot cannot be overwritten by a late return
                // from storage.
                this.host.launches.recordObservedActivity(durable.key, {
                  providerSessionId: durable.providerSessionId,
                  state: "working",
                  activeRequestId: input.requestId,
                });
                this.host.observations.recordDispatchAccepted({
                  sessionKey: durable.key,
                  groupKey,
                  providerSessionId: durable.providerSessionId,
                });
              }
              settleChangeTurn("accepted");
              // A provider command may leave the block out, so it tells nothing.
              if (standingNotice?.kind === "ended" && commandPlan.command === undefined)
                toldStandingEnd = standingNotice.id;
              this.host.signInResends.remember(
                durable,
                input,
                // Sent again later behind a fresh block, which has the line of that time.
                withStandingNotice(providerPrompt, standing, standingNotice, null),
                {
                  literalPrompt: commandPlan.command === undefined && !mailInject && !recovery,
                },
              );
              return {
                dispatched: true as const,
                ...(carrier?.fullDelivery ? { goalCarrier: carrier.fullDelivery } : {}),
                ...limits,
                ...(input.preventPlanMode ? { preventPlanMode: true } : {}),
                ...(input.userInteraction || input.queuedByPerson ? { userInteraction: true } : {}),
                ...(outgoing.deliveredId ? { deliveredAgentHandoffId: outgoing.deliveredId } : {}),
                ...(notes.delivery ? { projectNotes: notes.delivery } : {}),
              };
            } catch (error) {
              settleChangeTurn(
                error instanceof AmbiguousPromptDispatchError ? "uncertain" : "rejected",
              );
              // Ambiguous dispatch may still be running. Reconciliation owns
              // settlement and the artifact grant until the outcome is known.
              if (!(error instanceof AmbiguousPromptDispatchError)) {
                sending();
                this.host.settleArtifactTurn(durable, input.requestId);
                if (opening) {
                  await this.host.storage
                    .updateEnvironment(
                      durable.environmentId,
                      {
                        openingInteraction: input.signInResendOf
                          ? { ...opening, requestId: input.signInResendOf }
                          : null,
                      },
                      (environment) =>
                        environment.openingInteraction?.sessionKey === durable.key &&
                        environment.openingInteraction.requestId === input.requestId,
                    )
                    .catch(() => undefined);
                }
              }
              // Nothing was sent, and the turn that kept the agent busy goes on
              // under its own authority, with the merges asked for in it.
              if (
                coordinatorTurnWrite &&
                error instanceof ProviderUnavailableError &&
                error.sessionBusy &&
                !(error instanceof AmbiguousPromptDispatchError)
              )
                await this.restoreWithdrawnCoordinatorTurn(coordinatorTurnWrite).catch(
                  (restoreError: unknown) =>
                    log.warn("coordinator-turn.restore-failed", {
                      error: formatLogError(restoreError),
                    }),
                );
              // Cleanup above settled the turn as rejected; nothing was sent.
              if (error instanceof DispatchNoLongerEligible) {
                withdrawn = true;
                return { dispatched: false as const };
              }
              if (
                mailInject &&
                error instanceof ProviderUnavailableError &&
                !(error instanceof AmbiguousPromptDispatchError)
              ) {
                return { dispatched: false as const, mailRefused: true as const };
              }
              throw error;
            } finally {
              releaseDispatchFence();
            }
          },
          persistAmbiguousDispatch && (session.origin === "interactive-native" || mailInject)
            ? {
                ...this.persistedPendingDispatch({
                  ...input,
                  // A replay puts a fresh block in front, which has the line of that time.
                  prompt: withStandingNotice(
                    input.prompt,
                    standing,
                    standing?.notice ?? null,
                    null,
                  ),
                  command: commandPlan.persistedIntent,
                }),
                ...(pendingHandoff ? { agentHandoffId: pendingHandoff.id } : {}),
                ...(notes.delivery ? { projectNotes: notes.delivery } : {}),
              }
            : undefined,
          async (durable) => {
            if (
              input.requireProviderSessionId &&
              durable.providerSessionId !== input.requireProviderSessionId
            ) {
              throw new PromptRejectedError(REQUIRED_CONVERSATION_CHANGED);
            }
            if (
              input.signInResendOf &&
              durable.dispatchedRequestIds?.at(-1) !== input.signInResendOf
            ) {
              throw new PromptRejectedError("The conversation moved on before sign-in completed.");
            }
            if (failureRetry) {
              if (
                (input.failureSessionId !== undefined &&
                  input.failureSessionId !== durable.providerSessionId) ||
                !(await this.isCurrentProviderFailure(durable, provider, input.requestId))
              ) {
                throw new PromptRejectedError(
                  "That failure is no longer current. No retry was sent.",
                );
              }
            }
            preparation = prepare ? await prepare(durable, provider) : { dispatch: true };
            if (!preparation.dispatch) return "withheld";
            // The storage session lease also serializes durable control updates.
            // Recheck after provider preparation, immediately before delivery.
            if (
              input.reviewedAfterRequestId !== undefined &&
              (reviewTurn ||
                (durable.dispatchedRequestIds?.at(-1) ?? null) !== input.reviewedAfterRequestId)
            ) {
              throw new PromptRejectedError("The reviewed conversation changed.");
            }
            if (input.requireSessionMode && durable.controls?.mode !== input.requireSessionMode) {
              if (input.requireSessionMode === "build")
                throw new PromptRejectedError("The conversation is no longer in Build mode.");
              throw new PromptRejectedError(
                "The session is no longer in Plan mode, so this read-only prompt was not sent. Switch the session back to Plan and retry, or cancel it.",
              );
            }
            // Persist authority before the provider can execute this request.
            // Never restore a prior user origin on ambiguity or another refusal
            // than "busy": a lost acknowledgement can still mean the non-user
            // turn is running.
            // A replay of a parked request is not a new user instruction, even
            // when retried through the ordinary prompt endpoint.
            const userTurn = !(mailInject || recovery || durable.pendingDispatch);
            if (dispatchEnvironment && input.userInteraction && userTurn && !input.signInResendOf) {
              userInteractionAt = new Date(this.host.now()).toISOString();
            }
            if (input.owner?.kind === "coordinator") {
              const owner = input.owner;
              const mergeRules = await this.mergeRulesFor(owner, input.environmentId);
              const asked =
                mergeRequest &&
                turnMayRequestMerge({
                  ...mergeTurn,
                  pendingDispatch: Boolean(durable.pendingDispatch),
                })
                  ? mergeRequest
                  : undefined;
              // None when the setting changed while GitHub was read.
              const mergeRequests =
                asked?.requests.filter(({ epoch }) => epoch === mergeRules.epoch) ?? [];
              const conversationId = coordinatorConversationIdFromRuntimeId(input.environmentId);
              const startedAt = new Date(this.host.now()).toISOString();
              // The user's own device's zone, for self-timers' absolute times.
              const userTimeZone =
                userTurn && isValidTimeZone(input.clientTimeZone)
                  ? input.clientTimeZone
                  : undefined;
              const origin = userTurn ? ("user" as const) : ("mail" as const);
              // Only an admitted user turn changes the directory.
              // A queued request must not redirect the turn still running.
              const writesHomeMachineFilter = (conversation: { role?: string }) =>
                userTurn &&
                owner.projectId === ORKESTRATOR_WORKSPACE_ID &&
                conversation.role === "main";
              await this.host.storage.coordinators.mutateCoordinatorWorkspace(
                owner.projectId,
                (workspace) => {
                  const current = workspace?.conversations.find(
                    (conversation) => conversation.id === conversationId && !conversation.closedAt,
                  );
                  if (!workspace || workspace.id !== owner.coordinatorId || !current) {
                    throw new PromptRejectedError("The coordinator conversation is unavailable");
                  }
                  if (standing)
                    standingNotice = readStandingInstructionNotice(current, this.host.now());
                  coordinatorTurnWrite = {
                    projectId: owner.projectId,
                    coordinatorId: owner.coordinatorId,
                    conversationId: current.id,
                    origin,
                    startedAt,
                    previous: {
                      lastTurnOrigin: current.lastTurnOrigin,
                      lastTurnStartedAt: current.lastTurnStartedAt,
                      lastUserTurnStartedAt: current.lastUserTurnStartedAt,
                      requestedMerges: current.requestedMerges,
                      statusTurn: current.statusTurn,
                      ...(writesHomeMachineFilter(current)
                        ? { homeMachineFilter: current.homeMachineFilter }
                        : {}),
                    },
                  };
                  return {
                    ...workspace,
                    conversations: workspace.conversations.map((conversation) =>
                      conversation.id === conversationId
                        ? {
                            ...conversation,
                            requestedMerges: admittedMergeRequests(
                              standingMergeRequests(conversation, mergeRules).filter(
                                (request) => request.waiting,
                              ),
                              mergeRequests,
                              startedAt,
                              asked?.askedAt,
                            ),
                            requestedMergeUrl: undefined,
                            statusTurn: nextStatusTurn(conversation, {
                              statusQuestion: mailInject && input.statusQuestion === true,
                              replay: recovery || Boolean(durable.pendingDispatch),
                            }),
                            lastTurnOrigin: origin,
                            lastTurnStartedAt: startedAt,
                            ...(writesHomeMachineFilter(conversation)
                              ? { homeMachineFilter: input.machineFilter ?? [] }
                              : {}),
                            // Mail turns keep the user's last prompt time
                            // (the sidebar's "Most recent" project order).
                            lastUserTurnStartedAt: userTurn
                              ? startedAt
                              : (conversation.lastUserTurnStartedAt ??
                                (conversation.lastTurnOrigin === "user"
                                  ? conversation.lastTurnStartedAt
                                  : undefined)),
                          }
                        : conversation,
                    ),
                    ...(userTimeZone ? { userTimeZone } : {}),
                    updatedAt: startedAt,
                  };
                },
              );
              // Its requests count from here until the turn ends (`settleArtifactTurn`).
              // Every turn is known, because the user can steer a merge into any.
              this.host.storage.coordinators.mergeActivity.beginTurn(
                input.environmentId,
                input.requestId,
                startedAt,
                asked?.refused,
              );
            }
            return this.host.applySessionHeldDispatchModel(input, durable, provider);
          },
        );
        // Nothing reached the provider: undo the turn authority admission
        // recorded, unless a later attempt has since written its own.
        // Other rejections and ambiguous sends keep it (see admission above).
        if (!result.dispatched && withdrawn && coordinatorTurnWrite) {
          await this.restoreWithdrawnCoordinatorTurn(coordinatorTurnWrite);
        }
        if (result.dispatched && firstPromptName !== undefined) {
          await this.nameEnvironmentFromFirstPrompt(input.environmentId, firstPromptName);
        }
        if (result.dispatched && userInteractionAt) {
          await this.host.storage.recordEnvironmentInteraction(
            input.environmentId,
            userInteractionAt,
          );
        }
        if (result.dispatched && userCommands?.ids.length) {
          this.host.options.userCommandContext?.delivered(userCommands.ids, input.requestId);
        }
        if (result.dispatched && pendingHandoff) {
          await this.host.handoffs.markConsumed(result.session, pendingHandoff.id);
        }
        if (
          result.dispatched &&
          input.owner?.kind === "coordinator" &&
          (Number.isSafeInteger(coordinatorContextRevision) || !recovery)
        ) {
          const coordinatorId = input.owner.coordinatorId;
          const conversationId = coordinatorConversationIdFromRuntimeId(input.environmentId);
          if (conversationId) {
            await this.host.storage.coordinators
              .mutateCoordinatorWorkspace(input.owner.projectId, (workspace) =>
                workspace && workspace.id === coordinatorId
                  ? {
                      ...workspace,
                      conversations: workspace.conversations.map((conversation) =>
                        conversation.id === conversationId
                          ? {
                              ...conversation,
                              ...(Number.isSafeInteger(coordinatorContextRevision)
                                ? {
                                    repositoryContextRevisionAcknowledged: Math.max(
                                      conversation.repositoryContextRevisionAcknowledged ?? 0,
                                      coordinatorContextRevision,
                                    ),
                                  }
                                : {}),
                              ...(toldStandingEnd
                                ? {
                                    standingInstruction:
                                      standingInstructionEndTold(
                                        conversation.standingInstruction,
                                        toldStandingEnd,
                                        new Date(this.host.now()).toISOString(),
                                      ) ?? conversation.standingInstruction,
                                  }
                                : {}),
                            }
                          : conversation,
                      ),
                      updatedAt: new Date(this.host.now()).toISOString(),
                    }
                  : workspace,
              )
              .catch((error) =>
                log.warn("coordinator-context.ack-failed", { error: formatLogError(error) }),
              );
          }
        }
        return result.session;
      } finally {
        releaseCapabilityTurn?.();
        this.host.providerRegistry.endDispatch(provider);
      }
    } finally {
      releaseCoordinatorTurn?.();
    }
  }

  /** Claim the environment's opening model turn before writing to the provider. */
  private async claimOpeningInteraction(
    input: DispatchNativeAgentPromptInput,
    session: PersistedNativeAgentSession,
  ): Promise<Environment["openingInteraction"]> {
    if (session.owner?.kind !== "environment" || session.origin !== "interactive-native") {
      return undefined;
    }
    const matches = (opening: Environment["openingInteraction"]) =>
      opening?.sessionKey === session.key && opening.requestId === input.requestId;
    const live = await this.host.storage.getEnvironment(input.environmentId);
    if (!live?.interactionMode) return undefined;
    const previous = live.openingInteraction;
    if (matches(previous)) return previous;
    const resend =
      previous?.sessionKey === session.key &&
      previous.providerSessionId === session.providerSessionId &&
      previous.requestId === input.signInResendOf &&
      session.dispatchedRequestIds?.at(-1) === input.signInResendOf;
    // This session lease rules out a concurrent send. A receipt can have
    // been retired or discarded before the opening claim was cleared.
    const abandoned =
      previous?.sessionKey === session.key &&
      session.pendingDispatch?.requestId !== previous.requestId &&
      !session.dispatchedRequestIds?.includes(previous.requestId);
    if (
      (previous && !resend && !abandoned) ||
      (!resend && (session.lastDispatchedTurn || session.turnOutcomes?.length))
    )
      return undefined;
    const claimed = await this.host.storage.updateEnvironment(
      live.id,
      {
        openingInteraction: {
          requestId: input.requestId,
          sessionKey: session.key,
          providerSessionId: session.providerSessionId,
          mode: live.interactionMode,
        },
      },
      (environment) =>
        environment.openingInteraction?.requestId === previous?.requestId &&
        environment.openingInteraction?.sessionKey === previous?.sessionKey &&
        environment.interactionMode === live.interactionMode &&
        (resend ||
          !environment.pendingAgentLaunch ||
          input.requestId === tabInitialPromptRequestId(environment.id, STARTUP_AGENT_TAB_ID)),
    );
    return matches(claimed.openingInteraction) ? claimed.openingInteraction : undefined;
  }

  /**
   * Persist and complete first-prompt naming at the backend dispatch boundary.
   *
   * The provider transcript is authoritative for adopted sessions: an empty
   * local request journal alone does not prove that this is the conversation's
   * first prompt. Naming failure remains cosmetic and never blocks dispatch.
   */
  /** The text to name the environment from, when this is its first prompt. */
  private async environmentFirstPromptName(
    input: DispatchNativeAgentPromptInput,
    session: PersistedNativeAgentSession,
    provider: NativeAgentRuntimeProvider,
  ): Promise<string | undefined> {
    if ((session.dispatchedRequestIds?.length ?? 0) > 0 || !nonBlank(input.prompt)) return;
    try {
      const environment = await this.host.storage.getEnvironment(input.environmentId);
      if (!environment || !isGeneratedEnvironmentName(environment.name)) return;
      // Emptiness is all this needs; one message answers it on any transport
      // that can bound the read.
      const messages = await provider.messages(session.providerSessionId, { limit: 1 });
      if (messages.length > 0) return;
      // A goal's first turn is a carrier. Name the environment from what the
      // person asked for, not from its framing.
      return (
        parseGoalCarrier(input.prompt)?.objective ??
        parseSuborkRequestCarrier(input.prompt)?.request ??
        input.prompt
      );
    } catch (error) {
      log.warn("naming.prepare-failed", {
        environmentId: input.environmentId,
        error: formatLogError(error, { message: false }),
      });
      return undefined;
    }
  }

  private async nameEnvironmentFromFirstPrompt(
    environmentId: string,
    prompt: string,
  ): Promise<void> {
    try {
      await this.host.invoke("prepare_environment_first_prompt", { environmentId, prompt });
    } catch (error) {
      log.warn("naming.prepare-failed", {
        environmentId,
        error: formatLogError(error, { message: false }),
      });
    }
  }

  private async isCurrentProviderFailure(
    session: PersistedNativeAgentSession,
    provider: NativeAgentRuntimeProvider,
    requestId: string,
  ): Promise<boolean> {
    const id = session.providerSessionId;
    const state = provider.sessionStateSnapshot
      ? await provider.sessionStateSnapshot(id)
      : await provider.interactiveSnapshot?.(id);
    if (!state || (state.status !== "idle" && state.status !== "error")) return false;
    const transcript = await provider.transcriptSnapshot?.(id, {
      limit: 8,
      targetBytes: 256 * 1024,
    });
    if (transcript && ("unchanged" in transcript || transcript.freshness === "cached"))
      return false;
    const messages = transcript?.messages ?? (await provider.messages(id, { limit: 8 }));
    const last = withNativeTerminalMessages(
      messages,
      nativeTerminalMessages({
        ...state,
        failureRequestId: session.dispatchedRequestIds?.at(-1),
      }),
    ).at(-1);
    const row = asRecord(last);
    return (
      rowReportsProviderFailure(last) &&
      typeof row?.id === "string" &&
      typeof row.createdAt === "string" &&
      providerFailureRetryRequestId(row.id, row.createdAt) === requestId
    );
  }

  private persistedPendingDispatch(
    input: DispatchNativeAgentPromptInput,
  ): PersistedNativeAgentPendingDispatch {
    return {
      requestId: input.requestId,
      prompt: input.prompt,
      images: input.images,
      attachments: input.attachments,
      schema: input.schema,
      mode: input.mode,
      ...(input.preventPlanMode ? { preventPlanMode: true } : {}),
      ...(input.userInteraction || input.queuedByPerson ? { userInteraction: true } : {}),
      fastMode: input.fastMode,
      subAgent: input.subAgent,
      executionAgent: input.executionAgent,
      includeLocalSettings: input.includeLocalSettings,
      promptSuggestions: input.promptSuggestions,
      model: input.model,
      reasoningEffort: input.reasoningEffort,
      ...(input.command ? { command: input.command } : {}),
      // A reviewed submission's guards travel with it, so a parked retry is
      // refused under the same conditions as the original attempt.
      ...(input.requireProviderSessionId
        ? { requireProviderSessionId: input.requireProviderSessionId }
        : {}),
      ...(input.requireSessionMode ? { requireSessionMode: input.requireSessionMode } : {}),
      ...(input.reviewedAfterRequestId !== undefined
        ? { reviewedAfterRequestId: input.reviewedAfterRequestId }
        : {}),
      createdAt: new Date(this.host.now()).toISOString(),
    };
  }

  /**
   * Resolve command intent against this session's authoritative catalogue.
   *
   * Absent intent keeps the historical default: an interactive composer's
   * text may invoke a command, anything a workflow, mail or schema authored is
   * literal. A selection that is not found gets one forced catalogue re-read,
   * because a list refreshed since the user picked it may simply be newer.
   */
  private async planDispatchCommand(
    input: DispatchNativeAgentPromptInput,
    session: PersistedNativeAgentSession,
    provider: NativeAgentRuntimeProvider,
  ): Promise<CommandDispatchPlan> {
    const intent: NativeAgentCommandIntent =
      input.allowProviderCommands === false
        ? { kind: "literal" }
        : (input.command ??
          (input.allowProviderCommands === true || session.origin === "interactive-native"
            ? { kind: "typed" }
            : { kind: "literal" }));
    const planInput = {
      platform: input.agent,
      agentLabel: AGENT_PLATFORM_LABELS[input.agent] ?? input.agent,
      prompt:
        input.owner?.kind === "coordinator" || bugReportIdFromRuntimeId(input.environmentId)
          ? stripCoordinatorContext(input.prompt)
          : input.prompt,
      intent,
      structuredOutput: input.schema !== undefined,
      attachments: [
        ...(input.attachments ?? []).map((attachment) => ({ type: attachment.type })),
        ...(input.images ?? []).map(() => ({ type: "image" as const })),
      ],
    };
    const capabilities = nativeCapabilities(input.agent);
    if (!commandDispatchNeedsCatalogue(input.agent, planInput.prompt, intent)) {
      return planCommandDispatch({
        ...planInput,
        commands: [],
        catalogue: { status: "ready", revision: 0, enhanced: false },
      });
    }
    const supported =
      capabilities.slashCommands && Boolean(provider.slashCommands || provider.commandCatalogue);
    const read = async (force: boolean) =>
      supported
        ? this.host.catalogs.readCommandsForDispatch(
            input,
            provider,
            session.providerSessionId,
            force,
          )
        : { commands: [], state: unsupportedCommandCatalogueState() };
    let snapshot = await read(false);
    const busy = (await readProviderStatus(provider, session.providerSessionId)).status !== "idle";
    let plan = planCommandDispatch({
      ...planInput,
      busy,
      commands: withSessionActionSlashCommands(snapshot.commands, capabilities),
      catalogue: snapshot.state,
    });
    if (plan.kind === "rejected" && plan.staleSelection && supported) {
      snapshot = await read(true);
      plan = planCommandDispatch({
        ...planInput,
        busy,
        commands: withSessionActionSlashCommands(snapshot.commands, capabilities),
        catalogue: snapshot.state,
      });
    }
    return plan;
  }

  private mergeRulesFor(
    owner: { projectId: string; coordinatorId: string },
    runtimeId: string,
  ): ReturnType<typeof mergeRequestRules> {
    return mergeRequestRules(
      this.host.storage,
      { ...owner, conversationId: coordinatorConversationIdFromRuntimeId(runtimeId) ?? "" },
      this.host.now(),
    );
  }

  private async restoreWithdrawnCoordinatorTurn(write: CoordinatorTurnWrite): Promise<void> {
    const rules = await mergeRequestRules(this.host.storage, write, this.host.now());
    // Only what still counts for the turn before: not what a changed setting
    // ended, nor one that waited and was ended meanwhile.
    const restoredMerges = (conversation: CoordinatorConversation) => {
      const standing = standingMergeRequests(write.previous, rules).filter(
        (request) =>
          !request.waiting ||
          conversation.requestedMerges?.some((item) => sameMergeUrl(item.url, request.url)),
      );
      return standing.length > 0 ? standing : undefined;
    };
    await this.host.storage.coordinators.mutateCoordinatorWorkspace(write.projectId, (workspace) =>
      workspace && workspace.id === write.coordinatorId
        ? {
            ...workspace,
            conversations: workspace.conversations.map((conversation) =>
              conversation.id === write.conversationId &&
              conversation.lastTurnOrigin === write.origin &&
              conversation.lastTurnStartedAt === write.startedAt
                ? {
                    ...conversation,
                    ...write.previous,
                    requestedMerges: restoredMerges(conversation),
                  }
                : conversation,
            ),
          }
        : workspace,
    );
  }

  /** Run a command that resolved to an Orkestrator session action. */
  private async performCommandSessionAction(
    input: DispatchNativeAgentPromptInput,
    session: PersistedNativeAgentSession,
    provider: NativeAgentRuntimeProvider,
    plan: Extract<CommandDispatchPlan, { kind: "session-action" }>,
    stillEligible?: () => boolean,
  ): Promise<void> {
    const label = AGENT_PLATFORM_LABELS[input.agent] ?? input.agent;
    if (!nativeCapabilities(input.agent).actions?.compact || !provider.performSessionAction) {
      throw new PromptRejectedError(`${label} does not support /compact here.`);
    }
    const refusal = compactInstructionsRefusal(input.agent, plan.instructions);
    if (refusal) throw new PromptRejectedError(refusal);
    if (session.pendingDispatch || session.pendingSteer) {
      throw new PromptRejectedError(PARKED_DISPATCH_CONFLICT_MESSAGE);
    }
    // Compacting mid-turn would rewrite the context a running turn is using.
    // The provider's own compact guard is the atomic fence; this check only
    // gives the common case a clear message before asking it.
    const { status } = await readProviderStatus(provider, session.providerSessionId);
    if (status === "running" || status === "blocked") {
      throw new PromptRejectedError(
        `/compact runs when ${label} is idle. Try again after this turn.`,
      );
    }
    if (stillEligible?.() === false) throw new DispatchNoLongerEligible();
    const outcome = await provider.performSessionAction(session.providerSessionId, {
      kind: plan.action,
      ...(plan.instructions ? { instructions: plan.instructions } : {}),
    });
    this.host.projections.invalidateProjection(session.key);
    if (outcome.outcome !== "applied") {
      throw new PromptRejectedError(
        outcome.outcome === "idle"
          ? `${label} had nothing to compact.`
          : `${label} did not confirm the compaction. Check the transcript before retrying.`,
      );
    }
  }
}
