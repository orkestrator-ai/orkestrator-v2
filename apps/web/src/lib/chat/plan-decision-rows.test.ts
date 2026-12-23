import { expect, test } from "bun:test";
import type { PlanDecision } from "@orkestrator/protocol/worker-plans";
import { isClientOnlyNativeMessage } from "./client-only-messages";
import type { NativeMessage } from "./native-message-types";
import { withPlanDecisionRows } from "./plan-decision-rows";

const row = (id: string, at: number): NativeMessage => ({
  id,
  role: "assistant",
  content: id,
  parts: [],
  createdAt: new Date(at).toISOString(),
});
const decision = (n: number, at: number, extra: Partial<PlanDecision> = {}): PlanDecision => ({
  planId: n.toString(16).padStart(64, "0"),
  decision: "accepted",
  by: "coordinator",
  at: new Date(at).toISOString(),
  ...extra,
});

test("each decision follows the plan it answers, by its clock", () => {
  const messages = [row("plan", 1_000), row("build", 3_000)];
  const rows = withPlanDecisionRows(messages, [
    decision(1, 2_000),
    decision(2, 4_000, { decision: "returned" }),
  ]);
  expect(rows.map((message) => message.content)).toEqual([
    "plan",
    "The coordinator accepted this plan",
    "build",
    "The coordinator sent this plan back with a comment",
  ]);
  expect(rows[1]).toMatchObject({ role: "system", createdAt: new Date(2_000).toISOString() });
  // Never sent to the agent or counted as its latest answer.
  expect(rows.map(isClientOnlyNativeMessage)).toEqual([false, true, false, true]);
});

test("a decision older than the loaded window waits for that history", () => {
  const messages = [row("late", 5_000)];
  expect(withPlanDecisionRows(messages, [decision(1, 1_000)], { canLoadEarlier: true })).toEqual(
    messages,
  );
  expect(withPlanDecisionRows(messages, [decision(1, 1_000)])).toHaveLength(2);
  expect(withPlanDecisionRows(messages, undefined)).toEqual(messages);
});
