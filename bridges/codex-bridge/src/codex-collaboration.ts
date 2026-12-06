import { isDeepStrictEqual } from "node:util";
import type { TranscriptActionPart, TranscriptSubagentPart } from "./subagent-transcript.js";

export type CodexCollabAgentStatus =
  "pending_init" | "running" | "interrupted" | "completed" | "errored" | "shutdown" | "not_found";

export interface CodexCollabAgentState {
  status?: CodexCollabAgentStatus;
  message?: string | null;
}

export interface CodexCollabToolCallItem {
  id: string;
  type: "collab_tool_call";
  tool: string;
  sender_thread_id?: string;
  receiver_thread_ids?: string[];
  prompt?: string | null;
  agents_states?: Record<string, CodexCollabAgentState>;
  status?: "in_progress" | "completed" | "failed";
}

interface LatestCollabAgentState {
  state?: CodexCollabAgentState;
  spawnPrompt?: string;
  taskName?: string;
  /**
   * The child's last lifecycle beat was terminal and nothing later reported a
   * status for it. Applied only to rows that are otherwise unresolved, so it can
   * end a spinner without repainting a child that reached an authoritative
   * terminal state.
   */
  weakTerminalActivity?: "completed" | "interrupted";
  /** Model and effort app-server resolved when it created the child. */
  model?: string;
  reasoningEffort?: string;
}

interface CodexSubagentActivityItem {
  id: string;
  type: "subagent_activity";
  activity: "started" | "interacted" | "interrupted" | "completed";
  agent_thread_id: string;
  agent_path?: string;
  model?: string;
  reasoning_effort?: string;
}

export const CODEX_TIMELINE_ITEM_PREFIX = "item:";
export const CODEX_TIMELINE_SUBAGENT_PREFIX = "subagent:";

const AGENT_STATUSES = new Set<CodexCollabAgentStatus>([
  "pending_init",
  "running",
  "interrupted",
  "completed",
  "errored",
  "shutdown",
  "not_found",
]);
const ITEM_STATUSES = new Set<CodexCollabToolCallItem["status"]>([
  "in_progress",
  "completed",
  "failed",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const normalized = value
    .map(normalizeNonEmptyString)
    .filter((entry): entry is string => entry !== undefined);
  return [...new Set(normalized)];
}

function normalizeAgentState(value: unknown): CodexCollabAgentState | undefined {
  if (!isRecord(value)) return undefined;
  const status = AGENT_STATUSES.has(value.status as CodexCollabAgentStatus)
    ? (value.status as CodexCollabAgentStatus)
    : undefined;
  const message = value.message === null ? null : normalizeNonEmptyString(value.message);
  return {
    ...(status ? { status } : {}),
    ...(message !== undefined || value.message === null ? { message } : {}),
  };
}

function normalizeSubagentActivityItem(value: unknown): CodexSubagentActivityItem | null {
  if (!isRecord(value) || value.type !== "subagent_activity") return null;
  const id = normalizeNonEmptyString(value.id);
  const agentThreadId = normalizeNonEmptyString(value.agent_thread_id);
  const activity = value.activity;
  const agentPath = normalizeNonEmptyString(value.agent_path);
  const model = normalizeNonEmptyString(value.model);
  const reasoningEffort = normalizeNonEmptyString(value.reasoning_effort);
  if (
    !id ||
    !agentThreadId ||
    (activity !== "started" &&
      activity !== "interacted" &&
      activity !== "interrupted" &&
      activity !== "completed")
  ) {
    return null;
  }
  return {
    id,
    type: "subagent_activity",
    activity,
    agent_thread_id: agentThreadId,
    ...(agentPath ? { agent_path: agentPath } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
  };
}

function taskNameFromAgentPath(agentPath: string | undefined): string | undefined {
  if (!agentPath) return undefined;
  return agentPath.split("/").filter(Boolean).at(-1);
}

/**
 * Collaboration events are not yet declared by the SDK, so every field is an
 * untrusted runtime value. Return a detached, normalized representation and
 * silently discard malformed optional fields.
 */
export function normalizeCodexCollabToolCallItem(value: unknown): CodexCollabToolCallItem | null {
  if (!isRecord(value) || value.type !== "collab_tool_call") return null;
  const id = normalizeNonEmptyString(value.id);
  const tool = normalizeNonEmptyString(value.tool);
  if (!id || !tool) return null;

  const senderThreadId = normalizeNonEmptyString(value.sender_thread_id);
  const receiverThreadIds = normalizeStringArray(value.receiver_thread_ids);
  const prompt = value.prompt === null ? null : normalizeNonEmptyString(value.prompt);
  const status = ITEM_STATUSES.has(value.status as CodexCollabToolCallItem["status"])
    ? (value.status as CodexCollabToolCallItem["status"])
    : undefined;
  const agentsStates: Record<string, CodexCollabAgentState> = {};
  if (isRecord(value.agents_states)) {
    for (const [rawAgentId, rawState] of Object.entries(value.agents_states)) {
      const agentId = normalizeNonEmptyString(rawAgentId);
      const agentState = normalizeAgentState(rawState);
      if (agentId && agentState) agentsStates[agentId] = agentState;
    }
  }

  return {
    id,
    type: "collab_tool_call",
    tool,
    ...(senderThreadId ? { sender_thread_id: senderThreadId } : {}),
    ...(receiverThreadIds ? { receiver_thread_ids: receiverThreadIds } : {}),
    ...(prompt !== undefined || value.prompt === null ? { prompt } : {}),
    ...(Object.keys(agentsStates).length > 0 ? { agents_states: agentsStates } : {}),
    ...(status ? { status } : {}),
  };
}

export function isCodexCollabToolCallItem(value: unknown): value is CodexCollabToolCallItem {
  if (!isRecord(value)) return false;
  const normalized = normalizeCodexCollabToolCallItem(value);
  if (!normalized) return false;
  if (value.sender_thread_id !== undefined && typeof value.sender_thread_id !== "string")
    return false;
  if (
    value.receiver_thread_ids !== undefined &&
    (!Array.isArray(value.receiver_thread_ids) ||
      value.receiver_thread_ids.some((entry) => typeof entry !== "string"))
  )
    return false;
  if (value.prompt !== undefined && value.prompt !== null && typeof value.prompt !== "string")
    return false;
  if (value.agents_states !== undefined) {
    if (!isRecord(value.agents_states)) return false;
    for (const state of Object.values(value.agents_states)) {
      if (!isRecord(state)) return false;
      if (
        state.status !== undefined &&
        !AGENT_STATUSES.has(state.status as CodexCollabAgentStatus)
      ) {
        return false;
      }
      if (
        state.message !== undefined &&
        state.message !== null &&
        typeof state.message !== "string"
      ) {
        return false;
      }
    }
  }
  return (
    value.status === undefined ||
    ITEM_STATUSES.has(value.status as CodexCollabToolCallItem["status"])
  );
}

export function isCodexSpawnTool(tool: string): boolean {
  return tool === "spawn_agent" || tool === "spawn";
}

function getReceiverThreadIds(item: CodexCollabToolCallItem): string[] {
  const ids = new Set(item.receiver_thread_ids ?? []);
  for (const id of Object.keys(item.agents_states ?? {})) ids.add(id);
  return [...ids];
}

/**
 * Transcript spawn outputs may expose only a task path while streamed
 * collaboration items carry the actual child thread IDs. Both sources are
 * emitted in invocation order, so retain that order for transcript hydration.
 */
export function getCodexSpawnedAgentIdsInOrder(items: unknown[]): Array<string | undefined> {
  return items
    .map(normalizeCodexCollabToolCallItem)
    .filter((item): item is CodexCollabToolCallItem => item !== null && isCodexSpawnTool(item.tool))
    .map((item) => {
      const receiverThreadIds = getReceiverThreadIds(item);
      return receiverThreadIds.length === 1 ? receiverThreadIds[0] : undefined;
    });
}

function toToolState(
  status: CodexCollabAgentStatus | undefined,
): TranscriptSubagentPart["toolState"] | undefined {
  switch (status) {
    case "completed":
    case "shutdown":
      return "success";
    case "interrupted":
    case "errored":
    case "not_found":
      return "failure";
    case "pending_init":
    case "running":
      return "pending";
    default:
      return undefined;
  }
}

function appendFinalCollabMessage(
  actions: TranscriptActionPart[],
  message: string | null | undefined,
): TranscriptActionPart[] {
  const content = typeof message === "string" ? message.trim() : "";
  if (!content) return actions;
  // The collab state names no moderation. A child whose transcript holds a
  // hidden or blocked reply may be reporting that reply here, so it is not
  // added again in the clear.
  if (actions.some((action) => action.moderation)) return actions;
  if (actions.some((action) => action.type === "text" && action.content === content)) {
    return actions;
  }
  return [...actions, { type: "text", content }];
}

function makeSubagentPart(
  agentId: string,
  latest: LatestCollabAgentState | undefined,
): TranscriptSubagentPart {
  const taskName = latest?.taskName;
  return {
    type: "subagent",
    content: taskName ?? "subagent",
    subagentId: agentId,
    subagentRole: taskName,
    subagentPrompt: latest?.spawnPrompt,
    subagentActions: appendFinalCollabMessage([], latest?.state?.message),
    subagentActionCount: 0,
    ...(latest?.model ? { subagentModelId: latest.model } : {}),
    ...(latest?.reasoningEffort ? { subagentReasoningEffort: latest.reasoningEffort } : {}),
    toolState:
      toToolState(latest?.state?.status) ??
      (latest?.weakTerminalActivity === "completed"
        ? "success"
        : latest?.weakTerminalActivity === "interrupted"
          ? "failure"
          : "pending"),
  };
}

/**
 * Merge authoritative collaboration state into the richer transcript view.
 * Input events may be partially malformed because the SDK has not published
 * this runtime event type yet; invalid fields are ignored at this boundary.
 */
export function applyCodexCollabStateToSubagentParts(
  transcriptParts: TranscriptSubagentPart[],
  items: unknown[],
): TranscriptSubagentPart[] {
  const collabItems: CodexCollabToolCallItem[] = [];
  const lifecycleItems: Array<CodexCollabToolCallItem | CodexSubagentActivityItem> = [];
  for (const rawItem of items) {
    const collabItem = normalizeCodexCollabToolCallItem(rawItem);
    if (collabItem) {
      collabItems.push(collabItem);
      lifecycleItems.push(collabItem);
      continue;
    }
    const activityItem = normalizeSubagentActivityItem(rawItem);
    if (activityItem) lifecycleItems.push(activityItem);
  }
  if (lifecycleItems.length === 0) return transcriptParts;

  const latestByAgentId = new Map<string, LatestCollabAgentState>();
  const spawnItems = collabItems.filter((item) => isCodexSpawnTool(item.tool));
  const failedSpawnAgentIds = new Set<string>();

  // Preserve the engine's item order. A child can finish one task and then be
  // reactivated by followup_task; app-server emits `interacted` for both that
  // and queue-only send_message calls. The interaction therefore invalidates a
  // stale collab snapshot but leaves the transcript to decide whether the child
  // actually started another turn.
  for (const item of lifecycleItems) {
    if (item.type === "subagent_activity") {
      const previous = latestByAgentId.get(item.agent_thread_id);
      // Activity beats are lifecycle hints, not authoritative outcomes. A
      // started beat can create a pending orphan row, but must not repaint a
      // newer terminal transcript. Interactions without prior state are also
      // ignored because send_message may not wake a completed child.
      //
      // Terminal activities are exceptions. app-server can omit a finished
      // child from later `list_agents` snapshots, so these beats are retained as
      // weak outcomes. They settle only pending rows and cannot repaint a child
      // whose transcript or an authoritative snapshot already finished it.
      const interrupted = item.activity === "interrupted";
      const completed = item.activity === "completed";
      const terminalActivity = interrupted || completed;
      // Only a `started` beat names the model, and it is fixed for the child's
      // lifetime, so it is carried through every later beat and snapshot.
      const model = item.model ?? previous?.model;
      const reasoningEffort = item.reasoning_effort ?? previous?.reasoningEffort;
      if (item.activity !== "started" && !terminalActivity && !previous) continue;
      const previousToolState = toToolState(previous?.state?.status);
      const preserveTerminalState =
        terminalActivity && (previousToolState === "success" || previousToolState === "failure");
      const nextState = preserveTerminalState
        ? previous?.state
        : previous?.state?.message !== undefined
          ? { message: previous.state.message }
          : undefined;
      latestByAgentId.set(item.agent_thread_id, {
        spawnPrompt: previous?.spawnPrompt,
        taskName: previous?.taskName ?? taskNameFromAgentPath(item.agent_path),
        // Retain an authoritative terminal snapshot even when the child
        // transcript is not available. Other activity beats reopen the child
        // while preserving any final message from its earlier task.
        ...(nextState ? { state: nextState } : {}),
        // A started or interacted beat means the child is working again, so an
        // earlier weak terminal outcome no longer describes it.
        ...(terminalActivity && !preserveTerminalState
          ? { weakTerminalActivity: completed ? "completed" : "interrupted" }
          : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
      continue;
    }
    const spawnPrompt =
      isCodexSpawnTool(item.tool) && typeof item.prompt === "string" ? item.prompt : undefined;
    for (const agentId of getReceiverThreadIds(item)) {
      const previous = latestByAgentId.get(agentId);
      const reportedState = item.agents_states?.[agentId];
      // Naming a child is not the same as reporting on it: `receiver_thread_ids`
      // is populated for every collaboration call, while `agents_states` carries
      // an entry only when the call actually observed the child, and that entry
      // may still be message-only. A weak terminal activity therefore survives
      // until something supplies a real status — otherwise a later send/list
      // that says nothing about the child would drop the only terminal evidence
      // it has and return the row to a permanent spinner.
      const reportsStatus = toToolState(reportedState?.status) !== undefined;
      latestByAgentId.set(agentId, {
        state: reportedState ?? previous?.state,
        spawnPrompt: previous?.spawnPrompt ?? spawnPrompt,
        taskName: previous?.taskName,
        ...(previous?.weakTerminalActivity && !reportsStatus
          ? { weakTerminalActivity: previous.weakTerminalActivity }
          : {}),
        ...(previous?.model ? { model: previous.model } : {}),
        ...(previous?.reasoningEffort ? { reasoningEffort: previous.reasoningEffort } : {}),
      });
    }
  }

  const parts = transcriptParts.map((part) => ({
    ...part,
    subagentActions: [...part.subagentActions],
  }));
  const claimedIndexes = new Set<number>();

  // Spawn events and transcript spawn calls are stable in invocation order.
  // Prefer an exact thread ID and otherwise pair an unidentified transcript row
  // by invocation order so failed spawns can also resolve their terminal state.
  spawnItems.forEach((item, spawnIndex) => {
    const receiverIds = getReceiverThreadIds(item);
    if (item.status === "failed") {
      for (const receiverId of receiverIds) failedSpawnAgentIds.add(receiverId);
    }
    const spawnPrompt = typeof item.prompt === "string" ? item.prompt : undefined;

    if (receiverIds.length === 0) {
      let existingIndex =
        item.status === "failed"
          ? parts.findIndex(
              (part, index) =>
                !claimedIndexes.has(index) && !part.subagentId && part.toolState === "failure",
            )
          : -1;
      if (existingIndex < 0) {
        existingIndex = parts.findIndex(
          (part, index) => !claimedIndexes.has(index) && !part.subagentId,
        );
      }
      if (existingIndex < 0) return;
      const existing = parts[existingIndex]!;
      claimedIndexes.add(existingIndex);
      existing.subagentPrompt ??= spawnPrompt;
      if (item.status === "failed") existing.toolState = "failure";
      return;
    }

    receiverIds.forEach((receiverId, receiverIndex) => {
      let existingIndex = parts.findIndex((part) => part.subagentId === receiverId);
      if (existingIndex < 0) {
        const preferredIndex = spawnIndex + receiverIndex;
        if (
          !claimedIndexes.has(preferredIndex) &&
          parts[preferredIndex] &&
          !parts[preferredIndex]?.subagentId &&
          parts[preferredIndex]?.toolState !== "failure"
        ) {
          existingIndex = preferredIndex;
        } else {
          existingIndex = parts.findIndex(
            (part, index) =>
              !claimedIndexes.has(index) && !part.subagentId && part.toolState !== "failure",
          );
        }
      }

      if (existingIndex < 0) {
        parts.push(makeSubagentPart(receiverId, latestByAgentId.get(receiverId)));
        claimedIndexes.add(parts.length - 1);
        return;
      }

      claimedIndexes.add(existingIndex);
      const existing = parts[existingIndex]!;
      existing.subagentId ??= receiverId;
      existing.subagentPrompt ??= spawnPrompt;
      if (item.status === "failed") existing.toolState = "failure";
    });
  });

  const seenAgentIds = new Set<string>();
  for (const part of parts) {
    const agentId = part.subagentId;
    if (!agentId) continue;
    if (seenAgentIds.has(agentId)) continue;
    seenAgentIds.add(agentId);
    const latest = latestByAgentId.get(agentId);
    if (!latest) continue;
    part.subagentRole ??= latest.taskName;
    part.subagentPrompt ??= latest.spawnPrompt;
    // The child's own rollout, when readable, names the model its latest turn
    // actually ran on; the creation-time value fills in when it is not.
    if (latest.model) part.subagentModelId ??= latest.model;
    if (latest.reasoningEffort) part.subagentReasoningEffort ??= latest.reasoningEffort;
    part.toolState = toToolState(latest.state?.status) ?? part.toolState;
    // Resolve a terminal activity that no snapshot ever confirmed, but only for
    // a row still waiting on an outcome. An authoritative snapshot or terminal
    // transcript owns the real result when one exists.
    if (latest.weakTerminalActivity && part.toolState === "pending") {
      part.toolState = latest.weakTerminalActivity === "completed" ? "success" : "failure";
    }
    if (failedSpawnAgentIds.has(agentId)) part.toolState = "failure";
    part.subagentActions = appendFinalCollabMessage(part.subagentActions, latest.state?.message);
  }

  // send/wait/close can refer to an agent spawned in an earlier turn. Keep an
  // inline status row even when this turn has no matching spawn transcript.
  for (const [agentId, latest] of latestByAgentId) {
    if (seenAgentIds.has(agentId)) continue;
    parts.push(makeSubagentPart(agentId, latest));
  }

  return parts;
}

function timelineKeyForSubagent(
  part: { subagentId?: string },
  index: number,
  occurrences: Map<string, number>,
): string {
  const escapedAgentId = part.subagentId?.replaceAll("%", "%25").replaceAll(":", "%3A");
  const identity = part.subagentId ? `id:${escapedAgentId}` : `anonymous:${index}`;
  const occurrence = occurrences.get(identity) ?? 0;
  occurrences.set(identity, occurrence + 1);
  return `${CODEX_TIMELINE_SUBAGENT_PREFIX}${identity}${occurrence > 0 ? `:${occurrence}` : ""}`;
}

interface SubagentSignatureAction {
  type?: string;
  content?: string;
  toolName?: string;
  toolState?: string;
  toolTitle?: string;
  toolOutput?: string;
  toolError?: string;
  moderation?: unknown;
}

interface SubagentSignaturePart {
  content?: string;
  toolState?: string;
  subagentId?: string;
  subagentName?: string;
  subagentRole?: string;
  subagentPrompt?: string;
  subagentActions?: readonly SubagentSignatureAction[];
  subagentActionCount?: number;
  subagentModelId?: string;
  subagentReasoningEffort?: string;
  createdAt?: string;
  toolDurationMs?: number;
}

/**
 * A cheap signature of a sub-agent card's visible snapshot: its scalar fields
 * and, per action, its kind, state and lengths rather than its text. A card is
 * re-probed every two seconds while a child runs, and stringifying every
 * action's output (up to 256 KiB each) for a comparison that almost always
 * matches was the probe's main cost. Matching signatures still need an exact
 * comparison, since two actions can have different output of the same size.
 */
export function codexSubagentCardSignature(part: SubagentSignaturePart): string {
  const actions = part.subagentActions ?? [];
  const fields: unknown[] = [
    part.toolState,
    part.content,
    part.subagentId,
    part.subagentName,
    part.subagentRole,
    part.subagentPrompt?.length,
    part.subagentModelId,
    part.subagentReasoningEffort,
    part.createdAt,
    part.toolDurationMs,
    part.subagentActionCount,
    actions.length,
  ];
  for (const action of actions) {
    fields.push(
      action.type,
      action.toolName,
      action.toolState,
      action.toolTitle,
      action.content?.length,
      action.toolOutput?.length,
      action.toolError?.length,
      action.moderation === undefined ? 0 : 1,
    );
  }
  return JSON.stringify(fields);
}

/**
 * Keep one row per agent and move it to the end of the unified turn timeline
 * only when its visible snapshot changes. Stable agent identities prevent
 * removal or transcript reordering from swapping the meaning of timeline keys.
 *
 * An unchanged card keeps the part object already stored: published parts are
 * compared by reference, so storing the probe's fresh copy would move the
 * row's revision and republish the row with nothing new in it.
 */
export function reconcileCodexSubagentTimeline<T extends { subagentId?: string }>(
  parts: T[],
  timelineOrder: string[],
  currentParts: Map<string, T>,
  fingerprints: Map<string, string>,
): void {
  const activeKeys = new Set<string>();
  const occurrences = new Map<string, number>();

  parts.forEach((part, index) => {
    const key = timelineKeyForSubagent(part, index, occurrences);
    activeKeys.add(key);
    const fingerprint = codexSubagentCardSignature(part as SubagentSignaturePart);
    const previous = currentParts.get(key);
    if (fingerprints.get(key) === fingerprint && isDeepStrictEqual(previous, part)) return;
    currentParts.set(key, part);
    fingerprints.set(key, fingerprint);
    const previousIndex = timelineOrder.indexOf(key);
    if (previousIndex >= 0) timelineOrder.splice(previousIndex, 1);
    timelineOrder.push(key);
  });

  for (const key of Array.from(currentParts.keys())) {
    if (activeKeys.has(key)) continue;
    currentParts.delete(key);
    fingerprints.delete(key);
    const timelineIndex = timelineOrder.indexOf(key);
    if (timelineIndex >= 0) timelineOrder.splice(timelineIndex, 1);
  }
}
