/**
 * Background-task records as transcript rows read them: which tool rows launch
 * or act on a task, and the lifecycle fields a task record contributes.
 *
 * A leaf module, shared by the background-task decoration
 * (`claude-background-task-states.ts`) and the transcript adapters, so
 * neither has to import the other.
 */
import type { ClaudeBackgroundTask, ClaudeMessagePart } from "@/lib/claude-types";
import type { NativeBackgroundTask, NativeBackgroundTaskStatus } from "./native-message-types";
import {
  isBackgroundCapableShellTool,
  recoverBackgroundTaskLaunchId,
} from "@orkestrator/protocol/native-agent";

/**
 * True for a tool whose call launches a subagent.
 *
 * Exported because the renderer routes a promoted launch on the same answer:
 * a subagent card renders the group's captured child tools, a background-task
 * card has none to render. Two copies of this list would let those decisions
 * disagree and silently drop a child's captured activity.
 */
export function isTaskTool(toolName?: string): boolean {
  const normalized = toolName?.trim().toLowerCase();
  return normalized === "task" || normalized === "agent" || normalized === "spawn_subagent";
}

export function backgroundTaskAgentState(
  status: ClaudeBackgroundTask["status"],
): NonNullable<ClaudeMessagePart["agentState"]> {
  switch (status) {
    case "pending":
    case "running":
    case "paused":
      return "active";
    case "completed":
      return "finished";
    case "failed":
    case "killed":
      return "failed";
  }
}

export function stringArgument(
  args: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!args) return undefined;
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function normalizeToolName(toolName?: string): string | undefined {
  return typeof toolName === "string" ? toolName.trim().toLowerCase() : undefined;
}

/*
 * Providers spell these tools in either casing convention, exactly as the task
 * todo tools do (`todo-tool.ts`). The argument lookups already accept both
 * `task_id` and `taskId`, so the tool-name check must not be the strict half.
 */
const BACKGROUND_TASK_STOP_TOOL_NAMES = new Set(["taskstop", "task_stop"]);
const BACKGROUND_TASK_ACTION_TOOL_NAMES = new Set([
  ...BACKGROUND_TASK_STOP_TOOL_NAMES,
  "taskoutput",
  "task_output",
]);

/** True for the tool that stops a background task, in any supported spelling. */
export function isBackgroundTaskStopTool(toolName?: string): boolean {
  const normalized = normalizeToolName(toolName);
  return normalized !== undefined && BACKGROUND_TASK_STOP_TOOL_NAMES.has(normalized);
}

/** True for any tool that acts on an existing background task by id. */
export function isBackgroundTaskActionTool(toolName?: string): boolean {
  const normalized = normalizeToolName(toolName);
  return normalized !== undefined && BACKGROUND_TASK_ACTION_TOOL_NAMES.has(normalized);
}

/**
 * The id of the background task this row launched, if it launched one.
 *
 * `backgroundTaskId` is the projection's recovery, performed before the result
 * moved behind a detail reference — which is every projected row, so it is the
 * path that actually fires in the app. The output scan still matters for
 * optimistic and bridge-direct messages that carry their result inline.
 */
export function backgroundTaskIdFromLaunchOutput(
  part: Pick<ClaudeMessagePart, "backgroundTaskId" | "toolArgs" | "toolName" | "toolOutput">,
): string | undefined {
  if (part.backgroundTaskId) return part.backgroundTaskId;
  return recoverBackgroundTaskLaunchId(part);
}

export function isWorkflowLaunch(
  toolName: string | undefined,
  task: Pick<NativeBackgroundTask, "kind"> | undefined,
): boolean {
  return task?.kind === "workflow" && normalizeToolName(toolName) === "workflow";
}

/**
 * True for a tool row that owns a background task.
 *
 * An explicit `run_in_background` argument is the common case. A shell row
 * whose result named a task id is the other one: Claude backgrounds a running
 * command on Ctrl+B and on a foreground timeout, and neither can change the
 * arguments the command was launched with, so the argument alone would leave
 * both unlabelled and uncontrollable.
 */
export function isBackgroundTaskLaunch(
  part: ClaudeMessagePart,
  recoveredId: string | undefined,
  task: ClaudeBackgroundTaskState | undefined,
): boolean {
  if (part.type !== "tool-invocation") return false;
  return (
    isWorkflowLaunch(part.toolName, task) ||
    part.toolArgs?.run_in_background === true ||
    (recoveredId !== undefined && isBackgroundCapableShellTool(part.toolName))
  );
}

export function sameBackgroundTask(
  left: ClaudeMessagePart["backgroundTask"],
  right: ClaudeMessagePart["backgroundTask"],
): boolean {
  return (
    left?.id === right?.id &&
    left?.description === right?.description &&
    left?.status === right?.status &&
    left?.startedAt === right?.startedAt &&
    left?.settledAt === right?.settledAt &&
    BACKGROUND_TASK_DETAIL_KEYS.every((key) => key === "usage" || left?.[key] === right?.[key]) &&
    left?.usage?.totalTokens === right?.usage?.totalTokens &&
    left?.usage?.toolUses === right?.usage?.toolUses &&
    left?.usage?.durationMs === right?.usage?.durationMs
  );
}

export function settledAtField(settledAt: string | undefined): { settledAt?: string } {
  return settledAt ? { settledAt } : {};
}

export function startedAtField(startedAt: string | undefined): { startedAt?: string } {
  return startedAt ? { startedAt } : {};
}

export type BackgroundTaskDetails = Pick<
  NativeBackgroundTask,
  | "error"
  | "summary"
  | "outputFile"
  | "usage"
  | "agentRole"
  | "kind"
  | "durationMs"
  | "cancellable"
  | "parentTaskId"
  | "prompt"
  | "command"
  | "outputTail"
  | "workflowName"
  | "lastToolName"
  | "progressSummary"
  | "pausedMs"
  | "endReason"
  | "workflowAgents"
  | "workflowAgentsOmitted"
  | "workflowAgentCounts"
>;

const BACKGROUND_TASK_DETAIL_KEYS = [
  "error",
  "summary",
  "outputFile",
  "usage",
  "agentRole",
  "kind",
  "parentTaskId",
  "prompt",
  "command",
  "outputTail",
  "workflowName",
  "lastToolName",
  "progressSummary",
  "pausedMs",
  "endReason",
  "workflowAgents",
  "workflowAgentsOmitted",
  "workflowAgentCounts",
] as const satisfies ReadonlyArray<keyof BackgroundTaskDetails>;

/** What the task's record says beyond its lifecycle, carrying only fields it has. */
export function backgroundTaskDetails(
  task: BackgroundTaskDetails | undefined,
): BackgroundTaskDetails {
  if (!task) return {};
  const details: Record<string, unknown> = {};
  for (const key of BACKGROUND_TASK_DETAIL_KEYS) {
    if (task[key]) details[key] = task[key];
  }
  // Falsy but meaningful: `cancellable: false` hides the stop control, and a
  // settled task can take 0 ms. Absent stays absent.
  if (typeof task.cancellable === "boolean") details.cancellable = task.cancellable;
  if (typeof task.durationMs === "number" && Number.isFinite(task.durationMs)) {
    details.durationMs = Math.max(0, task.durationMs);
  }
  return details as BackgroundTaskDetails;
}

export function backgroundTaskStartedAt(
  task: { startedAt?: number | string } | undefined,
): string | undefined {
  if (!task || task.startedAt === undefined) return undefined;
  const epoch = typeof task.startedAt === "number" ? task.startedAt : Date.parse(task.startedAt);
  if (!Number.isFinite(epoch)) return undefined;
  /*
   * A finite epoch can still sit outside the range `Date` represents — a bridge
   * reporting nanoseconds is enough — and `toISOString` throws there rather than
   * returning anything. This runs inside the decoration memo on the render path,
   * so an unguarded throw would take the whole transcript down to lose one
   * timer. Same guard `backgroundTaskSettledAt` uses below.
   */
  const date = new Date(epoch);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

/**
 * The backend's terminal edge for one task, whichever shape reported it.
 *
 * The projection carries an ISO `settledAt`; the bridge's own record carries an
 * epoch `endedAt`, which some callers still pass through directly. Only a
 * terminal task has a position: a live one belongs at the bottom, and a stale
 * edge left on a revived task would drag it back up the transcript.
 */
export function backgroundTaskSettledAt(
  task:
    | {
        status?: ClaudeBackgroundTask["status"];
        endedAt?: number;
        settledAt?: string;
      }
    | undefined,
): string | undefined {
  if (!task || !task.status) return undefined;
  if (task.status === "pending" || task.status === "running" || task.status === "paused") {
    return undefined;
  }
  if (task.settledAt) return task.settledAt;
  if (typeof task.endedAt !== "number" || !Number.isFinite(task.endedAt)) return undefined;
  const endedAt = new Date(task.endedAt);
  return Number.isFinite(endedAt.getTime()) ? endedAt.toISOString() : undefined;
}

/**
 * What this decoration reads off a task record, whichever shape supplied it.
 *
 * Two shapes reach it — the bridge's own `ClaudeBackgroundTask` and the
 * projection's summary — and they agree on every field named here while
 * disagreeing elsewhere: `startedAt` is epoch milliseconds on one and an ISO
 * string on the other. Naming what is used keeps that disagreement out of a
 * function that touches neither.
 */
export interface ClaudeBackgroundTaskState {
  id: string;
  toolUseId?: string;
  description?: string;
  status: ClaudeBackgroundTask["status"];
  /** Launch edge, in bridge epoch milliseconds or projection ISO form. */
  startedAt?: number | string;
  /** Terminal edge as the bridge records it, in epoch milliseconds. */
  endedAt?: number;
  /** Terminal edge as the projection carries it; see `settledAt` there. */
  settledAt?: string;
  error?: string;
  summary?: string;
  outputFile?: string;
  usage?: NativeBackgroundTask["usage"];
  /** Projection only; see the protocol summary's `agentRole`. */
  agentRole?: string;
  kind?: NativeBackgroundTask["kind"];
  /** See the protocol summary's `durationMs`. */
  durationMs?: number;
  /** See the protocol summary's `cancellable`. */
  cancellable?: boolean;
  parentTaskId?: string;
  prompt?: string;
  command?: string;
  outputTail?: string;
  workflowName?: string;
  lastToolName?: string;
  progressSummary?: string;
  pausedMs?: number;
  endReason?: NativeBackgroundTask["endReason"];
  workflowAgents?: NativeBackgroundTask["workflowAgents"];
  workflowAgentsOmitted?: number;
  workflowAgentCounts?: NativeBackgroundTask["workflowAgentCounts"];
}

export interface ClaudeBackgroundTaskStateOptions {
  /**
   * The session's turn has stopped (idle, or ended on an error), as its
   * authoritative snapshot reports it. Only launches in that turn can use
   * its liveness; older launches need a live, linked parent agent task.
   * Absent while the snapshot is unknown.
   */
  turnSettled?: boolean;
  /** Snapshot turn start; also identifies older rows in a paged transcript. */
  turnStartedAt?: number;
}

export function isLiveBackgroundTask(status: NativeBackgroundTaskStatus): boolean {
  return status === "running" || status === "pending" || status === "paused";
}

/**
 * Whether the provider settled this task while resuming, from an earlier
 * process this session never saw it run in.
 */
export function isResumeCleanupTask(task: {
  endReason?: NativeBackgroundTask["endReason"];
}): boolean {
  return task.endReason === "resume-cleanup";
}
