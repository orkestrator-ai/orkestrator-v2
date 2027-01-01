import type { CoordinatorStandingNotice } from "@orkestrator/protocol/coordinator-context";
import { COORDINATOR_CONTEXT_CLOSE_TAG } from "@orkestrator/protocol/coordinator";

/**
 * Keeps a coordinator prompt's standing-instruction line current until it is
 * sent (docs/architecture/coordinator.md, "The stored standing instruction").
 *
 * The context block is built before the session, the provider and the delivery
 * lease are ready, and the user can clear the instruction meanwhile. Admission
 * reads the record again in the write that records the turn, and the line in the
 * prompt is replaced with what it says then.
 */
export interface CoordinatorStandingContext {
  /** What the prompt's block says now. */
  notice: CoordinatorStandingNotice | null;
  /** The same block, saying this instead. */
  render(notice: CoordinatorStandingNotice | null): string;
}

/** In-process only, like the context marker in `service.ts`: no caller can send one. */
export const COORDINATOR_STANDING_CONTEXT = Symbol("orkestrator.coordinatorStandingContext");

export function coordinatorStandingContext(input: object): CoordinatorStandingContext | undefined {
  return (input as { [COORDINATOR_STANDING_CONTEXT]?: CoordinatorStandingContext })[
    COORDINATOR_STANDING_CONTEXT
  ];
}

/** The block without its end, where the project's notes may have been put. */
function openBlock(context: string): string {
  return context.slice(0, context.lastIndexOf(COORDINATOR_CONTEXT_CLOSE_TAG)).trimEnd();
}

/** The prompt with its block saying `to` instead of `from`; unchanged when it holds no such block. */
export function withStandingNotice(
  prompt: string,
  standing: CoordinatorStandingContext | undefined,
  from: CoordinatorStandingNotice | null,
  to: CoordinatorStandingNotice | null,
): string {
  if (!standing) return prompt;
  const before = openBlock(standing.render(from));
  const at = prompt.indexOf(before);
  return at === -1
    ? prompt
    : prompt.slice(0, at) + openBlock(standing.render(to)) + prompt.slice(at + before.length);
}
