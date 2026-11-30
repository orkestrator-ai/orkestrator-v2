/**
 * How a `/compact` reports that it finished.
 *
 * `thread/compact/start` returns as soon as the request is accepted, and the
 * rewrite runs in the background as a turn of its own. Codex reports the end
 * of that rewrite in one of two ways:
 *
 * - a completed `contextCompaction` item (Codex 0.169.0 and later, where the
 *   notification below is deprecated and no longer sent), or
 * - the deprecated `thread/compacted` notification (older Codex).
 *
 * A Codex that sends both sends the item first. Either one finishes the
 * compaction; `finishCompaction` ignores whichever arrives second, because the
 * hold it releases is already gone.
 *
 * The compaction turn is never the thread's active turn, so its item would
 * otherwise be parked as a turn-scoped event for a turn nobody registers and
 * never be seen.
 */
import type { CodexRuntimeContext } from "./app-server-runtime-context.js";
import type { CompactionItem } from "./codex-item-types.js";
import type { EngineEvent } from "./engine/types.js";
import { createMessageId, type NormalizedMessage } from "./messages/types.js";
import type { ThreadContext } from "./sessions/thread-registry.js";

/**
 * The compaction boundary a held `/compact` is waiting for, if `event` is one.
 *
 * Only while the thread is compacting, and only outside the active turn: a
 * compaction Codex runs inside a turn on its own (auto-compaction) belongs to
 * that turn's row and finishes nothing.
 */
export function heldCompactionBoundary(
  context: ThreadContext,
  event: EngineEvent,
): CompactionItem | undefined {
  if (!context.compacting) return undefined;
  if (event.kind !== "item.completed" || event.item.type !== "compaction") return undefined;
  if (context.activeTurn?.turnId === event.turnId) return undefined;
  return event.item;
}

/**
 * Appends the compaction boundary as its own assistant row and announces it.
 *
 * The same row a reload renders for the compaction turn (`itemToParts` for a
 * `compaction` item), so the live transcript and the replay agree.
 */
export function appendCompactionRow(
  ctx: CodexRuntimeContext,
  context: ThreadContext,
  item: CompactionItem,
): NormalizedMessage {
  const message: NormalizedMessage = {
    id: createMessageId(),
    role: "assistant",
    content: "",
    parts: [{ type: "compaction", content: item.text }],
    createdAt: new Date(ctx.now()).toISOString(),
  };
  context.messages.push(message);
  ctx.callbacks.bumpMessageRevision(context);
  for (const sessionId of context.bridgeSessionIds) {
    ctx.options.emit({ type: "message.updated", sessionId, data: { message } });
  }
  return message;
}
