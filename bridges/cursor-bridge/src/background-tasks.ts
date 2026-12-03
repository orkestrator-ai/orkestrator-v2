/**
 * Background sub-agents as `NativeAgentBackgroundTaskSummary` entries.
 *
 * A `task` launch that returns `isBackground` leaves its child running after
 * the launch card settles. The SDK reports the child only through nested
 * updates on the parent run, so when that run ends the bridge settles the card
 * as detached (`settleBackgroundChildren` in `translate.ts`) and the task here
 * with it. See "Provider-neutral turn shapes" in
 * docs/architecture/agent-engines.md.
 *
 * Published on `/status` as `backgroundTasks`, a record keyed by the launch's
 * call id, in the vocabulary the backend's generic snapshot reader
 * (`normalizeClaudeBackgroundTasks`) already parses: epoch `startedAt` and
 * `endedAt`, `taskType: "local_agent"` for kind `agent`, `durationMs`.
 *
 * - `startedAt` is when the launch was first seen.
 * - `durationMs` is settled minus started. A background launch's own
 *   `TaskSuccess.durationMs` times the launch, not the child's work, so it is
 *   not used for a detached child.
 * - `cancellable` is false: the SDK has no per-child stop. (Today's backend
 *   derives it from the status instead, and Cursor does not advertise the
 *   `backgroundTasks` capability, so no stop control is offered either way.)
 *
 * Runtime-only, like the live child registry: a restart settles the cards
 * from the persisted transcript and starts this list empty.
 */
import { stateChanged } from "./state-revision.js";
import type { SessionState } from "./state.js";

/**
 * What a sub-agent card and its task say once nothing can observe the child
 * any more. Re-exported by `translate.ts`, which writes it on the card.
 */
export const DETACHED_SUBAGENT_NOTE =
  "The turn ended while this sub-agent was still running in the background.";

/** Settled entries kept; live ones are bounded by the sub-agent limit. */
const MAX_SETTLED_TASKS = 32;
const MAX_DESCRIPTION_CHARS = 1_000;
const MAX_ROLE_CHARS = 128;

export interface CursorBackgroundTask {
  /** The launch's call id; also the summary's `toolUseId`. */
  id: string;
  status: "running" | "completed";
  description?: string;
  subagentType?: string;
  /** Epoch ms when the launch was first seen. */
  startedAt: number;
  /** Epoch ms when it settled. */
  endedAt?: number;
  durationMs?: number;
  summary?: string;
}

function tasks(state: SessionState): Map<string, CursorBackgroundTask> {
  return (state.backgroundTasks ??= new Map());
}

/** A launch was seen; remember when, in case it turns out to run in the background. */
export function noteSubagentLaunch(
  state: SessionState,
  callId: string,
  details: { description?: string; subagentType?: string },
  now: number = Date.now(),
): void {
  state.subagentLaunchedAt ??= new Map();
  if (!state.subagentLaunchedAt.has(callId)) state.subagentLaunchedAt.set(callId, now);
  const existing = state.backgroundTasks?.get(callId);
  if (existing) {
    if (details.description) existing.description = details.description;
    if (details.subagentType) existing.subagentType = details.subagentType;
  }
}

/** The launch returned with the child still running. */
export function noteBackgroundSubagentRunning(
  state: SessionState,
  callId: string,
  details: { description?: string; subagentType?: string },
  now: number = Date.now(),
): void {
  const startedAt = state.subagentLaunchedAt?.get(callId) ?? now;
  tasks(state).set(callId, {
    id: callId,
    status: "running",
    ...(details.description
      ? { description: details.description.slice(0, MAX_DESCRIPTION_CHARS) }
      : {}),
    ...(details.subagentType
      ? { subagentType: details.subagentType.slice(0, MAX_ROLE_CHARS) }
      : {}),
    startedAt,
  });
  stateChanged(state);
}

/** The launch settled in the foreground (or failed): it is not a background task. */
export function forgetSubagentLaunch(state: SessionState, callId: string): void {
  state.subagentLaunchedAt?.delete(callId);
  if (state.backgroundTasks?.get(callId)?.status === "running") {
    state.backgroundTasks.delete(callId);
    stateChanged(state);
  }
}

/** The parent run ended with this child still running: it is detached, not finished. */
export function settleBackgroundTask(
  state: SessionState,
  callId: string,
  now: number = Date.now(),
): void {
  state.subagentLaunchedAt?.delete(callId);
  const task = state.backgroundTasks?.get(callId);
  if (!task || task.status !== "running") return;
  task.status = "completed";
  task.endedAt = Math.max(now, task.startedAt);
  task.durationMs = task.endedAt - task.startedAt;
  task.summary = DETACHED_SUBAGENT_NOTE;
  // Re-insert so eviction drops the oldest settled first.
  state.backgroundTasks!.delete(callId);
  state.backgroundTasks!.set(callId, task);
  const settled = [...state.backgroundTasks!.values()].filter(
    (entry) => entry.status !== "running",
  );
  for (const entry of settled.slice(0, Math.max(0, settled.length - MAX_SETTLED_TASKS))) {
    state.backgroundTasks!.delete(entry.id);
  }
  stateChanged(state);
}

/** `/status`'s `backgroundTasks`, or undefined when there are none. */
export function publicBackgroundTasks(
  state: SessionState,
): Record<string, Record<string, unknown>> | undefined {
  if (!state.backgroundTasks || state.backgroundTasks.size === 0) return undefined;
  const published: Record<string, Record<string, unknown>> = {};
  for (const task of state.backgroundTasks.values()) {
    published[task.id] = {
      status: task.status,
      taskType: "local_agent",
      toolUseId: task.id,
      startedAt: task.startedAt,
      ...(task.description ? { description: task.description } : {}),
      ...(task.subagentType ? { subagentType: task.subagentType } : {}),
      ...(task.endedAt !== undefined ? { endedAt: task.endedAt } : {}),
      ...(task.durationMs !== undefined ? { durationMs: task.durationMs } : {}),
      ...(task.summary ? { summary: task.summary } : {}),
      cancellable: false,
    };
  }
  return published;
}
