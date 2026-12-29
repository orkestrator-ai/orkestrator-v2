/**
 * The adapter proper: Cursor SDK interaction updates become transcript parts.
 *
 * The SDK reports a turn as a stream of fine-grained `InteractionUpdate`s.
 * Orkestrator's renderer consumes an append-and-patch transcript of messages
 * and parts. This module is the only place that knows both, and it holds two
 * rules that the rest of the bridge depends on:
 *
 *  - It never awaits. Updates arrive on the SDK's own callback and every
 *    branch here is synchronous, so a slow consumer can never stall the run
 *    that is producing them.
 *  - It charges every byte it appends against the transcript budget, and
 *    enforces that budget itself after each top-level update. A tab can stay
 *    inactive for a whole turn, so a bound that waited for a reader would
 *    let an unobserved session grow without limit.
 */
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  MAX_ACTIVE_SUBAGENTS_PER_SESSION,
  MAX_MESSAGE_TEXT_BYTES,
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_TITLE_BYTES,
} from "./config.js";
import type { InteractionUpdate, NestedTaskUpdate } from "@cursor/sdk";
import type { MeasuredWorkspaceChange } from "@orkestrator/protocol/tool-diff";
import {
  interruptionNoticeText,
  type NativeAgentInterruption,
} from "@orkestrator/protocol/native-agent";
import { recordObservedMcpTool } from "./mcp.js";
import {
  EncodedObjectSizes,
  jsonStringContentBytes,
  encodedJsonBytes,
} from "@orkestrator/protocol/node/transcript-budget";
import { nextPartOrdinal } from "@orkestrator/protocol/transcript-part-ids";
import { renderToolCall, type RenderedToolCall } from "./tool-rendering.js";
import { stripSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import { noteLateSummary, steerCompactionNotes } from "./compaction-notes.js";
import { noteAgentContextDropped } from "./instructions-delivery.js";
import {
  DETACHED_SUBAGENT_NOTE,
  forgetSubagentLaunch,
  noteBackgroundSubagentRunning,
  noteSubagentLaunch,
  settleBackgroundTask,
} from "./background-tasks.js";
import { sessionChanged, stateChanged, transcriptChanged } from "./state-revision.js";
import {
  appendBounded,
  appendTurnOutput,
  boundText,
  boundTranscriptDuringStreaming,
  chargeTranscript,
  claimTurnRow,
  indexToolCall,
  indexedToolCallRow,
  noteRowRevised,
  rememberOwnerRow,
  rememberedOwnerRow,
  rowChanged,
  writableStartIndex,
} from "./transcript.js";
import {
  isObject,
  nonBlank,
  toolSourceStates,
  type BridgeMessage,
  type BridgeCompactionPart,
  type BridgeFilePart,
  type BridgeImagePart,
  type BridgeProgressPart,
  type BridgeStatusPart,
  type BridgeTextPart,
  type BridgeToolPart,
  type JsonObject,
  type SessionState,
  type TurnUsage,
} from "./state.js";

/** A nested update carries the launch call it belongs to; a top-level one does not. */
interface UpdateContext {
  parentTaskUseId?: string;
}

/**
 * Which update types this translator accounts for.
 *
 * A `Record` over the SDK's own unions rather than a list, so a `@cursor/sdk`
 * release that adds an update type **fails this typecheck** instead of the
 * update arriving as an unexplained gap. `true` means the switch below does
 * something with it; `false` means known and deliberately not rendered, each
 * one documented — "we chose not to show this" and "we never heard of this"
 * must not look the same in the drift counter.
 *
 * `NestedTaskUpdate` is a strict subset of `InteractionUpdate` except for
 * `step-started`/`step-completed`, which are in both, so one table covers the
 * recursive call as well.
 */
const HANDLED_UPDATE_TYPES: Record<InteractionUpdate["type"] | NestedTaskUpdate["type"], boolean> =
  {
    "text-delta": true,
    "thinking-delta": true,
    "thinking-completed": true,
    "token-delta": true,
    "partial-tool-call": true,
    "tool-call-started": true,
    "tool-call-completed": true,
    "tool-call-delta": true,
    "shell-output-delta": true,
    // SDK 1.5.3: a running shell call's stdout/stderr, addressed by its call
    // id. Same buffer and progress line as `shell-output-delta`, which in
    // 1.5.3 carries only a user shell-command action's output.
    "shell-tool-call-delta": true,
    summary: true,
    "turn-ended": true,
    // A message the SDK appended to the conversation itself — which is where a
    // steered prompt lands. Without this row a steer vanished from the
    // transcript entirely.
    "user-message-appended": true,
    // The pending and settled halves of the compaction that `summary`
    // delivers whole, so the boundary appears while it is being produced
    // rather than only once it is done.
    "summary-started": true,
    "summary-completed": true,
    // One model call. A top-level `step-started` ends the assistant row the
    // previous step wrote (see `endAssistantStep`); the work inside a step is
    // rendered by the deltas and tool calls it contains, so `step-completed`
    // and a sub-agent's own steps carry nothing more.
    "step-started": true,
    "step-completed": true,
    // SDK 1.0.32: how many tool calls the model requested in this step. A
    // count ahead of the calls themselves, each of which already renders as
    // its own card, so it carries nothing the transcript lacks.
    "tool-requests-listed": true,
    // SDK 1.4.1: one model call's exact usage, as that call finishes. It is
    // the live context-occupancy reading the gauge wants (`inputTokens` is the
    // whole prompt), where `turn-ended` reports the turn's total.
    "model-call-completed": true,
  };

/**
 * Apply one interaction update to the session transcript.
 *
 * Unknown update types are recorded as drift rather than rejected. The SDK adds
 * vocabulary faster than this bridge can track it, and an unrecognized frame
 * mid-turn must degrade to "not rendered", never to a failed turn — but it must
 * not degrade to *invisible* either, which is what a bare `default: break` did.
 *
 * The display budget is enforced once per top-level update, after any nested
 * sub-agent updates it carries have been applied, so a deep update pays for
 * one check rather than one per level.
 *
 * Each model step writes a row of its own. A whole turn in one row is what
 * this replaced: a turn runs for hours, and a multi-megabyte row fits no
 * transcript window, so readers could only ever show a front-trimmed copy and
 * lost its start once newer rows pushed it out of the live tail. Anything that
 * patches a call later — its result, shell output, a sub-agent's activity —
 * finds the row that holds the call rather than writing to the newest one.
 */
export function applyInteractionUpdate(
  state: SessionState,
  update: unknown,
  context: UpdateContext = {},
): void {
  const grown = new Map<string, BridgeMessage>();
  const outer = grownParents;
  grownParents = grown;
  try {
    applyUpdate(state, update, context);
  } finally {
    grownParents = outer;
  }
  boundTranscriptDuringStreaming(state, grown);
}

/**
 * Sub-agents that gained a display part during the update being applied, with
 * the row each one writes into.
 *
 * Only a new nested part can raise a child's count, so the per-child bound
 * checks exactly these once the whole update has landed, rather than every
 * child on every token. Set for the duration of one synchronous
 * `applyInteractionUpdate` call.
 */
let grownParents: Map<string, BridgeMessage> | undefined;

function noteNestedPart(parentTaskUseId: string | undefined, row: BridgeMessage): void {
  if (parentTaskUseId) grownParents?.set(parentTaskUseId, row);
}

function applyUpdate(state: SessionState, update: unknown, context: UpdateContext): void {
  if (!isObject(update) || !nonBlank(update.type)) return;

  switch (update.type) {
    case "text-delta":
      applyTextDelta(state, readText(update.text), "text", context);
      break;
    case "thinking-delta":
      applyTextDelta(state, readText(update.text), "thinking", context);
      break;
    case "thinking-completed":
      // The reasoning block is finished; later reasoning is a new one.
      state.openTextParts.delete(openTextKey("thinking", context.parentTaskUseId));
      break;
    case "token-delta":
      // Cursor's exact usage arrives only when a model call ends. Its
      // token-delta is the only running signal during a long first call, which
      // is the common shape of a Multi Review. Nested deltas belong to the
      // child model context and are reconciled by the parent run later.
      if (!context.parentTaskUseId) applyTokenDelta(state, update.tokens);
      break;
    case "partial-tool-call":
    case "tool-call-started":
      applyToolCall(state, update, "pending", context);
      break;
    case "tool-call-completed":
      applyToolCall(state, update, "settled", context);
      break;
    case "tool-call-delta":
      // A sub-agent's own activity, addressed by the launch call that owns it.
      applyUpdate(state, update.taskUpdate, {
        parentTaskUseId: nonBlank(update.callId) ? update.callId : context.parentTaskUseId,
      });
      break;
    case "shell-output-delta":
      applyShellOutputDelta(state, update, context);
      break;
    case "shell-tool-call-delta":
      applyShellToolCallDelta(state, update);
      break;
    case "summary":
      if (!context.parentTaskUseId) {
        noteAgentContextDropped(state);
        noteLateSummary(state);
      }
      applySummary(state, readText(update.summary), context);
      break;
    case "summary-started":
      // The agent's context is being rewritten: instructions sent so far may
      // not survive it (network-bytes 3009). A sub-agent's summary is its own.
      if (!context.parentTaskUseId) noteAgentContextDropped(state);
      // Open the boundary now: compaction can take a while, and a session that
      // appears to stall with nothing to explain it is the case this fixes.
      applySummaryStarted(state, context);
      break;
    case "summary-completed":
      if (!context.parentTaskUseId && update.failed !== true) {
        noteAgentContextDropped(state);
        steerCompactionNotes(state);
      }
      applySummaryCompleted(
        state,
        readText(update.summary),
        { failed: update.failed === true, fallback: update.fallback === true },
        context,
      );
      break;
    case "user-message-appended":
      applyAppendedUserMessage(
        state,
        update as unknown as Extract<InteractionUpdate, { type: "user-message-appended" }>,
      );
      break;
    case "turn-ended":
      // Nested task usage belongs to the child model context. Folding it into
      // the parent would make the parent's live context gauge jump to an
      // unrelated window and can double-count work the SDK later reports on
      // the parent run.
      if (!context.parentTaskUseId) {
        applyTurnUsage(state, update.usage);
        // The end of one model call, so also the end of its row — the
        // fallback for a stream that reports no step frames.
        endAssistantStep(state);
      }
      break;
    case "model-call-completed":
      // Not a row boundary: the step frames and `turn-ended` already end
      // rows. The SDK does not forward it for a sub-agent (it is not in
      // `NestedTaskUpdate`); a nested one would belong to the child's model
      // context, as with `turn-ended`.
      if (!context.parentTaskUseId) applyModelCallUsage(state, update.usage);
      break;
    case "step-started":
      // A sub-agent's steps stay on the row holding its launch card.
      if (!context.parentTaskUseId) endAssistantStep(state);
      break;
    case "step-completed":
    case "tool-requests-listed":
      // Known lifecycle frames, not bridge drift. Counting these as
      // `unrendered:*` made every ordinary Cursor turn display an alarming
      // "did not recognise" warning even though no user-visible data was lost.
      break;
    default:
      // A type the table names as `false` is a documented gap; one it does not
      // name is an SDK addition. Both are counted, and distinguishably so.
      // Names only: an update payload carries prompts and file contents.
      state.health.recordUnknown(
        update.type in HANDLED_UPDATE_TYPES ? `unrendered:${update.type}` : update.type,
      );
      // `/status` reports the drift (`runtime.drift`).
      stateChanged(state);
      break;
  }
}

function applyTextDelta(
  state: SessionState,
  text: string,
  kind: "text" | "thinking",
  context: UpdateContext,
): void {
  if (!text) return;
  const message = context.parentTaskUseId
    ? subagentRow(state, context.parentTaskUseId)
    : currentAssistantMessage(state);
  const existing = openTextPart(state, message, kind, context.parentTaskUseId);
  if (existing) {
    const before = existing.content;
    existing.content = appendBounded(existing, existing.content, text);
    chargeAppended(state, before, existing.content);
  } else {
    const part: BridgeTextPart = {
      type: kind,
      content: text,
      sourcePartId: `${message.id}:${nextPartOrdinal(message)}`,
      sourceMessageId: message.id,
      createdAt: new Date().toISOString(),
      ...(context.parentTaskUseId ? { parentTaskUseId: context.parentTaskUseId } : {}),
    };
    message.parts.push(part);
    state.openTextParts.set(openTextKey(kind, context.parentTaskUseId), part.sourcePartId);
    chargeNewEntry(state, part);
    noteNestedPart(context.parentTaskUseId, message);
  }

  // `content` is the flat text the transcript exposes as the message body.
  // Only top-level assistant prose belongs there: a sub-agent's output is
  // shown inside its own card, and folding it in would duplicate it.
  if (kind === "text" && !context.parentTaskUseId) {
    const before = message.content;
    message.content = appendBounded(message, message.content, text);
    chargeAppended(state, before, message.content);
    if (state.currentTurnOutput !== null) {
      state.currentTurnOutput = appendTurnOutput(message, state.currentTurnOutput, text);
    }
  }
  rowChanged(state, message);
}

function applyToolCall(
  state: SessionState,
  update: JsonObject,
  phase: "pending" | "settled",
  context: UpdateContext,
): void {
  const callId = nonBlank(update.callId) ? update.callId : undefined;
  if (!callId) return;
  const rendered = renderToolCall(update.toolCall, state.health);
  const { message, part } = upsertToolPart(state, callId, context.parentTaskUseId);
  // A card interrupts the prose of the row it sits in. A late result for a
  // call an earlier step made sits above, so the prose being written now
  // carries on.
  if (context.parentTaskUseId || message.id === state.currentAssistantMessageId) {
    closeTextParts(state, context.parentTaskUseId);
  }
  if (phase === "settled" && rendered.toolImage) {
    appendToolImage(state, message, callId, rendered.toolImage);
  }
  if (phase === "settled" && rendered.toolFile) {
    appendToolFile(state, message, callId, rendered.toolFile);
  }

  part.toolName = rendered.toolName;
  // Outside the transcript, so the MCP panel keeps the server after
  // `boundTranscript` evicts the card that revealed it.
  recordObservedMcpTool(state, rendered.toolName);
  part.content = rendered.toolTitle
    ? boundText(rendered.toolTitle, MAX_TOOL_TITLE_BYTES)
    : rendered.toolName;
  part.toolTitle = part.content;
  if (rendered.toolArgs) part.toolArgs = rendered.toolArgs;
  if (rendered.toolOutput !== undefined) part.toolOutput = rendered.toolOutput;
  if (rendered.toolError !== undefined) part.toolError = rendered.toolError;
  if (rendered.toolDiff) part.toolDiff = rendered.toolDiff;
  // Only a settled result carries a duration; the guard keeps a late
  // `partial-tool-call` frame from putting one on a running card.
  if (phase === "settled" && rendered.toolDurationMs !== undefined) {
    part.toolDurationMs = rendered.toolDurationMs;
  }
  if (rendered.subagent?.modelId) part.subagentModelId = rendered.subagent.modelId;

  if (phase === "settled") {
    part.toolState = rendered.toolError === undefined ? "success" : "failure";
  } else if (part.toolState === undefined) {
    part.toolState = "pending";
  }

  if (rendered.todos) {
    // The list is session-wide, so hold the newest one for restart recovery
    // as well as stamping it on the card that carried it.
    state.todos = rendered.todos;
    // `/status` reports the list's length (`runtime.todos`).
    stateChanged(state);
  }
  if (rendered.subagent) applySubagentLifecycle(state, part, rendered, phase);

  // A settled shell call supersedes whatever was streamed into it, so drop the
  // streaming buffer rather than letting it grow for the rest of the session.
  // The progress line goes with it: the call is over, so a line saying it is
  // still working would be a lie the transcript keeps telling.
  if (phase === "settled") {
    toolSourceStates.delete(part);
    message.parts = message.parts.filter(
      (candidate) => candidate.type !== "progress" || candidate.toolUseId !== callId,
    );
  }
  chargeToolPart(state, part);
  rowChanged(state, message);
}

/**
 * Put a shell call's measured worktree change on its card.
 *
 * The measurement settles after the call does, on its own schedule, so the
 * card is found again by call id — newest first, since it is almost always in
 * the message still being written. False when the card is gone: a transcript
 * trim evicted it, or a rewind removed its turn.
 */
export function applyCommandChanges(
  state: SessionState,
  callId: string,
  change: MeasuredWorkspaceChange,
): boolean {
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const row = state.messages[index]!;
    for (const part of row.parts) {
      if (part.type !== "tool-invocation" || part.toolUseId !== callId) continue;
      part.commandChanges = change;
      // Bounded by the probe (at most fifty files, each a path and two counts).
      chargeTranscript(state, Buffer.byteLength(JSON.stringify(change)));
      rowChanged(state, row);
      return true;
    }
  }
  return false;
}

/**
 * Track the lifecycle of a sub-agent launched by a `task` call.
 *
 * `agentState` is deliberately separate from `toolState`: Cursor completes a
 * *background* launch as soon as the child starts, so a card whose call
 * succeeded may still have work running behind it.
 */
function applySubagentLifecycle(
  state: SessionState,
  part: BridgeToolPart,
  rendered: RenderedToolCall,
  phase: "pending" | "settled",
): void {
  const subagent = rendered.subagent!;
  if (phase === "pending") {
    if (
      !state.activeSubagentDescriptors.has(part.toolUseId) &&
      state.activeSubagentDescriptors.size >= MAX_ACTIVE_SUBAGENTS_PER_SESSION
    ) {
      // Silently dropping a child would let `/activity` answer idle while it
      // is still writing files. Latch the session instead.
      state.subagentLimitExceeded = true;
      return;
    }
    state.activeSubagentDescriptors.set(part.toolUseId, {
      description: subagent.description,
      subagentType: subagent.subagentType,
      agentId: subagent.agentId,
      toolState: "pending",
    });
    noteSubagentLaunch(state, part.toolUseId, subagent);
    part.agentState = "active";
    return;
  }

  const failed = rendered.toolError !== undefined;
  if (subagent.isBackground && !failed) {
    // The launch returned but the child keeps running. Hold it open so
    // `/activity` reports the environment as busy; `settleBackgroundChildren`
    // closes it when the parent run ends, which is the last point at which
    // this bridge can still observe the child at all.
    const descriptor = state.activeSubagentDescriptors.get(part.toolUseId);
    if (descriptor) descriptor.toolState = "success";
    part.agentState = "active";
    if (!state.backgroundTasks?.has(part.toolUseId)) {
      noteBackgroundSubagentRunning(state, part.toolUseId, subagent);
    }
    return;
  }
  forgetSubagentLaunch(state, part.toolUseId);
  state.activeSubagentDescriptors.delete(part.toolUseId);
  part.agentState = failed ? "failed" : "finished";
}

/**
 * Close out background children when their parent run ends.
 *
 * A background sub-agent genuinely outlives the turn that launched it, but the
 * SDK reports it only through nested updates on that run — once the run is
 * over there is no channel left to observe it on. Holding the card active
 * would report the environment as permanently busy and stall every caller that
 * waits for idle, so the card settles here and says plainly that the child was
 * detached rather than claiming it completed.
 */
export function settleBackgroundChildren(state: SessionState): void {
  if (state.activeSubagentDescriptors.size === 0) return;
  const active = new Set(state.activeSubagentDescriptors.keys());
  state.activeSubagentDescriptors.clear();
  // The task summaries settle even when a trim took the card out of view.
  for (const callId of active) settleBackgroundTask(state, callId);
  for (const message of state.messages) {
    for (const part of message.parts) {
      if (part.type !== "tool-invocation" || !active.has(part.toolUseId)) continue;
      settleDetachedSubagentPart(part, state);
      noteRowRevised(state, message.id);
    }
  }
  transcriptChanged(state);
}

/** What a card says once nothing can observe its child any more. */
export { DETACHED_SUBAGENT_NOTE };

/**
 * Close one sub-agent card, saying it was detached rather than that it finished.
 *
 * Shared with the restart path: a card persisted as `active` describes a child
 * of a process that no longer exists, so nothing will ever arrive to settle it
 * and the tab would show a sub-agent spinning forever.
 */
export function settleDetachedSubagentPart(part: BridgeToolPart, state?: SessionState): void {
  if (state) chargeTranscript(state, jsonStringContentBytes(DETACHED_SUBAGENT_NOTE) + 2);
  part.agentState = "finished";
  if (part.toolState === "pending") part.toolState = "success";
  part.toolOutput = part.toolOutput
    ? `${part.toolOutput}\n\n${DETACHED_SUBAGENT_NOTE}`
    : DETACHED_SUBAGENT_NOTE;
}

/**
 * Close tool cards and compaction boundaries still pending after the run
 * that owned them has ended.
 *
 * Cursor's interaction stream can drop `tool-call-completed` — MCP calls in
 * particular have been seen to finish in the world while the public update
 * stays at `started`. The renderer labels `pending` as "running", so an idle
 * session with leftover cards looks like a turn that is still working and
 * never produced a final message. The same is true of a compaction opened
 * by `summary-started` whose `summary-completed` never arrived: a process
 * death mid-compaction would otherwise restore an in-progress boundary.
 * ACP already fails leftover tools on restart; do the same here the moment
 * the parent run is terminal, and again on restore.
 *
 * This is not a claim that the tool or compaction failed in the workspace.
 * It is a claim that this bridge will never see a result for it.
 */
export const ABANDONED_TOOL_NOTE = "Tool call ended without a result";
export const ABANDONED_COMPACTION_NOTE = "Compaction ended without a summary";

export function settleAbandonedToolParts(state: SessionState): void {
  const abandoned = new Set<string>();
  let settledCompaction = false;
  for (const message of state.messages) {
    for (const part of message.parts) {
      if (part.type === "compaction") {
        if (part.toolState === "success" || part.toolState === "failure") continue;
        part.toolState = "failure";
        if (!part.content.trim()) {
          part.content = ABANDONED_COMPACTION_NOTE;
          chargeTranscript(state, jsonStringContentBytes(ABANDONED_COMPACTION_NOTE));
        }
        settledCompaction = true;
        noteRowRevised(state, message.id);
        continue;
      }
      if (part.type !== "tool-invocation") continue;
      if (part.toolState === "success" || part.toolState === "failure") continue;
      part.toolState = "failure";
      if (part.toolError === undefined) {
        part.toolError = ABANDONED_TOOL_NOTE;
        chargeTranscript(state, jsonStringContentBytes(ABANDONED_TOOL_NOTE) + 16);
      }
      abandoned.add(part.toolUseId);
      noteRowRevised(state, message.id);
    }
  }
  if (abandoned.size === 0 && !settledCompaction) return;
  if (abandoned.size > 0) {
    // A progress line sits on its call's row, which was noted above.
    for (const message of state.messages) {
      message.parts = message.parts.filter(
        (candidate) => candidate.type !== "progress" || !abandoned.has(candidate.toolUseId),
      );
    }
  }
  transcriptChanged(state);
}

function applyShellOutputDelta(
  state: SessionState,
  update: JsonObject,
  context: UpdateContext,
): void {
  const text = readShellOutputText(update.event);
  if (!text) return;
  // A shell delta names no call, so it belongs to the newest pending shell
  // card. Matching on the tool keeps a stray delta from appending to whatever
  // unrelated card happens to be last.
  const found = trailingPendingToolPart(state, "shell", context.parentTaskUseId);
  if (!found) return;
  appendShellOutput(state, found, text, "event");
}

/**
 * A running shell call's output as the SDK (1.5.3+) relays it: one stdout or
 * stderr chunk, addressed by the call's own id, so it needs no guess about
 * which card is newest. A chunk for a call that has settled, or that a trim
 * evicted, is dropped: the result supersedes anything streamed.
 */
function applyShellToolCallDelta(state: SessionState, update: JsonObject): void {
  const text = readText(update.content);
  if (!text || !nonBlank(update.callId)) return;
  const found = findToolPart(state, update.callId);
  if (!found || found.part.toolState !== "pending") return;
  appendShellOutput(state, found, text, "call");
}

/**
 * Append streamed output to a pending shell card and its progress line.
 *
 * A card takes output from one channel only. Should the SDK ever send the same
 * output both as `shell-output-delta` and `shell-tool-call-delta`, the second
 * channel to arrive is ignored for that card rather than doubling its output.
 */
function appendShellOutput(
  state: SessionState,
  found: { message: BridgeMessage; part: BridgeToolPart },
  text: string,
  channel: "event" | "call",
): void {
  const { message, part } = found;
  const source = toolSourceStates.get(part) ?? {};
  if (source.streamChannel && source.streamChannel !== channel) return;
  source.streamChannel = channel;
  const before = source.streamedOutput ?? "";
  // Continuing the buffer the card already shows is the per-frame case: charge
  // just the appended text instead of re-encoding a card whose output can be
  // half a megabyte. Anything else (the first frame, or output a tool render
  // replaced) takes the exact whole-part measurement.
  const continues =
    source.chargedBytes !== undefined && part.toolOutput === before && before !== "";
  source.streamedOutput = appendBounded(part, before, text, MAX_TOOL_OUTPUT_BYTES);
  toolSourceStates.set(part, source);
  part.toolOutput = source.streamedOutput;
  // A live sub-line beside the accumulating output: the output is what the
  // command produced, the progress line is "it is still producing it". The
  // backend projection folds it onto this row by call id.
  if (part.toolUseId) upsertProgressPart(state, message, part.toolUseId, text);
  if (continues) {
    const added = chargeAppended(state, before, source.streamedOutput);
    source.chargedBytes = source.chargedBytes! + added;
  } else {
    chargeToolPart(state, part);
  }
  rowChanged(state, message);
}

/**
 * Keep exactly one live progress line per call.
 *
 * Only the newest survives, and it is dropped when the call settles: progress
 * is a hint over the authoritative tool state, and a settled row still showing
 * a progress line reports work that has already stopped.
 */
function upsertProgressPart(
  state: SessionState,
  message: BridgeMessage,
  toolUseId: string,
  text: string,
): void {
  const content = boundText(lastLine(text), MAX_TOOL_TITLE_BYTES);
  if (!content) return;
  const existing = message.parts.find(
    (candidate) => candidate.type === "progress" && candidate.toolUseId === toolUseId,
  ) as BridgeProgressPart | undefined;
  if (existing) {
    // A replacement; its new text is an upper bound on the growth.
    existing.content = content;
    chargeTranscript(state, jsonStringContentBytes(content));
    return;
  }
  const sourcePartId = `progress:${toolUseId}`;
  const part: BridgeProgressPart = {
    type: "progress",
    content,
    sourcePartId,
    sourceMessageId: message.id,
    createdAt: new Date().toISOString(),
    toolUseId,
  };
  message.parts.push(part);
  chargeNewEntry(state, part);
}

/** The newest non-empty line of streamed output, which is what is happening now. */
function lastLine(text: string): string {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  return lines.at(-1)?.trim() ?? "";
}

/**
 * Show an image a tool call left on disk: one the agent generated, or the
 * screenshot a computer-use call took.
 *
 * Keyed on the call id so a re-rendered settled call cannot append a second
 * copy. The bytes stay on disk: only the path travels, and the backend grants
 * one exact lazy read of it when the row is shown.
 */
function appendToolImage(
  state: SessionState,
  message: BridgeMessage,
  callId: string,
  image: NonNullable<RenderedToolCall["toolImage"]>,
): void {
  const sourcePartId = `image:${callId}`;
  if (message.parts.some((candidate) => candidate.sourcePartId === sourcePartId)) return;
  const part: BridgeImagePart = {
    type: "image",
    content: image.caption,
    sourcePartId,
    sourceMessageId: message.id,
    createdAt: new Date().toISOString(),
    fileUrl: `file://${image.filePath}`,
    filename: image.filePath,
    imageSource: image.imageSource,
  };
  message.parts.push(part);
  chargeNewEntry(state, part);
}

/**
 * Show a file a tool call saved — a screen recording — as a file row beside
 * its card.
 *
 * Keyed on the call id, like `appendToolImage`, so a re-rendered settled call
 * cannot append a second row.
 */
function appendToolFile(
  state: SessionState,
  message: BridgeMessage,
  callId: string,
  file: NonNullable<RenderedToolCall["toolFile"]>,
): void {
  const part = savedFilePart(file, message.id, callId);
  if (message.parts.some((candidate) => candidate.sourcePartId === part.sourcePartId)) return;
  message.parts.push(part);
  chargeNewEntry(state, part);
}

/**
 * The transcript row for a file a tool call saved. Shared with history
 * hydration so a reload shows the same row the live turn did.
 *
 * Only the path travels: the renderer reads the bytes when the user opens the
 * row, through the same file preview a prompt attachment uses, so the
 * environment's containment and size rules decide whether it can be played.
 */
export function savedFilePart(
  file: NonNullable<RenderedToolCall["toolFile"]>,
  messageId: string,
  callId: string,
): BridgeFilePart {
  return {
    type: "file",
    content: file.filePath,
    fileUrl: pathToFileURL(file.filePath).href,
    sourcePartId: `file:${callId}`,
    sourceMessageId: messageId,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Pull display text out of a shell output event.
 *
 * The payload is an open record rather than a typed union, so read the fields
 * that carry text and ignore everything else instead of serializing a control
 * frame into the user's terminal output.
 */
function readShellOutputText(event: unknown): string {
  if (nonBlank(event)) return event;
  if (!isObject(event)) return "";
  for (const key of ["text", "chunk", "data", "output", "stdout", "stderr"]) {
    const value = event[key];
    if (nonBlank(value)) return value;
  }
  return "";
}

/**
 * A compaction boundary, as its own transcript row.
 *
 * The synthetic tool card this replaces read as something the agent chose to
 * run. A compaction is a boundary in the conversation — the model no longer
 * remembers what is above it — which is what the boundary row says.
 */
function applySummary(state: SessionState, summary: string, context: UpdateContext): void {
  if (!summary) return;
  const newest = newestCompactionPart(state);
  const target =
    openCompactionPart(state) ??
    (newest && awaitingCompactionSummary.has(newest.part) ? newest : undefined);
  if (target) {
    const { row, part } = target;
    const outcome = awaitingCompactionSummary.get(part) ?? { failed: false, fallback: false };
    awaitingCompactionSummary.delete(part);
    receivedCompactionSummary.add(part);
    part.content = boundText(compactionContent(summary, outcome), MAX_TOOL_OUTPUT_BYTES);
    chargeTranscript(state, jsonStringContentBytes(part.content));
    part.toolState = outcome.failed ? "failure" : "success";
    rowChanged(state, row);
    return;
  }
  receivedCompactionSummary.add(appendCompactionPart(state, summary, "success", context));
}

/** Open a boundary while the summary is still being produced. */
function applySummaryStarted(state: SessionState, context: UpdateContext): void {
  if (openCompactionPart(state)) return;
  appendCompactionPart(state, "", "pending", context);
}

/**
 * How a compaction ended, from `summary-completed` (`@cursor/sdk` 1.2.0).
 *
 * `failed` leaves the conversation unchanged. `fallback` means the model could
 * not write a summary, so Cursor kept a trimmed copy of the transcript instead:
 * context is still freed, but long messages may be cut short or left out.
 */
interface CompactionOutcome {
  failed: boolean;
  fallback: boolean;
}

// Completion and summary can arrive in either order. Weak keys keep this
// live-only bookkeeping bounded by the retained transcript, including trims.
const awaitingCompactionSummary = new WeakMap<BridgeCompactionPart, CompactionOutcome>();
const receivedCompactionSummary = new WeakSet<BridgeCompactionPart>();

export const FAILED_COMPACTION_NOTE = "Compaction failed; the conversation is unchanged";
export const FALLBACK_COMPACTION_NOTE =
  "The model could not write a summary, so Cursor kept a trimmed copy of the transcript";

function applySummaryCompleted(
  state: SessionState,
  summary: string,
  outcome: CompactionOutcome,
  context: UpdateContext,
): void {
  const open = openCompactionPart(state);
  // A `summary` that arrived first already settled the boundary, and the SDK's
  // own completion carries no text: settle that one rather than add an empty
  // second boundary.
  const target = open ?? (summary ? undefined : newestCompactionPart(state));
  if (!target) {
    const part = appendCompactionPart(
      state,
      compactionContent(summary, outcome),
      outcome.failed ? "failure" : "success",
      context,
    );
    if (summary) receivedCompactionSummary.add(part);
    else awaitingCompactionSummary.set(part, outcome);
    return;
  }
  const { row, part } = target;
  const content = compactionContent(summary || part.content, outcome);
  if (content !== part.content) {
    part.content = boundText(content, MAX_TOOL_OUTPUT_BYTES);
    chargeTranscript(state, jsonStringContentBytes(part.content));
  }
  part.toolState = outcome.failed ? "failure" : "success";
  if (summary) receivedCompactionSummary.add(part);
  if (!summary && !receivedCompactionSummary.has(part)) {
    awaitingCompactionSummary.set(part, outcome);
  }
  rowChanged(state, row);
}

function compactionContent(summary: string, outcome: CompactionOutcome): string {
  if (outcome.failed) {
    if (summary.startsWith(FAILED_COMPACTION_NOTE)) return summary;
    return summary ? `${FAILED_COMPACTION_NOTE}.\n\n${summary}` : FAILED_COMPACTION_NOTE;
  }
  if (!outcome.fallback || summary.startsWith(FALLBACK_COMPACTION_NOTE)) return summary;
  return summary ? `${FALLBACK_COMPACTION_NOTE}.\n\n${summary}` : FALLBACK_COMPACTION_NOTE;
}

/**
 * The newest boundary still waiting for its summary.
 *
 * Scanned from the end so a session with several compactions settles the one
 * that is actually open, and bounded to the current turn's rows (a compaction
 * runs between model steps, so it can sit on the row before the newest)
 * because a transcript trim can evict an older one — settling nothing is
 * better than settling the wrong boundary.
 */
function openCompactionPart(
  state: SessionState,
): { row: BridgeMessage; part: BridgeCompactionPart } | undefined {
  for (const row of rowsNewestFirst(state)) {
    for (let index = row.parts.length - 1; index >= 0; index -= 1) {
      const part = row.parts[index];
      if (part?.type === "compaction" && part.toolState === "pending") return { row, part };
    }
  }
  return undefined;
}

/** The newest boundary in the current turn's rows, settled or not. */
function newestCompactionPart(
  state: SessionState,
): { row: BridgeMessage; part: BridgeCompactionPart } | undefined {
  for (const row of rowsNewestFirst(state)) {
    for (let index = row.parts.length - 1; index >= 0; index -= 1) {
      const part = row.parts[index];
      if (part?.type === "compaction") return { row, part };
    }
  }
  return undefined;
}

function appendCompactionPart(
  state: SessionState,
  summary: string,
  toolState: BridgeCompactionPart["toolState"],
  context: UpdateContext,
): BridgeCompactionPart {
  const message = currentAssistantMessage(state);
  closeTextParts(state, context.parentTaskUseId);
  const sourcePartId = `summary:${nextPartOrdinal(message)}`;
  const part: BridgeCompactionPart = {
    type: "compaction",
    content: boundText(summary, MAX_TOOL_OUTPUT_BYTES),
    sourcePartId,
    sourceMessageId: message.id,
    createdAt: new Date().toISOString(),
    toolState,
  };
  message.parts.push(part);
  chargeNewEntry(state, part);
  rowChanged(state, message);
  return part;
}

/**
 * A message the SDK appended to the conversation itself.
 *
 * This is where a steered prompt lands, so without a row for it a steer
 * disappeared from the transcript entirely and the user was left with an
 * answer to a question they could not see.
 */
function applyAppendedUserMessage(
  state: SessionState,
  update: Extract<InteractionUpdate, { type: "user-message-appended" }>,
): void {
  // Orkestrator's own steer (`compaction-notes.ts`) is a frame and nothing else.
  const text = stripSystemInstructions(update.userMessage.text ?? "");
  if (!text) return;
  // Not the array length: trimming shrinks it, and a repeated id would make
  // two different rows look like one to every keyed consumer.
  const messageId = `appended-${randomBytes(8).toString("hex")}`;
  const part: BridgeTextPart = {
    type: "text",
    content: boundText(text, MAX_MESSAGE_TEXT_BYTES),
    sourcePartId: `${messageId}:0`,
    sourceMessageId: messageId,
    createdAt: new Date().toISOString(),
  };
  const message: BridgeMessage = {
    id: messageId,
    role: "user",
    content: part.content,
    parts: [part],
    createdAt: part.createdAt!,
  };
  state.messages.push(message);
  // Part of the turn it was steered into, so the turn's earlier rows can
  // still be found past it.
  claimTurnRow(state, message);
  chargeNewEntry(state, message);
  rowChanged(state, message);
}

/** The exact categories of one SDK usage object; undefined when it has none. */
function readDeltaUsage(usage: unknown): TurnUsage | undefined {
  if (!isObject(usage)) return undefined;
  const read: TurnUsage = {};
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ] as const) {
    const value = usage[key];
    if (typeof value === "number" && Number.isFinite(value)) read[key] = value;
  }
  return Object.keys(read).length === 0 ? undefined : read;
}

function applyTurnUsage(state: SessionState, usage: unknown): void {
  const turn = readDeltaUsage(usage);
  if (!turn) return;
  // The provider-reported turn total supersedes the heuristic deltas collected
  // for this call. A later token-delta therefore starts the next call at zero.
  state.currentTurnOutputTokenEstimate = undefined;
  // Once the run has reported a model call of its own, that call stays the
  // occupancy reading: `turn-ended` is the turn's total, which on a turn of
  // several calls is a multiple of anything the window held.
  state.currentTurnUsage =
    state.currentRunModelCalls?.last ?? mergeLatestUsage(state.currentTurnUsage, turn);
  state.currentRunDeltaUsage = sumUsage(state.currentRunDeltaUsage, turn);
  publishRunUsage(state);
}

/**
 * One model call's exact usage (`model-call-completed`, SDK 1.4.1).
 *
 * The call is the occupancy snapshot the live context gauge reads, and it is
 * exact, so it replaces the call's token-delta estimate as `turn-ended` does.
 * The calls are also summed into an accumulator of their own; publication
 * takes the larger of each category across the accumulators, so a stream that
 * reports both this and a per-call `turn-ended` counts each call once.
 */
function applyModelCallUsage(state: SessionState, usage: unknown): void {
  const call = readDeltaUsage(usage);
  if (!call) return;
  state.currentTurnOutputTokenEstimate = undefined;
  state.currentRunModelCalls = {
    total: sumUsage(state.currentRunModelCalls?.total, call),
    last: call,
  };
  state.currentTurnUsage = call;
  publishRunUsage(state);
}

/** Publish usage from runtimes that report it only on the run message stream. */
export function applyStreamUsage(state: SessionState, total: TurnUsage, latest: TurnUsage): void {
  state.currentTurnOutputTokenEstimate = undefined;
  state.currentRunStreamUsage = total;
  // The stream's usage message is built from `turn-ended`; see `applyTurnUsage`.
  state.currentTurnUsage = state.currentRunModelCalls?.last ?? latest;
  publishRunUsage(state);
}

function applyTokenDelta(state: SessionState, value: unknown): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return;
  const tokens = Math.floor(value);
  if (tokens === 0) return;
  state.currentTurnOutputTokenEstimate = Math.min(
    Number.MAX_SAFE_INTEGER,
    (state.currentTurnOutputTokenEstimate ?? 0) + tokens,
  );
  state.currentRunUsageUpdatedAt = new Date().toISOString();
  // Like exact usage-only updates, a token estimate must advance the snapshot
  // revision so pollers can observe it even when no transcript text changed.
  sessionChanged(state);
}

const usageKeys = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "totalTokens",
] as const;

function mergeLatestUsage(current: TurnUsage | undefined, next: TurnUsage): TurnUsage {
  const merged = { ...current, ...next };
  if (next.totalTokens === undefined) delete merged.totalTokens;
  return merged;
}

function sumUsage(current: TurnUsage | undefined, next: TurnUsage): TurnUsage {
  const summed: TurnUsage = {};
  for (const key of usageKeys) {
    if (key === "totalTokens") continue;
    if (current?.[key] !== undefined || next[key] !== undefined) {
      summed[key] = (current?.[key] ?? 0) + (next[key] ?? 0);
    }
  }
  if (Object.keys(summed).length === 0) {
    summed.totalTokens = (current?.totalTokens ?? 0) + (next.totalTokens ?? 0);
  }
  return summed;
}

export function usageLowerBound(...sources: Array<TurnUsage | undefined>): TurnUsage | undefined {
  const present = sources.filter((source): source is TurnUsage => source !== undefined);
  if (present.length === 0) return undefined;
  const lowerBound: TurnUsage = {};
  for (const key of usageKeys) {
    const values = present.flatMap((source) => (source[key] === undefined ? [] : [source[key]]));
    if (values.length > 0) lowerBound[key] = Math.max(...values);
  }
  return lowerBound;
}

function publishRunUsage(state: SessionState): void {
  const projected = usageLowerBound(
    state.currentRunDeltaUsage,
    state.currentRunStreamUsage,
    state.currentRunModelCalls?.total,
  );
  if (!projected) return;
  state.currentRunUsage = projected;
  state.currentRunUsageUpdatedAt = new Date().toISOString();
  // Token-only updates otherwise leave the revision unchanged, so a consumer
  // watching snapshots by revision would not know that the live meter moved.
  sessionChanged(state);
}

/**
 * The assistant row the current model step is writing into, created on first
 * use.
 *
 * Deliberately lazy: a step that produces nothing but tool calls still needs a
 * carrier, but a turn that fails before producing anything — or a step
 * boundary nothing follows — should not leave an empty bubble in the
 * transcript.
 */
export function currentAssistantMessage(state: SessionState): BridgeMessage {
  const last = state.messages[state.messages.length - 1];
  if (last?.role === "assistant" && last.id === state.currentAssistantMessageId) return last;
  const message: BridgeMessage = {
    id: randomBytes(12).toString("hex"),
    role: "assistant",
    content: "",
    parts: [],
    createdAt: new Date().toISOString(),
    ...(state.composer.selectedModelId ? { modelId: state.composer.selectedModelId } : {}),
    // A workflow keeps a plan-mode session read-only for its sandbox (a
    // pipeline or graph reviewer). Its read-only turns carry their own task,
    // so their rows say explicitly that there is no plan to approve, which
    // also stops a client inferring one from a `createPlan` call.
    ...(state.composer.selectedModeId === "plan" ? { planReview: state.readOnly !== true } : {}),
  };
  state.messages.push(message);
  claimTurnRow(state, message);
  state.currentAssistantMessageId = message.id;
  // The step's own blocks belong to the row that opened them. A sub-agent's
  // stay open: they live on its launch card's row, which outlasts the step.
  closeTextParts(state, undefined);
  chargeNewEntry(state, message);
  return message;
}

/**
 * Close the row the previous model step wrote, so the next step opens its own.
 *
 * The next row is still created lazily, so a boundary reported twice (a
 * `turn-ended` and a `step-started` for the same call) or one nothing follows
 * costs no empty row. A row with nothing in it yet stays current.
 */
function endAssistantStep(state: SessionState): void {
  const last = state.messages.at(-1);
  if (last && last.id === state.currentAssistantMessageId && last.parts.length === 0) return;
  state.currentAssistantMessageId = undefined;
}

/** The transcript's note that a resume fell back. Fixed text, never the SDK's error. */
export const RESUME_FELL_BACK_NOTICE =
  "Could not resume the previous Cursor conversation, so a new one was started. The agent does not remember the earlier messages.";

/**
 * Tell the user, in the transcript, that the agent forgot the conversation.
 *
 * Written where `session.resume-fell-back` is logged. An attach runs before a
 * turn records anything, so this is its own row between turns and never a
 * turn's row: the agent did not say it. It rides in the rendered transcript
 * the state file keeps, and the prompt's persistence barrier publishes it with
 * the replacement agent's id, so a reload or a restart still shows it.
 */
export function appendResumeFallbackNotice(state: SessionState): void {
  appendStatusRow(state, RESUME_FELL_BACK_NOTICE, "warning");
}

/**
 * The row that stands for an interrupted turn, written once when the turn
 * ends: `interruption` says who stopped it (Stop = `user`, the bridge's turn
 * budget = `system`, a close = `session`, the run ending on its own as
 * cancelled = `provider`), and `content` is the shared wording for it, which
 * older renderers show as is. It rides in the persisted transcript, so a
 * restart restores it with the rest.
 */
export function appendInterruptionNotice(
  state: SessionState,
  interruption: NativeAgentInterruption,
): void {
  appendStatusRow(state, interruptionNoticeText(interruption), "info", {
    interruption: { ...interruption },
  });
}

/** A status line on a row of its own, between turns. */
function appendStatusRow(
  state: SessionState,
  content: string,
  severity: NonNullable<BridgeStatusPart["severity"]>,
  extra: Pick<BridgeStatusPart, "interruption"> = {},
): void {
  closeTextParts(state, undefined);
  state.currentAssistantMessageId = undefined;
  const messageId = randomBytes(12).toString("hex");
  const createdAt = new Date().toISOString();
  const part: BridgeStatusPart = {
    type: "status",
    content,
    severity,
    sourcePartId: `${messageId}:0`,
    sourceMessageId: messageId,
    createdAt,
    ...extra,
  };
  const message: BridgeMessage = {
    id: messageId,
    role: "assistant",
    content,
    parts: [part],
    createdAt,
  };
  state.messages.push(message);
  chargeNewEntry(state, message);
  rowChanged(state, message);
}

/**
 * Finish prose the stream cut short, on the row that holds its start.
 *
 * The run's terminal text can complete what streamed before the stream went
 * quiet, and a step boundary may have passed since: written as a delta, the
 * missing end would open a row of its own and split one sentence across two
 * bubbles. It extends the row's last block of prose instead, wherever that row
 * now sits among the turn's rows.
 */
export function completeStreamedProse(state: SessionState, row: BridgeMessage, text: string): void {
  if (!text) return;
  let block: BridgeTextPart | undefined;
  for (let index = row.parts.length - 1; index >= 0 && !block; index -= 1) {
    const part = row.parts[index]!;
    if (part.type === "text" && !part.parentTaskUseId) block = part;
  }
  if (block) {
    const before = block.content;
    block.content = appendBounded(block, block.content, text);
    chargeAppended(state, before, block.content);
  } else {
    const part: BridgeTextPart = {
      type: "text",
      content: text,
      sourcePartId: `${row.id}:${nextPartOrdinal(row)}`,
      sourceMessageId: row.id,
      createdAt: new Date().toISOString(),
    };
    row.parts.push(part);
    chargeNewEntry(state, part);
  }
  const before = row.content;
  row.content = appendBounded(row, row.content, text);
  chargeAppended(state, before, row.content);
  if (state.currentTurnOutput !== null) {
    state.currentTurnOutput = appendTurnOutput(row, state.currentTurnOutput, text);
  }
  rowChanged(state, row);
}

/**
 * End the step being written when the model must have been called again
 * after it: its row ends in a tool call or a compaction, so whatever the run
 * says next is a later step's, on a row of its own. A row still ending in
 * prose or reasoning stays open, because text that follows those can be the
 * same call's.
 */
export function endStepBeforeAnswer(state: SessionState): void {
  const last = state.messages.at(-1);
  if (!last || last.id !== state.currentAssistantMessageId) return;
  for (let index = last.parts.length - 1; index >= 0; index -= 1) {
    const part = last.parts[index]!;
    // A sub-agent's output and a call's own progress or image say nothing
    // about where this step's prose ended.
    if ("parentTaskUseId" in part && part.parentTaskUseId) continue;
    if (part.type === "progress" || part.type === "image") continue;
    if (part.type === "tool-invocation" || part.type === "compaction") {
      state.currentAssistantMessageId = undefined;
    }
    return;
  }
}

/**
 * The current turn's rows, newest first. Late updates search these and
 * nothing older: a run that has ended can patch nothing, and an evicted row is
 * simply not found.
 */
function* rowsNewestFirst(state: SessionState): Generator<BridgeMessage> {
  const start = writableStartIndex(state);
  for (let index = state.messages.length - 1; index >= start; index -= 1) {
    yield state.messages[index]!;
  }
}

/**
 * The row a sub-agent's activity is filed under: the one holding its launch
 * card.
 *
 * The parent keeps working while a background child runs, so by the time the
 * child reports again the newest row usually belongs to a later step. Looked
 * up once and remembered for the turn, since a child streams token by token.
 * When the card is gone — a trim evicted it — the activity goes to the current
 * row, as it always did, and stays there.
 */
function subagentRow(state: SessionState, parentTaskUseId: string): BridgeMessage {
  const remembered = rememberedOwnerRow(state, parentTaskUseId);
  if (remembered) return remembered;
  const row = findToolPart(state, parentTaskUseId)?.message ?? currentAssistantMessage(state);
  rememberOwnerRow(state, parentTaskUseId, row);
  return row;
}

/**
 * The card for a call, wherever in the current turn's rows it is.
 *
 * Answered from the turn's call index (`indexToolCall`), which names the row
 * a newest-first scan would stop at, so a new call costs one row's parts
 * rather than the whole turn's. The scan remains for what the index cannot
 * answer: a restored transcript with no turn, an index that had to forget
 * entries, or a card a trim took out of a row that is still there.
 */
function findToolPart(
  state: SessionState,
  callId: string,
): { message: BridgeMessage; part: BridgeToolPart } | undefined {
  const indexed = indexedToolCallRow(state, callId);
  if (indexed === null) return undefined;
  if (indexed) {
    const part = toolPartIn(indexed, callId);
    if (part) return { message: indexed, part };
  }
  return scanToolPart(state, callId);
}

function toolPartIn(message: BridgeMessage, callId: string): BridgeToolPart | undefined {
  for (let index = message.parts.length - 1; index >= 0; index -= 1) {
    const part = message.parts[index]!;
    if (part.type === "tool-invocation" && part.toolUseId === callId) return part;
  }
  return undefined;
}

function scanToolPart(
  state: SessionState,
  callId: string,
): { message: BridgeMessage; part: BridgeToolPart } | undefined {
  for (const message of rowsNewestFirst(state)) {
    const part = toolPartIn(message, callId);
    if (part) return { message, part };
  }
  return undefined;
}

function openTextKey(kind: "text" | "thinking", parentTaskUseId: string | undefined): string {
  return `${kind}\u0000${parentTaskUseId ?? ""}`;
}

/**
 * The part this delta should continue, or undefined to start a new one.
 *
 * Tracked explicitly rather than by looking at the trailing part, because
 * Cursor interleaves reasoning and prose freely: a single `thinking-delta`
 * landing between two `text-delta`s would make the trailing part the wrong
 * kind, and every subsequent chunk would open yet another block. The result is
 * a transcript chopped mid-sentence into dozens of alternating fragments.
 *
 * Keyed by sub-agent as well as kind, so a child's prose never continues the
 * parent's.
 */
function openTextPart(
  state: SessionState,
  message: BridgeMessage,
  kind: "text" | "thinking",
  parentTaskUseId: string | undefined,
): BridgeTextPart | undefined {
  const sourcePartId = state.openTextParts.get(openTextKey(kind, parentTaskUseId));
  if (!sourcePartId) return undefined;
  // Newest first: the open block is almost always at or near the end.
  for (let index = message.parts.length - 1; index >= 0; index -= 1) {
    const part = message.parts[index]!;
    if (part.type === kind && part.sourcePartId === sourcePartId) return part;
  }
  // The part was trimmed, or belongs to an earlier message. Either way it can
  // no longer be appended to.
  return undefined;
}

/**
 * Stop appending to the open blocks of this scope.
 *
 * Called when something discrete interrupts the prose — a completed reasoning
 * block, or a tool call, which the renderer shows as its own card. Without
 * this, text produced after a tool call would be folded back into the
 * paragraph that preceded it and appear above the card that caused it.
 */
function closeTextParts(state: SessionState, parentTaskUseId: string | undefined): void {
  state.openTextParts.delete(openTextKey("text", parentTaskUseId));
  state.openTextParts.delete(openTextKey("thinking", parentTaskUseId));
}

/**
 * The newest card of this tool in this scope, when it is still running.
 *
 * A command can outlive the step that started it, so the search spans the
 * current turn's rows; the first matching card decides, exactly as it did
 * within one row.
 */
function trailingPendingToolPart(
  state: SessionState,
  toolName: string,
  parentTaskUseId: string | undefined,
): { message: BridgeMessage; part: BridgeToolPart } | undefined {
  // A lookup only: a delta with no card to land on must not open a row.
  const rows = parentTaskUseId
    ? [
        rememberedOwnerRow(state, parentTaskUseId) ??
          findToolPart(state, parentTaskUseId)?.message ??
          state.messages.at(-1),
      ]
    : rowsNewestFirst(state);
  for (const message of rows) {
    if (!message) continue;
    for (let index = message.parts.length - 1; index >= 0; index -= 1) {
      const part = message.parts[index]!;
      if (part.type !== "tool-invocation") continue;
      if (part.toolName !== toolName || part.parentTaskUseId !== parentTaskUseId) continue;
      return part.toolState === "pending" ? { message, part } : undefined;
    }
  }
  return undefined;
}

/**
 * The card for this call, wherever the turn put it; a new one on the row its
 * scope writes to when there is none. Never a second card for one call.
 */
function upsertToolPart(
  state: SessionState,
  callId: string,
  parentTaskUseId: string | undefined,
): { message: BridgeMessage; part: BridgeToolPart } {
  if (parentTaskUseId) {
    // A child's cards sit beside its launch card, never anywhere else.
    const message = subagentRow(state, parentTaskUseId);
    for (const part of message.parts) {
      if (part.type === "tool-invocation" && part.toolUseId === callId) return { message, part };
    }
    return { message, part: createToolPart(state, message, callId, parentTaskUseId) };
  }
  const found = findToolPart(state, callId);
  if (found) return found;
  const message = currentAssistantMessage(state);
  return { message, part: createToolPart(state, message, callId, undefined) };
}

function createToolPart(
  state: SessionState,
  message: BridgeMessage,
  callId: string,
  parentTaskUseId: string | undefined,
): BridgeToolPart {
  const part: BridgeToolPart = {
    type: "tool-invocation",
    content: "",
    sourcePartId: `${message.id}:${nextPartOrdinal(message)}`,
    sourceMessageId: message.id,
    toolUseId: callId,
    createdAt: new Date().toISOString(),
    ...(parentTaskUseId ? { parentTaskUseId } : {}),
  };
  message.parts.push(part);
  indexToolCall(state, callId, message);
  chargeNewEntry(state, part);
  noteNestedPart(parentTaskUseId, message);
  return part;
}

const toolPartSizes = new EncodedObjectSizes();

/**
 * Charge only what a patch added.
 *
 * Tool cards are rewritten in place on every streaming frame, so billing the
 * whole part each time would re-charge a one-megabyte diff per frame and force
 * a full transcript re-serialization behind it. The measurement itself skips
 * string fields that did not change and pays only the new suffix of one that
 * grew.
 */
function chargeToolPart(state: SessionState, part: BridgeToolPart): void {
  const source = toolSourceStates.get(part) ?? {};
  const size = toolPartSizes.measure(part);
  chargeTranscript(state, Math.max(0, size - (source.chargedBytes ?? 0)));
  source.chargedBytes = size;
  toolSourceStates.set(part, source);
}

/**
 * Charge a new message or part at its exact encoded size plus the separator it
 * adds to its array. New entries are small skeletons or a single delta, so
 * measuring them costs what appending them did.
 */
function chargeNewEntry(state: SessionState, entry: object): void {
  chargeTranscript(state, encodedJsonBytes(entry) + 1);
}

/**
 * Charge what an append added to a string field, returning the charge.
 *
 * `appendBounded` only ever extends its input (or returns it unchanged once
 * saturated), so the suffix past the old length is exactly what was written.
 * Comparing prefixes instead would cost a multi-megabyte scan per token.
 */
function chargeAppended(state: SessionState, before: string, after: string): number {
  if (after === before) return 0;
  const added =
    after.length >= before.length
      ? jsonStringContentBytes(after.slice(before.length))
      : jsonStringContentBytes(after);
  chargeTranscript(state, added);
  return added;
}

function readText(value: unknown): string {
  return typeof value === "string" ? value : "";
}
