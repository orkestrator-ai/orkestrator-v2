import { expect, test } from "bun:test";
import { environmentAttentionItems, failureSource, newestFailuresFirst } from "./attention-list.js";
import type { BackendId } from "./federation.js";
import { toNodeEnvironmentSummary } from "./node-summaries.js";

const at = "2026-12-22T10:00:00Z";
function items(changes: Record<string, unknown>) {
  const summary = toNodeEnvironmentSummary("bk_test" as BackendId, {
    id: "e",
    projectId: "p",
    status: "running",
    ...changes,
  });
  return environmentAttentionItems(summary!);
}
const unread = (...entries: [tab: string, reason: string][]) => ({
  hasUnreadWork: true,
  unreadReason: entries[0]?.[1],
  unreadSessionEntries: entries.map(([tab, reason]) => ({
    sessionKey: `env-e:${tab}`,
    reason,
    activityAt: at,
  })),
});

test("an environment with nothing to say has no items", () => {
  expect(items({})).toEqual({
    problem: null,
    failedTurns: [],
    failedTurnsSettled: false,
    waiting: false,
    requests: [],
    finished: [],
  });
});

test("each tab is a failure or finished work, never both, and a question is a wait", () => {
  expect(
    items({
      ...unread(["a", "agent_failed"], ["b", "agent_finished"], ["c", "agent_question"]),
      agentActivityState: "waiting",
    }),
  ).toEqual({
    problem: null,
    failedTurns: [{ tabId: "a", at }],
    failedTurnsSettled: false,
    waiting: true,
    requests: [],
    finished: [{ tabId: "b", at }],
  });
});

test("work no tab owns is still listed, a failure by the time its owner recorded", () => {
  expect(
    items({
      hasUnreadWork: true,
      unreadReason: "agent_failed",
      unreadEnvironmentReason: "agent_failed",
      unreadEnvironmentFailureAt: at,
    }).failedTurns,
  ).toEqual([{ at }]);
  expect(items({ hasUnreadWork: true, unreadReason: "terminal_finished" }).finished).toEqual([{}]);
  // The environment's own reason covers its tabs, not a further finish.
  expect(items(unread(["a", "agent_finished"])).finished).toEqual([{ tabId: "a", at }]);
});

test("a build's failure says so, and the newest failure is told first", () => {
  const later = "2026-12-22T11:00:00Z";
  const { failedTurns } = items({
    ...unread(["a", "agent_failed"]),
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: later,
    unreadEnvironmentFailureSource: "build-pipeline",
  });
  expect(failedTurns).toEqual([
    { tabId: "a", at },
    { at: later, source: "build-pipeline" },
  ]);
  expect(newestFailuresFirst([{}, ...failedTurns]).map(failureSource)).toEqual([
    "build-pipeline",
    "agent",
    "unknown",
  ]);
});

test("work no tab owns stands beside the tabs' own, whatever reason the badge shows", () => {
  const later = "2026-12-22T11:00:00Z";
  const failure = {
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: later,
  };
  // A sibling's failure does not stand for it, and a question does not outrank it away.
  expect(items({ ...unread(["a", "agent_failed"]), ...failure }).failedTurns).toEqual([
    { tabId: "a", at },
    { at: later },
  ]);
  expect(items({ ...unread(["a", "agent_question"]), ...failure }).failedTurns).toEqual([
    { at: later },
  ]);
  expect(
    items({
      ...unread(["a", "agent_finished"]),
      unreadEnvironmentReason: "terminal_finished",
      unreadEnvironmentFinishedAt: later,
    }).finished,
  ).toEqual([{ tabId: "a", at }, { at: later }]);
});

test("a request stays until it is answered, and setup held for approval is not a failure", () => {
  const request = (kind: string) => ({ id: kind, kind, tabId: "a", since: at });
  const pendingUserRequests = [request("credential"), request("card"), request("shell")];
  expect(items({ pendingUserRequests })).toMatchObject({
    waiting: false,
    requests: pendingUserRequests,
  });
  // A shell prompt's process ended with the environment.
  expect(
    items({ pendingUserRequests, status: "stopped" }).requests.map(({ kind }) => kind),
  ).toEqual(["credential", "card"]);
  // Read or not, it needs the user until the owner says it is approved.
  const held = {
    setupPhase: "failed",
    setupApprovalRequired: true,
    setupCompletedAt: at,
    lifecycleError: "Setup commands need approval",
    hasUnreadWork: false,
  };
  expect(items(held)).toMatchObject({
    problem: null,
    requests: [{ kind: "setup-approval", since: at }],
  });
  expect(items({ ...held, setupApprovalRequired: false })).toMatchObject({
    problem: "environment",
    requests: [],
  });
});

test("a stop settles a failed turn and ends a wait, and the environment's own error stands", () => {
  const stopped = items({
    ...unread(["a", "agent_failed"]),
    agentActivityState: "waiting",
    status: "error",
  });
  expect(stopped).toMatchObject({
    problem: "environment",
    failedTurnsSettled: true,
    waiting: false,
  });
});

test("an environment being deleted asks for nothing until the deletion fails", () => {
  const facts = {
    status: "running" as const,
    activity: "waiting" as const,
    deleting: true,
    deleteFailure: null,
    alertTabs: [{ tabId: "a", reason: "agent_failed" as const }],
    finishedTabs: [{ tabId: "b" }],
  };
  expect(environmentAttentionItems(facts)).toMatchObject({
    problem: null,
    failedTurns: [],
    waiting: false,
    finished: [],
  });
  expect(environmentAttentionItems({ ...facts, deleteFailure: "failed" })).toMatchObject({
    problem: "deletion",
    failedTurns: [],
    finished: [],
  });
});
