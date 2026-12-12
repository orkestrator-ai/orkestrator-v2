/**
 * The fixed coordinator rules a prompt may carry for the system prompt
 * (network-bytes 3007).
 *
 * The backend sends them on every coordinator prompt. The route accepts them
 * only for a session created under the coordinator policy, and its answer
 * says so (`coordinatorInstructions: "system"`): that answer is the only thing
 * that lets the backend leave the rules out of later turns' user messages. A
 * bridge that predates the field ignores it and never answers so, so the
 * backend keeps the rules in the message.
 */
import type { SessionState } from "../types/index.js";
import { isCoordinatorReadOnlyPolicy } from "../services/read-only-policy.js";

/** Far above the rules (about 9 KB); a bound, not a budget. */
export const MAX_COORDINATOR_INSTRUCTIONS_LENGTH = 64 * 1024;

/** What the prompt answer reports when the rules went to the system prompt. */
export const COORDINATOR_INSTRUCTIONS_APPLIED = "system" as const;

export type CoordinatorInstructionsField =
  { ok: true; instructions: string | undefined } | { ok: false; error: string };

/**
 * Read `coordinatorInstructions` from a prompt body. Absent or empty is no
 * rules; a session that is not a coordinator's drops them.
 */
export function readCoordinatorInstructions(
  value: unknown,
  session: Pick<SessionState, "executionPolicy">,
): CoordinatorInstructionsField {
  if (value === undefined || value === null || value === "") {
    return { ok: true, instructions: undefined };
  }
  if (typeof value !== "string") {
    return { ok: false, error: "coordinatorInstructions must be a string" };
  }
  if (value.length > MAX_COORDINATOR_INSTRUCTIONS_LENGTH) {
    return {
      ok: false,
      error: `coordinatorInstructions must be at most ${MAX_COORDINATOR_INSTRUCTIONS_LENGTH} characters`,
    };
  }
  // The session's own policy, not the turn's: a reviewer's read-only turn
  // runs under a read-only policy too, and is not a coordinator.
  return {
    ok: true,
    instructions: isCoordinatorReadOnlyPolicy(session.executionPolicy) ? value : undefined,
  };
}
