/**
 * The countdown every request parked on a person runs on (approvals, questions,
 * plan approvals, elicitations), bounded by the turn's own clock.
 */
import { AGENT_INTERACTION_DEFAULT_TIMEOUT_MS } from "@orkestrator/protocol/agent-interactions";
import { InteractionDeadline } from "@orkestrator/protocol/agent-interaction-deadline";
import type { SessionState } from "./acp-context.js";

/**
 * The turn's deadline as a limit on how long a pause may hold, or undefined
 * when holding a request stops the turn's clock (`acp-prompt-clock.ts`). A
 * turn without that clock still ends every pause at its timeout.
 */
export function turnHoldLimit(state: SessionState): number | undefined {
  return state.promptTurnClock ? undefined : state.promptDeadlineAt;
}

/**
 * The countdown of one parked request.
 *
 * `limitAt` is the latest moment the agent still waits, read again at every
 * pause and resume. The first deadline is capped by it and by the turn's
 * timeout as it stands now, so a request raised near the end of a turn never
 * shows more time than the agent will give it. Unref'd, so a parked request
 * cannot by itself keep the bridge alive.
 */
export function parkedDeadline(
  state: SessionState,
  requestedAt: number,
  limitAt: () => number | undefined,
  onExpire: () => void,
): InteractionDeadline {
  const limit = earliest(limitAt(), state.promptDeadlineAt);
  const windowEnd = requestedAt + AGENT_INTERACTION_DEFAULT_TIMEOUT_MS;
  return new InteractionDeadline({
    requestedAt,
    onExpire,
    providerLimitAt: limitAt,
    unref: true,
    ...(limit !== undefined && limit > requestedAt && limit < windowEnd
      ? { expiresAt: limit }
      : {}),
  });
}

export function earliest(...values: Array<number | undefined>): number | undefined {
  const defined = values.filter((value): value is number => value !== undefined);
  return defined.length > 0 ? Math.min(...defined) : undefined;
}
