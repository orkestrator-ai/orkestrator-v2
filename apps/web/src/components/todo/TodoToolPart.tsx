import { useId } from "react";
import { AlertCircle, CheckSquare, ChevronRight, ListTodo, Square } from "lucide-react";
import { cn } from "@/lib/utils";
import { getTodoItems, getTodoToolLabel } from "@/lib/todo-tool";
import type { TodoStatus } from "@/lib/todo-tool";
import type { TaskListSnapshot, TodoListSnapshot } from "@/lib/chat/native-message-types";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { useMessagePartExpansion } from "@/lib/chat/message-part-expansion";

export const TOOL_STATE_COLORS = {
  success: "text-success",
  failure: "text-failure",
  pending: "text-yellow-600 animate-pulse",
} as const;

interface TodoToolPartProps {
  /** Shared disclosure identity used by deferred-detail loading. */
  expansionKey?: string;
  toolName?: string;
  toolState?: "success" | "failure" | "pending";
  toolArgs?: Record<string, unknown>;
  toolOutput?: string;
  toolError?: string;
  /**
   * State of the whole task list after this call, for providers whose task
   * tools mutate one task at a time. Computed by the backend that saw the call
   * — including which task it changed — so nothing here re-parses tool output.
   * When present it is what gets rendered, so every call shows the current list
   * rather than just the task it touched.
   */
  taskSnapshot?: TaskListSnapshot;
  /**
   * The whole todo list (or plan) after this call, normalised by the backend
   * for every provider's whole-list todo tool. Read before the call's own args
   * and output, which an older backend leaves this to parse instead.
   */
  todoSnapshot?: TodoListSnapshot;
  /** Output exists behind a detail reference and loads when this row opens. */
  deferredDetails?: boolean;
}

interface DisplayTask {
  id?: string;
  content: string;
  status: TodoStatus;
}

export function TodoToolPart({
  expansionKey,
  toolName,
  toolState,
  toolArgs,
  toolOutput,
  toolError,
  taskSnapshot,
  todoSnapshot,
  deferredDetails = false,
}: TodoToolPartProps) {
  const fallbackExpansionId = useId();
  const [isOpen, setIsOpen] = useMessagePartExpansion(
    expansionKey ?? `todo-tool:${fallbackExpansionId}`,
  );
  const toolLabel = getTodoToolLabel(toolName);

  // A snapshot describes the whole list, so it wins over the per-call args and
  // output, which only ever describe a single task. An empty snapshot is a real
  // state (every task deleted) and is rendered as such. A backend that could
  // not parse the call sends no snapshot at all, which lands on the fallback
  // below rather than showing an empty list as though it were fact.
  // Claude's task list wins (it is the list, not one call); then the
  // backend's normalised todo list; then the call itself, for a backend that
  // predates either.
  const hasSnapshot = taskSnapshot !== undefined || todoSnapshot !== undefined;
  const todos: DisplayTask[] = taskSnapshot
    ? taskSnapshot.items.map((task) => ({
        id: task.id,
        content: task.subject,
        status: task.status,
      }))
    : todoSnapshot
      ? todoSnapshot.items.map((item) => ({
          ...(item.id !== undefined ? { id: item.id } : {}),
          content: item.content,
          status: item.status,
        }))
      : getTodoItems(toolArgs, toolOutput, toolName);
  const planCleared = !taskSnapshot && todoSnapshot?.cleared === true;
  const planId = taskSnapshot ? undefined : todoSnapshot?.planId;

  const changedTaskId = taskSnapshot?.changedTaskId;
  const truncatedCount = taskSnapshot?.truncated ?? todoSnapshot?.truncated ?? 0;
  // The backend knows its view is missing tasks it never saw created, so the
  // list is shown without any claim to be the whole of it.
  const isPartialList = taskSnapshot !== undefined && !taskSnapshot.complete;

  const completedCount = todos.filter((todo) => todo.status === "completed").length;
  const cancelledCount = todos.filter((todo) => todo.status === "cancelled").length;
  const totalCount = todos.length;

  const hasExpandableContent =
    totalCount > 0 || hasSnapshot || Boolean(toolOutput) || Boolean(toolError) || deferredDetails;

  return (
    <Collapsible open={isOpen} onOpenChange={setIsOpen} className="my-0">
      <CollapsibleTrigger
        className={cn(
          "flex h-8 w-full items-center gap-2 rounded-md px-2 text-xs leading-none text-muted-foreground transition-colors hover:text-foreground",
          hasExpandableContent ? "cursor-pointer" : "cursor-default",
        )}
        disabled={!hasExpandableContent}
      >
        <ChevronRight
          className={cn(
            "h-3 w-3 shrink-0 transition-transform",
            isOpen && "rotate-90",
            !hasExpandableContent && "opacity-0",
          )}
        />
        <ListTodo className="h-3.5 w-3.5 shrink-0" />
        <span className="shrink-0 font-medium leading-none">{toolLabel}</span>
        {totalCount > 0 && (
          <span className="flex-1 text-left text-muted-foreground leading-none">
            {/* A partial list has no denominator worth quoting: the total is
                whatever this backend happened to see, not the real one. */}
            {isPartialList
              ? `${totalCount} task${totalCount === 1 ? "" : "s"} tracked`
              : `${completedCount}/${totalCount} complete`}
            {cancelledCount > 0 ? ` (${cancelledCount} canceled)` : ""}
            {truncatedCount > 0 ? ` +${truncatedCount} more` : ""}
          </span>
        )}
        {totalCount === 0 && hasSnapshot && (
          <span className="flex-1 text-left text-muted-foreground leading-none">
            {planCleared ? "plan cleared" : isPartialList ? "no tasks tracked" : "no tasks"}
          </span>
        )}
        {toolState && (
          <span className={cn("ml-auto shrink-0 leading-none", TOOL_STATE_COLORS[toolState] || "")}>
            {toolState === "pending" ? "running..." : toolState}
          </span>
        )}
      </CollapsibleTrigger>

      {hasExpandableContent && (
        <CollapsibleContent className="mt-1">
          <div className="overflow-hidden border-l border-border/40 pl-3">
            {totalCount > 0 && (
              <div className="space-y-1.5 px-3 py-2">
                {todos.map((todo, index) => {
                  const isChanged = todo.id !== undefined && todo.id === changedTaskId;

                  return (
                    <div
                      key={todo.id ?? `todo-${index}-${todo.content.slice(0, 30)}`}
                      className={cn(
                        "flex items-start gap-2 rounded-sm text-xs",
                        todo.status === "completed" && "text-muted-foreground",
                        isChanged && "bg-muted/50 -mx-1 px-1 py-0.5",
                      )}
                    >
                      {todo.status === "completed" ? (
                        <CheckSquare className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
                      ) : (
                        <Square
                          className={cn(
                            "mt-0.5 h-3.5 w-3.5 shrink-0",
                            todo.status === "in_progress"
                              ? "text-yellow-500"
                              : todo.status === "cancelled"
                                ? "text-failure"
                                : "text-muted-foreground",
                          )}
                        />
                      )}
                      {todo.id !== undefined && (
                        <span className="mt-px shrink-0 font-mono text-[11px] text-muted-foreground">
                          #{todo.id}
                        </span>
                      )}
                      <span
                        className={cn(
                          "flex-1",
                          todo.status === "completed" && "line-through",
                          todo.status === "cancelled" && "line-through text-muted-foreground",
                          todo.status === "in_progress" && "font-medium text-foreground",
                        )}
                      >
                        {todo.content}
                      </span>
                      {todo.status === "in_progress" && (
                        <span className="shrink-0 text-[11px] text-yellow-500">in progress</span>
                      )}
                      {todo.status === "cancelled" && (
                        <span className="shrink-0 text-[11px] text-failure">canceled</span>
                      )}
                    </div>
                  );
                })}

                {isPartialList && (
                  <div className="pt-1 text-[11px] text-muted-foreground">
                    Tasks created before this session was being watched are not shown.
                  </div>
                )}

                {truncatedCount > 0 && (
                  <div className="pt-1 text-[11px] text-muted-foreground">
                    {truncatedCount} more task{truncatedCount === 1 ? "" : "s"} not shown.
                  </div>
                )}
              </div>
            )}

            {totalCount === 0 && hasSnapshot && (
              <div className="px-3 py-2 text-xs text-muted-foreground">
                {planCleared
                  ? "The agent removed this plan."
                  : isPartialList
                    ? "No tasks tracked yet for this session."
                    : "Task list is empty."}
              </div>
            )}

            {planId && totalCount > 0 && (
              <div className="px-3 pb-2 font-mono text-[10px] text-muted-foreground/70">
                plan {planId}
              </div>
            )}

            {totalCount === 0 && !hasSnapshot && toolOutput && (
              <div className="max-h-64 overflow-auto px-3 py-2">
                <pre className="whitespace-pre-wrap break-all font-mono text-xs text-foreground/80">
                  {toolOutput}
                </pre>
              </div>
            )}

            {toolError && (
              <div className="border-t border-destructive/20 px-3 py-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-failure" />
                  <pre className="whitespace-pre-wrap break-all font-mono text-xs text-failure/80">
                    {toolError}
                  </pre>
                </div>
              </div>
            )}
          </div>
        </CollapsibleContent>
      )}
    </Collapsible>
  );
}
