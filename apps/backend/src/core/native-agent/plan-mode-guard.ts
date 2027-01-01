import { turnPreventsPlanMode } from "@orkestrator/protocol/environment-interaction";
import type { PersistedNativeAgentSession } from "../storage/service.js";
import type { DispatchNativeAgentPromptInput, Environment } from "./service-shared.js";

type Turn = NonNullable<PersistedNativeAgentSession["lastDispatchedTurn"]>;

/**
 * The prompt with the plan mode guard it must carry, decided once for every
 * path a prompt can take. It is set before the dispatch is journaled, so a
 * parked retry, the turn's record and every resend keep the same answer.
 *
 * Only a Build turn in an environment is decided here. A coordinator's own
 * conversation has no environment, and keeps the policy it was given.
 */
export function withPlanModeGuard(
  input: DispatchNativeAgentPromptInput,
  context: {
    environment: Pick<Environment, "interactionMode"> | null | undefined;
    lastTurn: Turn | undefined;
    /** A person pressed Retry on a failed turn: it stays the turn it was. */
    failureRetry: boolean;
    /** The provider command this prompt runs, when it runs one. */
    commandName: string | undefined;
  },
): DispatchNativeAgentPromptInput {
  const { environment } = context;
  if (!environment || input.mode === "plan" || input.preventPlanMode) return input;
  // A sender that runs `/plan` asked for a plan by name. A Task refuses it still.
  const asksForPlan = /^\/?plan$/i.test(context.commandName ?? "");
  const inherited = context.failureRetry && context.lastTurn?.preventPlanMode === true;
  const byPerson =
    input.userInteraction === true ||
    input.queuedByPerson === true ||
    context.failureRetry ||
    asksForPlan;
  return inherited ||
    turnPreventsPlanMode({ interactionMode: environment.interactionMode, byPerson })
    ? { ...input, preventPlanMode: true }
    : input;
}

/**
 * What a turn Orkestrator sends by itself takes from the turn it continues:
 * after a usage limit, a sign-in or a provider failure. A person's turn stays
 * theirs and may plan; anyone else's keeps its guard.
 */
export function continuedTurnFields(
  turn: Pick<Turn, "preventPlanMode" | "userInteraction"> | undefined,
): Pick<DispatchNativeAgentPromptInput, "preventPlanMode" | "queuedByPerson"> {
  return {
    ...(turn?.preventPlanMode ? { preventPlanMode: true } : {}),
    ...(turn?.userInteraction ? { queuedByPerson: true } : {}),
  };
}
