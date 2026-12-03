/**
 * The renderer's fallback reading of a todo or task tool call.
 *
 * The backend projection stamps a normalised `todoSnapshot` on every
 * provider's whole-list todo tool (and Claude's task tools carry a
 * `taskSnapshot`), and `TodoToolPart` reads those first. This module only
 * covers a backend that predates the stamp; its parsing rules live in
 * `@orkestrator/protocol/task-list` so both sides read a call the same way.
 */
import {
  TODO_SNAPSHOT_STATUSES,
  isTaskListTool,
  todoItemsFromOutput,
  todoItemsFromToolCall,
  type TodoCallItem,
  type TodoSnapshotStatus,
} from "@orkestrator/protocol/task-list";

export type TodoStatus = TodoSnapshotStatus;
export type TodoItem = TodoCallItem;

export function isTodoItem(item: unknown): item is TodoItem {
  if (typeof item !== "object" || item === null) return false;
  const candidate = item as Record<string, unknown>;
  return (
    typeof candidate.content === "string" &&
    typeof candidate.status === "string" &&
    TODO_SNAPSHOT_STATUSES.includes(candidate.status as TodoStatus)
  );
}

export function parseTodosFromOutput(toolOutput?: string): TodoItem[] {
  return todoItemsFromOutput(toolOutput);
}

export function getTodoItems(
  toolArgs?: Record<string, unknown>,
  toolOutput?: string,
  toolName?: string,
): TodoItem[] {
  return todoItemsFromToolCall(toolName, toolArgs, toolOutput);
}

const TODO_TOOL_NAMES = new Set([
  "todowrite",
  "todo_write",
  "todo_list",
  "updatetodos",
  "update_todos",
]);

function normalizeToolName(toolName?: string): string | undefined {
  return typeof toolName === "string" ? toolName.trim().toLowerCase() : undefined;
}

export function isTaskTodoTool(toolName?: string): boolean {
  return isTaskListTool(toolName);
}

/**
 * Tool names the renderer routes to the todo card without a backend snapshot.
 * A row with a `todoSnapshot` is routed there whatever its name.
 */
export function isTodoTool(toolName?: string): boolean {
  const normalized = normalizeToolName(toolName);
  return (
    typeof normalized === "string" && (TODO_TOOL_NAMES.has(normalized) || isTaskListTool(toolName))
  );
}

// Note: which task a call changed is *not* derived here. The backend that saw
// the call resolves it and ships it on the snapshot (`changedTaskId`), so the
// tools' plain-text output has exactly one parser — see
// `@orkestrator/protocol/task-list`.

export function getTodoToolLabel(toolName?: string): string {
  const normalized = normalizeToolName(toolName);

  if (normalized === "todowrite" || normalized === "todo_write") return "Todo Write";
  if (normalized === "todoread" || normalized === "todo_read") return "Todo Read";
  if (normalized === "todo_list") return "Todo List";
  if (normalized === "updatetodos" || normalized === "update_todos") return "Update TODOs";
  if (normalized === "update_plan" || normalized === "updateplan") return "Update Plan";
  if (normalized === "taskcreate" || normalized === "task_create") return "Task Create";
  if (normalized === "taskupdate" || normalized === "task_update") return "Task Update";
  if (normalized === "taskget" || normalized === "task_get") return "Task Get";
  if (normalized === "tasklist" || normalized === "task_list") return "Task List";

  return normalized && toolName ? toolName : "Todo Write";
}
