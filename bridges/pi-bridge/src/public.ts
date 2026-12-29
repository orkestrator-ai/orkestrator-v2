/**
 * The JSON this bridge actually serves.
 *
 * These projections are the contract: the backend's HTTP bridge provider
 * parses them identically for every agent it speaks to, so a field renamed
 * here is a field the renderer stops seeing. Nothing Pi-specific escapes past
 * this boundary.
 */
import { withPiNoticeFields } from "./pi-diagnostics.js";
import {
  appendNativeAgentPolicyNote,
  withoutProviderSandbox,
  type BridgePromptDispatchStatus,
  type NativeAgentContextUsage,
  type NativeAgentExecutionPolicy,
  type NativeAgentReadiness,
  type NativeAgentRuntimeSummary,
} from "@orkestrator/protocol/native-agent";
import { transcriptTailStart } from "@orkestrator/protocol/node/transcript-window";
import { publicComposer } from "./compaction-controls.js";
import { MAX_REQUEST_ID_BYTES, PROVIDER } from "./config.js";
import { publicPiMcpServers } from "./mcp.js";
import {
  PROJECT_EXTENSIONS_REFUSED_NOTE,
  projectExtensionsRefusedForApprovals,
} from "./project-extensions.js";
import {
  isPendingRemoval,
  piRunId,
  publicTurnStatus,
  sessionIsBlocked,
  sessionIsWorking,
  type JsonObject,
  type SessionState,
} from "./state.js";

/**
 * The policy this session runs under, as Agent Info should describe it.
 *
 * Pi has no sandbox and no network control of its own, so a `provider`
 * sandbox and a restriction it would hold are reported as what actually
 * applies. Only the approval gate can keep commands off the network: a
 * read-only session or a `deny` policy refuses every command it would run.
 * An `ask` session with project resources on loads no extensions, and its
 * note says why (`project-extensions.ts`).
 */
export function piReportedPolicy(
  policy: NativeAgentExecutionPolicy,
  readOnly: boolean | undefined,
): NativeAgentExecutionPolicy {
  const reported = withoutProviderSandbox(policy, {
    agent: "Pi",
    toolsetBlocksNetwork: readOnly === true || policy.approvals === "deny",
  });
  return projectExtensionsRefusedForApprovals(policy, readOnly === true)
    ? appendNativeAgentPolicyNote(reported, PROJECT_EXTENSIONS_REFUSED_NOTE)
    : reported;
}

export function publicSession(state: SessionState): JsonObject {
  const contextUsage = publicContextUsage(state);
  return {
    id: state.id,
    provider: PROVIDER,
    status: publicTurnStatus(state),
    ...(state.status === "running" ? { turnId: piRunId(state) } : {}),
    error: publicTurnError(state),
    ...(state.title ? { title: state.title } : {}),
    messages: state.messages,
    // Absolute index of `messages[0]`. Clients anchor incremental reads to it
    // so evictions from the front cannot silently shift the window they append
    // to.
    baseIndex: state.droppedMessages,
    revision: state.revision,
    ...publicCommandRevision(state),
    sessionId: state.id,
    composer: publicComposer(state),
    ...publicTurnActivity(state),
    ...(state.policy ? { policy: piReportedPolicy(state.policy, state.readOnly) } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    runtime: publicRuntime(state),
  };
}

/**
 * The command inventory's revision, as `GET /session/:id/commands` reports it.
 *
 * Carried on the polled status so the backend can revalidate its cached
 * catalogue only when the inventory actually changed, without a second read.
 * In memory only. Omitted until this process has published a list: a restored
 * list has no revision of this process's to compare against.
 */
function publicCommandRevision(state: SessionState): { commandRevision?: number } {
  return state.commandCatalogue.revision > 0
    ? { commandRevision: state.commandCatalogue.revision }
    : {};
}

/** Mutation acknowledgement; transcript hydration has its own bounded route. */
export function publicSessionReference(state: SessionState): JsonObject {
  return {
    sessionId: state.id,
    ...(state.title ? { title: state.title } : {}),
  };
}

export function publicStatus(state: SessionState, readiness?: NativeAgentReadiness): JsonObject {
  const contextUsage = publicContextUsage(state);
  return {
    // A claimed prompt Pi has not settled yet is reported as running for the
    // same reason `/activity` reports it working: the backend's stop ladder
    // polls this, and idle here would read as a completed stop.
    status: publicTurnStatus(state),
    ...(state.status === "running" ? { turnId: piRunId(state) } : {}),
    error: publicTurnError(state),
    ...publicFailedTurn(state),
    // Provider windows from response headers (`provider-limits.ts`), the
    // shared top-level `rateLimits` the backend already reads.
    ...(state.rateLimits?.length ? { rateLimits: state.rateLimits } : {}),
    revision: state.revision,
    ...publicCommandRevision(state),
    ...(state.sessionFile ? { resumableSessionId: state.sessionFile } : {}),
    // The backend reads the title from this route and no other — `/session/:id`
    // carries one too, but nothing calls it for Pi. Omitting it here left the
    // title Pi reports in `session_info_changed` stranded in bridge state.
    ...(state.title ? { title: state.title } : {}),
    composer: publicComposer(state),
    ...publicTurnActivity(state),
    ...(state.policy ? { policy: piReportedPolicy(state.policy, state.readOnly) } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    runtime: publicRuntime(state),
    capabilities: { interactions: { kinds: publicInteractionKinds(state) } },
    ...(readiness ? { readiness } : {}),
  };
}

/**
 * The transcript window the backend parses.
 *
 * Two fields here are read from an exact path rather than by name, so their
 * shape is the contract and not a detail: `readTranscript` takes truncation
 * from `messageWindow.truncated` and the failure text from a top-level
 * `error`. A flat `truncated` and an absent `error` both parse cleanly as
 * "false" and "no error" — which is why serving them that way showed an
 * errored Pi turn as an empty failed tab and made the truncation notice
 * unreachable. This matches `acp-public.ts`.
 */
export function messageWindow(
  state: SessionState,
  fromIndex: number | null,
  tailMessages: number | null = null,
): JsonObject {
  const baseIndex = state.droppedMessages;
  // An anchor at or before the first retained message cannot be served
  // incrementally without silently skipping the evicted range, so the whole
  // retained window goes back instead. A tail read (no anchor) keeps only the
  // newest `tailMessages`.
  const start =
    fromIndex === null
      ? transcriptTailStart(state.messages.length, tailMessages)
      : fromIndex < baseIndex
        ? 0
        : Math.min(fromIndex - baseIndex, state.messages.length);
  const omittedMessages = baseIndex + start;
  return {
    messages: state.messages.slice(start),
    baseIndex: omittedMessages,
    totalMessages: baseIndex + state.messages.length,
    messageWindow: {
      truncated: state.transcriptTruncated || omittedMessages > 0,
      ...(omittedMessages > 0 ? { omittedMessages } : {}),
      ...(state.droppedParts > 0 ? { omittedParts: state.droppedParts } : {}),
    },
    revision: state.revision,
    status: publicTurnStatus(state),
    error: publicTurnError(state),
  };
}

/**
 * The error that goes with {@link publicTurnStatus}. While a claim reports the
 * turn as running, an error from an earlier turn — or the startup deadline's,
 * before Pi has settled the abandoned prompt — would contradict it.
 */
/**
 * The failed turn's identity and provider timing, the shape the backend's
 * `bridgeSessionErrorFields` reads, while `error` is the text it was
 * recorded with. A turn lost with an earlier process also says so
 * (`interruption`), so a workflow continues it instead of failing.
 */
function publicFailedTurn(state: SessionState): JsonObject {
  const failed = state.failedTurn;
  const error = publicTurnError(state);
  if (!failed || error === undefined || failed.error !== error) return {};
  return {
    failedTurn: {
      id: failed.id,
      occurredAt: failed.occurredAt,
      ...(failed.retryAfterMs === undefined ? {} : { retryAfterMs: failed.retryAfterMs }),
    },
    ...(failed.lost
      ? {
          interruption: "restart",
          ...(failed.lost.requestId ? { interruptedRequestId: failed.lost.requestId } : {}),
        }
      : {}),
  };
}

function publicTurnError(state: SessionState): string | undefined {
  return state.promptClaim !== undefined || state.compacting || state.branchSummary
    ? undefined
    : state.error;
}

/**
 * What the running session is doing, in the shape the Claude bridge reports
 * it: `activity: "compacting"` while Pi compacts, so the tab says so beside
 * its Stop control.
 */
function publicTurnActivity(state: SessionState): { activity?: "compacting" } {
  return state.compacting ? { activity: "compacting" } : {};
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
 * A parked approval outranks `working` because it is the more actionable
 * answer: a session parked on an approval is not going to progress on its
 * own. It is reported in the shared activity vocabulary as `waiting` — the
 * backend's observer accepts only `idle`/`working`/`waiting`/`missing`, and
 * the `blocked` this route used to answer failed the whole provider group.
 */
export function publicActivity(state: SessionState): JsonObject {
  if (sessionIsBlocked(state)) return { activity: "waiting" };
  if (sessionIsWorking(state)) return { activity: "working" };
  // How the latest turn ended, for the backend's turn-end bell.
  return { activity: "idle", ...(state.status === "error" ? { turnFailed: true } : {}) };
}

/**
 * Did this bridge ever take this request id?
 *
 * `dispatched` is only ever an explicit positive from this process's own
 * journal. A record that predates a restart is persisted as `ambiguous` and
 * answers `lost`, exactly where the prompt route refuses the id with 410
 * `DISPATCH_OUTCOME_LOST_KIND`: never `dispatched`. A local reply is not lost.
 *
 * `absent` is the one negative, and only where it is provable: the session is
 * open, its journal is complete (`promptJournalComplete`: created fresh by this
 * bridge, restored cleanly, nothing evicted since) and holds no record of the
 * id in any state. Every hand-over to Pi under a request id awaits the journal
 * write first, so an id that reached Pi in this or an earlier process is on
 * the journal, and a prompt sent under an absent id is its first delivery. An
 * id still between the prompt route's body read and its duplicate check may
 * also answer `absent`; it is safe because the route journals in the same
 * synchronous step as that check, so only one of it and a re-send can pass.
 * A non-canonical id (padded, over the route's bound) and an id the steer
 * journal holds stay `unknown`, as does everything else. Read-only: no
 * liveness touch, hydration, attach or disk read.
 */
export function publicDispatch(
  state: SessionState,
  requestId: string,
  closed: boolean,
): JsonObject {
  const entry = requestId ? state.promptJournal.get(requestId) : undefined;
  const dispatched =
    entry?.state === "accepted" || entry?.state === "completed" || entry?.state === "failed";
  const lost = entry?.state === "ambiguous" && !entry.local;
  const absent =
    !entry &&
    state.promptJournalComplete &&
    !closed &&
    !isPendingRemoval(state) &&
    canonicalRequestId(requestId) &&
    // A separate namespace the prompt route never consults; defence in depth.
    !state.steerJournal.has(requestId);
  const dispatch: BridgePromptDispatchStatus = dispatched
    ? "dispatched"
    : lost
      ? "lost"
      : absent
        ? "absent"
        : "unknown";
  return { dispatch };
}

/** Whether the prompt route would journal this id exactly as given. */
function canonicalRequestId(requestId: string): boolean {
  return (
    requestId.length > 0 &&
    requestId.trim() === requestId &&
    Buffer.byteLength(requestId) <= MAX_REQUEST_ID_BYTES
  );
}

export function publicSteerDispatch(state: SessionState, requestId: string): JsonObject {
  const entry = requestId ? state.steerJournal.get(requestId) : undefined;
  return {
    dispatch:
      entry?.state === "delivered"
        ? "dispatched"
        : entry?.state === "dropped"
          ? "absent"
          : "unknown",
  };
}

/**
 * How full the model's context is.
 *
 * Pi reports whole-session occupancy directly and accounts for compaction, so
 * that is what the meter shows when it is available; the per-turn token counts
 * ride alongside as the breakdown. Without it, the last turn's own totals are
 * the only honest number, and the meter degrades to showing that.
 */
export function publicContextUsage(state: SessionState): NativeAgentContextUsage | undefined {
  const usage = state.usage;
  if (!usage) return undefined;
  const turn = usage.turn;
  const turnTokens =
    (turn.inputTokens ?? 0) +
    (turn.outputTokens ?? 0) +
    (turn.cacheReadTokens ?? 0) +
    (turn.cacheWriteTokens ?? 0);
  const used = usage.contextTokens ?? turnTokens;
  // A provider can report a bill without reporting any tokens.
  if (used === 0 && !usage.turns?.length) return undefined;
  // `usage.modelId` is the model that answered, which a resolved alias puts
  // outside the catalogue; the selection it resolved from has the window.
  const model =
    state.composer.models.find((entry) => entry.id === usage.modelId) ??
    state.composer.models.find((entry) => entry.id === state.composer.selectedModelId);
  const maximum = usage.contextWindow ?? model?.contextWindow;
  // Anything not backed by Pi's own occupancy number is the per-turn sum
  // standing in for it, which is a different scope. Say so rather than
  // presenting it as an exact whole-session total.
  const estimated = usage.estimated === true || usage.contextTokens === undefined;
  return {
    usedTokens: used,
    ...(maximum ? { maximumTokens: maximum } : {}),
    ...(usage.contextPercent !== undefined ? { percentage: usage.contextPercent } : {}),
    ...(estimated ? { estimated: true } : {}),
    ...(usage.modelId ? { modelId: usage.modelId } : {}),
    ...(turn.inputTokens !== undefined ? { inputTokens: turn.inputTokens } : {}),
    ...(turn.outputTokens !== undefined ? { outputTokens: turn.outputTokens } : {}),
    ...(turn.cacheReadTokens !== undefined ? { cacheReadTokens: turn.cacheReadTokens } : {}),
    ...(turn.cacheWriteTokens !== undefined ? { cacheWriteTokens: turn.cacheWriteTokens } : {}),
    ...(turn.reasoningTokens !== undefined ? { reasoningTokens: turn.reasoningTokens } : {}),
    lastTurnTokens: turnTokens,
    ...(usage.durationMs !== undefined ? { durationMs: usage.durationMs } : {}),
    ...(usage.apiDurationMs !== undefined ? { apiDurationMs: usage.apiDurationMs } : {}),
    ...(usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
    ...(usage.costUsd !== undefined && usage.costSource ? { costSource: usage.costSource } : {}),
    ...(usage.sessionTokens !== undefined ? { sessionTokens: usage.sessionTokens } : {}),
    ...(usage.turns?.length ? { turns: usage.turns } : {}),
    source: "pi",
    updatedAt: usage.updatedAt,
  };
}

/**
 * The interaction kinds this session can actually raise.
 *
 * Read from the live gate rather than from the platform table: Pi asks only
 * when the session's execution policy says `ask`, so a session under any
 * other policy, or with none, never asks. Reporting the empty set is what lets
 * the tab say so instead of showing a pending list that looks like it is still
 * loading.
 */
export function publicInteractionKinds(state?: SessionState): string[] {
  const kinds = state?.policy?.approvals === "ask" ? ["command-approval", "file-approval"] : [];
  // An extension dialog (`extension-dialogs.ts`) can be raised under any
  // policy but `deny`, by whatever extension runs; reported while one is up.
  if ([...(state?.approvals.values() ?? [])].some((pending) => pending.dialog)) {
    kinds.push("permission");
  }
  if ((state?.dialogs?.size ?? 0) > 0) kinds.push("question");
  return kinds;
}

export function publicRuntime(state: SessionState): NativeAgentRuntimeSummary {
  const drift = state.health.drift();
  // Pi's runtime diagnostics carry their shared code and a stable id.
  const notices = state.health.listNotices().map(withPiNoticeFields);
  const mcp = publicPiMcpServers(state);
  return {
    ...(state.todos.length > 0 ? { todos: state.todos.length } : {}),
    ...(state.slashCommands.length > 0 ? { commands: state.slashCommands.length } : {}),
    ...(mcp.length > 0 ? { mcpServers: mcp.length, mcp } : {}),
    state: state.session ? "attached" : "detached",
    ...(drift ? { drift } : {}),
    ...(notices.length > 0 ? { notices } : {}),
  };
}

/** The queue Pi is holding for the running turn, as the shared snapshot. */
export function publicQueue(state: SessionState): JsonObject {
  return {
    // Steering runs before the next model call, follow-ups after the run ends.
    // Both are pending prompts as far as the composer is concerned, so they are
    // reported in the order they will be delivered.
    items: [
      ...state.queue.steering.map((text) => ({ text, mode: "steer" })),
      ...state.queue.followUp.map((text) => ({ text, mode: "follow-up" })),
    ].map((item, index) => ({ id: `queued:${index}`, ...item })),
  };
}
