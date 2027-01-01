import { describe, expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { WindowAlert } from "@/stores/alertsStore";
import {
  countAttention,
  environmentsNeedingUser,
  isOutstanding,
  needsUserNow,
  rowsForFilter,
  rowsToVisitNext,
} from "./attention-list";

const self = "bk_self" as BackendId;
const leaf = "bk_leaf" as BackendId;
let next = 0;
function row(
  kind: "question" | "error" | "finished" | "account",
  environmentId: string,
  changes: Partial<WindowAlert> = {},
): WindowAlert {
  return {
    id: `row-${next++}`,
    nodeId: null,
    title: kind,
    subtitle: "",
    at: 1,
    read: false,
    active: true,
    removed: false,
    target:
      kind === "account"
        ? { kind, platform: "codex", accountId: environmentId }
        : { kind, projectId: "p", environmentId },
    ...changes,
  };
}

test("three environments on two machines are three, and one with two questions is one", () => {
  const rows = [
    row("question", "env-a"),
    row("question", "env-a"),
    row("error", "env-b"),
    // The same id on another machine is another environment.
    row("error", "env-a", { nodeId: leaf }),
    row("finished", "env-c"),
    row("account", "work"),
  ];
  expect(environmentsNeedingUser(rows, self)).toHaveLength(3);
  expect(countAttention(rows)).toEqual({
    "needs-you": 5,
    questions: 2,
    failures: 2,
    accounts: 1,
    automations: 0,
    finished: 1,
  });
});

test("a stopped coordinator is a failure of no environment", () => {
  const stopped = row("error", "project-1", {
    target: { kind: "coordinator", projectId: "project-1", stoppedAt: "2027-01-01T03:00:00.000Z" },
  });
  expect(countAttention([stopped])).toMatchObject({ "needs-you": 1, failures: 1 });
  expect(rowsForFilter([stopped], "failures")).toEqual([stopped]);
  expect(environmentsNeedingUser([stopped], self)).toEqual([]);
  expect(
    rowsToVisitNext([stopped], { nodeId: self, environmentId: "e", tabId: "t" }, self),
  ).toEqual([]);
});

test("a deletion that did not finish is a failure of no environment", () => {
  const unfinished = row("error", "env-gone", {
    target: { kind: "deletion", environmentId: "env-gone", failedAt: "2026-12-01T00:00:00.000Z" },
  });
  expect(countAttention([unfinished])).toMatchObject({ "needs-you": 1, failures: 1 });
  expect(rowsForFilter([unfinished], "failures")).toEqual([unfinished]);
  expect(environmentsNeedingUser([unfinished], self)).toEqual([]);
  expect(
    rowsToVisitNext([unfinished], { nodeId: self, environmentId: "e", tabId: "t" }, self),
  ).toEqual([]);
});

test("a window that reaches an environment as its own names it as another window does as a leaf's", () => {
  expect(environmentsNeedingUser([row("question", "env-a")], leaf)).toEqual(
    environmentsNeedingUser([row("question", "env-a", { nodeId: leaf })], self),
  );
});

test("a question counts until answered, a failure until read, and finished work never", () => {
  const read = { read: true };
  expect(needsUserNow(row("question", "e", read))).toBe(true);
  expect(needsUserNow(row("question", "e", { read: true, active: false }))).toBe(false);
  expect(needsUserNow(row("error", "e"))).toBe(true);
  expect(needsUserNow(row("error", "e", read))).toBe(false);
  expect(needsUserNow(row("finished", "e"))).toBe(false);
  expect(isOutstanding(row("finished", "e"))).toBe(true);
  expect(environmentsNeedingUser([row("finished", "e")], self)).toEqual([]);
});

test("a cleared row is listed and counted nowhere", () => {
  const rows = [
    row("error", "e", { removed: true, read: true }),
    row("finished", "e", { removed: true, read: true }),
  ];
  expect(rowsForFilter(rows, "needs-you")).toEqual([]);
  expect(rowsForFilter(rows, "finished")).toEqual([]);
  expect(Object.values(countAttention(rows)).every((count) => count === 0)).toBe(true);
  expect(environmentsNeedingUser(rows, self)).toEqual([]);
});

describe("rowsToVisitNext", () => {
  const origin = { nodeId: self, environmentId: "env-a", tabId: "here" };
  const at = (
    kind: "question" | "error" | "finished",
    environmentId: string,
    minute: number,
    target: Record<string, unknown> = { tabId: "t" },
    changes: Partial<WindowAlert> = {},
  ) => {
    const base = row(kind, environmentId, { at: minute, ...changes });
    return { ...base, target: { ...base.target, ...target } } as WindowAlert;
  };

  test("waiting comes before failed before finished, oldest first within each", () => {
    const rows = [
      at("finished", "env-f1", 1),
      at("question", "env-q2", 9),
      at("error", "env-e2", 8),
      at("question", "env-q1", 7, undefined, { nodeId: leaf }),
      at("error", "env-e1", 2),
      at("finished", "env-f2", 3),
    ];
    const order = rowsToVisitNext(rows, origin, self).map(
      ({ target }) => "environmentId" in target && target.environmentId,
    );
    expect(order).toEqual(["env-q1", "env-q2", "env-e1", "env-e2", "env-f1", "env-f2"]);
  });

  test("the tab being sent from is never picked, nor a row that would only open it", () => {
    const rows = [
      at("question", "env-a", 1, { tabId: "here" }),
      at("question", "env-a", 2, { tabId: "guess", provisional: true }),
      at("error", "env-a", 3, { tabId: undefined, cause: "environment" }),
      at("finished", "env-a", 4, { tabId: "here" }),
    ];
    expect(rowsToVisitNext(rows, origin, self)).toEqual([]);
    // The same ids on another machine are another tab, and so is a sibling tab.
    const others = [
      at("question", "env-a", 5, { tabId: "here" }, { nodeId: leaf }),
      at("question", "env-a", 6, { tabId: "sibling" }),
    ];
    expect(rowsToVisitNext([...rows, ...others], origin, self)).toEqual(others);
    // Sent from the other machine's tab, its own row is the one left out.
    expect(rowsToVisitNext(others, { ...origin, nodeId: leaf }, self)).toEqual([others[1]!]);
  });

  test("a row that leads to no tab is left out on every machine, but an agent's wait is kept", () => {
    const tabless = [
      at("question", "env-setup", 1, { tabId: undefined, request: "setup" }),
      at("question", "env-setup", 1, { tabId: undefined, request: "setup" }, { nodeId: leaf }),
      at("error", "env-broken", 2, { tabId: undefined, cause: "environment" }),
      at("error", "env-kept", 3, { tabId: undefined, cause: "deletion" }),
      at("finished", "env-done", 4, { tabId: undefined }),
    ];
    expect(rowsToVisitNext(tabless, origin, self)).toEqual([]);
    const reachable = [
      // The owner names the tab of an agent's wait a moment later.
      at("question", "env-wait", 5, { tabId: undefined, provisional: true }),
      at("question", "env-card", 6, { tabId: "t", request: "card" }),
      at("finished", "env-late", 9),
    ];
    expect(rowsToVisitNext([...tabless, ...reachable], origin, self)).toEqual(reachable);
  });

  test("what was dealt with, accounts and automation notices are not destinations", () => {
    const rows = [
      row("account", "work"),
      // It opens in a dialog, even when it names an environment.
      row("account", "notice", {
        target: {
          kind: "automation",
          scheduleId: "s",
          noticeId: "n",
          notice: "result",
          projectId: "p",
          environmentId: "env-b",
        },
      }),
      at("question", "env-b", 1, undefined, { active: false, read: true }),
      at("error", "env-c", 1, undefined, { read: true }),
      at("finished", "env-d", 1, undefined, { read: true }),
      at("error", "env-e", 1, undefined, { removed: true, read: true }),
    ];
    expect(rowsToVisitNext(rows, origin, self)).toEqual([]);
    // Opening a question does not answer it.
    expect(
      rowsToVisitNext([at("question", "env-b", 1, undefined, { read: true })], origin, self),
    ).toHaveLength(1);
  });
});
