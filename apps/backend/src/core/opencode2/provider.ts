/**
 * The OpenCode session provider for one server generation
 * (to-do 0008, retired (`git show 17d28238c:docs/todo/agent-engines/0008-opencode-v2.md`)). `OpenCodeEnvironmentProvider`
 * (`environment-provider.ts`) builds one per server and hands it every call.
 *
 * It drives OpenCode 2's `opencode serve` through {@link OpenCode2Client},
 * covering the session contract and steering:
 *
 * - **Dispatch evidence lives in the input.** Every prompt and steer carries
 *   `metadata.orkestrator.requestId`, which 2.x echoes on the user row (and on
 *   a still-pending inbox item). `dispatchStatus`/`steerStatus` answer
 *   `dispatched` only on that evidence, `absent` only after a definitive 4xx
 *   refusal this process saw, and `unknown` otherwise. An ambiguous attempt is
 *   never re-posted here.
 * - **Activity comes from one cheap read.** `GET /api/session/active` names
 *   every running session, so the activity sweep never reads histories. A run
 *   waiting on a permission or form reads as `waiting`. A session whose run
 *   settled while a background sub-agent (2.3.0) or background shell (2.3.1,
 *   a command whose timeout expired) of its own still runs reads `working`
 *   (`background-subagents.ts`), and its workflows wait for the run that
 *   work's report wakes.
 * - **Steer.** A run is identified by the newest `idle` row before it (the
 *   snapshot's run boundary). A steer aimed at a run that has already
 *   settled answers `idle`/`mismatch` before anything is sent; the backend
 *   then delivers it as a new turn. A steer that loses the race after the
 *   check is still delivered once: 2.x starts a new run with it. A stop
 *   withdraws the user's steers still in the inbox (to-do 8100 (retired)), so they
 *   never open the next turn. Since 2.5.0 declining a permission stops the
 *   run too, so a decline withdraws them the same way (`interactions.ts`).
 * - **Close never deletes.** It interrupts, withdraws the user's pending
 *   steers, rejects parked permissions and forms, and forgets the session;
 *   the conversation stays in OpenCode.
 * - **Orkestrator's tools, results and read-only turns** (phase 5) are in
 *   `workflow-results.ts`: the tab's MCP connection and a result turn's are
 *   location MCP servers (`mcp.ts`) named after their session and confined to
 *   it by its permission rules (the result server also checks the calling
 *   session), and a read-only or result turn's rules are granted
 *   under the session's dispatch lock and restored after (`turn-grants.ts`).
 *
 * Models and effort, attachments, slash commands, Plan/Build, compact,
 * undo/redo, fork, the resume list, titles, to-dos and sign-in status live in
 * {@link OpenCode2SessionFeatures} (`features.ts`); transcript, state, usage
 * and interaction cards in `reads.ts`; MCP, workflow results and read-only
 * turns in `workflow-results.ts`. This provider delegates to them.
 */
import type { StructuredOutputResult } from "@orkestrator/protocol/structured-output";
import type {
  AgentModel,
  NativeAgentAuthStatus,
  NativeAgentForkOutcome,
  NativeAgentMcpServer,
  NativeAgentMcpServerAction,
  NativeAgentSessionActionOutcome,
} from "@orkestrator/protocol/native-agent";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  AmbiguousPromptDispatchError,
  PromptRejectedError,
  ProviderDispatchPreparationError,
  ProviderUnavailableError,
  ProviderSessionFailedError,
  TURN_STOPPED_BY_USER_MESSAGE,
  type NativeAgentRuntimeProvider,
  type ProviderActiveSteerRun,
  type ProviderActivityState,
  type ProviderCommandCatalogue,
  type ProviderCommandRefreshResult,
  type ProviderCreateSessionOptions,
  type ProviderDispatchStatus,
  type ProviderNativeAgentSessionAction,
  type ProviderPrepareDispatchOptions,
  type ProviderReadOptions,
  type ProviderRuntimeHealth,
  type ProviderSendOptions,
  type ProviderSessionObservation,
  type ProviderSessionRegistration,
  type ProviderStatus,
  type ProviderSteerDispatchStatus,
} from "../agent-provider-contract.js";
import type { CompactionNotes, CompactionNotesGiven } from "@orkestrator/protocol/compaction-notes";
import {
  OpenCode2CompactionNotes,
  openCode2ContextGeneration,
  openCode2NotesGiven,
} from "./compaction-notes.js";
import { OpenCode2Client, OpenCode2RequestError } from "./client.js";
import { OpenCode2BackgroundWork } from "./background-subagents.js";
import { OpenCode2JobTracker, type OpenCode2BackgroundTask } from "./jobs.js";
import { readOpenCode2ModelCatalogue } from "./models.js";
import {
  attachOpenCode2Instructions,
  type OpenCode2GitHubRepositoryReader,
} from "./instructions.js";
import { noteOpenCode2LocationsReloaded } from "./reload-gate.js";
import { OpenCode2SequenceTracker, readOpenCode2Events } from "./events.js";
import {
  OPENCODE2_EVENT_STREAM_SILENCE_MS,
  OpenCodeStreamSilenceWatchdog,
  type OpenCodeSilenceClock,
} from "./stream-silence.js";
import { OpenCode2SessionReads, openCode2EventSessionId } from "./reads.js";
import { OpenCode2McpServers, openCode2ConfiguredUserMcpServers } from "./mcp.js";
import { openCode2CreateRules, openCode2PolicyRules } from "./permissions.js";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { OpenCode2TurnGrants, openCode2CreateMetadata } from "./turn-grants.js";
import {
  OpenCode2WorkflowTurns,
  openCode2RequestRun,
  openCode2StructuredResult,
} from "./workflow-results.js";
import { OpenCode2SessionFeatures, type OpenCode2PreparedSend } from "./features.js";
import { openCode2ResumeSessionId } from "./sessions.js";
import { openCode2ContextUsage } from "./usage.js";
import { openCode2TurnConnections, type OpenCode2WorkerMailbox } from "./turn-connections.js";
import {
  OPENCODE2_COORDINATOR_AGENT,
  OpenCode2CoordinatorSessions,
  type OpenCode2CoordinatorAuthority,
} from "./coordinator.js";
import { checkOpenCode2Admission, mintOpenCode2InputId } from "./steer.js";
import {
  OpenCode2SessionRound,
  openCode2RunId,
  type OpenCode2SessionState,
} from "./session-state.js";
import { asRecord } from "../agent-provider-runtime.js";
import {
  OPENCODE2_RESTART_CUT_MESSAGE,
  type OpenCode2CutRun,
  openCode2CutRun,
  openCode2SessionRunUnsettledSince,
} from "./restart-cut.js";
import type {
  OpenCode2InboxItem,
  OpenCode2Message,
  OpenCode2ModelRef,
  OpenCode2Session,
} from "./types.js";

const log = createLogger("native-agent.opencode2");

/** Newest rows read when looking for a request's evidence or the run boundary. */
export const OPENCODE2_EVIDENCE_SCAN_LIMIT = 200;
/** Remembered definitive refusals, so `dispatchStatus` can answer `absent`. */
const MAX_REFUSED_REQUESTS = 512;
/** The fewest milliseconds between two job reconciles a durable sequence gap triggers. */
const JOB_GAP_RECONCILE_MS = 2_000;
/** How long an activity read may be served from cache when no event arrived. */
const ACTIVITY_CACHE_MS = 2_000;
/** Reading the inbox and withdrawing its user steers after a declined permission. */
const OPENCODE2_DECLINE_WITHDRAW_TIMEOUT_MS = 10_000;
/**
 * Bounds on the kept state views (efficiency 2005, T-2): sessions, encoded
 * bytes per view, and the age past which a view is read again even with no
 * event, a backstop like the bridges' observation backstop.
 */
const OPENCODE2_STATE_VIEW_MAX_ENTRIES = 256;
const OPENCODE2_STATE_VIEW_MAX_BYTES = 64 * 1024;
const OPENCODE2_STATE_VIEW_MAX_AGE_MS = 30_000;
const MAX_TEXT_BYTES = 1024 * 1024;

export interface OpenCode2ProviderDependencies {
  /** Overrides the event-stream retry delay (tests). */
  monitorRetryMs?: number;
  /**
   * Longest silence the event monitor accepts once its stream has sent a
   * heartbeat (`OPENCODE2_EVENT_STREAM_SILENCE_MS` by default).
   */
  monitorSilenceMs?: number;
  /** Test seam for the silence watchdog's clock and timers. */
  monitorClock?: OpenCodeSilenceClock;
  /** Disable the live event monitor (tests that only exercise reads). */
  monitorEvents?: boolean;
  now?: () => number;
  /** The background-stop settle window (tests; `OPENCODE2_STOP_SETTLE_MS` by default). */
  stopSettleMs?: number;
  /** MCP registration timing (tests). */
  mcp?: ConstructorParameters<typeof OpenCode2McpServers>[1];
  /** The user's `openCodeModelProviders`, normalized; shapes the 2.x model picker. */
  allowedModelProviders?: () => Promise<readonly string[]>;
  /** A pipeline worker's own mailbox connection, for a turn with `workerMail`. */
  workerMailbox?: OpenCode2WorkerMailbox;
  /** Named in each session's instructions. */
  gitHubRepository?: OpenCode2GitHubRepositoryReader;
  /**
   * Present when this server is a coordinator's (`coordinator.ts`): what it
   * was launched with, which every session on it runs under.
   */
  coordinator?: OpenCode2CoordinatorAuthority;
}

type SessionState = {
  /** Live hint: a durable event arrived since the last authoritative read. */
  dirty: boolean;
};

/** `provider/model`, split on the first slash only (OpenRouter ids contain their own). */
export function parseOpenCode2Model(modelId: string | undefined): OpenCode2ModelRef | undefined {
  if (!modelId) return undefined;
  const slash = modelId.indexOf("/");
  if (slash <= 0 || slash === modelId.length - 1) return undefined;
  return { providerID: modelId.slice(0, slash), id: modelId.slice(slash + 1) };
}

export class OpenCode2Provider implements NativeAgentRuntimeProvider {
  readonly agent = "opencode" as const;
  private readonly sessions = new Map<string, SessionState>();
  private readonly refused = new Map<string, true>();
  private readonly tracker = new OpenCode2SequenceTracker();
  /** Models, commands, attachments, actions and session lifecycle (`features.ts`). */
  readonly features: OpenCode2SessionFeatures;
  private readonly monitor = new AbortController();
  private readonly monitorTask: Promise<void> | undefined;
  private activityCache: { at: number; running: ReadonlySet<string> } | undefined;
  /** {@link sessionState} answers kept while the event stream vouches for them. */
  private readonly stateViews = new Map<
    string,
    { key: string; at: number; value: OpenCode2SessionState }
  >();
  private disposed = false;
  /** The event stream is open now, so a change reaches the read side as a hint. */
  private streamConnected = false;
  /** Transcript, state, usage and interaction cards (`reads.ts`). */
  readonly reads: OpenCode2SessionReads;
  readonly interactions: OpenCode2SessionReads["interactions"];
  /** MCP connections, per-turn grants and workflow results (`workflow-results.ts`). */
  private readonly workflow: OpenCode2WorkflowTurns;
  private readonly grants: OpenCode2TurnGrants;
  /** A stopped run still has a user steer to withdraw before admitting more input. */
  private readonly pendingDeclineCleanup = new Set<string>();
  /** A coordinator's server: its rules, tools, agent and commands (`coordinator.ts`). */
  readonly coordinator: OpenCode2CoordinatorSessions | undefined;
  /** Background sub-agents and shells: activity, workflow waits and stop (`background-subagents.ts`). */
  private readonly background: OpenCode2BackgroundWork;
  private readonly compactionNotes: OpenCode2CompactionNotes;
  /** Background jobs from `experimental.job.updated` events, reconciled on (re)connect and gaps (`jobs.ts`). */
  readonly jobs: OpenCode2JobTracker;
  /**
   * When this provider, and so this server generation's view, began. A run
   * busy since before it that the server no longer lists as active was cut
   * short by a server stop (`restart-cut.ts`).
   */
  private readonly startedAt: number;

  constructor(
    private readonly client: OpenCode2Client,
    private readonly dependencies: OpenCode2ProviderDependencies = {},
  ) {
    this.startedAt = this.now();
    this.compactionNotes = new OpenCode2CompactionNotes(client, () => this.now());
    this.reads = new OpenCode2SessionReads(
      client,
      () => this.streamConnected,
      () => this.runningSessions([]),
      (sessionId) => this.background.tasks(sessionId),
    );
    this.jobs = new OpenCode2JobTracker(client, {
      live: () => this.streamConnected,
      now: () => this.now(),
    });
    this.background = new OpenCode2BackgroundWork(client, {
      running: (fresh) => this.runningSessions([], fresh),
      now: () => this.now(),
      jobs: this.jobs,
      ...(dependencies.stopSettleMs !== undefined
        ? { stopSettleMs: dependencies.stopSettleMs }
        : {}),
    });
    this.interactions = this.reads.interactions;
    const mcp = new OpenCode2McpServers(client, dependencies.mcp);
    const coordinator = dependencies.coordinator
      ? new OpenCode2CoordinatorSessions(client, mcp, dependencies.coordinator)
      : undefined;
    this.coordinator = coordinator;
    this.grants = new OpenCode2TurnGrants(
      client,
      coordinator ? { rules: () => coordinator.rules() } : undefined,
    );
    // Denial stops the run. Hold the admission lock until its inbox is cleaned
    // up or fenced for retry, so a later run cannot consume the old steer.
    this.interactions.configurePermissionDecline({
      runExclusive: (sessionId, resolve) => this.grants.runExclusive(sessionId, resolve),
      cleanup: async (sessionId) => {
        this.pendingDeclineCleanup.add(sessionId);
        this.markDirty(sessionId);
        await this.finishDeclineCleanup(sessionId).catch(() => undefined);
      },
    });
    this.workflow = new OpenCode2WorkflowTurns(mcp, this.grants, (sessionId) =>
      this.finishDeclineCleanup(sessionId),
    );
    this.features = new OpenCode2SessionFeatures(client, {
      now: () => this.now(),
      ...(dependencies.allowedModelProviders
        ? { allowedModelProviders: dependencies.allowedModelProviders }
        : {}),
    });
    if (dependencies.monitorEvents !== false) this.monitorTask = this.watchEvents();
  }

  registerSession(sessionId: string, registration?: ProviderSessionRegistration): void {
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, { dirty: true });
    this.reads.register(sessionId, registration);
  }

  releaseSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.stateViews.delete(sessionId);
    this.features.forget(sessionId);
    this.tracker.forget(sessionId);
    this.reads.forget(sessionId);
    this.compactionNotes.forget(sessionId);
  }

  async createSession(
    phase: string,
    label: string,
    options: ProviderCreateSessionOptions = {},
  ): Promise<string> {
    const model = await this.features.createModel(options);
    // A backend execution policy becomes the session's base rules
    // (`permissions.ts`), with a deny for every user MCP server its selection
    // leaves out; on a coordinator's server the launch's rules do.
    this.coordinator?.assertPolicy(options.policy);
    const base = this.coordinator
      ? await this.coordinator.rules()
      : openCode2PolicyRules(
          options.policy,
          await openCode2ConfiguredUserMcpServers(this.client, options.policy),
        );
    const reviewer = !this.coordinator && options.reviewerSession && options.policy;
    let session;
    try {
      session = await this.client.createSession({
        ...(model ? { model } : {}),
        ...(this.coordinator ? { agent: OPENCODE2_COORDINATOR_AGENT } : {}),
        metadata: openCode2CreateMetadata({
          phase,
          label,
          base,
          ...(reviewer ? { reviewerPolicy: options.policy } : {}),
        }),
        permissions: openCode2CreateRules(base),
      });
    } catch (error) {
      if (error instanceof OpenCode2RequestError) throw new PromptRejectedError(error.message);
      throw new ProviderUnavailableError("OpenCode 2.x session could not be created", {
        cause: error,
      });
    }
    this.features.noteCreated(session.id, model, options);
    // A coordinator's server runs the read-only policy: no shared instructions.
    if (!this.coordinator)
      await attachOpenCode2Instructions(
        this.client,
        session.id,
        options.policy,
        this.dependencies.gitHubRepository,
      );
    this.registerSession(session.id);
    return session.id;
  }

  /** Registers the turn's MCP connections before the at-most-once window. */
  async prepareDispatch(
    sessionId: string,
    options: ProviderPrepareDispatchOptions = {},
  ): Promise<void> {
    if (this.coordinator) {
      await this.coordinator.prepare();
      return;
    }
    await this.workflow.prepare(sessionId, options);
  }

  async send(sessionId: string, prompt: string, requested: ProviderSendOptions): Promise<void> {
    // A coordinator turn runs as `plan`, with its own tools and no command.
    const shaped = this.coordinator ? this.coordinator.sendOptions(requested) : requested;
    // Artifact grant, worker and tab mail as connections (`turn-connections.ts`).
    const options = await openCode2TurnConnections(
      shaped,
      this.coordinator ? undefined : this.dependencies.workerMailbox,
    );
    const text = boundedText(this.workflow.shapePrompt(prompt, options));
    this.registerSession(sessionId);
    if (this.coordinator) await this.coordinator.prepare();
    // Command resolution, files, model, effort and agent; nothing is dispatched yet.
    const prepared = await this.features.prepareSend(sessionId, prompt, options);
    await this.coordinator?.pinAgent(sessionId);
    // Grants, the prompt and settlement of one session never interleave.
    await this.workflow.dispatch(
      sessionId,
      options,
      async () => {
        await this.compactionNotes.withdrawObsolete(sessionId);
        await (prepared.kind === "command"
          ? this.dispatchCommand(sessionId, prepared, options)
          : this.dispatchPrompt(sessionId, text, options, prepared.files));
      },
      () => this.rememberRefusal(options.requestId),
    );
  }

  private async dispatchCommand(
    sessionId: string,
    prepared: Extract<OpenCode2PreparedSend, { kind: "command" }>,
    options: ProviderSendOptions,
  ): Promise<void> {
    try {
      await this.features.sendCommand(sessionId, prepared);
    } catch (error) {
      if (error instanceof PromptRejectedError) this.rememberRefusal(options.requestId);
      throw error;
    } finally {
      this.markDirty(sessionId);
    }
  }

  private async dispatchPrompt(
    sessionId: string,
    text: string,
    options: ProviderSendOptions,
    files: OpenCode2PreparedSend["files"],
  ): Promise<void> {
    const id = mintOpenCode2InputId(this.now());
    let answer: unknown;
    try {
      // `queue` runs after a run in progress instead of entering it mid-step;
      // on an idle session it starts a run (observed on 2.2.6).
      answer = await this.client.prompt(sessionId, {
        id,
        text,
        ...(files ? { files } : {}),
        delivery: "queue",
        metadata: { orkestrator: { requestId: options.requestId } },
      });
    } catch (error) {
      if (error instanceof OpenCode2RequestError) {
        this.rememberRefusal(options.requestId);
        throw new PromptRejectedError(`OpenCode refused the prompt: ${error.message}`);
      }
      throw new AmbiguousPromptDispatchError("OpenCode 2.x prompt dispatch is unconfirmed", {
        cause: error,
      });
    }
    const admission = checkOpenCode2Admission(answer, { id, text });
    if (admission.kind === "conflict") {
      throw new PromptRejectedError("OpenCode already holds different input under this id");
    }
    if (admission.kind === "unrecognized") {
      throw new AmbiguousPromptDispatchError(
        "OpenCode 2.x answered the prompt with an unknown shape",
      );
    }
    this.markDirty(sessionId);
  }

  async dispatchStatus(sessionId: string, requestId: string): Promise<ProviderDispatchStatus> {
    if (await this.hasEvidence(sessionId, requestId)) return "dispatched";
    return this.refused.has(requestId) ? "absent" : "unknown";
  }

  /**
   * A user's steer still waiting in the inbox is not delivered yet: a stop
   * withdraws it (`withdrawUserSteers`), so confirming it there would clear
   * the only receipt a Retry could use. It reads `unknown` until a run takes
   * it (history) or a stop withdraws it (`absent`). Other steers survive a
   * stop, so the inbox is evidence enough for them.
   */
  async steerStatus(sessionId: string, requestId: string): Promise<ProviderSteerDispatchStatus> {
    const evidence = await this.steerEvidence(sessionId, requestId);
    if (evidence === "history" || evidence === "inbox") return "dispatched";
    if (evidence === "withdrawable") return "unknown";
    return this.refused.has(requestId) ? "absent" : "unknown";
  }

  async status(sessionId: string): Promise<ProviderStatus> {
    return this.statusOf(sessionId);
  }

  /** {@link status}, reading the session through a state round's shared read when given. */
  private async statusOf(
    sessionId: string,
    round?: OpenCode2SessionRound,
    fresh = false,
  ): Promise<ProviderStatus> {
    // The session's own run: a background sub-agent's leaves the turn idle.
    if ((await this.runningSessions([sessionId], fresh)).has(sessionId)) {
      const waiting = await this.waitingOnUser(sessionId).catch(() => false);
      return waiting ? "blocked" : "running";
    }
    const read = round ? round.session() : this.client.getSession(sessionId);
    const session = await read.catch((error: unknown) => {
      if (error instanceof OpenCode2RequestError && error.status === 404) return undefined;
      throw error;
    });
    if (!session) return "missing";
    // Checked before the outcome, which still names the run before the cut one.
    // A failed or cut turn still consumed tokens; the read already has them.
    const contextUsage = openCode2ContextUsage(session);
    const cut = await this.restartCut(sessionId, session);
    if (cut) {
      throw new ProviderSessionFailedError("opencode", OPENCODE2_RESTART_CUT_MESSAGE, {
        interruption: "restart",
        ...(cut.requestId ? { interruptedRequestId: cut.requestId } : {}),
        ...(contextUsage ? { contextUsage } : {}),
      });
    }
    if (session.outcome === "failed" || session.outcome === "interrupted") {
      const state = await this.reads.sessionState(sessionId, "idle");
      throw new ProviderSessionFailedError(
        "opencode",
        state.error ?? TURN_STOPPED_BY_USER_MESSAGE,
        contextUsage ? { contextUsage } : {},
      );
    }
    return "idle";
  }

  /**
   * The session's newest run, when a stop of the server cut it short and
   * plain `opencode serve` will never resume it (`restart-cut.ts`); its
   * newest Orkestrator request id when it has one. Costs nothing beyond the
   * session read unless the session record already says so.
   */
  private async restartCut(
    sessionId: string,
    session: OpenCode2Session,
  ): Promise<OpenCode2CutRun | undefined> {
    if (!openCode2SessionRunUnsettledSince(session, this.startedAt)) return undefined;
    if ((await this.runningSessions([sessionId], true)).has(sessionId)) return undefined;
    return openCode2CutRun(
      await this.history(sessionId, OPENCODE2_EVIDENCE_SCAN_LIMIT),
      this.startedAt,
    );
  }

  /**
   * The status for a state read, which finds a settled run's outcome itself.
   * Only `cut` is passed on: the session record still names the run before a
   * cut one, so the state would report that run's outcome instead.
   */
  private async lifecycleStatus(
    sessionId: string,
    round?: OpenCode2SessionRound,
  ): Promise<{ status: ProviderStatus; cut?: OpenCode2CutRun }> {
    try {
      return { status: await this.statusOf(sessionId, round) };
    } catch (error) {
      if (!(error instanceof ProviderSessionFailedError)) throw error;
      if (error.interruption !== "restart") return { status: "idle" };
      return {
        status: "idle",
        cut: error.interruptedRequestId ? { requestId: error.interruptedRequestId } : {},
      };
    }
  }

  async activity(sessionId: string): Promise<ProviderActivityState> {
    return (await this.activityBatch([sessionId])).get(sessionId) ?? "missing";
  }

  /**
   * The session's own run, plus `backgroundWorkLive` while its run has
   * settled but a background sub-agent (2.3.0) or background shell (2.3.1)
   * of its will still report and wake it: a workflow awaiting this turn keeps
   * supervising it, as it does a Claude turn released to background agents.
   * A `fresh` read (after answering interactions) skips the cached activity
   * list so it samples OpenCode independently of earlier reads.
   */
  async observeSession(
    sessionId: string,
    options?: { fresh?: boolean },
  ): Promise<ProviderSessionObservation> {
    const round = this.sessionRound(sessionId);
    const status = await this.statusOf(sessionId, round, options?.fresh);
    if (status === "missing") return { status };

    // Workflows meter from the observation. Reuse the idle status read, and
    // keep a failed meter read from changing a known running or blocked status.
    const session = await round.session().catch(() => undefined);
    const contextUsage = openCode2ContextUsage(session);
    return {
      status,
      ...(contextUsage ? { contextUsage } : {}),
      ...(status === "idle" && (await this.background.live(sessionId))
        ? { backgroundWorkLive: true }
        : {}),
    };
  }

  /**
   * One `/api/session/active` read for every session, plus the background
   * jobs when any of them is not running (from the job events while the
   * stream keeps them current. Reconciliation checks recent synthetic reports
   * when a previously running job has left the list.
   * A session that is not running but owns a running descendant (a
   * background sub-agent, 2.3.0) or a background job, its own or a
   * descendant's (a shell whose timeout expired, 2.3.1; a sub-agent, an
   * image or video, a Code Mode script, 2.4.0), reads `working`: that is
   * still work in the environment, as a Claude session's live background
   * task is. Its composer stays free (`status` is its own run's).
   */
  async activityBatch(sessionIds: readonly string[]): Promise<Map<string, ProviderActivityState>> {
    const running = await this.runningSessions(sessionIds);
    const settled = sessionIds.filter((id) => !running.has(id));
    const shells =
      settled.length > 0
        ? await this.background.jobOwners().catch(() => new Set<string>())
        : new Set<string>();
    const owners = await this.background
      .owners(settled, shells.size > 0 ? new Set([...running, ...shells]) : running)
      .catch(() => new Set<string>());
    const result = new Map<string, ProviderActivityState>();
    for (const sessionId of sessionIds) {
      if (!running.has(sessionId)) {
        result.set(sessionId, owners.has(sessionId) || shells.has(sessionId) ? "working" : "idle");
        continue;
      }
      const waiting = await this.waitingOnUser(sessionId).catch(() => false);
      result.set(sessionId, waiting ? "waiting" : "working");
    }
    return result;
  }

  /**
   * The background jobs of the session and its descendants, as the state
   * snapshot's background task summaries (`jobs.ts`).
   */
  backgroundTasks(sessionId: string): Promise<OpenCode2BackgroundTask[]> {
    return this.background.tasks(sessionId);
  }

  /**
   * Stop one background task (`stop_native_agent_background_task`): a shell
   * by its id, any other job through the job cancel route. Activity keeps
   * reading `working` until the job settles and its report is handled.
   */
  async stopBackgroundTask(sessionId: string, taskId: string): Promise<void> {
    try {
      await this.background.stopTask(sessionId, taskId);
    } finally {
      this.markDirty(sessionId);
    }
  }

  /** The newest rows, oldest first, without what a staged Undo covers (`revert.ts`). */
  async messages(sessionId: string, options: { limit?: number } = {}): Promise<unknown[]> {
    return (
      await this.features.visibleHistory(sessionId, options.limit ?? OPENCODE2_EVIDENCE_SCAN_LIMIT)
    ).rows;
  }

  /**
   * The newest compaction in the history and the turn a staged Undo starts at:
   * either one changing means earlier text may be gone from the context. One
   * that has scrolled out of the scanned rows reads as none, which at worst
   * repeats what a caller sent once.
   */
  async contextGeneration(sessionId: string): Promise<string | undefined> {
    const { rows, revert } = await this.features.visibleHistory(
      sessionId,
      OPENCODE2_EVIDENCE_SCAN_LIMIT,
    );
    return openCode2ContextGeneration(rows, revert?.messageId).generation;
  }

  async holdCompactionNotes(sessionId: string, notes: CompactionNotes | null): Promise<void> {
    this.compactionNotes.hold(sessionId, notes);
  }

  async compactionNotesGiven(sessionId: string): Promise<CompactionNotesGiven | undefined> {
    const [{ rows, revert }, inbox] = await Promise.all([
      this.features.visibleHistory(sessionId, OPENCODE2_EVIDENCE_SCAN_LIMIT),
      this.client.listInbox(sessionId).catch((): OpenCode2InboxItem[] => []),
    ]);
    return openCode2NotesGiven(rows, inbox, revert?.messageId);
  }

  // ── reads (`reads.ts`) ─────────────────────────────────────────────────────

  transcriptSnapshot(...args: Parameters<OpenCode2SessionReads["transcriptSnapshot"]>) {
    return this.reads.transcriptSnapshot(...args);
  }

  transcriptPage(...args: Parameters<OpenCode2SessionReads["transcriptPage"]>) {
    return this.reads.transcriptPage(...args);
  }

  /**
   * Status, usage, model and terminal outcome; never the transcript.
   *
   * `round` shares this read's one session read with the composer
   * (`environment-provider.ts`); without one the status and the state share
   * a round of their own. While the event stream is connected the answer is
   * kept against the session's event revision ({@link stateViewKey}) and
   * reused until anything that could change it moves (efficiency 2005, T-2).
   */
  async sessionState(sessionId: string, round?: OpenCode2SessionRound) {
    const key = this.stateViewKey(sessionId);
    const kept = key ? this.stateViews.get(sessionId) : undefined;
    if (kept && kept.key === key && this.now() - kept.at < OPENCODE2_STATE_VIEW_MAX_AGE_MS) {
      this.stateViewReuses += 1;
      return kept.value;
    }
    const shared = round ?? new OpenCode2SessionRound(this.client, sessionId);
    // The run boundary first, then the status (`openCode2RunBoundary`), then
    // the session: the status's read is the round's, so the state reuses it.
    const runBoundary = await this.reads.runBoundary(sessionId);
    const { status, cut } = await this.lifecycleStatus(sessionId, shared);
    const value = await this.reads.sessionState(sessionId, status, runBoundary, shared, cut);
    // Kept only when nothing moved while it was read: an event that arrived
    // in between belongs to a newer view than this one.
    if (runBoundary !== false && key && key === this.stateViewKey(sessionId)) {
      this.keepStateView(sessionId, key, value);
    }
    return value;
  }

  /** A state round's shared session read, for a caller that adds its own reads to the round. */
  sessionRound(sessionId: string): OpenCode2SessionRound {
    return new OpenCode2SessionRound(this.client, sessionId);
  }

  /** Content-free count of state reads answered from a kept view (tests, diagnostics). */
  stateViewReuses = 0;

  /**
   * What a kept state view is valid for: the session's event revision and
   * history epoch, and the background jobs' version. Undefined, so nothing is
   * kept or reused, unless the stream is connected (only it moves the
   * revision), the session is registered (its events are the only ones
   * observed) and the job tracker is served from events.
   */
  private stateViewKey(sessionId: string): string | undefined {
    if (!this.streamConnected || !this.sessions.has(sessionId) || !this.jobs.current) {
      return undefined;
    }
    const transcript = this.reads.transcript;
    return `${transcript.historyEpoch(sessionId)}:${transcript.revision(sessionId)}:${this.jobs.version}`;
  }

  private keepStateView(sessionId: string, key: string, value: OpenCode2SessionState): void {
    // Byte bound per entry; the count bound below makes the whole bounded.
    if (JSON.stringify(value).length > OPENCODE2_STATE_VIEW_MAX_BYTES) {
      this.stateViews.delete(sessionId);
      return;
    }
    this.stateViews.delete(sessionId);
    this.stateViews.set(sessionId, { key, at: this.now(), value });
    while (this.stateViews.size > OPENCODE2_STATE_VIEW_MAX_ENTRIES) {
      this.stateViews.delete(this.stateViews.keys().next().value!);
    }
  }

  /** {@link sessionState} plus the newest normalized rows. */
  async interactiveState(sessionId: string) {
    const runBoundary = await this.reads.runBoundary(sessionId);
    const { status, cut } = await this.lifecycleStatus(sessionId);
    return this.reads.interactive(sessionId, status, runBoundary, cut);
  }

  refreshUsage(sessionId: string) {
    return this.reads.usage(sessionId);
  }

  recentTurnUsage(sessionId: string) {
    return this.reads.recentUsage(sessionId);
  }

  /** A `schema` turn's parsed final answer, once its run has settled. */
  async structured<T>(
    sessionId: string,
    requestId: string,
  ): Promise<StructuredOutputResult<T> | null> {
    const before = openCode2RequestRun(
      await this.history(sessionId, OPENCODE2_EVIDENCE_SCAN_LIMIT),
      requestId,
    );
    if (!before?.idle || (await this.background.live(sessionId, before))) return null;
    const after = openCode2RequestRun(
      await this.history(sessionId, OPENCODE2_EVIDENCE_SCAN_LIMIT),
      requestId,
    );
    // A completed continuation can itself launch a shell. Reconcile again
    // on the next read if it changed the boundary under this observation.
    if (after?.idle?.id !== before.idle.id) return null;
    return openCode2StructuredResult<T>(after, requestId);
  }

  /**
   * Restores a finished request's turn grant; false while its run is still
   * going. A run a server stop cut short has finished: nothing will resume it.
   */
  settleTurn(sessionId: string, requestId: string): Promise<boolean> {
    return this.workflow.settleTurn(
      sessionId,
      requestId,
      () => this.history(sessionId, OPENCODE2_EVIDENCE_SCAN_LIMIT),
      // An unreadable session is not evidence that its run is over.
      async () => {
        const session = await this.client.getSession(sessionId).catch(() => undefined);
        if (!session) return false;
        return (await this.restartCut(sessionId, session).catch(() => undefined)) !== undefined;
      },
      // A background sub-agent or shell still owes this request a run.
      (run) => this.background.live(sessionId, run),
    );
  }

  /** The user's MCP servers on this location; Orkestrator's own are not listed. */
  mcpServers(
    _sessionId?: string,
    options: ProviderReadOptions = {},
  ): Promise<NativeAgentMcpServer[]> {
    return this.workflow.mcpServers(options.signal);
  }

  mcpServerAction(_sessionId: string, serverId: string, action: NativeAgentMcpServerAction) {
    return this.workflow.mcpServerAction(serverId, action);
  }

  async abort(sessionId: string): Promise<void> {
    await this.grants.runExclusive(sessionId, async () => {
      try {
        let requestId: string | undefined;
        const quiet = await this.background.stop(sessionId, async (signal) => {
          const owner = await this.grants.owner(sessionId, signal);
          if (owner && !owner.settled) requestId = owner.requestId;
          await this.client.interrupt(sessionId, { resume: false, signal });
          // Rejecting an interaction can advance the run. Withdraw held
          // steers first, then drain any runs woken by reports.
          await this.withdrawUserSteers(sessionId, signal).catch(() => undefined);
          await this.rejectPendingRequests(sessionId, signal);
        });
        if (!quiet) throw new ProviderUnavailableError("OpenCode 2.x stop is still pending");
        if (requestId) await this.grants.settle(sessionId, requestId);
      } catch (error) {
        if (error instanceof OpenCode2RequestError && error.status === 404) return;
        if (error instanceof ProviderUnavailableError) throw error;
        throw new ProviderUnavailableError("OpenCode 2.x interrupt failed", { cause: error });
      } finally {
        this.markDirty(sessionId);
      }
    });
  }

  /**
   * A stop ends the turn the user's steers were written for, so any still in
   * the inbox (held behind a card until a step boundary that never came) are
   * withdrawn rather than delivered ahead of the next prompt (to-do 8100 (retired)).
   * A withdrawn steer then reads `absent`: positive evidence it was removed.
   * Mail, queued and pipeline steers carry no `user` mark and stay, so they
   * still reach the agent. Report incomplete withdrawal so a permission
   * decline can fence dispatch until cleanup succeeds.
   */
  private async withdrawUserSteers(sessionId: string, signal: AbortSignal): Promise<boolean> {
    const inbox = await this.client.listInbox(sessionId, signal);
    const removed = await Promise.all(
      inbox.map(async (item) => {
        const requestId = userSteerRequestId(item.payload?.metadata);
        if (!requestId) return true;
        try {
          await this.client.withdrawInput(sessionId, item.id, signal);
          this.rememberRefusal(requestId);
          return true;
        } catch (error) {
          log.warn("steer.withdraw-failed", { error: formatLogError(error, { message: false }) });
          return false;
        }
      }),
    );
    return removed.every(Boolean);
  }

  /** Called under the same lock as decline, dispatch and steer admission. */
  private async finishDeclineCleanup(sessionId: string): Promise<void> {
    if (!this.pendingDeclineCleanup.has(sessionId)) return;
    const signal = AbortSignal.timeout(OPENCODE2_DECLINE_WITHDRAW_TIMEOUT_MS);
    const complete = await this.withdrawUserSteers(sessionId, signal).catch((error: unknown) => {
      log.warn("steer.withdraw-failed", { error: formatLogError(error, { message: false }) });
      return false;
    });
    if (!complete) {
      throw new ProviderDispatchPreparationError(
        "OpenCode is still withdrawing a declined turn's steers",
      );
    }
    this.pendingDeclineCleanup.delete(sessionId);
  }

  /** Stop owned work and forget the session. Never deletes the conversation. */
  async closeSession(sessionId: string): Promise<void> {
    await this.abort(sessionId);
    await this.workflow.closeSession(sessionId);
    this.releaseSession(sessionId);
  }

  async steerSupported(): Promise<boolean> {
    return true;
  }

  async activeSteerRun(sessionId: string): Promise<ProviderActiveSteerRun> {
    let running: ReadonlySet<string>;
    try {
      running = await this.runningSessions([sessionId], true);
    } catch {
      return { state: "unknown" };
    }
    if (!running.has(sessionId)) return { state: "idle" };
    try {
      return { state: "running", runId: await this.currentRunId(sessionId) };
    } catch {
      return { state: "unknown" };
    }
  }

  async performSessionAction(
    sessionId: string,
    action: ProviderNativeAgentSessionAction,
  ): Promise<NativeAgentSessionActionOutcome> {
    if (action.kind !== "steer") {
      try {
        return await this.features.performAction(sessionId, action);
      } finally {
        this.markDirty(sessionId);
      }
    }
    return this.grants.runExclusive(sessionId, async () => {
      const text = boundedText(action.text);
      await this.finishDeclineCleanup(sessionId);
      const current = await this.activeSteerRun(sessionId);
      if (current.state === "idle") return { outcome: "idle" };
      if (current.state !== "running") {
        throw new ProviderUnavailableError("OpenCode 2.x run state is unavailable");
      }
      if (current.runId !== action.expectedRunId) return { outcome: "mismatch" };
      // A retry of a steer this server already holds must not post it again:
      // each post is a new input. One a run has taken is delivered; one still
      // in the inbox stays unconfirmed until a run takes it or a stop withdraws it.
      const evidence = await this.steerEvidence(sessionId, action.requestId);
      if (evidence === "history") return { outcome: "applied", requestId: action.requestId };
      if (evidence) return { outcome: "unknown", requestId: action.requestId };
      const id = mintOpenCode2InputId(this.now());
      let answer: unknown;
      try {
        answer = await this.client.prompt(sessionId, {
          id,
          text,
          delivery: "steer",
          metadata: {
            orkestrator: {
              requestId: action.requestId,
              steer: true,
              ...(action.origin === "user" ? { user: true } : {}),
            },
          },
        });
      } catch (error) {
        if (error instanceof OpenCode2RequestError) {
          this.rememberRefusal(action.requestId);
          throw new PromptRejectedError(`OpenCode refused the steer: ${error.message}`);
        }
        log.warn("steer.unconfirmed", { error: formatLogError(error, { message: false }) });
        return { outcome: "unknown", requestId: action.requestId };
      } finally {
        this.markDirty(sessionId);
      }
      const admission = checkOpenCode2Admission(answer, { id, text });
      if (admission.kind === "admitted") return { outcome: "applied", requestId: action.requestId };
      if (admission.kind === "conflict") {
        throw new PromptRejectedError("OpenCode already holds different input under this id");
      }
      return { outcome: "unknown", requestId: action.requestId };
    });
  }

  // ── session features (`features.ts`) ───────────────────────────────────────

  async forkSession(sessionId: string, messageId?: string): Promise<NativeAgentForkOutcome> {
    const outcome = await this.features.fork(sessionId, messageId);
    if (this.coordinator) {
      const forked = outcome.sessionId;
      await this.grants.runExclusive(forked, () => this.grants.restate(forked));
    }
    this.registerSession(outcome.sessionId);
    return outcome;
  }

  listResumableSessions(options?: { includeArchived?: boolean }) {
    return this.features.listResumable(options);
  }

  /**
   * The resume picker's remove/restore. A conversation this server still holds
   * for a tab or a run is refused, as Codex and Cursor refuse one (409): 2.x
   * would go on accepting turns for it while the picker reports it archived.
   * Restoring is always allowed.
   */
  async setResumableSessionArchived(resumableSessionId: string, archived: boolean): Promise<void> {
    const sessionId = openCode2ResumeSessionId(resumableSessionId) ?? resumableSessionId;
    await this.grants.runExclusive(sessionId, async () => {
      if (archived && this.sessions.has(sessionId)) {
        throw new PromptRejectedError("This conversation is open in a tab");
      }
      await this.features.setArchived(resumableSessionId, archived);
    });
  }

  /**
   * A resume-list id (or a bare 2.x id) as the session it names, checked to
   * exist. On a coordinator's server the launch's rules are restated first.
   */
  async resumeSession(resumableSessionId: string): Promise<string> {
    const key = openCode2ResumeSessionId(resumableSessionId) ?? resumableSessionId;
    return this.grants.runExclusive(key, async () => {
      const sessionId = await this.features.resumableSession(resumableSessionId);
      if (this.coordinator) await this.grants.restate(sessionId);
      // A conversation from before the instructions entry existed gets it now.
      else
        await attachOpenCode2Instructions(
          this.client,
          sessionId,
          undefined,
          this.dependencies.gitHubRepository,
        );
      this.registerSession(sessionId);
      return sessionId;
    });
  }

  /**
   * Restate a session's execution policy. On a coordinator's server the
   * launch's rules apply and any other policy is refused; elsewhere the
   * policy becomes the session's base rules.
   */
  async synchronizeSessionPolicy(
    sessionId: string,
    policy: NativeAgentExecutionPolicy,
  ): Promise<void> {
    if (this.coordinator) {
      this.coordinator.assertPolicy(policy);
      await this.grants.runExclusive(sessionId, () => this.grants.restate(sessionId));
      return;
    }
    const base = openCode2PolicyRules(policy);
    await this.grants.runExclusive(sessionId, () => this.grants.rebase(sessionId, base));
  }

  setSessionTitle(sessionId: string, title: string): Promise<void> {
    return this.features.setTitle(sessionId, title);
  }

  authStatus(): Promise<NativeAgentAuthStatus> {
    return this.features.authStatus();
  }

  /** A coordinator runs no provider command (`coordinator.ts`), so it lists none. */
  async commandCatalogue(): Promise<ProviderCommandCatalogue> {
    if (this.coordinator) return { enhanced: true, commands: [], status: "unsupported" };
    return this.features.commandCatalogue();
  }

  async refreshCommands(): Promise<ProviderCommandRefreshResult> {
    if (this.coordinator) return { outcome: "unsupported" };
    return this.features.refreshCommands();
  }

  async slashCommands() {
    return (await this.commandCatalogue()).commands;
  }

  runtimeHealth(sessionId: string): Promise<ProviderRuntimeHealth> {
    return this.features.runtimeHealth(sessionId);
  }

  refreshCatalog(): void {
    this.features.refreshCatalog();
  }

  /** The unfiltered catalogue (no allowlist), for the durable cache. */
  async rawModelCatalog(): Promise<AgentModel[]> {
    return (await readOpenCode2ModelCatalogue(this.client, [])).models;
  }

  /**
   * Whether any session on this server has a run in progress, whichever
   * provider owns it: a tab's, a pipeline's, a review's or one no provider in
   * this backend registered. A parked permission or form belongs to a run, so
   * it reads busy too. One fresh `/api/session/active` read, never the cache.
   */
  async serverBusy(): Promise<boolean> {
    const running = await this.client.activeSessions();
    this.activityCache = { at: this.now(), running };
    return running.size > 0;
  }

  /**
   * Rebuild every loaded location, so the server reads its configuration
   * again (`POST /api/location/reload`). It cancels pending permissions and
   * forms; callers reload only an idle server. It also drops the runtime MCP
   * servers every provider registered, which the next turn re-registers
   * (`mcp.ts`).
   */
  async reloadLocations(): Promise<void> {
    try {
      await this.client.api("POST", "/api/location/reload", "OpenCode configuration reload", {
        signal: AbortSignal.timeout(30_000),
      });
      // The reload answers before the location is rebuilt, and a catalogue
      // read in between answers an empty command list (seen on 2.2.6), which
      // would be cached as the truth. Since 2.2.7 no read waits for the
      // rebuilt location; its plugin list stays empty until the rebuild has
      // loaded, and its commands with it (observed on 2.3.0), so the gate is
      // held until that list fills.
      const rebuilt = await this.client
        .awaitPlugins({ timeoutMs: 30_000 })
        .catch((error: unknown) => {
          log.debug("location.reload-unconfirmed", {
            error: formatLogError(error, { message: false }),
          });
          return undefined;
        });
      if (rebuilt === "timeout") log.debug("location.reload-unconfirmed", { plugins: "timeout" });
    } finally {
      // Even an ambiguous failure may have rebuilt the location and dropped
      // every runtime MCP server on it: no provider trusts its registrations.
      noteOpenCode2LocationsReloaded(this.client.baseUrl);
    }
    this.refreshCatalog();
  }

  observationStreamLive(): boolean {
    return this.monitorTask !== undefined && !this.monitor.signal.aborted;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.background.dispose();
    this.monitor.abort();
    await this.monitorTask?.catch(() => undefined);
    this.sessions.clear();
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  /** Oldest first, every row: the evidence scans must see a staged revert's rows too. */
  private async history(sessionId: string, limit: number): Promise<OpenCode2Message[]> {
    let page;
    try {
      page = await this.client.listMessages(sessionId, { limit, order: "desc" });
    } catch (error) {
      if (error instanceof OpenCode2RequestError && error.status === 404) return [];
      throw error;
    }
    return [...page.messages].reverse();
  }

  /** The same id the session projection publishes as `turnRunId` (`session-state.ts`). */
  private currentRunId(sessionId: string): Promise<string> {
    return openCode2RunId(this.client, sessionId);
  }

  /** Where this steer's request id is held: taken by a run, or still in the inbox. */
  private async steerEvidence(
    sessionId: string,
    requestId: string,
  ): Promise<"history" | "inbox" | "withdrawable" | undefined> {
    const [rows, inbox] = await Promise.all([
      this.history(sessionId, OPENCODE2_EVIDENCE_SCAN_LIMIT),
      this.client.listInbox(sessionId).catch((): OpenCode2InboxItem[] => []),
    ]);
    if (rows.some((row) => carriesRequest(row.metadata, requestId))) return "history";
    const held = inbox.find((item) => carriesRequest(item.payload?.metadata, requestId));
    if (!held) return undefined;
    return userSteerRequestId(held.payload?.metadata) === requestId ? "withdrawable" : "inbox";
  }

  private async hasEvidence(sessionId: string, requestId: string): Promise<boolean> {
    const [rows, inbox] = await Promise.all([
      this.history(sessionId, OPENCODE2_EVIDENCE_SCAN_LIMIT),
      this.client.listInbox(sessionId).catch((): OpenCode2InboxItem[] => []),
    ]);
    return (
      rows.some((row) => carriesRequest(row.metadata, requestId)) ||
      inbox.some((item) => carriesRequest(item.payload?.metadata, requestId))
    );
  }

  private async waitingOnUser(sessionId: string): Promise<boolean> {
    const [permissions, forms] = await Promise.all([
      this.client.listPermissions(sessionId),
      this.client.listForms(sessionId),
    ]);
    return permissions.length > 0 || forms.length > 0;
  }

  /** Approvals and questions deny on the way out (AGENTS.md invariant 10). */
  private async rejectPendingRequests(sessionId: string, signal: AbortSignal): Promise<void> {
    const [permissions, forms] = await Promise.all([
      this.client.listPermissions(sessionId, signal).catch(() => []),
      this.client.listForms(sessionId, signal).catch(() => []),
    ]);
    await Promise.all([
      ...permissions.map((request) =>
        this.client
          .replyPermission(sessionId, request.id, "reject", undefined, signal)
          .catch(() => undefined),
      ),
      ...forms.map((form) =>
        this.client
          .rejectForm(sessionId, form.id, "The turn was stopped.", signal)
          .catch(() => undefined),
      ),
    ]);
  }

  private async runningSessions(
    sessionIds: readonly string[],
    fresh = false,
  ): Promise<ReadonlySet<string>> {
    const cached = this.activityCache;
    const anyDirty = sessionIds.some((id) => this.sessions.get(id)?.dirty !== false);
    if (
      !fresh &&
      cached &&
      !anyDirty &&
      this.observationStreamLive() &&
      this.now() - cached.at < ACTIVITY_CACHE_MS
    ) {
      return cached.running;
    }
    const running = await this.client.activeSessions();
    this.activityCache = { at: this.now(), running };
    for (const id of sessionIds) {
      const state = this.sessions.get(id);
      if (state) state.dirty = false;
    }
    return running;
  }

  private markDirty(sessionId: string): void {
    // A local action can finish before the stream reports it. Move the key
    // even if another read clears the activity dirty flag in the meantime.
    this.reads.transcript.invalidate(sessionId);
    this.markActivityDirty(sessionId);
  }

  private markActivityDirty(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state) state.dirty = true;
    this.activityCache = undefined;
  }

  private rememberRefusal(requestId: string): void {
    this.refused.set(requestId, true);
    while (this.refused.size > MAX_REFUSED_REQUESTS) {
      this.refused.delete(this.refused.keys().next().value!);
    }
  }

  /**
   * Live events only mark sessions dirty; reads stay authoritative. A dropped
   * stream, a sequence gap or an oversized frame marks everything dirty so the
   * next read goes to the server.
   *
   * A stream that stays open but goes quiet is a loss too: while it counts as
   * connected the transcript may answer "unchanged" without a read. Each
   * connection gets a silence watchdog, armed by the server's first
   * `: heartbeat` comment and fed by every chunk read, that aborts the
   * connection onto the same loss path (to-do 7559, retired; see
   * recurring-work.md B22). It is stopped whenever the connection ends
   * (AGENTS.md invariant 15).
   */
  private async watchEvents(): Promise<void> {
    const retryMs = this.dependencies.monitorRetryMs ?? 1_000;
    while (!this.disposed) {
      const connection = new AbortController();
      const abortConnection = () => connection.abort();
      this.monitor.signal.addEventListener("abort", abortConnection, { once: true });
      const watchdog = new OpenCodeStreamSilenceWatchdog(
        (silenceMs) => {
          log.warn("monitor.silent", { silenceMs });
          connection.abort();
        },
        {
          silenceMs: this.dependencies.monitorSilenceMs ?? OPENCODE2_EVENT_STREAM_SILENCE_MS,
          ...(this.dependencies.monitorClock ? { clock: this.dependencies.monitorClock } : {}),
        },
      );
      try {
        const body = await this.client.openEvents(connection.signal);
        // Whatever changed while the stream was down was never hinted.
        this.reads.transcript.invalidateAll(true);
        this.jobs.invalidate();
        this.streamConnected = true;
        // Job events are ephemeral: re-read the list once the stream is open.
        this.reconcileJobs();
        await readOpenCode2Events(
          body,
          (signal) => {
            if (signal.kind === "desync") {
              this.compactionNotes.desynced();
              this.reads.transcript.invalidateAll(true);
              this.jobs.invalidate();
              this.reconcileJobs();
              return this.markAllDirty();
            }
            // A job of any session, a child's included, can keep a registered one working.
            if (this.jobs.observe(signal.event)) {
              this.activityCache = undefined;
              return;
            }
            const sessionId = openCode2EventSessionId(signal.event);
            if (!sessionId || !this.sessions.has(sessionId)) return;
            const durable = signal.event.durable;
            if (durable && this.tracker.note(sessionId, durable.seq) === "gap") {
              this.reads.transcript.invalidate(sessionId);
              // A job update may have gone with it. 2.4.4 skips durable
              // sequence numbers on a healthy stream (seen at every step), so
              // the jobs keep being served from events and are re-read in
              // the background, at most once per JOB_GAP_RECONCILE_MS.
              this.reconcileJobsAfterGap();
            }
            this.reads.observe(sessionId, signal.event);
            this.compactionNotes.observe(sessionId, signal.event);
            if (durable) this.markActivityDirty(sessionId);
          },
          connection.signal,
          (heartbeat) => watchdog.frame(heartbeat),
        );
      } catch (error) {
        if (this.disposed) return;
        log.debug("events.dropped", { error: formatLogError(error, { message: false }) });
      } finally {
        watchdog.stop();
        this.monitor.signal.removeEventListener("abort", abortConnection);
        this.streamConnected = false;
        this.compactionNotes.desynced();
        this.jobs.invalidate();
      }
      this.reads.transcript.invalidateAll(true);
      this.markAllDirty();
      if (this.disposed) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, retryMs);
        this.monitor.signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
    }
  }

  private lastGapReconcile: number | undefined;

  private reconcileJobsAfterGap(): void {
    const now = this.now();
    if (this.lastGapReconcile !== undefined && now - this.lastGapReconcile < JOB_GAP_RECONCILE_MS)
      return;
    this.lastGapReconcile = now;
    this.reconcileJobs();
  }

  /** A reconciling job read in the background; a failure leaves the next read to retry. */
  private reconcileJobs(): void {
    if (this.disposed) return;
    this.jobs.reconcile(this.monitor.signal).catch((error: unknown) => {
      log.debug("background.unreadable", { error: formatLogError(error, { message: false }) });
    });
  }

  private markAllDirty(): void {
    for (const state of this.sessions.values()) state.dirty = true;
    this.activityCache = undefined;
  }
}

/** The request id of a steer the user typed (`orkestrator.user`), else undefined. */
function userSteerRequestId(metadata: unknown): string | undefined {
  const orkestrator = asRecord(asRecord(metadata)?.orkestrator);
  if (orkestrator?.steer !== true || orkestrator.user !== true) return undefined;
  return typeof orkestrator.requestId === "string" ? orkestrator.requestId : undefined;
}

function carriesRequest(metadata: unknown, requestId: string): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  const orkestrator = (metadata as { orkestrator?: unknown }).orkestrator;
  return (
    !!orkestrator &&
    typeof orkestrator === "object" &&
    (orkestrator as { requestId?: unknown }).requestId === requestId
  );
}

function boundedText(text: string): string {
  if (!text.trim()) throw new PromptRejectedError("The prompt is empty");
  if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
    throw new PromptRejectedError("The prompt exceeds OpenCode 2.x's 1 MB input bound");
  }
  return text;
}
