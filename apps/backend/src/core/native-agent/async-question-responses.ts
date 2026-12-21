import {
  nativeAsyncQuestionRequestId,
  nativeAsyncQuestionItemId,
  type NativeAgentAsyncQuestionResponse,
  type NativeAsyncQuestionSelections,
} from "@orkestrator/protocol/native-agent";
import type { PersistedNativeAgentSession, PersistedPromptQueue } from "../models.js";

// Match Codex's bounds. A malformed or older record still tells us the
// delivery state, but must never suggest which answer the user picked.
function questionSelections(value: unknown): NativeAsyncQuestionSelections | undefined {
  return Array.isArray(value) &&
    value.length <= 16 &&
    value.every((index) => index === null || (Number.isInteger(index) && index >= 0 && index < 32))
    ? value
    : undefined;
}

export function queuedQuestionSelections(message: unknown) {
  return message && typeof message === "object" && "asyncQuestionSelections" in message
    ? questionSelections(message.asyncQuestionSelections)
    : undefined;
}

/**
 * An opaque token the submitting card generates per attempt. Two clients can
 * answer the same question under one request id; only the card whose token was
 * accepted may show its own typed text as the answer.
 */
export function questionAttempt(value: unknown): string | undefined {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
}

export function queuedQuestionAttempt(message: unknown) {
  return message && typeof message === "object" && "asyncQuestionAttempt" in message
    ? questionAttempt(message.asyncQuestionAttempt)
    : undefined;
}

/**
 * Dismissed inline-question IDs kept on a session. Several times the bounded
 * history a provider reports (64 cards) plus the evicted cards the activity
 * sweep remembers (64), so dismissing cards in any order keeps every card the
 * sweep can still check dismissed.
 */
export const MAX_DISMISSED_ASYNC_QUESTION_IDS = 256;

/**
 * Append a dismissal, oldest first. Over the bound, the oldest dismissals the
 * activity sweep no longer checks (`retainIds`) go first; only when every kept
 * ID is still checked does the oldest dismissal go regardless.
 */
export function dismissedAsyncQuestionIdsWith(
  previous: readonly string[],
  itemId: string,
  retainIds: readonly string[] = [],
  limit = MAX_DISMISSED_ASYNC_QUESTION_IDS,
): string[] {
  const next = [...previous.filter((id) => id !== itemId), itemId];
  let excess = next.length - limit;
  if (excess <= 0) return next;
  const retained = new Set(retainIds);
  retained.add(itemId);
  const dropped = new Set<number>();
  for (let index = 0; index < next.length && excess > 0; index += 1) {
    if (retained.has(next[index]!)) continue;
    dropped.add(index);
    excess -= 1;
  }
  for (let index = 0; index < next.length && excess > 0; index += 1) {
    if (dropped.has(index) || next[index] === itemId) continue;
    dropped.add(index);
    excess -= 1;
  }
  return next.filter((_, index) => !dropped.has(index));
}

/** The full transcript and progressive session reads must agree even mid-dispatch. */
export function projectedAsyncQuestionResponses(
  session: PersistedNativeAgentSession,
  queue: PersistedPromptQueue | null,
): NativeAgentAsyncQuestionResponse[] {
  const responses = new Map<string, NativeAgentAsyncQuestionResponse>();
  // Highest priority first. In particular, the queue reservation can outlive
  // the dispatch acknowledgement and must not replace the accepted choice.
  const record = (
    requestId: unknown,
    state: NativeAgentAsyncQuestionResponse["state"],
    selections?: NativeAsyncQuestionSelections,
    attempt?: string,
  ) => {
    if (typeof requestId !== "string") return;
    const itemId = nativeAsyncQuestionItemId(requestId);
    if (!itemId || responses.has(itemId)) return;
    responses.set(itemId, {
      itemId,
      requestId,
      state,
      ...(selections ? { selections } : {}),
      ...(attempt ? { attempt } : {}),
    });
  };
  for (const id of session.dispatchedRequestIds ?? []) {
    record(
      id,
      "sent",
      questionSelections(session.asyncQuestionSelections?.[id]),
      questionAttempt(session.asyncQuestionAttempts?.[id]),
    );
  }
  if (queue?.inFlight) {
    record(
      queue.inFlight.requestId,
      "dispatching",
      queuedQuestionSelections(queue.inFlight.message),
      queuedQuestionAttempt(queue.inFlight.message),
    );
  }
  for (const message of queue?.messages ?? []) {
    if (!message || typeof message !== "object" || !("id" in message)) continue;
    record(
      message.id,
      message.id === queue?.dispatchError?.messageId ? "failed" : "queued",
      queuedQuestionSelections(message),
      queuedQuestionAttempt(message),
    );
  }
  record(queue?.dispatchError?.messageId, "failed");
  // An answer from another window always takes priority over a dismissal.
  for (const id of session.dismissedAsyncQuestionIds ?? []) {
    record(nativeAsyncQuestionRequestId(id), "dismissed");
  }
  return [...responses.values()];
}

/**
 * Activity carries a bounded history of question cards, not just open ones.
 * Avoid reading the queue every sweep for a thread with only sent answers.
 * A queued answer closes the form until it is removed, including while its
 * dispatch is reserved or awaiting recovery.
 */
export async function pendingAsyncQuestionIds(
  itemIds: readonly string[],
  session: PersistedNativeAgentSession,
  readQueue: (key: string) => Promise<PersistedPromptQueue | null>,
): Promise<string[]> {
  const pending = new Set(itemIds);
  for (const id of session.dismissedAsyncQuestionIds ?? []) pending.delete(id);
  for (const requestId of session.dispatchedRequestIds ?? []) {
    const id = nativeAsyncQuestionItemId(requestId);
    if (id) pending.delete(id);
  }
  if (!pending.size) return [];
  const queue = await readQueue(`${session.agent}\0${session.logicalSessionKey}`);
  if (queue?.environmentId === session.environmentId) {
    for (const response of projectedAsyncQuestionResponses(session, queue)) {
      pending.delete(response.itemId);
    }
  }
  return Array.from(pending);
}
