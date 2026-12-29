import type {
  CompactionAttempt,
  CompactionSignals,
  PendingCompactionRow,
} from "../app-server-runtime-compaction.js";
/**
 * Two-layer session model for the app-server engine.
 *
 * app-server notifications identify a Codex **threadId**, not an Orkestrator
 * bridge session id. Two tabs can legitimately resume the same persisted thread,
 * so the bridge needs a canonical owner per thread rather than a transcript per
 * tab:
 *
 *   BridgeSession (one per tab)  ──┐
 *   BridgeSession (one per tab)  ──┼──▶ ThreadContext (one per Codex threadId)
 *                                  │      canonical messages
 *                                  │      at most one active turn
 *                                  └──    reference count
 *
 * Without this, the same conversation would exist as two divergent in-memory
 * transcripts and both tabs could start overlapping turns on one thread.
 */
import { isPeerMailCarrierContent } from "@orkestrator/protocol/agent-mail";
import { isGoalCarrierContent } from "@orkestrator/protocol/native-agent-goal";
import { nativeAsyncQuestionItemId } from "@orkestrator/protocol/native-agent";
import type { EngineGeneration, EngineTurnConfig } from "../engine/types.js";
import type { NormalizedMessage } from "../messages/types.js";
import type { TurnAccumulator } from "./turn-accumulator.js";
import type { PersistedSessionTitleSource } from "../session-title-index.js";
import type { RecentlyRevisedRows } from "@orkestrator/protocol/node/revised-rows";
import {
  MAX_STRUCTURED_OUTPUT_TURNS,
  type StructuredOutputResult,
  type StructuredOutputTurnRecord,
} from "@orkestrator/protocol/structured-output";

export type SessionTitleSource = "codex" | PersistedSessionTitleSource;

/**
 * Externally visible session status.
 *
 * `status` keeps the pre-migration `idle | running | error` contract so the build
 * pipeline and existing UI keep working; `phase` carries the detail that
 * app-server makes possible. Crucially `cancelling` and `recovering` both report
 * `running`: reporting them as idle would let the pipeline advance a phase, or a
 * tab start a new prompt, while the previous turn may still be executing.
 */
export type SessionPhase = "starting" | "running" | "cancelling" | "recovering" | "idle" | "failed";

export type ExternalSessionStatus = "idle" | "running" | "error";

/**
 * Cap on a session's built-in slash-command transcript.
 *
 * These entries have no Codex rollout behind them and survive `detachThread`
 * (which clears `ThreadContext.messages`), so this is the one transcript buffer
 * with no other eviction path. Bounded like every other in-memory buffer rather
 * than growing for the lifetime of the tab.
 */
export const MAX_LOCAL_MESSAGES = 50;
export const MAX_ASYNC_QUESTION_ITEM_IDS = 64;
export const MAX_ASYNC_QUESTION_ITEM_ID_LENGTH = 2_048;
export const CODEX_RESTARTED_MID_TURN_MESSAGE =
  "Codex restarted before this turn finished, so its work stopped partway. Send a message to continue.";

/** One content-free, bounded notice for the last restart-interrupted turn. */
export interface RestartFailureNotice {
  turnId: string;
}

/**
 * Whether `next` is `previous` with only the oldest entries pushed out by
 * newer ones, which is how a full bounded list overflows.
 */
function overflowedOnly(previous: readonly string[], next: readonly string[]): boolean {
  for (let dropped = 0; dropped <= previous.length; dropped++) {
    const kept = previous.length - dropped;
    if (kept > next.length) continue;
    let matches = true;
    for (let i = 0; i < kept; i++) {
      if (previous[dropped + i] !== next[i]) {
        matches = false;
        break;
      }
    }
    if (matches) return dropped === 0 || next.length >= MAX_ASYNC_QUESTION_ITEM_IDS;
  }
  return false;
}

/** Rowless supersessions retained per coordinator thread. */
const MAX_SUPERSEDED_QUESTION_IDS = 256;

/**
 * Which inline questions a coordinator still asks the user to answer.
 *
 * An accepted ordinary follow-up supersedes every question above its user
 * row. The boundary is that row itself, found by scanning, not a position, so
 * a row inserted above it later (a steer placed before a rendered response, a
 * compaction marker) cannot move it. A follow-up whose row the live
 * transcript never got (a steer that lost its race with turn completion, or
 * one only confirmed by a status read) supersedes by item ID instead.
 */
export interface CoordinatorQuestionIndex {
  /** Question IDs superseded without a user row, oldest first. */
  supersededIds: string[];
  /** A follow-up whose dispatch is not proven yet, and its provisional row. */
  pending?: { requestId: string; message: NormalizedMessage };
}

function appendAsyncQuestionItemIds(
  target: string[],
  messages: readonly NormalizedMessage[],
  start = 0,
  skip?: ReadonlySet<string>,
): boolean {
  let changed = false;
  for (let i = start; i < messages.length; i++) {
    const message = messages[i]!;
    for (const part of message.parts) {
      const itemId = part.type === "async-question" ? part.asyncQuestion?.itemId : undefined;
      if (
        typeof itemId !== "string" ||
        itemId.length === 0 ||
        itemId.length > MAX_ASYNC_QUESTION_ITEM_ID_LENGTH ||
        skip?.has(itemId) ||
        target.includes(itemId)
      ) {
        continue;
      }
      target.push(itemId);
      changed = true;
      if (target.length > MAX_ASYNC_QUESTION_ITEM_IDS) target.shift();
    }
  }
  return changed;
}

export function phaseToExternalStatus(phase: SessionPhase): ExternalSessionStatus {
  switch (phase) {
    case "starting":
    case "running":
    case "cancelling":
    case "recovering":
      return "running";
    case "failed":
      return "error";
    case "idle":
      return "idle";
  }
}

export interface BridgeSession {
  id: string;
  /** Null until the first prompt materializes a Codex thread. */
  threadId: string | null;
  config: EngineTurnConfig;
  /**
   * `config.policy` is a copy restored from disk, not live yet. It stays in
   * force, but the next policy a request sends replaces it whatever it is, which
   * is how a wider policy reaches a session after a bridge restart (H4). Set
   * false once a request sets a policy or a prompt starts under this one. Never
   * persisted.
   */
  policyPending?: boolean;
  /** Guards provider-side configuration updates against a newer user edit. */
  configurationRevision: number;
  title?: string;
  titleSource?: SessionTitleSource;
  lastAcceptedRequestId?: string;
  /** Last completed constrained turn, kept outside the renderer tree. */
  structuredOutput?: StructuredOutputResult;
  /** Request id for the structured turn currently running or last completed. */
  structuredOutputRequestId?: string;
  /** Bounded turn ledger used to reproduce live filtering after rollout hydration. */
  structuredOutputTurns?: StructuredOutputTurnRecord[];
  restartFailure?: RestartFailureNotice;
  /** Bridge-observed turn reroutes that Codex does not write to its rollout. */
  confirmedModelsByTurn?: Record<string, string>;
  lastAccessed: number;
  createdAt: number;
  /** Attachments staged by the current prompt request. */
  pendingAttachments: PromptAttachmentInput[];
  /** Built-in slash-command transcript entries, which have no Codex rollout. */
  localMessages: NormalizedMessage[];
  /**
   * True once the `localMessages` ring buffer has dropped an entry.
   *
   * The buffer is the whole transcript for a session whose rollout could not be
   * resumed, so a silent drop is lost history rather than a discarded `/help`.
   * Readers report it so the display can say history is missing instead of
   * presenting the retained tail as the complete conversation.
   */
  localMessagesTrimmed: boolean;
  /** Bounded content-free attention index used by the no-touch activity poll. */
  asyncQuestionItemIds: string[];
  /**
   * Advances whenever an ID leaves `asyncQuestionItemIds` for any reason other
   * than newer cards pushing it out of the bounded list (a rewind, a superseding
   * coordinator follow-up). The backend keeps unanswered IDs a full list no
   * longer names only while this stays the same. Process-local.
   */
  asyncQuestionEpoch?: number;
  /**
   * Monotonic in-memory transcript revision for cheap change detection.
   *
   * This deliberately belongs to the bridge session rather than the thread:
   * local slash-command messages are session-only, while shared thread changes
   * advance every attached session together.
   */
  messageRevision: number;
  /**
   * Advances when history is reconstructed or rewritten (hydrate, rewind, fork).
   * Ordinary appends only bump `messageRevision`.
   */
  contentEpoch: number;
  /**
   * True when `localMessages` contains history recovered from a rollout that
   * app-server could no longer resume. The first accepted turn on the replacement
   * thread carries a bounded copy so the model does not silently lose context.
   */
  recoveredContextPending: boolean;
  /**
   * Rows that changed behind a newer row, newest change first, for the
   * transcript summary's `revisedMessages`; noted with the revision bump
   * (`bumpMessageRevision`). A late update can land on a row newer ones have
   * pushed out of the live window, which readers do not re-read. Ids from an
   * earlier history name nothing in a new one, so a new epoch clears it.
   */
  revisedRows?: RecentlyRevisedRows;
  /**
   * Why the latest turn, a read-only one, ran without Codex's command sandbox
   * (`codex-read-only-sandbox.ts`). Cleared by the next turn. In memory only.
   */
  readOnlyCommandSandboxOff?: string;
}

export interface PromptAttachmentInput {
  type: "image";
  path: string;
  dataUrl?: string;
  filename?: string;
}

/** A turn-time sign-in notice; see {@link ThreadContext.authNotice}. */
export interface ThreadAuthNotice {
  state: "needs-auth" | "expired";
  message: string;
  /** Distinguishes a new occurrence from one the user already dismissed. */
  occurrenceId: string;
}

export interface ThreadContext {
  threadId: string;
  /**
   * Moves on every compaction or rollback this context sees; created with the
   * context, so a detach, a reload or a restart starts a new one
   * (`context-generation.ts`, network-bytes 2032). Reported by `/activity`.
   */
  contextGeneration?: import("@orkestrator/protocol/context-generation").ContextGeneration;
  /** Project notes added after a compaction in the running turn (`compaction-notes.ts`). */
  compactionNotes?: import("../compaction-notes.js").CompactionNotesInjection;
  /** Engine-side address; changes when a generation restart re-resumes. */
  engineHandle: string;
  /** Generation this context is currently bound to. */
  engineGeneration: EngineGeneration;
  /**
   * Prompt-scoped thread configuration (MCP approvals, hosted web search)
   * actually applied to the loaded thread. Undefined means unknown: a plain
   * resume in the same generation cannot certify configuration was applied.
   */
  promptThreadConfig?: string;
  projectSkillsRevision?: number;
  /**
   * Set while the thread's latest turn is a read-only turn running without
   * Codex's command sandbox: every approval it asks for is declined at once.
   */
  readOnlyCommandSandboxOff?: string;
  bridgeSessionIds: Set<string>;
  /** The one canonical transcript for this Codex thread. */
  messages: NormalizedMessage[];
  /** Bounded item-id index shared by every session attached to this thread. */
  asyncQuestionItemIds: string[];
  /** Present only for a coordinator thread: see {@link CoordinatorQuestionIndex}. */
  coordinatorQuestions?: CoordinatorQuestionIndex;
  activeTurn: TurnAccumulator | null;
  phase: SessionPhase;
  /**
   * Backend wall-clock time at which the current turn entered `starting`.
   *
   * Kept on the canonical thread rather than a renderer so every attached
   * client — including one opened mid-turn — observes the same elapsed time.
   */
  turnStartedAt?: string;
  error?: string;
  /**
   * app-server's `codexErrorInfo` code for the failure in `error`, when the
   * turn's terminal error carried one (`usageLimitExceeded`,
   * `apiKeySpendLimitExceeded`…). Kept and cleared with `error`.
   */
  errorCode?: string;
  /** Set while a dispatch is mid-flight, so a second tab cannot interleave. */
  dispatchInFlight: boolean;
  /**
   * Set while `thread/compact/start` is still running.
   *
   * Compaction is asynchronous: the RPC returns immediately and the model
   * rewrites the thread's context in the background, finishing with a
   * completed `contextCompaction` item (or `thread/compacted` before Codex
   * 0.169.0). Until that arrives the thread is genuinely
   * busy — a prompt dispatched in the gap races the rewrite — so this holds the
   * overlap guard the way `activeTurn` does for a turn.
   */
  compacting: boolean;
  compactionAttempt?: CompactionAttempt;
  /** Recent standalone turn IDs, with the transcript position for legacy-first delivery. */
  recentCompactionTurns?: Map<string, PendingCompactionRow | null>;
  /** What each recent turn reported of its compactions, so that each counts once. */
  compactionSignals?: Map<string, CompactionSignals>;
  /** Released operations whose turn ID has yet to be observed. */
  unidentifiedCompactions?: number;
  name?: string | null;
  cwd?: string;
  /** True once `thread/unsubscribe` has been sent. */
  unsubscribed: boolean;
  /**
   * True once at least one user message has been persisted to the rollout.
   *
   * Load-bearing for detaching: a materialized thread survives
   * `thread/unsubscribe` → `thread/resume` with full history, but an
   * unmaterialized one has no rollout, so resume fails with "no rollout found"
   * and the thread is unrecoverable. Verified against codex 0.147.0.
   */
  materialized: boolean;
  /** Last model app-server confirmed for this thread. */
  modelId?: string;
  /** Turn-scoped confirmations take precedence over thread settings. */
  confirmedModelsByTurn: Map<string, string>;
  /**
   * Codex re-authenticating a model provider during this thread's turns
   * (`modelProvider/authRecovery*`). Served on `/session/:id/status` and shown
   * as the tab's `auth` notice. In memory only: it describes the running
   * app-server, and a restart starts a fresh login read.
   */
  authNotice?: ThreadAuthNotice;
  /**
   * True once this process has finished reading the rollout body, or confirmed
   * there is none to read (a freshly started thread).
   *
   * Registry presence is not enough: `attach()` happens before the hydrate
   * await, and dispatch-recovery can attach an empty placeholder. Reporting
   * either as a complete current transcript lets a progressive poll persist a
   * wipe over the display tail this flag is here to protect.
   */
  transcriptHydrated: boolean;
}

/**
 * Serializes dispatch per thread.
 *
 * The window that matters spans "decide whether this request id is new" through
 * "journal that we sent turn/start". Two concurrent prompts must not both
 * observe an idle thread and both dispatch.
 */
class ThreadLock {
  private readonly chains = new Map<string, Promise<unknown>>();

  async run<T>(threadKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(threadKey) ?? Promise.resolve();
    const attempt = previous.then(task, task);
    // Swallow rejection for the *chain* only; `attempt` still rejects to caller.
    const chain = attempt.catch(() => undefined);
    this.chains.set(threadKey, chain);
    try {
      return await attempt;
    } finally {
      if (this.chains.get(threadKey) === chain) this.chains.delete(threadKey);
    }
  }

  isBusy(threadKey: string): boolean {
    return this.chains.has(threadKey);
  }

  size(): number {
    return this.chains.size;
  }
}

export class OverlappingTurnError extends Error {
  constructor(readonly threadId: string) {
    super(`A turn is already running on thread ${threadId}`);
    this.name = "OverlappingTurnError";
  }
}

/** What a request's policy is compared against: nothing until the session has a live one. */
export function liveCodexPolicy(
  session: Pick<BridgeSession, "config" | "policyPending">,
): EngineTurnConfig["policy"] {
  return session.policyPending ? undefined : session.config.policy;
}

export interface ThreadRegistryOptions {
  now?: () => number;
  /** Called when the last bridge session releases a thread. */
  onThreadReleased?: (context: ThreadContext) => void;
}

export class ThreadRegistry {
  // A rewind can leave a targeted reply as the newest user row. It still
  // answers only that card, even when rebuilding the index from surviving rows.
  private readonly questionReplies = new WeakSet<NormalizedMessage>();
  // A provisional row whose dispatch was proven never to run can stay on
  // screen (generation recovery keeps it); it superseded nothing.
  private readonly undeliveredRows = new WeakSet<NormalizedMessage>();
  private readonly questionRows = new WeakSet<NormalizedMessage>();
  private readonly sessions = new Map<string, BridgeSession>();
  private readonly threads = new Map<string, ThreadContext>();
  /** Pre-thread sessions key their lock by session id instead. */
  private readonly lock = new ThreadLock();
  private readonly now: () => number;

  constructor(private readonly options: ThreadRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  createSession(
    session: Omit<
      BridgeSession,
      | "lastAccessed"
      | "createdAt"
      | "pendingAttachments"
      | "localMessages"
      | "localMessagesTrimmed"
      | "messageRevision"
      | "configurationRevision"
      | "contentEpoch"
      | "asyncQuestionItemIds"
      | "recoveredContextPending"
    >,
  ): BridgeSession {
    const record: BridgeSession = {
      ...session,
      structuredOutputTurns: session.structuredOutputTurns?.map((entry) => ({ ...entry })),
      restartFailure: session.restartFailure ? { ...session.restartFailure } : undefined,
      pendingAttachments: [],
      localMessages: [],
      localMessagesTrimmed: false,
      asyncQuestionItemIds: [],
      messageRevision: 0,
      configurationRevision: 0,
      contentEpoch: 0,
      recoveredContextPending: false,
      lastAccessed: this.now(),
      createdAt: this.now(),
    };
    this.sessions.set(record.id, record);
    if (record.threadId) this.attach(record.id, record.threadId, { engineHandle: record.threadId });
    return record;
  }

  /**
   * Restores a durable bridge id without eagerly subscribing its Codex thread.
   * The first route that needs transcript state re-attaches through
   * `thread/resume`, keeping startup bounded when many old tabs are retained.
   */
  restoreSession(
    session: Omit<
      BridgeSession,
      | "lastAccessed"
      | "createdAt"
      | "pendingAttachments"
      | "localMessages"
      | "localMessagesTrimmed"
      | "messageRevision"
      | "configurationRevision"
      | "contentEpoch"
      | "asyncQuestionItemIds"
      | "recoveredContextPending"
    > & { lastAccessed: number; asyncQuestionItemIds?: string[] },
  ): BridgeSession {
    const record: BridgeSession = {
      ...session,
      structuredOutputTurns: session.structuredOutputTurns?.map((entry) => ({ ...entry })),
      restartFailure: session.restartFailure ? { ...session.restartFailure } : undefined,
      pendingAttachments: [],
      localMessages: [],
      localMessagesTrimmed: false,
      // Rollout replay restores Codex's inline questions as text. An old ID
      // alone would ask for an answer the coordinator no longer has a card for.
      asyncQuestionItemIds:
        session.config.policy?.id === "coordinator-read-only"
          ? []
          : [...(session.asyncQuestionItemIds ?? [])],
      messageRevision: 0,
      configurationRevision: 0,
      contentEpoch: 0,
      recoveredContextPending: false,
      createdAt: session.lastAccessed,
    };
    this.sessions.set(record.id, record);
    return record;
  }

  getSession(sessionId: string): BridgeSession | undefined {
    return this.sessions.get(sessionId);
  }

  touch(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.lastAccessed = this.now();
  }

  listSessions(): BridgeSession[] {
    return [...this.sessions.values()];
  }

  /**
   * Appends built-in command output as a ring buffer.
   *
   * A tab that runs `/help` a few hundred times would otherwise retain every
   * response for as long as the session id is resolvable.
   */
  appendLocalMessages(session: BridgeSession, ...messages: NormalizedMessage[]): void {
    if (messages.length === 0) return;
    session.localMessages.push(...messages);
    const excess = session.localMessages.length - MAX_LOCAL_MESSAGES;
    if (excess > 0) {
      session.localMessages.splice(0, excess);
      session.localMessagesTrimmed = true;
      // Dropping the oldest rows moves every absolute transcript position, so
      // a history cursor or `startIndex` from before the trim names another
      // message now. A new epoch makes such a position expire instead.
      this.bumpContentEpoch(session);
    }
    appendAsyncQuestionItemIds(session.asyncQuestionItemIds, messages);
    session.messageRevision += 1;
  }

  /**
   * Mark history as reconstructed rather than appended.
   *
   * This advances the epoch only. Every call site already advances the
   * revision — through `appendLocalMessages`, `bumpMessageRevision`, or the
   * rewind path — and bumping it a second time here made a single hydration
   * look like two transcript changes to anything polling `messageRevision`.
   */
  bumpContentEpoch(session: BridgeSession): void {
    session.contentEpoch += 1;
    session.revisedRows?.clear();
  }

  /**
   * Whether an accepted follow-up with this content supersedes the cards above
   * it. Mail, a goal carrier and an answer addressed to one card leave the
   * other cards open; the backend matches a targeted answer by its ID.
   */
  private supersedesQuestions(message: NormalizedMessage, pending?: NormalizedMessage): boolean {
    return (
      message.role === "user" &&
      message !== pending &&
      !this.questionReplies.has(message) &&
      !this.undeliveredRows.has(message) &&
      !isPeerMailCarrierContent(message.content) &&
      !isGoalCarrierContent(message.content)
    );
  }

  /**
   * A provisional follow-up row whose dispatch is not proven yet. Until it is
   * settled it supersedes nothing, even when a rebuild scans the transcript.
   * Its classification (a targeted answer or not) is fixed now, so a rebuild
   * after a later rewind still knows it.
   */
  holdCoordinatorPrompt(
    context: ThreadContext,
    message: NormalizedMessage,
    requestId: string,
  ): void {
    const index = context.coordinatorQuestions;
    if (!index) return;
    if (nativeAsyncQuestionItemId(requestId)) this.questionReplies.add(message);
    index.pending = { requestId, message };
  }

  /**
   * Settles a held follow-up once its dispatch is proven either way: delivered
   * supersedes the cards above its row, absent leaves them all open.
   */
  settleCoordinatorPrompt(context: ThreadContext, requestId: string, delivered: boolean): void {
    const pending = context.coordinatorQuestions?.pending;
    if (!pending || pending.requestId !== requestId) return;
    if (delivered) {
      this.noteCoordinatorPrompt(context, pending.message, requestId);
      return;
    }
    context.coordinatorQuestions!.pending = undefined;
    this.undeliveredRows.add(pending.message);
  }

  /**
   * An accepted follow-up supersedes earlier coordinator questions. A steer
   * can land above rows already rendered, so questions below its row stay.
   */
  noteCoordinatorPrompt(
    context: ThreadContext,
    message: NormalizedMessage,
    requestId: string,
  ): void {
    const index = context.coordinatorQuestions;
    if (!index) return;
    if (nativeAsyncQuestionItemId(requestId)) this.questionReplies.add(message);
    if (index.pending?.message === message) index.pending = undefined;
    if (!this.supersedesQuestions(message)) return;
    this.publishCoordinatorQuestions(context, true);
  }

  /**
   * The open coordinator questions a steer about to be sent would supersede,
   * or undefined when it supersedes nothing (not a coordinator, a targeted
   * answer, mail or a goal carrier). Every question already rendered is above
   * the steer, wherever app-server ends up placing it.
   */
  coordinatorQuestionsBeforeSteer(
    context: ThreadContext,
    input: string,
    requestId: string,
  ): string[] | undefined {
    if (!context.coordinatorQuestions) return undefined;
    if (nativeAsyncQuestionItemId(requestId)) return undefined;
    if (isPeerMailCarrierContent(input) || isGoalCarrierContent(input)) return undefined;
    return [...context.asyncQuestionItemIds];
  }

  /**
   * A confirmed steer whose user row the live transcript does not hold: the
   * turn finished before the row could be placed, or only a status read
   * confirmed it. Supersedes the questions known to be above it (rendered
   * before it was sent, or ordered before it by app-server) and keeps any
   * app-server ordered after it.
   */
  supersedeCoordinatorQuestionsBeforeSteer(
    context: ThreadContext,
    before: readonly string[],
    ordering: { precedingItemIds?: readonly string[]; followingItemIds?: readonly string[] },
  ): boolean {
    const index = context.coordinatorQuestions;
    if (!index) return false;
    const following = new Set(ordering.followingItemIds ?? []);
    const open = new Set(context.asyncQuestionItemIds);
    const superseded = [
      ...before,
      ...(ordering.precedingItemIds ?? []).filter((id) => open.has(id)),
    ].filter((id) => !following.has(id));
    for (const id of superseded) {
      if (!index.supersededIds.includes(id)) index.supersededIds.push(id);
    }
    if (index.supersededIds.length > MAX_SUPERSEDED_QUESTION_IDS) {
      index.supersededIds.splice(0, index.supersededIds.length - MAX_SUPERSEDED_QUESTION_IDS);
    }
    return this.publishCoordinatorQuestions(context, true);
  }

  /**
   * Rebuilds a coordinator's index: the questions below its newest accepted
   * ordinary follow-up, less those a rowless steer superseded. The boundary is
   * found by scanning for that row rather than kept as a position, so rows
   * inserted above it, a rewind and a reload all leave it correct.
   */
  private publishCoordinatorQuestions(context: ThreadContext, withdrawal: boolean): boolean {
    const index = context.coordinatorQuestions!;
    let start = 0;
    for (let i = context.messages.length - 1; i >= 0; i--) {
      if (this.supersedesQuestions(context.messages[i]!, index.pending?.message)) {
        start = i + 1;
        break;
      }
    }
    const ids: string[] = [];
    appendAsyncQuestionItemIds(ids, context.messages, start, new Set(index.supersededIds));
    return this.publishAsyncQuestionIds(context, ids, withdrawal);
  }

  /**
   * Replaces every attached session's list. The epoch advances when an ID left
   * other than by overflow, or on a withdrawal while the list is full: the
   * backend may still hold IDs older than a full list, and those must go too.
   */
  private publishAsyncQuestionIds(
    context: ThreadContext,
    ids: string[],
    withdrawal: boolean,
  ): boolean {
    const previous = context.asyncQuestionItemIds;
    const same = ids.length === previous.length && ids.every((id, i) => id === previous[i]);
    const advance =
      (!same && !overflowedOnly(previous, ids)) ||
      (withdrawal && ids.length >= MAX_ASYNC_QUESTION_ITEM_IDS);
    if (same && !advance) return false;
    context.asyncQuestionItemIds = ids;
    for (const id of context.bridgeSessionIds) {
      const session = this.sessions.get(id);
      if (!session) continue;
      session.asyncQuestionItemIds = [...ids];
      if (advance) session.asyncQuestionEpoch = (session.asyncQuestionEpoch ?? 0) + 1;
    }
    return true;
  }

  /** Incrementally indexes new transcript parts without rescanning history on polls. */
  recordAsyncQuestionMessages(context: ThreadContext, ...messages: NormalizedMessage[]): boolean {
    if (context.coordinatorQuestions) {
      // A late render can replace a question with text or revise a pre-steer
      // row. Rebuild only when the row has or had a question, never on polls.
      let changed = false;
      for (const message of messages) {
        const hadQuestion = this.questionRows.has(message);
        const hasQuestion = message.parts.some((part) => part.type === "async-question");
        if (hasQuestion) this.questionRows.add(message);
        else if (hadQuestion) this.questionRows.delete(message);
        changed ||= hadQuestion || hasQuestion;
      }
      return changed && this.publishCoordinatorQuestions(context, false);
    }
    const changed = appendAsyncQuestionItemIds(context.asyncQuestionItemIds, messages);
    if (!changed) return false;
    for (const sessionId of context.bridgeSessionIds) {
      const session = this.sessions.get(sessionId);
      if (session) appendAsyncQuestionItemIds(session.asyncQuestionItemIds, messages);
    }
    return true;
  }

  /**
   * Withdraws the question cards of transcript rows a rewind removed, so the
   * backend stops asking for answers nobody can send. A card still present in
   * a surviving row keeps its ID. Returns whether any list changed.
   */
  forgetAsyncQuestionMessages(
    context: ThreadContext,
    removed: readonly NormalizedMessage[],
  ): boolean {
    if (context.coordinatorQuestions) {
      const removedIds: string[] = [];
      appendAsyncQuestionItemIds(removedIds, removed);
      return this.publishCoordinatorQuestions(context, removedIds.length > 0);
    }
    const removedIds: string[] = [];
    appendAsyncQuestionItemIds(removedIds, removed);
    if (removedIds.length === 0) return false;
    const surviving: string[] = [];
    appendAsyncQuestionItemIds(surviving, context.messages);
    const withdrawn = new Set(removedIds.filter((id) => !surviving.includes(id)));
    if (withdrawn.size === 0) return false;
    const prune = (target: string[]): boolean => {
      const kept = target.filter((id) => !withdrawn.has(id));
      if (kept.length === target.length) return false;
      target.splice(0, target.length, ...kept);
      return true;
    };
    let changed = prune(context.asyncQuestionItemIds);
    for (const sessionId of context.bridgeSessionIds) {
      const session = this.sessions.get(sessionId);
      if (!session) continue;
      // A withdrawn card may be older than a full list, where only the epoch
      // tells the backend it is gone.
      session.asyncQuestionEpoch = (session.asyncQuestionEpoch ?? 0) + 1;
      prune(session.asyncQuestionItemIds);
      changed = true;
    }
    return changed;
  }

  /** One-time hydration cost; subsequent activity reads use the bounded index. */
  indexHydratedAsyncQuestions(context: ThreadContext): boolean {
    if (context.coordinatorQuestions) return this.publishCoordinatorQuestions(context, false);
    return this.recordAsyncQuestionMessages(context, ...context.messages);
  }

  getThread(threadId: string): ThreadContext | undefined {
    return this.threads.get(threadId);
  }

  listThreads(): ThreadContext[] {
    return [...this.threads.values()];
  }

  /** The thread a session is bound to, if it has one yet. */
  getThreadForSession(sessionId: string): ThreadContext | undefined {
    const threadId = this.sessions.get(sessionId)?.threadId;
    return threadId ? this.threads.get(threadId) : undefined;
  }

  /**
   * Binds a session to a thread, creating the canonical context on first use and
   * joining the existing one otherwise. Joining is what makes two tabs on one
   * thread share a transcript instead of forking it.
   */
  attach(
    sessionId: string,
    threadId: string,
    options: {
      engineHandle: string;
      engineGeneration?: EngineGeneration;
      cwd?: string;
      name?: string | null;
      modelId?: string;
      transcriptHydrated?: boolean;
    },
  ): ThreadContext {
    const session = this.sessions.get(sessionId);
    if (session) session.threadId = threadId;

    let context = this.threads.get(threadId);
    if (!context) {
      context = {
        threadId,
        engineHandle: options.engineHandle,
        engineGeneration: options.engineGeneration ?? 0,
        bridgeSessionIds: new Set(),
        messages: [],
        asyncQuestionItemIds: [...(session?.asyncQuestionItemIds ?? [])],
        ...(session?.config.policy?.id === "coordinator-read-only"
          ? { coordinatorQuestions: { supersededIds: [] } }
          : {}),
        activeTurn: null,
        phase: session?.restartFailure ? "failed" : "idle",
        error: session?.restartFailure ? CODEX_RESTARTED_MID_TURN_MESSAGE : undefined,
        dispatchInFlight: false,
        compacting: false,
        unsubscribed: false,
        materialized: false,
        modelId: options.modelId,
        confirmedModelsByTurn: new Map(Object.entries(session?.confirmedModelsByTurn ?? {})),
        cwd: options.cwd,
        name: options.name ?? null,
        transcriptHydrated: options.transcriptHydrated === true,
      };
      this.threads.set(threadId, context);
    } else {
      // Re-attaching after a restart refreshes the engine address.
      context.engineHandle = options.engineHandle;
      if (options.engineGeneration !== undefined) {
        context.engineGeneration = options.engineGeneration;
      }
      context.unsubscribed = false;
      if (options.modelId) context.modelId = options.modelId;
      if (options.transcriptHydrated) context.transcriptHydrated = true;
      for (const [turnId, modelId] of Object.entries(session?.confirmedModelsByTurn ?? {})) {
        // The loaded context is canonical. A restored tab can carry an older
        // copy of the same turn overlay, so joining it must never overwrite a
        // confirmation already observed by the live thread. Non-conflicting
        // entries are still imported because the joining record may be the only
        // durable copy after a restart.
        if (!context.confirmedModelsByTurn.has(turnId)) {
          context.confirmedModelsByTurn.set(turnId, modelId);
        }
      }
    }

    if (session && context.confirmedModelsByTurn.size > 0) {
      session.confirmedModelsByTurn = Object.fromEntries(context.confirmedModelsByTurn);
    }
    context.bridgeSessionIds.add(sessionId);
    if (session) {
      for (const itemId of context.asyncQuestionItemIds) {
        if (!session.asyncQuestionItemIds.includes(itemId)) {
          session.asyncQuestionItemIds.push(itemId);
          if (session.asyncQuestionItemIds.length > MAX_ASYNC_QUESTION_ITEM_IDS) {
            session.asyncQuestionItemIds.shift();
          }
        }
      }
    }
    return context;
  }

  /**
   * Releases a bridge session. The thread is only surrendered when the last
   * reference goes: closing one tab must not unsubscribe a thread another tab is
   * still watching, and must never hard-delete the rollout.
   */
  releaseSession(sessionId: string): { removedThread: ThreadContext | null } {
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    if (!session?.threadId) return { removedThread: null };

    const context = this.threads.get(session.threadId);
    if (!context) return { removedThread: null };

    context.bridgeSessionIds.delete(sessionId);
    if (context.bridgeSessionIds.size > 0) return { removedThread: null };

    // Last reference. Keep the context out of the map but hand it back so the
    // caller can `thread/unsubscribe` — deliberately not `thread/delete`, which
    // would destroy the user's conversation and its descendants.
    this.threads.delete(context.threadId);
    this.options.onThreadReleased?.(context);
    return { removedThread: context };
  }

  /**
   * Idle threads eligible to be detached: nothing running, and untouched for
   * `idleMs`. A thread with an active turn is never detached, however idle its
   * sessions look — the turn is still executing.
   */
  detachableThreads(idleMs: number): ThreadContext[] {
    const cutoff = this.now() - idleMs;
    return this.listThreads().filter((context) => {
      if (context.activeTurn || context.dispatchInFlight || context.compacting) return false;
      if (context.phase !== "idle" && context.phase !== "failed") return false;
      const sessions = this.sessionsForThread(context.threadId);
      if (sessions.length === 0) return true;
      return sessions.every((session) => session.lastAccessed <= cutoff);
    });
  }

  /**
   * Drops a thread's in-memory state while leaving its bridge sessions bound.
   *
   * Unlike `releaseSession` this is not a close: the sessions still exist and
   * still point at the thread, so the next request re-attaches transparently.
   * Safe because the Codex rollout — not this map — is the authoritative
   * transcript.
   */
  detachThread(threadId: string): ThreadContext | undefined {
    const context = this.threads.get(threadId);
    if (!context) return undefined;
    this.threads.delete(threadId);
    context.messages = [];
    if (context.coordinatorQuestions) this.publishCoordinatorQuestions(context, true);
    return context;
  }

  /**
   * Forgets a thread id that can no longer be resumed.
   *
   * An unmaterialized thread has no rollout, so `thread/resume` would fail. The
   * next prompt must call `thread/start` instead, which only happens if the
   * stale id is cleared.
   */
  clearThreadBinding(threadId: string): void {
    for (const session of this.sessions.values()) {
      if (session.threadId === threadId) session.threadId = null;
    }
  }

  /** Bridge sessions untouched for `idleMs` and not bound to a live thread. */
  expiredSessions(idleMs: number): BridgeSession[] {
    const cutoff = this.now() - idleMs;
    return [...this.sessions.values()].filter((session) => {
      if (session.lastAccessed > cutoff) return false;
      return session.threadId === null || !this.threads.has(session.threadId);
    });
  }

  referenceCount(threadId: string): number {
    return this.threads.get(threadId)?.bridgeSessionIds.size ?? 0;
  }

  /**
   * Runs `task` holding the thread's dispatch lock.
   *
   * Sessions without a thread yet lock on their own id: two prompts racing to
   * create the first thread for one session must still serialize, or they would
   * both call `thread/start`.
   */
  withDispatchLock<T>(session: BridgeSession, task: () => Promise<T>): Promise<T> {
    return this.lock.run(session.threadId ?? `session:${session.id}`, task);
  }

  /** Exposed for health/tests so retained completed locks cannot go unnoticed. */
  dispatchLockCount(): number {
    return this.lock.size();
  }

  /**
   * Guards against overlapping turns on one thread, including when the second
   * prompt arrives through a *different* bridge session.
   */
  assertNoActiveTurn(context: ThreadContext | undefined): void {
    if (!context) return;
    const busy =
      context.activeTurn !== null ||
      context.dispatchInFlight ||
      // Compaction rewrites the thread's context in the background. A turn
      // dispatched into that window races the rewrite.
      context.compacting ||
      context.phase === "running" ||
      context.phase === "starting" ||
      // Between the interrupt response and the terminal event the turn may still
      // be executing, so accepting a new one here could overlap them.
      context.phase === "cancelling" ||
      context.phase === "recovering";
    if (busy) throw new OverlappingTurnError(context.threadId);
  }

  setPhase(context: ThreadContext, phase: SessionPhase, error?: string, errorCode?: string): void {
    if (phase === "starting") {
      // Preserve this through running/cancelling/recovering so reconnects never
      // restart the timer from the client's observation time.
      context.turnStartedAt = new Date(this.now()).toISOString();
    } else if (
      (phase === "running" || phase === "cancelling" || phase === "recovering") &&
      context.turnStartedAt === undefined &&
      context.activeTurn
    ) {
      // Recovery can reconstruct an active accumulator without passing through
      // `starting` in this process. Its timestamp is still backend-owned.
      context.turnStartedAt = context.activeTurn.startedAt;
    } else if (phase === "idle" || phase === "failed") {
      context.turnStartedAt = undefined;
    }
    context.phase = phase;
    context.error = phase === "failed" ? error : undefined;
    context.errorCode = phase === "failed" ? errorCode : undefined;
  }

  /** Every session that should be told about a thread-scoped change. */
  sessionsForThread(threadId: string): BridgeSession[] {
    const context = this.threads.get(threadId);
    if (!context) return [];
    return [...context.bridgeSessionIds]
      .map((id) => this.sessions.get(id))
      .filter((session): session is BridgeSession => session !== undefined);
  }

  /**
   * Every durable bridge session bound to a thread, including restored sessions
   * that have not subscribed in this process yet.
   *
   * Live fan-out deliberately uses `sessionsForThread`; persistence fan-out
   * must use this broader set so an inactive tab cannot retain a stale reroute.
   */
  boundSessionsForThread(threadId: string): BridgeSession[] {
    return [...this.sessions.values()].filter((session) => session.threadId === threadId);
  }

  /** Record one constrained turn for every durable tab bound to the thread. */
  recordStructuredOutputTurn(threadId: string, turnId: string, accepted: boolean): BridgeSession[] {
    const changed: BridgeSession[] = [];
    for (const session of this.boundSessionsForThread(threadId)) {
      const turns = (session.structuredOutputTurns ??= []);
      const existing = turns.find((entry) => entry.turnId === turnId);
      if (existing) {
        if (!existing.accepted && accepted) {
          existing.accepted = true;
          changed.push(session);
        }
        continue;
      }
      turns.push({ turnId, accepted });
      if (turns.length > MAX_STRUCTURED_OUTPUT_TURNS) turns.shift();
      changed.push(session);
    }
    return changed;
  }

  /**
   * Marks every loaded thread as recovering after a generation change. They are
   * explicitly *not* failed: a crash must not look like a finished turn, or the
   * build pipeline would advance on it.
   */
  markAllRecovering(): ThreadContext[] {
    const affected: ThreadContext[] = [];
    for (const context of this.threads.values()) {
      if (context.phase === "running" || context.phase === "starting" || context.activeTurn) {
        this.setPhase(context, "recovering");
        affected.push(context);
      }
    }
    return affected;
  }

  removeThread(threadId: string): void {
    this.threads.delete(threadId);
  }
}
