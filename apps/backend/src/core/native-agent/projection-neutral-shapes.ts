/**
 * Provider-neutral shapes stamped on, or re-validated on, each projected
 * transcript part, whichever provider wrote it:
 *
 * - `todoSnapshot` on a whole-list todo tool row (Claude `TodoWrite`,
 *   OpenCode `todowrite`, Cursor `updateTodos`, Codex plan items and
 *   `update_plan`, ACP/Grok plan entries, Pi todo tools), read by
 *   `todoListSnapshotFromToolCall` from the call's whole input and output.
 *   A bridge that stamps its own is re-bounded, not trusted.
 * - `interruption` on a status row and `moderation` on a text row, kept only
 *   in their bounded shape. A moderated row's `content` is replaced by the
 *   shared notice, so moderated text cannot reach a renderer even from a
 *   bridge that left it in.
 *
 * Every field is optional: a part that carries none of them projects exactly
 * as before, and an older renderer ignores them.
 */
import {
  moderationNoticeText,
  parseNativeAgentInterruption,
  parseNativeAgentModeration,
} from "@orkestrator/protocol/native-agent";
import {
  parseTodoListSnapshot,
  todoListSnapshotFromToolCall,
} from "@orkestrator/protocol/task-list";

/**
 * Normalise the neutral shapes of `part` onto `projected` (a shallow copy of
 * it). Called before the projection moves heavy fields behind references, so
 * the todo list is read from the whole arguments and output.
 */
export function applyNeutralPartShapes(
  part: Record<string, unknown>,
  projected: Record<string, unknown>,
): void {
  if (part.type === "tool-invocation") {
    const todoSnapshot =
      parseTodoListSnapshot(part.todoSnapshot) ??
      todoListSnapshotFromToolCall(
        typeof part.toolName === "string" ? part.toolName : undefined,
        part.toolArgs,
        part.toolOutput,
      );
    if (todoSnapshot) projected.todoSnapshot = todoSnapshot;
    else delete projected.todoSnapshot;
  } else if (part.todoSnapshot !== undefined) {
    delete projected.todoSnapshot;
  }

  if (part.interruption !== undefined) {
    const interruption =
      part.type === "status" ? parseNativeAgentInterruption(part.interruption) : undefined;
    if (interruption) projected.interruption = interruption;
    else delete projected.interruption;
  }

  if (part.moderation !== undefined) {
    const moderation =
      part.type === "text" ? parseNativeAgentModeration(part.moderation) : undefined;
    if (moderation) {
      projected.moderation = moderation;
      // The moderated text never reaches a reader, whatever the bridge sent:
      // the row carries the shared notice in its place.
      projected.content = moderationNoticeText(moderation);
    } else {
      delete projected.moderation;
    }
  }
}
