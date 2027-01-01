import { createHash } from "node:crypto";
import {
  nextUsageLimitStopRevision,
  withoutPendingResume,
} from "@orkestrator/protocol/usage-limit-resume";
import type {
  PersistedNativeAgentPendingSteer,
  PersistedNativeAgentSession,
  PersistedNativeAgentWaitingSteer,
} from "../models.js";
import { isNonBlankString, isRecord } from "./shared-core.js";

// Steers a provider accepted and holds until its current step ends (Claude).
//
// Accepting one is journaled at once, exactly like a steer that is read on
// arrival, so nothing sends it a second time. The record here adds what is
// needed to undo that if the turn ends first: the message goes back to the
// front of the queue and the session forgets the delivery that never happened.

export const MAX_WAITING_STEERS = 20;
/** The most the waiting list may hold; past it a new steer is refused unsent. */
export const MAX_WAITING_STEERS_BYTES = 4 * 1024 * 1024;

/** What the provider says became of one waiting steer. `waiting` is no answer. */
export interface WaitingSteerEvidence {
  requestId: string;
  expectedRunId: string;
  status: "dispatched" | "absent" | "unknown";
}

export function isPersistedWaitingSteers(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > MAX_WAITING_STEERS) return false;
  return value.every(
    (steer) =>
      isRecord(steer) &&
      isNonBlankString(steer.requestId) &&
      isNonBlankString(steer.providerSessionId) &&
      isNonBlankString(steer.text) &&
      isNonBlankString(steer.expectedRunId) &&
      typeof steer.createdAt === "string" &&
      Number.isFinite(Date.parse(steer.createdAt)),
  );
}

function waitingSteer(
  session: PersistedNativeAgentSession,
  pending: PersistedNativeAgentPendingSteer,
  queueMessage: unknown,
): PersistedNativeAgentWaitingSteer {
  return {
    requestId: pending.requestId,
    providerSessionId: session.providerSessionId,
    text: pending.text,
    expectedRunId: pending.expectedRunId,
    ...(pending.turnRequestId ? { turnRequestId: pending.turnRequestId } : {}),
    ...(pending.interrupt ? { interrupt: true } : {}),
    ...(pending.origin ? { origin: pending.origin } : {}),
    ...(pending.automated ? { automated: true } : {}),
    ...(pending.onMissedTurn ? { onMissedTurn: pending.onMissedTurn } : {}),
    ...(queueMessage === undefined ? {} : { queueMessage }),
    ...(pending.mergeNote ? { mergeNote: pending.mergeNote } : {}),
    createdAt: pending.createdAt,
  };
}

/** Whether one more steer fits. Asked before it is sent, so a refusal is definite. */
export function waitingSteersHaveRoom(
  session: PersistedNativeAgentSession,
  pending: PersistedNativeAgentPendingSteer,
  queueMessage: unknown,
): boolean {
  const waiting = session.waitingSteers ?? [];
  if (waiting.length >= MAX_WAITING_STEERS) return false;
  const next = [...waiting, waitingSteer(session, pending, queueMessage)];
  return Buffer.byteLength(JSON.stringify(next), "utf8") <= MAX_WAITING_STEERS_BYTES;
}

/** The session holding `pending` as accepted but not read. Idempotent. */
export function withWaitingSteer(
  session: PersistedNativeAgentSession,
  pending: PersistedNativeAgentPendingSteer,
  queueMessage: unknown,
): PersistedNativeAgentSession {
  return {
    ...session,
    waitingSteers: [
      ...(session.waitingSteers ?? []).filter((steer) => steer.requestId !== pending.requestId),
      waitingSteer(session, pending, queueMessage),
    ],
  };
}

export function withoutWaitingSteers(
  session: PersistedNativeAgentSession,
  settled: ReadonlySet<string>,
): PersistedNativeAgentSession {
  const remaining = (session.waitingSteers ?? []).filter((steer) => !settled.has(steer.requestId));
  return { ...session, waitingSteers: remaining.length > 0 ? remaining : undefined };
}

/**
 * The usage-limit stop once `requestId` turns out unread. A stop recorded under
 * it belongs to the turn before it. The message goes back to the user's hands
 * and takes the conversation on, so a resume that was set is withdrawn, as any
 * other request withdraws it.
 */
function stopWithoutSteer(
  stop: PersistedNativeAgentSession["usageLimitStop"],
  requestId: string,
  previous: string | undefined,
): PersistedNativeAgentSession["usageLimitStop"] {
  if (!stop || (stop.requestId !== requestId && stop.requestId !== previous)) return stop;
  if (previous === undefined) return undefined;
  if (stop.state !== "scheduled" && stop.requestId === previous) return stop;
  return {
    ...(stop.state === "scheduled" ? withoutPendingResume(stop) : stop),
    requestId: previous,
    revision: nextUsageLimitStopRevision(stop),
  };
}

/**
 * Forget a delivery that did not happen. While the steer waited it was the
 * session's newest request, so the running turn's outcome, interrupt or
 * usage-limit stop may have been recorded under it: those belong to the request
 * before it.
 */
export function withoutSteerDelivery(
  session: PersistedNativeAgentSession,
  requestId: string,
): PersistedNativeAgentSession {
  const dispatched = session.dispatchedRequestIds;
  const index = dispatched?.indexOf(requestId) ?? -1;
  if (!dispatched || index < 0) return session;
  const previous = dispatched[index - 1];
  const rename = <T>(items: T[] | undefined, id: (item: T) => string, to: (item: T) => T) => {
    if (!items) return undefined;
    const taken = items.some((item) => id(item) === previous);
    return items.flatMap((item) => {
      if (id(item) !== requestId) return [item];
      return previous === undefined || taken ? [] : [to(item)];
    });
  };
  const last = session.lastDispatchedTurn;
  return {
    ...session,
    dispatchedRequestIds: dispatched.filter((id) => id !== requestId),
    turnOutcomes: rename(
      session.turnOutcomes,
      (outcome) => outcome.requestId,
      (outcome) => ({ ...outcome, requestId: previous! }),
    ),
    interruptedRequestIds: rename(
      session.interruptedRequestIds,
      (id) => id,
      () => previous!,
    ),
    usageLimitStop: stopWithoutSteer(session.usageLimitStop, requestId, previous),
    lastDispatchedTurn:
      last?.requestId === requestId
        ? previous === undefined
          ? undefined
          : { ...last, requestId: previous }
        : last,
  };
}

/**
 * The parked record of a steer the provider can no longer account for. A
 * redirect the user typed keeps its own delivery on Retry. A queued message,
 * and mail, goes back to the queue whole, so its record holds a queue
 * reservation (`sourceQueue`) for the caller to make.
 */
export function parkedWaitingSteer(
  steer: PersistedNativeAgentWaitingSteer,
): PersistedNativeAgentPendingSteer {
  return {
    requestId: steer.requestId,
    text: steer.text,
    inputDigest: createHash("sha256").update(steer.text).digest("hex"),
    expectedRunId: steer.expectedRunId,
    ...(steer.turnRequestId ? { turnRequestId: steer.turnRequestId } : {}),
    ...(steer.onMissedTurn ? { onMissedTurn: steer.onMissedTurn } : {}),
    ...(steer.interrupt ? { interrupt: true } : {}),
    ...(steer.origin ? { origin: steer.origin } : { sourceQueue: true }),
    ...(steer.automated ? { automated: true } : {}),
    ...(steer.mergeNote ? { mergeNote: steer.mergeNote } : {}),
    accepted: true,
    state: "unknown",
    createdAt: steer.createdAt,
  };
}

/** Whether a person typed this steer, rather than the public CLI, a schedule or mail. */
export function steerSentByPerson(steer: { origin?: "user"; automated?: true }): boolean {
  return steer.origin === "user" && steer.automated !== true;
}

/** Whether a queued message being steered is one a person sent. */
export function steeredByPerson(queueMessage: unknown): boolean {
  return isRecord(queueMessage) && queueMessage.fromPerson === true;
}

/** The message as it goes back to the queue. */
export function waitingSteerQueueItem(steer: PersistedNativeAgentWaitingSteer): unknown {
  if (steer.queueMessage !== undefined) return steer.queueMessage;
  const id = steer.turnRequestId ?? steer.requestId;
  // Literal text that keeps the session's own mode, as a missed steer is
  // queued (`native-agent/missed-steer.ts`).
  return {
    id,
    requestId: id,
    text: steer.text,
    command: { kind: "literal" },
    preserveSessionMode: true,
    ...(steerSentByPerson(steer) ? { fromPerson: true } : {}),
  };
}
