import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { BackgroundTaskSnapshot } from "../../types/index.js";
import { backgroundTasksForSnapshot } from "../background-task-snapshot.js";
import { eventEmitter } from "../event-emitter.js";
import {
  LIVE_BACKGROUND_TASK_STATUSES,
  RUN_SCOPED_TASK_METADATA_RESET,
  backgroundTaskOwner,
  boundBackgroundTaskHistory,
  carriedTaskMetadata,
  inheritBackgroundTaskHookRun,
  isHookRunningBackgroundTask,
  noteBackgroundTasksChanged,
  parkSettlingBackgroundTask,
  persistSettledWorkflowDetails,
  resumeOrphanScanOutcome,
  takeShellTaskFields,
  takeProvisionalBackgroundTask,
  takeSettlingBackgroundTask,
  taskMessageMetadata,
  stopRequestedEdge,
} from "../session-manager-background-tasks.js";
import {
  persistedBackgroundTaskMessage,
  persistedTaskIdentifier,
  persistedTaskName,
  persistedTaskUsage,
  terminalTaskDuration,
} from "../session-manager-messages.js";
import {
  ignoreWorkflowTaskEdge,
  isTaskRelaunch,
  settleWorkflowAgents,
  taskEdgeDescription,
  workflowAgentHookTaskIds,
} from "../background-task-workflow.js";
import { waitForContinuationAfterNotification } from "../session-manager-prompt-turn-lifecycle.js";
import type { TurnState } from "../session-manager-prompt-turn.js";

// The `system` subtypes that track a task's lifecycle. A handler answers
// `"stop"` where the frame must not reach the rest of the `system` handling:
// it says nothing about the turn, so it must not settle its input either.

/** The fields of the task subtypes this bridge reads. */
interface TaskSystemMessage {
  subtype?: string;
  task_id?: string;
  tool_use_id?: string;
  description?: string;
  summary?: string;
  /** Only on `task_notification`; the terminal edge of a task. */
  status?: "completed" | "failed" | "stopped";
  /** Only on `task_notification`; where the CLI wrote the full output. */
  output_file?: unknown;
  /** On `task_progress` and `task_notification`. */
  usage?: unknown;
  /** Only on `background_tasks_changed`; the full live set. */
  tasks?: Array<{
    task_id?: string;
    task_type?: string;
    description?: string;
    /** Agent SDK 0.3.296+: agent type, or `main-session`. */
    subagent_type?: unknown;
    parent_task_id?: unknown;
    ambient?: unknown;
    skip_transcript?: unknown;
  }>;
  patch?: {
    status?: BackgroundTaskSnapshot["status"];
    description?: string;
    end_time?: number;
    error?: string;
    is_backgrounded?: boolean;
  };
}

/**
 * Publish the task map after an edge. Like every `session.updated` emitter it
 * sends the bounded projection, never the raw map: this runs on every
 * `task_progress`, so a long history would otherwise push a frame of hundreds
 * of KB into the SSE replay ring on each edge.
 */
function emitBackgroundTasks(turn: TurnState): void {
  noteBackgroundTasksChanged(turn.session);
  eventEmitter.emit({
    type: "session.updated",
    sessionId: turn.sessionId,
    data: { backgroundTasks: backgroundTasksForSnapshot(turn.session.backgroundTasks) },
  });
}

/**
 * Tell the turn's tool tracker which call launched a task. An MCP task's
 * `<task-notification>` report carries no `<tool-use-id>`, so this is how its
 * real result finds the card still showing the CLI's placeholder.
 */
function noteTaskCall(turn: TurnState, task: BackgroundTaskSnapshot): void {
  if (task.toolUseId) turn.stream.toolTracker.noteBackgroundTaskCall(task.id, task.toolUseId);
}

/**
 * Drop the hook-born records of agents a workflow now lists as its own rows.
 * Their liveness is the workflow's, which this process still owns.
 */
function retireWorkflowAgentHookTasks(turn: TurnState, task: BackgroundTaskSnapshot): void {
  const { session } = turn;
  const ids = workflowAgentHookTaskIds(session.backgroundTasks, task.workflowAgentIds);
  if (ids.length === 0) return;
  const tasks = { ...session.backgroundTasks };
  for (const id of ids) {
    delete tasks[id];
    session.claudeRuntime?.tasks.live.delete(id);
    session.claudeRuntime?.tasks.settling.delete(id);
  }
  session.backgroundTasks = tasks;
}

/** `task_started`, `task_progress` and `task_updated`: one run of a task changing state. */
export async function handleTaskEdge(turn: TurnState, message: SDKMessage): Promise<void | "stop"> {
  const { session } = turn;
  const taskMessage = message as TaskSystemMessage;
  if (!taskMessage.task_id) return;
  if (
    isHookRunningBackgroundTask(session.backgroundTasks?.[taskMessage.task_id]) &&
    taskMessage.patch?.status &&
    !LIVE_BACKGROUND_TASK_STATUSES.has(taskMessage.patch.status)
  )
    return "stop";
  const parsed = persistedBackgroundTaskMessage({ message });
  const taskId = taskMessage.task_id;
  const knownRun =
    session.backgroundTasks?.[taskId] ?? session.claudeRuntime?.tasks.settling.get(taskId);
  const resumedRun =
    parsed !== undefined && knownRun !== undefined && isTaskRelaunch(parsed, knownRun);
  if (!resumedRun && parsed && ignoreWorkflowTaskEdge(parsed, knownRun)) return "stop";
  const terminalPatch =
    taskMessage.patch?.status !== undefined &&
    !LIVE_BACKGROUND_TASK_STATUSES.has(taskMessage.patch.status);
  const toolUseId =
    taskMessage.tool_use_id ??
    (resumedRun
      ? undefined
      : (session.backgroundTasks?.[taskId] ?? (terminalPatch ? knownRun : undefined))?.toolUseId);
  const shellFields =
    toolUseId && session.shellCommands?.has(toolUseId)
      ? await takeShellTaskFields(session, toolUseId)
      : {};
  const stored = session.backgroundTasks?.[taskId];
  const parked = session.claudeRuntime?.tasks.settling.get(taskId);
  const correlated = takeProvisionalBackgroundTask(session, taskMessage.tool_use_id);
  if (resumedRun) {
    // Both the parked snapshot and any requested stop belong to the old run.
    takeSettlingBackgroundTask(session, taskMessage.task_id);
    session.claudeRuntime?.tasks.stopRequested.delete(taskMessage.task_id);
  }
  const previous = resumedRun
    ? {
        ...knownRun,
        ...RUN_SCOPED_TASK_METADATA_RESET,
        toolUseId: undefined,
        status: "running" as const,
        startedAt: Date.now(),
        endedAt: undefined,
        error: undefined,
        summary: undefined,
        outputFile: undefined,
        durationMs: undefined,
        usage: undefined,
      }
    : (stored ?? (terminalPatch ? parked : undefined) ?? correlated.task);
  const patchedStatus = taskMessage.patch?.status ?? previous?.status ?? "running";
  // Within one run, level and edge messages may be delivered in either
  // order, so a late start/progress edge must enrich a terminal record
  // rather than resurrect it.
  const status =
    previous &&
    !LIVE_BACKGROUND_TASK_STATUSES.has(previous.status) &&
    LIVE_BACKGROUND_TASK_STATUSES.has(patchedStatus)
      ? previous.status
      : patchedStatus;
  const task = settleWorkflowAgents({
    id: taskMessage.task_id,
    toolUseId: taskMessage.tool_use_id ?? previous?.toolUseId,
    description: parsed
      ? taskEdgeDescription(parsed, previous)
      : (taskMessage.patch?.description ?? taskMessage.description ?? previous?.description),
    status,
    isBackgrounded: taskMessage.patch?.is_backgrounded ?? previous?.isBackgrounded,
    startedAt: previous?.startedAt ?? Date.now(),
    endedAt: taskMessage.patch?.end_time ?? previous?.endedAt,
    error: taskMessage.patch?.error ?? previous?.error,
    summary: previous?.summary,
    outputFile: previous?.outputFile,
    subagentType: previous?.subagentType,
    // Terminal usage wins over an older progress frame delivered late.
    usage:
      previous && !LIVE_BACKGROUND_TASK_STATUSES.has(previous.status) && previous.usage
        ? previous.usage
        : (persistedTaskUsage(taskMessage.usage) ?? previous?.usage),
    ...carriedTaskMetadata(previous),
    ...(parsed ? taskMessageMetadata(parsed, previous) : {}),
  });
  Object.assign(task, shellFields, task.error ? { error: task.error } : {});
  inheritBackgroundTaskHookRun(previous, task);
  session.backgroundTasks = boundBackgroundTaskHistory({
    ...session.backgroundTasks,
    [task.id]: task,
  });
  retireWorkflowAgentHookTasks(turn, task);
  noteTaskCall(turn, task);
  if (LIVE_BACKGROUND_TASK_STATUSES.has(task.status)) {
    turn.runtime?.tasks.live.add(task.id);
  } else {
    if (previous && LIVE_BACKGROUND_TASK_STATUSES.has(previous.status)) {
      persistSettledWorkflowDetails(session, task);
    }
    const owner =
      backgroundTaskOwner(session, task.id) ??
      (parked && previous === parked ? session.claudeRuntime : correlated.owner);
    session.claudeRuntime?.tasks.live.delete(task.id);
    // A finishing task sends its terminal patch before the
    // `task_notification` edge, while the CLI is still queueing the
    // notification it will answer. For a released turn this is the
    // same boundary as that edge, so the turn waits for the reply the
    // model promised rather than ending here.
    if (
      owner === turn.runtime &&
      turn.turnReleasedToBackgroundTasks &&
      previous !== undefined &&
      LIVE_BACKGROUND_TASK_STATUSES.has(previous.status) &&
      // A task this bridge stopped: the CLI starts no turn for its ending.
      !stopRequestedEdge(owner, task.id, task.status)
    ) {
      turn.receivedResult = false;
      waitForContinuationAfterNotification(turn);
    }
  }
  emitBackgroundTasks(turn);
}

/** `task_notification`: the terminal edge of a task. */
export async function handleTaskNotification(
  turn: TurnState,
  message: SDKMessage,
): Promise<void | "stop"> {
  const { session } = turn;
  const taskMessage = message as TaskSystemMessage;
  if (!taskMessage.task_id) return;
  const notification = persistedBackgroundTaskMessage({ message: taskMessage });
  // Invalid terminal statuses are not completion evidence, live or on replay.
  if (!notification) return "stop";
  // A same-id wake can happen while usage settlement holds the JSONL
  // consumer. This frame may belong to the preceding run; only the
  // current run's stop hook can retire its live control.
  if (isHookRunningBackgroundTask(session.backgroundTasks?.[notification.task_id])) {
    return "stop";
  }
  const stored =
    session.backgroundTasks?.[notification.task_id] ??
    session.claudeRuntime?.tasks.settling.get(notification.task_id);
  if (ignoreWorkflowTaskEdge(notification, stored)) return "stop";
  const toolUseId = notification.tool_use_id ?? stored?.toolUseId;
  const shellFields =
    toolUseId && session.shellCommands?.has(toolUseId)
      ? await takeShellTaskFields(session, toolUseId)
      : {};
  // The ending of a task this bridge stopped re-enters nothing: the CLI
  // queues its notification for the next prompt rather than starting a turn
  // (`ClaudeRuntimeTasks.stopRequested`), so no continuation is owed for it.
  // Marks live on the session's current CLI only (release clears them), so a
  // marked task is one that CLI owned.
  const markedRuntime = session.claudeRuntime?.tasks.stopRequested.has(notification.task_id)
    ? session.claudeRuntime
    : undefined;
  const stoppedHere = stopRequestedEdge(
    session.claudeRuntime,
    notification.task_id,
    notification.status,
    { consume: true },
  );
  // A task notification can re-enter the root agent loop after an
  // earlier result. That earlier result is only the response boundary
  // before the notification, not permission to close streaming input.
  // Wait for the resumed loop's own result; otherwise stdin EOF lands
  // between its final tool result and final assistant message and the
  // rollout records `[Request interrupted by user]`.
  if (!stoppedHere) turn.receivedResult = false;
  // The terminal edge. Without it nothing ever leaves `running`, so
  // `GET /session/:id` reported a finished task as live indefinitely.
  const correlated = takeProvisionalBackgroundTask(session, notification.tool_use_id);
  // A level signal that preceded this edge has already removed the task
  // from the live set; its parked snapshot is the only remaining source
  // of the original description and start time.
  const parked = takeSettlingBackgroundTask(session, notification.task_id);
  const previous =
    session.backgroundTasks?.[notification.task_id] ?? parked?.task ?? correlated.task;
  const orphanScan = resumeOrphanScanOutcome(notification, previous);
  if (orphanScan === "already-settled" && previous) {
    // The resume scan found no ending in the transcript, but this session saw
    // one. Keep the ending it saw rather than relabel the task stopped.
    session.backgroundTasks = boundBackgroundTaskHistory({
      ...session.backgroundTasks,
      [previous.id]: previous,
    });
    emitBackgroundTasks(turn);
    return;
  }
  const terminalStatus: BackgroundTaskSnapshot["status"] =
    notification.status === "failed"
      ? "failed"
      : notification.status === "stopped"
        ? "killed"
        : "completed";
  const task = settleWorkflowAgents({
    id: notification.task_id,
    toolUseId: notification.tool_use_id ?? previous?.toolUseId,
    description: previous?.description ?? notification.description ?? notification.summary,
    status: terminalStatus,
    isBackgrounded: previous?.isBackgrounded,
    startedAt: previous?.startedAt ?? Date.now(),
    endedAt: Date.now(),
    error:
      terminalStatus === "failed" ? (notification.summary ?? previous?.error) : previous?.error,
    summary: notification.summary ?? previous?.summary,
    outputFile: notification.output_file ?? previous?.outputFile,
    usage: notification.usage ?? previous?.usage,
    ...terminalTaskDuration(notification, previous),
    subagentType: previous?.subagentType,
    ...carriedTaskMetadata(previous),
    ...taskMessageMetadata(notification, previous),
    ...(orphanScan === "cleanup" ? { endReason: "resume_cleanup" as const } : {}),
  });
  Object.assign(task, shellFields, task.error ? { error: task.error } : {});
  session.backgroundTasks = boundBackgroundTaskHistory({
    ...session.backgroundTasks,
    [task.id]: task,
  });
  persistSettledWorkflowDetails(session, task);
  retireWorkflowAgentHookTasks(turn, task);
  noteTaskCall(turn, task);
  // A task that ended on its own while the bridge's stop was in flight: a
  // `TaskCompleted`/`SubagentStop` hook that came first saw the mark, skipped
  // the continuation wait and released the task, so the CLI that held the
  // mark is the only record of its owner, and the continuation the CLI starts
  // for a natural ending is still owed.
  const owner =
    backgroundTaskOwner(session, task.id) ??
    parked?.owner ??
    correlated.owner ??
    (stoppedHere ? undefined : markedRuntime);
  session.claudeRuntime?.tasks.live.delete(task.id);
  // The notification is injected into the same root loop and may be
  // followed by another assistant/result boundary, which a released turn
  // waits for before it ends.
  if (!stoppedHere && owner === turn.runtime && turn.turnReleasedToBackgroundTasks) {
    waitForContinuationAfterNotification(turn);
  }
  emitBackgroundTasks(turn);
}

/** `background_tasks_changed`: the live set, as a level signal. */
export function handleBackgroundTasksChanged(turn: TurnState, message: SDKMessage): void {
  const { session } = turn;
  const taskMessage = message as TaskSystemMessage;
  if (!Array.isArray(taskMessage.tasks)) return;
  // A level signal replaces live membership only. Terminal bookends
  // are retained (within the bounded history) because the SDK permits
  // this level to arrive after the terminal edge for the same
  // transition; replacing the whole snapshot here erased failures and
  // could even resurrect the task as running.
  const replacement: Record<string, BackgroundTaskSnapshot> = Object.fromEntries(
    (
      Object.entries(session.backgroundTasks ?? {}) as Array<[string, BackgroundTaskSnapshot]>
    ).filter(([, task]) => !LIVE_BACKGROUND_TASK_STATUSES.has(task.status)),
  ) as Record<string, BackgroundTaskSnapshot>;
  const { runtime } = turn;
  // The SDK documents this level signal as per-process. Every turn runs
  // on the session's one CLI, so it normally speaks for every live
  // task; a member another CLI owns is preserved, and only this
  // process's slice is replaced.
  const ownedElsewhere = (id: string) => {
    const owner = backgroundTaskOwner(session, id);
    return owner !== undefined && owner !== runtime;
  };
  const kept = new Set<string>();
  const previouslyLiveOwnedByThisQuery: BackgroundTaskSnapshot[] = [];
  for (const [id, task] of Object.entries(session.backgroundTasks ?? {}) as Array<
    [string, BackgroundTaskSnapshot]
  >) {
    if (!LIVE_BACKGROUND_TASK_STATUSES.has(task.status)) continue;
    if (ownedElsewhere(id) || isHookRunningBackgroundTask(task)) {
      replacement[id] = task;
      kept.add(id);
      continue;
    }
    // Owned by this process (or by none at all, which only this process
    // can still speak for). Whether it survives depends on the payload
    // below.
    previouslyLiveOwnedByThisQuery.push(task);
  }
  for (const entry of taskMessage.tasks) {
    const id = entry?.task_id;
    if (typeof id !== "string" || id.length === 0) continue;
    const previous = session.backgroundTasks?.[id];
    if (previous && !LIVE_BACKGROUND_TASK_STATUSES.has(previous.status)) {
      replacement[id] = previous;
      continue;
    }
    // Only the level names the agent type (the edges do not), and it
    // never changes within a run, so an earlier value stands in for a
    // CLI that predates the field.
    const subagentType =
      typeof entry.subagent_type === "string" && entry.subagent_type.length > 0
        ? entry.subagent_type
        : previous?.subagentType;
    const taskType = persistedTaskName(entry.task_type);
    const parentTaskId = persistedTaskIdentifier(entry.parent_task_id);
    replacement[id] = {
      id,
      toolUseId: previous?.toolUseId,
      description:
        previous?.taskType === "local_workflow"
          ? (previous.description ?? entry.description)
          : (entry.description ?? previous?.description),
      status: LIVE_BACKGROUND_TASK_STATUSES.has(previous?.status ?? "running")
        ? (previous?.status ?? "running")
        : "running",
      isBackgrounded: previous?.isBackgrounded ?? true,
      startedAt: previous?.startedAt ?? Date.now(),
      ...(previous?.usage ? { usage: previous.usage } : {}),
      ...(previous?.error ? { error: previous.error } : {}),
      ...(subagentType ? { subagentType } : {}),
      ...carriedTaskMetadata(previous),
      ...(taskType ? { taskType } : {}),
      parentTaskId,
      ambient: entry.ambient === true || entry.skip_transcript === true,
    };
    inheritBackgroundTaskHookRun(previous, replacement[id]!);
    // An id another live CLI owns keeps that owner: only the process
    // that started a task can stop it, and a CLI asked to stop an id it
    // never started answers `ok` without reaching anything. This process
    // claims the rest.
    if (!ownedElsewhere(id)) runtime?.tasks.live.add(id);
    kept.add(id);
  }
  session.backgroundTasks = boundBackgroundTaskHistory(replacement);
  // What this process no longer lists is no longer its live work.
  for (const id of Array.from(runtime?.tasks.live ?? [])) {
    if (!kept.has(id)) runtime!.tasks.live.delete(id);
  }
  // Anything this query owned that the level no longer lists has
  // stopped running, but the level says nothing about *how* it ended.
  // The edge that does may still be on its way (the SDK leaves the
  // order unspecified; an edge that already landed made the task
  // terminal, so it is not in this list), so the query still owes a
  // continuation, and the released turn must wait for it rather than
  // end here — ending is what silently dropped the "I'll report back
  // when it finishes" reply the model had already promised.
  const droppedByThisQuery = previouslyLiveOwnedByThisQuery.filter(
    (task) => replacement[task.id] === undefined,
  );
  if (droppedByThisQuery.length > 0 && turn.turnReleasedToBackgroundTasks) {
    for (const task of droppedByThisQuery) {
      parkSettlingBackgroundTask(runtime, task);
    }
  }
  // A task this bridge stopped owes no continuation; anything else dropped does.
  if (
    turn.turnReleasedToBackgroundTasks &&
    droppedByThisQuery.some((task) => !stopRequestedEdge(runtime, task.id, undefined))
  ) {
    // Mirrors the `task_notification` branch: the earlier result is
    // only the boundary before this transition, not the end of the turn.
    turn.receivedResult = false;
    waitForContinuationAfterNotification(turn);
  }
  emitBackgroundTasks(turn);
}
