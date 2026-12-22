import type { ClaudeDefaultModelResolver } from "../claude-default-model.js";
import {
  featureRuntime,
  featureRuntimeId,
  isFeatureRuntime,
  resolvePlanningAgent,
} from "../feature-runtime.js";
import {
  refreshProjectCheckoutForReader,
  type ProjectCheckoutReaderGit,
} from "../project-checkout-merge-follow.js";
import type { ProjectGitStatus } from "@orkestrator/protocol/coordinator";
import { linkFeatureTickets, readStoryTicket, writeStoryTicket } from "./tickets.js";
import { resolveAgentPlatformSettings } from "@orkestrator/protocol/agent-settings";
import type { AgentModel } from "@orkestrator/protocol/native-agent";
import { randomUUID } from "node:crypto";
import {
  featurePlanningConversationKey,
  FEATURE_PLANNING_LIMITS,
  FEATURE_PLANNING_RECORD_VERSION,
  boundRawResponse,
  createStoryCardsFromParsedState,
  createStoryRefinementPrompt,
  isActiveFeaturePlanningPhase,
  isFeaturePlanningRecord,
  isStartFeaturePlanningInput,
  isTerminalFeaturePlanningPhase,
  parseFeaturePlannerState,
  parseFeaturePlannerStateValue,
  parseStoryRefinement,
  parseStoryRefinementValue,
  selectFeaturePlannerPrompt,
  type ActiveFeaturePlanningPhase,
  type FeaturePlanningFailureCode,
  type FeaturePlanningRecord,
  type StartFeaturePlanningInput,
} from "@orkestrator/protocol/feature-planning";
import {
  workflowResultInstruction,
  workflowResultToolName,
  type WorkflowResultKind,
} from "@orkestrator/protocol/workflow-results";
import type { StructuredOutputProvider } from "@orkestrator/protocol/structured-output";
import {
  AmbiguousPromptDispatchError,
  createBuildPipelineProvider,
  readProviderStatus,
  type BridgeConnection,
  type BuildPipelineProvider,
} from "../build-pipeline/provider.js";
import type { ProviderActivityState } from "../agent-provider-contract.js";
import {
  FeaturePlanningFenceError,
  type FeaturePlan,
  type FeaturePlanMessage,
  type StorageService,
} from "../storage/index.js";
import type { Environment } from "../models.js";
import type { AgentToolConnection } from "../agent-tools.js";
import {
  type ArtifactTurnDispatch,
  beginWorkflowArtifactTurn,
  DEFAULT_WORKFLOW_DISCOVERY_MS,
  keyedSchedulingEnabled,
  type KeyedWorkflowOwner,
  type KeyedWorkflowServiceOptions,
  KeyedWorkflowSupervisor,
  settleArtifactDispatchTurn,
  type WorkflowReconcileReport,
  WorkflowResultRollout,
  type WorkflowResultService,
  type WorkflowSupervisorStatus,
  type WorkflowWakeReason,
} from "../workflows/index.js";
import type { PlanUsageState } from "../plan-usage/index.js";
import { resolveEnvironmentExecutionPolicy } from "../native-agent/index.js";
import { createAgentModelCatalogReader, resolveFastMode } from "../build-pipeline/index.js";
import { recurringWorkMetrics } from "../recurring/index.js";
import {
  discoverFeaturePlanning,
  featurePlanningObligation,
  type FeaturePlanningObligation,
} from "./planning-scheduling.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("feature");

type CommandInvoker = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const DEFAULT_POLL_MS = 1_000;
/** How long the environment may take to reach `running` before the turn fails. */
const ENVIRONMENT_READY_DEADLINE_MS = 15 * 60_000;
/** How long a dispatched turn may run before it is reported as stuck. */
const REPLY_DEADLINE_MS = 10 * 60_000;
/**
 * Grace period for an idle session with no new assistant message.
 *
 * A dispatch whose response was lost may never have reached the bridge. Without
 * this the record would sit in `running` until the reply deadline and then
 * claim the agent is still working about a session doing nothing.
 */
const IDLE_WITHOUT_REPLY_MS = 8_000;
/**
 * How often a turn past its reply deadline is asked again to stop. The record
 * stays `running` (and keeps the checkout reserved) until the provider
 * confirms the turn ended, so a planner never reads a checkout Git is changing.
 */
const EXPIRED_TURN_ABORT_INTERVAL_MS = 30_000;

/** Bridge transcript entry, validated before anything is read out of it. */
interface BridgeMessage {
  id: string;
  role: string;
  content?: string;
  parts?: Array<{ type?: string; content?: string }>;
  createdAt?: string;
  modelId?: string;
}

interface AssistantReply {
  id: string;
  content: string;
  modelId?: string;
}

/** Whether a planner's card differs from the saved story in anything its ticket holds. */
function storyTextChanged(
  saved: Pick<FeaturePlan["stories"][number], "title" | "description" | "acceptanceCriteria">,
  next: Pick<FeaturePlan["stories"][number], "title" | "description" | "acceptanceCriteria">,
): boolean {
  return (
    saved.title !== next.title ||
    saved.description !== next.description ||
    saved.acceptanceCriteria.length !== next.acceptanceCriteria.length ||
    saved.acceptanceCriteria.some(
      (criterion, index) => criterion !== next.acceptanceCriteria[index],
    )
  );
}

/** Whether admission answered with the bridge a cached provider already talks to. */
function sameBridge(a: PlanningBridgeConnection, b: PlanningBridgeConnection): boolean {
  return (
    a.agent === b.agent &&
    a.baseUrl === b.baseUrl &&
    a.authToken === b.authToken &&
    a.directory === b.directory
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * A failure the record should stop on rather than retry from the tick loop.
 *
 * Transient provider errors are left to the next tick; this marks the ones that
 * need a user decision.
 */
class DefiniteFeaturePlanningError extends Error {
  constructor(
    readonly code: FeaturePlanningFailureCode,
    readonly retryPhase: ActiveFeaturePlanningPhase,
    text: string,
  ) {
    super(text);
    this.name = "DefiniteFeaturePlanningError";
  }
}

function isBridgeMessage(value: unknown): value is BridgeMessage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    candidate.id.length <= FEATURE_PLANNING_LIMITS.maxIdLength &&
    typeof candidate.role === "string"
  );
}

function bridgeMessageContent(entry: BridgeMessage): string {
  if (entry.content?.trim()) return entry.content;
  return (entry.parts ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.content ?? "")
    .join("\n")
    .trim();
}

function assistantMessageIds(messages: readonly BridgeMessage[]): string[] {
  return messages
    .filter((entry) => entry.role === "assistant")
    .map((entry) => entry.id)
    .filter((id) => id.length <= FEATURE_PLANNING_LIMITS.maxIdLength)
    .slice(-FEATURE_PLANNING_LIMITS.maxBaselineAssistantIds);
}

/**
 * The newest assistant message the caller has not already seen.
 *
 * Identity comes from the baseline id set captured before dispatch, not from a
 * timestamp, so it survives a reload and a clock the backend does not own.
 */
function latestAssistantReply(
  messages: readonly BridgeMessage[],
  baseline: ReadonlySet<string>,
  accept?: (content: string) => boolean,
  createdAfter?: string,
): AssistantReply | null {
  const minimumCreatedAt = createdAfter ? Date.parse(createdAfter) : null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    if (!entry || entry.role !== "assistant") continue;
    // The baseline is deliberately bounded. Stop at its newest surviving
    // anchor instead of continuing into older, omitted history and mistaking
    // that history for this turn's response.
    if (baseline.has(entry.id)) break;
    if (minimumCreatedAt !== null) {
      const createdAt = entry.createdAt ? Date.parse(entry.createdAt) : Number.NaN;
      if (
        !Number.isFinite(minimumCreatedAt) ||
        !Number.isFinite(createdAt) ||
        createdAt < minimumCreatedAt
      )
        continue;
    }
    const content = bridgeMessageContent(entry);
    if (!content.trim()) continue;
    if (accept && !accept(content)) continue;
    return { id: entry.id, content, ...(entry.modelId ? { modelId: entry.modelId } : {}) };
  }
  return null;
}

/**
 * The `ProjectGitService` surface planning needs: refresh the checkout, then
 * hold a turn reservation (which refuses Git mutations) until the dispatch is
 * recorded, when the checkout busy predicate sees the record instead.
 */
export interface FeaturePlanningGit extends ProjectCheckoutReaderGit {
  status(projectId: string): Promise<ProjectGitStatus>;
  beginTurnAfterMergeSync(projectId: string): Promise<() => void>;
}

/** A local planning bridge as admitted by `start_local_<agent>_server_cmd`. */
export type PlanningBridgeConnection = BridgeConnection;

/** A resolved planning checkout, and the reservation held until dispatch is recorded. */
interface PlanningEnvironment {
  environment: Environment;
  release?: () => void;
}

export interface FeaturePlanningServiceOptions extends KeyedWorkflowServiceOptions {
  autoAdvance?: boolean;
  pollIntervalMs?: number;
  environmentReadyDeadlineMs?: number;
  replyDeadlineMs?: number;
  idleWithoutReplyMs?: number;
  projectGit?: FeaturePlanningGit;
  provider?: (environmentId: string) => Promise<BuildPipelineProvider>;
  /** Builds the provider for an admitted bridge; tests substitute a fake bridge. */
  createProvider?: (connection: PlanningBridgeConnection) => BuildPipelineProvider;
  workflowResults?: WorkflowResultService;
  workflowResultRollout?: WorkflowResultRollout;
  /** This backend's plan usage (`runtime.accounts.planUsage`); sessions report into it. */
  planUsage?: PlanUsageState;
  /** The model Claude's "Default" stands for in an environment (`readClaudeDefaultModel`). */
  claudeDefaultModel?: ClaudeDefaultModelResolver;
  resolveAgentToolConnection?: (
    environmentId: string,
    projectId: string,
    target: "host" | "container",
    resultKey: string,
    provider?: StructuredOutputProvider,
  ) => AgentToolConnection;
  /** Rejects when the environment's container cannot reach the agent tools server. */
  assertAgentToolsReachable?: (environmentId: string, stage: string) => Promise<void>;
  /** Planning turns' transcript-artifact grants (`workflows/artifact-turns.ts`). */
  artifactDispatch?: ArtifactTurnDispatch;
}

/**
 * Backend-owned controller for the feature/story planning conversation.
 *
 * The workflow used to live in `FeaturesView`, which only renders when no
 * environment is selected — so clicking into an environment unmounted it and
 * abandoned the in-flight reply, and a reload during the persist step destroyed
 * an answer the renderer was holding as its only copy. Here the record is
 * durable at every step, and the reply is written to it before anything is
 * applied to the plan.
 */
export class FeaturePlanningService implements KeyedWorkflowOwner {
  private cachedWorkflowRollout: WorkflowResultRollout | null = null;

  private get workflowRollout(): WorkflowResultRollout {
    this.cachedWorkflowRollout ??=
      this.options.workflowResultRollout ?? new WorkflowResultRollout(async () => undefined);
    return this.cachedWorkflowRollout;
  }

  private readonly locks = new Map<string, Promise<void>>();
  private readonly scheduledRuns = new Map<string, { pending: boolean; promise: Promise<void> }>();
  private readonly providers = new Map<string, BuildPipelineProvider>();
  /** The admitted bridge behind each cached local provider. */
  private readonly bridges = new Map<string, PlanningBridgeConnection>();
  /** Operation id → when its expired turn was last asked to stop. */
  private readonly expiryAborts = new Map<string, number>();
  /** Feature id → when the session was first seen idle with no new reply. */
  private readonly idleSince = new Map<string, number>();
  /** Feature id -> operation id requested for cancellation. */
  private readonly cancellationRequests = new Map<string, string>();
  /** Operation ids whose provider turn has already been aborted. */
  private readonly cancellationAborts = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickRun: { pending: boolean; promise: Promise<void> } | null = null;
  private stopped = false;
  /** Selected once: the keyed driver or the whole-store tick, never both. */
  private readonly keyed: boolean;
  private supervisor: KeyedWorkflowSupervisor<FeaturePlanningObligation> | null = null;

  constructor(
    private readonly storage: StorageService,
    private readonly invoke: CommandInvoker,
    private readonly options: FeaturePlanningServiceOptions = {},
  ) {
    this.keyed = options.keyedScheduling ?? keyedSchedulingEnabled("feature-planning");
  }

  async init(): Promise<void> {
    this.stopped = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.supervisor?.stop();
    this.supervisor = null;
    await this.adoptLegacyConversations().catch((error) => {
      log.warn("planning.legacy-adopt-failed", { error: formatLogError(error) });
    });
    if (this.options.autoAdvance === false) return;
    if (this.keyed) {
      // Non-blocking: the first discovery runs on the scheduler, so startup
      // never waits on a provider read.
      this.supervisor = this.createSupervisor();
      this.supervisor.start();
      return;
    }
    this.timer = setInterval(
      () => void this.requestTick(),
      this.options.pollIntervalMs ?? DEFAULT_POLL_MS,
    );
    this.timer.unref?.();
    // Deliberately not awaited: requestTick loops while the interval re-arms
    // it, so awaiting here would hold up backend startup for as long as ticks
    // keep exceeding the poll interval.
    void this.requestTick();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.supervisor?.stop();
    this.supervisor = null;
    await Promise.allSettled([
      ...this.locks.values(),
      ...[...this.scheduledRuns.values()].map((entry) => entry.promise),
      ...(this.tickRun ? [this.tickRun.promise] : []),
    ]);
    await Promise.allSettled([...this.providers.values()].map((provider) => provider.dispose?.()));
    this.providers.clear();
    this.bridges.clear();
    this.expiryAborts.clear();
    this.idleSince.clear();
    this.cancellationRequests.clear();
    this.cancellationAborts.clear();
  }

  /**
   * Attaches a planning exchange and returns immediately.
   *
   * Everything after this — environment, bridge, session, dispatch, reply,
   * parse, persist — is advanced by the tick loop, so the caller may go away.
   */
  async start(input: StartFeaturePlanningInput): Promise<FeaturePlanningRecord> {
    if (!isStartFeaturePlanningInput(input)) {
      throw new Error("Invalid feature planning request");
    }
    const plan = await this.storage.kanban.getFeaturePlan(input.featureId);
    if (!plan) throw new Error(`Feature plan not found: ${input.featureId}`);
    if (input.kind === "story") {
      const story = plan.stories.find((candidate) => candidate.id === input.storyId);
      if (!story) throw new Error(`Feature story not found: ${input.storyId}`);
    }
    // A caller that names no agent (the coordinator's launch_feature_plan) gets
    // an eligible one here, never a hard-coded default this host may refuse.
    const agent = input.agent ?? (await resolvePlanningAgent(this.storage, plan.agent));
    const timestamp = nowIso();
    const record: FeaturePlanningRecord = {
      version: FEATURE_PLANNING_RECORD_VERSION,
      operationId: input.operationId ?? randomUUID(),
      featureId: plan.id,
      projectId: plan.projectId,
      kind: input.kind,
      agent,
      ...(input.kind === "story" ? { storyId: input.storyId } : {}),
      userMessage: input.userMessage,
      ...(plan.codexEnvironmentId ? { environmentId: plan.codexEnvironmentId } : {}),
      phase: "dispatching",
      startedAt: timestamp,
      attemptStartedAt: timestamp,
      updatedAt: timestamp,
      backendRevision: 0,
    };
    const { started, feature } = await this.storage.kanban.startFeaturePlanning(record);
    if (!started) {
      throw new Error("A planning request is already running for this feature");
    }
    this.noteRecord(feature.id, feature.planning);
    void this.runLocked(plan.id);
    return (await this.read(plan.id)) ?? record;
  }

  /** Every record for a project, including terminal ones the UI still renders. */
  async snapshot(projectId: string): Promise<FeaturePlanningRecord[]> {
    const plans = await this.storage.kanban.getFeaturePlans(projectId);
    return plans
      .map((plan) => plan.planning)
      .filter((record): record is FeaturePlanningRecord => isFeaturePlanningRecord(record));
  }

  async retry(featureId: string): Promise<FeaturePlanningRecord> {
    const record = await this.read(featureId);
    if (!record) throw new Error("There is no planning request to retry");
    if (record.phase !== "failed") return record;
    const retryPhase = record.failure?.retryPhase ?? "dispatching";
    if (retryPhase === "dispatching" && record.resultTransport === "tool-v1" && record.requestId) {
      await this.options.workflowResults?.close(record.requestId, "superseded");
    }
    await this.mutatePlanning(featureId, record.operationId, (_plan, current) => {
      current.phase = retryPhase;
      delete current.failure;
      if (retryPhase === "dispatching") {
        // A new attempt is a new turn: the previous dispatch is abandoned
        // rather than resumed, so its id must not fence the next one.
        delete current.dispatchId;
        delete current.requestId;
        delete current.dispatchState;
        delete current.rawResponse;
        delete current.responseModelId;
        delete current.responseMessageId;
        delete current.dispatchedAt;
        current.attemptStartedAt = nowIso();
      }
    });
    void this.runLocked(featureId);
    return (await this.read(featureId)) ?? record;
  }

  /**
   * Abandons the exchange, aborting the provider turn when one is running.
   *
   * The reply, if it already arrived, stays on the plan: cancelling stops the
   * workflow, it does not retract what the agent said.
   */
  async cancel(featureId: string): Promise<void> {
    const record = await this.read(featureId);
    if (!record) return;
    this.cancellationRequests.set(featureId, record.operationId);
    try {
      // Do not wait behind a provider call that may itself be hung. The
      // dispatch record is stamped before send, so once it is present we can
      // ask the bridge to abort immediately; the locked pass below remains the
      // authoritative re-read/clear fence.
      await this.abortForCancellation(record);
      await this.withLock(featureId, async () => {
        const current = await this.read(featureId);
        if (!current || current.operationId !== record.operationId) return;
        await this.abortForCancellation(current);
        this.idleSince.delete(featureId);
        await this.mutatePlanning(featureId, current.operationId, (_plan, candidate) => {
          candidate.phase = "cancelling";
        });
        const cancelling = await this.read(featureId);
        if (cancelling) await this.finalizeCancellation(cancelling);
      });
    } finally {
      if (this.cancellationRequests.get(featureId) === record.operationId) {
        this.cancellationRequests.delete(featureId);
      }
      this.cancellationAborts.delete(record.operationId);
    }
  }

  advanceNow(featureId: string): Promise<void> {
    return this.runLocked(featureId);
  }

  wakeEnvironment(environmentId: string, reason: WorkflowWakeReason): void {
    this.supervisor?.wakeTarget(environmentId, reason);
  }

  schedulingStatus(): WorkflowSupervisorStatus | null {
    return this.supervisor?.status() ?? null;
  }

  async reconcileScheduling(): Promise<WorkflowReconcileReport | null> {
    return this.supervisor ? this.supervisor.reconcileNow() : null;
  }

  /**
   * The keyed driver (step 08). Each active record is its own key, progressed
   * on the previous one-second cadence by the same locked advance; storage is
   * enumerated only by the safety discovery.
   */
  private createSupervisor(): KeyedWorkflowSupervisor<FeaturePlanningObligation> {
    const pollMs = this.options.pollIntervalMs ?? DEFAULT_POLL_MS;
    return new KeyedWorkflowSupervisor<FeaturePlanningObligation>({
      domain: "feature-planning",
      kind: "feature-planning-tick",
      progressIntervalMs: pollMs,
      discoveryIntervalMs: this.options.discoveryIntervalMs ?? DEFAULT_WORKFLOW_DISCOVERY_MS,
      discover: () => discoverFeaturePlanning(this.storage.kanban),
      advance: (pass) => this.runLocked(pass.key),
      admission: this.options.workflowAdmission ?? null,
      ...(this.options.schedulerClock
        ? { now: this.options.schedulerClock.now, timers: this.options.schedulerClock.timers }
        : {}),
    });
  }

  /** Keeps the keyed index current after an authoritative read or durable write. */
  private noteRecord(featureId: string, record: unknown): void {
    const supervisor = this.supervisor;
    if (!supervisor) return;
    const environmentId = isFeaturePlanningRecord(record) ? record.environmentId : undefined;
    supervisor.note(featureId, featurePlanningObligation(record), environmentId);
  }

  private async mutatePlanning<T>(
    featureId: string,
    operationId: string,
    mutator: (plan: FeaturePlan, record: FeaturePlanningRecord) => T,
  ): Promise<{ result: T; feature: FeaturePlan }> {
    const outcome = await this.storage.kanban.mutateFeaturePlanning(
      featureId,
      operationId,
      mutator,
    );
    this.noteRecord(featureId, outcome.feature.planning);
    return outcome;
  }

  private async clearPlanning(featureId: string, operationId: string): Promise<void> {
    const plan = await this.storage.kanban.clearFeaturePlanning(featureId, operationId);
    this.noteRecord(featureId, plan.planning);
  }

  /* ---------------------------------------------------------------- *
   * Scheduling
   * ---------------------------------------------------------------- */

  private requestTick(): Promise<void> {
    recurringWorkMetrics.requested("feature-planning-tick");
    if (this.tickRun) {
      recurringWorkMetrics.coalesced("feature-planning-tick");
      this.tickRun.pending = true;
      return this.tickRun.promise;
    }
    const run = { pending: false, promise: Promise.resolve() };
    run.promise = (async () => {
      do {
        run.pending = false;
        await recurringWorkMetrics.observe("feature-planning-tick", () => this.tick());
      } while (run.pending && !this.stopped);
    })().finally(() => {
      if (this.tickRun === run) this.tickRun = null;
    });
    this.tickRun = run;
    return run.promise;
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    const records = await this.storage.kanban.listActiveFeaturePlanning().catch(() => []);
    // Storage already filtered to active records, so every one is selected.
    recurringWorkMetrics.work("record-selected", records.length);
    await Promise.all(records.map((record) => this.runLocked(record.featureId)));
  }

  private runLocked(featureId: string): Promise<void> {
    const existing = this.scheduledRuns.get(featureId);
    if (existing) {
      existing.pending = true;
      return existing.promise;
    }
    const run = { pending: false, promise: Promise.resolve() };
    run.promise = (async () => {
      do {
        run.pending = false;
        await this.withLock(featureId, async () => {
          try {
            await this.advance(featureId);
          } catch (error) {
            await this.fail(featureId, error).catch(() => undefined);
          }
        });
      } while (run.pending && !this.stopped);
    })().finally(() => {
      if (this.scheduledRuns.get(featureId) === run) this.scheduledRuns.delete(featureId);
    });
    this.scheduledRuns.set(featureId, run);
    return run.promise;
  }

  private withLock(featureId: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.locks.get(featureId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.locks.set(featureId, current);
    const release = () => {
      if (this.locks.get(featureId) === current) this.locks.delete(featureId);
    };
    // Passing both handlers to `then` releases the lock without deriving a new
    // rejected promise nobody is attached to.
    current.then(release, release);
    return current;
  }

  /* ---------------------------------------------------------------- *
   * The workflow
   * ---------------------------------------------------------------- */

  private async advance(featureId: string): Promise<void> {
    const record = await this.read(featureId);
    if (!record || !isActiveFeaturePlanningPhase(record.phase)) return;
    if (record.phase === "cancelling") return await this.finalizeCancellation(record);
    if (await this.clearIfCancellationRequested(record)) return;
    if (record.phase === "dispatching") return await this.runDispatch(record);
    if (record.phase === "running") return await this.runAwaitReply(record);
    return await this.runPersist(record);
  }

  private async runDispatch(record: FeaturePlanningRecord): Promise<void> {
    // A dispatch id already on the record means the prompt may have reached the
    // bridge. Re-sending would run the turn twice, so the exchange reconciles
    // by reading the transcript instead.
    if (record.dispatchId) {
      await this.update(record, (_plan, current) => {
        current.phase = "running";
        current.dispatchState = "sent";
        // `updatedAt` is the durable prepared timestamp. Using wall-clock now
        // after a restart would grant an old ambiguous turn a fresh deadline.
        current.dispatchedAt ??= current.updatedAt;
      });
      return;
    }
    const attemptStartedAt = record.attemptStartedAt ?? record.startedAt;
    if (Date.now() - Date.parse(attemptStartedAt) > this.environmentDeadlineMs()) {
      throw new DefiniteFeaturePlanningError(
        "environment",
        "dispatching",
        "The planning environment did not become ready in time",
      );
    }
    const checkout = await this.ensureEnvironment(record);
    if (!checkout) return;
    try {
      await this.dispatchTurn(record, checkout.environment);
    } finally {
      // Once the dispatch id is recorded the checkout busy predicate sees this
      // turn itself; before that only the reservation keeps Git from moving it.
      checkout.release?.();
    }
  }

  private async dispatchTurn(record: FeaturePlanningRecord, environment: Environment) {
    const launchSettings = await this.planningLaunchSettings(record, environment);
    const provider = await this.admitProvider(record, environment);
    const session = await this.ensureSession(record, environment.id, provider, launchSettings);
    const sessionId = session.sessionId;
    if (await this.clearIfCancellationRequested(record)) return;
    const plan = await this.storage.kanban.getFeaturePlan(record.featureId);
    if (!plan)
      throw new DefiniteFeaturePlanningError(
        "persistence",
        "dispatching",
        "The feature plan no longer exists",
      );
    const baseline = assistantMessageIds(
      await this.providerOperation(environment.id, provider, () =>
        this.messages(provider, sessionId),
      ),
    );
    const plannedResultKind: WorkflowResultKind =
      record.kind === "story" ? "story-refinement" : "feature-plan-state";
    await this.workflowRollout.refresh();
    const toolMode =
      this.options.workflowResults !== undefined &&
      this.options.resolveAgentToolConnection !== undefined &&
      this.workflowRollout.allows(provider.agent, plannedResultKind);
    if (record.kind === "story") await this.captureStoryTicket(record, plan);
    const prompt = this.buildPrompt(plan, record, sessionId, session.created, toolMode);
    const requestId = randomUUID();
    const dispatchId = randomUUID();
    // Recorded before the send, so a crash between the two is resolved by
    // reconciling rather than by dispatching a second time.
    await this.update(record, (_current, current) => {
      current.dispatchId = dispatchId;
      current.requestId = requestId;
      current.resultTransport = toolMode ? "tool-v1" : "planner-block-v1";
      if (toolMode) current.resultSubmission = "preparing";
      else delete current.resultSubmission;
      current.dispatchState = "prepared";
      current.baselineAssistantIds = baseline;
      current.providerSessionId = sessionId;
    });
    const resultKind = plannedResultKind;
    if (toolMode && this.options.workflowResults) {
      await this.options.workflowResults.prepare({
        resultKey: requestId,
        kind: resultKind,
        environmentId: environment.id,
        projectId: record.projectId,
        provider: provider.agent,
        ...(record.storyId ? { expectedStoryId: record.storyId } : {}),
      });
    }
    if (await this.clearIfCancellationRequested(record)) return;
    try {
      // Only a tool-mode attempt has a prepared slot. Handing the capability to
      // a legacy dispatch would offer a second result channel for a turn whose
      // transport was already decided.
      const agentMcp = toolMode
        ? await this.agentMcp(environment, record.projectId, requestId, record.kind, provider.agent)
        : undefined;
      // The planning chat (or story chat) owns what this turn publishes.
      const artifactTurn = beginWorkflowArtifactTurn(this.options.artifactDispatch, {
        environmentId: environment.id,
        projectId: record.projectId,
        conversationKey: featurePlanningConversationKey(record.featureId, record.storyId),
        turnId: requestId,
        providerSessionId: sessionId,
        agent: provider.agent,
        ...(agentMcp ? { agentMcp } : {}),
      });
      const turnAgentMcp = artifactTurn?.agentMcp ?? agentMcp;
      try {
        await provider.prepareDispatch?.(sessionId, {
          ...(turnAgentMcp ? { agentMcp: turnAgentMcp } : {}),
          ...(agentMcp ? { workflowResultTool: workflowResultToolName(resultKind) } : {}),
        });
      } catch {
        // Best-effort: send performs the same registration.
      }
      await provider.send(
        sessionId,
        toolMode
          ? `${prompt}\n\n${workflowResultInstruction(resultKind, requestId, {
              capability: agentMcp?.workflowResultCapability,
            })}`
          : prompt,
        {
          requestId,
          mode: "plan",
          model: launchSettings.model,
          effort: launchSettings.effort,
          ...(typeof launchSettings.fastMode === "boolean"
            ? { fastMode: launchSettings.fastMode }
            : {}),
          ...(turnAgentMcp ? { agentMcp: turnAgentMcp } : {}),
          ...(artifactTurn?.artifactGrant ? { artifactGrant: artifactTurn.artifactGrant } : {}),
          ...(agentMcp ? { workflowResultTool: workflowResultToolName(resultKind) } : {}),
        },
      );
    } catch (error) {
      if (!(error instanceof AmbiguousPromptDispatchError)) {
        this.settleArtifactTurn({ ...record, environmentId: environment.id, requestId });
      }
      if (error instanceof AmbiguousPromptDispatchError) {
        await this.evictProvider(environment.id, provider);
        if (await this.clearIfCancellationRequested(record, provider, sessionId)) return;
        // Whether the prompt ran is unknowable. Move to `running`: the reply
        // watcher settles it from the transcript either way.
        await this.update(record, (_plan, current) => {
          current.phase = "running";
          current.dispatchState = "sent";
          current.dispatchedAt = nowIso();
        });
        return;
      }
      throw new DefiniteFeaturePlanningError("dispatch", "dispatching", message(error));
    }
    if (await this.clearIfCancellationRequested(record, provider, sessionId)) return;
    await this.update(record, (_plan, current) => {
      current.dispatchState = "sent";
      current.dispatchedAt = nowIso();
      current.phase = "running";
    });
  }

  /**
   * Reads a story's linked ticket into `plan` for the prompt, and records
   * which ticket, at which version, the refinement starts from: persistence
   * writes back only to that ticket at that version. A ticket removed from
   * the board unlinks the story, so the refinement runs on the saved draft and
   * Convert to tickets can make it a ticket again.
   */
  private async captureStoryTicket(record: FeaturePlanningRecord, plan: FeaturePlan) {
    const story = plan.stories.find((item) => item.id === record.storyId);
    let ticket: { id: string; version: string } | undefined;
    if (story?.ticketId) {
      const ticketId = story.ticketId;
      const read = await readStoryTicket(this.storage, plan.projectId, story).catch(() => {
        throw new DefiniteFeaturePlanningError(
          "persistence",
          "dispatching",
          "Could not read this story’s Kanban ticket. Check the board and retry.",
        );
      });
      if (read === "missing") {
        await this.storage.kanban.unlinkStoryTicket(
          plan.id,
          story.id,
          ticketId,
          record.operationId,
        );
        delete story.ticketId;
      } else if (read !== undefined) {
        ticket = { id: ticketId, version: read };
      }
    }
    await this.update(record, (_plan, current) => {
      if (ticket) {
        current.ticketId = ticket.id;
        current.ticketVersion = ticket.version;
      } else {
        delete current.ticketId;
        delete current.ticketVersion;
      }
    });
  }

  private async runAwaitReply(record: FeaturePlanningRecord): Promise<void> {
    if (!record.environmentId || !record.providerSessionId) {
      throw new DefiniteFeaturePlanningError(
        "provider",
        "dispatching",
        "The planning session was lost before a reply arrived",
      );
    }
    const provider = await this.provider(record.environmentId);
    const activity = await this.providerOperation(record.environmentId, provider, () =>
      this.readActivity(provider, record.providerSessionId!),
    );
    if (activity === "missing") {
      throw new DefiniteFeaturePlanningError(
        "provider",
        "dispatching",
        "The planning session no longer exists; retry creates a replacement",
      );
    }
    const settlement =
      activity === "idle" && record.resultTransport === "tool-v1" && record.requestId
        ? await this.providerOperation(record.environmentId, provider, () =>
            readProviderStatus(provider, record.providerSessionId!, record.requestId),
          )
        : undefined;
    if (settlement?.status === "missing") {
      throw new DefiniteFeaturePlanningError(
        "provider",
        "dispatching",
        "The planning session no longer exists; retry creates a replacement",
      );
    }
    const baseline = new Set(record.baselineAssistantIds ?? []);
    const messages = await this.providerOperation(record.environmentId, provider, () =>
      this.messages(provider, record.providerSessionId!),
    );
    const toolAccepted =
      record.resultTransport === "tool-v1" && record.requestId
        ? await this.options.workflowResults?.structured(record.requestId)
        : null;
    if (record.resultTransport === "tool-v1" && record.requestId) {
      const projected = await this.options.workflowResults?.projection(record.requestId);
      if (projected !== record.resultSubmission) {
        await this.update(record, (_plan, current) => {
          if (projected) current.resultSubmission = projected;
          else delete current.resultSubmission;
        });
        // The helper writes through storage without refreshing this copy, and
        // the copy is what the next comparison reads.
        if (projected) record.resultSubmission = projected;
        else delete record.resultSubmission;
      }
    }
    const reply =
      record.kind === "story"
        ? // A story refinement only counts once the state block is present;
          // otherwise a preamble turn would be applied as the answer.
          latestAssistantReply(
            messages,
            baseline,
            record.resultTransport === "tool-v1"
              ? undefined
              : (content) => {
                  const parsed = parseStoryRefinement(content);
                  return (
                    parsed !== null &&
                    (parsed.storyId === undefined || parsed.storyId === record.storyId)
                  );
                },
            record.requestId ? undefined : record.startedAt,
          )
        : latestAssistantReply(
            messages,
            baseline,
            undefined,
            record.requestId ? undefined : record.startedAt,
          );

    if (
      reply &&
      activity === "idle" &&
      settlement?.turnSettled !== false &&
      (record.resultTransport !== "tool-v1" || toolAccepted)
    ) {
      this.idleSince.delete(record.featureId);
      await this.update(record, (_plan, current) => {
        current.rawResponse = boundRawResponse(reply.content);
        if (reply.modelId) current.responseModelId = reply.modelId;
        current.phase = "persisting";
      });
      return;
    }
    if (!reply && activity === "idle" && toolAccepted && settlement?.turnSettled !== false) {
      this.idleSince.delete(record.featureId);
      await this.update(record, (_plan, current) => {
        current.rawResponse = "Planning result submitted.";
        current.phase = "persisting";
      });
      return;
    }
    if (activity === "idle" && settlement?.turnSettled === false) {
      const dispatchedAt = record.dispatchedAt ?? record.updatedAt ?? record.startedAt;
      if (Date.now() - Date.parse(dispatchedAt) > this.replyDeadlineMs()) {
        throw new DefiniteFeaturePlanningError(
          "provider",
          "dispatching",
          "The agent did not finish this planning turn in time",
        );
      }
      return;
    }
    if (activity === "idle" && !reply) {
      const dispatchedAt = record.dispatchedAt ?? record.updatedAt ?? record.startedAt;
      // An expired turn that has now stopped: nothing is left to wait for.
      if (Date.now() - Date.parse(dispatchedAt) > this.replyDeadlineMs()) {
        this.idleSince.delete(record.featureId);
        this.expiryAborts.delete(record.operationId);
        throw new DefiniteFeaturePlanningError(
          "provider",
          "dispatching",
          "The agent did not finish this planning turn in time",
        );
      }
      const since = this.idleSince.get(record.featureId) ?? Date.now();
      this.idleSince.set(record.featureId, since);
      if (Date.now() - since >= this.idleWithoutReplyMs()) {
        throw new DefiniteFeaturePlanningError(
          "dispatch",
          "dispatching",
          "The agent did not receive the prompt. Retry to send it again.",
        );
      }
      return;
    }
    this.idleSince.delete(record.featureId);
    const dispatchedAt = record.dispatchedAt ?? record.updatedAt ?? record.startedAt;
    if (Date.now() - Date.parse(dispatchedAt) > this.replyDeadlineMs()) {
      await this.stopExpiredTurn(record, record.environmentId, provider);
    }
  }

  private async readActivity(
    provider: BuildPipelineProvider,
    sessionId: string,
  ): Promise<ProviderActivityState> {
    if (provider.activity) return provider.activity(sessionId);
    return (await provider.status(sessionId)) === "idle" ? "idle" : "working";
  }

  /**
   * Fails a turn past its reply deadline only once the provider confirms it
   * has stopped. Until then the record stays `running`: its dispatch id keeps
   * the checkout reserved, so Git never moves the checkout under a planner
   * that is still reading it, and no retry can send a second turn beside it.
   * The user can still cancel, which aborts and detaches at once.
   */
  private async stopExpiredTurn(
    record: FeaturePlanningRecord,
    environmentId: string,
    provider: BuildPipelineProvider,
  ): Promise<void> {
    const sessionId = record.providerSessionId!;
    const lastAbort = this.expiryAborts.get(record.operationId);
    if (lastAbort === undefined || Date.now() - lastAbort >= EXPIRED_TURN_ABORT_INTERVAL_MS) {
      log.info("planning.turn-expired", { featureId: record.featureId });
      await this.providerOperation(environmentId, provider, () => provider.abort(sessionId));
      this.expiryAborts.set(record.operationId, Date.now());
    }
    const activity = await this.providerOperation(environmentId, provider, () =>
      this.readActivity(provider, sessionId),
    );
    if (activity !== "idle" && activity !== "missing") return;
    this.expiryAborts.delete(record.operationId);
    throw new DefiniteFeaturePlanningError(
      "provider",
      "dispatching",
      "The agent did not finish this planning turn in time",
    );
  }

  private async finishTickets(record: FeaturePlanningRecord) {
    try {
      await linkFeatureTickets(this.storage, record.featureId, record.operationId);
    } catch {
      throw new DefiniteFeaturePlanningError(
        "persistence",
        "persisting",
        "Could not finish creating Kanban tickets. Retry to resume.",
      );
    }
  }

  /**
   * Applies a reply that is already durable.
   *
   * Split in two so a crash between them is recoverable: the assistant message
   * is appended and its id recorded first, then the state block is applied. The
   * message carries `stateApplication: "pending"` until the second half lands,
   * which is what makes a replay idempotent.
   */
  private async runPersist(record: FeaturePlanningRecord): Promise<void> {
    // The reply is in: the turn, and its artifact grant, are over.
    this.settleArtifactTurn(record);
    if (record.resultAppliedAt) {
      await this.finishTickets(record);
      if (record.resultTransport === "tool-v1" && record.requestId)
        await this.options.workflowResults?.consume(record.requestId);
      await this.clearPlanning(record.featureId, record.operationId);
      this.idleSince.delete(record.featureId);
      return;
    }
    const raw = record.rawResponse;
    if (!raw) {
      throw new DefiniteFeaturePlanningError(
        "persistence",
        "dispatching",
        "The planning reply was lost before it could be applied",
      );
    }
    if (!record.responseMessageId) {
      await this.update(record, (plan, current) => {
        const existing = this.findPersistedResponse(plan, current, raw);
        const persisted =
          existing ??
          this.appendMessage(plan, current, "assistant", raw, "pending", current.responseModelId);
        current.responseMessageId = persisted.id;
      });
      const refreshed = await this.read(record.featureId);
      if (!refreshed) return;
      record = refreshed;
    }
    const toolResult =
      record.resultTransport === "tool-v1" && record.requestId
        ? await this.options.workflowResults?.structured(record.requestId)
        : null;
    const parsed = toolResult?.ok
      ? record.kind === "story"
        ? parseStoryRefinementValue(toolResult.value)
        : parseFeaturePlannerStateValue(toolResult.value)
      : record.kind === "story"
        ? parseStoryRefinement(raw)
        : parseFeaturePlannerState(raw);
    if (!parsed) {
      // The reply is on the plan and on the record. Only the structured half
      // failed, so this stops for a user decision without losing anything.
      throw new DefiniteFeaturePlanningError(
        "parse",
        "dispatching",
        record.kind === "story"
          ? "The reply did not contain a story refinement block"
          : "The reply did not contain a feature planner state block",
      );
    }
    // Keep the operation until its tickets and any tool receipt are durable.
    if (record.kind === "story") {
      const plan = await this.storage.kanban.getFeaturePlan(record.featureId);
      const story = plan?.stories.find((item) => item.id === record.storyId);
      // The refinement was written against one ticket at one version (or no
      // ticket). A story linked, relinked or unlinked since then is not what
      // the agent read, so its board text must not be overwritten.
      if (
        plan &&
        story &&
        (story.ticketId !== record.ticketId || (story.ticketId && !record.ticketVersion))
      )
        throw new DefiniteFeaturePlanningError(
          "persistence",
          "dispatching",
          "This story’s Kanban ticket changed during the refinement. Review the board, then retry.",
        );
      if (plan && story?.ticketId) {
        try {
          if ((await readStoryTicket(this.storage, plan.projectId, story)) === "missing")
            throw new Error("The ticket was removed");
          this.applyStoryRefinement(plan, record, parsed);
          await writeStoryTicket(this.storage, plan, story, record.ticketVersion!);
        } catch (error) {
          if (error instanceof DefiniteFeaturePlanningError) throw error;
          throw new DefiniteFeaturePlanningError(
            "persistence",
            "dispatching",
            "The ticket changed or could not be updated. Review the board before retrying the refinement.",
          );
        }
      }
    }
    await this.update(record, (plan, current) => {
      if (current.kind === "story") this.applyStoryRefinement(plan, current, parsed);
      else this.applyFeaturePlannerState(plan, current, parsed);
      current.resultAppliedAt = nowIso();
    });
    await this.finishTickets(record);
    if (record.resultTransport === "tool-v1" && record.requestId)
      await this.options.workflowResults?.consume(record.requestId);
    await this.clearPlanning(record.featureId, record.operationId);
    this.idleSince.delete(record.featureId);
  }

  /* ---------------------------------------------------------------- *
   * Plan mutation (runs inside the storage mutation, never on its own)
   * ---------------------------------------------------------------- */

  private appendMessage(
    plan: FeaturePlan,
    record: FeaturePlanningRecord,
    role: FeaturePlanMessage["role"],
    content: string,
    stateApplication?: FeaturePlanMessage["stateApplication"],
    modelId?: string,
  ): FeaturePlanMessage {
    const entry: FeaturePlanMessage = {
      id: randomUUID(),
      role,
      content,
      createdAt: nowIso(),
      ...(modelId ? { modelId } : {}),
      ...(stateApplication ? { stateApplication } : {}),
    };
    const target = this.messageTarget(plan, record);
    target.push(entry);
    return entry;
  }

  private messageTarget(plan: FeaturePlan, record: FeaturePlanningRecord): FeaturePlanMessage[] {
    if (record.kind !== "story") return plan.messages;
    const story = plan.stories.find((candidate) => candidate.id === record.storyId);
    if (!story) {
      throw new DefiniteFeaturePlanningError(
        "persistence",
        "persisting",
        "The story this refinement belongs to no longer exists",
      );
    }
    story.updatedAt = nowIso();
    return story.messages;
  }

  /**
   * Finds a reply already appended by an earlier attempt.
   *
   * Without this a crash between appending and recording the id would append
   * the same answer twice on the next pass.
   */
  private findPersistedResponse(
    plan: FeaturePlan,
    record: FeaturePlanningRecord,
    content: string,
  ): FeaturePlanMessage | undefined {
    const messages = this.messageTarget(plan, record);
    const userIndex = record.userMessageId
      ? messages.findIndex((entry) => entry.id === record.userMessageId)
      : -1;
    for (let index = messages.length - 1; index > userIndex; index -= 1) {
      const entry = messages[index];
      if (entry?.role === "assistant" && entry.content === content) return entry;
    }
    return undefined;
  }

  private applyFeaturePlannerState(
    plan: FeaturePlan,
    record: FeaturePlanningRecord,
    parsed = parseFeaturePlannerState(record.rawResponse ?? ""),
  ): void {
    if (!parsed) return;
    // A plan that has moved on to building must not be dragged back to an
    // earlier planning status by a reply that was in flight when it started.
    const preserveLaterBuildState = plan.status === "building" || plan.status === "built";
    if (!preserveLaterBuildState) {
      if (parsed.title?.trim()) plan.title = parsed.title.trim();
      if (parsed.summary !== undefined) plan.summary = parsed.summary;
      if (parsed.phase === "collecting") plan.status = "collecting";
      if (parsed.phase === "confirming") plan.status = "confirming";
      if (parsed.phase === "stories") {
        plan.status = "stories";
        const previous = new Map(plan.stories.map((story) => [story.id, story]));
        // A story with a Kanban ticket is edited through that ticket (story
        // refinement or the board), never by the feature chat: a revision here
        // would be written to the plan but not the ticket. Additions and
        // removals apply; an attempted edit is reported back below.
        const locked: string[] = [];
        plan.stories = createStoryCardsFromParsedState(parsed, plan.stories, {
          now: nowIso(),
          newStoryId: randomUUID,
        }).map((story) => {
          const original = previous.get(story.id);
          if (original?.ticketId) {
            if (storyTextChanged(original, story)) locked.push(original.title);
            return original;
          }
          return original ? story : { ...story, pendingTicket: true };
        });
        if (locked.length)
          this.appendMessage(
            plan,
            record,
            "system",
            `Not changed: ${locked.map((title) => `“${title}”`).join(", ")} already ${
              locked.length === 1 ? "has a Kanban ticket" : "have Kanban tickets"
            }, so the feature chat cannot edit ${
              locked.length === 1 ? "it" : "them"
            }. Refine a story from its tab, or edit its ticket on the board.`,
          );
        if (new Set(plan.stories.map((story) => story.id)).size !== plan.stories.length)
          throw new DefiniteFeaturePlanningError(
            "parse",
            "dispatching",
            "The planner returned duplicate stories",
          );
      }
    }
    this.resolveStateApplications(plan, record, preserveLaterBuildState ? "superseded" : "applied");
  }

  private applyStoryRefinement(
    plan: FeaturePlan,
    record: FeaturePlanningRecord,
    parsed = parseStoryRefinement(record.rawResponse ?? ""),
  ): void {
    const story = plan.stories.find((candidate) => candidate.id === record.storyId);
    if (!parsed) return;
    if (!story) {
      throw new DefiniteFeaturePlanningError(
        "persistence",
        "dispatching",
        "The story this refinement belongs to no longer exists",
      );
    }
    if (parsed.storyId !== undefined && parsed.storyId !== record.storyId) {
      throw new DefiniteFeaturePlanningError(
        "parse",
        "dispatching",
        "The reply belongs to a different story",
      );
    }
    if (parsed.title?.trim()) story.title = parsed.title.trim();
    if (parsed.description?.trim()) story.description = parsed.description.trim();
    if (parsed.acceptanceCriteria) story.acceptanceCriteria = parsed.acceptanceCriteria;
    story.updatedAt = nowIso();
    this.resolveStateApplications(plan, record, "applied");
  }

  /**
   * Settles the recovery markers: this reply becomes `applied` (or
   * `superseded`), and every earlier `pending` marker in the same thread is
   * superseded because a later state block has now overwritten it.
   */
  private resolveStateApplications(
    plan: FeaturePlan,
    record: FeaturePlanningRecord,
    outcome: "applied" | "superseded",
  ): void {
    const messages = this.messageTarget(plan, record);
    for (const entry of messages) {
      if (entry.stateApplication !== "pending") continue;
      entry.stateApplication = entry.id === record.responseMessageId ? outcome : "superseded";
    }
  }

  /* ---------------------------------------------------------------- *
   * Environment, bridge and session
   * ---------------------------------------------------------------- */

  /**
   * Resolves a read-only checkout for this turn without registering an
   * environment: refreshes it to the fetched upstream, then reserves it so no
   * Git mutation runs until the dispatch is recorded. Null means "not yet":
   * the checkout is changing, or is behind under a running turn, and the next
   * pass tries again until the environment deadline.
   */
  private async ensureEnvironment(
    record: FeaturePlanningRecord,
  ): Promise<PlanningEnvironment | null> {
    const plan = await this.storage.kanban.getFeaturePlan(record.featureId);
    if (!plan) {
      throw new DefiniteFeaturePlanningError(
        "persistence",
        "dispatching",
        "The feature plan no longer exists",
      );
    }
    // A provider harness can supply its own already running environment.
    if (!this.options.projectGit && plan.codexEnvironmentId) {
      const environment = await this.storage.getEnvironment(plan.codexEnvironmentId);
      return environment ? { environment } : null;
    }
    const agent = record.agent ?? plan.agent ?? "codex";
    const id = featureRuntimeId(plan.id, agent);
    const git = this.options.projectGit;
    if (!git) throw new Error("Project Git is unavailable");
    const refreshed = await refreshProjectCheckoutForReader(git, plan.projectId);
    if (refreshed.outcome === "busy") {
      log.debug("planning.checkout-busy", { featureId: plan.id });
      return null;
    }
    if (refreshed.outcome !== "current" && refreshed.outcome !== "fast-forwarded")
      throw new DefiniteFeaturePlanningError(
        "environment",
        "dispatching",
        "Could not refresh the project checkout (" +
          refreshed.outcome +
          "). Check the tracking branch and local changes, then retry.",
      );
    const release = await git.beginTurnAfterMergeSync(plan.projectId).catch(() => null);
    // A Git operation started since the refresh; the next pass refreshes again.
    if (!release) return null;
    try {
      // The reservation is taken after the refresh, so make sure nothing moved
      // the checkout in between; if it did, refresh again rather than read it.
      const reserved = await git.status(plan.projectId);
      if (
        reserved.branch !== refreshed.status.branch ||
        reserved.headCommit !== refreshed.status.headCommit
      ) {
        release();
        return null;
      }
      await this.update(record, (feature, current) => {
        if (feature.codexEnvironmentId !== id) {
          delete feature.codexSessionId;
          delete current.providerSessionId;
        }
        feature.agent = agent;
        feature.codexEnvironmentId = id;
        current.environmentId = id;
      });
      try {
        return { environment: (await featureRuntime(this.storage, id)).environment, release };
      } catch (error) {
        throw new DefiniteFeaturePlanningError("environment", "dispatching", message(error));
      }
    } catch (error) {
      release();
      throw error;
    }
  }

  private async runtimeEnvironment(id: string) {
    return isFeatureRuntime(id)
      ? (await featureRuntime(this.storage, id)).environment
      : this.storage.getEnvironment(id);
  }

  /**
   * Resolves the planning session, creating one when the plan has none or the
   * bridge has forgotten it.
   *
   * `created` matters to the prompt: a reused session still holds the
   * conversation, so only the raw message is sent, whereas a fresh one has to
   * be rebuilt from the persisted transcript.
   */
  private async ensureSession(
    record: FeaturePlanningRecord,
    environmentId: string,
    provider: BuildPipelineProvider,
    launchSettings: { model?: string; effort: string; fastMode?: boolean },
  ): Promise<{ sessionId: string; created: boolean }> {
    const plan = await this.storage.kanban.getFeaturePlan(record.featureId);
    const existing = plan?.codexSessionId;
    if (existing) {
      // Liveness only: a session whose last turn failed still exists, so it is
      // reused rather than replaced by a second planning session.
      const { status } = await this.providerOperation(environmentId, provider, () =>
        readProviderStatus(provider, existing),
      );
      if (status !== "missing") return { sessionId: existing, created: false };
    }
    const environment = await this.runtimeEnvironment(environmentId);
    if (!environment) {
      throw new DefiniteFeaturePlanningError(
        "environment",
        "dispatching",
        "The planning environment no longer exists",
      );
    }
    const created = await this.providerOperation(environmentId, provider, () =>
      provider.createSession("review", plan?.title || "Feature planning", {
        clientSessionKey: `feature-planning:${record.featureId}`,
        mode: "plan",
        ...(launchSettings.model ? { model: launchSettings.model } : {}),
        effort: launchSettings.effort,
        ...(typeof launchSettings.fastMode === "boolean"
          ? { fastMode: launchSettings.fastMode }
          : {}),
        policy: resolveEnvironmentExecutionPolicy(
          environment,
          isFeatureRuntime(environmentId) ? "coordinator" : "build-pipeline",
        ),
      }),
    );
    await this.storage.kanban.updateFeaturePlan(record.featureId, { codexSessionId: created });
    await this.update(record, (_plan, current) => {
      current.providerSessionId = created;
      // A new session has none of the old transcript, so the previous baseline
      // would exclude nothing and match the wrong message.
      delete current.baselineAssistantIds;
    });
    return { sessionId: created, created: true };
  }

  private async planningLaunchSettings(
    record: FeaturePlanningRecord,
    environment: Environment,
  ): Promise<{ model?: string; effort: string; fastMode?: boolean }> {
    const config = await this.storage.loadConfig();
    const repository = config.repositories[record.projectId];
    const defaults = resolveAgentPlatformSettings(
      {
        environment: environment.agentSettings,
        repository: repository?.agentSettings,
        global: config.global.agentSettings,
      },
      record.agent ?? "codex",
    );
    const fastMode = await resolveFastMode(
      record.agent ?? "codex",
      defaults.fastMode,
      defaults.model,
      createAgentModelCatalogReader(() =>
        this.invoke<AgentModel[]>("get_native_agent_model_catalog", {
          environmentId: environment.id,
        }),
      ),
    );
    return {
      ...(defaults.model ? { model: defaults.model } : {}),
      effort: defaults.reasoningEffort || "high",
      ...(typeof fastMode === "boolean" ? { fastMode } : {}),
    };
  }

  private async agentMcp(
    environment: Environment | null,
    projectId: string,
    resultKey: string,
    kind: FeaturePlanningRecord["kind"],
    agent: StructuredOutputProvider,
  ): Promise<AgentToolConnection | undefined> {
    if (!environment || !this.options.resolveAgentToolConnection) return undefined;
    if (environment.environmentType !== "local") {
      await this.options.assertAgentToolsReachable?.(
        environment.id,
        kind === "story" ? "story refinement step" : "feature planning step",
      );
    }
    return this.options.resolveAgentToolConnection(
      environment.id,
      projectId,
      environment.environmentType === "local" ? "host" : "container",
      resultKey,
      agent,
    );
  }

  private buildPrompt(
    plan: FeaturePlan,
    record: FeaturePlanningRecord,
    sessionId: string,
    createdSession: boolean,
    toolMode: boolean,
  ): string {
    if (record.kind === "story") {
      const story = plan.stories.find((candidate) => candidate.id === record.storyId);
      if (!story) {
        throw new DefiniteFeaturePlanningError(
          "persistence",
          "dispatching",
          "The story this refinement belongs to no longer exists",
        );
      }
      return createStoryRefinementPrompt(
        // The user's message is already on the story; the prompt builder wants
        // the transcript that preceded it.
        { ...story, messages: story.messages.filter((entry) => entry.id !== record.userMessageId) },
        record.userMessage,
        { toolMode },
      );
    }
    return selectFeaturePlannerPrompt({
      feature: {
        ...plan,
        messages: plan.messages.filter((entry) => entry.id !== record.userMessageId),
      },
      userMessage: record.userMessage,
      // A reused session still holds the conversation; a session created for
      // this exchange has to be given the transcript.
      previousSessionId: createdSession ? null : sessionId,
      sessionId,
      toolMode,
    });
  }

  /**
   * The provider for a fresh dispatch.
   *
   * A local planning bridge goes back through local server admission every
   * time, which replaces a bridge whose checkout path, launch settings or
   * account changed. The cached provider is reused only while admission
   * answers with the same bridge. A changed checkout path also needs a new
   * session: the old one was opened in the old directory. Reconciling an
   * existing dispatch uses `provider`, never this, so it stays on the bridge
   * that took the turn.
   */
  private async admitProvider(
    record: FeaturePlanningRecord,
    environment: Environment,
  ): Promise<BuildPipelineProvider> {
    if (this.options.provider || environment.environmentType !== "local") {
      return this.provider(environment.id);
    }
    const connection = await this.localConnection(environment);
    const cached = this.providers.get(environment.id);
    const previous = this.bridges.get(environment.id);
    if (cached && previous && sameBridge(previous, connection)) return cached;
    if (cached) await this.evictProvider(environment.id, cached);
    if (previous && previous.directory !== connection.directory) {
      await this.update(record, (feature, current) => {
        delete feature.codexSessionId;
        delete current.providerSessionId;
      });
    }
    return this.cacheProvider(environment.id, connection);
  }

  /** The cached provider, or one for the bridge as it is now (reconciliation path). */
  private async provider(environmentId: string): Promise<BuildPipelineProvider> {
    const cached = this.providers.get(environmentId);
    if (cached) return cached;
    if (this.options.provider) {
      const provider = await this.options.provider(environmentId);
      this.providers.set(environmentId, provider);
      return provider;
    }
    const environment = await this.runtimeEnvironment(environmentId);
    if (!environment) {
      throw new DefiniteFeaturePlanningError(
        "environment",
        "dispatching",
        "The planning environment no longer exists",
      );
    }
    const connection =
      environment.environmentType === "local"
        ? await this.localConnection(environment)
        : await this.containerConnection(environment);
    return this.cacheProvider(environmentId, connection);
  }

  private cacheProvider(
    environmentId: string,
    connection: PlanningBridgeConnection,
  ): BuildPipelineProvider {
    const provider =
      this.options.createProvider?.(connection) ??
      createBuildPipelineProvider(connection, {
        workflowResults: this.options.workflowResults,
        planUsage: this.options.planUsage,
        // This provider carries no `bridgeEnvironmentId` to resolve it from.
        claudeDefaultModel: () =>
          this.options.claudeDefaultModel?.(environmentId) ?? Promise.resolve(undefined),
      });
    this.providers.set(environmentId, provider);
    this.bridges.set(environmentId, connection);
    return provider;
  }

  private async localConnection(environment: Environment) {
    const agent = isFeatureRuntime(environment.id)
      ? (await featureRuntime(this.storage, environment.id)).agent
      : "codex";
    const result = await this.invoke<{ port: number; authToken?: string }>(
      `start_local_${agent}_server_cmd`,
      { environmentId: environment.id },
    );
    if (!result.authToken) throw new Error("Agent bridge authentication is unavailable");
    return {
      agent,
      baseUrl: `http://127.0.0.1:${result.port}`,
      authToken: result.authToken,
      placement: "host" as const,
      directory: environment.worktreePath,
    };
  }

  private async containerConnection(environment: Environment) {
    if (!environment.containerId) {
      throw new Error("The planning container is unavailable");
    }
    const result = await this.invoke<{ hostPort: number; authToken?: string }>(
      "start_codex_server",
      { containerId: environment.containerId },
    );
    if (!result.authToken) throw new Error("Agent bridge authentication is unavailable");
    return {
      agent: "codex" as const,
      baseUrl: `http://127.0.0.1:${result.hostPort}`,
      authToken: result.authToken,
    };
  }

  private async messages(
    provider: BuildPipelineProvider,
    sessionId: string,
  ): Promise<BridgeMessage[]> {
    const raw = await provider.messages(sessionId);
    return raw.filter(isBridgeMessage);
  }

  /**
   * Drops a provider whose transport failed so the next tick rediscovers the
   * bridge port and authentication token. The operation itself is not retried
   * here: dispatch reconciliation must remain at-most-once.
   */
  private async providerOperation<T>(
    environmentId: string,
    provider: BuildPipelineProvider,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      await this.evictProvider(environmentId, provider);
      throw error;
    }
  }

  private async evictProvider(
    environmentId: string,
    provider: BuildPipelineProvider,
  ): Promise<void> {
    if (this.providers.get(environmentId) !== provider) return;
    this.providers.delete(environmentId);
    this.bridges.delete(environmentId);
    await Promise.resolve(provider.dispose?.()).catch(() => undefined);
  }

  /** Completes a cancellation observed by work already holding the lock. */
  private async clearIfCancellationRequested(
    record: FeaturePlanningRecord,
    provider?: BuildPipelineProvider,
    sessionId?: string,
  ): Promise<boolean> {
    if (this.cancellationRequests.get(record.featureId) !== record.operationId) return false;
    await this.abortForCancellation(record, provider, sessionId);
    this.idleSince.delete(record.featureId);
    await this.mutatePlanning(record.featureId, record.operationId, (_plan, current) => {
      current.phase = "cancelling";
    });
    const cancelling = await this.read(record.featureId);
    if (cancelling) await this.finalizeCancellation(cancelling);
    return true;
  }

  /** Ends the exchange's artifact grant (`workflows/artifact-turns.ts`). Best-effort. */
  private settleArtifactTurn(
    record: Pick<FeaturePlanningRecord, "featureId" | "storyId" | "environmentId" | "requestId">,
  ): void {
    if (!record.environmentId || !record.requestId) return;
    settleArtifactDispatchTurn(
      this.options.artifactDispatch,
      record.environmentId,
      featurePlanningConversationKey(record.featureId, record.storyId),
      record.requestId,
    );
  }

  private async finalizeCancellation(record: FeaturePlanningRecord): Promise<void> {
    this.expiryAborts.delete(record.operationId);
    this.settleArtifactTurn(record);
    if (record.resultTransport === "tool-v1" && record.requestId) {
      await this.options.workflowResults?.close(record.requestId, "cancelled");
    }
    await this.clearPlanning(record.featureId, record.operationId);
  }

  private async abortForCancellation(
    record: FeaturePlanningRecord,
    provider?: BuildPipelineProvider,
    sessionId?: string,
  ): Promise<void> {
    if (this.cancellationAborts.has(record.operationId)) return;
    if (record.phase !== "running" && !record.dispatchId) return;
    const targetSessionId = sessionId ?? record.providerSessionId;
    if (!targetSessionId) return;
    let targetProvider = provider;
    if (!targetProvider && record.environmentId) {
      targetProvider = await this.provider(record.environmentId).catch(() => undefined);
    }
    if (!targetProvider) return;
    try {
      await targetProvider.abort(targetSessionId);
      this.cancellationAborts.add(record.operationId);
    } catch {
      // The locked pass retries once after any in-flight state transition.
    }
  }

  /* ---------------------------------------------------------------- *
   * Failure, adoption and helpers
   * ---------------------------------------------------------------- */

  private async fail(featureId: string, error: unknown): Promise<void> {
    // A fence error means this exchange has already been replaced. Failing the
    // record that replaced it would report someone else's error.
    if (error instanceof FeaturePlanningFenceError) return;
    const record = await this.read(featureId);
    if (!record || isTerminalFeaturePlanningPhase(record.phase)) return;
    const definite = error instanceof DefiniteFeaturePlanningError ? error : null;
    if (!definite) {
      // Transient: the next tick retries. Nothing is written, so a bridge that
      // is briefly unreachable does not consume the user's exchange.
      log.warn("planning.tick-retrying", { featureId, error: formatLogError(error) });
      return;
    }
    this.idleSince.delete(featureId);
    this.settleArtifactTurn(record);
    await this.mutatePlanning(featureId, record.operationId, (_plan, current) => {
      current.phase = "failed";
      current.failure = {
        code: definite.code,
        message: definite.message,
        occurredAt: nowIso(),
        retryPhase: definite.retryPhase,
      };
    });
  }

  /**
   * Adopts conversations started by the previous renderer-driven controller.
   *
   * Those carried no record: their only trace was a persisted user message with
   * no assistant answer after it. Left alone they would be orphaned — the React
   * controller that used to finish them is gone — so each becomes a record in
   * `running`, which the reply watcher settles from the transcript.
   */
  private async adoptLegacyConversations(): Promise<void> {
    for (const plan of await this.storage.kanban.listAllFeaturePlans()) {
      if (plan.planning !== undefined) continue;
      if (!plan.codexSessionId || !plan.codexEnvironmentId) continue;
      const pending = this.unansweredMessage(plan);
      if (!pending) continue;
      await this.storage.kanban
        .startFeaturePlanning({
          version: FEATURE_PLANNING_RECORD_VERSION,
          operationId: randomUUID(),
          featureId: plan.id,
          projectId: plan.projectId,
          kind: pending.storyId ? "story" : "feature",
          ...(pending.storyId ? { storyId: pending.storyId } : {}),
          userMessage: pending.message.content,
          userMessageId: pending.message.id,
          environmentId: plan.codexEnvironmentId,
          providerSessionId: plan.codexSessionId,
          // Adopted as already-dispatched: the turn may well be running, and
          // re-sending it is the one thing that must not happen.
          dispatchId: randomUUID(),
          dispatchState: "sent",
          baselineAssistantIds: [],
          phase: "running",
          startedAt: pending.message.createdAt,
          attemptStartedAt: pending.message.createdAt,
          dispatchedAt: pending.message.createdAt,
          updatedAt: nowIso(),
          backendRevision: 0,
        })
        .catch(() => undefined);
    }
  }

  private unansweredMessage(
    plan: FeaturePlan,
  ): { message: FeaturePlanMessage; storyId?: string } | null {
    const trailing = (messages: FeaturePlanMessage[]) => {
      const last = messages.at(-1);
      return last?.role === "user" ? last : null;
    };
    const featureMessage = trailing(plan.messages);
    if (featureMessage) return { message: featureMessage };
    for (const story of plan.stories) {
      const storyMessage = trailing(story.messages);
      if (storyMessage) return { message: storyMessage, storyId: story.id };
    }
    return null;
  }

  private async read(featureId: string): Promise<FeaturePlanningRecord | null> {
    const plan = await this.storage.kanban.getFeaturePlan(featureId);
    const record = plan?.planning;
    this.noteRecord(featureId, record);
    return isFeaturePlanningRecord(record) ? record : null;
  }

  private async update(
    record: FeaturePlanningRecord,
    mutator: (plan: FeaturePlan, current: FeaturePlanningRecord) => void,
  ): Promise<void> {
    await this.mutatePlanning(record.featureId, record.operationId, mutator);
  }

  private environmentDeadlineMs(): number {
    return this.options.environmentReadyDeadlineMs ?? ENVIRONMENT_READY_DEADLINE_MS;
  }

  private replyDeadlineMs(): number {
    return this.options.replyDeadlineMs ?? REPLY_DEADLINE_MS;
  }

  private idleWithoutReplyMs(): number {
    return this.options.idleWithoutReplyMs ?? IDLE_WITHOUT_REPLY_MS;
  }
}
