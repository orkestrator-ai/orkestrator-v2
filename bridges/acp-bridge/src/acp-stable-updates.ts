/**
 * The session updates stable ACP v1 gained at SDK 2.9 (schema 1.3x), each
 * offered to an agent only through the client capability that allows it
 * (`stableClientCapabilities` in `acp-provider-config.ts`):
 *
 * - `subagent_update` announces and patches a child session: a sub-agent card
 *   keyed by the child's session id. The child's own tool calls and permission
 *   requests arrive on the same connection under its session id and are nested
 *   under that card (`childSessionToolUpdate`, `adoptChildSessionRequest`).
 * - `session_message` / `session_message_chunk` are messages between the
 *   parent and a child, kept on the child's card.
 * - `plan_update` / `plan_removed` address a plan by `planId`: entries become
 *   the shared checklist card, Markdown the shared plan card.
 * - `compaction_update` / `compaction_summary_chunk` are a compaction row.
 */
import {
  MAX_CHILD_PARTS_PER_CALL,
  MAX_PARTS_PER_MESSAGE,
  MAX_TOOL_ID_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_PATH_BYTES,
  MAX_TOOL_TITLE_BYTES,
  isObject,
  provider,
  type AcpSessionMessageView,
  type AcpSubagentSession,
  type BridgeCompactionPart,
  type BridgeMessage,
  type BridgeTextPart,
  type BridgeToolPart,
  type JsonObject,
  type SessionState,
} from "./acp-context.js";
import { BoundedTextAppender } from "@orkestrator/protocol/node/bridge-transcript-text";
import {
  ACP_TRUNCATION_NOTICE,
  boundedString,
  contentText,
  truncateUtf8,
} from "./acp-transcript.js";
import {
  applyAcpPlanUpdate,
  commitToolPartMutation,
  ensureAcpToolSource,
  pushToolPart,
  renderAcpToolSource,
  stampSubagentRuntimeDuration,
  syncActiveSubagentTool,
} from "./acp-tools.js";
import { currentAssistantMessage, findToolPart, notePartMutation } from "./acp-rows.js";
import { markStateChanged, markTranscriptChanged } from "./acp-state-revision.js";
import { scheduleStreamingPersist } from "./acp-persist-writer.js";
import { formatAcpProviderError } from "./acp-errors.js";

export const ACP_SUBAGENT_TOOL_PREFIX = "acp-subagent:";
export const ACP_MARKDOWN_PLAN_TOOL_PREFIX = "acp-plan:";
/** The shared renderer shows a Markdown plan card for this tool name. */
export const ACP_MARKDOWN_PLAN_TOOL_NAME = "create_plan";
/** The sub-agent card's tool name, which the shared renderer reads as a launch. */
export const ACP_SUBAGENT_TOOL_NAME = "Agent";
export const MAX_ACP_SUBAGENT_SESSIONS = 128;
export const MAX_ACP_SESSION_MESSAGE_VIEWS = 256;
/** Text a message holds before it is tied to a card, per message. */
const MAX_PENDING_SESSION_MESSAGE_BYTES = 64 * 1024;
const MAX_ID_BYTES = MAX_TOOL_ID_BYTES - ACP_SUBAGENT_TOOL_PREFIX.length - 1;

/**
 * Appends `session_message_chunk` and `compaction_summary_chunk` text. Each
 * owner (a pending message view, a child-message part, a compaction part)
 * remembers its buffer's byte length, so a chunk costs its own bytes rather
 * than re-encoding everything before it, and a buffer at its cap costs one
 * lookup per later chunk. Its own saturation set, because a replacement
 * (`session_message`, a compaction `summary` patch) starts the buffer again
 * and clears it. Bounds: one weak memo entry per live owner.
 */
const chunkAppender = new BoundedTextAppender({
  notice: ACP_TRUNCATION_NOTICE,
  policy: "reserve-notice",
});

/** The stable kinds this module applies, all of which change the transcript. */
export const STABLE_TRANSCRIPT_UPDATE_KINDS = [
  "subagent_update",
  "session_message",
  "session_message_chunk",
  "plan_removed",
  "compaction_update",
  "compaction_summary_chunk",
] as const;

function boundedId(value: unknown): string | undefined {
  return boundedString(value, MAX_ID_BYTES)?.trim() || undefined;
}

/** A child's tool call id, kept apart from the parent's (both may say `call_1`). */
export function childToolCallId(childSessionId: string, toolCallId: string): string {
  return truncateUtf8(`${childSessionId}/${toolCallId}`, MAX_TOOL_ID_BYTES);
}

function knownChild(state: SessionState, sessionId: unknown): AcpSubagentSession | undefined {
  return typeof sessionId === "string" ? state.acpSubagentSessions?.get(sessionId) : undefined;
}

/**
 * Record a child without touching the transcript: a reconnect's replay of a
 * transcript this bridge already holds still names the children whose later
 * traffic belongs to their cards.
 */
export function rememberAcpSubagentSession(
  state: SessionState,
  update: JsonObject,
): AcpSubagentSession | undefined {
  const sessionId = boundedId(update.sessionId);
  if (!sessionId) return undefined;
  const sessions = (state.acpSubagentSessions ??= new Map());
  let known = sessions.get(sessionId);
  if (!known) {
    if (sessions.size >= MAX_ACP_SUBAGENT_SESSIONS) {
      state.health.recordUnknown("subagent_update (over the child limit)");
      return undefined;
    }
    known = {
      toolUseId: `${ACP_SUBAGENT_TOOL_PREFIX}${sessionId}`,
      cancel: false,
    };
    sessions.set(sessionId, known);
  }
  if ("capabilities" in update) {
    // A concrete object replaces the set; `null` clears it.
    known.cancel = isObject(update.capabilities) && isObject(update.capabilities.cancel);
  }
  return known;
}

/** `subagent_update`: create or patch the child's card. */
export function applyAcpSubagentUpdate(state: SessionState, update: JsonObject): void {
  const known = rememberAcpSubagentSession(state, update);
  if (!known) return;
  let part = findToolPart(state, known.toolUseId)?.part;
  if (!part) {
    const owner = currentAssistantMessage(state);
    part = {
      type: "tool-invocation",
      content: "Sub-agent",
      sourcePartId: `tool:${known.toolUseId}`,
      sourceMessageId: owner.id,
      toolUseId: known.toolUseId,
      toolName: ACP_SUBAGENT_TOOL_NAME,
      toolState: "pending",
      createdAt: new Date().toISOString(),
    };
    if (!pushToolPart(state, owner, part, true)) return;
  }
  const source = ensureAcpToolSource(part);
  source.explicitName = ACP_SUBAGENT_TOOL_NAME;
  const args: JsonObject = {
    ...source.toolArgs,
    subagentSessionId: boundedId(update.sessionId)!,
  };
  if ("title" in update) {
    source.title = boundedString(update.title, MAX_TOOL_TITLE_BYTES)?.trim() || undefined;
  }
  if ("description" in update) {
    const description = boundedString(update.description, MAX_TOOL_TITLE_BYTES)?.trim();
    if (description) args.description = description;
    else delete args.description;
  }
  if ("cwd" in update) {
    const cwd = boundedString(update.cwd, MAX_TOOL_PATH_BYTES);
    if (cwd) args.cwd = cwd;
    else delete args.cwd;
  }
  source.toolArgs = args;
  applyChildState(source, update.state);
  renderAcpToolSource(part, source);
  if (part.agentState === "finished" || part.agentState === "failed") {
    stampSubagentRuntimeDuration(part);
  }
  syncActiveSubagentTool(state, part);
  recordChildLifecycle(known, part, source.lifecycleError);
  commitToolPartMutation(state, part, source);
  // The child is also a background task on `/status`.
  markStateChanged(state);
}

/** The child's background-task record follows its card (`publicAcpBackgroundTasks`). */
function recordChildLifecycle(
  known: AcpSubagentSession,
  part: BridgeToolPart,
  lifecycleError: string | undefined,
): void {
  const now = Date.now();
  known.description = part.toolTitle ?? (part.toolArgs?.description as string | undefined);
  if (part.agentState === "active") {
    if (known.status !== "running") {
      known.startedAt = now;
      known.endedAt = undefined;
    }
    known.status = "running";
    return;
  }
  if (part.agentState !== "finished" && part.agentState !== "failed") return;
  if (known.status === "running" || known.status === undefined) known.endedAt = now;
  known.startedAt ??= now;
  known.status =
    part.agentState === "finished"
      ? "completed"
      : lifecycleError === "Sub-agent cancelled"
        ? "killed"
        : "failed";
}

/**
 * The announced children as background tasks, in the shape the backend's
 * snapshot reader takes (keyed by task id, epoch-ms clocks, `taskType`). A
 * child is `cancellable` only while it runs and its agent granted
 * `capabilities.cancel` for it, which the bridge honours with a
 * `session/cancel` for the child's session (`stopAcpBackgroundTask`).
 */
export function publicAcpBackgroundTasks(state: SessionState): JsonObject | undefined {
  const sessions = state.acpSubagentSessions;
  if (!sessions || sessions.size === 0) return undefined;
  const tasks: JsonObject = {};
  for (const known of sessions.values()) {
    if (!known.status) continue;
    tasks[known.toolUseId] = {
      status: known.status,
      toolUseId: known.toolUseId,
      taskType: "local_agent",
      ...(known.description ? { description: known.description } : {}),
      ...(known.startedAt !== undefined ? { startedAt: known.startedAt } : {}),
      ...(known.endedAt !== undefined ? { endedAt: known.endedAt } : {}),
      ...(known.startedAt !== undefined && known.endedAt !== undefined
        ? { durationMs: Math.max(0, known.endedAt - known.startedAt) }
        : {}),
      cancellable: known.status === "running" && known.cancel,
    };
  }
  return Object.keys(tasks).length > 0 ? tasks : undefined;
}

/**
 * Stop one child: `session/cancel` for its session, as ACP grants with
 * `capabilities.cancel`. Refused (false) for an unknown, settled or
 * uncancellable child, or with no live agent.
 */
export function stopAcpBackgroundTask(state: SessionState, taskId: string): boolean {
  for (const [childSessionId, known] of state.acpSubagentSessions ?? []) {
    if (known.toolUseId !== taskId) continue;
    if (known.status !== "running" || !known.cancel || !state.child) return false;
    state.child.notify("session/cancel", { sessionId: childSessionId });
    return true;
  }
  return false;
}

/**
 * A state snapshot replaces the last. `null` (activity unknown) and an
 * `unknown` or unrecognised state leave the card as it was: neither asserts that
 * the child stopped.
 */
function applyChildState(source: ReturnType<typeof ensureAcpToolSource>, value: unknown): void {
  if (!isObject(value) || typeof value.state !== "string") return;
  if (value.state === "running" || value.state === "requires_action") {
    source.agentState = "active";
    source.toolState = "pending";
    source.lifecycleError = undefined;
    return;
  }
  if (value.state !== "idle") return;
  const stopReason = typeof value.stopReason === "string" ? value.stopReason : undefined;
  source.toolState = "success";
  if (stopReason === "error" || stopReason === "refusal" || stopReason === "cancelled") {
    source.agentState = "failed";
    source.lifecycleError =
      stopReason === "error" && value.error != null
        ? formatAcpProviderError(value.error, "Sub-agent failed", provider)
        : stopReason === "cancelled"
          ? "Sub-agent cancelled"
          : stopReason === "refusal"
            ? "Sub-agent refused"
            : "Sub-agent failed";
  } else {
    source.agentState = "finished";
    source.lifecycleError = undefined;
  }
}

/**
 * A child's `tool_call` / `tool_call_update`, rewritten to nest under its card.
 * Undefined for anything else, or a session this bridge was never told of:
 * the child's own prose, thoughts, plans and usage stay in the child, and the
 * parent hears from it through `session_message`.
 */
export function childSessionToolUpdate(
  state: SessionState,
  params: JsonObject,
): JsonObject | undefined {
  const known = knownChild(state, params.sessionId);
  const update = isObject(params.update) ? params.update : undefined;
  if (!known || !update) return undefined;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return undefined;
  }
  if (typeof update.toolCallId !== "string" || !update.toolCallId) return undefined;
  return {
    ...update,
    toolCallId: childToolCallId(params.sessionId as string, update.toolCallId),
    // Read before `_meta`'s parent hints, so a child's own nesting cannot
    // point a call at a card of the parent's.
    parentToolCallId: known.toolUseId,
  };
}

/**
 * A request a known child sent under its own session id (a permission request,
 * an elicitation), re-addressed to the parent session whose tab answers it.
 * Its tool call id is the nested card's. Anything else is returned unchanged.
 */
export function adoptChildSessionRequest(state: SessionState, params: JsonObject): JsonObject {
  if (!knownChild(state, params.sessionId)) return params;
  const childSessionId = params.sessionId as string;
  const toolCall = isObject(params.toolCall) ? params.toolCall : undefined;
  return {
    ...params,
    sessionId: state.acpSessionId,
    ...(toolCall && typeof toolCall.toolCallId === "string"
      ? {
          toolCall: {
            ...toolCall,
            toolCallId: childToolCallId(childSessionId, toolCall.toolCallId),
          },
        }
      : {}),
    ...(typeof params.toolCallId === "string"
      ? { toolCallId: childToolCallId(childSessionId, params.toolCallId) }
      : {}),
  };
}

/** `session_message` (an upsert) or `session_message_chunk` (an append). */
export function applyAcpSessionMessage(
  state: SessionState,
  update: JsonObject,
  chunk: boolean,
): void {
  const messageId = boundedId(update.messageId);
  if (!messageId) return;
  const views = (state.acpSessionMessages ??= new Map<string, AcpSessionMessageView>());
  let view = views.get(messageId);
  if (!view) {
    if (views.size >= MAX_ACP_SESSION_MESSAGE_VIEWS) {
      const oldest = views.keys().next().value;
      if (oldest !== undefined) views.delete(oldest);
    }
    view = { pending: "" };
    views.set(messageId, view);
  }
  let replacement: string | undefined;
  let appended = "";
  if (chunk) {
    appended = contentText(update.content);
  } else {
    const child =
      knownChild(state, update.senderSessionId) ?? knownChild(state, update.recipientSessionId);
    if (child && !view.toolUseId) view.toolUseId = child.toolUseId;
    if ("content" in update) {
      replacement = Array.isArray(update.content)
        ? update.content.map(contentText).filter(Boolean).join("\n\n")
        : "";
    }
  }
  if (!view.toolUseId) {
    if (replacement !== undefined) {
      chunkAppender.saturated.delete(view);
      view.pending = truncateUtf8(replacement + appended, MAX_PENDING_SESSION_MESSAGE_BYTES);
    } else {
      view.pending = chunkAppender.append(
        view.pending,
        appended,
        MAX_PENDING_SESSION_MESSAGE_BYTES,
        view,
      ).value;
    }
    return;
  }
  const text = replacement !== undefined ? replacement : view.pending + appended;
  const replace = replacement !== undefined;
  view.pending = "";
  chunkAppender.saturated.delete(view);
  if (!replace && !text) return;
  writeSessionMessagePart(state, view.toolUseId, messageId, text, replace);
}

function writeSessionMessagePart(
  state: SessionState,
  toolUseId: string,
  messageId: string,
  text: string,
  replace: boolean,
): void {
  // The card's row holds the child's messages, however far the turn has moved.
  const card = findToolPart(state, toolUseId);
  if (!card) return;
  const sourcePartId = `session-message:${messageId}`;
  let part = sessionMessagePart(card.owner, sourcePartId);
  if (!part) {
    if (!roomForChildText(state, card.owner, toolUseId)) return;
    part = {
      type: "text",
      content: "",
      sourcePartId,
      sourceMessageId: card.owner.id,
      createdAt: new Date().toISOString(),
      parentTaskUseId: toolUseId,
    };
    card.owner.parts.push(part);
  }
  if (replace) {
    const before = chunkAppender.byteLength(part.content, part);
    chunkAppender.saturated.delete(part);
    part.content = truncateUtf8(text, MAX_TOOL_OUTPUT_BYTES);
    state.uncheckedTranscriptBytes += Math.max(1, Buffer.byteLength(part.content) - before);
  } else if (!appendTranscriptChunk(state, part, text)) {
    return;
  }
  notePartMutation(state, part);
  markTranscriptChanged(state);
  scheduleStreamingPersist();
}

function appendTranscriptChunk(
  state: SessionState,
  part: BridgeTextPart | BridgeCompactionPart,
  addition: string,
): boolean {
  if (!addition || chunkAppender.saturated.has(part)) return false;
  const before = chunkAppender.byteLength(part.content, part);
  const { value } = chunkAppender.append(part.content, addition, MAX_TOOL_OUTPUT_BYTES, part);
  if (value === part.content) return false;
  part.content = value;
  // A cut can shrink the text. Still mark it dirty so a reader remeasures it.
  state.uncheckedTranscriptBytes += Math.max(1, chunkAppender.byteLength(value, part) - before);
  return true;
}

/** A streamed message is normally the row's last part, so search from the end. */
function sessionMessagePart(
  owner: BridgeMessage,
  sourcePartId: string,
): BridgeTextPart | undefined {
  for (let index = owner.parts.length - 1; index >= 0; index -= 1) {
    const candidate = owner.parts[index]!;
    if (candidate.type === "text" && candidate.sourcePartId === sourcePartId) return candidate;
  }
  return undefined;
}

/** A child's messages share its card's nested-part bound; past it they are dropped. */
function roomForChildText(state: SessionState, owner: BridgeMessage, toolUseId: string): boolean {
  const nested = owner.parts.filter(
    (part) =>
      (part.type === "text" || part.type === "tool-invocation") &&
      part.parentTaskUseId === toolUseId,
  ).length;
  if (owner.parts.length < MAX_PARTS_PER_MESSAGE && nested < MAX_CHILD_PARTS_PER_CALL) return true;
  state.droppedParts += 1;
  state.transcriptTruncated = true;
  return false;
}

/**
 * `plan_update`. Entries (`type: "items"`, or the older nesting without a
 * type) become the turn's checklist, stamped with the `planId`; Markdown
 * becomes a plan card of its own, keyed by the `planId`.
 */
export function applyAcpPlanContentUpdate(state: SessionState, update: JsonObject): void {
  const plan = isObject(update.plan) ? update.plan : undefined;
  const planId = boundedId(plan?.planId);
  if (plan?.type === "markdown") {
    if (planId && typeof plan.content === "string") applyMarkdownPlan(state, planId, plan);
    return;
  }
  applyAcpPlanUpdate(state, update, planId);
}

function applyMarkdownPlan(state: SessionState, planId: string, plan: JsonObject): void {
  const toolUseId = `${ACP_MARKDOWN_PLAN_TOOL_PREFIX}${planId}`;
  let part = findToolPart(state, toolUseId)?.part;
  if (!part) {
    const owner = currentAssistantMessage(state);
    part = {
      type: "tool-invocation",
      content: "Plan",
      sourcePartId: `tool:${toolUseId}`,
      sourceMessageId: owner.id,
      toolUseId,
      toolName: ACP_MARKDOWN_PLAN_TOOL_NAME,
      toolState: "success",
      createdAt: new Date().toISOString(),
    };
    if (!pushToolPart(state, owner, part, true)) return;
  }
  const source = ensureAcpToolSource(part);
  const path = boundedString(plan.path, MAX_TOOL_PATH_BYTES);
  source.explicitName = ACP_MARKDOWN_PLAN_TOOL_NAME;
  source.title = "Plan";
  source.toolState = "success";
  source.toolArgs = { planId, ...(path ? { path } : {}) };
  source.rawOutput = truncateUtf8(plan.content as string, MAX_TOOL_OUTPUT_BYTES);
  source.contentOutput = undefined;
  renderAcpToolSource(part, source);
  commitToolPartMutation(state, part, source);
}

/**
 * `plan_removed`: the plan with that id is gone. Its card stays where it was in
 * the history, emptied and marked `cleared`; an id this bridge never saw is
 * ignored, as ACP asks.
 */
export function applyAcpPlanRemoved(state: SessionState, update: JsonObject): void {
  const planId = boundedId(update.planId);
  if (!planId) return;
  const markdown = findToolPart(state, `${ACP_MARKDOWN_PLAN_TOOL_PREFIX}${planId}`)?.part;
  const part = markdown ?? newestChecklistFor(state, planId);
  if (!part) return;
  const source = ensureAcpToolSource(part);
  if (markdown) {
    source.rawOutput = undefined;
    source.contentOutput = undefined;
    source.toolArgs = { ...source.toolArgs, cleared: true };
  } else {
    source.toolArgs = { ...source.toolArgs, todos: [], cleared: true };
    // The live list is this plan's only while its card is still the newest.
    if (newestChecklistFor(state) === part) state.cursorTodos = [];
  }
  renderAcpToolSource(part, source);
  commitToolPartMutation(state, part, source);
}

function newestChecklistFor(state: SessionState, planId?: string): BridgeToolPart | undefined {
  for (let row = state.messages.length - 1; row >= 0; row -= 1) {
    const parts = state.messages[row]!.parts;
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const part = parts[index]!;
      if (part.type !== "tool-invocation" || !Array.isArray(part.toolArgs?.todos)) continue;
      if (planId === undefined || part.toolArgs.planId === planId) return part;
    }
  }
  return undefined;
}

/** `compaction_update` (a patch) or `compaction_summary_chunk` (an append). */
export function applyAcpCompactionUpdate(
  state: SessionState,
  update: JsonObject,
  chunk: boolean,
): void {
  const compactionId = boundedId(update.compactionId);
  if (!compactionId) return;
  const existing = findCompactionPart(state, compactionId);
  let part = existing;
  if (!part) {
    // The first report fixes where the compaction sits in the timeline.
    const owner = currentAssistantMessage(state);
    if (owner.parts.length >= MAX_PARTS_PER_MESSAGE) {
      state.droppedParts += 1;
      state.transcriptTruncated = true;
      return;
    }
    part = {
      type: "compaction",
      content: "",
      toolState: "pending",
      compactionId,
      sourcePartId: `compaction:${compactionId}`,
      sourceMessageId: owner.id,
      createdAt: new Date().toISOString(),
    };
    owner.parts.push(part);
  }
  if (chunk) {
    if (!appendTranscriptChunk(state, part, contentText(update.content))) {
      if (existing) return;
      state.uncheckedTranscriptBytes += 1;
    }
  } else {
    const before =
      chunkAppender.byteLength(part.content, part) + Buffer.byteLength(part.toolError ?? "");
    // A `summary` replaces the text, so its cap starts again.
    if ("summary" in update) chunkAppender.saturated.delete(part);
    applyCompactionPatch(part, update);
    const after = Buffer.byteLength(part.content) + Buffer.byteLength(part.toolError ?? "");
    state.uncheckedTranscriptBytes += Math.max(1, after - before);
  }
  notePartMutation(state, part);
  markTranscriptChanged(state);
  scheduleStreamingPersist();
}

function applyCompactionPatch(part: BridgeCompactionPart, update: JsonObject): void {
  if (update.status === "in_progress") part.toolState = "pending";
  else if (update.status === "completed") part.toolState = "success";
  else if (update.status === "failed" || update.status === "cancelled") part.toolState = "failure";
  // Patch semantics: omitted leaves it, `null` (or `[]`) clears it.
  if ("summary" in update) {
    part.content = Array.isArray(update.summary)
      ? truncateUtf8(
          update.summary.map(contentText).filter(Boolean).join("\n\n"),
          MAX_TOOL_OUTPUT_BYTES,
        )
      : "";
  }
  if ("error" in update) {
    const error = boundedString(update.error, MAX_TOOL_TITLE_BYTES)?.trim();
    if (error) part.toolError = error;
    else delete part.toolError;
  }
  if (update.status === "cancelled" && !part.toolError) part.toolError = "Compaction cancelled";
  if (part.toolState !== "failure") delete part.toolError;
}

function findCompactionPart(
  state: SessionState,
  compactionId: string,
): BridgeCompactionPart | undefined {
  // Newest row first, and within a row from its last part: a streaming
  // summary's part is normally the last one.
  for (let row = state.messages.length - 1; row >= 0; row -= 1) {
    const parts = state.messages[row]!.parts;
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const part = parts[index]!;
      if (part.type === "compaction" && part.compactionId === compactionId) return part;
    }
  }
  return undefined;
}
