/**
 * How a turn ended, as the activity sweep reads it on a completion edge, and
 * the reason an environment's record keeps when it failed
 * (`docs/architecture/unread-attention.md`, "Why it failed").
 */
import type { FailureCause, FailureReason } from "@orkestrator/protocol/failure-reasons";
import { turnFailureCause } from "@orkestrator/protocol/provider-failures";
import {
  readProviderStatus,
  TURN_STOPPED_BY_USER_MESSAGE,
  type AgentSessionProvider,
} from "../agent-provider-contract.js";
import type { PlannedStopExplanation } from "../planned-stop.js";

/** A failed turn, with its cause where something names it. */
export interface TurnFailure {
  cause?: FailureCause;
}

/** `unproven`: someone stopped the turn, or nothing shows how it ended. */
export type TurnEnd = "finished" | "unproven" | TurnFailure;

/** The process that ran the turn is gone, or says it lost the turn. */
export const TURN_LOST: TurnFailure = { cause: "connection-lost" };

/** How long the read that names a cause may hold back the mark it explains. */
const FAILURE_CAUSE_READ_MS = 3_000;

type TurnError = Parameters<typeof turnFailureCause>[0];

export function turnFailure(error: TurnError): TurnFailure {
  const cause = turnFailureCause(error);
  return cause ? { cause } : {};
}

/** {@link TurnEnd} for the error a provider keeps for one finished request. */
export function turnEndFromTerminalError(error: string | null): TurnEnd {
  if (error === null) return "finished";
  return error === TURN_STOPPED_BY_USER_MESSAGE ? "unproven" : turnFailure({ text: error });
}

/**
 * The cause of a turn the no-touch activity read only called failed: one read
 * of the session's own error. Bounded, and a read that fails or takes too long
 * names none, because the mark matters more than its reason.
 */
export async function readTurnFailure(
  provider: Pick<
    AgentSessionProvider,
    "status" | "observeSession" | "settleTurn" | "dispatchStatus"
  >,
  providerSessionId: string,
): Promise<TurnFailure> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLate = new Promise<TurnFailure>((resolve) => {
    timer = setTimeout(() => resolve({}), FAILURE_CAUSE_READ_MS);
  });
  const read = readProviderStatus(provider, providerSessionId).then(
    ({ status, error, failureKind, failureReason, interruption }) =>
      status === "error"
        ? turnFailure({ text: error, failureKind, reason: failureReason, interruption })
        : {},
    () => ({}),
  );
  try {
    return await Promise.race([read, tooLate]);
  } finally {
    clearTimeout(timer);
  }
}

/** Causes a planned stop itself produces; any other is the turn's own failure. */
const CUT_SHORT_CAUSES: ReadonlySet<FailureCause | undefined> = new Set([
  undefined,
  "connection-lost",
  "network-problem",
  "provider-unavailable",
]);

/** The reason a failed turn is recorded with. `stop` is the planned stop that cut it off, if one did. */
export function turnFailureReason(
  failure: TurnFailure,
  stop: PlannedStopExplanation | undefined,
): FailureReason | undefined {
  return stop && CUT_SHORT_CAUSES.has(failure.cause) ? stop.reason : failure.cause;
}

/**
 * Whether the planned stop before this start can have cut off work last seen
 * running at `lastSeen`. Work seen later ran under another backend in between,
 * whose own end that stop says nothing about.
 */
export function plannedStopCovers(
  stop: PlannedStopExplanation | undefined,
  lastSeen: string | undefined,
): stop is PlannedStopExplanation {
  return stop !== undefined && lastSeen !== undefined && Date.parse(lastSeen) <= stop.until;
}
