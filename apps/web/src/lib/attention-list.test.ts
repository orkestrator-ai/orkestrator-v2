import { expect, test } from "bun:test";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { WindowAlert } from "@/stores/alertsStore";
import {
  countAttention,
  environmentsNeedingUser,
  isOutstanding,
  needsUserNow,
  rowsForFilter,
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
