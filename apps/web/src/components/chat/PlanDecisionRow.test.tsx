import { afterEach, expect, test } from "bun:test";
import { cleanup, render, screen } from "@testing-library/react";
import type { PlanDecision } from "@orkestrator/protocol/worker-plans";
import { withPlanDecisionRows } from "@/lib/chat/plan-decision-rows";
import { NativeMessage } from "./NativeMessage";

afterEach(cleanup);

const at = "2026-12-23T10:15:00.000Z";

function show(extra: Partial<PlanDecision> = {}) {
  const [message] = withPlanDecisionRows(
    [],
    [{ planId: "a".repeat(64), decision: "accepted", by: "coordinator", at, ...extra }],
  );
  return render(<NativeMessage message={message!} />);
}

test("the tab says the coordinator accepted the plan, and when", () => {
  const { container } = show();
  expect(screen.getByText("The coordinator accepted this plan")).toBeTruthy();
  const time = container.querySelector("time")!;
  expect(time.getAttribute("datetime")).toBe(at);
  expect(time.textContent).not.toBe("");
});

test("an answer that may not have arrived is not shown as accepted", () => {
  show({ unconfirmed: true });
  expect(screen.queryByText("The coordinator accepted this plan") === null).toBe(true);
  expect(screen.getByText(/not confirmed/)).toBeTruthy();
});
