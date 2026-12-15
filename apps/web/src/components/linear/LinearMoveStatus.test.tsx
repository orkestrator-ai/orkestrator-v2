import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import type { LinearIssueListItem } from "@/types/linear";
import { LinearMoveStatus } from "./LinearMoveStatus";

/** The board's banner for a backend-owned Linear move (`start_linear_move`). */

afterEach(cleanup);

function move(fields: Partial<MoveSnapshot>): MoveSnapshot {
  return {
    operationId: "op",
    installationId: "node",
    requestId: "request",
    revision: 3,
    state: "running",
    stage: "moving",
    actions: ["refresh"],
    issues: [],
    ...fields,
  };
}
const card = (id: string, identifier: string): LinearIssueListItem => ({
  id,
  identifier,
  title: identifier,
  status: "Todo",
  updatedAt: "original",
});
const issues = [card("a", "ENG-1"), card("b", "ENG-2"), card("c", "ENG-3")];

test("a running move shows its progress without outcomes or a retry", () => {
  render(
    <LinearMoveStatus
      move={move({
        issues: [
          { issueId: "a", outcome: "moved" },
          { issueId: "b", outcome: "writing" },
          { issueId: "c", outcome: "pending" },
        ],
      })}
      issues={issues}
      onRetry={() => undefined}
    />,
  );
  expect(screen.getByRole("status").textContent).toContain("Moving issues · 1 of 3 moved");
  expect(screen.queryByText(/Unconfirmed|Failed|Changed in Linear/) === null).toBe(true);
  expect(screen.queryByRole("button") === null).toBe(true);
});

test("an incomplete move lists each unresolved card by identifier and offers a retry", () => {
  const onRetry = mock(() => undefined);
  render(
    <LinearMoveStatus
      move={move({
        state: "unknown",
        stage: "unknown",
        actions: ["retry", "review"],
        issues: [
          { issueId: "a", outcome: "moved" },
          { issueId: "b", outcome: "unknown" },
          { issueId: "c", outcome: "failed" },
          { issueId: "gone", outcome: "changed" },
        ],
      })}
      issues={issues}
      onRetry={onRetry}
    />,
  );
  expect(screen.getByText("Move incomplete · 1 of 4 moved")).toBeTruthy();
  expect(screen.getByText("Unconfirmed · ENG-2")).toBeTruthy();
  expect(screen.getByText("Failed · ENG-3")).toBeTruthy();
  // A card no longer on the board is named by its id.
  expect(screen.getByText("Changed in Linear · gone")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Check and retry" }));
  expect(onRetry).toHaveBeenCalledTimes(1);
});

test("a move that can only be reviewed offers no retry, and a finished one shows nothing", () => {
  const failed = move({
    state: "failed",
    stage: "failed",
    actions: ["review"],
    issues: [{ issueId: "a", outcome: "failed" }],
  });
  const { rerender } = render(
    <LinearMoveStatus move={failed} issues={issues} onRetry={() => undefined} />,
  );
  expect(screen.getByText("Failed · ENG-1")).toBeTruthy();
  expect(screen.queryByRole("button") === null).toBe(true);
  rerender(
    <LinearMoveStatus
      move={{ ...failed, state: "succeeded", actions: [] }}
      issues={issues}
      onRetry={() => undefined}
    />,
  );
  expect(screen.queryByRole("status") === null).toBe(true);
});
