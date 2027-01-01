import { resolveCatalogModelId } from "@orkestrator/protocol/model-id";
import type { AgentPendingInteractionSummary } from "@orkestrator/protocol/agent-registry";
import { SESSION_ACTIVITY_BATCH_LIMITS } from "@orkestrator/protocol/session-activity-batch";
import { pendingAsyncQuestionIds } from "./async-question-responses.js";
import { loginScopedModelCatalog, resolveLaunchEffort } from "../codex-launch-effort.js";
import {
  STARTUP_AGENT_TAB_ID,
  tabInitialPromptRequestId,
} from "@orkestrator/protocol/tab-initial-prompt";
import { workflowBridgeRunning } from "./provider.js";
import type {
  BuildPipelineAgent,
  AgentActivityState,
  Environment,
  PersistedNativeAgentSession,
  StorageService,
  NativeAgentRuntimeProvider,
  CommandInvoker,
  EnsureNativeAgentSessionInput,
  DispatchNativeAgentPromptInput,
  NativeAgentServiceOptions,
  PromptDispatchPreparation,
} from "./service-shared.js";
import { bugReportIdFromRuntimeId } from "@orkestrator/protocol/bug-report";
import { bugReportRuntimeEnvironment } from "../bug-report-runtime.js";
import {
  nativeAgentSessionStorageKey,
  isEnvironmentReadyForAgents,
  ACTIVITY_RETRY_BASE_MS,
  ACTIVITY_RETRY_CEILING_MS,
  ACTIVITY_STATUS_CONCURRENCY,
  LAUNCH_RETRY_MS,
  aggregateAgentActivityState,
  resolveAgentPlatformSettings,
  resolveStartupLaunchFromSettings,
} from "./service-shared.js";
import {
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import {
  AGENT_INTERACTION_CONTRACT_VERSION,
  agentInteractionPolicyAction,
  UNATTENDED_AGENT_INTERACTION_POLICY,
} from "@orkestrator/protocol/agent-interactions";
import { type AgentModel, nativeAsyncQuestionItemId } from "@orkestrator/protocol/native-agent";
import { coordinatorLocation, coordinatorRuntimeEnvironment } from "../coordinator/index.js";
import { runtimeStillLive } from "./runtime-liveness.js";
import { ProviderRegistry, providerCacheKey } from "./provider-registry.js";
import { recurringWorkMetrics } from "../recurring/index.js";
import { withShellLaunchNotes } from "../terminal-project-notes.js";
import {
  NativeAgentObservationBroker,
  nativeAgentObservationGroupKey,
  observationSatisfies,
  nativeAgentObservationCapabilities,
  QUEUE_BUSY_OBSERVATION_MAX_AGE_MS,
  type NativeAgentObservationDemand,
  type NativeAgentObservationTicket,
  type NativeAgentObservationStatus,
  type NativeAgentObservationView,
  type NativeAgentObservationWakeReason,
} from "./observation.js";
import { NativeAgentTurnRecovery } from "./turn-recovery.js";
import type { NativeAgentUsageLimitResend } from "./usage-limit-resend.js";
import { PromptRejectedError, ProviderUnavailableError } from "../agent-provider-contract.js";
import {
  claudeNativeParameterValues,
  effectiveClaudeNativeBackend,
  isTmuxModeEnabled,
} from "@orkestrator/protocol/agent-settings";
import {
  buildInitialPromptWithAttachmentReferences,
  type SavedInitialPromptAttachment,
} from "@orkestrator/protocol/initial-prompt-attachments";
import { buildTerminalAgentLaunchCommand } from "@orkestrator/protocol/terminal-agent-launch";
import {
  turnPreventsPlanMode,
  withEnvironmentInteraction,
} from "@orkestrator/protocol/environment-interaction";
import { EvidencePositionAgreement, readActivityGroup } from "./activity-reads.js";
import type { PlannedStopExplanation } from "../planned-stop.js";
import {
  plannedStopCovers,
  readTurnFailure,
  TURN_LOST,
  turnEndFromTerminalError,
  turnFailure,
  turnFailureReason,
  type TurnEnd,
} from "./turn-end.js";
import type { ViewRevisionStamp } from "@orkestrator/protocol/view-sync";
import { queueString } from "./queue-message.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("native-agent");

/**
 * How long after a requested stop a missing bridge is put down to that stop.
 * Longer than a drain and `docker stop` take. Exemptions also name the stopped
 * requests and bridge generation, so a replacement never inherits this window.
 */
export const RUNTIME_STOP_REQUEST_WINDOW_MS = 2 * 60_000;
/** Open questions kept after a full provider history pushed them out. */
const MAX_EVICTED_INLINE_QUESTION_IDS = 64;

/**
 * One session's contribution to its environment's persisted native-agent
 * aggregate. `state` is always the provider's runtime state: environment
 * moves, capability holds and restart completion recovery read the aggregate
 * as work in flight. An unanswered inline question only marks
 * `inlineQuestion`, which reaches the environment as `hasWaitingNativeTab`.
 */
type NativeActivitySourceEntry = {
  state: AgentActivityState;
  updatedAt: string;
  inlineQuestion?: true;
};

/**
 * The unanswered inline question IDs one session's last sweep found, before
 * manual Done marks hid any, and the bridge epoch they were read under. Kept
 * apart from what is shown so an ID a full bridge list no longer names
 * survives a Done mark that is later cleared.
 */
type InlineQuestionMemory = {
  providerSessionId: string;
  unansweredIds: readonly string[];
  /** Every question ID the last sweep checked: reported, plus evicted unanswered. */
  candidateIds: readonly string[];
  epoch?: string;
};

type ObservedSessionActivity = {
  /** Presentation only. Inline questions never park the provider turn. */
  inlineQuestion?: AgentPendingInteractionSummary;
  /**
   * The unanswered inline questions behind `inlineQuestion`, oldest first,
   * each with when this backend first saw it open.
   */
  inlineQuestions?: readonly { id: string; since: number }[];
  providerSessionId: string;
  state: AgentActivityState;
  readyForInput?: boolean;
  completionPending?: boolean;
  /** The provider content revision at this observation, when reported. */
  contentRevision?: string;
  /**
   * Settled to idle because the session's runtime stopped while its turn was
   * still working or waiting (`settleStoppedSessions`), not observed idle.
   * The next real observation replaces the whole record and so clears it.
   */
  stoppedMidTurn?: true;
  /** Request that started this turn; later steering IDs do not replace it. */
  activeRequestId?: string;
};

type PrepareDispatch = (
  session: PersistedNativeAgentSession,
  provider: NativeAgentRuntimeProvider,
) => Promise<PromptDispatchPreparation>;

/** What the launch and activity reconciler needs from the service that wires it. */
export interface NativeAgentLaunchActivityReconcilerHost {
  storage: StorageService;
  invoke: CommandInvoker;
  options: NativeAgentServiceOptions;
  providerRegistry: ProviderRegistry;
  observations: NativeAgentObservationBroker;
  turnRecovery: NativeAgentTurnRecovery;
  usageLimitResend?: NativeAgentUsageLimitResend;
  now(): number;
  isStopped(): boolean;
  /** Resolve a provider for observation only, never starting a bridge. */
  observeProvider(
    input: EnsureNativeAgentSessionInput,
  ): Promise<NativeAgentRuntimeProvider | undefined>;
  /** Track a background scan so shutdown drains it. */
  trackScan(task: Promise<void>): Promise<void>;
  recordAsyncQuestionAttention(
    environmentId: string,
    sessionKey: string,
    itemIds: readonly string[],
    /** The session's logical key, which the unread badge is attributed to. */
    logicalSessionKey?: string,
    /** The asking agent, which names it in the notification. */
    agent?: BuildPipelineAgent,
  ): Promise<void>;
  recordRevisedUsage?(
    session: PersistedNativeAgentSession,
    provider: NativeAgentRuntimeProvider,
  ): void;
  /** Drop a stopped environment's outstanding requests from every cached view. */
  withdrawEnvironmentInteractions(environmentId: string): void;
  forgetPendingInteractions(sessionKey: string): void;
  /**
   * Answer the requests of a session seen `waiting` that an Orkestrator
   * permission rule covers (todo 0723 (retired)), so a rule applies with no tab mounted
   * and before the waiting edge is announced. `null` when nothing was read.
   */
  applyPermissionRules?(
    session: PersistedNativeAgentSession,
    provider: NativeAgentRuntimeProvider,
  ): Promise<{ answered: number; remaining: number } | null>;
  /** The user asked to stop this request, and storage has not recorded it yet. */
  turnInterruptPending?(sessionKey: string, requestId: string): boolean;
  /** The service's public prompt dispatch. */
  dispatchPrompt(input: DispatchNativeAgentPromptInput): Promise<PersistedNativeAgentSession>;
  /** Prompt dispatch with a preparation step run against the resolved session. */
  /** A running goal holds this session's turn-end: it is not finished yet. */
  goalHoldsTurnEnd?(sessionKey: string): boolean;
  /** The session was observed with no turn running. */
  noteTurnsSettled?(session: PersistedNativeAgentSession): void;
  /** Each sweep gives running goals a chance to notice what no edge reported. */
  sweepGoals?(): void;
  dispatchPromptWithPreparation(
    input: DispatchNativeAgentPromptInput,
    prepare: PrepareDispatch,
  ): Promise<PersistedNativeAgentSession>;
}

/**
 * Background reconciliation of what providers are doing: the activity sweep
 * and its exact turn edges (`observedSessionActivity`), per-group back-off,
 * PR-monitor completion notifications, and the startup-launch scan with its
 * per-environment retry. Runs whether or not any renderer is subscribed;
 * providers stay authoritative and every sweep re-reads them.
 */
export class NativeAgentLaunchActivityReconciler {
  private readonly launchTasks = new Map<string, Promise<void>>();
  private readonly launchRetryAt = new Map<string, number>();
  private readonly activityRetryAt = new Map<string, number>();
  private readonly activityAttempts = new Map<string, number>();
  /** Last provider-owned state per durable session, used for exact turn edges. */
  private readonly observedSessionActivity = new Map<string, ObservedSessionActivity>();
  private readonly inlineQuestionMemory = new Map<string, InlineQuestionMemory>();
  /**
   * Environments whose exact completion edge has not yet reached the PR
   * monitor. Delivery is retried by later sweeps, while the set coalesces
   * simultaneous session completions into one environment notification.
   */
  private readonly pendingPrRefreshEnvironmentIds = new Set<string>();
  /**
   * Stopped container environments whose sessions the sweep has already
   * settled, so it does so once per stop rather than on every pass.
   */
  private readonly settledStoppedEnvironments = new Set<string>();
  /** Independent of provider generations, which resolution may legitimately re-anchor. */
  private readonly stopEpochs = new Map<string, number>();
  /** Environments this process has swept at least once. */
  private readonly sweptEnvironments = new Set<string>();
  /**
   * Environments whose durable `working` predates this process, until each of
   * their sessions has an observation or the aggregate has moved on. A session
   * first answering idle in one may have ended a turn no sweep watched end.
   */
  private readonly unwatchedWorkingEnvironments = new Set<string>();
  /** Until when a bridge going away is a stop someone asked for, not a crash. */
  private readonly runtimeStopRequests = new Map<
    string,
    {
      until: number;
      connection?: string;
      provider?: NativeAgentRuntimeProvider;
      requests: Map<string, { providerSessionId: string; requestId?: string }>;
    }
  >();
  /** Exact attention already written while an aggregate commit is withheld. */
  private readonly pendingAttentionEnvironments = new Set<string>();
  private activityScan: Promise<void> | null = null;
  /** Number of the latest sweep started; demands compare against it. */
  private activityScanNumber = 0;
  /** One follow-up scan shared by every consumer demanding a newer read. */
  private activityScanFollowUp: Promise<void> | null = null;
  private readonly launchRerunRequests = new Set<string>();

  private readonly storage: StorageService;
  private readonly invoke: CommandInvoker;
  private readonly options: NativeAgentServiceOptions;
  private readonly providerRegistry: ProviderRegistry;
  private readonly observations: NativeAgentObservationBroker;
  private readonly turnRecovery: NativeAgentTurnRecovery;
  private readonly usageLimitResend?: NativeAgentUsageLimitResend;

  constructor(private readonly host: NativeAgentLaunchActivityReconcilerHost) {
    this.storage = host.storage;
    this.invoke = host.invoke;
    this.options = host.options;
    this.providerRegistry = host.providerRegistry;
    this.observations = host.observations;
    this.turnRecovery = host.turnRecovery;
    this.usageLimitResend = host.usageLimitResend;
  }

  /** The last provider-owned activity observed for a durable session. */
  observedActivity(sessionKey: string): ObservedSessionActivity | undefined {
    return this.observedSessionActivity.get(sessionKey);
  }

  /**
   * Record an activity edge observed outside the sweep: provider acceptance
   * of a dispatch (`working`) or a confirmed idle provider before a move.
   */
  recordObservedActivity(sessionKey: string, activity: ObservedSessionActivity): void {
    if (activity.state === "working") {
      for (const stop of this.runtimeStopRequests.values()) stop.requests.delete(sessionKey);
    }
    const previous = this.observedSessionActivity.get(sessionKey);
    this.observedSessionActivity.set(
      sessionKey,
      previous?.providerSessionId === activity.providerSessionId && previous.inlineQuestion
        ? {
            ...activity,
            inlineQuestion: previous.inlineQuestion,
            ...(previous.inlineQuestions ? { inlineQuestions: previous.inlineQuestions } : {}),
          }
        : activity,
    );
  }

  /**
   * The backend is about to stop this environment's bridges on purpose. Called
   * before the stop, because a sweep can find a bridge gone before the stop
   * commits. It only keeps the sweep from reading that as a crash; a stop that
   * leaves the bridge running changes nothing and the window just lapses.
   */
  async runtimeStopRequested(environmentId: string, agent?: BuildPipelineAgent): Promise<void> {
    const sessions = await this.storage.readNativeAgentSessionsSnapshot();
    const requestedGroups = new Set<string>();
    for (const session of sessions) {
      if (session.environmentId !== environmentId || (agent && session.agent !== agent)) continue;
      const groupKey = `${environmentId}\0${session.agent}`;
      let stop = this.runtimeStopRequests.get(groupKey);
      if (!requestedGroups.has(groupKey)) {
        requestedGroups.add(groupKey);
        stop = {
          until: this.host.now() + RUNTIME_STOP_REQUEST_WINDOW_MS,
          connection: this.providerRegistry.connectionIdentity(groupKey),
          provider: this.providerRegistry.cached(groupKey),
          requests: new Map(),
        };
        this.runtimeStopRequests.set(groupKey, stop);
      }
      stop!.requests.set(session.key, {
        providerSessionId: session.providerSessionId,
        requestId: latestRequestId(session),
      });
    }
  }

  private runtimeStopPending(session: PersistedNativeAgentSession): boolean {
    const groupKey = `${session.environmentId}\0${session.agent}`;
    const stop = this.runtimeStopRequests.get(groupKey);
    if (!stop) return false;
    const connection = this.providerRegistry.connectionIdentity(groupKey);
    if (
      stop.until <= this.host.now() ||
      (connection !== undefined && connection !== stop.connection) ||
      (this.providerRegistry.cached(groupKey) !== undefined &&
        this.providerRegistry.cached(groupKey) !== stop.provider)
    ) {
      this.runtimeStopRequests.delete(groupKey);
      return false;
    }
    const request = stop.requests.get(session.key);
    return (
      request?.providerSessionId === session.providerSessionId &&
      request.requestId === latestRequestId(session)
    );
  }

  /**
   * How the turn of a session whose bridge has gone ended, asked only on a
   * completion edge. A session seen working did not finish, unless the user
   * had already stopped that turn. A session this process never saw has no
   * edge of its own: it counts only where the durable aggregate says something
   * was working, and only with a dispatched turn that has no recorded end.
   */
  private bridgeLostTurn(
    session: PersistedNativeAgentSession,
    unwatchedWorking: boolean,
  ): () => Promise<TurnEnd> {
    return async () => {
      const observed = this.observedSessionActivity.get(session.key);
      // The stop's write may be newer than the sweep's session list.
      const current = (await this.storage.getNativeAgentSession(session.key)) ?? session;
      if (this.runtimeStopPending(current)) return "unproven";
      const completed = current.turnOutcomes?.some(
        (entry) => entry.requestId === latestRequestId(current) && entry.outcome === "completed",
      );
      const lost =
        observed?.providerSessionId === session.providerSessionId && observed.state === "working"
          ? !latestTurnStopped(current) && !completed
          : observed === undefined && unwatchedWorking && hasUnsettledTurn(current);
      return lost ? TURN_LOST : completed ? "finished" : "unproven";
    };
  }

  /**
   * The planned stop that cut off this session's turn, if one did. Only a turn
   * the previous backend left running and this one never saw, last seen before
   * that stop, on this machine: a container's agent outlives the backend, so
   * losing one is a failure of its own. A turn still counts once this start
   * recorded its failed end: the prompt queue reads the last turn's outcome
   * before it sends, and may get there before the first sweep.
   */
  private plannedStopThatCut(
    session: PersistedNativeAgentSession,
    environment: Environment,
    unwatchedWorking: boolean,
  ): PlannedStopExplanation | undefined {
    const stop = this.options.plannedStops?.previous();
    const source = environment.agentActivitySources?.["native-agent"];
    return unwatchedWorking &&
      environment.environmentType === "local" &&
      !this.observedSessionActivity.has(session.key) &&
      plannedStopCovers(stop, source?.observedAt ?? source?.updatedAt) &&
      (hasUnsettledTurn(session) || turnFailedSince(session, stop.at))
      ? stop
      : undefined;
  }

  /**
   * Whether the turn that just went idle may have been stopped: it rings like
   * any other end, but is no success and leaves the tab's unread failure. A
   * session with no request of ours runs a workflow's turns, whose stops are
   * not recorded here; the workflow's own success clears those.
   */
  private async turnStopped(session: PersistedNativeAgentSession): Promise<boolean> {
    // The stop's write may be newer than the sweep's session list.
    const current = (await this.storage.getNativeAgentSession(session.key)) ?? session;
    const requestId = latestRequestId(current);
    return (
      requestId === undefined ||
      latestTurnStopped(current) ||
      this.runtimeStopPending(current) ||
      this.host.turnInterruptPending?.(session.key, requestId) === true
    );
  }

  /** Forget a provider group's back-off when its provider is retired. */
  forgetActivityGroup(cacheKey: string): void {
    this.activityRetryAt.delete(cacheKey);
    this.activityAttempts.delete(cacheKey);
  }

  /** One observed launch scan (startup and the keyed driver's safety discovery). */
  launchScan(): Promise<void> {
    return this.observedLaunchScan();
  }

  /** The keyed scheduler's launch job: resolves with environments still holding an intent. */
  countedLaunchScan(): Promise<number> {
    return this.trackCount(this.observedLaunchCount());
  }

  /** Startup launches still running, for shutdown to drain. */
  pendingLaunchTasks(): Promise<void>[] {
    return [...this.launchTasks.values()];
  }

  /**
   * Test-only view of the state this reconciler owns. Service tests reach
   * launch and activity state here, never through the service.
   */
  forTesting() {
    return {
      launchTasks: this.launchTasks,
      launchRetryAt: this.launchRetryAt,
      activityRetryAt: this.activityRetryAt,
      activityAttempts: this.activityAttempts,
      observedSessionActivity: this.observedSessionActivity,
      pendingPrRefreshEnvironmentIds: this.pendingPrRefreshEnvironmentIds,
      reconcilePendingLaunches: () => this.reconcilePendingLaunches(),
      reconcileAgentActivityOnce: () => this.reconcileAgentActivityOnce(),
    };
  }

  /** Neither sweep has an overlap guard; every tick is a full started pass. */
  private observedLaunchScan(): Promise<void> {
    recurringWorkMetrics.requested("native-launch-scan");
    return recurringWorkMetrics
      .observe("native-launch-scan", () => this.reconcilePendingLaunches())
      .then(() => undefined);
  }

  /** The keyed launch job: the scheduler already observes it as one attempt. */
  private observedLaunchCount(): Promise<number> {
    return this.reconcilePendingLaunches();
  }

  /** Tracks a counted scan so shutdown drains it like any other scan. */
  private async trackCount(task: Promise<number>): Promise<number> {
    let count = 0;
    await this.host.trackScan(
      task.then((value) => {
        count = value;
      }),
    );
    return count;
  }
  sessionActivitySnapshot(
    environmentId: string,
    agent: BuildPipelineAgent,
    logicalSessionKey: string,
    view: "runtime" | "indicator" = "runtime",
  ): AgentActivityState | "unknown" {
    const observed = this.observedSessionActivity.get(
      nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
    );
    if (view === "indicator" && observed?.inlineQuestion) return "waiting";
    return observed?.state ?? "unknown";
  }

  /**
   * Activity as the *turn* consumers read it, with background work removed.
   *
   * {@link sessionActivitySnapshot} defaults to provider activity. A bridge
   * reports `working` there for as long as tasks the
   * session launched are alive — a backgrounded dev server or file watcher can
   * hold that for the rest of the session. The parent turn has still ended and
   * the composer is still free, which the bridge reports separately as
   * `readyForInput`.
   *
   * Everything that gates on "can this session take a prompt right now" must
   * read that release rather than the raw state. Mail injection only claims a
   * message for an `idle` mailbox, so without this collapse one long-lived
   * background process would silence a worker for as long as it runs.
   */
  sessionTurnActivitySnapshot(
    environmentId: string,
    agent: BuildPipelineAgent,
    logicalSessionKey: string,
    view: "runtime" | "indicator" = "runtime",
  ): AgentActivityState | "unknown" {
    const observed = this.observedSessionActivity.get(
      nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
    );
    if (view === "indicator" && observed?.inlineQuestion) return "waiting";
    if (!observed) return "unknown";
    return observed.state === "working" && observed.readyForInput === true
      ? "idle"
      : observed.state;
  }

  /**
   * A session's view changed with no activity change, such as its goal: tell
   * views to read it again, in the same stamp sequence as other changes.
   */
  announceSessionContent(session: PersistedNativeAgentSession): void {
    const observed = this.observedSessionActivity.get(session.key);
    this.options.onObservationInvalidation?.({
      observation: this.observations.nextStamp(),
      environmentId: session.environmentId,
      sessionKey: session.key,
      providerSessionId: session.providerSessionId,
      state: observed?.state ?? "idle",
      owner: session.owner?.kind === "coordinator" ? "coordinator" : "environment",
      agent: session.agent as BuildPipelineAgent,
      logicalSessionKey: session.logicalSessionKey,
      cause: "session-content",
    });
  }

  /** Whether the session's last turn was cut off by its runtime stopping. */
  sessionStoppedMidTurn(
    environmentId: string,
    agent: BuildPipelineAgent,
    logicalSessionKey: string,
  ): boolean {
    return (
      this.observedSessionActivity.get(
        nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
      )?.stoppedMidTurn === true
    );
  }

  /**
   * An environment's runtime stopped, and its bridges with it: no turn of
   * its sessions is running any more and no parked request can be answered.
   *
   * The sweep skips environments that are not ready, so without this the
   * last observation outlived the stop: a session seen `waiting` stayed
   * `waiting`, `session send` refused it as busy and a move was refused as
   * running. Each session is settled to `idle` *quietly*. No activity
   * transition is announced, because a turn that was cut off did not finish:
   * announcing one would report a worker's turn as done to its coordinator,
   * drain queued prompts into a stopped environment and probe for a PR. No
   * completion is recorded, and the next start reads `idle` against `idle`,
   * so it fires no "finished" edge either. Views are told to re-read
   * (`onObservationInvalidation`). The transient `stoppedMidTurn` describes
   * the last observation; request-scoped interrupt records retain the evidence
   * for run observers across restart and subsequent dispatches.
   *
   * Reads already in flight are fenced first, so a pre-stop `working` cannot
   * land after the settle.
   */
  async settleStoppedSessions(
    environmentId: string,
    sessions: readonly PersistedNativeAgentSession[],
  ): Promise<void> {
    for (const groupKey of this.runtimeStopRequests.keys()) {
      if (groupKey.startsWith(`${environmentId}\0`)) this.runtimeStopRequests.delete(groupKey);
    }
    this.stopEpochs.set(environmentId, (this.stopEpochs.get(environmentId) ?? 0) + 1);
    this.observations.replaceEnvironmentGenerations(environmentId);
    const interruptions: Promise<unknown>[] = [];
    for (const session of sessions) {
      if (session.environmentId !== environmentId) continue;
      const observed = this.observedSessionActivity.get(session.key);
      if (!observed || observed.providerSessionId !== session.providerSessionId) continue;
      // A retained record would still answer "waiting" to a fresh demand.
      this.observations.forget(session.key);
      if (observed.state === "idle" && !observed.inlineQuestion) continue;
      const turnWasRunning =
        observed.state === "waiting" ||
        (observed.state === "working" && observed.readyForInput !== true);
      if (turnWasRunning) {
        // Older/adopted busy sessions have no acceptance edge in this process.
        const requestId = observed.activeRequestId ?? session.dispatchedRequestIds?.at(-1);
        if (requestId) {
          interruptions.push(
            this.storage.recordNativeAgentTurnInterrupt(
              session.key,
              session.providerSessionId,
              requestId,
            ),
          );
        }
      }
      this.observedSessionActivity.set(session.key, {
        providerSessionId: session.providerSessionId,
        state: "idle",
        ...(turnWasRunning ? { stoppedMidTurn: true as const } : {}),
      });
      this.options.onObservationInvalidation?.({
        observation: this.observations.nextStamp(),
        environmentId: session.environmentId,
        sessionKey: session.key,
        providerSessionId: session.providerSessionId,
        state: "idle",
        owner: "environment",
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
        cause: "runtime-stopped",
      });
    }
    await Promise.all(interruptions);
  }

  /**
   * The sweep's catch-all for runtimes that stopped without the stop command:
   * a container that exited on its own and was found by lifecycle
   * reconciliation, or one stopped by a rebuild or a recovery-copy restore.
   * Container environments only: Docker reports `stopped` only for a
   * container that is not running, whereas a local stop that could not end a
   * bridge still records `stopped` and deliberately keeps that bridge's
   * requests (`stopEnvironmentOnce`). Once per stop; a start re-arms it.
   */
  private async settleStoppedRuntimes(
    environments: readonly Environment[],
    sessions: readonly PersistedNativeAgentSession[],
    tickets: ReadonlyMap<string, NativeAgentObservationTicket[]>,
  ): Promise<Set<string>> {
    const stale = new Set<string>();
    const stopped = new Set(
      environments
        .filter(
          (environment) =>
            environment.environmentType !== "local" && environment.status === "stopped",
        )
        .map((environment) => environment.id),
    );
    for (const environmentId of Array.from(this.settledStoppedEnvironments)) {
      if (!stopped.has(environmentId)) this.settledStoppedEnvironments.delete(environmentId);
    }
    for (const environmentId of stopped) {
      if (this.settledStoppedEnvironments.has(environmentId)) continue;
      const snapshot = environments.find((environment) => environment.id === environmentId)!;
      const current = await this.storage.getEnvironment(environmentId);
      // Re-read after all sweep waits. A start/rebuild or dispatch makes the
      // original stopped snapshot inapplicable to the new runtime's turn.
      if (
        !current ||
        current.status !== "stopped" ||
        current.containerId !== snapshot.containerId ||
        current.containerLifecycle?.lastRuntimeGeneration !==
          snapshot.containerLifecycle?.lastRuntimeGeneration ||
        !(tickets.get(environmentId) ?? []).every((ticket) =>
          [...ticket.sequences.keys()].every((key) => this.observations.accepts(ticket, key)),
        )
      ) {
        stale.add(environmentId);
        continue;
      }
      this.host.withdrawEnvironmentInteractions(environmentId);
      await this.settleStoppedSessions(environmentId, sessions);
      this.settledStoppedEnvironments.add(environmentId);
    }
    return stale;
  }

  /**
   * Whether one environment's bridge has an in-flight dispatch or a session
   * last observed working, waiting, or running background tasks.
   *
   * Uses the raw state, not the turn view: replacing the bridge kills its whole
   * process tree, so a backgrounded test run or dev server is lost just like a
   * turn. Purely in-memory apart from the session list; never reads a bridge.
   */
  async hasObservedLiveWork(environmentId: string, agent: BuildPipelineAgent): Promise<boolean> {
    const provider = this.providerRegistry.cached(providerCacheKey(environmentId, agent));
    if (provider && this.providerRegistry.hasDispatchInFlight(provider)) return true;
    if (workflowBridgeRunning(environmentId, agent)) return true;
    const sessions = await this.storage.readNativeAgentSessionsSnapshot();
    return sessions.some((session) => {
      if (session.environmentId !== environmentId || session.agent !== agent) return false;
      const observed = this.observedSessionActivity.get(session.key);
      if (!observed || observed.providerSessionId !== session.providerSessionId) return false;
      return observed.state === "working" || observed.state === "waiting";
    });
  }

  /**
   * Rebuild the durable environment activity projection from provider-owned
   * session state. This does not depend on a mounted tab or a renderer event.
   */
  /**
   * Run (or join) one activity sweep.
   *
   * `startedAfter` is for a consumer that needs an answer read *after* its
   * request — a demand for a post-dispatch or fresher observation. It passes
   * the sweep number it saw ({@link activityScanNumber}) when the demand was
   * made and joins a sweep in flight only if that sweep started later; a
   * sweep that started earlier may already have read the group, so every such
   * caller shares one follow-up sweep instead.
   */
  reconcileAgentActivity(options: { startedAfter?: number } = {}): Promise<void> {
    if (this.host.isStopped()) return Promise.resolve();
    recurringWorkMetrics.requested("native-activity-sweep");
    if (this.activityScan) {
      recurringWorkMetrics.coalesced("native-activity-sweep");
      if (options.startedAfter === undefined || this.activityScanNumber > options.startedAfter) {
        return this.activityScan;
      }
      this.activityScanFollowUp ??= this.activityScan
        .catch(() => undefined)
        .then(() => {
          this.activityScanFollowUp = null;
          return this.reconcileAgentActivity();
        });
      return this.activityScanFollowUp;
    }
    this.activityScanNumber += 1;
    this.host.sweepGoals?.();
    const scan = this.host
      .trackScan(
        recurringWorkMetrics.observe("native-activity-sweep", () =>
          this.reconcileAgentActivityOnce(),
        ),
      )
      .finally(() => {
        if (this.activityScan === scan) this.activityScan = null;
      });
    this.activityScan = scan;
    return scan;
  }

  /** Fresh no-touch admission read, including background work and persisted sessions after reload. */
  async hasActiveCheckoutWork(environmentId: string): Promise<boolean> {
    const sessions = (await this.storage.readNativeAgentSessionsSnapshot()).filter(
      (session) => session.environmentId === environmentId,
    );
    for (const session of sessions) {
      if (session.pendingDispatch) return true;
      const provider = await this.host.observeProvider(session);
      if (!provider) continue;
      if (this.providerRegistry.hasDispatchInFlight(provider)) return true;
      let active = false;
      await readActivityGroup({
        provider,
        sessions: [session],
        apply: async (_session, activity) => {
          if (activity.state !== "idle" && activity.state !== "missing") active = true;
        },
      });
      if (active) return true;
    }
    return false;
  }

  private async reconcileAgentActivityOnce(): Promise<void> {
    // Include storage/coordinator waits in the stop fence, not just provider I/O.
    const stopEpochs = new Map(this.stopEpochs);
    // Shared, frozen copies: this sweep only reads them (BG-5).
    const [environments, sessions] = await Promise.all([
      this.storage.readEnvironmentsSnapshot(),
      this.storage.readNativeAgentSessionsSnapshot(),
    ]);
    if (this.host.isStopped()) return;

    const stoppedTickets = new Map<string, NativeAgentObservationTicket[]>();
    const stoppedIds = new Set(
      environments
        .filter(
          (environment) =>
            environment.environmentType !== "local" && environment.status === "stopped",
        )
        .map((environment) => environment.id),
    );
    for (const session of sessions) {
      if (!stoppedIds.has(session.environmentId)) continue;
      const tickets = stoppedTickets.get(session.environmentId) ?? [];
      tickets.push(
        this.observations.beginRead(
          nativeAgentObservationGroupKey(session.environmentId, session.agent),
          [session.key],
        ),
      );
      stoppedTickets.set(session.environmentId, tickets);
    }
    const environmentsById = new Map(
      environments.map((environment) => [environment.id, environment]),
    );
    /*
     * Coordinator runtimes have no environment row, so they used to fall out of
     * this scan entirely: the group builder below skips any session whose id is
     * not an environment, and the cleanup pass at the end then deleted the
     * `working` observation dispatch had just written. A coordinator's activity
     * was therefore permanently `unknown` — it never read `idle`, so nothing
     * could react to its turn ending and mail delivery fell through to the
     * cold-tab path with a provider probe and a backoff per attempt.
     *
     * Resolving them here puts a coordinator on exactly the same footing as an
     * environment session for observation purposes. The environment-only side
     * effects — the activity aggregate, session-completion bookkeeping, the PR
     * probe — stay gated on the `owner` this records.
     *
     * Deliberately one pass over the coordinator store rather than one resolve
     * per runtime id: this runs every two seconds, so a per-id resolve would
     * re-read the store once per conversation per tick. Nothing is read at all when no coordinator session
     * exists, which is the common case.
     */
    const coordinatorEnvironmentIds = new Set<string>();
    const coordinatorRuntimeIds = new Set(
      sessions
        .map((session) => session.environmentId)
        .filter((id) => !environmentsById.has(id) && coordinatorIdFromRuntimeId(id)),
    );
    if (coordinatorRuntimeIds.size > 0) {
      const projects = new Map<string, Awaited<ReturnType<typeof coordinatorLocation>>>();
      // A shared snapshot keyed on the store revision: decoded only when the
      // store has changed since the last tick (efficiency 2001, S-10).
      const { workspaces } = await this.storage.coordinators.readCoordinatorSnapshot();
      for (const workspace of workspaces) {
        if (workspace.lifecycleState !== "ready") continue;
        if (!projects.has(workspace.projectId)) {
          projects.set(
            workspace.projectId,
            await coordinatorLocation(this.storage, workspace.projectId, () =>
              this.storage.getDataDir(),
            ),
          );
        }
        const project = projects.get(workspace.projectId);
        if (!project?.localPath) continue;
        for (const conversation of workspace.conversations) {
          if (conversation.closedAt || !conversation.agent) continue;
          if (conversation.startupError) continue;
          const runtimeId = coordinatorRuntimeId(workspace.id, conversation.id);
          if (!coordinatorRuntimeIds.has(runtimeId)) continue;
          environmentsById.set(
            runtimeId,
            coordinatorRuntimeEnvironment(runtimeId, { workspace, project }),
          );
          coordinatorEnvironmentIds.add(runtimeId);
        }
      }
    }
    // Bug reports have no environment row either, and are observed the same
    // way. They join the coordinator set because that set means "not an
    // environment": no activity aggregate, completion bookkeeping or PR probe.
    const bugReportRuntimeIds = new Set(
      sessions
        .map((session) => session.environmentId)
        .filter((id) => !environmentsById.has(id) && bugReportIdFromRuntimeId(id)),
    );
    for (const runtimeId of bugReportRuntimeIds) {
      const record = await this.storage.bugReports.getBugReport(
        bugReportIdFromRuntimeId(runtimeId)!,
      );
      if (!record?.agent) continue;
      environmentsById.set(runtimeId, bugReportRuntimeEnvironment(runtimeId, record));
      coordinatorEnvironmentIds.add(runtimeId);
    }
    if (this.host.isStopped()) return;
    const staleStoppedEnvironments = await this.settleStoppedRuntimes(
      environments,
      sessions,
      stoppedTickets,
    );
    // Preserve the aggregate's restart fallback until every session has a
    // known prior observation. Afterwards exact session edges own attention,
    // including completions announced before a detached shell finally exits.
    const environmentsWithUnknownSessions = new Set<string>();
    const sessionsByEnvironment = new Map<string, PersistedNativeAgentSession[]>();
    for (const session of sessions) {
      if (!environmentsById.has(session.environmentId)) continue;
      if (
        this.observedSessionActivity.get(session.key)?.providerSessionId !==
          session.providerSessionId &&
        !activityTurnSettled(session)
      ) {
        environmentsWithUnknownSessions.add(session.environmentId);
      }
      const grouped = sessionsByEnvironment.get(session.environmentId) ?? [];
      grouped.push(session);
      sessionsByEnvironment.set(session.environmentId, grouped);
    }
    for (const environmentId of this.sweptEnvironments) {
      if (!environmentsById.has(environmentId)) {
        this.sweptEnvironments.delete(environmentId);
        this.unwatchedWorkingEnvironments.delete(environmentId);
        this.pendingAttentionEnvironments.delete(environmentId);
      }
    }
    for (const environment of environments) {
      if (!this.sweptEnvironments.has(environment.id)) {
        this.sweptEnvironments.add(environment.id);
        if (environment.agentActivitySources?.["native-agent"]?.state === "working") {
          this.unwatchedWorkingEnvironments.add(environment.id);
          if (environment.hasUnreadWork && environment.unreadReason === "agent_failed") {
            this.pendingAttentionEnvironments.add(environment.id);
          }
        }
      }
    }

    const activityByEnvironment = new Map<string, Record<string, NativeActivitySourceEntry>>();
    const completionCandidates = new Set<string>();
    const attentionRecordedEnvironments = this.pendingAttentionEnvironments;
    // A stale stopped snapshot must not publish an idle environment aggregate either.
    const failedEnvironments = new Set(staleStoppedEnvironments);
    const groups = new Map<string, PersistedNativeAgentSession[]>();
    for (const [environmentId, environmentSessions] of sessionsByEnvironment) {
      const environment = environmentsById.get(environmentId)!;
      if (!isEnvironmentReadyForAgents(environment)) continue;
      // A pending deletion makes every provider call throw on the liveness
      // assertion, which would otherwise warn and back off on a loop until the
      // delete finishes. Its activity is settled by the delete itself.
      if (environment.deletionRequestedAt) continue;
      for (const session of environmentSessions) {
        const key = `${environmentId}\0${session.agent}`;
        const grouped = groups.get(key) ?? [];
        grouped.push(session);
        groups.set(key, grouped);
      }
    }

    const pendingGroups = [...groups.entries()];
    let nextGroup = 0;
    const worker = async (): Promise<void> => {
      while (!this.host.isStopped()) {
        const entry = pendingGroups[nextGroup++];
        if (!entry) return;
        const [groupKey, group] = entry;
        const first = group[0]!;
        const environment = environmentsById.get(first.environmentId)!;
        const sessionOwner = coordinatorEnvironmentIds.has(first.environmentId)
          ? ("coordinator" as const)
          : ("environment" as const);
        const unwatchedWorking = this.unwatchedWorkingEnvironments.has(first.environmentId);
        // A group whose last read failed stays untouched until its backoff
        // expires. Its environment is still withheld from the commit below:
        // publishing an aggregate built from a group we deliberately skipped
        // would report the unread agent as idle.
        if ((this.activityRetryAt.get(groupKey) ?? 0) > this.host.now()) {
          failedEnvironments.add(first.environmentId);
          continue;
        }
        // A stably idle group whose provider holds a qualified wakeup path is
        // not due yet. Its retained, confirmed observations still feed the
        // aggregate; nothing is re-announced because nothing was re-read.
        if (
          !this.observations.isGroupDue(groupKey) &&
          this.contributeRetainedGroup(activityByEnvironment, group, sessionOwner)
        ) {
          recurringWorkMetrics.cacheHit("native-activity-sweep");
          continue;
        }
        recurringWorkMetrics.cacheMiss("native-activity-sweep");
        /*
         * Captured before anything is read, including the bridge peek: a
         * dispatch that begins after this point makes every answer below
         * pre-dispatch evidence for that session, and it is refused rather
         * than allowed to overwrite the `working` the dispatch recorded.
         */
        const stopEpoch = stopEpochs.get(first.environmentId) ?? 0;
        const runtimeStillCurrent = () =>
          (this.stopEpochs.get(first.environmentId) ?? 0) === stopEpoch;
        let ticket = this.observations.beginRead(
          groupKey,
          group.map((session) => session.key),
        );
        let settledIdle = true;
        let nonProviderReadFailed = false;
        let provider: NativeAgentRuntimeProvider | undefined;
        // A read fenced by a dispatch or a runtime change holds no applicable
        // answer. Keep the session's retained contribution in the aggregate,
        // or withhold the environment's commit, rather than omit it.
        const fenceSession = (session: PersistedNativeAgentSession): void => {
          settledIdle = false;
          if (!this.contributeRetained(activityByEnvironment, session, sessionOwner)) {
            failedEnvironments.add(session.environmentId);
          }
        };
        const applyObservation = async (
          session: PersistedNativeAgentSession,
          activity: AgentActivityState,
          details: {
            readyForInput?: boolean;
            completionPending?: boolean;
            inlineQuestionIds?: readonly string[];
            contentRevision?: string;
            readTurnEnd?: () => Promise<TurnEnd>;
            providerObserved?: boolean;
          } = {},
        ): Promise<void> => {
          if (!runtimeStillCurrent() || !this.observations.accepts(ticket, session.key)) {
            fenceSession(session);
            return;
          }
          const previous = this.observedSessionActivity.get(session.key);
          const recorded = await this.recordActivity(
            activityByEnvironment,
            session,
            activity,
            Boolean(environment.prRecheckAfterAgentCompletionArmedAt),
            sessionOwner,
            details.readyForInput,
            () => runtimeStillCurrent() && this.observations.accepts(ticket, session.key),
            details.completionPending,
            details.contentRevision,
            details.readTurnEnd,
            unwatchedWorking,
            details.providerObserved === true,
            details.inlineQuestionIds,
            this.plannedStopThatCut(session, environment, unwatchedWorking),
          );
          if (recorded.completed) completionCandidates.add(session.environmentId);
          if (recorded.attentionRecorded) attentionRecordedEnvironments.add(session.environmentId);
          if (!runtimeStillCurrent() || !this.observations.accepts(ticket, session.key)) {
            fenceSession(session);
            return;
          }
          if (
            provider &&
            session.agent === "grok" &&
            activity === "idle" &&
            details.contentRevision !== undefined &&
            (previous?.providerSessionId !== session.providerSessionId ||
              previous.state !== "idle" ||
              previous.contentRevision !== details.contentRevision)
          ) {
            this.host.recordRevisedUsage?.(session, provider);
          }
          // Published after the edge is durable, so a storage failure above
          // leaves no fresh record contradicting the retained edge state.
          this.observations.record(ticket, {
            sessionKey: session.key,
            providerSessionId: session.providerSessionId,
            activity,
            ...(details.readyForInput !== undefined
              ? { readyForInput: details.readyForInput }
              : {}),
            pendingInteraction:
              activity === "waiting" || Boolean(details.inlineQuestionIds?.length),
          });
          if (activity !== "idle") settledIdle = false;
        };
        // A bridge known to be absent stays absent until something starts it,
        // and starting one always runs through `provider()`, which clears this.
        // Re-probing on every tick would mean a `docker exec` per container
        // every two seconds to re-learn an answer that cannot have changed.
        const applyBridgeGone = async (): Promise<void> => {
          for (const session of group) {
            await applyObservation(session, "idle", {
              readTurnEnd: this.bridgeLostTurn(session, unwatchedWorking),
            });
          }
        };
        if (this.providerRegistry.isBridgeKnownAbsent(groupKey)) {
          await applyBridgeGone();
          continue;
        }
        try {
          provider = await this.host.observeProvider(first);
          if (!runtimeStillCurrent()) {
            failedEnvironments.add(first.environmentId);
            continue;
          }
          if (!provider) {
            // No bridge is running for this environment, so no turn can be
            // executing. That is an answer, not a failure — recording it is
            // what retires a `working` indicator left behind by a crash.
            await applyBridgeGone();
            this.activityAttempts.delete(groupKey);
            this.activityRetryAt.delete(groupKey);
            this.providerRegistry.markBridgeAbsent(groupKey);
            this.observations.noteGroupObserved(groupKey, {
              settledIdle,
              wakeupQualified: false,
            });
            continue;
          }
          // Retire a stop tied to an older provider before a failed read can
          // evict this replacement and erase its cached connection identity.
          this.runtimeStopPending(first);
          // Results are fenced against the provider actually read from: a
          // replacement installed from here on makes them inert.
          ticket = this.observations.withCurrentGeneration(ticket);
          this.providerRegistry.clearBridgeAbsent(groupKey);
          for (const session of group) {
            provider.registerSession?.(session.providerSessionId, {
              origin: session.origin,
              interactionPolicy: session.interactionPolicy,
            });
          }
          // Batched where the provider can, bounded-concurrent per session
          // otherwise; see `readActivityGroup` for the fallback and failure
          // rules. Answers are applied one at a time, in completion order.
          const groupProvider = provider;
          const evidencePosition = new EvidencePositionAgreement();
          await readActivityGroup({
            provider,
            sessions: group,
            apply: async (session, { state: activity, observation }) => {
              evidencePosition.note(observation?.changeEvidence);
              if (!runtimeStillCurrent() || !this.observations.accepts(ticket, session.key)) {
                fenceSession(session);
                return;
              }
              if (activity === "missing") {
                // A stopping backend's sessions go with their bridge. Dropping
                // the row here would leave the next start no turn to explain.
                if (this.host.isStopped()) {
                  fenceSession(session);
                  return;
                }
                // Provider adapters may return `missing` only from an
                // authoritative existence read. Incremental activity/status
                // snapshots must surface uncertainty as provider unavailability.
                // Gone across a restart while working, its turn cannot have
                // finished; left alone, the aggregate would announce that it did.
                if (
                  sessionOwner === "environment" &&
                  unwatchedWorking &&
                  !this.observedSessionActivity.has(session.key) &&
                  hasUnsettledTurn(session) &&
                  !this.runtimeStopPending(session)
                ) {
                  await this.storage.recordEnvironmentSessionCompletion(
                    session.environmentId,
                    new Date(this.host.now()).toISOString(),
                    "agent_failed",
                    completionKey(session),
                    session.logicalSessionKey,
                    {
                      failureReason: turnFailureReason(
                        TURN_LOST,
                        this.plannedStopThatCut(session, environment, unwatchedWorking),
                      ),
                    },
                  );
                  attentionRecordedEnvironments.add(session.environmentId);
                }
                await this.storage.invalidateNativeAgentSession(
                  session.key,
                  session.providerSessionId,
                );
                this.observations.forget(session.key);
                settledIdle = false;
                return;
              }
              const questionEpoch = observation?.asyncQuestionEpoch;
              const questionIds = this.inlineQuestionCandidates(
                session,
                observation?.asyncQuestionItemIds ?? [],
                questionEpoch,
              );
              const questions = questionIds.length
                ? await this.pendingInlineQuestions(
                    session,
                    environment.projectId,
                    questionIds,
                  ).catch((error) => {
                    nonProviderReadFailed = true;
                    throw error;
                  })
                : { unanswered: [], shown: [] };
              const pendingIds = questions.shown;
              // A dispatch during the queue read (an answer, say) fences this
              // answer. Omitting the session would let the commit below
              // publish idle and clear its other questions' attention.
              if (!runtimeStillCurrent() || !this.observations.accepts(ticket, session.key)) {
                fenceSession(session);
                return;
              }
              this.inlineQuestionMemory.set(session.key, {
                providerSessionId: session.providerSessionId,
                unansweredIds: questions.unanswered,
                candidateIds: questionIds,
                ...(questionEpoch !== undefined ? { epoch: questionEpoch } : {}),
              });
              const taskInputDeclined =
                (activity === "waiting" || pendingIds.length > 0) &&
                (await this.declineOpeningTaskInput(session, groupProvider).catch(() => false));
              const inlineQuestionPending = !taskInputDeclined && pendingIds.length > 0;
              if (inlineQuestionPending && sessionOwner === "environment") {
                try {
                  await this.host.recordAsyncQuestionAttention(
                    session.environmentId,
                    session.key,
                    pendingIds,
                    session.logicalSessionKey,
                    session.agent,
                  );
                } catch (error) {
                  // A badge persistence failure is not evidence that the bridge
                  // or any session in this activity group is unhealthy.
                  log.warn("question.attention-record-failed", {
                    environmentId: session.environmentId,
                    error: formatLogError(error, { message: false }),
                  });
                }
              }
              // A rule that answered every parked request leaves the turn
              // running: no waiting edge, no attention badge for a card
              // nobody needs to see. Anything left still waits on the user.
              let observedActivity = taskInputDeclined ? "working" : activity;
              const ruleProvider = provider;
              if (activity === "waiting" && ruleProvider && this.host.applyPermissionRules) {
                const ruled = await this.host
                  .applyPermissionRules(session, ruleProvider)
                  .catch(() => null);
                if (ruled && ruled.answered > 0 && ruled.remaining === 0) {
                  observedActivity = "working";
                }
              }
              await applyObservation(session, observedActivity, {
                providerObserved: true,
                ...(observation?.readyForInput !== undefined
                  ? { readyForInput: observation.readyForInput }
                  : {}),
                ...(observation?.completionPending !== undefined
                  ? { completionPending: observation.completionPending }
                  : {}),
                ...(observation?.contentRevision !== undefined
                  ? { contentRevision: observation.contentRevision }
                  : {}),
                inlineQuestionIds: inlineQuestionPending ? pendingIds : [],
                readTurnEnd: async () => {
                  const outcome = session.turnOutcomes?.find(
                    (entry) => entry.requestId === latestRequestId(session),
                  );
                  if (outcome)
                    return outcome.outcome === "failed"
                      ? turnFailure({ text: outcome.error, failureKind: outcome.failureKind })
                      : "finished";
                  if (observation?.turnFailed === true)
                    return readTurnFailure(groupProvider, session.providerSessionId);
                  try {
                    const end = await readTurnTerminalEnd(groupProvider, session);
                    if (end !== "finished") return end;
                    return await readJournaledTurnEnd(groupProvider, session);
                  } catch (error) {
                    nonProviderReadFailed = true;
                    throw error;
                  }
                },
              });
            },
          });
          this.activityAttempts.delete(groupKey);
          this.activityRetryAt.delete(groupKey);
          // Change evidence rides the same per-bridge observation; the pull is
          // single-flight and its failures never affect the activity group.
          // A bridge that reports its spool position is read only when that
          // position moved (2033).
          try {
            this.options
              .changeTracking?.()
              ?.noteProviderObserved(provider, first.environmentId, evidencePosition.agreed());
          } catch {
            // Change tracking is best effort here; its own pull logs failures.
          }
          this.observations.noteGroupObserved(groupKey, {
            settledIdle:
              settledIdle &&
              !group.some(
                (session) =>
                  this.turnRecovery.hasCandidate(session.key) ||
                  this.usageLimitResend?.hasCandidate(session.key) === true,
              ),
            wakeupQualified: this.observationWakeupQualified(first.agent, provider),
          });
        } catch (error) {
          failedEnvironments.add(first.environmentId);
          this.observations.noteGroupFailed(groupKey);
          this.backOffActivityGroup(groupKey, error);
          // A queue or outcome read failure need not evict the activity
          // provider that owns pending dispatch evidence for the retry.
          if (provider && !nonProviderReadFailed) {
            this.providerRegistry.evict(first, provider);
          }
          log.warn("activity.reconcile-failed", {
            environmentId: first.environmentId,
            error: formatLogError(error, { message: false }),
          });
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(ACTIVITY_STATUS_CONCURRENCY, pendingGroups.length) }, () =>
        worker(),
      ),
    );
    if (this.host.isStopped()) return;

    // Every session has answered, so a tab opened from here on is not a turn
    // that ended across the restart, whatever its first answer says.
    for (const environmentId of this.unwatchedWorkingEnvironments) {
      const observedAll = (sessionsByEnvironment.get(environmentId) ?? []).every(
        (session) =>
          this.observedSessionActivity.get(session.key)?.providerSessionId ===
          session.providerSessionId,
      );
      if (observedAll) this.unwatchedWorkingEnvironments.delete(environmentId);
    }

    // An exact per-session completion must not wait for the environment-wide
    // aggregate to become idle: another tab using the same provider may still
    // be working. The command is backend-internal and only acts when durable
    // conflict-resolution intent is armed.
    for (const environmentId of completionCandidates) {
      this.pendingPrRefreshEnvironmentIds.add(environmentId);
    }
    const armedEnvironmentIds = new Set(
      environments
        .filter((environment) => Boolean(environment.prRecheckAfterAgentCompletionArmedAt))
        .map((environment) => environment.id),
    );
    for (const environmentId of this.pendingPrRefreshEnvironmentIds) {
      if (!armedEnvironmentIds.has(environmentId)) {
        this.pendingPrRefreshEnvironmentIds.delete(environmentId);
      }
    }
    await this.flushPendingPrRefreshNotifications();

    const liveSessionsByKey = new Map(
      sessions
        .filter((session) => environmentsById.has(session.environmentId))
        .map((session) => [session.key, session.providerSessionId]),
    );
    for (const [key, observed] of this.observedSessionActivity) {
      if (liveSessionsByKey.get(key) !== observed.providerSessionId) {
        this.observedSessionActivity.delete(key);
      }
    }
    for (const [key, memory] of this.inlineQuestionMemory) {
      if (liveSessionsByKey.get(key) !== memory.providerSessionId) {
        this.inlineQuestionMemory.delete(key);
      }
    }
    this.observations.retainSessions(liveSessionsByKey);
    this.observations.retainGroups(new Set(groups.keys()));

    for (const environment of environments) {
      if (failedEnvironments.has(environment.id)) continue;
      const hasRegisteredSessions = sessionsByEnvironment.has(environment.id);
      const previous = environment.agentActivitySources?.["native-agent"];
      if (!hasRegisteredSessions && !previous && !environment.hasWaitingNativeTab) continue;
      const sources = isEnvironmentReadyForAgents(environment)
        ? (activityByEnvironment.get(environment.id) ?? {})
        : {};
      const desiredState = aggregateAgentActivityState(sources);
      // Inline questions raise attention without changing the aggregate state.
      const hasWaitingNativeTab = Object.values(sources).some(
        (source) => source.state === "waiting" || source.inlineQuestion === true,
      );
      if (
        previous?.state === desiredState &&
        (environment.hasWaitingNativeTab === true) === hasWaitingNativeTab
      )
        continue;
      await this.storage
        .setEnvironmentAgentActivity(
          environment.id,
          desiredState,
          new Date().toISOString(),
          "native-agent",
          undefined,
          false,
          {
            hasWaitingNativeTab,
            completionAttention:
              !attentionRecordedEnvironments.has(environment.id) &&
              (!hasRegisteredSessions || environmentsWithUnknownSessions.has(environment.id)),
          },
        )
        .then(() => {
          if (desiredState !== "working") {
            this.unwatchedWorkingEnvironments.delete(environment.id);
            this.pendingAttentionEnvironments.delete(environment.id);
          }
        })
        .catch((error) => {
          log.warn("activity.persist-failed", {
            environmentId: environment.id,
            error: formatLogError(error, { message: false }),
          });
        });
    }
  }

  /**
   * The unanswered IDs, and those of them still shown. Manual Done only
   * dismisses that coordinator card: it never answers a parked request, and
   * clearing the mark shows the card again.
   */
  private async pendingInlineQuestions(
    session: PersistedNativeAgentSession,
    projectId: string,
    ids: readonly string[],
  ): Promise<{ unanswered: string[]; shown: string[] }> {
    const unanswered = await pendingAsyncQuestionIds(ids, session, (key) =>
      this.storage.getPromptQueue(key),
    );
    const conversationId = coordinatorConversationIdFromRuntimeId(session.environmentId);
    if (!unanswered.length || !conversationId) return { unanswered, shown: unanswered };
    const { cardIds } = this.storage.clientState.getCoordinatorActionMarks(
      projectId,
      conversationId,
    );
    if (!cardIds.length) return { unanswered, shown: unanswered };
    const done = new Set(cardIds);
    return { unanswered, shown: unanswered.filter((id) => !done.has(id)) };
  }

  /**
   * The inline question IDs the last sweep checked for this provider session
   * (the provider's reported history plus remembered evicted cards), or none
   * when no sweep has seen it yet. A dismissal of any of these must outlive
   * the dismissal bound, or its card would ask for attention again.
   */
  inlineQuestionCandidateIds(key: string, providerSessionId: string): readonly string[] {
    const memory = this.inlineQuestionMemory.get(key);
    return memory?.providerSessionId === providerSessionId ? memory.candidateIds : [];
  }

  /**
   * The question IDs to check for answers this sweep, oldest first.
   *
   * A provider reports a bounded history of question cards (Codex keeps the
   * newest {@link SESSION_ACTIVITY_BATCH_LIMITS.maxAsyncQuestionItemIds}).
   * Once that history is full, an ID missing from it may have been pushed out
   * by newer cards rather than withdrawn, and its card is still answerable in
   * the transcript. Keep such an ID while it is unanswered, whether or not a
   * Done mark hides it now. A history below the cap is complete, so an ID it
   * no longer lists was withdrawn (a rewind). So was every ID the bridge no
   * longer lists once its question epoch changes, full list or not.
   */
  private inlineQuestionCandidates(
    session: PersistedNativeAgentSession,
    reported: readonly string[],
    epoch: string | undefined,
  ): string[] {
    if (reported.length < SESSION_ACTIVITY_BATCH_LIMITS.maxAsyncQuestionItemIds) {
      return [...reported];
    }
    const memory = this.inlineQuestionMemory.get(session.key);
    if (memory?.providerSessionId !== session.providerSessionId) return [...reported];
    if (memory.epoch !== epoch) return [...reported];
    const listed = new Set(reported);
    const evicted = memory.unansweredIds.filter((id) => !listed.has(id));
    return [...evicted.slice(-MAX_EVICTED_INLINE_QUESTION_IDS), ...reported];
  }

  /**
   * Stage a session's retained observation into the aggregate, with no edge.
   *
   * Used where this pass holds no applicable answer for the session: its
   * group is not due, or its read was fenced by a dispatch. Returns false when
   * nothing is retained for the current provider session, in which case the
   * caller must withhold the environment's commit rather than publish an
   * aggregate that silently omits the session.
   */
  private contributeRetained(
    activityByEnvironment: Map<string, Record<string, NativeActivitySourceEntry>>,
    session: PersistedNativeAgentSession,
    owner: "environment" | "coordinator",
  ): boolean {
    const observed = this.observedSessionActivity.get(session.key);
    if (!observed || observed.providerSessionId !== session.providerSessionId) return false;
    if (owner === "environment") {
      const sources = activityByEnvironment.get(session.environmentId) ?? {};
      sources[session.key] = {
        state: observed.state,
        updatedAt: "1970-01-01T00:00:00.000Z",
        ...(observed.inlineQuestion ? { inlineQuestion: true as const } : {}),
      };
      activityByEnvironment.set(session.environmentId, sources);
    }
    return true;
  }

  /** A not-due group is skipped only when every session has a retained idle. */
  private contributeRetainedGroup(
    activityByEnvironment: Map<string, Record<string, NativeActivitySourceEntry>>,
    group: readonly PersistedNativeAgentSession[],
    owner: "environment" | "coordinator",
  ): boolean {
    const retained = group.every((session) => {
      const observed = this.observedSessionActivity.get(session.key);
      return (
        observed?.providerSessionId === session.providerSessionId &&
        observed.state === "idle" &&
        !this.turnRecovery.hasCandidate(session.key) &&
        !this.usageLimitResend?.hasCandidate(session.key)
      );
    });
    if (!retained) return false;
    for (const session of group) this.contributeRetained(activityByEnvironment, session, owner);
    return true;
  }

  /**
   * Whether a stably idle group of this provider may back off right now: the
   * capability matrix names a push path for externally started work *and* the
   * provider reports that path live (an OpenCode event stream that is
   * connected, not reconnecting). Everything else keeps every sweep.
   */
  private observationWakeupQualified(
    agent: BuildPipelineAgent,
    provider: NativeAgentRuntimeProvider,
  ): boolean {
    return (
      nativeAgentObservationCapabilities(agent)?.idleBackoffWakeup === "provider-event-stream" &&
      provider.observationStreamLive?.() === true
    );
  }

  /**
   * The shared observation for one session, reading only when the retained
   * one does not satisfy the demand.
   *
   * This is the entry point for consumers that need to know whether a
   * session is busy — workflows and queues (step 08), mail, the coordinator —
   * instead of issuing their own provider read. It never starts a bridge,
   * attaches, hydrates or touches liveness: a miss wakes the session's group
   * and runs (or queues one follow-up) activity sweep, which uses the no-touch
   * observer path. `requirePostDispatch` refuses any answer read before the
   * latest dispatch to the session, so a cached pre-dispatch idle can never
   * advance a pipeline. A failed read answers `recovering`, never idle.
   */
  async observeSessionActivity(
    input: { environmentId: string; agent: BuildPipelineAgent; logicalSessionKey: string },
    demand: NativeAgentObservationDemand = {},
  ): Promise<NativeAgentObservationView> {
    if (this.host.isStopped()) return { freshness: "unknown", postDispatch: false };
    // Captured before any await: only a sweep that starts after this demand
    // can answer it if the retained observation does not.
    const demandedAfter = this.activityScanNumber;
    const key = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    const session = await this.storage.getNativeAgentSession(key);
    if (!session) return { freshness: "unknown", postDispatch: false };
    const retained = this.observations.view(key, session.providerSessionId);
    if (observationSatisfies(retained, demand)) {
      recurringWorkMetrics.cacheHit("native-activity-sweep");
      return retained;
    }
    this.observations.wakeGroup(
      nativeAgentObservationGroupKey(input.environmentId, input.agent),
      "demand",
    );
    await this.reconcileAgentActivity({ startedAfter: demandedAfter });
    return this.observations.view(key, session.providerSessionId);
  }

  /** Wake one environment's provider group(s) for the next sweep. */
  wakeObservation(
    environmentId: string,
    reason: NativeAgentObservationWakeReason,
    agent?: BuildPipelineAgent,
  ): void {
    this.observations.wakeEnvironment(environmentId, reason, agent);
  }

  /** Content-free observer state for diagnostics and the client's gap anchor. */
  observationStatus(): NativeAgentObservationStatus & { stamp: ViewRevisionStamp } {
    return { ...this.observations.status(), stamp: this.observations.stamp() };
  }

  /** Stage one session's observed state into the per-environment aggregate. */
  private async recordActivity(
    activityByEnvironment: Map<string, Record<string, NativeActivitySourceEntry>>,
    session: PersistedNativeAgentSession,
    state: AgentActivityState,
    countUnknownIdleAsCompletion: boolean,
    /**
     * A coordinator runtime is observed like any session but owns none of the
     * environment bookkeeping: there is no row to record a completion against
     * and no aggregate to publish. Its transition is still reported, which is
     * what wakes held worker mail.
     */
    owner: "environment" | "coordinator" = "environment",
    readyForInput?: boolean,
    stillApplicable?: () => boolean,
    completionPending?: boolean,
    contentRevision?: string,
    /**
     * How the turn this edge ends ended, asked only on a completion edge:
     * the activity observation's `turnFailed`, or for a provider that keeps a
     * failure off its lifecycle, a read of the turn's outcome. Also asked for
     * a session first answering idle where `unwatchedWorking` holds; there a
     * successful end also belongs to the session the sweep identified.
     */
    readTurnEnd?: () => Promise<TurnEnd>,
    unwatchedWorking = false,
    providerObserved = false,
    inlineQuestionIds: readonly string[] = [],
    plannedStop?: PlannedStopExplanation,
  ): Promise<{ completed: boolean; attentionRecorded: boolean }> {
    // A stopping backend's agents go down with it. The turn's durable `active`
    // state is left as it is, so the next start finds its end.
    if (this.host.isStopped()) return { completed: false, attentionRecorded: false };
    const observed = this.observedSessionActivity.get(session.key);
    const currentObservation =
      observed?.providerSessionId === session.providerSessionId ? observed : undefined;
    const previous = currentObservation?.state;
    // Readiness alone is ambiguous on older bridges. An explicit settled root
    // turn can ring while detached shells keep the environment working; an
    // owed continuation keeps its completion edge until the final result.
    const releasedCompletion =
      state === "working" && readyForInput === true && completionPending === false;
    const previousReleasedCompletion =
      previous === "working" &&
      currentObservation?.readyForInput === true &&
      currentObservation.completionPending === false;
    const durableAttentionEdge =
      (state === "waiting" &&
        previous !== "waiting" &&
        (currentObservation !== undefined || observed === undefined)) ||
      (completionPending !== true &&
        (state === "idle" || releasedCompletion) &&
        !previousReleasedCompletion &&
        (previous === "working" ||
          (state === "idle" &&
            observed === undefined &&
            countUnknownIdleAsCompletion &&
            !activityTurnSettled(session))));
    // PR reconciliation retains its narrower historical completion contract:
    // a parked waiting turn needs the user's attention, but it has not ended.
    //
    // Both flags key their "never seen before" case on `observed`, not on
    // `currentObservation`. Rotating a session's provider id is not a first
    // observation: this backend watched the previous turn under the old id, so
    // the idle that follows a rotation is already accounted for and must not be
    // replayed as a completion. `previous` still narrows to the current
    // provider session, which is what keeps a rotation from inheriting an edge.
    const completed =
      state === "idle" &&
      (previous === "working" ||
        (observed === undefined && countUnknownIdleAsCompletion && !activityTurnSettled(session)));
    // Persist the exact session edge before advancing the in-memory observation.
    // If storage fails, the provider group backs off and the next scan still
    // sees `previous === "working"`, so the durable completion is retried.
    const unwatchedTurnEnd =
      !durableAttentionEdge &&
      unwatchedWorking &&
      !activityTurnSettled(session) &&
      state === "idle" &&
      observed === undefined &&
      completionPending !== true;
    let attentionRecorded = false;
    if ((durableAttentionEdge || unwatchedTurnEnd) && owner === "environment") {
      const end = state === "waiting" ? undefined : ((await readTurnEnd?.()) ?? "finished");
      const failure = typeof end === "object" ? end : undefined;
      const reason =
        end === undefined ? "agent_waiting" : failure ? "agent_failed" : "agent_finished";
      if (this.host.isStopped() || (stillApplicable && !stillApplicable()))
        return { completed: false, attentionRecorded: false };
      // A turn the goal loop will follow up is not the agent finishing. The
      // loop rings once when it stops. A failure and an approval still ring.
      if (reason === "agent_finished" && this.host.goalHoldsTurnEnd?.(session.key)) {
        // The goal owns attention for this edge, including the aggregate's
        // restart fallback when no earlier sweep observed the turn.
        attentionRecorded = true;
      } else if (
        durableAttentionEdge ||
        reason === "agent_failed" ||
        (providerObserved && hasUnsettledTurn(session))
      ) {
        const stopped =
          reason === "agent_finished" && (end === "unproven" || (await this.turnStopped(session)));
        await this.storage.recordEnvironmentSessionCompletion(
          session.environmentId,
          new Date(this.host.now()).toISOString(),
          reason,
          state === "waiting" ? undefined : completionKey(session),
          session.logicalSessionKey,
          {
            stopped,
            ...(failure ? { failureReason: turnFailureReason(failure, plannedStop) } : {}),
          },
        );
        attentionRecorded = true;
      }
    }
    if (stillApplicable && !stillApplicable())
      return { completed: false, attentionRecorded: false };
    const turnState =
      (state === "idle" && completionPending !== true) || releasedCompletion ? "settled" : "active";
    if (turnState === "settled") this.host.noteTurnsSettled?.(session);
    if (
      session.activityTurn?.providerSessionId !== session.providerSessionId ||
      session.activityTurn.requestId !== latestRequestId(session) ||
      session.activityTurn.state !== turnState
    ) {
      await this.storage.recordNativeAgentActivityTurn(session, turnState);
    }
    if (stillApplicable && !stillApplicable()) return { completed: false, attentionRecorded };
    if (state === "idle" || releasedCompletion) {
      this.runtimeStopRequests
        .get(`${session.environmentId}\0${session.agent}`)
        ?.requests.delete(session.key);
    }
    const previousQuestion = currentObservation?.inlineQuestion;
    const firstId = inlineQuestionIds[0];
    const inlineQuestion: AgentPendingInteractionSummary | undefined = firstId
      ? {
          interactionId: `async-question:${firstId}`,
          kind: "question",
          label: "Question for you",
          count: inlineQuestionIds.length,
          since:
            previousQuestion?.interactionId === `async-question:${firstId}`
              ? previousQuestion.since
              : this.host.now(),
        }
      : undefined;
    const seenSince = new Map(
      currentObservation?.inlineQuestions?.map((item) => [item.id, item.since]),
    );
    const inlineQuestions = inlineQuestionIds.map((id) => ({
      id,
      since: seenSince.get(id) ?? this.host.now(),
    }));
    this.observedSessionActivity.set(session.key, {
      providerSessionId: session.providerSessionId,
      state,
      ...(inlineQuestion ? { inlineQuestion, inlineQuestions } : {}),
      ...(readyForInput !== undefined ? { readyForInput } : {}),
      ...(completionPending !== undefined ? { completionPending } : {}),
      ...(contentRevision !== undefined ? { contentRevision } : {}),
      ...(state !== "idle" && readyForInput !== true && currentObservation?.activeRequestId
        ? { activeRequestId: currentObservation.activeRequestId }
        : {}),
    });
    const resumedForegroundTurn =
      state === "working" && currentObservation?.readyForInput === true && readyForInput !== true;
    const contentChanged =
      contentRevision !== undefined &&
      currentObservation?.contentRevision !== undefined &&
      currentObservation.contentRevision !== contentRevision;
    const waitingContentChanged = state === "waiting" && contentChanged;
    if (
      (previous !== state && (previous === "waiting" || state === "waiting")) ||
      waitingContentChanged
    ) {
      this.host.forgetPendingInteractions(session.key);
    }
    const changedQuietContent =
      contentChanged && (state === "idle" || readyForInput === true || state === "waiting");
    const questionChanged =
      previousQuestion?.interactionId !== inlineQuestion?.interactionId ||
      previousQuestion?.count !== inlineQuestion?.count;
    if (previous === state && (resumedForegroundTurn || changedQuietContent || questionChanged)) {
      /*
       * A question changed or the view of a quiet session changed without a
       * transition: a Claude background task reported, a Codex async question
       * or late command change landed. Announce it in the same stamp
       * sequence, so an idle view that reads less often is told to read and
       * a missed announcement still shows as a gap. Resuming a released
       * composer also wakes the view, even if background work kept aggregate
       * activity working. Subsequent running content changes stay silent:
       * the view has returned to its responsive cadence.
       */
      this.options.onObservationInvalidation?.({
        observation: this.observations.nextStamp(),
        environmentId: session.environmentId,
        sessionKey: session.key,
        providerSessionId: session.providerSessionId,
        state,
        owner,
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
        cause: "content-revision",
      });
    }
    if (previous !== state) {
      const observation = this.observations.nextStamp();
      this.options.onActivityTransition?.({
        observation,
        environmentId: session.environmentId,
        sessionKey: session.key,
        providerSessionId: session.providerSessionId,
        previousState: previous,
        state,
        owner,
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
      });
    }
    const released = state === "working" && readyForInput === true;
    const turnWasRunning =
      previous === "waiting" ||
      (previous === "working" && currentObservation?.readyForInput !== true);
    if ((released && turnWasRunning) || resumedForegroundTurn) {
      this.options.onBackgroundTurnEdge?.({
        turn: released ? "ended" : "resumed",
        environmentId: session.environmentId,
        sessionKey: session.key,
        logicalSessionKey: session.logicalSessionKey,
        owner,
      });
    }
    // Incomplete-turn recovery keys its candidates on these applied edges.
    this.turnRecovery.noteActivity(session, state, previous);
    this.usageLimitResend?.noteActivity(session, state, previous);
    if (owner === "environment") {
      const sources = activityByEnvironment.get(session.environmentId) ?? {};
      sources[session.key] = {
        state,
        // Only the state matters for this in-memory aggregate. A real timestamp
        // is supplied once per committed environment.
        updatedAt: "1970-01-01T00:00:00.000Z",
        ...(inlineQuestion ? { inlineQuestion: true as const } : {}),
      };
      activityByEnvironment.set(session.environmentId, sources);
    }
    return { completed: completed && owner === "environment", attentionRecorded };
  }

  /** Deliver pending completion notifications with the same bound as status IO. */
  private async flushPendingPrRefreshNotifications(): Promise<void> {
    const environmentIds = [...this.pendingPrRefreshEnvironmentIds];
    let nextEnvironment = 0;
    const worker = async (): Promise<void> => {
      while (!this.host.isStopped()) {
        const environmentId = environmentIds[nextEnvironment++];
        if (!environmentId) return;
        try {
          await this.invoke("pr_monitor_agent_turn_completed", { environmentId });
          this.pendingPrRefreshEnvironmentIds.delete(environmentId);
        } catch (error) {
          log.warn("pr-refresh.schedule-failed", {
            environmentId,
            error: formatLogError(error, { message: false }),
          });
        }
      }
    };
    await Promise.all(
      Array.from(
        {
          length: Math.min(ACTIVITY_STATUS_CONCURRENCY, environmentIds.length),
        },
        () => worker(),
      ),
    );
  }

  /**
   * Push a failing group's next read out geometrically.
   *
   * Without this an environment whose bridge cannot be reached is retried
   * thirty times a minute forever, each attempt re-resolving a connection and
   * emitting a warning. Mirrors the prompt queue's backoff so the two paths
   * degrade the same way.
   */
  private backOffActivityGroup(groupKey: string, error: unknown): void {
    const attempts = (this.activityAttempts.get(groupKey) ?? 0) + 1;
    this.activityAttempts.set(groupKey, attempts);
    const backoff = Math.min(
      ACTIVITY_RETRY_CEILING_MS,
      ACTIVITY_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 8),
    );
    const retryAfterMs = error instanceof ProviderUnavailableError ? (error.retryAfterMs ?? 0) : 0;
    this.activityRetryAt.set(groupKey, this.host.now() + Math.max(backoff, retryAfterMs));
  }

  async reconcileInitialLaunch(environmentId: string): Promise<void> {
    if (this.host.isStopped()) return;
    const existing = this.launchTasks.get(environmentId);
    if (existing) {
      // That pass may have read the environment before what prompted this call
      // (setup finishing). Run once more after it, or the launch waits for the
      // next sweep with nothing on screen.
      this.launchRerunRequests.add(environmentId);
      return existing;
    }
    const task = this.reconcileInitialLaunchOnce(environmentId)
      .finally(() => {
        if (this.launchTasks.get(environmentId) === task) {
          this.launchTasks.delete(environmentId);
        }
      })
      .then(() =>
        this.launchRerunRequests.delete(environmentId)
          ? this.reconcileInitialLaunch(environmentId)
          : undefined,
      );
    this.launchTasks.set(environmentId, task);
    return task;
  }

  private async reconcilePendingLaunches(): Promise<number> {
    if (this.host.isStopped()) return 0;
    const now = Date.now();
    const environments = await this.storage.loadEnvironments();
    if (this.host.isStopped()) return 0;
    const live = new Set(
      environments
        .filter((environment) => !environment.deletionRequestedAt)
        .map((environment) => environment.id),
    );
    // A coordinator conversation or bug report has no environment row. Its
    // provider is live while its runtime resolves; pruning it anyway disposed
    // a provider an ensure was still using (an OpenCode 2 coordinator's first
    // session, waiting on its server's cold start, failed as "disposed").
    for (const id of this.providerRegistry.cachedEnvironmentIds()) {
      if (live.has(id) || !(await runtimeStillLive(this.storage, id))) continue;
      live.add(id);
    }
    if (this.host.isStopped()) return 0;
    await this.providerRegistry.prune(live);
    if (this.host.isStopped()) return 0;
    const pending = environments.filter(
      (environment) =>
        environment.pendingAgentLaunch &&
        (environment.status === "creating" || environment.status === "running"),
    );
    await Promise.allSettled(
      pending
        .filter((environment) => (this.launchRetryAt.get(environment.id) ?? 0) <= now)
        .map((environment) => this.reconcileInitialLaunch(environment.id)),
    );
    return pending.length;
  }

  /** A fresh, confirmed observation says the session cannot take this head now. */
  queueSessionObservedBusy(
    environmentId: string,
    agent: BuildPipelineAgent,
    logicalSessionKey: string,
    head: unknown,
  ): boolean {
    const requestId =
      head && typeof head === "object"
        ? (queueString(head as Record<string, unknown>, "requestId") ??
          queueString(head as Record<string, unknown>, "id"))
        : undefined;
    // An async-question answer is delivered *into* a running Codex turn.
    if (agent === "codex" && requestId && nativeAsyncQuestionItemId(requestId)) return false;
    const key = nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey);
    const observed = this.observedSessionActivity.get(key);
    if (!observed) return false;
    const view = this.observations.view(key, observed.providerSessionId);
    const record = view.record;
    if (
      !record ||
      // Only the provider's own confirmation. The `working` a dispatch records
      // at acceptance is not evidence the turn is still running: a turn that
      // finished before the next sweep must still release its queue here.
      record.source !== "provider" ||
      view.freshness === "recovering" ||
      view.ageMs === undefined ||
      view.ageMs > QUEUE_BUSY_OBSERVATION_MAX_AGE_MS ||
      record.activity !== observed.state
    ) {
      return false;
    }
    return (
      record.activity === "waiting" ||
      (record.activity === "working" && record.readyForInput !== true)
    );
  }

  private async declineOpeningTaskInput(
    session: PersistedNativeAgentSession,
    provider: NativeAgentRuntimeProvider,
  ): Promise<boolean> {
    const interactions = provider.interactions;
    if (!interactions || session.origin !== "interactive-native") return false;
    const environment = await this.storage.getEnvironment(session.environmentId);
    const opening = environment?.openingInteraction;
    if (
      opening?.mode !== "task" ||
      opening.sessionKey !== session.key ||
      opening.providerSessionId !== session.providerSessionId ||
      opening.requestId !== latestModelRequestId(session) ||
      latestTurnStopped(session) ||
      activityTurnSettled(session) ||
      openingTurnHasOutcome(session, opening.requestId)
    )
      return false;

    const { requests } = await interactions.listPendingInteractions(session.providerSessionId);
    let allDeclined = requests.length > 0;
    for (const request of requests) {
      if (
        agentInteractionPolicyAction(UNATTENDED_AGENT_INTERACTION_POLICY, request.kind) !==
        "decline-and-continue"
      ) {
        allDeclined = false;
        continue;
      }
      // The interaction read can race a turn ending and a follow-up starting.
      const current = await this.storage.getNativeAgentSession(session.key);
      if (
        !current ||
        current.providerSessionId !== session.providerSessionId ||
        latestModelRequestId(current) !== opening.requestId ||
        latestTurnStopped(current) ||
        activityTurnSettled(current) ||
        openingTurnHasOutcome(current, opening.requestId)
      )
        return false;
      const result = await interactions.resolveInteraction(session.providerSessionId, request.id, {
        version: AGENT_INTERACTION_CONTRACT_VERSION,
        sessionId: session.providerSessionId,
        interactionId: request.id,
        action: "decline",
        // The bridge stamped the request, and its clock may run ahead of ours.
        resolvedAt: Math.max(this.host.now(), request.createdAt),
      });
      allDeclined &&= result.result === "applied" || result.result === "already-resolved";
    }
    return allDeclined;
  }

  private async reconcileInitialLaunchOnce(environmentId: string): Promise<void> {
    if (this.host.isStopped()) return;
    const environment = await this.storage.getEnvironment(environmentId);
    if (
      !environment ||
      !environment.pendingAgentLaunch ||
      (environment.status !== "creating" && environment.status !== "running")
    ) {
      return;
    }
    const config = await this.storage.loadConfig();
    const repository = await this.storage.getRepositoryConfig(environment.projectId);
    // Resolve the same inherited settings contract the renderer uses to label
    // the durable startup projection. Launching and attachment staging are now
    // backend-owned for every mode.
    const tiers = {
      environment: environment.agentSettings,
      repository: repository.agentSettings,
      global: config.global.agentSettings,
    };
    const configuredLaunch = resolveStartupLaunchFromSettings(tiers);
    const prompt = environment.initialPrompt?.trim();
    const reservedAgent = prompt
      ? this.storage.getStartupNativeReservation(environment)
      : undefined;
    const agent = reservedAgent ?? environment.initialAgentPlatform ?? configuredLaunch.agent;

    const logicalSessionKey = `env-${environment.id}:${STARTUP_AGENT_TAB_ID}`;
    // One resolver for the whole chain. This used to read the repository's
    // single `defaultModel` for *whatever* agent launched, so a model id
    // belonging to one platform's catalogue could be sent to another; a model
    // now travels only down its own platform column.
    const resolved = resolveAgentPlatformSettings(tiers, agent);
    // Tmux mode is experimental: a stored `tmux` launches on the Agent SDK
    // unless `global.experimentalTmux` is on.
    const claudeNativeBackend = effectiveClaudeNativeBackend(
      resolveAgentPlatformSettings(tiers, "claude").claudeNativeBackend,
      isTmuxModeEnabled(config.global),
    );
    const selectedModel = environment.initialAgentModel ?? resolved.model;
    // The Claude catalogue exposes Sonnet through its stable alias. Stored
    // release ids remain valid preferences but must be dispatched as that alias.
    const model =
      agent === "claude" &&
      resolveCatalogModelId("claude", [{ id: "sonnet" }], selectedModel) === "sonnet"
        ? "sonnet"
        : selectedModel;
    const requestedEffort = environment.initialReasoningEffort ?? resolved.reasoningEffort;
    // Same one-shot-over-tier rule as the two above: a launcher that offered a
    // Fast/Normal control for this run must win over the platform's durable
    // setting, or the choice the user made in the dialog is silently ignored.
    const fastMode = environment.initialFastMode ?? resolved.fastMode;
    const conversationMode = environment.initialConversationMode;
    const parameterValues = agent === "claude" ? claudeNativeParameterValues(resolved) : undefined;
    const nativeProviderLaunch =
      reservedAgent !== undefined ||
      (resolved.mode === "native" && !(agent === "claude" && claudeNativeBackend === "tmux"));
    // A native opening prompt checks after the provider resolves the model.
    // An unlocked preselection and a terminal launch have no such session.
    const initialAttachments = environment.initialPromptAttachments ?? [];
    const hasInitialWork = Boolean(prompt || initialAttachments.length > 0);
    const reasoningEffort =
      nativeProviderLaunch && hasInitialWork
        ? requestedEffort
        : await resolveLaunchEffort(agent, requestedEffort, model, async () => {
            // Only Persistent on Codex reaches this read. The environment
            // catalogue answers from the host login's cache, which a host
            // bridge shares, so a local launch only asks a bridge already
            // running. A container signs in separately: its bridge is started
            // to answer, and one that cannot be reached leaves nothing to
            // establish support with.
            const target = {
              environmentId: environment.id,
              agent: "codex" as const,
              logicalSessionKey,
            };
            const provider =
              environment.environmentType === "local"
                ? await this.host.observeProvider(target).catch(() => undefined)
                : await this.providerRegistry.resolve(target, "read");
            return loginScopedModelCatalog(provider, () =>
              this.invoke<AgentModel[]>("get_native_agent_model_catalog", {
                environmentId: environment.id,
              }),
            )();
          });

    if (
      agent === "grok" &&
      !nativeProviderLaunch &&
      environment.interactionMode &&
      (environment.initialPrompt?.trim() || environment.initialPromptAttachments?.length)
    ) {
      await this.storage.updateEnvironment(environment.id, {
        pendingAgentLaunch: false,
        startupAgentSession: {
          tabId: STARTUP_AGENT_TAB_ID,
          agent,
          style: "terminal",
          status: "error",
          error:
            "Grok Terminal cannot start with a prompt or attachments. Open a Native tab to send the opening prompt.",
        },
      });
      return;
    }

    const launchGeneration = environment.startupLaunchGeneration ?? 0;
    const stillPending = (current: Environment) =>
      current.pendingAgentLaunch === true &&
      (current.startupLaunchGeneration ?? 0) === launchGeneration;
    if (!nativeProviderLaunch) {
      try {
        const startupSession = environment.startupAgentSession;
        await this.storage.ensureTerminalJobTab({
          environmentId: environment.id,
          tabId: STARTUP_AGENT_TAB_ID,
          type: agent === "claude" && claudeNativeBackend === "tmux" ? "claude-tmux" : agent,
          // A restored renderer must not attach to a PTY identity left by a
          // previous backend generation while this launch is still pending.
          ...(startupSession?.status === "starting" && startupSession.style === "terminal"
            ? {}
            : { terminalSessionId: null }),
        });
        if (
          !startupSession ||
          startupSession.tabId !== STARTUP_AGENT_TAB_ID ||
          startupSession.agent !== agent ||
          startupSession.style !== "terminal" ||
          startupSession.model !== model ||
          startupSession.reasoningEffort !== reasoningEffort ||
          startupSession.status !== "starting"
        ) {
          await this.storage.updateEnvironment(
            environment.id,
            {
              startupAgentSession: {
                tabId: STARTUP_AGENT_TAB_ID,
                agent,
                style: "terminal",
                model,
                reasoningEffort,
                status: "starting",
              },
            },
            stillPending,
          );
        }
        if (!isEnvironmentReadyForAgents(environment)) return;

        let prompt = environment.initialPrompt?.trim() ?? "";
        const attachments = environment.initialPromptAttachments ?? [];
        if (attachments.length > 0) {
          const saved = await this.invoke<SavedInitialPromptAttachment[]>(
            "write_initial_prompt_attachments",
            {
              environmentId: environment.id,
              attachments: attachments.map(({ id, name, base64Data }) => ({
                id,
                name,
                base64Data,
              })),
            },
          );
          prompt = buildInitialPromptWithAttachmentReferences(prompt, saved);
          // Staging is a durable step of this launch. Persist the rewritten
          // prompt and consume the bodies before starting the PTY so a retry
          // reuses the same workspace files instead of creating another batch.
          await this.storage.updateEnvironment(
            environment.id,
            {
              initialPrompt: prompt,
              initialPromptAttachments: undefined,
            },
            stillPending,
          );
        }

        // The interaction mode is told to the agent, never saved into the
        // stored prompt: that is the user's own text.
        prompt = withEnvironmentInteraction(prompt, environment.interactionMode);
        // With a prompt the agent starts on work by itself. Without one it waits
        // for a person, whose tab this then is.
        const preventPlanMode = turnPreventsPlanMode({
          interactionMode: environment.interactionMode,
          byPerson: !prompt,
        });
        if (agent === "claude" && claudeNativeBackend === "tmux") {
          await this.invoke("launch_terminal_job", {
            requestId: "startup-" + launchGeneration,
            environmentId: environment.id,
            tabId: STARTUP_AGENT_TAB_ID,
            tabType: "claude-tmux",
            initialPrompt: prompt || undefined,
            model,
            reasoningEffort,
            fastMode,
            ...(preventPlanMode ? { preventPlanMode } : {}),
            activateTab: "setup-handoff",
          });
        } else {
          const command = buildTerminalAgentLaunchCommand({
            tabType: agent,
            initialPrompt:
              (await withShellLaunchNotes(this.storage, environment.id, prompt)) || undefined,
            model,
            reasoningEffort,
            fastMode,
            preventPlanMode,
          });
          if (!command) throw new Error(`${agent} does not support terminal launch`);
          await this.invoke("launch_terminal_job", {
            requestId: "startup-" + launchGeneration,
            environmentId: environment.id,
            tabId: STARTUP_AGENT_TAB_ID,
            tabType: agent,
            data: `${command}\n`,
            activateTab: "setup-handoff",
          });
        }

        await this.storage.updateEnvironment(
          environment.id,
          {
            ...(prompt && environment.interactionMode && !environment.openingInteraction
              ? {
                  openingInteraction: {
                    requestId: tabInitialPromptRequestId(environment.id, STARTUP_AGENT_TAB_ID),
                    mode: environment.interactionMode,
                  },
                }
              : {}),
            pendingAgentLaunch: false,
            initialAgentPlatform: undefined,
            initialAgentModel: undefined,
            initialReasoningEffort: undefined,
            initialFastMode: undefined,
            initialConversationMode: undefined,
            initialPromptAttachments: undefined,
            initialPromptPresentation: undefined,
            startupAgentSession: undefined,
          },
          stillPending,
        );
        this.launchRetryAt.delete(environment.id);
      } catch (error) {
        const uncertain = error instanceof PromptRejectedError;
        if (uncertain) this.launchRetryAt.delete(environment.id);
        else this.launchRetryAt.set(environment.id, Date.now() + LAUNCH_RETRY_MS);
        await this.storage.updateEnvironment(
          environment.id,
          {
            ...(uncertain ? { pendingAgentLaunch: false } : {}),
            startupAgentSession: {
              tabId: STARTUP_AGENT_TAB_ID,
              agent,
              style: "terminal",
              model,
              reasoningEffort,
              status: "error",
              error: uncertain
                ? "Inspect the startup tab before sending any more work."
                : "Agent launch failed; the backend will retry.",
            },
          },
          stillPending,
        );
        throw error;
      }
      return;
    }

    // Publishing runs inside the same failure handling as the launch itself. A
    // throw here (an unwritable layout file, a root over the size bound) would
    // otherwise escape before the catch below records the durable error and
    // arms `launchRetryAt`, leaving the two-second sweep retrying forever with
    // no backoff and nothing for the renderer to surface.
    try {
      const ready = isEnvironmentReadyForAgents(environment);
      const preselectOptions = hasInitialWork
        ? { lockPlatform: true as const }
        : {
            initialAgentPlatform: agent,
            ...(model ? { initialAgentModel: model } : {}),
            ...(reasoningEffort ? { initialReasoningEffort: reasoningEffort } : {}),
            ...(conversationMode ? { initialConversationMode: conversationMode } : {}),
            ...(typeof fastMode === "boolean" ? { initialFastMode: fastMode } : {}),
          };

      const startupSession = environment.startupAgentSession;
      if (
        !startupSession ||
        startupSession.agent !== agent ||
        startupSession.style !== "native" ||
        startupSession.status !== "starting"
      ) {
        const updated = await this.storage.updateEnvironment(
          environment.id,
          {
            startupAgentSession: {
              tabId: STARTUP_AGENT_TAB_ID,
              agent,
              style: "native",
              model,
              reasoningEffort,
              status: "starting",
            },
          },
          stillPending,
        );
        if (!stillPending(updated)) return;
      }
      if (!ready) {
        if (prompt) {
          await this.storage.ensureStartupNativeAgentTab({
            environmentId: environment.id,
            agent,
            lockPlatform: true,
            launchGeneration,
            reserveEarly: true,
          });
        }
        return;
      }

      // A prompt-less launch waits for setup, so the setup terminal stays first
      // and alone until it has done its work. It stays unassigned so the user
      // can still change the preselected model before the first send.
      const startupLayout = await this.storage.ensureStartupNativeAgentTab({
        environmentId: environment.id,
        agent,
        launchGeneration,
        ...preselectOptions,
      });
      if (!startupLayout) {
        const current = await this.storage.getEnvironment(environment.id);
        if (!current || !stillPending(current)) return;
      }

      if (!hasInitialWork) {
        // No opening prompt was submitted with the environment. Leave the tab
        // unlocked, keep the create-dialog model as a one-shot preselect, and
        // do not mint a provider session the user may never use.
        const publishedLayout = await this.storage.ensureStartupNativeAgentTab({
          environmentId: environment.id,
          agent,
          launchGeneration,
          activateOnSetupHandoff: true,
          ...preselectOptions,
        });
        await this.storage.updateEnvironment(
          environment.id,
          {
            pendingAgentLaunch: false,
            initialAgentPlatform: undefined,
            initialAgentModel: undefined,
            initialReasoningEffort: undefined,
            initialFastMode: undefined,
            initialConversationMode: undefined,
            initialPromptAttachments: undefined,
            initialPromptPresentation: undefined,
            startupAgentSession: publishedLayout
              ? undefined
              : {
                  tabId: STARTUP_AGENT_TAB_ID,
                  agent,
                  style: "native",
                  model,
                  reasoningEffort,
                  status: "running",
                  startedAt: new Date().toISOString(),
                },
          },
          stillPending,
        );
        this.launchRetryAt.delete(environment.id);
        return;
      }

      const files = initialAttachments.filter((attachment) => attachment.type === "file");
      // Images stay as base64 until the provider stages them inside the durable
      // dispatch lock. Files use the same lock through the preparation callback
      // below. Staging either kind before dispatch would let every supervisor
      // write a competing copy of the same startup attachment.
      const images = initialAttachments
        .filter((attachment) => attachment.type !== "file")
        .map((attachment) => ({
          filename: attachment.name,
          data: attachment.base64Data,
        }));
      const dispatchInput: DispatchNativeAgentPromptInput = {
        environmentId: environment.id,
        agent,
        logicalSessionKey,
        model,
        // A model the launch named is pinned. One read from the settings tiers
        // is an inherited default, which the runtime may replace when this
        // login cannot serve it (the shipped Codex `gpt-5.4` on a ChatGPT
        // login): otherwise every worker a coordinator launches with default
        // settings fails its first turn.
        modelSource: environment.initialAgentModel ? "explicit" : "default",
        reasoningEffort,
        ...(conversationMode ? { mode: conversationMode } : {}),
        ...(typeof fastMode === "boolean" ? { fastMode } : {}),
        ...(parameterValues ? { parameterValues } : {}),
        // A file-only turn needs non-blank text before its final workspace paths
        // can be resolved inside the dispatch lock below.
        prompt: prompt || (files.length > 0 ? "Use the attached file." : ""),
        requestId: tabInitialPromptRequestId(environment.id, STARTUP_AGENT_TAB_ID),
        images,
        ...(environment.initialPromptPresentation
          ? { initialPromptPresentation: environment.initialPromptPresentation }
          : {}),
      };
      const session =
        files.length > 0
          ? await this.host.dispatchPromptWithPreparation(dispatchInput, async () => {
              const saved = await this.invoke<SavedInitialPromptAttachment[]>(
                "write_initial_prompt_attachments",
                {
                  environmentId: environment.id,
                  attachments: files.map(({ id, name, base64Data }) => ({
                    id,
                    name,
                    base64Data,
                  })),
                },
              );
              return {
                dispatch: true,
                prompt: buildInitialPromptWithAttachmentReferences(prompt ?? "", saved),
              };
            })
          : await this.host.dispatchPrompt(dispatchInput);

      // The provider mapping is not enough to satisfy the launch: the user
      // needs a durable pane projection even if every renderer was inactive
      // throughout setup. Publish it before consuming the launch intent so a
      // crash at either boundary is safely retried and converges by stable id.
      const publishedLayout = await this.storage.ensureStartupNativeAgentTab({
        environmentId: environment.id,
        agent,
        launchGeneration,
        providerSessionId: session.providerSessionId,
        lockPlatform: true,
      });

      await this.storage.updateEnvironment(
        environment.id,
        {
          pendingAgentLaunch: false,
          initialAgentPlatform: undefined,
          initialAgentModel: undefined,
          initialReasoningEffort: undefined,
          initialFastMode: undefined,
          initialConversationMode: undefined,
          initialPromptAttachments: undefined,
          initialPromptPresentation: undefined,
          // Once the durable pane carries the provider session id, the snapshot
          // has no remaining reader and must reach a terminal state. Leaving it
          // set is not inert: every renderer keeps polling this environment for
          // the life of the app, and the launch effect keeps re-projecting a
          // startup tab the user has since closed.
          startupAgentSession:
            publishedLayout || reservedAgent
              ? undefined
              : {
                  tabId: STARTUP_AGENT_TAB_ID,
                  agent,
                  style: "native",
                  model,
                  reasoningEffort,
                  providerSessionId: session.providerSessionId,
                  status: "running",
                  startedAt: new Date().toISOString(),
                },
        },
        stillPending,
      );
      this.launchRetryAt.delete(environment.id);
    } catch (error) {
      // A rejection is the provider's verdict on this prompt, not a transient
      // fault: retrying it every ten seconds forever would never succeed and
      // leaves the environment hidden-mounted and polled for the life of the
      // app. Stop retrying and let the surfaced error stand.
      const terminal = error instanceof PromptRejectedError;
      log.warn("launch.startup-failed", {
        environmentId: environment.id,
        permanent: terminal,
        error: formatLogError(error, { message: false }),
      });
      if (!terminal) this.launchRetryAt.set(environment.id, Date.now() + LAUNCH_RETRY_MS);
      await this.storage.updateEnvironment(
        environment.id,
        {
          ...(terminal
            ? {
                pendingAgentLaunch: false,
                initialAgentPlatform: undefined,
                initialAgentModel: undefined,
                initialReasoningEffort: undefined,
                initialFastMode: undefined,
                initialConversationMode: undefined,
                initialPromptAttachments: undefined,
                initialPromptPresentation: undefined,
              }
            : {}),
          startupAgentSession: {
            tabId: STARTUP_AGENT_TAB_ID,
            agent,
            style: "native",
            model,
            reasoningEffort,
            status: "error",
            error: terminal
              ? `The agent rejected the initial prompt: ${error.message}`
              : "Agent launch failed; the backend will retry.",
          },
        },
        stillPending,
      );
      throw error;
    }
  }
}

/**
 * The end a provider keeps off its lifecycle: OpenCode reads idle after a
 * failed turn and keeps the error on the request's answer; Grok's bridge
 * journals a turn it cut short. Read only on a completion edge, from the latest
 * dispatched request's outcome, never a session touch. The user's own stop is
 * not a failure. An unavailable outcome must reject so the group retries
 * without consuming its completion edge.
 */
async function readTurnTerminalEnd(
  provider: NativeAgentRuntimeProvider,
  session: PersistedNativeAgentSession,
): Promise<TurnEnd> {
  const requestId = session.dispatchedRequestIds?.at(-1);
  if (!requestId || !provider.turnTerminalError) return "finished";
  const terminalError = await provider.turnTerminalError(session.providerSessionId, requestId);
  return turnEndFromTerminalError(terminalError);
}

/**
 * What the bridge's dispatch journal says about the end of the session's latest
 * request. `lost` means an earlier process of the bridge took it and left no
 * outcome: its turn was cut short, however idle the restored session reads.
 * Cursor, Grok and Pi restore such a session with no error, so this is the only
 * trace. Only `dispatched` rules that out: a failed read, or any other answer,
 * proves no success. The turn still rings as a finish, but replaces no failure.
 * OpenCode has no such journal: it never answers `lost`, and asking reads its
 * transcript.
 * Claude's restored dispatch claims also include successfully completed turns;
 * only its explicit interruption evidence can prove that a turn failed.
 */
async function readJournaledTurnEnd(
  provider: NativeAgentRuntimeProvider,
  session: PersistedNativeAgentSession,
): Promise<TurnEnd> {
  const requestId = session.dispatchedRequestIds?.at(-1);
  if (
    !["codex", "cursor", "grok", "pi", "antigravity"].includes(session.agent) ||
    !requestId ||
    !provider.dispatchStatus
  )
    return "finished";
  if (
    session.turnOutcomes?.some(
      (outcome) => outcome.requestId === requestId && outcome.outcome === "completed",
    )
  )
    return "finished";
  if (latestTurnStopped(session)) return "unproven";
  const status = await provider
    .dispatchStatus(session.providerSessionId, requestId)
    .catch(() => "unknown" as const);
  if (status === "lost") return TURN_LOST;
  return status === "dispatched" ? "finished" : "unproven";
}

function latestRequestId(session: PersistedNativeAgentSession): string | undefined {
  return session.pendingDispatch?.requestId ?? session.dispatchedRequestIds?.at(-1);
}

function latestModelRequestId(session: PersistedNativeAgentSession): string | undefined {
  return (
    session.pendingDispatch?.requestId ??
    session.lastDispatchedTurn?.modelRequestId ??
    latestRequestId(session)
  );
}

function openingTurnHasOutcome(session: PersistedNativeAgentSession, openingRequestId: string) {
  const latest = latestRequestId(session);
  return session.turnOutcomes?.some(
    ({ requestId }) => requestId === openingRequestId || requestId === latest,
  );
}

/** The user asked to stop the session's latest turn. */
function latestTurnStopped(session: PersistedNativeAgentSession): boolean {
  const requestId = latestRequestId(session);
  return requestId !== undefined && session.interruptedRequestIds?.includes(requestId) === true;
}

/** Positive durable activity evidence, rather than a missing outcome, proves a running turn. */
function hasUnsettledTurn(session: PersistedNativeAgentSession): boolean {
  const requestId = latestRequestId(session);
  return (
    latestTurnLeftActive(session) &&
    !session.turnOutcomes?.some((outcome) => outcome.requestId === requestId)
  );
}

/** The sweep last left the session's latest turn running, and nobody asked it to stop. */
function latestTurnLeftActive(session: PersistedNativeAgentSession): boolean {
  const requestId = latestRequestId(session);
  return (
    requestId !== undefined &&
    session.activityTurn?.state === "active" &&
    session.activityTurn.providerSessionId === session.providerSessionId &&
    session.activityTurn.requestId === requestId &&
    !latestTurnStopped(session)
  );
}

/** A turn no sweep saw end, whose failure was first read at or after `since`. */
function turnFailedSince(session: PersistedNativeAgentSession, since: number): boolean {
  const requestId = latestRequestId(session);
  return (
    latestTurnLeftActive(session) &&
    session.turnOutcomes?.some(
      (outcome) =>
        outcome.requestId === requestId &&
        outcome.outcome === "failed" &&
        Date.parse(outcome.observedAt) >= since,
    ) === true
  );
}

function activityTurnSettled(session: PersistedNativeAgentSession): boolean {
  return (
    session.activityTurn?.state === "settled" &&
    session.activityTurn.providerSessionId === session.providerSessionId &&
    session.activityTurn.requestId === latestRequestId(session)
  );
}

function completionKey(session: PersistedNativeAgentSession): string | undefined {
  const requestId = latestRequestId(session);
  return requestId
    ? JSON.stringify(["native-turn", session.key, session.providerSessionId, requestId])
    : undefined;
}
