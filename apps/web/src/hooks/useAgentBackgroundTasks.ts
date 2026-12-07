/**
 * What an agent's background tasks add to its transcript, shared by every view
 * that shows an agent at work: the interactive agent tab and a build pipeline
 * stage. Both draw the same cards from the same inputs, a transcript and the
 * provider's task snapshot, so a stage shows what the tab would.
 *
 * Two steps, because the tab runs other passes between them:
 * - {@link useClaudeBackgroundTaskDecorator} joins the snapshot onto the
 *   Claude tool rows that launched or act on each task (other providers state
 *   a task's lifecycle on the row already);
 * - {@link useBackgroundTaskRows} adds a card for each task the transcript has
 *   no row for, one line where tasks were cleaned up on resume, and lists the
 *   tasks an agent launched under that agent's card.
 */
import { useCallback, useMemo, useState } from "react";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { NativeAgentBackgroundTaskSummary } from "@orkestrator/protocol/native-agent";
import { createClaudeBackgroundTaskDecorator } from "@/lib/chat/claude-background-task-states";
import type { NativeBackgroundTask, NativeMessage } from "@/lib/chat/native-message-types";
import {
  childBackgroundTasksByParent,
  rowlessBackgroundTaskMessages,
  withResumeCleanupNotices,
} from "@/lib/chat/native-message-adapters";

const NO_TASKS: readonly NativeAgentBackgroundTaskSummary[] = [];
const NO_TASKS_BY_ID: Record<string, never> = {};

export interface BackgroundTaskTurnState {
  /** The snapshot says no model turn is running (idle, or ended on an error). */
  turnSettled?: boolean;
  /** When the running or latest turn started, in epoch milliseconds. */
  turnStartedAt?: number;
}

/**
 * Joins the task snapshot onto Claude's rows; other platforms' rows pass
 * through. Run it on the provider's rows before they are grouped for display.
 * The function changes only when the snapshot or the turn does, so a caller's
 * memo over it recomputes exactly when the join could.
 */
export function useClaudeBackgroundTaskDecorator(
  platform: AgentPlatform | string | undefined,
  tasks: readonly NativeAgentBackgroundTaskSummary[] | undefined,
  { turnSettled, turnStartedAt }: BackgroundTaskTurnState,
): <TMessage extends NativeMessage>(messages: TMessage[]) => TMessage[] {
  const tasksById = useMemo(() => {
    const list = platform === "claude" ? (tasks ?? NO_TASKS) : NO_TASKS;
    if (list.length === 0) return NO_TASKS_BY_ID;
    return Object.fromEntries(list.map((task) => [task.id, task]));
  }, [platform, tasks]);
  // Keeps the last pass, so a settled row keeps its object while the tail streams.
  const [decorate] = useState(createClaudeBackgroundTaskDecorator);
  return useCallback(
    <TMessage extends NativeMessage>(messages: TMessage[]): TMessage[] =>
      platform === "claude"
        ? decorate(messages, tasksById, { turnSettled, turnStartedAt })
        : messages,
    [decorate, platform, tasksById, turnSettled, turnStartedAt],
  );
}

export interface BackgroundTaskTranscript {
  /** The transcript with cleanup notices and a card for each rowless task. */
  messages: NativeMessage[];
  /** The rowless task cards alone, as appended to `messages`. */
  taskRows: NativeMessage[];
  /** Tasks an agent launched, by that agent's task id; feeds `BackgroundTaskChildrenContext`. */
  childBackgroundTasks: ReadonlyMap<string, readonly NativeBackgroundTask[]>;
}

export function useBackgroundTaskRows(
  messages: NativeMessage[],
  tasks: readonly NativeAgentBackgroundTaskSummary[] | undefined,
  keepUnanchoredSettled = false,
): BackgroundTaskTranscript {
  const list = tasks ?? NO_TASKS;
  const taskRows = useMemo(
    () => rowlessBackgroundTaskMessages(list, messages, keepUnanchoredSettled),
    [list, messages, keepUnanchoredSettled],
  );
  const childBackgroundTasks = useMemo(
    () => childBackgroundTasksByParent(list, messages),
    [list, messages],
  );
  const withTasks = useMemo(() => {
    // Tasks Claude cleaned up on resume get one line in place of their rows.
    const withNotices = withResumeCleanupNotices(messages, list);
    return taskRows.length === 0 ? withNotices : [...withNotices, ...taskRows];
  }, [list, messages, taskRows]);
  return { messages: withTasks, taskRows, childBackgroundTasks };
}
