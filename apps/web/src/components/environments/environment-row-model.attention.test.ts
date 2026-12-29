import { describe, expect, test } from "bun:test";
import type { AgentPendingInteractionSummary } from "@orkestrator/protocol/agent-registry";
import {
  environmentAttentionText,
  environmentRowModel,
  formatWaitingDuration,
  type EnvironmentRowFacts,
} from "./environment-row-model";

const NOW = Date.parse("2026-11-19T10:00:00Z");

function facts(overrides: Partial<EnvironmentRowFacts> = {}): EnvironmentRowFacts {
  return {
    environmentId: "env-1",
    name: "feature",
    projectHome: false,
    environmentType: "local",
    status: "running",
    deleting: false,
    deleteFailure: null,
    deletingSince: null,
    deletingStep: null,
    deletionRetryable: false,
    buildPipeline: false,
    prState: null,
    autoMerge: false,
    activity: "idle",
    running: true,
    live: true,
    busy: false,
    hasUnreadWork: false,
    unreadReason: null,
    failures: [],
    lastActivityAt: "2026-11-19T09:52:00Z",
    prMergeState: null,
    machine: null,
    writable: true,
    dockerAvailable: true,
    localCheckoutAvailable: true,
    ...overrides,
  };
}

const attention = (overrides: Partial<EnvironmentRowFacts>) =>
  environmentRowModel(facts(overrides)).attention;

const pending: AgentPendingInteractionSummary = {
  interactionId: "approval-1",
  kind: "command-approval",
  label: "Needs approval",
  detail: "Run bun install",
  since: Date.parse("2026-11-19T09:55:00Z"),
  count: 1,
};

describe("a row's attention line", () => {
  test("idle and seen, or working, shows no line", () => {
    expect(attention({})).toBeNull();
    expect(attention({ activity: "working" })).toBeNull();
    // What it finished earlier waits until it stops working again.
    expect(
      attention({ activity: "working", hasUnreadWork: true, unreadReason: "agent_finished" }),
    ).toBeNull();
  });

  test("a native tab can wait while its environment remains working", () => {
    const model = environmentRowModel(facts({ activity: "working", hasWaitingNativeTab: true }));
    expect(model.markerState).toBe("working");
    expect(model.attention).toMatchObject({ tone: "waiting", readsPending: true });
  });

  test("waiting says how long, and names the request once its machine reports it", () => {
    const waiting = attention({ activity: "waiting" })!;
    expect(waiting).toMatchObject({ tone: "waiting", readsPending: true });
    expect(environmentAttentionText(waiting, null, NOW)).toBe("Waiting for you · 8 min");
    expect(environmentAttentionText(waiting, pending, NOW)).toBe(
      "Needs approval: Run bun install · 5 min",
    );
    expect(
      environmentAttentionText(waiting, { ...pending, detail: undefined, count: 3 }, NOW),
    ).toBe("Needs approval · 5 min · 3 waiting");
    const question = attention({
      activity: "waiting",
      hasUnreadWork: true,
      unreadReason: "agent_question",
    })!;
    expect(environmentAttentionText(question, null, NOW)).toBe("Question for you · 8 min");
  });

  test("a waiting agent on a stopped or unreachable machine is not claimed to wait", () => {
    expect(attention({ activity: "waiting", running: false })).toBeNull();
    // Unread work is durable, so it still shows from the last observation.
    expect(
      attention({
        activity: "waiting",
        live: false,
        hasUnreadWork: true,
        unreadReason: "agent_waiting",
      }),
    ).toMatchObject({
      tone: "unread",
      text: "Stopped for input",
      readsPending: false,
      lastKnown: true,
    });
  });

  test("unread work says what finished", () => {
    const text = (unreadReason: EnvironmentRowFacts["unreadReason"]) =>
      attention({ hasUnreadWork: true, unreadReason });
    expect(text("agent_ready")).toMatchObject({
      tone: "unread",
      text: "Ready for input",
    });
    expect(text("agent_waiting")?.text).toBe("Stopped for input");
    expect(text("agent_failed")).toMatchObject({ tone: "failed", text: "Failed" });
    expect(text("agent_question")?.text).toBe("Asked a question");
    expect(text("setup_approval")).toMatchObject({
      tone: "setup",
      text: "Setup needs your approval",
    });
    expect(text("marked_unread")?.text).toBe("Marked unread");
    expect(text(null)?.text).toBe("New activity");
    // Pending detail never replaces unread wording.
    expect(environmentAttentionText(text("agent_ready")!, pending, NOW)).toBe("Ready for input");
  });

  const at = "2026-11-19T09:40:00Z";
  const later = "2026-11-19T09:50:00Z";
  const failed = (overrides: Partial<EnvironmentRowFacts> = {}) =>
    environmentRowModel(
      facts({
        hasUnreadWork: true,
        unreadReason: "agent_failed",
        failures: [{ tabId: "one", at }],
        ...overrides,
      }),
    );

  test("a failure says whose it is, and why once a reason is stored", () => {
    const text = (...failures: EnvironmentRowFacts["failures"]) =>
      failed({ failures }).attention?.text;
    expect(text({ tabId: "one", at })).toBe("Agent failed");
    expect(text({ at, source: "build-pipeline" })).toBe("Build failed");
    expect(text({ at })).toBe("Failed");
    // The newest one is the line's, and a time beats none.
    expect(text({ tabId: "one", at }, { at: later, source: "build-pipeline" })).toBe(
      "Build failed",
    );
    expect(text({ tabId: "one", at, reason: "usage-limit" })).toBe(
      "Agent failed: usage limit reached",
    );
    expect(text({ at, source: "build-pipeline", reason: "step-review" })).toBe(
      "Build failed in the Review step",
    );
  });

  test("work an update or restart cut off is interrupted, not failed", () => {
    const cutOff = { tabId: "one", at, reason: "interrupted-update" } as const;
    const row = failed({ failures: [cutOff] });
    expect(row.attention).toMatchObject({
      tone: "interrupted",
      text: "Interrupted by an app update",
    });
    expect(row.bellLabel).toBe("Interrupted by an app update");
    // It opens like a failure, so the tab can be continued.
    expect(row.opening?.type).toBe("failure");
    // A real failure since then is the row's news.
    expect(failed({ failures: [cutOff, { tabId: "two", at: later }] }).attention).toMatchObject({
      tone: "failed",
      text: "Agent failed",
    });
  });

  test("the bell announces a failure as one, also while the row shows something else", () => {
    expect(failed().bellLabel).toBe("Agent failed");
    expect(failed({ activity: "working" })).toMatchObject({
      attention: null,
      bellLabel: "Agent failed",
    });
    expect(
      environmentRowModel(facts({ hasUnreadWork: true, unreadReason: "agent_finished" })).bellLabel,
    ).toBe("New completed activity");
    expect(environmentRowModel(facts()).bellLabel).toBeNull();
  });

  test("an unreachable machine's failure is its last known one, and opens nothing by itself", () => {
    const model = failed({ live: false, writable: false });
    expect(environmentAttentionText(model.attention!, null, NOW)).toBe("Agent failed · last known");
    expect(model).toMatchObject({
      bellLabel: "Agent failed, last known",
      opening: null,
      menu: { markReadDisabled: true },
    });
  });

  test("a click opens the failures, or the finished result, but a question comes first", () => {
    const failures = [{ tabId: "one", at }];
    // With what the row had seen by then, for a review's failure it cannot name.
    const opening = { type: "failure" as const, failures, seenAt: "2026-11-19T09:52:00Z" };
    expect(failed().opening).toEqual(opening);
    expect(failed({ activity: "working" }).opening).toEqual(opening);
    const asked = failed({ activity: "waiting", unreadReason: "agent_question" });
    expect(asked.attention?.text).toBe("Question for you");
    expect(asked).toMatchObject({ opening: null, bellLabel: "Agent failed" });
    expect(failed({ deleting: true }).opening).toBeNull();
    const finished = { hasUnreadWork: true, unreadReason: "agent_finished" } as const;
    expect(environmentRowModel(facts(finished)).opening).toEqual({ type: "unread-result" });
    expect(environmentRowModel(facts()).opening).toBeNull();
  });

  test("a plain unread finish draws no line: the bell beside the name marks it", () => {
    for (const unreadReason of ["agent_finished", "terminal_finished"] as const) {
      expect(attention({ hasUnreadWork: true, unreadReason })).toBeNull();
      // Stopped, or seen from an unreachable machine, it is still only the bell.
      expect(attention({ hasUnreadWork: true, unreadReason, running: false })).toBeNull();
      expect(attention({ hasUnreadWork: true, unreadReason, live: false })).toBeNull();
    }
    // Waiting on the user still says so, whatever finished before.
    expect(
      attention({ activity: "waiting", hasUnreadWork: true, unreadReason: "agent_finished" }),
    ).toMatchObject({ tone: "waiting", text: "Waiting for you" });
  });

  test("a row being deleted, or whose delete failed, shows no line", () => {
    expect(attention({ activity: "waiting", deleting: true })).toBeNull();
    expect(attention({ hasUnreadWork: true, deleteFailure: "x" })).toBeNull();
  });

  test("waiting durations", () => {
    expect(formatWaitingDuration(NOW - 10_000, NOW)).toBe("just now");
    expect(formatWaitingDuration(NOW - 8 * 60_000, NOW)).toBe("8 min");
    expect(formatWaitingDuration(NOW - 3 * 3_600_000, NOW)).toBe("3 h");
    expect(formatWaitingDuration(NOW - 2 * 86_400_000, NOW)).toBe("2 d");
    // Another machine's clock may run ahead.
    expect(formatWaitingDuration(NOW + 60_000, NOW)).toBe("just now");
    expect(formatWaitingDuration(Number.NaN, NOW)).toBeNull();
  });
});
