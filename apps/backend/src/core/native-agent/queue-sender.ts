import { nativeAsyncQuestionItemId } from "@orkestrator/protocol/native-agent";

import type { SentMessage } from "../coordinator/index.js";

/*
 * Who sent a persisted prompt-queue message. The queue stores renderer compose
 * state as untyped JSON, so a malformed message reads as automated.
 */

/** Requests a person makes in the app that the backend writes to the queue for them. */
const PERSON_QUEUE_ORIGINS: ReadonlySet<unknown> = new Set(["web-annotation", "rich-interaction"]);

function record(message: unknown): Record<string, unknown> | undefined {
  return message && typeof message === "object" && !Array.isArray(message)
    ? (message as Record<string, unknown>)
    : undefined;
}

/**
 * Whether a person sent this queued message. Everything else waiting in a
 * queue is automated: a coordinator's or schedule's prompt, a goal's next step.
 */
export function queuedByPerson(message: unknown): boolean {
  const queued = record(message);
  if (typeof queued?.fromPerson === "boolean") return queued.fromPerson;
  return PERSON_QUEUE_ORIGINS.has(record(queued?.origin)?.kind);
}

/**
 * Whether the message is only what a person typed and sent. One the backend
 * wrote for them, or an answer to an agent's question, holds text of others.
 */
export function queuedOwnWords(message: unknown): boolean {
  const queued = record(message);
  return (
    queued?.fromPerson === true &&
    queued.origin === undefined &&
    queued.asyncQuestionSelections === undefined &&
    ![queued.id, queued.requestId].some(
      (id) => typeof id === "string" && nativeAsyncQuestionItemId(id) !== undefined,
    )
  );
}

/** The message as the user sent it, when it is only that. */
export function queuedSentMessage(
  environmentId: string,
  message: unknown,
  sentAt: number,
): SentMessage | undefined {
  const queued = record(message);
  if (!queued || !queuedOwnWords(queued) || typeof queued.text !== "string") return undefined;
  const requestIds = [queued.requestId, queued.id].filter(
    (id, index, ids): id is string => typeof id === "string" && ids.indexOf(id) === index,
  );
  if (requestIds.length === 0) return undefined;
  return {
    environmentId,
    requestIds,
    text: queued.text,
    attachments: Array.isArray(queued.attachments) && queued.attachments.length > 0,
    sentAt,
  };
}

/**
 * A message the app itself queued: a person wrote it or chose it there. Only
 * clients use that command, so one that does not say so is marked too.
 */
export function queuedFromClient(message: unknown): unknown {
  const queued = record(message);
  return queued && typeof queued.fromPerson !== "boolean"
    ? { ...queued, fromPerson: true }
    : message;
}
