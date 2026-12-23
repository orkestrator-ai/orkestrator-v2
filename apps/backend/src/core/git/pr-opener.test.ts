import { describe, expect, test } from "bun:test";
import type { PersistedNativeAgentSession } from "../models.js";
import { nextPrSighting, pullRequestOpenerTab } from "./pr-opener.js";

const session = (
  tab: string,
  more: Partial<PersistedNativeAgentSession> = {},
): PersistedNativeAgentSession =>
  ({
    environmentId: "e1",
    logicalSessionKey: `env-e1:${tab}`,
    dispatchedRequestIds: ["r1"],
    updatedAt: "2026-12-23T10:00:00.000Z",
    ...more,
  }) as PersistedNativeAgentSession;

describe("pullRequestOpenerTab", () => {
  test("is the only tab that ever worked there", () => {
    const sessions = [
      session("a"),
      session("new", { dispatchedRequestIds: [] }),
      session("lead", { owner: { kind: "coordinator", projectId: "p", coordinatorId: "c" } }),
      session("else", { environmentId: "e2", logicalSessionKey: "env-e2:else" }),
    ];
    expect(pullRequestOpenerTab(sessions, "e1")).toBe("a");
    expect(pullRequestOpenerTab([], "e1")).toBeNull();
  });

  test("is the only one that worked since the check that did not see it", () => {
    const [before, since, after] = ["10:00", "10:05", "10:06"].map(
      (time) => `2026-12-23T${time}:00.000Z`,
    ) as [string, string, string];
    const opener = session("opener", { updatedAt: after });
    const older = session("older", { updatedAt: before });
    expect(pullRequestOpenerTab([older, opener], "e1", since)).toBe("opener");
    // Several could have, or nobody looked before: no guess.
    expect(pullRequestOpenerTab([older, opener], "e1")).toBeNull();
    expect(
      pullRequestOpenerTab([session("b", { updatedAt: after }), opener], "e1", since),
    ).toBeNull();
    // A turn that began earlier and still runs could have opened it too.
    const running = {
      ...older,
      activityTurn: { providerSessionId: "s", state: "active" as const },
    };
    expect(pullRequestOpenerTab([running, opener], "e1", since)).toBeNull();
    expect(pullRequestOpenerTab([older, { ...older }], "e1", since)).toBeNull();
  });

  test("names a workflow's worker by its mailbox address", () => {
    expect(pullRequestOpenerTab([session("", { logicalSessionKey: "build:b1:pr" })], "e1")).toBe(
      "pipeline-worker:build:b1:pr",
    );
  });
});

test("nextPrSighting keeps when something else was last seen", () => {
  const first = nextPrSighting(null, null, "1");
  expect(first).toEqual({ url: null, at: "1", since: null });
  const second = nextPrSighting(nextPrSighting(first, null, "2"), "x", "3");
  expect(second).toEqual({ url: "x", at: "3", since: "2" });
  expect(nextPrSighting(second, "x", "4")).toEqual({ url: "x", at: "4", since: "2" });
});
