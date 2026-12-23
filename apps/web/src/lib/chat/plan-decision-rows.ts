import {
  describePlanDecision,
  planDecisions,
  type PlanDecision,
} from "@orkestrator/protocol/worker-plans";
import { PLAN_DECISION_MESSAGE_PREFIX } from "./client-only-messages";
import type { NativeMessage } from "./native-message-types";
import { withRowsByClock } from "./rows-by-clock";

function planDecisionRow(decision: PlanDecision): NativeMessage {
  const content = describePlanDecision(decision);
  return {
    id: `${PLAN_DECISION_MESSAGE_PREFIX}${decision.planId}`,
    role: "system",
    content,
    parts: [{ type: "text", content }],
    createdAt: decision.at,
    planDecision: decision,
  };
}

/**
 * The transcript with a row for each plan the coordinator accepted or sent
 * back, after the plan it answers: no person clicked anything, so the
 * conversation has to say who started the work, and when.
 */
export function withPlanDecisionRows(
  messages: readonly NativeMessage[],
  decisions: unknown,
  options: { canLoadEarlier?: boolean } = {},
): NativeMessage[] {
  return withRowsByClock(messages, planDecisions(decisions).map(planDecisionRow), options);
}
