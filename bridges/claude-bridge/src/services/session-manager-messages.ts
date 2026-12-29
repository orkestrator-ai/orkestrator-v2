// Session Manager Service
// Handles session state and interacts with Claude Agent SDK

import { redactRemoteShellPart } from "@orkestrator/protocol/remote-shell-redaction";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  SessionState,
  NormalizedMessage,
  NormalizedPart,
  ToolDiffMetadata,
  TaskListSnapshot,
  BackgroundTaskSnapshot,
  ClaudeInterruption,
} from "../types/index.js";
import {
  DEFAULT_CLAUDE_INTERRUPTION,
  INTERRUPT_CAUSE_PAIRING_MS,
  interruptionNoticeText,
} from "./claude-interruption.js";
import { settleWorkflowAgents } from "./background-task-workflow.js";
import { TaskRegistry, isTaskListTool } from "@orkestrator/protocol/task-list";
import { isRootAssistantRecord, normalizeBackendModelId } from "@orkestrator/protocol/model-id";
import {
  toolDiffFromToolInput,
  type MeasuredWorkspaceChange,
} from "@orkestrator/protocol/tool-diff";
import { parseBase64ImageData } from "./image-attachment-data.js";
import {
  MAX_TRACKED_BACKGROUND_TASK_CALLS,
  mcpTaskIdFromPlaceholder,
} from "./claude-mcp-task-results.js";
import { eventEmitter } from "./event-emitter.js";
import { markTranscriptChanged } from "./transcript-revision.js";
import { applyDiffBudget, applyToolResultBudget } from "./part-budget.js";
import type { McpToolMetadata } from "../types/mcp.js";
import { generateMessageId } from "./session-manager-core.js";
import {
  LIVE_BACKGROUND_TASK_STATUSES,
  boundBackgroundTaskHistory,
} from "./session-manager-background-tasks.js";
import {
  persistedBackgroundTaskMessage,
  persistedRecordTime,
  persistedTaskIdentifier,
  persistedTaskText,
  persistedNotificationStatus,
  persistedWorkflowLaunch,
  reducePersistedBackgroundTaskMessage,
} from "./session-manager-task-records.js";
import { isTerminalPrompt } from "./session-manager-turn-interruption.js";

// The task record readers moved to their own module; existing importers keep
// reaching them here.
export * from "./session-manager-task-records.js";

export class ToolTracker {
  private tools = new Map<string, NormalizedPart>();
  /** Background task id → the call that launched it; see `noteBackgroundTaskCall`. */
  private backgroundTaskCalls = new Map<string, string>();

  /**
   * Remember which call launched a background task. A report that names only
   * its task (an MCP task's, see `claude-mcp-task-results.ts`) is folded onto
   * this call's row. A later run of the same task id replaces the entry.
   */
  noteBackgroundTaskCall(taskId: string, toolUseId: string): void {
    this.backgroundTaskCalls.delete(taskId);
    this.backgroundTaskCalls.set(taskId, toolUseId);
    if (this.backgroundTaskCalls.size > MAX_TRACKED_BACKGROUND_TASK_CALLS) {
      const oldest = this.backgroundTaskCalls.keys().next().value;
      if (oldest !== undefined) this.backgroundTaskCalls.delete(oldest);
    }
  }

  /** The call that launched a background task, when this tracker saw it. */
  backgroundTaskCall(taskId: string): string | undefined {
    return this.backgroundTaskCalls.get(taskId);
  }

  /** Add or update a tool invocation */
  addTool(toolUseId: string, part: NormalizedPart, parentTaskUseId?: string): void {
    // Only add if we don't have this tool yet, or update state if we do
    const existing = this.tools.get(toolUseId);
    if (!existing) {
      this.tools.set(toolUseId, redactRemoteShellPart({ ...part, toolUseId, parentTaskUseId }));
    }
  }

  /**
   * Note the model a sub-agent ran on. Its launch call can only say what was
   * asked for, and usually asks for nothing, so its own responses are the one
   * record of what actually served it. A reload reads the same records
   * (`session-manager-subagent-rehydration.ts`).
   */
  setSubagentModel(toolUseId: string, modelId: string): void {
    const existing = this.tools.get(toolUseId);
    if (existing && existing.subagentModelId !== modelId) {
      this.tools.set(toolUseId, { ...existing, subagentModelId: modelId });
    }
  }

  /** Update a tool with its result */
  updateToolResult(
    toolUseId: string,
    result: {
      output?: string;
      error?: string;
      state: "success" | "failure";
      taskSnapshot?: TaskListSnapshot;
      /** Timestamp of the message carrying the result; see `NormalizedPart`. */
      settledAt?: string;
    },
  ): void {
    const existing = this.tools.get(toolUseId);
    if (existing) {
      this.tools.set(
        toolUseId,
        redactRemoteShellPart({
          ...existing,
          toolState: result.state,
          toolOutput: result.output,
          toolError: result.error,
          taskSnapshot: result.taskSnapshot ?? existing.taskSnapshot,
          // First result wins. A tool is only settled once, and a later edge
          // rewriting the stamp would move a card the reader has already placed.
          settledAt: existing.settledAt ?? result.settledAt,
        }),
      );
    }
  }

  /**
   * Mark a call as refused by the permission layer rather than failed by the
   * tool. Kept apart from the result, which arrives separately and carries
   * the rejection text the model read. Returns `false` for an untracked call.
   */
  recordDenial(toolUseId: string, denial: { reason?: string; source?: string }): boolean {
    const existing = this.tools.get(toolUseId);
    if (!existing) return false;
    this.tools.set(toolUseId, {
      ...existing,
      toolDenied: {
        ...(denial.reason ? { reason: denial.reason } : {}),
        ...(denial.source ? { source: denial.source } : {}),
      },
    });
    return true;
  }

  /**
   * Attach what a Bash call changed. Replaces the entry, as publishing compares
   * parts by identity. Returns `false` for an untracked call.
   */
  setCommandChanges(toolUseId: string, change: MeasuredWorkspaceChange): boolean {
    const existing = this.tools.get(toolUseId);
    if (!existing) return false;
    this.tools.set(toolUseId, { ...existing, commandChanges: change });
    return true;
  }

  /** Get all tracked tools as an array, preserving insertion order */
  getTools(): NormalizedPart[] {
    return Array.from(this.tools.values());
  }

  /** Get a specific tool by its ID */
  getTool(toolUseId: string): NormalizedPart | undefined {
    return this.tools.get(toolUseId);
  }

  /**
   * The tool's part, with `createdAt` stamped onto the entry the first time
   * one is known. Stored rather than spread per build, so every later build
   * returns the same object and publishing can still diff tools by identity.
   */
  getToolWithCreatedAt(
    toolUseId: string,
    createdAt: string | undefined,
  ): NormalizedPart | undefined {
    const existing = this.tools.get(toolUseId);
    if (!existing || !createdAt || existing.createdAt) return existing;
    const stamped = { ...existing, createdAt };
    this.tools.set(toolUseId, stamped);
    return stamped;
  }
}

/** Entry in the ordered parts sequence - a thinking block, tool reference, or text block */
export interface OrderedPartEntry {
  type: "thinking" | "tool-ref" | "text";
  /** For thinking: the thinking content. For tool-ref: the tool use ID. For text: the text content */
  value: string;
  /**
   * Streamed deltas not yet folded into `value`.
   *
   * Deltas arrive once per token, and appending each one to `value` directly
   * rebuilt the block's whole string per token — O(n²) over a large block.
   * The streaming path buffers them here and `materializeEntryValue` joins
   * them once per coalesced flush; nothing reads `value` in between.
   */
  pendingChunks?: string[];
  /** When this content block first arrived from the SDK. */
  timestamp?: string;
  /** Message UUID this part belongs to (for streaming updates) */
  messageUuid?: string;
  /** Parent Task tool use ID - used to group child tools under their parent Task */
  parentTaskUseId?: string;
  /** Position of this part within its SDK message's content array */
  blockOffset?: number;
  /** A `thinking` block that holds text written for the user (`isProgressNote`). */
  progressNote?: boolean;
}

/**
 * Whether a content block is a progress note: text Claude wrote for the user
 * between tool calls, which the API returns under the type `thinking`.
 *
 * Since Opus 5.5, Sonnet 5.5 and Fable 5 the API returns such text as a
 * summary in a `thinking` block of its own once it is longer than a sentence
 * or two. No field marks it. The API does keep it apart from the reasoning at
 * the same point and puts it last, directly before the tool call, so the
 * second of two adjacent thinking blocks in one response is the note. A lone
 * thinking block stays reasoning: nothing reliable tells the two apart.
 */
export function isProgressNote(
  previous: OrderedPartEntry | undefined,
  entry: OrderedPartEntry,
): boolean {
  return entry.type === "thinking" && previous?.type === "thinking";
}

/**
 * Mark the progress notes in one parsed record. The CLI writes each content
 * block of a response as a record of its own, so `lastBlocks` carries each
 * response's newest block from one record to the next, by API message id.
 */
export function markProgressNotes(
  lastBlocks: Map<string, OrderedPartEntry | undefined>,
  record: { type: string; message?: unknown },
  {
    orderedParts,
    contentBlockCount,
  }: Pick<ReturnType<typeof parseMessageContent>, "orderedParts" | "contentBlockCount">,
): void {
  if (record.type !== "assistant") return;
  const id = (record.message as { id?: unknown } | null | undefined)?.id;
  let previous = typeof id === "string" ? lastBlocks.get(id) : undefined;
  // A skipped SDK block (e.g. redacted thinking) can also be the first
  // or last block of a multi-block record. Only contiguous offsets pair.
  let expectedOffset = 0;
  for (const entry of orderedParts) {
    if (entry.blockOffset === expectedOffset && isProgressNote(previous, entry)) {
      entry.progressNote = true;
    }
    expectedOffset = entry.blockOffset === undefined ? -1 : entry.blockOffset + 1;
    previous = entry;
  }
  // A block with no part of its own still separates its neighbours.
  if (typeof id === "string" && contentBlockCount > 0) {
    lastBlocks.set(id, expectedOffset === contentBlockCount ? previous : undefined);
  }
}

/**
 * Check if a tool name is from an MCP server and extract server name.
 * Claude Code names MCP tools `mcp__<server>__<tool>`; older transcripts used
 * `mcp_<server>_<tool>`, which is still parsed.
 *
 * @param toolName - The tool name to parse
 * @param knownServerNames - Set of known MCP server names for accurate matching
 *                           when server names contain underscores
 */
export function parseMcpToolName(
  toolName: string,
  knownServerNames?: Set<string>,
): McpToolMetadata {
  if (!toolName.startsWith("mcp_")) {
    return { isMcpTool: false };
  }

  if (toolName.startsWith("mcp__")) {
    // `mcp__<server>__<tool>`: a server name never contains a double underscore.
    const separator = toolName.indexOf("__", 5);
    const server = separator > 5 ? toolName.slice(5, separator) : "";
    return server ? { isMcpTool: true, mcpServerName: server } : { isMcpTool: true };
  }

  // Remove the "mcp_" prefix
  const remainder = toolName.slice(4);

  // If we have known server names, find the longest matching prefix
  // This handles server names with underscores (e.g., "my_server")
  if (knownServerNames && knownServerNames.size > 0) {
    let matchedServer: string | undefined;
    let maxLength = 0;

    for (const serverName of knownServerNames) {
      // Check if remainder starts with "servername_"
      if (remainder.startsWith(serverName + "_") && serverName.length > maxLength) {
        matchedServer = serverName;
        maxLength = serverName.length;
      }
    }

    if (matchedServer) {
      return { isMcpTool: true, mcpServerName: matchedServer };
    }
  }

  // Fallback: assume server name is the first segment (no underscores in name)
  const parts = remainder.split("_");
  if (parts.length >= 2) {
    return { isMcpTool: true, mcpServerName: parts[0] };
  }

  return { isMcpTool: true };
}

/** Check if a tool name is a Task tool (subagent) */
export function isTaskToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return normalized === "task" || normalized === "agent";
}

/**
 * Derive bounded `toolDiff` metadata from a tool's raw input.
 *
 * The tool-name mapping is shared with the tmux store so the same rollout is
 * described identically whichever path produced it; only the memory budget is
 * applied here, because only the bridge retains parts for the session's life.
 */
function buildClaudeToolDiff(
  toolName: string,
  input: Record<string, unknown>,
): ToolDiffMetadata | undefined {
  const sides = toolDiffFromToolInput(toolName, input);
  return sides ? applyDiffBudget(sides) : undefined;
}

/**
 * A background task's completion report, as the CLI injects it into the root
 * agent loop.
 *
 * The `system/task_notification` frame carries only a one-line summary. The
 * report the model actually reads — a background agent's final answer — exists
 * only in this synthetic user turn, so without parsing it the model answers a
 * report the user never saw.
 */
export interface TaskNotificationReport {
  taskId?: string;
  toolUseId?: string;
  status?: string;
  summary?: string;
  result?: string;
}

const TASK_NOTIFICATION_OPEN = "<task-notification>";

/** Parse a `<task-notification>` user turn, or `undefined` for any other text. */
export function parseTaskNotification(text: string): TaskNotificationReport | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith(TASK_NOTIFICATION_OPEN)) return undefined;
  const fields = new Map<string, string>();
  let remaining = trimmed.slice(TASK_NOTIFICATION_OPEN.length).trimStart();
  // Walk envelope fields rather than searching the whole report. In particular,
  // summary and result are free text: any routing tags they quote belong to
  // their value, never to the notification's metadata.
  while (remaining.startsWith("<")) {
    const field = /^<([a-z][a-z-]*)>/.exec(remaining);
    if (!field) break;
    const name = field[1]!;
    const from = field[0].length;
    const close = `</${name}>`;
    // The terminal result may even quote its own closing tag.
    const end = name === "result" ? remaining.lastIndexOf(close) : remaining.indexOf(close, from);
    if (end < from) break;
    const value = remaining.slice(from, end).trim();
    if (value && !fields.has(name)) fields.set(name, value);
    if (name === "result") break;
    remaining = remaining.slice(end + close.length).trimStart();
  }
  return {
    taskId: fields.get("task-id"),
    toolUseId: fields.get("tool-use-id"),
    status: fields.get("status"),
    summary: fields.get("summary"),
    result: fields.get("result"),
  };
}

/**
 * Markers the CLI writes into the rollout as a user text block when a turn is
 * interrupted. They are not something the user typed, so they render as an
 * interruption row rather than a user bubble.
 */
const INTERRUPT_MARKERS = new Set([
  "[Request interrupted by user]",
  "[Request interrupted by user for tool use]",
]);

export function isInterruptMarker(text: unknown): boolean {
  return typeof text === "string" && INTERRUPT_MARKERS.has(text.trim());
}

/** Content of the transcript row that stands for an interrupted turn. */
export const INTERRUPTED_NOTICE_TEXT = "Interrupted by user";

/**
 * The status row for an interruption, shared by the live and replay paths.
 * `interruption` is the `Interrupt` hook's cause; without one the row says
 * the user stopped it, which is what the CLI's marker says.
 */
export function interruptedNoticePart(
  createdAt: string,
  interruption: ClaudeInterruption = DEFAULT_CLAUDE_INTERRUPTION,
): NormalizedPart {
  return {
    type: "status",
    content: interruptionNoticeText(interruption),
    severity: "info",
    createdAt,
    interruption: { ...interruption },
  };
}

/** Whether `message` is an interruption row, including one written before `interruption` existed. */
function isInterruptionRow(message: NormalizedMessage | undefined): message is NormalizedMessage {
  const part = message?.parts[0];
  return (
    message?.role === "system" &&
    message.parts.length === 1 &&
    part?.type === "status" &&
    (part.interruption !== undefined || part.content === INTERRUPTED_NOTICE_TEXT)
  );
}

/** Live interruption rows still on the default cause, by when they were written. */
const defaultedInterruptionRows = new WeakMap<NormalizedMessage, number>();

function applyInterruptionCause(message: NormalizedMessage, cause: ClaudeInterruption): void {
  const part = message.parts[0]!;
  part.interruption = { ...cause };
  part.content = interruptionNoticeText(cause);
  message.content = part.content;
}

function takePendingInterruptCause(session: SessionState): ClaudeInterruption | undefined {
  const pending = session.pendingInterruptCause;
  session.pendingInterruptCause = undefined;
  return pending && Date.now() - pending.at <= INTERRUPT_CAUSE_PAIRING_MS
    ? pending.cause
    : undefined;
}

/**
 * Record what the CLI's `Interrupt` hook said about the latest interruption.
 *
 * The hook and the interruption row arrive in either order. A row already at
 * the transcript tail on its default cause takes this one now; otherwise the
 * cause waits for the row `appendInterruptedNotice` writes next, for at most
 * `INTERRUPT_CAUSE_PAIRING_MS`.
 */
export function recordInterruptCause(
  session: SessionState,
  sessionId: string,
  cause: ClaudeInterruption,
): void {
  const last = session.messages.at(-1);
  const writtenAt = last ? defaultedInterruptionRows.get(last) : undefined;
  if (
    isInterruptionRow(last) &&
    writtenAt !== undefined &&
    Date.now() - writtenAt <= INTERRUPT_CAUSE_PAIRING_MS
  ) {
    defaultedInterruptionRows.delete(last);
    applyInterruptionCause(last, cause);
    markTranscriptChanged(session);
    eventEmitter.emit({ type: "message.updated", sessionId, data: { message: last } });
    return;
  }
  session.pendingInterruptCause = { cause, at: Date.now() };
}

/**
 * Whether a user turn is the server's notice of an event outside the session
 * (`origin: { kind: "task-notification", subkind: "external-event" }`, Agent
 * SDK 0.3.335). It is stamped only from server-asserted provenance, so it
 * reaches a hosted session, not a local one; handled wherever it appears.
 */
export function isExternalEventDelivery(origin: unknown): boolean {
  if (!origin || typeof origin !== "object") return false;
  const { kind, subkind } = origin as { kind?: unknown; subkind?: unknown };
  return kind === "task-notification" && subkind === "external-event";
}

/** Longest stretch of an external event's text a status row shows. */
export const MAX_EXTERNAL_EVENT_NOTICE_CHARS = 500;

/**
 * The status row for an `external-event` delivery: a provider notice, never a
 * user bubble. The text can quote a third party, so it is shown as a bounded
 * quotation after a fixed label and read for nothing else.
 */
export function externalEventNoticePart(content: unknown, createdAt: string): NormalizedPart {
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter((block) => block?.type === "text" && typeof block.text === "string")
            .map((block) => block.text as string)
            .join("\n")
        : "";
  const flat = text.replace(/\s+/g, " ").trim();
  const quoted =
    flat.length > MAX_EXTERNAL_EVENT_NOTICE_CHARS
      ? `${flat.slice(0, MAX_EXTERNAL_EVENT_NOTICE_CHARS - 1)}…`
      : flat;
  return {
    type: "status",
    severity: "info",
    content: quoted ? `External event: ${quoted}` : "External event",
    createdAt,
  };
}

/** Bound provider text copied into a transcript status row. */
export function boundedNoticeText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > 2_000 ? `${text.slice(0, 1_999)}…` : text;
}

/** Name recalled memories without exposing their bodies. */
export function memoryRecallPart(
  mode: unknown,
  memories: ReadonlyArray<unknown>,
  createdAt = new Date().toISOString(),
): NormalizedPart {
  const names = memories.slice(0, 8).map((memory) => {
    if (!memory || typeof memory !== "object") return "memory";
    const path = (memory as { path?: unknown }).path;
    if (typeof path !== "string") return "memory";
    if (path.startsWith("<synthesis:")) return "synthesized summary";
    return path.split(/[\\/]/).filter(Boolean).at(-1) ?? "memory";
  });
  const remainder = memories.length - names.length;
  const listed = remainder > 0 ? `${names.join(", ")} and ${remainder} more` : names.join(", ");
  return {
    type: "status",
    severity: "info",
    content:
      mode === "synthesize"
        ? "Recalled from memory (synthesized summary)"
        : `Recalled from memory: ${listed}`,
    createdAt,
  };
}

/** Rebuild status rows written by system frames when loading a rollout. */
function persistedSystemNoticePart(
  raw: Record<string, unknown>,
  createdAt: string,
): NormalizedPart | undefined {
  if (raw.subtype === "status" && raw.compact_result === "failed") {
    const reason = boundedNoticeText(raw.compact_error);
    return {
      type: "status",
      severity: "warning",
      content: reason ? `Compaction failed: ${reason}` : "Compaction failed",
      createdAt,
    };
  }
  if (raw.subtype === "informational") {
    const content = boundedNoticeText(raw.content);
    if (
      !content ||
      (raw.prevent_continuation !== true && raw.level !== "warning" && raw.level !== "suggestion")
    )
      return undefined;
    return {
      type: "status",
      severity: raw.prevent_continuation === true || raw.level === "warning" ? "warning" : "info",
      content,
      createdAt,
    };
  }
  if (raw.subtype === "memory_recall" && Array.isArray(raw.memories) && raw.memories.length > 0) {
    return memoryRecallPart(raw.mode, raw.memories, createdAt);
  }
  return undefined;
}

/**
 * Append the interruption row to a live transcript and publish it.
 *
 * Idempotent against the transcript tail: a user stop aborts the turn *and*
 * the CLI may echo its own interruption marker, and one interruption is one
 * row. The rollout keeps the marker, so a reload rebuilds this same row.
 */
function settleInterruptedTools(
  messages: readonly NormalizedMessage[],
  onChanged?: (message: NormalizedMessage) => void,
): void {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") break;
    let changed = false;
    for (const part of message.parts) {
      if (part.type !== "tool-invocation" || part.toolState !== "pending") continue;
      part.toolState = "failure";
      part.toolError = INTERRUPTED_NOTICE_TEXT;
      changed = true;
    }
    if (changed) onChanged?.(message);
  }
}

export function appendInterruptedNotice(session: SessionState, sessionId: string): void {
  const last = session.messages.at(-1);
  if (isInterruptionRow(last)) {
    // One interruption, one row: a cause that arrived first completes it.
    const cause = defaultedInterruptionRows.has(last)
      ? takePendingInterruptCause(session)
      : undefined;
    if (cause) {
      defaultedInterruptionRows.delete(last);
      applyInterruptionCause(last, cause);
      markTranscriptChanged(session);
      eventEmitter.emit({ type: "message.updated", sessionId, data: { message: last } });
    }
    return;
  }
  settleInterruptedTools(session.messages, (message) => {
    markTranscriptChanged(session);
    eventEmitter.emit({ type: "message.updated", sessionId, data: { message } });
  });
  const createdAt = new Date().toISOString();
  const cause = takePendingInterruptCause(session);
  const part = interruptedNoticePart(createdAt, cause);
  const message: NormalizedMessage = {
    id: generateMessageId(),
    role: "system",
    content: part.content,
    parts: [part],
    createdAt,
  };
  if (!cause) defaultedInterruptionRows.set(message, Date.now());
  session.messages.push(message);
  markTranscriptChanged(session);
  eventEmitter.emit({ type: "message.updated", sessionId, data: { message } });
}

/** Transcript row for a subagent the CLI stopped, named when its task is known. */
export function subagentInterruptedNoticeText(description?: string): string {
  const name = boundedNoticeText(description);
  return name ? `Subagent stopped: ${name}` : "A subagent was stopped";
}

const subagentNoticeSources = new WeakMap<NormalizedMessage, string>();

/**
 * Append the row for a stopped subagent. Repeated markers for the same task
 * collapse at the transcript tail, but distinct tasks keep distinct rows.
 *
 * Kept apart from that row on purpose: the CLI writes its interruption marker
 * into a subagent's sidechain whenever it stops the agent, including when it
 * winds down background work on its own, so relaying it as "Interrupted by
 * user" told the user they had stopped a conversation they never touched.
 */
export function appendSubagentInterruptedNotice(
  session: SessionState,
  sessionId: string,
  description?: string,
  sourceToolUseId?: string,
): void {
  const content = subagentInterruptedNoticeText(description);
  const last = session.messages.at(-1);
  if (
    last?.role === "system" &&
    last.parts.length === 1 &&
    last.parts[0]?.type === "status" &&
    last.parts[0].content === content &&
    sourceToolUseId !== undefined &&
    subagentNoticeSources.get(last) === sourceToolUseId
  ) {
    return;
  }
  const createdAt = new Date().toISOString();
  const part: NormalizedPart = { type: "status", content, severity: "info", createdAt };
  const message: NormalizedMessage = {
    id: generateMessageId(),
    role: "system",
    content,
    parts: [part],
    createdAt,
  };
  if (sourceToolUseId) subagentNoticeSources.set(message, sourceToolUseId);
  session.messages.push(message);
  markTranscriptChanged(session);
  eventEmitter.emit({ type: "message.updated", sessionId, data: { message } });
}

/**
 * Whether a `result` answers some input other than the prompt that opened
 * this turn.
 *
 * A resumed CLI can finish a turn it started itself — the answer to a
 * replayed background-task notification — before it reaches the prompt it
 * was just sent. Taking that result as this turn's own closed the CLI's input
 * while the real turn was only starting, and a print-mode CLI whose input is
 * closed stops its background agents a fixed interval after going idle.
 *
 * The prompt carries a client uuid, which every result for it echoes —
 * including one for a batch or a meta turn it was folded into. A producer that
 * numbers its results (`result_index`) is new enough to do that, so from one,
 * a successful result that does not name the prompt answers other input:
 * another send, or a turn the CLI started itself, which names none. Errors
 * without a uuid can be session-scoped startup failures and must be surfaced.
 * An older producer is trusted as before, whatever uuid it reports. A steer
 * pushed into this turn is this turn's input too, so naming one is not other
 * input.
 */
export function resultAnswersOtherInput(
  result: ResultInputFields,
  promptUuid: string,
  steerUuids: ReadonlySet<string> = new Set(),
): boolean {
  if (result.subtype !== "success" || result.is_error === true) return false;
  const uuids = resultInputUuids(result);
  if (uuids.includes(promptUuid) || uuids.some((uuid) => steerUuids.has(uuid))) return false;
  return Number.isSafeInteger(result.result_index);
}

// The SDK caps consumed UUIDs at 64, including the original prompt.
export const MAX_RESULT_INPUT_UUIDS = 64;

/**
 * Whether a `result` closes input that a steer has since overtaken, and so
 * is not the end of the turn. Forgets every steer the result names.
 *
 * A steer waits for the current step. When the model was already on its last
 * response there is no further request to put it in, so the CLI reports a
 * result for the input it answered, then runs the steer and reports that one's
 * own. "Interrupt and send" gets there by stopping the step: that result is
 * `error_during_execution`, and taking it as this turn's failure tore the CLI
 * down with the steer unanswered. The turn is over only once every steer
 * pushed into it has been named, or the provider explicitly reports a drained
 * queue on the result naming the latest steer. A result naming no input cannot be
 * attributed, and is handled as before.
 */
export function resultSupersededBySteer(
  result: ResultInputFields,
  unansweredSteerUuids: Set<string>,
  latestSteerUuid?: string,
): boolean {
  if (unansweredSteerUuids.size === 0) return false;
  const uuids = resultInputUuids(result);
  if (uuids.length === 0) return false;
  for (const uuid of uuids) unansweredSteerUuids.delete(uuid);
  // A queue snapshot alone may precede delivery of a steer held in our input
  // iterator. Naming the latest accepted steer proves that delivery reached
  // the provider; FIFO delivery plus an explicit drain retires omitted UUIDs.
  if (result.queued_turn_count === 0 && latestSteerUuid && uuids.includes(latestSteerUuid)) {
    unansweredSteerUuids.clear();
  }
  return unansweredSteerUuids.size > 0;
}

type ResultInputFields = {
  user_message_uuid?: unknown;
  user_message_uuids?: unknown;
  result_index?: unknown;
  queued_turn_count?: unknown;
  subtype?: unknown;
  is_error?: unknown;
};

/** The client uuids of the user messages a `result` answers. */
export function resultInputUuids(result: ResultInputFields): string[] {
  const uuids = Array.isArray(result.user_message_uuids)
    ? result.user_message_uuids
    : typeof result.user_message_uuid === "string"
      ? [result.user_message_uuid]
      : [];
  return uuids.filter((uuid): uuid is string => typeof uuid === "string" && uuid.length > 0);
}

/**
 * Re-publish finished tool rows whose tracked state changed after the message
 * holding them stopped being one the turn rebuilds.
 *
 * Messages in `published` are skipped: the caller has just rebuilt and
 * published them. Each other message is republished whole, the same way a
 * settled retry row is.
 */
export function refreshSettledToolRows(
  session: SessionState,
  sessionId: string,
  toolTracker: ToolTracker,
  toolUseIds: readonly string[],
  published: ReadonlySet<NormalizedMessage> | null | undefined,
): void {
  if (toolUseIds.length === 0) return;
  const pending = new Set(toolUseIds);
  for (let index = session.messages.length - 1; index >= 0 && pending.size > 0; index -= 1) {
    const message = session.messages[index]!;
    let changed = false;
    const parts = message.parts.map((part) => {
      if (part.type !== "tool-invocation" || !part.toolUseId || !pending.has(part.toolUseId)) {
        return part;
      }
      pending.delete(part.toolUseId);
      if (published?.has(message)) return part;
      const tracked = toolTracker.getToolWithCreatedAt(part.toolUseId, part.createdAt);
      if (!tracked || tracked === part) return part;
      changed = true;
      return tracked;
    });
    if (changed) {
      message.parts = parts;
      markTranscriptChanged(session);
      eventEmitter.emit({ type: "message.updated", sessionId, data: { message } });
    }
  }
}

/** Bound on a task report shown as a row of its own rather than on a tool row. */
const MAX_TASK_NOTICE_LENGTH = 4_000;

/**
 * The status row for a task report with no tool row to attach to (a task the
 * CLI started itself, or one whose launching call is outside this transcript).
 */
export function taskNotificationNoticePart(
  report: TaskNotificationReport,
  createdAt: string,
): NormalizedPart {
  const text =
    report.result ??
    report.summary ??
    (report.status ? `Background task ${report.status}` : "Background task finished");
  return {
    type: "status",
    content:
      text.length > MAX_TASK_NOTICE_LENGTH ? `${text.slice(0, MAX_TASK_NOTICE_LENGTH - 1)}…` : text,
    severity: report.status === "failed" ? "error" : "info",
    createdAt,
  };
}

/**
 * Fold a task report onto the tool call that launched the task.
 *
 * The launching call settled long ago with a placeholder ("launched in the
 * background"), so the report replaces that output: it is the call's real
 * result. A report without a `<tool-use-id>` (an MCP task's) is matched to its
 * call through the task id the tracker saw launched. Returns the call the
 * report settled, or `undefined` when there is no tracked call to attach it
 * to, and the caller shows the report as a row of its own instead.
 */
function applyTaskNotificationToTool(
  report: TaskNotificationReport,
  toolTracker: ToolTracker | undefined,
  settledAt: string | undefined,
): string | undefined {
  if (!toolTracker) return undefined;
  const toolUseId =
    report.toolUseId ?? (report.taskId ? toolTracker.backgroundTaskCall(report.taskId) : undefined);
  if (!toolUseId || !toolTracker.getTool(toolUseId)) return undefined;
  const text = report.result ?? report.summary;
  if (!text) return toolUseId;
  const failed = report.status === "failed";
  toolTracker.updateToolResult(toolUseId, {
    ...applyToolResultBudget({
      output: failed ? undefined : text,
      error: failed ? text : undefined,
    }),
    state: failed ? "failure" : "success",
    settledAt,
  });
  return toolUseId;
}

/**
 * Parse SDK message content, extracting text/thinking parts, registering tools,
 * and tracking the order of non-text parts for chronological display.
 * Also tracks parent Task relationships for proper tool grouping.
 *
 * @param message - The SDK message to parse
 * @param toolTracker - Tool tracker for managing tool invocations
 * @param mcpServerNames - Set of known MCP server names for accurate tool parsing
 * @param activeTaskIds - Set of currently active (pending) Task IDs for parent tracking
 * @param taskRegistry - Session task list state, stamped onto Task tool results
 * @param timestampFallback - Clock to use when the record omitted its optional timestamp
 * @param recordUnknownBlock - Told the type of any content block no branch consumes
 */
export function parseMessageContent(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  message: any,
  toolTracker?: ToolTracker,
  mcpServerNames?: Set<string>,
  activeTaskIds?: Set<string>,
  taskRegistry?: Pick<TaskRegistry, "apply">,
  timestampFallback?: string,
  recordUnknownBlock?: (blockType: string) => void,
): {
  content: string;
  thinkingParts: NormalizedPart[];
  /** Ordered sequence of thinking blocks and tool references as they appeared */
  orderedParts: OrderedPartEntry[];
  /** IDs of Task tools seen in this message (to add to active tasks) */
  newTaskIds: string[];
  /** IDs of Task tools that completed in this message (to remove from active tasks) */
  completedTaskIds: string[];
  /** Number of content blocks in this message (including ones that produced no part) */
  contentBlockCount: number;
  /**
   * Task reports in this user turn that had no tracked call to attach to.
   * Reports that did attach have already updated their tool row.
   */
  unattachedTaskNotifications: TaskNotificationReport[];
  /** Tool calls whose row a task report in this user turn just updated. */
  attachedTaskToolUseIds: string[];
  /** This user turn is the CLI's record of an interruption, not user input. */
  interrupted: boolean;
  /**
   * A subagent's own interruption record. The CLI writes the same marker into
   * a subagent's sidechain when it stops that agent — at process teardown, for
   * instance — and that says nothing about the main conversation.
   */
  subagentInterrupted: boolean;
  /**
   * The status row a server-stamped `external-event` delivery stands for
   * (`externalEventNoticePart`). Such a turn is the server's notice of an
   * event outside the session and can quote a third party, so none of its
   * text is user input, a task report or an interruption marker.
   */
  externalEvent?: NormalizedPart;
} {
  const thinkingParts: NormalizedPart[] = [];
  const orderedParts: OrderedPartEntry[] = [];
  const newTaskIds: string[] = [];
  const completedTaskIds: string[] = [];
  const unattachedTaskNotifications: TaskNotificationReport[] = [];
  const attachedTaskToolUseIds: string[] = [];
  const acceptTaskNotification = (report: TaskNotificationReport) => {
    const settled = applyTaskNotificationToTool(report, toolTracker, recordTimestamp);
    if (settled) {
      attachedTaskToolUseIds.push(settled);
    } else {
      unattachedTaskNotifications.push(report);
    }
  };
  let interrupted = false;
  let subagentInterrupted = false;
  let textContent = "";

  const messageUuid = typeof message.uuid === "string" ? message.uuid : undefined;
  const providerTimestamp =
    typeof message.timestamp === "string" && Number.isFinite(Date.parse(message.timestamp))
      ? message.timestamp
      : undefined;
  const recordTimestamp =
    providerTimestamp ??
    (timestampFallback && Number.isFinite(Date.parse(timestampFallback))
      ? timestampFallback
      : undefined);
  const explicitParentTaskUseId =
    typeof message.parent_tool_use_id === "string" && message.parent_tool_use_id.length > 0
      ? message.parent_tool_use_id
      : undefined;
  if (explicitParentTaskUseId && message.type === "assistant") {
    const subagentModelId = normalizeBackendModelId(message.message?.model);
    if (subagentModelId) toolTracker?.setSubagentModel(explicitParentTaskUseId, subagentModelId);
  }

  const isUserRecord = message.type === "user";
  const rawContent = message.message?.content;
  if (isUserRecord && isExternalEventDelivery(message.origin)) {
    return {
      content: "",
      thinkingParts,
      orderedParts,
      newTaskIds,
      completedTaskIds,
      contentBlockCount: Array.isArray(rawContent) ? rawContent.length : 0,
      unattachedTaskNotifications,
      attachedTaskToolUseIds,
      interrupted,
      subagentInterrupted,
      externalEvent: externalEventNoticePart(
        rawContent,
        recordTimestamp ?? new Date().toISOString(),
      ),
    };
  }
  // A synthetic user turn (a task report) carries a bare string. Only that
  // shape is read from a string: the other string-content user records are
  // CLI metadata, which the transcript has never shown. Iterating the string
  // itself, as this loop once did, walked it one character at a time.
  if (typeof rawContent === "string") {
    const report = isUserRecord ? parseTaskNotification(rawContent) : undefined;
    if (report) acceptTaskNotification(report);
    return {
      content: "",
      thinkingParts,
      orderedParts,
      newTaskIds,
      completedTaskIds,
      contentBlockCount: 0,
      unattachedTaskNotifications,
      attachedTaskToolUseIds,
      interrupted,
      subagentInterrupted,
    };
  }
  // Handle message.message.content array (from Anthropic SDK format)
  const contentBlocks: any[] = Array.isArray(rawContent) ? rawContent : [];

  // The CLI writes camel case in the rollout and the SDK sends snake case.
  // Only one result per message can safely own these unkeyed flags.
  const search = isUserRecord ? (message.tool_use_result ?? message.toolUseResult) : undefined;
  const partialSearchId = search?.timedOut === true ? exclusiveToolResultId(message) : undefined;

  // Track the most recent Task tool use ID within this message
  // This is used for the positional heuristic: tools following a Task belong to it
  let currentTaskUseId: string | undefined;

  for (let blockOffset = 0; blockOffset < contentBlocks.length; blockOffset += 1) {
    const block = contentBlocks[blockOffset];
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && isUserRecord) {
      const report = parseTaskNotification(block.text ?? "");
      if (report) {
        acceptTaskNotification(report);
        continue;
      }
      if (isInterruptMarker(block.text)) {
        if (isRootAssistantRecord(message.parent_tool_use_id, message.isSidechain)) {
          interrupted = true;
        } else {
          subagentInterrupted = true;
        }
        continue;
      }
    }
    if (block.type === "text") {
      textContent += block.text || "";
      // Track text in ordered parts so it maintains position relative to thinking/tools
      orderedParts.push({
        type: "text",
        value: block.text || "",
        ...(recordTimestamp ? { timestamp: recordTimestamp } : {}),
        messageUuid,
        parentTaskUseId: explicitParentTaskUseId,
        blockOffset,
      });
    } else if (block.type === "thinking") {
      const thinkingContent = typeof block.thinking === "string" ? block.thinking : "";
      thinkingParts.push({
        type: "thinking",
        content: thinkingContent,
        parentTaskUseId: explicitParentTaskUseId,
      });
      // Track order: add thinking entry
      orderedParts.push({
        type: "thinking",
        value: thinkingContent,
        ...(recordTimestamp ? { timestamp: recordTimestamp } : {}),
        messageUuid,
        parentTaskUseId: explicitParentTaskUseId,
        blockOffset,
      });
    } else if (block.type === "tool_use" && toolTracker) {
      const toolName = block.name || "Unknown tool";
      const isTask = isTaskToolName(toolName);

      const toolDiff =
        block.input && typeof block.input === "object" && !Array.isArray(block.input)
          ? buildClaudeToolDiff(toolName, block.input as Record<string, unknown>)
          : undefined;

      // Check if this is an MCP tool
      const { isMcpTool, mcpServerName } = parseMcpToolName(toolName, mcpServerNames);

      // Determine parent Task ID:
      // - Task tools have no parent (they ARE the parent)
      // - Other tools belong to the most recent Task in this message
      // - If no Task in this message, check activeTaskIds for a single active Task
      let parentTaskUseId: string | undefined;
      if (!isTask) {
        if (explicitParentTaskUseId) {
          parentTaskUseId = explicitParentTaskUseId;
        } else if (currentTaskUseId) {
          // Use the most recent Task from this message
          parentTaskUseId = currentTaskUseId;
        } else if (activeTaskIds && activeTaskIds.size === 1) {
          // Only one active Task globally - use it
          parentTaskUseId = Array.from(activeTaskIds)[0];
        }
        // If multiple active Tasks and none in this message, we can't determine parent.
        // In this case, parentTaskUseId remains undefined and the tool will render as
        // standalone in the frontend (positional fallback only works within a single message)
      }

      // Register tool with tracker
      if (typeof block.id === "string" && block.id.length > 0) {
        toolTracker.addTool(
          block.id,
          {
            type: "tool-invocation",
            content: toolName,
            toolName,
            toolArgs: block.input,
            toolState: "pending",
            toolDiff,
            toolUseId: block.id,
            // MCP tool metadata
            isMcpTool,
            mcpServerName,
          },
          parentTaskUseId,
        );

        // Track order: add tool reference with parent info
        orderedParts.push({
          type: "tool-ref",
          value: block.id,
          ...(recordTimestamp ? { timestamp: recordTimestamp } : {}),
          messageUuid,
          parentTaskUseId,
          blockOffset,
        });

        // If this is a Task tool, update tracking
        if (isTask) {
          currentTaskUseId = block.id;
          newTaskIds.push(block.id);
        }
      }
    } else if (block.type === "tool_result" && toolTracker) {
      // Update tool tracker with result
      if (typeof block.tool_use_id === "string" && block.tool_use_id.length > 0) {
        const resultContent =
          typeof block.content === "string" ? block.content : JSON.stringify(block.content);

        // Replay successful task tool calls into the session task list so this
        // part can carry the resulting list state. A failed call changed
        // nothing, so it must not mutate the registry, and a call whose output
        // the registry cannot parse yields no snapshot at all — the renderer
        // then shows the raw call instead of a list nothing vouches for.
        const pendingTool = toolTracker.getTool(block.tool_use_id);
        const partialSearchError =
          partialSearchId === block.tool_use_id &&
          !pendingTool?.isMcpTool &&
          (pendingTool?.toolName === "Grep" || pendingTool?.toolName === "Glob")
            ? search.stoppedByMessage === true
              ? "A new message interrupted the search. Results may be incomplete."
              : "The search timed out. Results may be incomplete."
            : undefined;
        const taskSnapshot =
          block.is_error || !isTaskListTool(pendingTool?.toolName)
            ? undefined
            : taskRegistry?.apply(pendingTool?.toolName, pendingTool?.toolArgs, resultContent);

        // The task registry above parses the *full* result; only what the
        // session goes on to retain is capped.
        toolTracker.updateToolResult(block.tool_use_id, {
          ...applyToolResultBudget({
            output: block.is_error ? undefined : resultContent,
            error: block.is_error ? resultContent : partialSearchError,
          }),
          state: block.is_error || partialSearchError ? "failure" : "success",
          taskSnapshot,
          // Prefer the record's own clock. Older emitters have none, so the
          // caller supplies one clock for this record and reuses it for the
          // transcript row; that preserves the settle position on replay.
          settledAt: recordTimestamp,
        });

        // An MCP call the CLI moved to the background answers with a
        // placeholder; its real result arrives in a report that names only
        // the task, so remember which call that task belongs to.
        const mcpTaskId =
          pendingTool?.isMcpTool && !block.is_error
            ? mcpTaskIdFromPlaceholder(block.content)
            : undefined;
        if (mcpTaskId) toolTracker.noteBackgroundTaskCall(mcpTaskId, block.tool_use_id);

        // Check if this is a Task tool completing
        const tool = toolTracker.getTool(block.tool_use_id);
        if (tool && isTaskToolName(tool.toolName || "")) {
          completedTaskIds.push(block.tool_use_id);
        }
      }
    } else if (!RECOGNIZED_UNRENDERED_BLOCK_TYPES.has(block.type)) {
      // Names only, like every other drift record: a block body is model
      // output or file content.
      recordUnknownBlock?.(typeof block.type === "string" ? block.type : "(untyped)");
    }
  }

  return {
    content: textContent,
    thinkingParts,
    orderedParts,
    newTaskIds,
    completedTaskIds,
    contentBlockCount: contentBlocks.length,
    unattachedTaskNotifications,
    attachedTaskToolUseIds,
    interrupted,
    subagentInterrupted,
  };
}

/**
 * Block types this parser knows and deliberately produces no part for. A live
 * user turn's images are rendered from the bridge's own copy of the prompt (a
 * replayed one's by `persistedUserImageParts`), and redacted thinking has no
 * readable content. Anything outside these and the branches above is counted
 * as drift rather than skipped silently.
 */
const RECOGNIZED_UNRENDERED_BLOCK_TYPES = new Set<unknown>([
  "tool_use",
  "tool_result",
  "image",
  "document",
  "redacted_thinking",
]);

/**
 * The images a user attached to a root prompt, rebuilt from the provider's
 * own transcript.
 *
 * The live row names each image by the staged file it was read from, and the
 * prompt the CLI persisted carries none of those names: the image went to the
 * model as an inline block instead. That block is the only copy that outlives
 * the bridge process, so a replayed prompt shows it as an attachment image
 * with the bytes inline. The backend projection moves them behind a deferred
 * reference, so they never travel with the live window.
 *
 * Only a root prompt the user wrote: a subagent's prompt is the parent's, and a
 * record carrying tool results holds the tool's images inside those results.
 */
export function persistedUserImageParts(record: {
  type: string;
  message: unknown;
  parent_tool_use_id: string | null;
  isSidechain?: boolean;
}): NormalizedPart[] {
  if (
    record.type !== "user" ||
    !isRootAssistantRecord(record.parent_tool_use_id, record.isSidechain)
  )
    return [];
  const content = (record.message as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return [];
  if (content.some((block) => block?.type === "tool_result")) return [];
  const parts: NormalizedPart[] = [];
  for (const block of content) {
    if (block?.type !== "image") continue;
    const source = block.source as { type?: unknown; media_type?: unknown; data?: unknown };
    if (
      source?.type !== "base64" ||
      typeof source.media_type !== "string" ||
      typeof source.data !== "string"
    ) {
      continue;
    }
    const parsed = parseBase64ImageData(`data:${source.media_type};base64,${source.data}`);
    if (!parsed?.mediaType) continue;
    const mediaType = parsed.mediaType;
    // The original name is not in the transcript; this one is only a caption.
    const extension = mediaType === "image/jpeg" ? "jpg" : mediaType.slice("image/".length);
    parts.push({
      type: "image",
      content: `image-${parts.length + 1}.${extension}`,
      fileUrl: `data:${mediaType};base64,${parsed.data}`,
      imageSource: "attachment",
    });
  }
  return parts;
}

/**
 * Build message parts from ordered sequence.
 * Maintains chronological order of all parts (thinking, tools, and text).
 */
export function buildMessageParts(
  orderedParts: OrderedPartEntry[],
  toolTracker: ToolTracker,
): NormalizedPart[] {
  const result: NormalizedPart[] = [];

  for (const entry of orderedParts) {
    if (entry.type === "thinking" && entry.progressNote && entry.value.trim()) {
      // Written for the user, so it reads as the text it was before the API
      // relabelled it, marked as the summary it now is.
      result.push({
        type: "text",
        content: entry.value.trim(),
        summarized: true,
        createdAt: entry.timestamp,
        sourcePartId: entry.messageUuid,
        parentTaskUseId: entry.parentTaskUseId,
      });
    } else if (entry.type === "thinking") {
      result.push({
        type: "thinking",
        content: entry.value,
        createdAt: entry.timestamp,
        sourcePartId: entry.messageUuid,
        parentTaskUseId: entry.parentTaskUseId,
      });
    } else if (entry.type === "tool-ref") {
      const tool = toolTracker.getToolWithCreatedAt(entry.value, entry.timestamp);
      if (tool) result.push(tool);
    } else if (entry.type === "text") {
      result.push({
        type: "text",
        content: entry.value,
        createdAt: entry.timestamp,
        sourcePartId: entry.messageUuid,
        parentTaskUseId: entry.parentTaskUseId,
      });
    }
  }

  return result;
}

export interface BackgroundTaskLaunch {
  id: string;
  toolUseId?: string;
  description?: string;
  /** Agent type, when the launch is a subagent's `SubagentStart` hook. */
  subagentType?: string;
}

export const PROVISIONAL_BACKGROUND_TASK_PREFIX = "pending-bash:";
export const MAX_BACKGROUND_TASK_CANDIDATES = 128;

export function provisionalBackgroundTaskId(toolUseId: string): string {
  return `${PROVISIONAL_BACKGROUND_TASK_PREFIX}${toolUseId}`;
}

export const BACKGROUND_TASK_LABEL_BODY =
  "(?:Command running in background with ID:" +
  "|Command was manually backgrounded by user with ID:" +
  "|Command [^\\r\\n]{0,160}\\btimeout and was moved to the background \\(ID:" +
  "|Background task ID:)\\s*([A-Za-z0-9_-]+)";
/** Anchored to a line start; used only once provider-authored intent exists. */
export const LINE_LEADING_BACKGROUND_TASK_LABEL = new RegExp(
  `(?:^|\\n)[ \\t]*${BACKGROUND_TASK_LABEL_BODY}`,
  "i",
);
/** Anchored to the start of the whole result; used to *establish* intent. */
export const EXCLUSIVE_BACKGROUND_TASK_LABEL = new RegExp(`^${BACKGROUND_TASK_LABEL_BODY}`, "i");

export function backgroundTaskResultText(content: unknown): string {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter(
            (block): block is { type: "text"; text: string } =>
              block !== null &&
              typeof block === "object" &&
              (block as { type?: unknown }).type === "text" &&
              typeof (block as { text?: unknown }).text === "string",
          )
          .map((block) => block.text)
          .join("\n")
      : "";
}

export function backgroundTaskIdFromToolResultContent(content: unknown): string | undefined {
  const match = backgroundTaskResultText(content).match(LINE_LEADING_BACKGROUND_TASK_LABEL);
  return persistedTaskIdentifier(match?.[1]);
}

/**
 * The provider's backgrounding notice, and nothing else.
 *
 * A Bash `tool_result` is the command's own stdout whenever the command ran in
 * the foreground, so treating a label found *anywhere* in it as evidence lets
 * ordinary output (`cat` of a file, a build log, a help text) mint a background
 * task that no provider lifecycle frame will ever settle — which pins the CLI
 * process and the session's transcript for the lifetime of the bridge. When a
 * command really is backgrounded the notice replaces the output entirely
 * ("Output is being written."), so requiring it to be the complete, single-line
 * result is both the provider's actual shape and the only boundary available
 * once `tool_use_result` is missing.
 *
 * A command whose entire output is exactly this label can still spoof one task.
 * That residue is accepted: it needs a deliberate `echo`, not incidental output,
 * and the resulting task is visible and stoppable from the session UI.
 */
export function exclusiveBackgroundTaskLabelId(content: unknown): string | undefined {
  const text = backgroundTaskResultText(content).trim();
  if (text.length === 0 || /[\r\n]/.test(text)) return undefined;
  return persistedTaskIdentifier(text.match(EXCLUSIVE_BACKGROUND_TASK_LABEL)?.[1]);
}

export interface CorrelatedBashToolResult {
  toolUseId: string;
  content?: unknown;
  failed: boolean;
}

export function correlatedBashToolResults(
  message: SDKUserMessage,
  toolTracker: ToolTracker,
): CorrelatedBashToolResult[] {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const results: CorrelatedBashToolResult[] = [];
  for (const block of content) {
    if (
      !block ||
      typeof block !== "object" ||
      (block as { type?: unknown }).type !== "tool_result"
    ) {
      continue;
    }
    const result = block as {
      tool_use_id?: unknown;
      content?: unknown;
      is_error?: unknown;
    };
    const toolUseId = persistedTaskIdentifier(result.tool_use_id);
    if (!toolUseId || toolTracker.getTool(toolUseId)?.toolName !== "Bash") continue;
    results.push({
      toolUseId,
      content: result.content,
      failed: result.is_error === true,
    });
  }
  return results;
}

/**
 * The id of the single successful `tool_result` that `tool_use_result` can describe.
 *
 * `tool_use_result` is one flat object per message and never names the block it
 * belongs to, so it may only be read when the message carries exactly one
 * tool result. Correlation is a security boundary here: MCP and dynamic tools
 * may return arbitrary objects whose field names collide with the built-in
 * Bash result. A failed or malformed block disqualifies the whole message
 * rather than being skipped, which would silently promote some other block.
 */
function exclusiveToolResultId(message: SDKUserMessage): string | undefined {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  const toolUseIds: string[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "tool_result"
      ) {
        const resultBlock = block as {
          tool_use_id?: unknown;
          is_error?: unknown;
        };
        const toolUseId = persistedTaskIdentifier(resultBlock.tool_use_id);
        if (!toolUseId || resultBlock.is_error === true) return undefined;
        toolUseIds.push(toolUseId);
      }
    }
  }
  if (toolUseIds.length !== 1) return undefined;
  return toolUseIds[0];
}

export function exclusiveBashToolResultId(
  message: SDKUserMessage,
  toolTracker: ToolTracker,
): string | undefined {
  const only = exclusiveToolResultId(message);
  if (!only) return undefined;
  return toolTracker.getTool(only)?.toolName === "Bash" ? only : undefined;
}

/** What one correlated Bash tool result says about background work. */
export interface BashToolResultOutcome {
  toolUseId: string;
  failed: boolean;
  /** A background launch that can be published now. */
  launch?: BackgroundTaskLaunch;
  /**
   * Background evidence arrived without a usable task id. The invocation must
   * stay an unresolved candidate so this query's stdin is held open until a
   * lifecycle frame supplies the id.
   */
  retainCandidate: boolean;
}

/** The `tool_use_id` of every `tool_result` block in a user message. */
export function toolResultIds(message: SDKUserMessage): string[] {
  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const { type, tool_use_id: toolUseId } = block as { type?: unknown; tool_use_id?: unknown };
    if (type === "tool_result" && typeof toolUseId === "string" && toolUseId.length > 0) {
      ids.push(toolUseId);
    }
  }
  return ids;
}

/**
 * Recover the synchronous launch edge carried by a turn's tool results.
 *
 * Bash returns `backgroundTaskId` in `SDKUserMessage.tool_use_result` before
 * the provider publishes `task_started` / `background_tasks_changed`. Waiting
 * for only those system messages leaves a race where the turn result sees an
 * empty task set, closes streaming input, and the CLI then terminates the
 * background process it owns.
 *
 * Every block is judged on its own evidence, because the API delivers parallel
 * tool calls as several `tool_result` blocks inside one user message. Reading
 * only the single-block case discarded a real background handoff whenever
 * Claude ran two commands at once, releasing the candidate and closing stdin —
 * exactly the race this mechanism exists to prevent.
 */
export function bashToolResultOutcomes(
  message: SDKUserMessage,
  toolTracker: ToolTracker,
): BashToolResultOutcome[] {
  const results = correlatedBashToolResults(message, toolTracker);
  if (results.length === 0) return [];

  const exclusiveToolUseId = exclusiveBashToolResultId(message, toolTracker);
  const structuredResult = message.tool_use_result;
  const structuredRecord =
    structuredResult !== null &&
    typeof structuredResult === "object" &&
    !Array.isArray(structuredResult)
      ? (structuredResult as Record<string, unknown>)
      : undefined;

  const outcomes: BashToolResultOutcome[] = [];
  for (const result of results) {
    if (result.failed) {
      outcomes.push({
        toolUseId: result.toolUseId,
        failed: true,
        retainCandidate: false,
      });
      continue;
    }
    // Structured evidence in a batched message cannot be pinned to a block, so
    // only the per-block label speaks for it there.
    const structured = exclusiveToolUseId === result.toolUseId ? structuredRecord : undefined;
    const tool = toolTracker.getTool(result.toolUseId);
    const toolArgs =
      tool?.toolArgs && typeof tool.toolArgs === "object" && !Array.isArray(tool.toolArgs)
        ? (tool.toolArgs as Record<string, unknown>)
        : undefined;
    const providerIntent =
      toolArgs?.run_in_background === true ||
      structured?.backgroundedByUser === true ||
      (typeof structured?.timedOutAfterMs === "number" &&
        Number.isFinite(structured.timedOutAfterMs) &&
        structured.timedOutAfterMs >= 0);
    // Provider-authored intent already exists, so the label only has to supply
    // an id and a line anchor is enough. Without it the label is the *only*
    // claim that this happened at all, and it must be the whole result.
    const labelId = providerIntent
      ? backgroundTaskIdFromToolResultContent(result.content)
      : exclusiveBackgroundTaskLabelId(result.content);
    if (!providerIntent && labelId === undefined) {
      outcomes.push({
        toolUseId: result.toolUseId,
        failed: false,
        retainCandidate: false,
      });
      continue;
    }
    const id = persistedTaskIdentifier(structured?.backgroundTaskId) ?? labelId;
    if (!id) {
      outcomes.push({
        toolUseId: result.toolUseId,
        failed: false,
        retainCandidate: true,
      });
      continue;
    }
    const description =
      persistedTaskText(toolArgs?.description) ??
      persistedTaskText(toolArgs?.command) ??
      // `content` is the provider tool label ("Bash") and is the only title
      // the Claude parsing path currently retains on a normalized invocation.
      persistedTaskText(tool?.content);
    outcomes.push({
      toolUseId: result.toolUseId,
      failed: false,
      retainCandidate: false,
      launch: {
        id,
        toolUseId: result.toolUseId,
        ...(description ? { description } : {}),
      },
    });
  }
  return outcomes;
}

export function provisionalBackgroundTaskLaunchesFromAssistantMessage(
  message: unknown,
): BackgroundTaskLaunch[] {
  const content = (message as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (!Array.isArray(content)) return [];

  const launches: BackgroundTaskLaunch[] = [];
  for (const block of content) {
    if (
      !block ||
      typeof block !== "object" ||
      (block as { type?: unknown }).type !== "tool_use" ||
      (block as { name?: unknown }).name !== "Bash"
    ) {
      continue;
    }
    const toolUseId = persistedTaskIdentifier((block as { id?: unknown }).id);
    const input = (block as { input?: unknown }).input;
    if (
      !toolUseId ||
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      (input as { run_in_background?: unknown }).run_in_background !== true
    ) {
      continue;
    }
    const args = input as Record<string, unknown>;
    launches.push({
      id: provisionalBackgroundTaskId(toolUseId),
      toolUseId,
      description: persistedTaskText(args.description) ?? persistedTaskText(args.command),
    });
  }
  return launches;
}

export function bashToolUseIdsFromAssistantMessage(message: unknown): string[] {
  const content = (message as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (
      !block ||
      typeof block !== "object" ||
      (block as { type?: unknown }).type !== "tool_use" ||
      (block as { name?: unknown }).name !== "Bash"
    ) {
      continue;
    }
    const id = persistedTaskIdentifier((block as { id?: unknown }).id);
    if (id) ids.push(id);
  }
  return ids;
}

function recoverWorkflowTaskRecords(
  raw: { message: unknown; origin?: unknown },
  tasks: Record<string, BackgroundTaskSnapshot> | undefined,
  toolTracker: ToolTracker,
  timestamp: number,
): Record<string, BackgroundTaskSnapshot> | undefined {
  const content = (raw.message as { content?: unknown } | undefined)?.content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type !== "tool_result" || block.is_error) continue;
      const toolUseId = persistedTaskIdentifier(block.tool_use_id);
      if (!toolUseId || toolTracker.getTool(toolUseId)?.toolName !== "Workflow") continue;
      const launch = persistedWorkflowLaunch(block.content, toolUseId);
      if (!launch || tasks?.[launch.task_id]?.toolUseId === toolUseId) continue;
      tasks = reducePersistedBackgroundTaskMessage(tasks, launch, timestamp);
    }
    return tasks;
  }
  const origin = raw.origin as { kind?: unknown; runId?: unknown } | undefined;
  if (origin?.kind !== "task-notification" || typeof content !== "string") return tasks;
  const report = parseTaskNotification(content);
  const id = persistedTaskIdentifier(report?.taskId);
  const status = persistedNotificationStatus(report?.status);
  const task = id ? tasks?.[id] : undefined;
  if (
    !id ||
    !status ||
    task?.taskType !== "local_workflow" ||
    !LIVE_BACKGROUND_TASK_STATUSES.has(task.status)
  )
    return tasks;
  return reducePersistedBackgroundTaskMessage(
    tasks,
    {
      subtype: "task_notification",
      task_id: id,
      tool_use_id: persistedTaskIdentifier(report?.toolUseId),
      run_id: persistedTaskIdentifier(origin?.runId),
      status,
      summary: persistedTaskText(report?.summary),
    },
    timestamp,
  );
}

export function normalizePersistedSessionMessages(
  persisted: Array<{
    type: "user" | "assistant" | "system";
    uuid: string;
    session_id: string;
    message: unknown;
    origin?: unknown;
    parent_tool_use_id: string | null;
    isSidechain?: boolean;
  }>,
): {
  messages: NormalizedMessage[];
  taskRegistry: TaskRegistry;
  backgroundTasks?: Record<string, BackgroundTaskSnapshot>;
  /**
   * When the newest user prompt was sent, by the provider's own clock (ms). A
   * record without a timestamp never counts: its row's `createdAt` is made up
   * for display and says nothing about when it was sent.
   */
  lastPromptAt?: number;
} {
  const toolTracker = new ToolTracker();
  const taskRegistry = new TaskRegistry();
  const activeTaskIds = new Set<string>();
  let backgroundTasks: Record<string, BackgroundTaskSnapshot> | undefined;
  const parsed: Array<{
    raw: (typeof persisted)[number];
    content: string;
    orderedParts: OrderedPartEntry[];
    timestamp: string;
    /** `timestamp` is the provider's, not one made up for display. */
    providerDated: boolean;
    /** Status rows this record stands for instead of, or beside, a bubble. */
    notices: NormalizedPart[];
    subagentNoticeSource?: string;
  }> = [];
  const lastBlocks = new Map<string, OrderedPartEntry | undefined>();
  const informationalRowsByToolUse = new Map<string, number>();
  let lastSubagentNoticeSource: string | undefined;

  // Older emitters omitted record timestamps. Give every such record one
  // clock for this materialization and use that same value both while parsing
  // tool results and while creating visible rows. The absolute fallback may
  // change on a later hydration, but its transcript-relative position does
  // not: raw record order is stable, including the hidden tool-result rows.
  //
  // One millisecond per record, ending at the materialization rather than
  // starting from it. Counting forwards would date the tail of a long
  // transcript in the future — where a lifecycle snapshot is rejected outright
  // (see MAX_PERSISTED_TIMESTAMP_FUTURE_SKEW_MS) and where a live message
  // appended afterwards, clocked at its own `Date.now()`, would sort *above*
  // history it followed.
  const materializedAt = Date.now();
  const syntheticEpochBase = materializedAt - Math.max(persisted.length - 1, 0);
  for (let index = 0; index < persisted.length; index += 1) {
    const raw = persisted[index]!;
    const rawTimestamp = (raw as unknown as { timestamp?: unknown }).timestamp;
    const providerTimestamp =
      typeof rawTimestamp === "string" && Number.isFinite(Date.parse(rawTimestamp))
        ? rawTimestamp
        : undefined;
    // This record's position on the synthetic scale, for whatever cannot read
    // a clock off the record itself.
    const positionAt = syntheticEpochBase + index;
    const timestamp = providerTimestamp ?? new Date(positionAt).toISOString();
    if (raw.type === "system") {
      const system = raw as unknown as Record<string, unknown>;
      const taskMessage = persistedBackgroundTaskMessage(raw);
      if (taskMessage) {
        backgroundTasks = reducePersistedBackgroundTaskMessage(
          backgroundTasks,
          taskMessage,
          // A task record's own terminal edge outranks the tool result's stamp
          // in the renderer, so it has to sit on the same scale as the rows it
          // will be resolved against. Offer the position only when this record
          // supplied no usable clock: `persistedRecordTime` still rejects a
          // timestamp too far in the future, and that rejection must fall back
          // to now rather than to the value it just refused.
          persistedRecordTime(raw, providerTimestamp === undefined ? positionAt : undefined),
        );
        const toolUseId = backgroundTasks[taskMessage.task_id]?.toolUseId;
        if (toolUseId) toolTracker.noteBackgroundTaskCall(taskMessage.task_id, toolUseId);
      }
      let notice = persistedSystemNoticePart(system, timestamp);
      if (system.subtype === "permission_denied") {
        const reason = boundedNoticeText(system.decision_reason ?? system.message);
        const toolUseId = typeof system.tool_use_id === "string" ? system.tool_use_id : undefined;
        const attached =
          toolUseId &&
          toolTracker.recordDenial(toolUseId, {
            reason,
            ...(typeof system.decision_reason_type === "string"
              ? { source: system.decision_reason_type.slice(0, 64) }
              : {}),
          });
        if (!attached) {
          const toolName = boundedNoticeText(system.tool_name) ?? "A tool call";
          notice = {
            type: "status",
            severity: "warning",
            content: reason ? `${toolName} was denied: ${reason}` : `${toolName} was denied`,
            createdAt: timestamp,
          };
        }
      }
      if (notice) {
        lastSubagentNoticeSource = undefined;
        const toolUseId =
          system.subtype === "informational" && typeof system.tool_use_id === "string"
            ? system.tool_use_id
            : undefined;
        const earlierIndex = toolUseId ? informationalRowsByToolUse.get(toolUseId) : undefined;
        if (earlierIndex !== undefined) {
          parsed[earlierIndex]!.notices = [notice];
        } else {
          if (toolUseId) informationalRowsByToolUse.set(toolUseId, parsed.length);
          parsed.push({
            raw,
            content: "",
            orderedParts: [],
            timestamp,
            providerDated: providerTimestamp !== undefined,
            notices: [notice],
          });
        }
      }
      continue;
    }
    if (raw.type === "user") {
      backgroundTasks = recoverWorkflowTaskRecords(
        raw,
        backgroundTasks,
        toolTracker,
        persistedRecordTime(raw, positionAt),
      );
    }
    const result = parseMessageContent(
      raw,
      toolTracker,
      undefined,
      activeTaskIds,
      taskRegistry,
      timestamp,
    );
    for (const taskId of result.newTaskIds) activeTaskIds.add(taskId);
    for (const taskId of result.completedTaskIds) activeTaskIds.delete(taskId);
    const subagentNoticeSource = result.subagentInterrupted
      ? (raw.parent_tool_use_id ?? undefined)
      : undefined;
    const emitSubagentNotice =
      result.subagentInterrupted &&
      (subagentNoticeSource === undefined || subagentNoticeSource !== lastSubagentNoticeSource);
    // The same rows the live turn appends, so a reload shows what the user saw
    // rather than the CLI's own bookkeeping as if the user had typed it.
    const notices: NormalizedPart[] = [
      ...(result.externalEvent ? [result.externalEvent] : []),
      ...(result.interrupted ? [interruptedNoticePart(timestamp)] : []),
      ...(emitSubagentNotice
        ? [
            {
              type: "status" as const,
              severity: "info" as const,
              content: subagentInterruptedNoticeText(
                Object.values(backgroundTasks ?? {}).find(
                  (task) => task.toolUseId === raw.parent_tool_use_id,
                )?.description,
              ),
              createdAt: timestamp,
            },
          ]
        : []),
      ...result.unattachedTaskNotifications.map((report) =>
        taskNotificationNoticePart(report, timestamp),
      ),
    ];
    if (result.content.trim() || result.orderedParts.length > 0 || notices.length > 0) {
      lastSubagentNoticeSource = emitSubagentNotice ? subagentNoticeSource : undefined;
    }
    markProgressNotes(lastBlocks, raw, result);
    parsed.push({
      raw,
      content: result.content,
      orderedParts: result.orderedParts,
      timestamp,
      providerDated: providerTimestamp !== undefined,
      notices,
      ...(emitSubagentNotice && subagentNoticeSource ? { subagentNoticeSource } : {}),
    });
  }

  const messages: NormalizedMessage[] = [];
  let lastPromptAt: number | undefined;
  for (const entry of parsed) {
    entry.notices.forEach((part, index) => {
      if (part.interruption) settleInterruptedTools(messages);
      const message: NormalizedMessage = {
        // Stable across rehydrations so a client holding the row keeps it.
        // Never an `sdkUuid`: a notice is not a record a fork can address.
        id: entry.raw.uuid ? `${entry.raw.uuid}:notice:${index}` : generateMessageId(),
        role: "system",
        content: part.content,
        parts: [part],
        createdAt: entry.timestamp,
      };
      if (index === 0 && entry.subagentNoticeSource) {
        subagentNoticeSources.set(message, entry.subagentNoticeSource);
      }
      messages.push(message);
    });
    if (entry.raw.type === "system") continue;
    // Its row is the notice above; nothing of it is the user's bubble.
    if (entry.raw.type === "user" && isExternalEventDelivery(entry.raw.origin)) continue;
    const images = persistedUserImageParts(entry.raw);
    const parts = [...buildMessageParts(entry.orderedParts, toolTracker), ...images];
    const showsPrompt = Boolean(entry.content.trim()) || images.length > 0;
    if (
      entry.raw.type === "user" &&
      entry.providerDated &&
      isRootAssistantRecord(entry.raw.parent_tool_use_id, entry.raw.isSidechain) &&
      (showsPrompt || isTerminalPrompt(entry.raw))
    ) {
      lastPromptAt = Math.max(lastPromptAt ?? 0, Date.parse(entry.timestamp));
    }
    if (entry.raw.type === "user" && !showsPrompt) continue;
    if (entry.raw.type === "assistant" && parts.length === 0 && !entry.content.trim()) {
      continue;
    }
    const isRootAssistant =
      entry.raw.type === "assistant" &&
      isRootAssistantRecord(entry.raw.parent_tool_use_id, entry.raw.isSidechain);
    const modelId =
      isRootAssistant && entry.raw.message && typeof entry.raw.message === "object"
        ? normalizeBackendModelId((entry.raw.message as { model?: unknown }).model)
        : undefined;
    messages.push({
      id: entry.raw.uuid || generateMessageId(),
      role: entry.raw.type,
      // The live row's content: every text part, a progress note included.
      content: parts.some((part) => part.summarized)
        ? parts.flatMap((part) => (part.type === "text" ? [part.content] : [])).join("")
        : entry.content,
      parts,
      createdAt: entry.timestamp,
      ...(modelId ? { modelId } : {}),
      // Recorded explicitly rather than inferred from `id`: a record with no
      // uuid falls back to a generated id, which must never be mistaken for a
      // transcript uuid by `resolvePersistedMessageId`.
      ...(entry.raw.uuid ? { sdkUuid: entry.raw.uuid } : {}),
    });
  }
  if (backgroundTasks) {
    const processEndedAt = Date.now();
    backgroundTasks = boundBackgroundTaskHistory(
      Object.fromEntries(
        Object.entries(backgroundTasks).map(([id, task]) => [
          id,
          LIVE_BACKGROUND_TASK_STATUSES.has(task.status)
            ? settleWorkflowAgents(
                {
                  ...task,
                  status: "killed",
                  endedAt: task.endedAt ?? processEndedAt,
                  error:
                    task.error ?? "The Claude process that owned this task is no longer running",
                },
                "The Claude process that owned this task is no longer running",
              )
            : task,
        ]),
      ),
    );
  }
  return {
    messages,
    taskRegistry,
    backgroundTasks,
    ...(lastPromptAt !== undefined ? { lastPromptAt } : {}),
  };
}
