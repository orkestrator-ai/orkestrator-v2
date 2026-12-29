import {
  newContextGeneration,
  noteContextRewritten,
} from "@orkestrator/protocol/context-generation";
import type { CodexRuntimeContext } from "./app-server-runtime-context.js";
import { injectCompactionNotes } from "./compaction-notes.js";
import type { EngineEvent } from "./engine/types.js";
import { createMessageId, type NormalizedMessage } from "./messages/types.js";
import type { ThreadContext } from "./sessions/thread-registry.js";

export interface CompactionAttempt {
  turnId?: string;
  itemId?: string;
}

/** Where a late item should go when the legacy notification released the hold first. */
export interface PendingCompactionRow {
  precedingRowId: string | undefined;
  itemId: string | undefined;
  createdAt: string;
}

const MAX_RECENT_COMPACTION_TURNS = 32;
const MAX_COMPACTION_ITEMS_PER_TURN = 64;

/** What one turn has reported of its compactions; see {@link noteCompleted}. */
export interface CompactionSignals {
  itemIds: Set<string>;
  /** Completed items no legacy notification has come for. */
  loneItems: number;
  /** A legacy notification came whose item has not. */
  loneNotice: boolean;
}

/**
 * Records a finished compaction and moves the context generation, once for
 * each: app-server can report an item twice, and a version between the two
 * ways of reporting sends the item and `thread/compacted`, in either order.
 * True for an item seen for the first time.
 */
function noteCompleted(context: ThreadContext, turnId: string, itemId?: string): boolean {
  const turns = (context.compactionSignals ??= new Map());
  let signals = turns.get(turnId);
  if (!signals) {
    if (turns.size >= MAX_RECENT_COMPACTION_TURNS) turns.delete(turns.keys().next().value!);
    signals = { itemIds: new Set(), loneItems: 0, loneNotice: false };
    turns.set(turnId, signals);
  }
  let counted: boolean;
  if (itemId === undefined) {
    counted = signals.loneItems > 0;
    if (counted) signals.loneItems -= 1;
    else signals.loneNotice = true;
  } else {
    if (signals.itemIds.has(itemId)) return false;
    if (signals.itemIds.size >= MAX_COMPACTION_ITEMS_PER_TURN) {
      signals.itemIds.delete(signals.itemIds.values().next().value!);
    }
    signals.itemIds.add(itemId);
    counted = signals.loneNotice;
    if (counted) signals.loneNotice = false;
    else signals.loneItems += 1;
  }
  if (!counted) noteContextRewritten((context.contextGeneration ??= newContextGeneration()));
  return itemId !== undefined;
}

export function rememberCompactionTurn(
  context: ThreadContext,
  turnId: string,
  pendingRow: PendingCompactionRow | null = null,
): void {
  const turns = (context.recentCompactionTurns ??= new Map());
  const oldest = turns.keys().next().value;
  if (oldest !== undefined && !turns.has(turnId) && turns.size >= MAX_RECENT_COMPACTION_TURNS) {
    turns.delete(oldest);
  }
  turns.set(turnId, pendingRow);
}

/**
 * Routes standalone compaction events before generic turn parking. The start
 * RPC returns no turn id, so bind its hold to the first observed turn or
 * compaction edge. Keep retired identities so a duplicate or a late terminal
 * edge cannot take ownership of the next hold.
 */
export function handleCompactionEvent(
  ctx: CodexRuntimeContext,
  context: ThreadContext,
  event: EngineEvent,
): boolean {
  const legacy = event.kind === "thread.compacted";
  const turnStarted = event.kind === "turn.started";
  const item =
    (event.kind === "item.started" || event.kind === "item.completed") &&
    event.item.type === "compaction"
      ? event.item
      : undefined;
  if (!legacy && !turnStarted && !item) return false;
  // A finished compaction rewrote the model's context, whichever turn it
  // belongs to: the goal loop resends its full carrier after one
  // (network-bytes 2032).
  const turnId = "turnId" in event ? event.turnId : undefined;
  if (legacy || (item && event.kind === "item.completed")) {
    const first = noteCompleted(context, turnId ?? "", item?.id);
    // A turn not registered yet gets them once its parked events are applied
    // (`drainPendingEvents`).
    if (first && turnId) injectCompactionNotes(ctx.options.engine, context, turnId);
  }
  if (!turnId || context.activeTurn?.turnId === turnId) return legacy;

  const recent = context.recentCompactionTurns;
  if (recent?.has(turnId)) {
    const pending = recent.get(turnId);
    if (
      pending &&
      item &&
      event.kind === "item.completed" &&
      (pending.itemId === undefined || pending.itemId === item.id)
    ) {
      recent.set(turnId, null);
      const preceding = pending.precedingRowId;
      const index =
        preceding === undefined ? -1 : context.messages.findIndex((row) => row.id === preceding);
      if (preceding === undefined || index >= 0) {
        appendCompactionRow(ctx, context, turnId, item.text, pending.createdAt, index + 1);
      }
    }
    return true;
  }

  const attempt = context.compactionAttempt;
  // A normal prompt can announce its turn before its RPC returns. Leave its
  // start to the usual buffering path while the prompt is being registered.
  if (turnStarted && (context.activeTurn || context.dispatchInFlight)) return false;
  if (!attempt?.turnId && (context.unidentifiedCompactions ?? 0) > 0) {
    // Codex submits standalone turns in order. An earlier release with no
    // identity still owns the first candidate. If it never started, this is
    // ambiguous and the new request falls back to its deadline.
    context.unidentifiedCompactions = (context.unidentifiedCompactions ?? 0) - 1;
    rememberCompactionTurn(context, turnId);
    return true;
  }
  if (!attempt || (attempt.turnId && attempt.turnId !== turnId)) return legacy;
  if (item && attempt.itemId && attempt.itemId !== item.id) return true;
  attempt.turnId = turnId;
  attempt.itemId ??= item?.id;

  if (legacy) {
    rememberCompactionTurn(context, turnId, {
      precedingRowId: context.messages.at(-1)?.id,
      itemId: attempt.itemId,
      createdAt: new Date(ctx.now()).toISOString(),
    });
    ctx.callbacks.finishCompaction(context);
  } else if (item && event.kind === "item.completed") {
    rememberCompactionTurn(context, turnId);
    appendCompactionRow(
      ctx,
      context,
      turnId,
      item.text,
      new Date(ctx.now()).toISOString(),
      context.messages.length,
    );
    ctx.callbacks.finishCompaction(context);
  }
  return true;
}

function appendCompactionRow(
  ctx: CodexRuntimeContext,
  context: ThreadContext,
  turnId: string,
  content: string,
  createdAt: string,
  index: number,
): void {
  const message: NormalizedMessage = {
    id: createMessageId(),
    role: "assistant",
    content: "",
    parts: [{ type: "compaction", content }],
    createdAt,
    turnId,
  };
  const inserted = index < context.messages.length;
  context.messages.splice(index, 0, message);
  if (inserted) {
    for (const session of ctx.registry.sessionsForThread(context.threadId)) {
      ctx.registry.bumpContentEpoch(session);
    }
  }
  ctx.callbacks.bumpMessageRevision(context);
  for (const sessionId of context.bridgeSessionIds) {
    ctx.options.emit({ type: "message.updated", sessionId, data: { message } });
    if (inserted) ctx.options.emit({ type: "session.reconcile-required", sessionId });
  }
}
