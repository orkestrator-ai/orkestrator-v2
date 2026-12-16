import type { AgentSessionProvider } from "./agent-provider-contract.js";

/**
 * Whether a settled idle observation still owes this request a usage-limit
 * decision.
 *
 * A request whose limit stop was told to `wait` (a sibling turn was still
 * running on the shared bridge) can see that sibling's resend replace the
 * bridge. The replacement reports idle without the old error, so an
 * error-only gate never asks again and the request falls into missing-result
 * handling: a reminder, an idle poll or a failure instead of its resend.
 *
 * Every workflow observer that consults `usageLimitStop` on an error also
 * consults it, with no error, when this answers true, and then:
 *
 * - `wait` keeps waiting;
 * - `resend` accepts a result the turn already submitted (after the worker's
 *   queued mail, where the observer has a mailbox) or continues the work on
 *   the new account;
 * - `stop` accepts a result the turn already submitted and fails only
 *   without one.
 */
export function pendingUsageLimitStop(
  provider: Pick<AgentSessionProvider, "hasPendingLimitStop">,
  observation: {
    status: string;
    /** The turn is over: not running, and no background work keeps it alive. */
    settled: boolean;
    requestId: string | undefined;
  },
): boolean {
  return (
    observation.status === "idle" &&
    observation.settled &&
    observation.requestId !== undefined &&
    provider.hasPendingLimitStop?.(observation.requestId) === true
  );
}
