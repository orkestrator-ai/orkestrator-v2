// Session Manager Service
// Handles session state and interacts with Claude Agent SDK

import type {
  SessionState,
  BackgroundTaskSnapshot,
  StopBackgroundTaskResult,
} from "../types/index.js";
import { MAX_SHELL_TASK_DETAILS, updateSessionPreferences } from "./session-preferences.js";
import { eventEmitter } from "./event-emitter.js";
import { debugLog } from "./logger.js";
import { sessions } from "./session-manager-core.js";
import type { BackgroundTaskSystemMessage } from "./session-manager-task-records.js";
import type { ClaudeRuntime } from "./session-manager-runtime.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  backgroundTasksForSnapshot,
  LIVE_BACKGROUND_TASK_STATUSES,
} from "./background-task-snapshot.js";
import {
  isWorkflowTaskEdge,
  mergeWorkflowProgress,
  settleWorkflowAgents,
} from "./background-task-workflow.js";

const log = createLogger("bridge.claude");

type BackgroundTaskLaunch = {
  id: string;
  toolUseId?: string;
  description?: string;
  /** Agent type, when the launch is a subagent's `SubagentStart` hook. */
  subagentType?: string;
};
const PROVISIONAL_BACKGROUND_TASK_PREFIX = "pending-bash:";
const MAX_BACKGROUND_TASK_CANDIDATES = 128;
function provisionalBackgroundTaskId(toolUseId: string): string {
  return `${PROVISIONAL_BACKGROUND_TASK_PREFIX}${toolUseId}`;
}

// Defined beside the snapshot projection, which needs it without a cycle.
export { LIVE_BACKGROUND_TASK_STATUSES };

/**
 * The summary Claude Code puts on each task its resume scan marks.
 *
 * On resume the CLI looks through the previous process's transcript for
 * background shells, Monitors, workflows and agents with no completion record.
 * When it finds several, it stops each one with this exact summary and reports
 * them together to the model in one aggregate notice. Nothing else in the CLI
 * emits this text. The scan also catches tasks that ended long before. A
 * Monitor that expires leaves a notice with no `<status>`, which the scan does
 * not count as an ending.
 */
export const CLAUDE_RESUME_ORPHAN_SUMMARY =
  "Orphaned by a previous Claude Code process exit and reported in an aggregate summary.";

/**
 * What a terminal edge from the CLI's resume scan means here, if it is one.
 *
 * `cleanup`: a task this session has no record of. It ran in a process that is
 * gone, so the edge carries no name and no real end time, and is housekeeping
 * rather than work the reader saw. `already-settled`: a task whose ending this
 * session already recorded, which the scan has no grounds to relabel stopped.
 * A task still live here is not claimed: it keeps the ordinary stopped edge.
 *
 * Only `stopped` edges qualify. The scan marks agents `failed`, because their
 * in-process state really was lost, and that stays visible.
 */
export function resumeOrphanScanOutcome(
  message: Pick<BackgroundTaskSystemMessage, "subtype" | "status" | "summary">,
  previous: BackgroundTaskSnapshot | undefined,
): "cleanup" | "already-settled" | undefined {
  if (
    message.subtype !== "task_notification" ||
    message.status !== "stopped" ||
    message.summary !== CLAUDE_RESUME_ORPHAN_SUMMARY
  ) {
    return undefined;
  }
  if (!previous) return "cleanup";
  return LIVE_BACKGROUND_TASK_STATUSES.has(previous.status) ? undefined : "already-settled";
}

/**
 * The background work one Claude CLI owns.
 *
 * A session runs one CLI (`session.claudeRuntime`), and only the process that
 * started a task can stop it: a CLI asked to stop an id it never started
 * answers `ok` without reaching anything. So ownership is the runtime's own
 * state, fed by the task hooks (`TaskCreated`, `TaskCompleted`,
 * `SubagentStart`), the `task_*` and `background_tasks_changed` frames and
 * the Bash calls of that process, and it ends with the process
 * (`releaseClaudeRuntimeTasks`).
 */
export interface ClaudeRuntimeTasks {
  /**
   * Live tasks this process started. What keeps it from being released while
   * a task still runs after its turn let go of the foreground, and the only
   * process a stop for one of them may reach.
   */
  readonly live: Set<string>;
  /**
   * Built-in Bash calls whose tool result has not arrived yet.
   *
   * These are deliberately not exposed as background tasks: a foreground
   * command is only a candidate until its provider-authored result says it was
   * backgrounded. Holding it here keeps a result frame that races ahead of
   * that evidence from releasing the CLI. Bounded by
   * `MAX_BACKGROUND_TASK_CANDIDATES`.
   */
  readonly candidates: Set<string>;
  /**
   * Tasks the level signal dropped before their terminal edge explained why.
   *
   * The SDK leaves the order of `background_tasks_changed` and
   * `task_notification` for one transition unspecified. Through Agent SDK
   * 0.3.284 the level came first; 0.3.292 (still in 0.3.309) documents a
   * finishing task leaving the level *after* its edge. When the level does
   * come first, the task leaves the live set with no outcome attached.
   * Parking the snapshot here keeps liveness honest (the task is gone from
   * `session.backgroundTasks`, so no stale running indicator can wedge) while
   * still letting the edge settle it with its original description and start
   * time instead of a fabricated one. Bounded by
   * `MAX_SETTLING_BACKGROUND_TASKS`.
   */
  readonly settling: Map<string, BackgroundTaskSnapshot>;
  /**
   * Tasks this bridge asked the CLI to stop (`stopBackgroundTask`) whose
   * terminal edge has not been read yet.
   *
   * The CLI answers a stop with a `stopped` edge, which can arrive before its
   * answer to the stop request itself, but it starts no model turn for it:
   * CLI 2.1.319 queues the `killed` notification for the next prompt (seen in
   * the rollout's queue operations, todo 0005 task 10). So the edge of a task
   * stopped from here owes no continuation; waiting for one refused every
   * launch-only change, as "still running background work", until the idle
   * window closed the CLI. Bounded by `MAX_SETTLING_BACKGROUND_TASKS`.
   */
  readonly stopRequested: Set<string>;
}

export function createClaudeRuntimeTasks(): ClaudeRuntimeTasks {
  return { live: new Set(), candidates: new Set(), settling: new Map(), stopRequested: new Set() };
}

/**
 * Whether a terminal edge for `taskId` answers a stop this bridge requested,
 * and so owes no continuation. `status` is the ending the edge reports, when
 * it reports one: a task that completed or failed on its own before the stop
 * reached it keeps the ordinary continuation. Only the `task_notification`
 * edge consumes the mark (`consume`), since the patch and the level signal
 * that may precede it describe the same ending.
 */
export function stopRequestedEdge(
  owner: Pick<TaskOwner, "tasks"> | undefined,
  taskId: string,
  status: string | undefined,
  options: { consume?: boolean } = {},
): boolean {
  if (!owner?.tasks.stopRequested.has(taskId)) return false;
  if (status !== undefined && status !== "killed" && status !== "stopped") {
    owner.tasks.stopRequested.delete(taskId);
    return false;
  }
  if (options.consume) owner.tasks.stopRequested.delete(taskId);
  return true;
}

/** What owns background work: the session's CLI. */
type TaskOwner = Pick<ClaudeRuntime, "session" | "control" | "tasks">;

/**
 * The CLI that owns `taskId`, if one still does.
 *
 * Only the session's current runtime can: a process that ended has released
 * everything it owned (`releaseClaudeRuntimeTasks`), and a new one starts only
 * after the old one has ended.
 */
export function backgroundTaskOwner(
  session: SessionState,
  taskId: string,
): ClaudeRuntime | undefined {
  const runtime = session.claudeRuntime;
  return runtime?.tasks.live.has(taskId) ? runtime : undefined;
}

/** Forget that the session's CLI owns `taskId`. */
function releaseBackgroundTask(session: SessionState, taskId: string): void {
  session.claudeRuntime?.tasks.live.delete(taskId);
}

/**
 * Track one unresolved Bash invocation, up to a bound.
 *
 * Past the bound the invocation is simply not tracked. Throwing here would
 * propagate out of the message loop into the turn's error path, which marks
 * the session failed *and* settles every live background task the CLI owned
 * — destroying real work to protect a set of at most 128 short strings. Not
 * tracking degrades to the pre-candidate behaviour for that one command: its
 * CLI may be released early, which is the smaller harm by a wide margin.
 */
export function registerBackgroundTaskCandidate(
  runtime: TaskOwner | undefined,
  toolUseId: string,
): void {
  if (!runtime) return;
  const { candidates } = runtime.tasks;
  if (!candidates.has(toolUseId) && candidates.size >= MAX_BACKGROUND_TASK_CANDIDATES) {
    log.warn("task.candidate-bound-reached", {
      sessionId: runtime.session.id,
      bound: MAX_BACKGROUND_TASK_CANDIDATES,
    });
    return;
  }
  candidates.add(toolUseId);
}

/** Resolve a Bash candidate, answering the CLI that was holding it. */
export function takeBackgroundTaskCandidate(
  session: SessionState,
  toolUseId: string | undefined,
): ClaudeRuntime | undefined {
  if (!toolUseId) return undefined;
  const runtime = session.claudeRuntime;
  return runtime?.tasks.candidates.delete(toolUseId) ? runtime : undefined;
}

export function takeProvisionalBackgroundTask(
  session: SessionState,
  toolUseId: string | undefined,
): {
  task?: BackgroundTaskSnapshot;
  owner?: ClaudeRuntime;
} {
  const candidateOwner = takeBackgroundTaskCandidate(session, toolUseId);
  if (!toolUseId) return { owner: candidateOwner };
  const provisionalId = provisionalBackgroundTaskId(toolUseId);
  const task = session.backgroundTasks?.[provisionalId];
  const owner = backgroundTaskOwner(session, provisionalId) ?? candidateOwner;
  if (task) {
    const nextTasks = { ...session.backgroundTasks };
    delete nextTasks[provisionalId];
    session.backgroundTasks = Object.keys(nextTasks).length > 0 ? nextTasks : undefined;
  }
  releaseBackgroundTask(session, provisionalId);
  return { task, owner };
}

// Hook-restarted runs have an authoritative stop hook. Stream frames have no run
// identity, so they cannot end that run while its hook still says it is live.
// Weak membership follows immutable snapshots without retaining task history.
const hookRunningTasks = new WeakSet<BackgroundTaskSnapshot>();

export function isHookRunningBackgroundTask(task: BackgroundTaskSnapshot | undefined): boolean {
  return !!task && LIVE_BACKGROUND_TASK_STATUSES.has(task.status) && hookRunningTasks.has(task);
}

export function inheritBackgroundTaskHookRun(
  previous: BackgroundTaskSnapshot | undefined,
  next: BackgroundTaskSnapshot,
): void {
  if (isHookRunningBackgroundTask(previous)) hookRunningTasks.add(next);
}

type BackgroundTaskMetadata = Pick<
  BackgroundTaskSnapshot,
  | "taskType"
  | "parentTaskId"
  | "prompt"
  | "command"
  | "outputTail"
  | "workflowName"
  | "ambient"
  | "lastToolName"
  | "progressSummary"
  | "pausedMs"
  | "endReason"
  | "workflowAgents"
  | "workflowAgentsOmitted"
  | "workflowAgentCounts"
  | "workflowAgentIds"
  | "workflowAgentLabels"
  | "workflowRunId"
>;

const BACKGROUND_TASK_METADATA_KEYS = [
  "taskType",
  "parentTaskId",
  "prompt",
  "command",
  "outputTail",
  "workflowName",
  "ambient",
  "lastToolName",
  "progressSummary",
  "pausedMs",
  "endReason",
  "workflowAgents",
  "workflowAgentsOmitted",
  "workflowAgentCounts",
  "workflowAgentIds",
  "workflowAgentLabels",
  "workflowRunId",
] as const satisfies ReadonlyArray<keyof BackgroundTaskMetadata>;

/**
 * What a task record says beyond its lifecycle, carrying only fields it has.
 *
 * Every edge rebuilds the snapshot field by field, so each one spreads this to
 * keep what an earlier edge (or hook) learned about the task.
 */
export function carriedTaskMetadata(
  task: BackgroundTaskSnapshot | undefined,
): BackgroundTaskMetadata {
  if (!task) return {};
  const carried: Record<string, unknown> = {};
  for (const key of BACKGROUND_TASK_METADATA_KEYS) {
    if (task[key] !== undefined) carried[key] = task[key];
  }
  return carried as BackgroundTaskMetadata;
}

/** Metadata that belongs to one run of a task, cleared when a resume starts another. */
export const RUN_SCOPED_TASK_METADATA_RESET = {
  outputTail: undefined,
  lastToolName: undefined,
  progressSummary: undefined,
  pausedMs: undefined,
  endReason: undefined,
  workflowAgents: undefined,
  workflowAgentsOmitted: undefined,
  workflowAgentCounts: undefined,
  workflowAgentIds: undefined,
  workflowAgentLabels: undefined,
  workflowRunId: undefined,
} as const satisfies BackgroundTaskMetadata;

/**
 * The metadata one parsed task message reports, carrying only fields it has.
 *
 * `previous` is the task's record before this message, which is what says a
 * frame with no list of its own still belongs to a workflow: a workflow's
 * progress frames name its latest agent where other tasks put their own name
 * and tool, so those become its status line instead.
 */
export function taskMessageMetadata(
  message: BackgroundTaskSystemMessage,
  previous?: BackgroundTaskSnapshot,
): BackgroundTaskMetadata {
  const workflow = isWorkflowTaskEdge(message, previous);
  // On every other subtype `summary` is the terminal report, not a status.
  // Agent-specific workflow progress carries a label in last_tool_name and
  // the phase and label in description. Heartbeats and closing frames carry
  // rows too, but repeat the launch title without naming an agent.
  const progressSummary =
    message.subtype !== "task_progress"
      ? undefined
      : workflow
        ? message.last_tool_name && message.description
        : message.summary;
  return {
    ...(message.task_type
      ? { taskType: message.task_type }
      : workflow
        ? { taskType: "local_workflow" }
        : {}),
    ...(message.parent_task_id ? { parentTaskId: message.parent_task_id } : {}),
    ...(message.prompt ? { prompt: message.prompt } : {}),
    ...(message.workflow_name ? { workflowName: message.workflow_name } : {}),
    ...(message.ambient ? { ambient: true } : {}),
    ...(message.last_tool_name && !workflow ? { lastToolName: message.last_tool_name } : {}),
    ...(progressSummary ? { progressSummary } : {}),
    ...(workflow && message.run_id ? { workflowRunId: message.run_id } : {}),
    ...(message.workflow_progress
      ? mergeWorkflowProgress(message.workflow_progress, previous)
      : {}),
    ...(message.patch?.total_paused_ms !== undefined
      ? { pausedMs: message.patch.total_paused_ms }
      : {}),
    ...(message.reason ? { endReason: message.reason } : {}),
  };
}

type ShellTaskFields = Pick<BackgroundTaskSnapshot, "command" | "outputTail" | "error">;

const MAX_SHELL_COMMANDS = MAX_SHELL_TASK_DETAILS;
const MAX_SHELL_COMMAND_LENGTH = 4_000;
const SHELL_OUTPUT_TAIL_LENGTH = 2_000;

function boundedShellText(text: string, keep: "head" | "tail", maxLength: number): string {
  const cleaned = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  if (cleaned.length <= maxLength) return cleaned.trim();
  // `…` marks the cut so a bounded command is never mistaken for the whole one.
  return keep === "head"
    ? `${cleaned.slice(0, maxLength).trimEnd()}…`
    : `…${cleaned.slice(-maxLength).trimStart()}`;
}

function backgroundTaskByToolUseId(
  session: SessionState,
  toolUseId: string,
): BackgroundTaskSnapshot | undefined {
  const provisionalId = provisionalBackgroundTaskId(toolUseId);
  return (
    Object.values(session.backgroundTasks ?? {}).find(
      (task) => task.toolUseId === toolUseId && task.id !== provisionalId,
    ) ?? session.backgroundTasks?.[provisionalId]
  );
}

function patchBackgroundTask(
  session: SessionState,
  task: BackgroundTaskSnapshot,
  patch: Partial<BackgroundTaskSnapshot>,
): void {
  const next = { ...task, ...patch };
  inheritBackgroundTaskHookRun(task, next);
  session.backgroundTasks = { ...session.backgroundTasks, [task.id]: next };
  emitBackgroundTaskSnapshot(session);
}

async function persistShellTaskFields(
  sdkSessionId: string,
  toolUseId: string,
  fields: { command?: string; outputTail?: string; error?: string },
): Promise<boolean> {
  const { command, outputTail, error } = fields;
  try {
    await updateSessionPreferences(sdkSessionId, {
      shellTaskDetails: [
        {
          toolUseId,
          ...(command !== undefined ? { command } : {}),
          ...(outputTail !== undefined ? { outputTail } : {}),
          ...(error !== undefined ? { error } : {}),
        },
      ],
    });
    return true;
  } catch {
    // Content-free: hook payloads must never reach logs.
    log.warn("task.details-persist-failed");
    return false;
  }
}

function cacheShellTaskFields(
  session: SessionState,
  toolUseId: string,
  fields: ShellTaskFields & {
    completed?: boolean;
  },
): void {
  const commands = (session.shellCommands ??= new Map());
  const previous = commands.get(toolUseId);
  commands.delete(toolUseId);
  while (commands.size >= MAX_SHELL_COMMANDS) {
    const oldest = commands.keys().next().value;
    if (oldest === undefined) break;
    commands.delete(oldest);
  }
  // New fields have not reached the preference file yet.
  commands.set(toolUseId, {
    command: previous?.command,
    outputTail: previous?.outputTail,
    error: previous?.error,
    completed: previous?.completed,
    ...fields,
  });
}

/**
 * Remember the command one Bash call runs, so a task the CLI registers for it
 * can say what it runs. Oldest entries go first past the bound.
 *
 * The details stay in memory: a call no background task correlates with
 * writes nothing (efficiency B-2, maintainer sign-off 2026-12-06, option A).
 * They are persisted when a task correlates, here, in {@link recordShellResult}
 * or when the launch or a task edge arrives ({@link takeShellTaskFields}).
 * A crash between the command and correlation loses that command's details.
 */
export async function recordShellCommand(
  session: SessionState,
  toolUseId: string,
  command: string,
): Promise<void> {
  if (toolUseId.length === 0 || toolUseId.length > 512) return;
  const bounded = boundedShellText(command, "head", MAX_SHELL_COMMAND_LENGTH);
  if (!bounded) return;
  cacheShellTaskFields(session, toolUseId, { command: bounded });
  await enrichShellTaskFromHook(session, toolUseId);
}

function shellTaskFields(entry: ShellTaskFields | undefined): ShellTaskFields {
  const { command, outputTail, error } = entry ?? {};
  return {
    ...(command !== undefined ? { command } : {}),
    ...(outputTail !== undefined ? { outputTail } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

async function enrichShellTaskFromHook(session: SessionState, toolUseId: string): Promise<void> {
  const task = backgroundTaskByToolUseId(session, toolUseId);
  if (!task) return;
  if (task.id === provisionalBackgroundTaskId(toolUseId)) {
    patchBackgroundTask(session, task, shellTaskFields(session.shellCommands?.get(toolUseId)));
    return;
  }
  const fields = await takeShellTaskFields(session, toolUseId);
  const current = backgroundTaskByToolUseId(session, toolUseId);
  if (current?.id === task.id) patchBackgroundTask(session, current, fields);
}

/**
 * Wait for a correlated call's preference write before publishing its task.
 * A failed write leaves the entry available for the next correlation to retry.
 */
export async function takeShellTaskFields(
  session: SessionState,
  toolUseId: string | undefined,
): Promise<ShellTaskFields> {
  if (!toolUseId) return {};
  const entry = session.shellCommands?.get(toolUseId);
  if (!entry) return {};
  const fields = shellTaskFields(entry);
  const sdkSessionId = session.sdkSessionId;
  if (!sdkSessionId || Object.keys(fields).length === 0) {
    if (entry.completed) session.shellCommands?.delete(toolUseId);
    return fields;
  }
  if (!entry.durable && !entry.writing) {
    entry.writing = persistShellTaskFields(sdkSessionId, toolUseId, fields).then((saved) => {
      // A later hook can replace this entry with richer fields while it writes.
      if (session.shellCommands?.get(toolUseId) !== entry) return;
      entry.writing = undefined;
      if (!saved) return;
      if (entry.completed) session.shellCommands.delete(toolUseId);
      else entry.durable = true;
    });
  }
  if (entry.writing) {
    await entry.writing;
    // A hook can deliver newer output while the command-only write is pending.
    const latest = session.shellCommands?.get(toolUseId);
    if (latest && latest !== entry) return takeShellTaskFields(session, toolUseId);
  }
  return fields;
}

/**
 * Attach how a shell task's command ended to its task.
 *
 * A backgrounded call's result only says the command was moved to the
 * background; its output is in the task's output file instead, so that result
 * attaches nothing. A failed call's error names the exit code first.
 */
export async function recordShellResult(
  session: SessionState,
  toolUseId: string,
  result: { output?: string; failure?: string; interrupted?: boolean; backgrounded?: boolean },
): Promise<void> {
  if (result.backgrounded || toolUseId.length === 0 || toolUseId.length > 512) return;
  const task = backgroundTaskByToolUseId(session, toolUseId);
  const [firstLine = "", ...rest] = (result.failure ?? "").split("\n");
  const exitLine = /^exit code \d+/i.test(firstLine.trim()) ? firstLine.trim() : undefined;
  const output =
    result.failure !== undefined ? (exitLine ? rest.join("\n") : result.failure) : result.output;
  const outputTail = output ? boundedShellText(output, "tail", SHELL_OUTPUT_TAIL_LENGTH) : "";
  const patch: Partial<BackgroundTaskSnapshot> = {
    ...(outputTail ? { outputTail } : {}),
    ...(result.failure !== undefined && task?.error === undefined
      ? {
          error: exitLine
            ? boundedShellText(exitLine, "head", 255)
            : result.interrupted
              ? "Interrupted"
              : "Command failed",
        }
      : {}),
  };
  cacheShellTaskFields(session, toolUseId, { ...patch, completed: true });
  await enrichShellTaskFromHook(session, toolUseId);
}

/** Publish a launch, preserving terminal records unless a start hook names a new run. */
export function recordBackgroundTaskLaunch(
  session: SessionState,
  launch: BackgroundTaskLaunch,
  owner: TaskOwner | undefined,
  options?: { newRun?: boolean; shellFields?: ShellTaskFields },
): void {
  takeBackgroundTaskCandidate(session, launch.toolUseId);
  const provisionalId = launch.toolUseId
    ? provisionalBackgroundTaskId(launch.toolUseId)
    : undefined;
  const confirmed = launch.id !== provisionalId;
  const provisional =
    provisionalId && confirmed ? session.backgroundTasks?.[provisionalId] : undefined;
  const parked = options?.newRun ? takeSettlingBackgroundTask(session, launch.id) : undefined;
  const stored = session.backgroundTasks?.[launch.id] ?? provisional ?? parked?.task;
  const restarted =
    options?.newRun === true &&
    stored !== undefined &&
    (!LIVE_BACKGROUND_TASK_STATUSES.has(stored.status) || parked !== undefined);
  // The finished run's parked snapshot must not describe this one.
  const previous = restarted
    ? {
        ...stored,
        ...RUN_SCOPED_TASK_METADATA_RESET,
        startedAt: Date.now(),
        endedAt: undefined,
        error: undefined,
        summary: undefined,
        outputFile: undefined,
        durationMs: undefined,
        usage: undefined,
      }
    : stored;
  const status = restarted ? "running" : (previous?.status ?? "running");
  const nextTasks = { ...session.backgroundTasks };
  if (provisionalId && confirmed) {
    delete nextTasks[provisionalId];
    releaseBackgroundTask(session, provisionalId);
  }
  session.backgroundTasks = boundBackgroundTaskHistory({
    ...nextTasks,
    [launch.id]: {
      id: launch.id,
      toolUseId: launch.toolUseId ?? previous?.toolUseId,
      // A hook names only the agent type; the original launch said what the
      // work was, and a woken run is still that work.
      description: restarted
        ? (previous?.description ?? launch.description)
        : (launch.description ?? previous?.description),
      status,
      isBackgrounded: previous?.isBackgrounded ?? true,
      startedAt: previous?.startedAt ?? Date.now(),
      endedAt: previous?.endedAt,
      error: previous?.error,
      summary: previous?.summary,
      outputFile: previous?.outputFile,
      usage: previous?.usage,
      subagentType: launch.subagentType ?? previous?.subagentType,
      ...carriedTaskMetadata(previous),
      ...(confirmed
        ? options?.shellFields
        : shellTaskFields(
            launch.toolUseId ? session.shellCommands?.get(launch.toolUseId) : undefined,
          )),
    },
  });
  const task = session.backgroundTasks[launch.id]!;
  if (restarted) hookRunningTasks.add(task);
  else inheritBackgroundTaskHookRun(stored, task);
  if (LIVE_BACKGROUND_TASK_STATUSES.has(status)) owner?.tasks.live.add(launch.id);
  emitBackgroundTaskSnapshot(session);
}

/**
 * Terminal task snapshots retained for launch correlation and restart display.
 *
 * Live membership is separately bounded by the provider's replacement set.
 * Keeping only the most recent terminal bookends prevents long sessions that
 * delegate repeatedly from growing the authoritative session snapshot without
 * limit.
 */
export const MAX_TERMINAL_BACKGROUND_TASKS = 128;

export function boundBackgroundTaskHistory(
  tasks: Record<string, BackgroundTaskSnapshot>,
): Record<string, BackgroundTaskSnapshot> {
  const terminalEntries = Object.entries(tasks)
    .map(([id, task], index) => ({ id, task, index }))
    .filter(({ task }) => !LIVE_BACKGROUND_TASK_STATUSES.has(task.status));
  if (terminalEntries.length <= MAX_TERMINAL_BACKGROUND_TASKS) return tasks;

  const retainedTerminalIds = new Set(
    terminalEntries
      .sort(
        (left, right) =>
          (right.task.endedAt ?? right.task.startedAt ?? 0) -
            (left.task.endedAt ?? left.task.startedAt ?? 0) || right.index - left.index,
      )
      .slice(0, MAX_TERMINAL_BACKGROUND_TASKS)
      .map(({ id }) => id),
  );
  return Object.fromEntries(
    Object.entries(tasks).filter(
      ([id, task]) => LIVE_BACKGROUND_TASK_STATUSES.has(task.status) || retainedTerminalIds.has(id),
    ),
  );
}

/**
 * Tasks that may be awaiting a terminal edge at once.
 *
 * Each entry is one short snapshot held only for the gap between the level
 * signal and the edge — normally microseconds, at most one watchdog window.
 * Past the bound the snapshot is simply not parked: the edge then lands the
 * task with provider-supplied metadata instead of the original description,
 * which is a cosmetic loss rather than a lost continuation.
 */
export const MAX_SETTLING_BACKGROUND_TASKS = 128;

/**
 * Hold a dropped task's metadata until its `task_notification` explains it.
 *
 * The caller has already removed the task from the live set; this only keeps
 * what the edge cannot reconstruct (description, `startedAt`, `toolUseId`).
 */
export function parkSettlingBackgroundTask(
  owner: TaskOwner | undefined,
  task: BackgroundTaskSnapshot,
): void {
  if (!owner) return;
  const { settling } = owner.tasks;
  if (!settling.has(task.id) && settling.size >= MAX_SETTLING_BACKGROUND_TASKS) {
    log.warn("task.settling-bound-reached", {
      sessionId: owner.session.id,
      bound: MAX_SETTLING_BACKGROUND_TASKS,
    });
    return;
  }
  settling.set(task.id, task);
}

export function takeSettlingBackgroundTask(
  session: SessionState,
  taskId: string,
): { task: BackgroundTaskSnapshot; owner: ClaudeRuntime } | undefined {
  const owner = session.claudeRuntime;
  const task = owner?.tasks.settling.get(taskId);
  if (!owner || !task) return undefined;
  owner.tasks.settling.delete(taskId);
  return { task, owner };
}

export const NO_CONTROL_CHANNEL: StopBackgroundTaskResult = {
  ok: false,
  reason: "no_control_channel",
  message: "No live Claude control channel can reach this task",
};

/** Keep the terminal agent list across eviction and bridge restarts. */
export function persistSettledWorkflowDetails(
  session: SessionState,
  task: BackgroundTaskSnapshot,
): void {
  if (
    !session.sdkSessionId ||
    !task.toolUseId ||
    !task.workflowAgents ||
    LIVE_BACKGROUND_TASK_STATUSES.has(task.status)
  )
    return;
  void updateSessionPreferences(session.sdkSessionId, {
    workflowTaskDetails: [
      {
        taskId: task.id,
        toolUseId: task.toolUseId,
        workflowAgents: task.workflowAgents,
        workflowAgentsOmitted: task.workflowAgentsOmitted,
        usage: task.usage,
      },
    ],
  }).catch((error) =>
    log.warn("task.details-persist-failed", { error: formatLogError(error, { message: false }) }),
  );
}

/**
 * Move one task to a terminal state and forget which handle owned it.
 *
 * Used wherever the bridge learns a task can no longer be running *without*
 * being told by a `task_notification` — a stop it issued itself, or a provider
 * process that went away. The snapshot is the only thing `GET /session/:id`
 * serves, so leaving it at `running` is indistinguishable from live work.
 */
export function settleBackgroundTask(
  session: SessionState,
  taskId: string,
  status: BackgroundTaskSnapshot["status"],
  error?: string,
): boolean {
  const previous = session.backgroundTasks?.[taskId];
  if (!previous || !LIVE_BACKGROUND_TASK_STATUSES.has(previous.status)) return false;
  const task = settleWorkflowAgents(
    {
      ...previous,
      status,
      endedAt: previous.endedAt ?? Date.now(),
      ...(error !== undefined ? { error: previous.error ?? error } : {}),
    },
    error,
  );
  session.backgroundTasks = boundBackgroundTaskHistory({
    ...session.backgroundTasks,
    [taskId]: task,
  });
  persistSettledWorkflowDetails(session, task);
  releaseBackgroundTask(session, taskId);
  // The process that owned it stays up; its idle window decides when it goes.
  session.finishTurnInputIfSettled?.();
  return true;
}

/**
 * Release everything a finished CLI owned: settle every live task it started,
 * plus any live task no CLI owns at all, and forget its Bash candidates and
 * parked snapshots.
 *
 * Called once the runtime's consumer is finished with it. The `for await`
 * loop is the only consumer of the stream and it ends either exhausted or
 * through an abrupt exit, and an abrupt exit invokes the iterator's
 * `return()`, which the SDK implements as `cleanup()` → `transport.close()`.
 * So by the time this runs the process is gone: no further
 * `task_notification` can arrive and `stopTask` has nothing to talk to. A
 * task left at `running` here wedges there for the lifetime of the bridge.
 */
export function releaseClaudeRuntimeTasks(owner: TaskOwner, reason: string): boolean {
  const { session, tasks } = owner;
  tasks.candidates.clear();
  // The handle is dead, so no edge can still arrive to claim these.
  tasks.settling.clear();
  tasks.stopRequested.clear();
  let changed = false;
  for (const task of Object.values(session.backgroundTasks ?? {})) {
    if (!LIVE_BACKGROUND_TASK_STATUSES.has(task.status)) continue;
    // A task some *other* CLI owns stays addressable through it.
    const current = backgroundTaskOwner(session, task.id);
    if (current !== undefined && current !== owner) continue;
    changed = settleBackgroundTask(session, task.id, "killed", reason) || changed;
  }
  tasks.live.clear();
  return changed;
}

export async function stopBackgroundTask(
  sessionId: string,
  taskId: string,
): Promise<StopBackgroundTaskResult> {
  const session = sessions.get(sessionId);
  if (!session) {
    return { ok: false, reason: "session_not_found", message: "Session not found" };
  }
  const task = session.backgroundTasks?.[taskId];
  if (!task) {
    return { ok: false, reason: "task_not_found", message: "Task not found" };
  }
  // Strictly the CLI that owns this task. Falling back to whatever control is
  // current could ask a different provider process (one started after the
  // owner exited) to stop a task it never started — it answers `ok` for a task
  // id it has never heard of, so the user would be told the work had stopped
  // when nothing had been reached at all.
  const owner = backgroundTaskOwner(session, taskId);
  const control = owner?.control;
  const stopTask = control?.stopTask;
  if (typeof stopTask !== "function") {
    return NO_CONTROL_CHANNEL;
  }
  const workflowRunReplaced = () => {
    if (task.taskType !== "local_workflow") return false;
    const latest =
      session.backgroundTasks?.[taskId] ?? session.claudeRuntime?.tasks.settling.get(taskId);
    return (
      latest !== undefined &&
      (latest.startedAt !== task.startedAt ||
        (task.workflowRunId !== undefined && latest.workflowRunId !== task.workflowRunId) ||
        (task.toolUseId !== undefined && latest.toolUseId !== task.toolUseId))
    );
  };
  // Before the request: the CLI's `stopped` edge can come back ahead of its
  // answer to it.
  const { stopRequested } = owner!.tasks;
  if (stopRequested.has(taskId) || stopRequested.size < MAX_SETTLING_BACKGROUND_TASKS) {
    stopRequested.add(taskId);
  }
  try {
    await stopTask.call(control, taskId);
  } catch (error) {
    if (workflowRunReplaced()) return NO_CONTROL_CHANNEL;
    // No stop reached the CLI, so a later edge for this task is its own.
    stopRequested.delete(taskId);
    // A terminal provider notification can win the race with the rejected stop
    // request. That notification is authoritative: the task completed (or
    // failed) naturally, so preserve it and report that the requested outcome
    // is already settled instead of rewriting it to killed.
    const latest = session.backgroundTasks?.[taskId];
    if (latest && !LIVE_BACKGROUND_TASK_STATUSES.has(latest.status)) {
      return { ok: true };
    }
    // The handle outlived its transport (the CLI exited, the query was closed).
    // That is a conflict the user can understand, not a bridge fault, and it
    // must not surface as a 500 on `POST /:id/tasks/:taskId/stop`.
    log.warn("task.stop-failed", { error: formatLogError(error, { stack: false }) });
    if (
      settleBackgroundTask(
        session,
        taskId,
        "killed",
        "The Claude control channel for this task is no longer available",
      )
    ) {
      emitBackgroundTaskSnapshot(session);
    }
    return NO_CONTROL_CHANNEL;
  }
  // The SDK answers a stop with a `task_notification` of status `stopped`, but
  // only the turn's `for await` loop reads that — a stop issued after the turn
  // has no reader, so the snapshot is patched here rather than waited for. The
  // notification, if one does arrive, lands on the same terminal state.
  if (!workflowRunReplaced() && settleBackgroundTask(session, taskId, "killed")) {
    emitBackgroundTaskSnapshot(session);
  }
  return { ok: true };
}

/**
 * Per-session count of published background-task snapshots, for the no-touch
 * activity read's content revision. A task's progress, output tail or end
 * changes the session view without changing its activity or transcript, and
 * the backend needs a cheap way to see that it moved. Held off `SessionState`
 * so it is never persisted.
 */
const backgroundTaskRevisions = new WeakMap<SessionState, number>();

/** Record a change to `session.backgroundTasks`; call where it is published. */
export function noteBackgroundTasksChanged(session: SessionState): void {
  backgroundTaskRevisions.set(session, (backgroundTaskRevisions.get(session) ?? 0) + 1);
}

/** How many background-task changes this session object has published. */
export function backgroundTaskRevision(session: SessionState): number {
  return backgroundTaskRevisions.get(session) ?? 0;
}

export function emitBackgroundTaskSnapshot(session: SessionState): void {
  noteBackgroundTasksChanged(session);
  eventEmitter.emit({
    type: "session.updated",
    sessionId: session.id,
    data: { backgroundTasks: backgroundTasksForSnapshot(session.backgroundTasks) },
  });
}

/**
 * Release a session's control handle, closing the underlying query if the SDK
 * exposes a way to. Called when the session is dropped or explicitly aborted —
 * the points at which the user has said the background work should stop.
 */
export function releaseQueryControl(session: SessionState): void {
  void releaseQueryControls(session);
}

export async function closeQueryControl(
  control: NonNullable<SessionState["queryControl"]>,
): Promise<void> {
  if (typeof control.close !== "function") return;
  try {
    await control.close();
  } catch (error) {
    debugLog("[session-manager] Failed to close query control:", error);
  }
}

export async function releaseQueryControls(session: SessionState): Promise<void> {
  await Promise.all(Array.from(takeQueryControls(session), closeQueryControl));
}

/**
 * Detach every query control the session owns and hand them to the caller.
 *
 * `releaseQueryControls` closes them best-effort; tab close closes them itself
 * because it must report a close it could not confirm.
 */
export function takeQueryControls(
  session: SessionState,
): Set<NonNullable<SessionState["queryControl"]>> {
  const controls = new Set<NonNullable<SessionState["queryControl"]>>();
  if (session.queryControl) controls.add(session.queryControl);
  // The session's CLI, including while it is idle between turns running
  // background work. It owns every task, so this is the one control a stop
  // could reach; its consumer settles the tasks once the process has gone
  // (`releaseClaudeRuntimeTasks`), and nothing is addressable until then.
  if (session.claudeRuntime && session.claudeRuntime.state !== "ended") {
    const runtime = session.claudeRuntime;
    runtime.state = "draining";
    runtime.input.close();
    runtime.abortController.abort();
    session.queryControlDraining = runtime.control;
    runtime.tasks.live.clear();
    runtime.tasks.candidates.clear();
    runtime.tasks.settling.clear();
    runtime.tasks.stopRequested.clear();
    controls.add(runtime.control);
  }
  session.queryControl = undefined;
  return controls;
}

/**
 * Whether `runtime`'s process owns work that must outlive the response
 * boundary: a live task it started, or a Bash call that may yet become one.
 */
export function claudeRuntimeOwnsLiveWork(runtime: TaskOwner): boolean {
  const { session, tasks } = runtime;
  if (tasks.candidates.size > 0) return true;
  for (const taskId of tasks.live) {
    const task = session.backgroundTasks?.[taskId];
    if (task && LIVE_BACKGROUND_TASK_STATUSES.has(task.status)) return true;
  }
  return false;
}
