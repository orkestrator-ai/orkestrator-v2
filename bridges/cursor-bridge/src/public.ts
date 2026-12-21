import { hasApprovals } from "./approvals.js";
/**
 * The JSON this bridge actually serves.
 *
 * These projections are the contract: the backend's HTTP bridge provider
 * parses them identically for every agent it speaks to, so a field renamed
 * here is a field the renderer stops seeing. Nothing Cursor-specific escapes
 * past this boundary.
 */
import {
  readOnlyTurnReportedPolicy,
  type BridgePromptDispatchStatus,
  type NativeAgentContextUsage,
  type NativeAgentExecutionPolicy,
  type NativeAgentReadiness,
  type NativeAgentRuntimeSummary,
} from "@orkestrator/protocol/native-agent";
import { transcriptTailStart } from "@orkestrator/protocol/node/transcript-window";
import { MAX_PROMPT_REQUEST_ID_BYTES, PROVIDER } from "./config.js";
import { cursorAppliedPolicy } from "./execution-policy.js";
import { contextWindowForModelId, publishedComposer } from "./models.js";
import { mergeAccountWindows, peekPlanAccountWindows } from "./plan-usage.js";
import {
  CURSOR_COST_SOURCE,
  ownedWork,
  sessionIsWorking,
  turnTokenTotal,
  type JsonObject,
  type SessionState,
} from "./state.js";
import { publicRateLimits, publicTurnFailure } from "./provider-failure.js";
import { listRuntimeNotices } from "./runtime-notices.js";
import { publicBackgroundTasks } from "./background-tasks.js";

/**
 * Present while a permanent close has begun and its removal is not yet
 * published. A client must not read such a session as an ordinary live one:
 * it accepts no new work, and it is about to be gone.
 */
/**
 * The policy Agent Info should describe. A `readOnly` session's agent runs
 * under the read-only coordinator policy (`cursorAppliedPolicy`), so that is
 * what it reports until a prompt clears `readOnly`; reporting the session's
 * own would understate the restrictions in force.
 */
function reportedPolicy(state: SessionState): NativeAgentExecutionPolicy | undefined {
  if (state.readOnly) return readOnlyTurnReportedPolicy(cursorAppliedPolicy(state));
  return state.policy;
}

function policyField(state: SessionState): { policy: NativeAgentExecutionPolicy } | object {
  const policy = reportedPolicy(state);
  return policy ? { policy } : {};
}

function closingMarker(state: SessionState): { closing: true } | Record<string, never> {
  return state.closed ? { closing: true } : {};
}

export function publicSession(state: SessionState): JsonObject {
  const contextUsage = publicContextUsage(state);
  return {
    id: state.id,
    provider: PROVIDER,
    status: state.status,
    error: state.error,
    ...publicTurnFailure(state),
    messages: state.messages,
    // Absolute index of `messages[0]`. Clients anchor incremental reads to it
    // so evictions from the front cannot silently shift the window they append
    // to.
    baseIndex: state.droppedMessages,
    revision: state.revision,
    sessionId: state.id,
    composer: publishedComposer(state.composer),
    ...policyField(state),
    ...(contextUsage ? { contextUsage } : {}),
    ...rateLimitsField(state),
    runtime: publicRuntime(state),
    ...closingMarker(state),
  };
}

/** Cursor's request quota from its last 429, while it still applies. */
function rateLimitsField(state: SessionState): {
  rateLimits?: NonNullable<ReturnType<typeof publicRateLimits>>;
} {
  const rateLimits = publicRateLimits(state);
  return rateLimits ? { rateLimits } : {};
}

/** Mutation acknowledgement; transcript hydration has its own bounded route. */
export function publicSessionReference(state: SessionState): JsonObject {
  return { sessionId: state.id };
}

export function publicStatus(state: SessionState, readiness?: NativeAgentReadiness): JsonObject {
  const contextUsage = publicContextUsage(state);
  return {
    status: state.status,
    ...(state.activeRun ? { turnId: state.activeRun.id } : {}),
    error: state.error,
    // Beside the failure only: the reason the SDK's error class gave, and the
    // reset time of the quota it ran out of.
    ...publicTurnFailure(state),
    revision: state.revision,
    ...(state.agentId ? { resumableSessionId: state.agentId } : {}),
    composer: publishedComposer(state.composer),
    ...policyField(state),
    ...(readiness ? { readiness } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...rateLimitsField(state),
    ...backgroundTasksField(state),
    runtime: publicRuntime(state),
    ...closingMarker(state),
  };
}

/** Background sub-agents, in the shape the backend's snapshot reader parses. */
function backgroundTasksField(state: SessionState): { backgroundTasks?: object } {
  const backgroundTasks = publicBackgroundTasks(state);
  return backgroundTasks ? { backgroundTasks } : {};
}

export function messageWindow(
  state: SessionState,
  fromIndex: number | null,
  tailMessages: number | null = null,
): JsonObject {
  const start =
    fromIndex === null
      ? transcriptTailStart(state.messages.length, tailMessages)
      : Math.min(Math.max(fromIndex - state.droppedMessages, 0), state.messages.length);
  const baseIndex = state.droppedMessages + start;
  return {
    messages: state.messages.slice(start),
    baseIndex,
    totalMessages: state.droppedMessages + state.messages.length,
    messageWindow: {
      truncated: state.transcriptTruncated || baseIndex > 0,
      ...(baseIndex > 0 ? { omittedMessages: baseIndex } : {}),
      ...(state.droppedParts > 0 ? { omittedParts: state.droppedParts } : {}),
    },
    revision: state.revision,
    status: state.status,
    error: state.error,
  };
}

/**
 * `fromIndex` shares one grammar with every other bridge's `/messages` route:
 * canonical nonnegative safe decimal, anything else is `null` (the retained
 * window). See `parseTranscriptFromIndex` in the protocol package.
 */
export { parseTranscriptFromIndex as parseFromIndex } from "@orkestrator/protocol/node/transcript-window";

/**
 * `limit` (the newest messages wanted) shares the same grammar; anything else
 * is `null` (the retained window). See `parseTranscriptTailLimit`.
 */
export { parseTranscriptTailLimit as parseTailLimit } from "@orkestrator/protocol/node/transcript-window";

/**
 * Liveness for the backend's activity sweep.
 *
 * `working` must mean a turn or a background child is genuinely running: an
 * environment reported idle while a sub-agent still writes files is how a
 * build pipeline advances past a turn that has not finished. An errored
 * session is not special-cased — every path that fails a turn also settles its
 * children, so `error` with children still registered would be a real claim.
 *
 * A closing session answers `working` for as long as anything it owned is
 * still in flight — a run being cancelled, an attach, a claimed prompt, a
 * recovered run, a rewind — because until the close has seen them settle
 * something may still write to the workspace. Once nothing is left it answers
 * `idle`, which is then literally true, marked `closing` so the answer cannot
 * be mistaken for an ordinary idle session that will take the next prompt.
 * It never answers `missing` before the removal is published: the backend
 * acts on that by dropping its mapping, and a failed publication would leave
 * a session a restart reopens with no tab pointing at it.
 */
export function publicActivity(state: SessionState): JsonObject {
  if (!state.closed) {
    if (hasApprovals(state)) return { activity: "waiting" };
    if (sessionIsWorking(state)) return { activity: "working" };
    // How the latest turn ended, for the backend's turn-end bell.
    return { activity: "idle", ...(state.status === "error" ? { turnFailed: true } : {}) };
  }
  const working = sessionIsWorking(state) || state.dispatching || ownedWork(state).length > 0;
  return { activity: working ? "working" : "idle", closing: true };
}

/**
 * Did this bridge ever take this request id?
 *
 * `dispatched` is only ever an explicit positive from this process's own
 * journal. A record that predates a restart is persisted as `ambiguous` and
 * answers `lost`, exactly where the prompt route refuses the id with 410
 * `DISPATCH_OUTCOME_LOST_KIND`: never `dispatched`, and never "not sent" —
 * the caller would run the same turn twice. This process's own failed send
 * (`sendFailed`, which a retry may still deliver) and a local reply are not
 * lost.
 *
 * `absent` is the one negative, and an assertion: the id has no record of any
 * state and the session's journal is complete (`promptJournalComplete`: a
 * session this bridge created with a new agent, loaded whole after every
 * restart, nothing evicted), so no bridge process ever handed it to the SDK.
 * Every send is journaled and published first. It is never answered while
 * the session is closing, nor while a prompt claim is in flight, because that
 * claim may be this very id before its prepared record exists; nor for an id
 * the prompt route would not take verbatim (it trims, and bounds the length),
 * since a record could sit under its trimmed form. Everything else is
 * `unknown`.
 */
export function publicDispatch(state: SessionState, requestId: string): JsonObject {
  const entry = requestId ? state.promptJournal.get(requestId) : undefined;
  const dispatched =
    entry?.state === "accepted" || entry?.state === "completed" || entry?.state === "failed";
  const lost = entry?.state === "ambiguous" && entry.sendFailed !== true && !entry.local;
  const dispatch: BridgePromptDispatchStatus = dispatched
    ? "dispatched"
    : lost
      ? "lost"
      : !entry && provablyNeverSent(state, requestId)
        ? "absent"
        : "unknown";
  return { dispatch };
}

function provablyNeverSent(state: SessionState, requestId: string): boolean {
  return (
    state.promptJournalComplete === true &&
    !state.closed &&
    !state.dispatching &&
    requestId.length > 0 &&
    requestId === requestId.trim() &&
    Buffer.byteLength(requestId) <= MAX_PROMPT_REQUEST_ID_BYTES
  );
}

export function publicContextUsage(state: SessionState): NativeAgentContextUsage | undefined {
  const usage = state.usage;
  const live = state.currentRunUsage;
  const liveEstimate = state.currentTurnOutputTokenEstimate;
  const hasLiveUsage = live !== undefined || liveEstimate !== undefined;
  if (!usage && !hasLiveUsage) return undefined;
  // Do not repeat a previous completed turn's categories while presenting the
  // estimate for a new run that has not produced an exact usage frame yet.
  const turn = live ?? (hasLiveUsage ? {} : usage!.turn);
  const spent = turnTokenTotal(turn) + (liveEstimate ?? 0);
  const hasSessionTokens =
    hasLiveUsage || usage?.sessionTokens !== undefined || usage?.sessionTokenFloor !== undefined;
  // The run result is already an exact provider reading. Publish the durable
  // locally accumulated floor immediately so a completed workflow does not
  // lose its token count while Cursor's eventually consistent account endpoint
  // catches up. A later account total can only raise this value.
  const sessionTokens = hasSessionTokens
    ? Math.max(usage?.sessionTokens ?? 0, usage?.sessionTokenFloor ?? 0) +
      (hasLiveUsage ? spent : 0)
    : undefined;
  // `usedTokens` is measured against the model's context window, so it has to
  // be an occupancy figure. `turn` is cumulative across every model call the
  // run made and can exceed the window several times over, which would peg the
  // gauge at 100%; `context` is the final call's own snapshot, which is what
  // the window actually held. They are the same number on a single-call run.
  const liveContext = hasLiveUsage ? state.currentTurnUsage : undefined;
  const hasLiveContext = liveContext !== undefined && Object.keys(liveContext).length > 0;
  // A prompt clears `currentTurnUsage` before its first model call. Until that
  // call supplies an exact context snapshot, the previous completed call is
  // still the best occupancy baseline; the delta estimates only the output
  // appended since then. Treating the estimate itself as the whole context
  // made a well-used window collapse to almost 0% on every later prompt.
  const liveOccupancyBase = hasLiveContext
    ? turnTokenTotal(liveContext)
    : usage
      ? turnTokenTotal(usage.context ?? usage.turn)
      : 0;
  const used = hasLiveUsage
    ? liveOccupancyBase + (liveEstimate ?? 0)
    : usage?.context
      ? turnTokenTotal(usage.context)
      : spent;
  const modelId = hasLiveUsage
    ? (state.currentRunModelId ?? state.composer.selectedModelId)
    : usage?.modelId;
  const model = state.composer.models.find((entry) => entry.id === modelId);
  // Sessions hydrated before the catalogue carried windows keep models without
  // one. Fall back to the curated table so those tabs gain a bar without
  // waiting for a re-hydrate; unknown models stay metrics-only.
  const maximumTokens = model?.contextWindow ?? contextWindowForModelId(modelId);
  const account = mergeAccountWindows(usage?.account, peekPlanAccountWindows());
  return {
    usedTokens: used,
    ...(maximumTokens ? { maximumTokens } : {}),
    ...(modelId ? { modelId } : {}),
    ...(turn.inputTokens !== undefined ? { inputTokens: turn.inputTokens } : {}),
    ...(turn.outputTokens !== undefined ? { outputTokens: turn.outputTokens } : {}),
    ...(turn.cacheReadTokens !== undefined ? { cacheReadTokens: turn.cacheReadTokens } : {}),
    ...(turn.cacheWriteTokens !== undefined ? { cacheWriteTokens: turn.cacheWriteTokens } : {}),
    ...(turn.reasoningTokens !== undefined ? { reasoningTokens: turn.reasoningTokens } : {}),
    // What the turn cost, as opposed to what the window holds. The category
    // breakdown above is cumulative for the same reason.
    lastTurnTokens: spent,
    ...(sessionTokens !== undefined ? { sessionTokens } : {}),
    ...(usage?.costUsd !== undefined
      ? { costUsd: usage.costUsd, costSource: CURSOR_COST_SOURCE }
      : {}),
    ...(usage?.durationMs !== undefined ? { durationMs: usage.durationMs } : {}),
    ...(usage?.turns ? { turns: usage.turns } : {}),
    ...(account ? { account } : {}),
    ...rateLimitsField(state),
    ...(liveEstimate !== undefined ? { estimated: true } : {}),
    source: "cursor",
    updatedAt: state.currentRunUsageUpdatedAt ?? usage!.updatedAt,
  };
}

export function publicRuntime(state: SessionState): NativeAgentRuntimeSummary {
  const drift = state.health.drift();
  const notices = listRuntimeNotices(state);
  return {
    ...(state.todos.length > 0 ? { todos: state.todos.length } : {}),
    // What the run reported it was given, not what the composer asked for.
    ...(state.runTools ? { commands: state.runTools.length } : {}),
    state: state.agent ? "attached" : "detached",
    ...(drift ? { drift } : {}),
    ...(notices.length > 0 ? { notices } : {}),
  };
}
