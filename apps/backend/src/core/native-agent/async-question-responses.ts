import {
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
  return [...responses.values()];
}
