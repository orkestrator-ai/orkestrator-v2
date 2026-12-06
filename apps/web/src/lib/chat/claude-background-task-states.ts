/**
 * Joins Claude's authoritative background-task snapshot onto the transcript
 * rows that launched or act on each task.
 *
 * Settled rows are split from the live tail (efficiency plan item 2004,
 * U-7): what a row's own parts say about tasks is read once per source row
 * object, and a row whose task inputs did not change since the last pass
 * keeps its previous result without being decorated again.
 */
import type { ClaudeBackgroundTask } from "@/lib/claude-types";
import type { NativeMessage, NativeMessagePart } from "./native-message-types";
import {
  backgroundTaskAgentState,
  backgroundTaskDetails,
  backgroundTaskIdFromLaunchOutput,
  backgroundTaskSettledAt,
  backgroundTaskStartedAt,
  isBackgroundTaskActionTool,
  isBackgroundTaskLaunch,
  isLiveBackgroundTask,
  isResumeCleanupTask,
  isTaskTool,
  sameBackgroundTask,
  settledAtField,
  startedAtField,
  stringArgument,
  type BackgroundTaskDetails,
  type ClaudeBackgroundTaskState,
  type ClaudeBackgroundTaskStateOptions,
} from "./background-task-records";
import { DerivedRowCache, shareEqual } from "./row-identity";
import { transcriptPassCounters } from "./transcript-pass-counters";

/**
 * A decorated row per source row, so a row whose task state did not change
 * keeps the object it had while the snapshot is decoded afresh each poll.
 */
const backgroundTaskDecoratedRows = new DerivedRowCache<NativeMessage>();

/** What one tool part of a row says about tasks, read once per source row. */
interface TaskToolFacts {
  /** Index of the part in its row's `parts`. */
  index: number;
  isAgentTool: boolean;
  /** The task id its launch output names, when it names one. */
  recoveredId: string | undefined;
}

/**
 * The tool parts of each source row, with the task ids recovered from their
 * launch output. A settled row is scanned once, not on every projection
 * update (plan item 2004, U-7). Weakly keyed on the source row, so bounded by
 * the rows the projection store retains; a replaced row is a new key.
 */
const taskToolFactsByRow = new WeakMap<NativeMessage, readonly TaskToolFacts[]>();

function taskToolFactsOf(message: NativeMessage): readonly TaskToolFacts[] {
  const cached = taskToolFactsByRow.get(message);
  if (cached) return cached;
  transcriptPassCounters.taskRowsScanned += 1;
  const facts: TaskToolFacts[] = [];
  message.parts.forEach((part, index) => {
    if (part.type !== "tool-invocation") return;
    facts.push({
      index,
      isAgentTool: isTaskTool(part.toolName),
      recoveredId: backgroundTaskIdFromLaunchOutput(part),
    });
  });
  taskToolFactsByRow.set(message, facts);
  return facts;
}

type TaskLaunchRecord = BackgroundTaskDetails & {
  id: string;
  description?: string;
  status?: ClaudeBackgroundTask["status"];
  startedAt?: string;
  settledAt?: string;
};

/**
 * Everything the decoration of one tool part reads from outside its row. Two
 * passes that resolve equal inputs for every tool part of an unchanged row
 * decorate it identically, so the second reuses the first's result.
 */
interface TaskPartInputs {
  /** The resume scan settled this launch; its row keeps its own ending. */
  cleanup: boolean;
  authoritative: ClaudeBackgroundTaskState | undefined;
  /** The task a background launch or a task action row resolves to. */
  task: ClaudeBackgroundTaskState | TaskLaunchRecord | undefined;
  /** A pending foreground sub-agent launch could still be running. */
  canRun: boolean | undefined;
}

/**
 * The inputs the last decoration of each source row read, and its result.
 * Same bound as {@link taskToolFactsByRow}.
 */
const taskDecorationsByRow = new WeakMap<
  NativeMessage,
  { inputs: readonly TaskPartInputs[]; row: NativeMessage }
>();

interface TaskToolRow {
  message: NativeMessage;
  index: number;
  facts: readonly TaskToolFacts[];
}

function collectToolRows(messages: readonly NativeMessage[]): TaskToolRow[] {
  const rows: TaskToolRow[] = [];
  messages.forEach((message, index) => {
    const facts = taskToolFactsOf(message);
    if (facts.length > 0) rows.push({ message, index, facts });
  });
  return rows;
}

/**
 * Keep a single join per tab. Token batches that only replace text rows
 * reuse the tool rows after checking the ordered sources, turn and snapshot.
 * A changed tool can affect another row (such as a TaskStop or child launch),
 * so a changed dependency rebuilds the join. The per-row cache below still
 * avoids redecorating any row whose resolved inputs stayed equal.
 */
export function createClaudeBackgroundTaskDecorator() {
  let previous:
    | {
        rows: TaskToolRow[];
        tasks: ClaudeBackgroundTaskState[];
        latestUserIndex: number;
        options: ClaudeBackgroundTaskStateOptions;
        decorated: ReadonlyMap<number, NativeMessage>;
      }
    | undefined;
  return function decorate<TMessage extends NativeMessage>(
    messages: TMessage[],
    backgroundTasks: Record<string, ClaudeBackgroundTaskState>,
    options: ClaudeBackgroundTaskStateOptions = {},
  ): TMessage[] {
    const rows = collectToolRows(messages);
    const tasks = Object.values(backgroundTasks);
    const latestUserIndex = messages.findLastIndex((message) => message.role === "user");
    if (
      !previous ||
      previous.latestUserIndex !== latestUserIndex ||
      previous.options.turnSettled !== options.turnSettled ||
      previous.options.turnStartedAt !== options.turnStartedAt ||
      previous.rows.length !== rows.length ||
      !previous.rows.every(
        ({ message, index }, i) => message === rows[i]!.message && index === rows[i]!.index,
      ) ||
      shareEqual(previous.tasks, tasks) !== previous.tasks
    ) {
      previous = {
        rows,
        tasks,
        latestUserIndex,
        options,
        decorated: decorateToolRows(rows, tasks, latestUserIndex, options),
      };
    }
    return replaceToolRows(messages, previous.decorated);
  };
}

function replaceToolRows<TMessage extends NativeMessage>(
  messages: TMessage[],
  decorated: ReadonlyMap<number, NativeMessage>,
): TMessage[] {
  if (decorated.size === 0) return messages;
  const next = messages.slice();
  for (const [index, row] of decorated) next[index] = row as TMessage;
  return next;
}

/**
 * A background tool result means the task launched, so join the authoritative
 * lifecycle by tool-use ID or the durable task-ID fallback from its output.
 */
export function applyClaudeBackgroundTaskStates<TMessage extends NativeMessage>(
  messages: TMessage[],
  backgroundTasks: Record<string, ClaudeBackgroundTaskState>,
  options: ClaudeBackgroundTaskStateOptions = {},
): TMessage[] {
  const decorated = decorateToolRows(
    collectToolRows(messages),
    Object.values(backgroundTasks),
    messages.findLastIndex((message) => message.role === "user"),
    options,
  );
  return replaceToolRows(messages, decorated);
}

function decorateToolRows(
  rows: readonly TaskToolRow[],
  backgroundTasks: readonly ClaudeBackgroundTaskState[],
  latestUserIndex: number,
  options: ClaudeBackgroundTaskStateOptions,
): Map<number, NativeMessage> {
  const tasksById = new Map<string, ClaudeBackgroundTaskState>();
  const tasksByToolUseId = new Map<string, ClaudeBackgroundTaskState>();
  const cleanupTaskIds = new Set<string>();
  const cleanupToolUseIds = new Set<string>();
  for (const task of backgroundTasks) {
    // Its launch row already shows how it really ended; the resume scan's
    // stop would relabel it, under the scan's text instead of its own name.
    if (isResumeCleanupTask(task)) {
      cleanupTaskIds.add(task.id);
      if (task.toolUseId) cleanupToolUseIds.add(task.toolUseId);
      continue;
    }
    tasksById.set(task.id, task);
    if (task.toolUseId) tasksByToolUseId.set(task.toolUseId, task);
  }
  const toolPart = (message: NativeMessage, facts: TaskToolFacts) =>
    message.parts[facts.index] as Extract<NativeMessagePart, { type: "tool-invocation" }>;
  const agentLaunches = new Map<
    string,
    { message: NativeMessage; index: number; part: NativeMessagePart }
  >();
  for (const { message, index, facts: rowFacts } of rows) {
    for (const facts of rowFacts) {
      transcriptPassCounters.agentLaunchIndexVisits += 1;
      const part = toolPart(message, facts);
      if (part.toolUseId && facts.isAgentTool) {
        agentLaunches.set(part.toolUseId, { message, index, part });
      }
    }
  }
  const launchCanRun = (
    message: NativeMessage,
    messageIndex: number,
    part: NativeMessagePart,
  ): boolean => {
    // A child of a background agent can outlive the foreground turn, but an
    // unrelated task (especially a shell) says nothing about this launch.
    // Follow foreground parents too. Bound the walk so corrupt/cyclic parent
    // edges cannot hang the renderer.
    for (let remaining = agentLaunches.size; part.parentTaskUseId; remaining -= 1) {
      const parent = tasksByToolUseId.get(part.parentTaskUseId);
      if (parent) return parent.kind !== "shell" && isLiveBackgroundTask(parent.status);
      const launch = agentLaunches.get(part.parentTaskUseId);
      if (
        !launch ||
        remaining === 0 ||
        launch.part.toolState === "success" ||
        launch.part.toolState === "failure" ||
        (launch.part.agentState !== undefined && launch.part.agentState !== "active")
      )
        return false;
      message = launch.message;
      messageIndex = launch.index;
      part = launch.part;
    }
    if (options.turnSettled || messageIndex < latestUserIndex) return false;
    const launchedAt = Date.parse(part.createdAt ?? message.createdAt ?? "");
    return (
      options.turnStartedAt === undefined ||
      !Number.isFinite(launchedAt) ||
      launchedAt >= options.turnStartedAt
    );
  };
  const isCleanupLaunch = (part: NativeMessagePart, recoveredId: string | undefined): boolean =>
    (part.toolUseId !== undefined && cleanupToolUseIds.has(part.toolUseId)) ||
    (recoveredId !== undefined && cleanupTaskIds.has(recoveredId));

  /*
   * Transcript replay does not persist SDK task lifecycle edges on every
   * Claude version. Recover the durable task-id → launch-description join from
   * the Bash tool result so stopped rows remain named after a bridge restart.
   */
  const launchesByTaskId = new Map<string, TaskLaunchRecord>();
  let hasSubagentLaunch = false;
  for (const { message, facts: rowFacts } of rows) {
    for (const facts of rowFacts) {
      transcriptPassCounters.taskLaunchIndexVisits += 1;
      const part = toolPart(message, facts);
      if (facts.isAgentTool && part.agentState === undefined) {
        hasSubagentLaunch = true;
      }
      const { recoveredId } = facts;
      // Recovery must not turn a historical shell launch back into a task card
      // after the resume scan has excluded its lifecycle above.
      if (isCleanupLaunch(part, recoveredId)) continue;
      const authoritative =
        (part.toolUseId ? tasksByToolUseId.get(part.toolUseId) : undefined) ??
        (recoveredId ? tasksById.get(recoveredId) : undefined);
      const taskId = authoritative?.id ?? recoveredId;
      if (!taskId) continue;
      launchesByTaskId.set(taskId, {
        id: taskId,
        description: authoritative?.description ?? stringArgument(part.toolArgs, "description"),
        status: authoritative?.status,
        startedAt: backgroundTaskStartedAt(authoritative) ?? part.createdAt,
        settledAt: backgroundTaskSettledAt(authoritative),
        ...backgroundTaskDetails(authoritative),
      });
    }
  }

  /*
   * Nothing to join and no child to describe: no authoritative snapshot, no
   * launch recoverable from the transcript, and no subagent awaiting a
   * lifecycle. Bail before resolving per-part inputs or allocating a new
   * transcript array.
   */
  const decoratedRows = new Map<number, NativeMessage>();
  if (tasksById.size === 0 && launchesByTaskId.size === 0 && !hasSubagentLaunch) {
    return decoratedRows;
  }

  const partInputs = (
    message: NativeMessage,
    messageIndex: number,
    facts: TaskToolFacts,
  ): TaskPartInputs => {
    const part = toolPart(message, facts);
    const { isAgentTool, recoveredId } = facts;
    if (!isAgentTool && isCleanupLaunch(part, recoveredId)) {
      return { cleanup: true, authoritative: undefined, task: undefined, canRun: undefined };
    }
    const authoritative =
      (part.toolUseId ? tasksByToolUseId.get(part.toolUseId) : undefined) ??
      (recoveredId ? tasksById.get(recoveredId) : undefined);
    const canRun =
      isAgentTool &&
      !authoritative &&
      part.agentState === undefined &&
      part.toolState !== "failure" &&
      part.toolState !== "success"
        ? launchCanRun(message, messageIndex, part)
        : undefined;
    let task: TaskPartInputs["task"];
    if (!isAgentTool && isBackgroundTaskLaunch(part, recoveredId, authoritative)) {
      task =
        authoritative ??
        (recoveredId
          ? (tasksById.get(recoveredId) ?? launchesByTaskId.get(recoveredId))
          : undefined);
    } else if (isBackgroundTaskActionTool(part.toolName)) {
      const taskId = stringArgument(part.toolArgs, "task_id", "taskId");
      task = taskId ? (tasksById.get(taskId) ?? launchesByTaskId.get(taskId)) : undefined;
    }
    return { cleanup: false, authoritative, task, canRun };
  };

  for (const { message, index: messageIndex, facts } of rows) {
    transcriptPassCounters.taskInputVisits += facts.length;
    const inputs = facts.map((fact) => partInputs(message, messageIndex, fact));
    // A settled row whose task inputs are unchanged keeps last pass's result.
    const previous = taskDecorationsByRow.get(message);
    if (previous && shareEqual(previous.inputs, inputs) === previous.inputs) {
      if (previous.row !== message) decoratedRows.set(messageIndex, previous.row);
      continue;
    }
    transcriptPassCounters.taskRowsDecorated += 1;
    let partsChanged = false;
    const parts = message.parts.slice();
    facts.forEach((fact, factIndex) => {
      const part = toolPart(message, fact);
      const decorated = decorateTaskPart(part, fact, inputs[factIndex]!);
      if (decorated === part) return;
      partsChanged = true;
      parts[fact.index] = decorated;
    });
    const row = partsChanged
      ? backgroundTaskDecoratedRows.keep(message, { ...message, parts })
      : message;
    taskDecorationsByRow.set(message, { inputs, row });
    if (row !== message) decoratedRows.set(messageIndex, row);
  }
  return decoratedRows;
}

/** One tool part with its task lifecycle stated, from its resolved inputs. */
function decorateTaskPart(
  part: Extract<NativeMessagePart, { type: "tool-invocation" }>,
  facts: TaskToolFacts,
  inputs: TaskPartInputs,
): NativeMessagePart {
  if (inputs.cleanup) return part;
  const { isAgentTool, recoveredId } = facts;
  const authoritativeLaunch = inputs.authoritative;

  let agentState = part.agentState;
  let backgroundTask = part.backgroundTask;
  if (isAgentTool && authoritativeLaunch) {
    agentState = backgroundTaskAgentState(authoritativeLaunch.status);
    backgroundTask = {
      id: authoritativeLaunch.id,
      description: authoritativeLaunch.description ?? stringArgument(part.toolArgs, "description"),
      status: authoritativeLaunch.status,
      ...startedAtField(backgroundTaskStartedAt(authoritativeLaunch) ?? part.createdAt),
      ...settledAtField(backgroundTaskSettledAt(authoritativeLaunch)),
      ...backgroundTaskDetails(authoritativeLaunch),
    };
  } else if (isAgentTool && agentState === undefined) {
    /*
     * A foreground subagent has no background-task record, so its own tool
     * result is the whole lifecycle. Stating it explicitly is what promotes
     * the row to the shared agent card: the grouper deliberately refuses to
     * infer a child from a task-shaped tool name alone, since other
     * providers use those names for ordinary foreground work. A launch
     * still waiting on its result is only live while a turn could be
     * running it.
     */
    agentState =
      part.toolState === "failure"
        ? "failed"
        : part.toolState === "success"
          ? "finished"
          : inputs.canRun
            ? "active"
            : "ended";
  }

  if (!isAgentTool && isBackgroundTaskLaunch(part, recoveredId, authoritativeLaunch)) {
    const launch = inputs.task;
    if (launch) {
      backgroundTask = {
        id: launch.id,
        description: launch.description ?? stringArgument(part.toolArgs, "description"),
        status: launch.status,
        ...startedAtField(backgroundTaskStartedAt(launch) ?? part.createdAt),
        ...settledAtField(backgroundTaskSettledAt(launch)),
        ...backgroundTaskDetails(launch),
      };
      /*
       * The launch row's own result says the command was *accepted*, so it
       * reads "success" for the task's entire life. State the child's
       * lifecycle separately, as an agent launch does — this is what keeps
       * a running task pinned instead of scrolling away as finished work.
       */
      if (launch.status) {
        agentState = backgroundTaskAgentState(launch.status);
      }
    }
  } else if (isBackgroundTaskActionTool(part.toolName)) {
    const taskId = stringArgument(part.toolArgs, "task_id", "taskId");
    const task = inputs.task;
    /*
     * Only decorate a row whose task we actually resolved. An id with no
     * launch and no snapshot behind it adds nothing the renderer cannot
     * read straight off `toolArgs`, and decorating it would churn a new
     * part object on every pass.
     */
    if (taskId && task) {
      backgroundTask = {
        id: taskId,
        description: task.description,
        status: task.status,
        ...startedAtField(backgroundTaskStartedAt(task)),
        ...settledAtField(backgroundTaskSettledAt(task)),
        ...backgroundTaskDetails(task),
      };
    }
  }

  if (part.agentState === agentState && sameBackgroundTask(part.backgroundTask, backgroundTask)) {
    return part;
  }
  return {
    ...part,
    ...(agentState === undefined ? {} : { agentState }),
    ...(backgroundTask === undefined ? {} : { backgroundTask }),
  };
}
