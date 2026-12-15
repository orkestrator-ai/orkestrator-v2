import { usageLimitResendCount } from "@orkestrator/protocol/agent-account-auto-switch";
import type { PersistedNativeAgentSession } from "../models.js";

const RESEND_PREFIX = /^usage-limit-resend:\d+:/;

/**
 * Whether `candidate` carries the work `requestId` started: the request
 * itself, or a usage-limit resend of it under a different account.
 */
export function continuesRequest(candidate: string, requestId: string): boolean {
  if (candidate === requestId) return true;
  return usageLimitResendCount(candidate) > 0 && candidate.replace(RESEND_PREFIX, "") === requestId;
}

/**
 * The latest request in `session` that carries the work `requestId` started,
 * or undefined when the session never ran it.
 */
export function latestRequestOf(
  session: Pick<
    PersistedNativeAgentSession,
    "dispatchedRequestIds" | "turnOutcomes" | "interruptedRequestIds"
  >,
  requestId: string,
): string | undefined {
  const dispatched = session.dispatchedRequestIds ?? [];
  for (let index = dispatched.length - 1; index >= 0; index -= 1) {
    if (continuesRequest(dispatched[index]!, requestId)) return dispatched[index];
  }
  // Dispatch history is bounded; a recorded outcome or stop still proves the
  // session ran the request.
  const recorded = [
    ...(session.turnOutcomes ?? []).map((turn) => turn.requestId),
    ...(session.interruptedRequestIds ?? []),
  ].filter((candidate) => continuesRequest(candidate, requestId));
  return recorded.sort((a, b) => usageLimitResendCount(a) - usageLimitResendCount(b)).at(-1);
}
