import { redactRemoteShellPart } from "@orkestrator/protocol/remote-shell-redaction";
import {
  MAX_ACTIVE_SUBAGENTS_PER_SESSION,
  MAX_CHILD_PARTS_PER_CALL,
  MAX_MESSAGES,
  MAX_PARTS_PER_MESSAGE,
  MAX_TOOL_ID_BYTES,
  MAX_TOOL_NAME_BYTES,
  MAX_TOOL_TITLE_BYTES,
  TRANSCRIPT_CHECK_INTERVAL_BYTES,
  trimmedToolCalls,
  acpToolSourceStates,
  isObject,
  provider,
  type ActiveSubagentDescriptor,
  type AcpToolSourceState,
  type BridgeMessage,
  type BridgeMessagePart,
  type BridgeToolPart,
  type CursorTodoItem,
  type CursorTodoStatus,
  type JsonObject,
  type SessionState,
  CURSOR_TODO_STATUSES,
} from "./acp-context.js";
import {
  boundTranscript,
  boundedString,
  boundedNullableString,
  boundedToolArguments,
  aggregateAcpToolDiffs,
  failTranscriptLimit,
  mapAcpToolState,
  rememberTrimmedToolCalls,
  trimPartsTo,
  turnRequiresCompleteOutput,
  toolArgumentPath,
  toolCallContentDiffs,
  toolCallContentText,
  toolCallLocationPath,
  stringifyToolPayload,
  truncateUtf8,
} from "./acp-transcript.js";
import { schedulePersist, scheduleStreamingPersist } from "./acp-persist-writer.js";
import { formatAcpProviderError } from "./acp-errors.js";
import { EncodedObjectSizes } from "@orkestrator/protocol/node/transcript-budget";
import {
  currentAssistantMessage,
  droppedToolCall,
  findToolPart,
  findTurnPart,
  noteMessageMutation,
  forgetRowSize,
  notePartMutation,
  toolPartIn,
  turnStartIndex,
} from "./acp-rows.js";
import { markStateChanged, markTranscriptChanged } from "./acp-state-revision.js";
import {
  ANTIGRAVITY_PROVIDER_ID,
  antigravityCommandExitCode,
  antigravityCommandExitError,
  antigravityCommandFailureCode,
  antigravityUpdateStepsFrame,
  restoreAntigravityCommandFailureCode,
} from "./antigravity-acp.js";

export function pushToolPart(
  state: SessionState,
  owner: BridgeMessage,
  part: BridgeToolPart,
  isInitial: boolean,
): boolean {
  const trimmed = trimmedToolCalls.get(owner);
  if (trimmed?.has(part.toolUseId)) {
    // This call's part was dropped on purpose. Rebuilding it from one late
    // update would append an empty `Tool call` *after* the notice saying
    // those steps went, with none of the title, arguments or output the
    // original carried. A genuinely new call reusing the id still starts.
    if (!isInitial) return false;
    trimmed.delete(part.toolUseId);
  }
  if (part.parentTaskUseId !== undefined) {
    shedNestedParts(state, owner, part.parentTaskUseId, MAX_CHILD_PARTS_PER_CALL - 1);
    // Several calls' children can still fill the row between them. They make
    // room among themselves, never by trimming the row's own cards.
    const over = owner.parts.length - (MAX_PARTS_PER_MESSAGE - 1);
    if (over > 0) {
      const nested = owner.parts.filter(isNestedToolPart).length;
      shedNestedParts(state, owner, undefined, nested - over);
    }
  }
  if (owner.parts.length >= MAX_PARTS_PER_MESSAGE) {
    if (turnRequiresCompleteOutput(state)) {
      failTranscriptLimit(state);
      return false;
    }
    state.droppedParts += trimPartsTo(owner, MAX_PARTS_PER_MESSAGE - 1);
    state.transcriptTruncated = true;
  }
  owner.parts.push(part);
  return true;
}

function isNestedToolPart(part: BridgeMessagePart): part is BridgeToolPart {
  return part.type === "tool-invocation" && part.parentTaskUseId !== undefined;
}

/**
 * Drop the oldest nested parts of `owner` launched by `parentTaskUseId` (by
 * any call when undefined) until at most `keep` remain, settled ones first.
 *
 * A subagent's calls join the row holding its launch card, and a long one
 * would otherwise grow that row to the part cap: the front trim then took the
 * launch card itself, later children went to the trailing row, the launch's
 * completion was dropped as an update for a trimmed call, and a structured
 * turn failed outright. Shedding is display only and never fails a turn: the
 * active-subagent registry holds the lifecycle, and the shed ids are recorded
 * like a trim's so a late update for one is dropped rather than rebuilt as an
 * empty card.
 */
function shedNestedParts(
  state: SessionState,
  owner: BridgeMessage,
  parentTaskUseId: string | undefined,
  keep: number,
): void {
  const nested: number[] = [];
  owner.parts.forEach((part, index) => {
    if (!isNestedToolPart(part)) return;
    if (parentTaskUseId === undefined || part.parentTaskUseId === parentTaskUseId) {
      nested.push(index);
    }
  });
  const excess = nested.length - Math.max(0, keep);
  if (excess <= 0) return;
  const shed = new Set<number>();
  for (const settledOnly of [true, false]) {
    for (const index of nested) {
      if (shed.size >= excess) break;
      if (settledOnly && !isSettledToolPart(owner.parts[index] as BridgeToolPart)) continue;
      shed.add(index);
    }
  }
  const removed: BridgeMessagePart[] = [];
  for (let index = owner.parts.length - 1; index >= 0; index -= 1) {
    if (shed.has(index)) removed.unshift(...owner.parts.splice(index, 1));
  }
  rememberTrimmedToolCalls(owner, removed);
  // The owner can be an older row, and a push that then fails the turn
  // reaches no mutation note.
  forgetRowSize(state, owner);
  state.droppedParts += removed.length;
  state.transcriptTruncated = true;
}

const toolPartSizes = new EncodedObjectSizes();

/**
 * Bill the rendered part against the transcript dirty counter and persist.
 * Returns false when a structured turn had to fail because bounding dropped
 * current-message content.
 */
export function commitToolPartMutation(
  state: SessionState,
  part: BridgeToolPart,
  source: AcpToolSourceState,
): boolean {
  markTranscriptChanged(state);
  notePartMutation(state, part);
  // Unchanged string fields cost nothing and a grown one only its suffix; see
  // `EncodedObjectSizes`.
  const serializedBytes = toolPartSizes.measure(part);
  state.uncheckedTranscriptBytes += Math.max(0, serializedBytes - (source.chargedBytes ?? 0));
  source.chargedBytes = serializedBytes;
  const transcriptTruncated =
    state.messages.length > MAX_MESSAGES ||
    state.uncheckedTranscriptBytes >= TRANSCRIPT_CHECK_INTERVAL_BYTES
      ? boundTranscript(state)
      : false;
  if (transcriptTruncated && turnRequiresCompleteOutput(state)) {
    failTranscriptLimit(state);
    return false;
  }
  scheduleStreamingPersist();
  return true;
}

/** The registry owns its original launch even if a duplicate card exists. */
function activeSubagentLaunch(
  state: SessionState,
  toolUseId: string,
): { owner: BridgeMessage; part: BridgeToolPart } | undefined {
  if (!state.activeSubagentToolIds.has(toolUseId)) return undefined;
  for (const owner of state.messages) {
    for (const part of owner.parts) {
      if (
        part.type === "tool-invocation" &&
        part.toolUseId === toolUseId &&
        part.agentState === "active"
      )
        return { owner, part };
    }
  }
  return undefined;
}

/**
 * Upsert a tool part from a `tool_call` / `tool_call_update` frame. Returns the
 * part once the update is committed, so the caller can follow the call's
 * lifecycle (see `acp-command-changes.ts`); undefined when nothing was.
 */
export function applyToolCallUpdate(
  state: SessionState,
  update: JsonObject,
  isInitial: boolean,
): BridgeToolPart | undefined {
  if (typeof update.toolCallId !== "string") return undefined;
  const toolCallId = truncateUtf8(update.toolCallId, MAX_TOOL_ID_BYTES);
  if (!toolCallId) return undefined;

  // Each model response is its own row (see `acp-rows.ts`), so the call may
  // sit on any row of the turn, and a late update for a call the turn has
  // moved past is common rather than exceptional. Looking only at the trailing
  // row rebuilt such a call as a second, empty `Tool call` there. The current
  // turn is searched first: an agent may reuse an id in a later turn, so an
  // earlier turn's card is taken only for work still running there (see
  // `continuesAcrossTurns`). A new call looks back only for a background
  // child, or a call nested under one, outliving the turn that launched it.
  const parentTaskUseId = acpParentTaskUseId(update);
  const nestedUnder =
    parentTaskUseId && parentTaskUseId !== toolCallId ? parentTaskUseId : undefined;
  let found =
    activeSubagentLaunch(state, toolCallId) ??
    findToolPart(state, toolCallId, turnStartIndex(state));
  if (
    !found &&
    (!isInitial ||
      state.activeSubagentToolIds.has(toolCallId) ||
      (nestedUnder !== undefined && state.activeSubagentToolIds.has(nestedUnder)))
  ) {
    const earlier = findToolPart(state, toolCallId);
    if (
      earlier &&
      continuesAcrossTurns(state, earlier.part, isInitial) &&
      !(
        isInitial &&
        !state.activeSubagentToolIds.has(toolCallId) &&
        namesAnotherCall(update, earlier.part)
      )
    ) {
      found = earlier;
    }
  }
  let part = found?.part;
  // Active ids belong to their launch until settlement. A differently named
  // initial call is ambiguous reuse, not authority to replace that launch.
  if (
    part &&
    isInitial &&
    state.activeSubagentToolIds.has(toolCallId) &&
    found !== undefined &&
    state.messages.indexOf(found.owner) < turnStartIndex(state) &&
    namesAnotherCall(update, part)
  )
    return part;

  // An evicted launch is settled through the authoritative registry instead
  // of being rebuilt as a context-free ghost part.
  if (!part && !isInitial && state.activeSubagentToolIds.has(toolCallId)) {
    if (settleEvictedSubagentFromToolUpdate(state, toolCallId, update)) {
      markTranscriptChanged(state);
      schedulePersist();
    }
    return undefined;
  }
  // The same holds for any call a trim or an evicted row took with it.
  if (!part && droppedToolCall(state, toolCallId, isInitial)) return undefined;

  if (!part) {
    // A nested call joins the row holding the call that launched it, so a
    // child's steps stay with their parent card however far the turn has
    // moved on since. One already there is this call resent, not a new one.
    const parent = nestedUnder ? findToolPart(state, nestedUnder) : undefined;
    let owner = parent?.owner ?? currentAssistantMessage(state);
    part = parent ? toolPartIn(parent.owner, toolCallId) : undefined;
    // Grok often emits ACP `plan` before the matching `todo_write` tool_call.
    // Retarget the synthetic plan part, on whichever row of the turn holds
    // it, so the turn still has one checklist.
    if (!part && todoToolNameFromUpdate(update)) {
      const synthetic = findTurnPart(
        state,
        (messagePart): messagePart is BridgeToolPart =>
          messagePart.type === "tool-invocation" && messagePart.toolUseId === ACP_PLAN_TOOL_USE_ID,
      );
      if (synthetic) {
        synthetic.part.toolUseId = toolCallId;
        synthetic.part.sourcePartId = `tool:${toolCallId}`;
        owner = synthetic.owner;
        part = synthetic.part;
      }
    }
    if (!part) {
      part = {
        type: "tool-invocation",
        content: "Tool call",
        sourcePartId: `tool:${toolCallId}`,
        sourceMessageId: owner.id,
        toolUseId: toolCallId,
        toolState: "pending",
        createdAt: new Date().toISOString(),
        // Set before the push, which holds each launch's children to a bound.
        ...(nestedUnder ? { parentTaskUseId: nestedUnder } : {}),
      };
      if (!pushToolPart(state, owner, part, isInitial)) return undefined;
    }
  }

  const source = ensureAcpToolSource(part, isInitial ? "pending" : undefined);
  applyAcpToolSourcePatch(source, update);
  absorbCursorTodosFromToolArgs(state, source, update);
  renderAcpToolSource(part, source);
  if (part.agentState === "finished" || part.agentState === "failed") {
    stampSubagentRuntimeDuration(part);
  }
  if (nestedUnder) part.parentTaskUseId = nestedUnder;
  syncActiveSubagentTool(state, part);

  if (!commitToolPartMutation(state, part, source)) return undefined;

  return part;
}

/**
 * Whether a new `tool_call` reusing a running call's id is a different call.
 * A resend repeats the call's title; an agent that reuses per-turn ids for
 * new work names that work instead. An id still registered as active remains
 * owned by its launch, so an ambiguous initial reuse cannot overwrite it.
 */
function namesAnotherCall(update: JsonObject, part: BridgeToolPart): boolean {
  const title = boundedString(update.title, MAX_TOOL_TITLE_BYTES)?.trim();
  return (
    title !== undefined &&
    title.length > 0 &&
    title !==
      boundedString(
        acpToolSourceStates.get(part)?.title ?? part.toolTitle,
        MAX_TOOL_TITLE_BYTES,
      )?.trim()
  );
}

/**
 * Whether a call found only in an earlier turn is still that call, rather
 * than an id the agent reused. Work still running is: an unsettled card a
 * late update completes, a background child, and a call nested under one.
 * A settled card is history, so an update for its id starts a card of its
 * own in the current turn instead of rewriting a finished one.
 */
function continuesAcrossTurns(
  state: SessionState,
  part: BridgeToolPart,
  isInitial: boolean,
): boolean {
  if (state.activeSubagentToolIds.has(part.toolUseId)) return true;
  if (part.parentTaskUseId !== undefined && state.activeSubagentToolIds.has(part.parentTaskUseId)) {
    return true;
  }
  return !isInitial && !isSettledToolPart(part);
}

export function isSettledToolPart(part: BridgeToolPart): boolean {
  return part.toolState === "success" || part.toolState === "failure";
}

/**
 * Nested child tools name their launch call through several vendor `_meta`
 * shapes. The standard ACP schema has no parent field, so this is best-effort
 * capture of ids the frontend already groups on.
 */
export function acpParentTaskUseId(update: JsonObject): string | undefined {
  const candidates: unknown[] = [update.parentToolCallId, update.parent_tool_call_id];
  if (isObject(update._meta)) {
    candidates.push(update._meta.parentToolCallId, update._meta.parent_tool_call_id);
    const claudeCode = isObject(update._meta.claudeCode) ? update._meta.claudeCode : undefined;
    if (claudeCode) {
      candidates.push(claudeCode.parentToolUseId, claudeCode.parent_tool_use_id);
    }
  }
  for (const candidate of candidates) {
    const value = boundedString(candidate, MAX_TOOL_ID_BYTES)?.trim();
    if (value) return value;
  }
  return undefined;
}

export function applyAcpToolSourcePatch(source: AcpToolSourceState, update: JsonObject): void {
  if ("title" in update) {
    source.title = boundedNullableString(update.title, MAX_TOOL_TITLE_BYTES);
  }
  if ("name" in update) {
    source.explicitName = boundedNullableString(update.name, MAX_TOOL_NAME_BYTES);
  }
  if ("kind" in update) {
    source.kind = boundedNullableString(update.kind, MAX_TOOL_NAME_BYTES);
  }
  if ("_meta" in update && isObject(update._meta)) {
    const toolMeta = isObject(update._meta["x.ai/tool"]) ? update._meta["x.ai/tool"] : undefined;
    if (toolMeta) {
      source.metadataName = boundedString(toolMeta.name, MAX_TOOL_NAME_BYTES)?.trim();
      source.metadataKind = boundedString(toolMeta.kind, MAX_TOOL_NAME_BYTES)?.trim();
      // Grok names tools in `_meta["x.ai/tool"]`, not `name`. Promote a todo
      // tool so a synthetic ACP `plan` row (`todo_list`) becomes `todo_write`
      // when the matching call arrives, instead of keeping the plan label.
      if (isAcpTodosToolName(source.metadataName)) {
        source.explicitName = source.metadataName;
      }
    }
  }
  if ("rawInput" in update) {
    if (isObject(update.rawInput)) {
      source.inputName = boundedString(update.rawInput._toolName, MAX_TOOL_NAME_BYTES);
      source.toolArgs = preserveTaskLaunchArgs(
        source.toolArgs,
        boundedToolArguments(update.rawInput),
      );
    } else {
      source.inputName = undefined;
      source.toolArgs = undefined;
    }
  }
  if ("status" in update) {
    // `null` is ACP's explicit "clear this field". An unrecognised status — a
    // value a future protocol revision adds — is not: dropping the state there
    // would leave a part that renders no state at all and that
    // `reconcileStaleToolParts` can never settle. Keep what we already knew.
    const mapped = mapAcpToolState(update.status);
    if (mapped !== undefined) source.toolState = mapped;
    else if (update.status === null) source.toolState = undefined;
  }
  if ("content" in update) {
    source.contentOutput = toolCallContentText(update.content);
    source.contentDiffs = toolCallContentDiffs(update.content);
  }
  if ("locations" in update) {
    source.locationPath = toolCallLocationPath(update.locations);
  }
  if ("rawOutput" in update) {
    source.rawOutput =
      update.rawOutput === null ? undefined : stringifyToolPayload(update.rawOutput);
    // Merged like the rest: a frame without `rawOutput` keeps the code.
    if (provider === ANTIGRAVITY_PROVIDER_ID) {
      source.commandExitCode = antigravityCommandExitCode(update.rawOutput);
    }
  }
}

/** Grok's deferred-tool wrapper; the tool it runs is in `rawInput.tool_name`. */
export const GROK_USE_TOOL = "use_tool";

/**
 * The call a Grok `use_tool` wrapper runs: the wrapped tool's own name
 * (`orkestrator__publish_artifact`) and its arguments from `tool_input`, an
 * object or a JSON string. Rendering the wrapper itself left every deferred
 * MCP call named `use_tool` with its real arguments one level down, so no
 * reader could tell which tool ran or read its arguments. The source keeps
 * the wrapper input, which permission requests still read.
 */
export function grokWrappedToolCall(
  source: Pick<AcpToolSourceState, "explicitName" | "inputName" | "metadataName" | "toolArgs">,
): { name: string; args: JsonObject | undefined } | undefined {
  // Grok names the wrapper in `_meta["x.ai/tool"]`; a part persisted before
  // wrappers were unwrapped carries `use_tool` as its own name instead.
  const wrapper = [source.metadataName, source.explicitName, source.inputName].some(
    (name) => name?.trim() === GROK_USE_TOOL,
  );
  if (!wrapper || !source.toolArgs) return undefined;
  const name = boundedString(source.toolArgs.tool_name, MAX_TOOL_NAME_BYTES)?.trim();
  if (!name) return undefined;
  let input: unknown = source.toolArgs.tool_input;
  if (typeof input === "string") {
    // Already within the wrapper's argument bound (`boundedToolArguments`).
    try {
      input = JSON.parse(input) as unknown;
    } catch {
      input = undefined;
    }
  }
  return { name, args: isObject(input) ? boundedToolArguments(input) : undefined };
}

export function renderAcpToolSource(part: BridgeToolPart, source: AcpToolSourceState): void {
  const wrapped = grokWrappedToolCall(source);
  const toolName =
    wrapped?.name ?? source.explicitName ?? source.inputName ?? source.metadataName ?? source.kind;
  setOptionalPartField(part, "toolTitle", source.title);
  setOptionalPartField(part, "toolName", toolName);
  setOptionalPartField(
    part,
    "toolArgs",
    wrapped ? wrapped.args : mergeCursorTaskArgs(source.toolArgs, source.cursorTask),
  );
  // Antigravity reports a command that exited non-zero as `completed`. The
  // card shows it failed; `source.toolState` keeps the wire status, so a later
  // frame re-derives this rather than inheriting it.
  const exitFailure = antigravityCommandFailureCode(source);
  setOptionalPartField(part, "commandFailureCode", exitFailure);
  setOptionalPartField(part, "toolState", exitFailure === undefined ? source.toolState : "failure");
  part.content = source.title ?? toolName ?? "Tool call";

  const output = source.contentOutput ?? source.rawOutput;
  setOptionalPartField(part, "toolOutput", output);
  // Cursor puts `isBackground` in rawOutput even when it also supplies a
  // human-readable content block. That flag is launch mode, not liveness —
  // a later `status: "completed"` in the same object is the child's end.
  // Grok carries the equivalent signal in the Task input and later sends
  // separate subagent lifecycle notifications.
  source.agentState = acpSubagentState(source, source.rawOutput ?? output);
  setOptionalPartField(part, "agentState", source.agentState);
  if (source.agentState === "active") {
    omitActiveSpawnDuration(part, source);
  }
  setOptionalPartField(
    part,
    "toolError",
    exitFailure !== undefined
      ? antigravityCommandExitError(exitFailure)
      : source.toolState === "failure"
        ? (output ?? "Tool call failed")
        : source.agentState === "failed"
          ? source.lifecycleError
          : undefined,
  );

  const diff = aggregateAcpToolDiffs(
    source.contentDiffs,
    source.locationPath ?? toolArgumentPath(source.toolArgs),
  );
  setOptionalPartField(part, "toolDiff", diff);
  setOptionalPartField(part, "commandChanges", source.commandChanges);

  // The source keeps the call for later frames, in memory only. The part is
  // what is shown and saved.
  const safe = redactRemoteShellPart(part);
  if (safe !== part) {
    for (const key of Object.keys(part))
      if (!Object.hasOwn(safe, key)) delete (part as unknown as Record<string, unknown>)[key];
    Object.assign(part, safe);
  }
}

export function acpSubagentState(
  source: AcpToolSourceState,
  output: string | undefined,
): BridgeToolPart["agentState"] | undefined {
  const toolName = (source.explicitName ?? source.inputName ?? source.kind)?.trim();
  const title = source.title?.trim();
  const normalizedToolName = toolName?.toLowerCase();
  const normalizedMetadataName = source.metadataName?.toLowerCase();
  const normalizedMetadataKind = source.metadataKind?.toLowerCase();
  const variant =
    typeof source.toolArgs?.variant === "string"
      ? source.toolArgs.variant.toLowerCase()
      : undefined;
  const isSubagentTool =
    normalizedToolName === "task" ||
    normalizedToolName === "agent" ||
    normalizedMetadataName === "spawn_subagent" ||
    normalizedMetadataKind === "task" ||
    variant === "task" ||
    /\bsub[- ]?agent\b/i.test(title ?? "");
  if (!isSubagentTool && source.agentState === undefined) return undefined;
  if (source.toolState === "failure") return "failed";
  // A vendor may send a late tool projection after its dedicated lifecycle
  // notification. Terminal child state is authoritative and cannot reopen.
  if (source.agentState === "finished" || source.agentState === "failed") {
    return source.agentState;
  }

  let lifecycle: Record<string, unknown> | undefined;
  if (output) {
    try {
      const parsed = JSON.parse(output);
      if (isObject(parsed)) lifecycle = parsed;
    } catch {
      // ACP permits plain-text tool output. The tool status still supplies the
      // foreground lifecycle when no structured background hint is present.
    }
  }

  // A launch hint in the tool's *input* is checked before any status in its
  // output, because the two describe different things: the input says this call
  // detached a child, so the call completing is the launch completing, not the
  // child ending. That is Grok's shape, and Grok reports the child's real end
  // through `subagent_finished` — which lands as `source.agentState` and has
  // already returned above. Reading the launch result's status as the child's
  // would settle the card the moment the spawn succeeded.
  const backgroundLaunch =
    source.toolArgs?.background === true || source.toolArgs?.run_in_background === true;
  if (backgroundLaunch) return "active";
  const reportedState = lifecycleStatus(lifecycle);
  const terminal = terminalAgentState(reportedState);
  if (terminal) return terminal;
  // `isBackground` is launch mode, not liveness, and unlike the input hint above
  // it sits in the same object as the status that supersedes it: Cursor keeps it
  // true on a background Task even after a later update reports
  // `status: "completed"`.
  if (lifecycle?.isBackground === true) return "active";
  if (lifecycle?.isBackground === false) return "finished";
  if (source.toolState === "pending") return "active";
  if (source.toolState === "success") return "finished";
  return source.agentState;
}

/**
 * The render state for a part, rebuilt from the part itself when this process
 * never saw the frames that produced it (a restored transcript, or a vendor
 * frame arriving before any update for that call).
 */
export function ensureAcpToolSource(
  part: BridgeToolPart,
  fallbackState?: AcpToolSourceState["toolState"],
): AcpToolSourceState {
  const existing = acpToolSourceStates.get(part);
  if (existing) return existing;
  const commandExitCode =
    part.commandFailureCode ??
    (provider === ANTIGRAVITY_PROVIDER_ID && part.toolState === "failure" && !part.agentState
      ? restoreAntigravityCommandFailureCode(part.toolError, part.toolOutput)
      : undefined);
  const source: AcpToolSourceState = {
    title: part.toolTitle,
    explicitName: part.toolName,
    toolArgs: part.toolArgs,
    toolState: commandExitCode === undefined ? (part.toolState ?? fallbackState) : "success",
    ...(commandExitCode === undefined ? {} : { kind: "execute", commandExitCode }),
    agentState: part.agentState,
    rawOutput: part.toolOutput,
    lifecycleError: part.agentState === "failed" ? part.toolError : undefined,
    contentDiffs: part.toolDiff ? [part.toolDiff] : [],
    commandChanges: part.commandChanges,
  };
  acpToolSourceStates.set(part, source);
  return source;
}

export function syncActiveSubagentTool(state: SessionState, part: BridgeToolPart): void {
  if (part.agentState === "active") {
    const activated = activateSubagent(state, part.toolUseId, {
      ...(typeof part.toolArgs?.description === "string"
        ? { description: truncateUtf8(part.toolArgs.description.trim(), MAX_TOOL_TITLE_BYTES) }
        : {}),
      ...(typeof part.toolArgs?.subagent_type === "string"
        ? { subagentType: truncateUtf8(part.toolArgs.subagent_type.trim(), MAX_TOOL_NAME_BYTES) }
        : {}),
      ...(part.toolState ? { toolState: part.toolState } : {}),
    });
    if (!activated) {
      part.agentState = "failed";
      const source = acpToolSourceStates.get(part);
      if (source) source.agentState = "failed";
    }
  } else {
    const launch = activeSubagentLaunch(state, part.toolUseId);
    if (launch && launch.part !== part) return;
    settleActiveSubagent(state, part.toolUseId);
  }
}

export function indexActiveSubagentsFromTranscript(state: SessionState): void {
  for (const message of state.messages) {
    for (const part of message.parts) {
      if (part.type === "tool-invocation" && part.agentState === "active") {
        const source = ensureAcpToolSource(part);
        omitActiveSpawnDuration(part, source);
        syncActiveSubagentTool(state, part);
      }
    }
  }
}

export function activateSubagent(
  state: SessionState,
  toolUseId: string,
  descriptor: ActiveSubagentDescriptor,
): boolean {
  if (state.subagentLimitExceeded) return false;
  if (
    !state.activeSubagentToolIds.has(toolUseId) &&
    state.activeSubagentToolIds.size >= MAX_ACTIVE_SUBAGENTS_PER_SESSION
  ) {
    state.subagentLimitExceeded = true;
    failAllActiveSubagents(state);
    state.status = "error";
    state.error = `${provider} exceeded the active sub-agent limit`;
    markStateChanged(state);
    state.systemCancelledPromptSequence = state.promptSequence;
    state.child?.notify("session/cancel", { sessionId: state.acpSessionId });
    return false;
  }
  const previous = state.activeSubagentDescriptors.get(toolUseId);
  const next = {
    ...previous,
    ...descriptor,
    description: descriptor.description ?? previous?.description,
    subagentType: descriptor.subagentType ?? previous?.subagentType,
    toolState: descriptor.toolState ?? previous?.toolState,
  };
  state.activeSubagentToolIds.add(toolUseId);
  state.activeSubagentDescriptors.set(toolUseId, next);
  return true;
}

export function settleActiveSubagent(state: SessionState, toolUseId: string): void {
  state.activeSubagentToolIds.delete(toolUseId);
  state.activeSubagentDescriptors.delete(toolUseId);
  for (const [subagentId, mappedToolUseId] of state.subagentToolIds) {
    if (mappedToolUseId === toolUseId) state.subagentToolIds.delete(subagentId);
  }
}

export const MAX_CURSOR_TASK_PROMPT_BYTES = 64 * 1024;
export const TASK_LAUNCH_ARG_KEYS = [
  "description",
  "prompt",
  "subagent_type",
  "subagentType",
  "model",
  "agentId",
  "agent_id",
] as const;

/**
 * Cursor's background Task `toolCallCompleted` echoes the spawn wall-clock as
 * `durationMs` on the same `cursor/task` frame that carries launch metadata.
 * That is not child completion: the child is still running, and a later
 * `cursor/task` (or the continuation wrapper) reports the real end with a
 * different duration. Grok never sends `cursor/task`.
 */
export function isCursorBackgroundSpawnDuration(
  source: { toolArgs?: JsonObject; rawOutput?: unknown; contentOutput?: string },
  durationMs: number,
): boolean {
  const lifecycle = isObject(source.rawOutput)
    ? source.rawOutput
    : toolCallLifecycle(source.rawOutput ?? source.contentOutput);
  // Cursor keeps `isBackground: true` on the terminal result. Once that same
  // payload reports a terminal lifecycle, its duration is the child's real
  // runtime rather than the launch tool's spawn wall-clock.
  if (terminalAgentState(lifecycleStatus(lifecycle)) !== undefined) return false;
  const background =
    source.toolArgs?.background === true ||
    source.toolArgs?.run_in_background === true ||
    lifecycle?.isBackground === true;
  if (!background) return false;
  const launchDuration = boundedDurationMs(lifecycle?.durationMs);
  return launchDuration === durationMs;
}

function omitDurationMsField<T extends object>(value: T): Omit<T, "durationMs"> {
  const { durationMs: _durationMs, ...rest } = value as T & { durationMs?: unknown };
  return rest as Omit<T, "durationMs">;
}

/**
 * Cursor echoes spawn wall-clock as `durationMs` on the launch `cursor/task`.
 * That must not become the card's runtime while the child is still active —
 * later `cursor/task` (or `stampSubagentRuntimeDuration`) writes the real end.
 */
export function omitActiveSpawnDuration(
  part: BridgeToolPart,
  source: AcpToolSourceState = ensureAcpToolSource(part),
): void {
  if (part.agentState !== "active" && source.agentState !== "active") return;
  const durationMs = boundedDurationMs(source.cursorTask?.durationMs ?? part.toolArgs?.durationMs);
  if (durationMs === undefined) return;
  if (
    !isCursorBackgroundSpawnDuration(
      {
        toolArgs: source.toolArgs ?? part.toolArgs,
        rawOutput: source.rawOutput ?? part.toolOutput,
        contentOutput: source.contentOutput,
      },
      durationMs,
    )
  )
    return;
  if (source.cursorTask) source.cursorTask = omitDurationMsField(source.cursorTask);
  if (source.toolArgs) source.toolArgs = omitDurationMsField(source.toolArgs);
  if (part.toolArgs) {
    const rest = omitDurationMsField(part.toolArgs);
    setOptionalPartField(part, "toolArgs", Object.keys(rest).length > 0 ? rest : undefined);
  }
}

/**
 * Wall-clock from the backend launch timestamp to now. Used when Cursor did
 * not report a real completion duration (or only echoed spawn time). A vendor
 * duration that is not the spawn echo is the child's own runtime and is kept.
 */
export function stampSubagentRuntimeDuration(part: BridgeToolPart, now = Date.now()): void {
  const source = ensureAcpToolSource(part);
  const projectedDuration = boundedDurationMs(
    source.cursorTask?.durationMs ?? part.toolArgs?.durationMs,
  );
  const lifecycle = toolCallLifecycle(source.rawOutput ?? source.contentOutput);
  const existing = projectedDuration ?? boundedDurationMs(lifecycle?.durationMs);
  const spawnEcho =
    existing !== undefined &&
    isCursorBackgroundSpawnDuration(
      {
        toolArgs: source.toolArgs ?? part.toolArgs,
        rawOutput: source.rawOutput ?? part.toolOutput,
        contentOutput: source.contentOutput,
      },
      existing,
    );
  if (existing !== undefined && !spawnEcho) {
    if (projectedDuration === undefined) {
      source.cursorTask = { ...source.cursorTask, durationMs: existing };
      source.toolArgs = { ...source.toolArgs, durationMs: existing };
      renderAcpToolSource(part, source);
    }
    return;
  }
  const startedAt = part.createdAt ? Date.parse(part.createdAt) : Number.NaN;
  if (!Number.isFinite(startedAt) || startedAt < 0) return;
  const elapsed = Math.max(0, Math.floor(now - startedAt));
  source.cursorTask = { ...source.cursorTask, durationMs: elapsed };
  source.toolArgs = { ...source.toolArgs, durationMs: elapsed };
  renderAcpToolSource(part, source);
}

/**
 * `durationMs` is the one `cursor/task` field that decides lifecycle once a
 * named state is absent: a present value settles the sub-agent as finished
 * unless it is the background spawn echo (see `isCursorBackgroundSpawnDuration`).
 * A bare `Number()` would coerce `null`, `false`, `""` and `[]` to `0`, so a
 * vendor encoding "not finished yet" as `null` would report a live background
 * child as complete and drop it out of `activeSubagentToolIds`. Only a real
 * number — or a numeric string, which the renderer also accepts — counts as a
 * reported duration.
 */
export function boundedDurationMs(value: unknown): number | undefined {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(numeric) || numeric < 0) return undefined;
  return Math.floor(numeric);
}

export function cursorSubagentTypeLabel(value: unknown): string | undefined {
  if (typeof value === "string") {
    return boundedString(value, MAX_TOOL_NAME_BYTES)?.trim();
  }
  if (isObject(value) && typeof value.custom === "string") {
    return boundedString(value.custom, MAX_TOOL_NAME_BYTES)?.trim();
  }
  return undefined;
}

/**
 * Cursor's Task `rawInput` is often just `{ _toolName: "task" }`. A later
 * status patch must not erase the description/prompt that `cursor/task` added.
 */
export function preserveTaskLaunchArgs(
  previous: JsonObject | undefined,
  next: JsonObject,
): JsonObject {
  const merged: JsonObject = { ...next };
  if (!previous) return merged;
  for (const key of TASK_LAUNCH_ARG_KEYS) {
    if (merged[key] == null && typeof previous[key] === "string" && previous[key].trim()) {
      merged[key] = previous[key];
    }
  }
  if (
    merged.durationMs == null &&
    typeof previous.durationMs === "number" &&
    Number.isFinite(previous.durationMs) &&
    previous.durationMs >= 0
  ) {
    merged.durationMs = previous.durationMs;
  }
  // Cursor's live `updateTodos` tool_call is typically `{ _toolName: "updateTodos" }`.
  // The list arrives on `cursor/update_todos`; a later empty rawInput must not
  // wipe it the way a later Task status patch must not wipe `cursor/task`.
  const incomingHasTodos = Array.isArray(merged.todos);
  if (!incomingHasTodos && Array.isArray(previous.todos)) {
    merged.todos = previous.todos;
  }
  // Inherit merge only with that preserved list. A Grok `todo_write` that omits
  // merge after an ACP plan stamped `merge: false` must keep Grok's default
  // (merge) rather than replacing the plan with the write's delta.
  if (merged.merge == null && typeof previous.merge === "boolean" && !incomingHasTodos) {
    merged.merge = previous.merge;
  }
  return merged;
}

export function mergeCursorTaskArgs(
  toolArgs: JsonObject | undefined,
  cursorTask: AcpToolSourceState["cursorTask"],
): JsonObject | undefined {
  if (!cursorTask) return toolArgs;
  const merged: JsonObject = { ...toolArgs };
  if (cursorTask.description) merged.description = cursorTask.description;
  if (cursorTask.prompt) merged.prompt = cursorTask.prompt;
  if (cursorTask.subagentType) merged.subagent_type = cursorTask.subagentType;
  if (cursorTask.durationMs !== undefined) merged.durationMs = cursorTask.durationMs;
  if (cursorTask.model) merged.model = cursorTask.model;
  if (cursorTask.agentId) merged.agentId = cursorTask.agentId;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export const MAX_CURSOR_TODOS = 200;

/** Upper bound on entries examined per list, so parsing stays bounded too. */
export const MAX_CURSOR_TODO_CANDIDATES = MAX_CURSOR_TODOS * 8;

/** Synthetic tool call id for an ACP `plan` / `plan_update` with no matching todo tool. */
export const ACP_PLAN_TOOL_USE_ID = "acp-plan";

const CURSOR_TODO_STATUS_SET = new Set<string>(CURSOR_TODO_STATUSES);

export function acpToolSourceName(
  source: Pick<AcpToolSourceState, "explicitName" | "inputName" | "metadataName" | "kind">,
): string | undefined {
  return source.explicitName ?? source.inputName ?? source.metadataName ?? source.kind;
}

export function isCursorTodosToolName(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "updatetodos" || normalized === "update_todos";
}

export function isGrokTodoWriteToolName(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "todo_write" || normalized === "todowrite";
}

export function isAcpTodosToolName(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return (
    isCursorTodosToolName(value) || isGrokTodoWriteToolName(value) || normalized === "todo_list"
  );
}

function mergeFlagForTodoTool(toolName: string | undefined, merge: unknown): boolean {
  if (isGrokTodoWriteToolName(toolName)) return merge !== false;
  return merge === true;
}

function todoToolNameFromUpdate(update: JsonObject): string | undefined {
  if (typeof update.name === "string" && isAcpTodosToolName(update.name)) return update.name;
  if (
    isObject(update.rawInput) &&
    typeof update.rawInput._toolName === "string" &&
    isAcpTodosToolName(update.rawInput._toolName)
  ) {
    return update.rawInput._toolName;
  }
  if (isObject(update._meta) && isObject(update._meta["x.ai/tool"])) {
    const name = update._meta["x.ai/tool"].name;
    if (typeof name === "string" && isAcpTodosToolName(name)) return name;
  }
  if (isObject(update.rawInput) && Array.isArray(update.rawInput.todos)) return "todo_write";
  return undefined;
}

function defaultTodoToolTitle(toolName: string | undefined): string {
  if (isGrokTodoWriteToolName(toolName)) return "Todo Write";
  if (toolName?.trim().toLowerCase() === "todo_list") return "Todo List";
  return "Update TODOs";
}

export function parseCursorTodos(value: unknown): CursorTodoItem[] {
  if (!Array.isArray(value)) return [];
  const parsed: Array<{ id?: string; content: string; status: CursorTodoStatus }> = [];
  for (const candidate of value) {
    // The output is capped at `MAX_CURSOR_TODOS`, but ids have to be reserved
    // before any fallback is allocated, so the candidate pass is bounded too
    // rather than materialising a whole 4MB frame's worth of entries. The
    // headroom leaves room for later entries that overwrite an earlier id.
    if (parsed.length >= MAX_CURSOR_TODO_CANDIDATES) break;
    if (!isObject(candidate)) continue;
    const content = boundedString(candidate.content, MAX_TOOL_TITLE_BYTES)?.trim();
    const status = typeof candidate.status === "string" ? candidate.status : "";
    if (!content || !CURSOR_TODO_STATUS_SET.has(status)) continue;
    const id = boundedString(candidate.id, MAX_TOOL_ID_BYTES)?.trim();
    parsed.push({
      ...(id ? { id } : {}),
      content,
      status: status as CursorTodoStatus,
    });
  }
  // Reserve explicit ids first so a missing id cannot reuse `items.length + 1`
  // and overwrite a neighbour (ACP plan entries often have no id).
  const taken = new Set<string>();
  for (const item of parsed) {
    if (item.id) taken.add(item.id);
  }
  const indexes = new Map<string, number>();
  const items: CursorTodoItem[] = [];
  let nextFallback = 1;
  const allocateFallbackId = (): string => {
    while (taken.has(String(nextFallback))) nextFallback += 1;
    const id = String(nextFallback);
    nextFallback += 1;
    taken.add(id);
    return id;
  };
  for (const candidate of parsed) {
    const id = candidate.id ?? allocateFallbackId();
    const item: CursorTodoItem = {
      id,
      content: candidate.content,
      status: candidate.status,
    };
    const existing = indexes.get(id);
    if (existing !== undefined) {
      items[existing] = item;
      continue;
    }
    if (items.length >= MAX_CURSOR_TODOS) continue;
    indexes.set(id, items.length);
    items.push(item);
  }
  return items;
}

/**
 * ACP v1 `sessionUpdate: "plan"` carries `entries[]`. v2 `plan_update` nests
 * them at `plan.entries`. Both are a full replace of the current plan.
 */
export function parseAcpPlanEntries(update: JsonObject): CursorTodoItem[] | undefined {
  const entries = Array.isArray(update.entries)
    ? update.entries
    : isObject(update.plan) && Array.isArray(update.plan.entries)
      ? update.plan.entries
      : undefined;
  if (entries === undefined) return undefined;
  return parseCursorTodos(entries);
}

export function mergeCursorTodos(
  current: readonly CursorTodoItem[],
  incoming: readonly CursorTodoItem[],
  merge: boolean,
): CursorTodoItem[] {
  if (!merge) return incoming.slice(0, MAX_CURSOR_TODOS);
  const byId = new Map(current.map((item) => [item.id, item]));
  const order = current.map((item) => item.id);
  for (const item of incoming) {
    if (!byId.has(item.id)) order.push(item.id);
    byId.set(item.id, item);
  }
  return order
    .flatMap((id) => {
      const item = byId.get(id);
      return item ? [item] : [];
    })
    .slice(0, MAX_CURSOR_TODOS);
}

export function restoreCursorTodosFromMessages(
  messages: readonly BridgeMessage[],
): CursorTodoItem[] {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const parts = messages[messageIndex]!.parts;
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex]!;
      if (part.type !== "tool-invocation" || !Array.isArray(part.toolArgs?.todos)) continue;
      // Match what the live path absorbs. `stampCursorTodos` forces a todo tool
      // name onto every part it writes, so anything else carrying a `todos`
      // argument is a different tool whose list must not seed this session.
      if (!isAcpTodosToolName(part.toolName)) continue;
      const parsed = parseCursorTodos(part.toolArgs.todos);
      if (parsed.length > 0 || part.toolArgs.merge === false) return parsed;
    }
  }
  return [];
}

export function stampCursorTodos(
  source: AcpToolSourceState,
  todos: CursorTodoItem[],
  merge: boolean,
): void {
  source.toolArgs = {
    ...source.toolArgs,
    todos,
    merge,
  };
  if (!isAcpTodosToolName(acpToolSourceName(source))) {
    source.explicitName = "updateTodos";
  }
  if (!source.title) source.title = defaultTodoToolTitle(acpToolSourceName(source));
}

/**
 * Absorb only a list this update actually carried on the wire. `toolArgs` also
 * holds the snapshot `stampCursorTodos` wrote onto this part, and a later
 * status-only patch re-absorbing that snapshot would merge an older list back
 * over a newer one — reverting statuses and rewriting the older row to show
 * todos it never had.
 */
export function absorbCursorTodosFromToolArgs(
  state: SessionState,
  source: AcpToolSourceState,
  update: JsonObject,
): void {
  if (!isObject(update.rawInput) || !Array.isArray(update.rawInput.todos)) return;
  const toolName = acpToolSourceName(source);
  if (!isAcpTodosToolName(toolName) || !Array.isArray(source.toolArgs?.todos)) return;
  const incoming = parseCursorTodos(source.toolArgs.todos);
  const merge = mergeFlagForTodoTool(toolName, source.toolArgs.merge);
  if (incoming.length === 0 && merge) return;
  state.cursorTodos = mergeCursorTodos(state.cursorTodos, incoming, merge);
  stampCursorTodos(source, state.cursorTodos, merge);
}

/**
 * Cursor reports the todo list through `cursor/update_todos`, not the live
 * `updateTodos` tool_call. That call's `rawInput` is typically just
 * `{ _toolName: "updateTodos" }` with title `Update TODOs`, which is why the
 * renderer used to show a generic wrench row and no tasks.
 *
 * Observed contract (Cursor ACP docs, `cursor/update_todos`):
 *
 * - Documented as a notification. Cursor's `extMethod` helper still sends
 *   `cursor/task` as a request, so this method is acknowledged the same way
 *   when it arrives as one.
 * - Payload is `toolCallId`, `todos[]` (`id`, `content`, `status`), `merge`.
 * - `merge: true` updates matching ids and appends new ones. `merge: false`
 *   replaces the whole list, including an empty replacement.
 */
export function applyCursorUpdateTodos(state: SessionState, params: JsonObject): void {
  if (state.historyReplay === "ignore") return;
  if (params.sessionId !== undefined && params.sessionId !== state.acpSessionId) return;
  const payload = isObject(params.update) ? params.update : params;
  const toolCallId = boundedString(payload.toolCallId, MAX_TOOL_ID_BYTES)?.trim();
  if (!toolCallId || !Array.isArray(payload.todos)) return;

  const incoming = parseCursorTodos(payload.todos);
  const merge = payload.merge === true;
  if (incoming.length === 0 && merge && state.cursorTodos.length === 0) return;
  state.cursorTodos = mergeCursorTodos(state.cursorTodos, incoming, merge);

  let found = findToolPart(state, toolCallId);
  if (!found) {
    // The list above is the session's either way. Only the card is skipped:
    // a trim or an evicted row took it, and rebuilding it here would leave a
    // bare `Update TODOs` on the trailing row in its place.
    if (droppedToolCall(state, toolCallId, false)) {
      markTranscriptChanged(state);
      schedulePersist();
      return;
    }
    const owner = currentAssistantMessage(state);
    const part: BridgeToolPart = {
      type: "tool-invocation",
      content: "Update TODOs",
      sourcePartId: `tool:${toolCallId}`,
      sourceMessageId: owner.id,
      toolUseId: toolCallId,
      toolName: "updateTodos",
      toolTitle: "Update TODOs",
      toolState: "success",
    };
    if (!pushToolPart(state, owner, part, false)) return;
    found = { owner, part };
  }

  const { part } = found;
  let source = acpToolSourceStates.get(part);
  if (!source) {
    source = {
      title: part.toolTitle,
      explicitName: part.toolName,
      toolArgs: part.toolArgs,
      toolState: part.toolState ?? "success",
      agentState: part.agentState,
      rawOutput: part.toolOutput,
      contentDiffs: part.toolDiff ? [part.toolDiff] : [],
    };
    acpToolSourceStates.set(part, source);
  }
  stampCursorTodos(source, state.cursorTodos, merge);
  if (source.toolState === undefined) source.toolState = "success";
  renderAcpToolSource(part, source);
  commitToolPartMutation(state, part, source);
}

function isCurrentTodoToolPart(part: BridgeMessagePart): part is BridgeToolPart {
  if (part.type !== "tool-invocation") return false;
  if (part.toolUseId === ACP_PLAN_TOOL_USE_ID) return true;
  if (isAcpTodosToolName(part.toolName)) return true;
  const source = acpToolSourceStates.get(part);
  return source !== undefined && isAcpTodosToolName(acpToolSourceName(source));
}

/**
 * ACP `plan` / `plan_update` is the agent's current execution plan. Unlike
 * Cursor `cursor/update_todos`, it is always a full replace and entries often
 * have no `id`. Stamp onto the turn's existing todo part when one exists, on
 * whichever response row holds it, so a Grok `todo_write` plus plan in the
 * same turn is one checklist.
 */
export function applyAcpPlanUpdate(
  state: SessionState,
  update: JsonObject,
  /** Stable ACP `plan_update`'s `planId`, stamped on the card for `plan_removed`. */
  planId?: string,
  /** Absolute first response row of a native checklist's owning turn. */
  ownerTurnStart?: number,
): void {
  if (state.historyReplay === "ignore") return;
  const incoming = parseAcpPlanEntries(update);
  if (incoming === undefined) return;
  const currentStart = turnStartIndex(state);
  const ownerStart =
    ownerTurnStart === undefined ? currentStart : ownerTurnStart - state.droppedMessages;
  // Once the turn boundary is evicted we cannot safely tell which turn owns
  // the retained prefix.
  if (ownerStart < 0) return;
  const isCurrent = ownerStart === currentStart;
  let end = state.messages.length;
  if (!isCurrent) {
    end = ownerStart;
    while (end < currentStart && state.messages[end]!.role !== "user") end += 1;
  }
  let found = findTurnPart(state, isCurrentTodoToolPart, ownerStart, end);
  if (!found && !isCurrent) return;
  if (isCurrent) state.cursorTodos = incoming;
  if (!found) {
    if (incoming.length === 0) {
      markTranscriptChanged(state);
      schedulePersist();
      return;
    }
    const owner = currentAssistantMessage(state);
    const part: BridgeToolPart = {
      type: "tool-invocation",
      content: "Todo List",
      sourcePartId: `tool:${ACP_PLAN_TOOL_USE_ID}`,
      sourceMessageId: owner.id,
      toolUseId: ACP_PLAN_TOOL_USE_ID,
      toolName: "todo_list",
      toolTitle: "Todo List",
      toolState: "success",
    };
    if (!pushToolPart(state, owner, part, false)) return;
    found = { owner, part };
  }

  const { part } = found;
  let source = acpToolSourceStates.get(part);
  if (!source) {
    source = {
      title: part.toolTitle ?? "Todo List",
      explicitName: isAcpTodosToolName(part.toolName) ? part.toolName : "todo_list",
      toolArgs: part.toolArgs,
      toolState: part.toolState ?? "success",
      agentState: part.agentState,
      rawOutput: part.toolOutput,
      contentDiffs: part.toolDiff ? [part.toolDiff] : [],
    };
    acpToolSourceStates.set(part, source);
  }
  stampCursorTodos(source, incoming, false);
  if (planId) {
    const { cleared: _cleared, ...args } = source.toolArgs ?? {};
    source.toolArgs = { ...args, planId };
  }
  if (source.toolState === undefined) source.toolState = "success";
  renderAcpToolSource(part, source);
  commitToolPartMutation(state, part, source);
}

/**
 * Antigravity reports its checklist only through its native `update_steps`
 * tool (`Run update_steps`, steps in `rawInput.steps`), never as ACP `plan`.
 * A frame of such a call goes through the plan reducer above instead of
 * becoming a generic tool card; a frame naming the call without steps, such
 * as its id-only completion tail, changes nothing. Returns whether the frame
 * was such a call's, and so consumed. Other providers are never matched.
 */
export function applyAntigravityUpdateSteps(
  state: SessionState,
  update: JsonObject,
  isInitial: boolean,
): boolean {
  if (provider !== ANTIGRAVITY_PROVIDER_ID) return false;
  state.antigravityStepCalls ??= new Map();
  const frame = antigravityUpdateStepsFrame(
    state.antigravityStepCalls,
    update,
    isInitial,
    () => state.droppedMessages + turnStartIndex(state),
  );
  if (!frame) return false;
  if (frame.entries)
    applyAcpPlanUpdate(state, { entries: frame.entries }, undefined, frame.turnStart);
  return true;
}

/**
 * Cursor reports sub-agent identity through `cursor/task`, not nested ACP
 * tool_calls. The live Task tool is typically titled "Task: Subagent task"
 * with empty input; this notification is what carries description, prompt,
 * type, and duration.
 *
 * Observed in `cursor-agent` 2026.08.11-e8db854 (`src/acp/agent-session.ts`,
 * `src/acp/types.ts`):
 *
 * - It is sent through `extMethod`, which is `sendRequest` — so on the wire it
 *   is a **request**, despite Cursor naming its own helper
 *   `sendNonBlockingExtensionNotification`. `extNotification` sits beside it
 *   unused. The notification form is still accepted here because that naming
 *   says which way Cursor intends to move, and a notification costs nothing.
 * - Cursor discards the response: the helper only `.catch()`es, and the SDK
 *   does not validate the result. Even a `-32601` is just a debug log there.
 * - The payload is `toolCallId`, `description`, `prompt`, `subagentType`,
 *   `model`, `agentId`, `durationMs`. There is **no status or outcome field**,
 *   and `durationMs` is populated only when the tool result case is `success`.
 * - The one send site is `toolCallCompleted`, immediately after the
 *   `status: "completed"` tool call update. A frame with no duration and no
 *   named state is still launch metadata, not an ending. `durationMs` is the
 *   observed completion field *except* when it equals the background launch
 *   tool's own `durationMs` — that is spawn time, not the child's end. The
 *   launch tool itself resolves with `isBackground: true` still set, which is
 *   why that flag cannot be read as liveness.
 *
 * The status/outcome handling below is therefore forward-compatibility, not an
 * observed contract: it is written so that a future Cursor which does start
 * reporting a state cannot be read as an ending unless it says so. A named
 * non-terminal state is a progress report and must not settle a live child.
 */
export function applyCursorTask(state: SessionState, params: JsonObject): void {
  if (params.sessionId !== undefined && params.sessionId !== state.acpSessionId) return;
  const payload = isObject(params.update) ? params.update : params;
  const toolCallId = boundedString(payload.toolCallId, MAX_TOOL_ID_BYTES)?.trim();
  if (!toolCallId) return;

  const description = boundedString(payload.description, MAX_TOOL_TITLE_BYTES)?.trim();
  const prompt = boundedString(payload.prompt, MAX_CURSOR_TASK_PROMPT_BYTES)?.trim();
  const subagentType = cursorSubagentTypeLabel(payload.subagentType ?? payload.subagent_type);
  const model = boundedString(payload.model, MAX_TOOL_NAME_BYTES)?.trim();
  const agentId = boundedString(payload.agentId ?? payload.agent_id, MAX_TOOL_ID_BYTES)?.trim();
  const durationMs = boundedDurationMs(payload.durationMs);
  const namedState = cursorTaskNamedState(payload);
  if (
    !description &&
    !prompt &&
    !subagentType &&
    !model &&
    !agentId &&
    durationMs === undefined &&
    namedState === undefined
  ) {
    return;
  }

  const isProgress = namedState === "progress";
  let agentState: "finished" | "failed" | undefined = isProgress ? undefined : namedState;

  let found = activeSubagentLaunch(state, toolCallId) ?? findToolPart(state, toolCallId);
  const sourcePeek = found?.part ? acpToolSourceStates.get(found.part) : undefined;
  const spawnEcho =
    durationMs !== undefined &&
    isCursorBackgroundSpawnDuration(
      {
        toolArgs: sourcePeek?.toolArgs ?? found?.part?.toolArgs,
        rawOutput: sourcePeek?.rawOutput ?? found?.part?.toolOutput,
      },
      durationMs,
    );
  if (!agentState && !isProgress && durationMs !== undefined && !spawnEcho) {
    agentState = "finished";
  }
  if (!found) {
    if (state.activeSubagentToolIds.has(toolCallId)) {
      if (agentState) finishSubagentTool(state, toolCallId, agentState);
      return;
    }
    // A terminal or progress frame for an id that is not a live child must not
    // invent a launch part while other children are running.
    if ((agentState || isProgress) && state.activeSubagentToolIds.size > 0) return;
    // Nor rebuild a launch a trim or an evicted row took, as a bare card on
    // the trailing row.
    if (droppedToolCall(state, toolCallId, false)) return;

    const owner = currentAssistantMessage(state);
    const part: BridgeToolPart = {
      type: "tool-invocation",
      content: description ?? "Task",
      sourcePartId: `tool:${toolCallId}`,
      sourceMessageId: owner.id,
      toolUseId: toolCallId,
      toolName: "task",
      toolState: agentState === "finished" ? "success" : "pending",
      agentState: agentState ?? "active",
      createdAt: new Date().toISOString(),
    };
    // Not an initial `tool_call`: a late `cursor/task` for a trimmed id must
    // not rebuild the evicted launch as a context-free ghost part.
    if (!pushToolPart(state, owner, part, false)) {
      if (agentState) finishSubagentTool(state, toolCallId, agentState);
      return;
    }
    found = { owner, part };
  } else if (
    !state.activeSubagentToolIds.has(toolCallId) &&
    found.part.agentState === undefined &&
    (agentState || isProgress)
  ) {
    // Only a call that was never a sub-agent launch is rejected here. "Already
    // settled" cannot be the test: Cursor sends this frame *after* the tool
    // call update that completes the launch, so a foreground Task — where the
    // tool spans the child's whole life — is always finished by the time its
    // description, prompt and `agentId` arrive. Dropping those left the card
    // permanently anonymous and, with no `agentId`, unable to find the
    // transcript the child had already written. The settled state itself is
    // still protected: the terminal check below refuses to reopen or reverse it.
    return;
  }

  const { part } = found;
  const source = ensureAcpToolSource(part);
  source.cursorTask = {
    ...source.cursorTask,
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
    ...(subagentType ? { subagentType } : {}),
    // Spawn wall-clock is not child runtime. Keep it off the card until settle
    // stamps launch-to-end, or a later frame reports a different duration.
    ...(durationMs !== undefined && !spawnEcho ? { durationMs } : {}),
    ...(model ? { model } : {}),
    ...(agentId ? { agentId } : {}),
  };
  if (agentState && source.agentState !== "finished" && source.agentState !== "failed") {
    source.agentState = agentState;
    if (
      agentState === "finished" &&
      (source.toolState === "pending" || source.toolState === undefined)
    ) {
      source.toolState = "success";
    }
  }
  renderAcpToolSource(part, source);
  if (part.agentState === "finished" || part.agentState === "failed") {
    stampSubagentRuntimeDuration(part);
  }
  syncActiveSubagentTool(state, part);
  commitToolPartMutation(state, part, source);
}

export function failAllActiveSubagents(state: SessionState): void {
  for (const message of state.messages) {
    for (const part of message.parts) {
      if (part.type !== "tool-invocation" || !state.activeSubagentToolIds.has(part.toolUseId))
        continue;
      noteMessageMutation(state, message);
      part.agentState = "failed";
      const source = acpToolSourceStates.get(part);
      if (source) source.agentState = "failed";
      stampSubagentRuntimeDuration(part);
    }
  }
  state.activeSubagentToolIds.clear();
  state.activeSubagentDescriptors.clear();
  state.subagentToolIds.clear();
}

export function settleEvictedSubagentFromToolUpdate(
  state: SessionState,
  toolUseId: string,
  update: JsonObject,
): boolean {
  const toolState = mapAcpToolState(update.status);
  if (toolState === "failure") {
    settleActiveSubagent(state, toolUseId);
    return true;
  }
  const lifecycle = isObject(update.rawOutput)
    ? update.rawOutput
    : toolCallLifecycle(update.rawOutput ?? update.content);
  const reportedState = lifecycleStatus(lifecycle);
  if (lifecycle?.isBackground === true && terminalAgentState(reportedState) === undefined) {
    return false;
  }
  if (lifecycle?.isBackground === false || terminalAgentState(reportedState) !== undefined) {
    settleActiveSubagent(state, toolUseId);
    return true;
  }
  return false;
}

export function toolCallLifecycle(value: unknown): JsonObject | undefined {
  const text = stringifyToolPayload(value);
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function applySubagentSpawned(state: SessionState, update: JsonObject): void {
  const subagentId = boundedString(update.subagent_id, MAX_TOOL_ID_BYTES)?.trim();
  if (!subagentId || state.subagentToolIds.has(subagentId)) return;

  const claimedToolIds = new Set(state.subagentToolIds.values());
  const description = boundedString(update.description, MAX_TOOL_TITLE_BYTES)?.trim();
  const subagentType = boundedString(update.subagent_type, MAX_TOOL_NAME_BYTES)?.trim();
  const candidates = [...state.activeSubagentDescriptors.entries()].filter(
    ([toolUseId]) => !claimedToolIds.has(toolUseId),
  );
  const matched = candidates.find(
    ([, descriptor]) =>
      (!description || descriptor.description === description) &&
      (!subagentType || descriptor.subagentType === subagentType),
  );
  // With metadata present, a mismatch is not permission to claim an unrelated
  // child. Metadata-free events are safe only when exactly one candidate exists.
  const selected =
    matched ??
    (!description && !subagentType && candidates.length === 1 ? candidates[0] : undefined);

  if (selected) state.subagentToolIds.set(subagentId, selected[0]);
}

export function applySubagentFinished(state: SessionState, update: JsonObject): void {
  const subagentId = boundedString(update.subagent_id, MAX_TOOL_ID_BYTES)?.trim();
  if (!subagentId) return;
  const toolUseId = state.subagentToolIds.get(subagentId);
  if (!toolUseId) return;
  const agentState =
    terminalAgentState(typeof update.status === "string" ? update.status : undefined) ?? "finished";
  finishSubagentTool(
    state,
    toolUseId,
    agentState,
    agentState === "failed" && update.error != null
      ? formatAcpProviderError(update.error, "Sub-agent failed", provider)
      : undefined,
  );
}

export function finishSubagentTool(
  state: SessionState,
  toolUseId: string,
  agentState: "finished" | "failed",
  lifecycleError?: string,
): void {
  const part = findToolPart(state, toolUseId)?.part;
  let mutation: { part: BridgeToolPart; source: AcpToolSourceState } | undefined;
  if (part && part.agentState !== "finished" && part.agentState !== "failed") {
    part.agentState = agentState;
    const source = ensureAcpToolSource(part);
    source.agentState = agentState;
    if (lifecycleError) source.lifecycleError = lifecycleError;
    renderAcpToolSource(part, source);
    stampSubagentRuntimeDuration(part);
    mutation = { part, source };
  }
  settleActiveSubagent(state, toolUseId);
  if (mutation) {
    commitToolPartMutation(state, mutation.part, mutation.source);
    return;
  }
  markTranscriptChanged(state);
  schedulePersist();
}

export function lifecycleStatus(lifecycle: JsonObject | undefined): string | undefined {
  if (typeof lifecycle?.status === "string") return lifecycle.status;
  if (typeof lifecycle?.state === "string") return lifecycle.state;
  return undefined;
}

export function terminalAgentState(status: string | undefined): "finished" | "failed" | undefined {
  if (!status) return undefined;
  if (/^(failed|killed|cancelled|canceled|error|rejected|aborted|abort)$/i.test(status))
    return "failed";
  if (/^(completed|finished|done|success)$/i.test(status)) return "finished";
  return undefined;
}

/**
 * Named status/outcome on a `cursor/task` frame.
 *
 * Cursor today sends neither field — `durationMs` is the observed completion
 * signal except for the background spawn echo (see `applyCursorTask`). A
 * *present* but non-terminal state is a progress report and must be
 * distinguishable from an absent one, or it would settle a running child.
 * That is why this cannot default to `"finished"` the way the
 * by-definition-terminal `subagent_finished` notification does.
 */
export function cursorTaskNamedState(
  payload: JsonObject,
): "finished" | "failed" | "progress" | undefined {
  const outcome =
    typeof payload.outcome === "string"
      ? payload.outcome
      : isObject(payload.outcome) && typeof payload.outcome.outcome === "string"
        ? payload.outcome.outcome
        : undefined;
  const status = typeof payload.status === "string" ? payload.status : undefined;
  if (outcome === undefined && status === undefined) return undefined;
  return terminalAgentState(outcome) ?? terminalAgentState(status) ?? "progress";
}

export function setOptionalPartField<TKey extends keyof BridgeToolPart>(
  part: BridgeToolPart,
  key: TKey,
  value: BridgeToolPart[TKey] | undefined,
): void {
  if (value === undefined) delete part[key];
  else part[key] = value;
}

/**
 * Whether losing transcript content has to fail the turn.
 *
 * A structured turn is worth exactly its complete output, so any loss must
 * fail: the caller would otherwise parse a truncated answer as a whole one. An
 * interactive turn is a conversation, and trimming its oldest steps to stay
 * inside the display budget is routine housekeeping. Failing the session there
 * strands the *entire* conversation behind a "Connection Failed" screen —
 * `HttpBridgeProvider.status()` turns any bridge error status into a thrown
 * command — and the failure is persisted, so Retry only reads it back.
 */
