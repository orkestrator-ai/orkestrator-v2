export interface TodoListItem {
  text: string;
  completed: boolean;
  inProgress?: true;
}

export function summarizeTodoList(items: TodoListItem[]): string {
  return items.map((todo) => `${todo.completed ? "[x]" : "[ ]"} ${todo.text}`).join("\n");
}

/**
 * The `todo_list` part's args, in the `todos[{ content, status }]` shape the
 * backend projection turns into the shared `todoSnapshot`
 * (`todoListSnapshotFromToolCall`).
 */
export function mapTodoArgs(items: TodoListItem[]): {
  todos: Array<{ content: string; status: "completed" | "in_progress" | "pending" }>;
} {
  return {
    todos: items.map((todo) => ({
      content: todo.text,
      status: todo.completed ? "completed" : todo.inProgress ? "in_progress" : "pending",
    })),
  };
}
