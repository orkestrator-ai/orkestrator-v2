import { describe, expect, mock, test } from "bun:test";
import type { UsageLimitStopVerdict } from "@orkestrator/protocol/agent-account-auto-switch";
import type { ReviewerRecord } from "@orkestrator/protocol/review-fanout";
import { ProviderSessionFailedError } from "../agent-provider-contract.js";
import type { BuildPipelineProvider } from "../build-pipeline/provider.js";
import { MultiReviewProgressTracker } from "./progress.js";
import { ReviewFanoutRunner, type ReviewFanoutHost } from "./fanout.js";
import { reportFor } from "../build-pipeline/review-fanout-test-support.js";

const LIMIT = "You've hit your usage limit.";

/** A sent reviewer, on a shared branch runner, whose turn ended on a limit error. */
function harness(
  verdict: UsageLimitStopVerdict,
  overrides: Partial<ReviewerRecord> = {},
  options: { pendingIdle?: boolean; queuedMail?: boolean } = {},
) {
  const reviewer: ReviewerRecord = {
    id: "reviewer-1",
    agent: "codex",
    model: "default",
    status: "running",
    sessionKey: "review-session-key",
    providerSessionId: "review-session",
    requestId: "review-request",
    dispatchState: "sent",
    resultTransport: "structured-output-v1",
    ...overrides,
  };
  const bridge = {
    // A replacement bridge after a sibling's resend reports idle, not the error.
    failed: options.pendingIdle !== true,
    accepted: new Set(["review-request"]),
    structured: null as unknown,
  };
  const usageLimitStop = mock(async () => verdict);
  const send = mock(async () => undefined);
  const provider = {
    usageLimitStop,
    ...(options.pendingIdle
      ? { hasPendingLimitStop: (requestId: string) => requestId === "review-request" }
      : {}),
    async status() {
      if (bridge.failed) throw new ProviderSessionFailedError("codex", LIMIT);
      return "idle";
    },
    async messages() {
      return [];
    },
    async structured() {
      return bridge.structured;
    },
    async abort() {},
    send,
    async dispatchStatus(_sessionId: string, requestId: string) {
      return bridge.accepted.has(requestId) ? "pending" : "unknown";
    },
  } as unknown as BuildPipelineProvider;
  const providerUnavailable = mock(async () => undefined);
  // Queued mail supersedes the old request, as the pipeline's mailbox does.
  const beforeResult = mock(async (record: ReviewerRecord) => {
    if (!options.queuedMail) return false;
    record.requestId = "mail-request";
    record.dispatchState = "prepared";
    record.continuationPrompt = "Queued instructions";
    return true;
  });
  const host: ReviewFanoutHost = {
    beforeResult,
    workflowId: "workflow-1",
    environmentId: "env-1",
    targetBranch: "main",
    label: "test review",
    sessionKeyFor: () => "review-session-key",
    sessionLabelFor: () => "Reviewer",
    provider: async () => provider,
    providerUnavailable,
    executionPolicy: async () => {
      throw new Error("not dispatched here");
    },
    async save() {},
    async assertFence() {},
    async resolveUnattendedInteractions() {
      return 0;
    },
    async abandonSession() {},
    progress: new MultiReviewProgressTracker(),
  };
  return {
    reviewer,
    runner: new ReviewFanoutRunner(host),
    bridge,
    usageLimitStop,
    providerUnavailable,
    beforeResult,
    send,
  };
}

const SUBMITTED = {
  ok: true,
  provider: "codex",
  requestId: "review-request",
  value: reportFor("Submitted before the limit"),
};

// A Multi Review's and a build pipeline's reviewers both run on this runner, as
// a graph run's agent nodes do through their own host.
describe("a reviewer the weekly limit stopped", () => {
  test("continues in the same session under a new request, on a reconnected bridge", async () => {
    const { reviewer, runner, usageLimitStop, providerUnavailable } = harness("resend");
    await runner.advanceReviewers([reviewer]);
    expect(usageLimitStop).toHaveBeenCalledWith({
      session: { label: "Branch agent session" },
      environmentId: "env-1",
      requestId: "review-request",
      error: expect.stringContaining(LIMIT),
      resends: 0,
    });
    expect(reviewer).toMatchObject({
      status: "running",
      providerSessionId: "review-session",
      dispatchState: "prepared",
      usageLimitResends: 1,
    });
    expect(reviewer.requestId).not.toBe("review-request");
    expect(reviewer.error).toBeUndefined();
    expect(reviewer.continuationPrompt).toContain("weekly usage limit ran out");
    expect(reviewer.continuationPrompt).toContain("Do not start over");
    expect(providerUnavailable).toHaveBeenCalledTimes(1);
  });

  test("hands the count on, so the budget can end a chain of refusals", async () => {
    const { reviewer, runner, usageLimitStop } = harness("stop", { usageLimitResends: 3 });
    await runner.advanceReviewers([reviewer]);
    expect(usageLimitStop).toHaveBeenCalledWith(expect.objectContaining({ resends: 3 }));
    expect(reviewer.status).toBe("failed");
    expect(reviewer.error).toContain(LIMIT);
  });

  test("waits without failing or sending while the verdict is pending", async () => {
    const { reviewer, runner, providerUnavailable } = harness("wait");
    await runner.advanceReviewers([reviewer]);
    expect(reviewer).toMatchObject({
      status: "running",
      requestId: "review-request",
      dispatchState: "sent",
    });
    expect(reviewer.usageLimitResends).toBeUndefined();
    expect(providerUnavailable).not.toHaveBeenCalled();
  });

  test("fails as before when the verdict is to stay stopped", async () => {
    const { reviewer, runner } = harness("stop");
    await runner.advanceReviewers([reviewer]);
    expect(reviewer.status).toBe("failed");
    expect(reviewer.error).toContain(LIMIT);
    expect(reviewer.usageLimitResends).toBeUndefined();
  });

  test("keeps a result it already submitted rather than running the work again", async () => {
    const { reviewer, runner, bridge } = harness("resend");
    bridge.structured = {
      ok: true,
      provider: "codex",
      requestId: "review-request",
      value: reportFor("Survived the limit"),
    };
    await runner.advanceReviewers([reviewer]);
    expect(reviewer.status).toBe("completed");
    expect(reviewer.usageLimitResends).toBeUndefined();
    expect(reviewer.requestId).toBe("review-request");
  });

  test("a host that names no environment fails as before", async () => {
    const { reviewer, usageLimitStop } = harness("resend");
    const provider = {
      usageLimitStop,
      async status() {
        throw new ProviderSessionFailedError("codex", LIMIT);
      },
      async messages() {
        return [];
      },
      async structured() {
        return null;
      },
    } as unknown as BuildPipelineProvider;
    const runner = new ReviewFanoutRunner({
      workflowId: "workflow-1",
      targetBranch: "main",
      label: "test review",
      sessionKeyFor: () => "review-session-key",
      sessionLabelFor: () => "Reviewer",
      provider: async () => provider,
      executionPolicy: async () => {
        throw new Error("not dispatched here");
      },
      async save() {},
      async assertFence() {},
      async resolveUnattendedInteractions() {
        return 0;
      },
      async abandonSession() {},
      progress: new MultiReviewProgressTracker(),
    });
    await runner.advanceReviewers([reviewer]);
    expect(usageLimitStop).not.toHaveBeenCalled();
    expect(reviewer.status).toBe("failed");
  });
});

test("stop attribution uses current follow-up turn time instead of session start", async () => {
  const { reviewer, runner, usageLimitStop } = harness("stop", {
    startedAt: "2026-11-01T10:00:00Z",
    turnStartedAt: "2026-11-01T12:00:00Z",
  });
  await runner.advanceReviewers([reviewer]);
  expect(usageLimitStop).toHaveBeenCalledWith(
    expect.objectContaining({ turnStartedAt: "2026-11-01T12:00:00Z" }),
  );
});

// A sibling's resend replaced the shared bridge while this reviewer's own limit
// decision was waiting, so the replacement reports idle without the old error.
describe("a waiting reviewer whose bridge a sibling replaced", () => {
  test("asks again with the original request and no error", async () => {
    const { reviewer, runner, usageLimitStop } = harness("wait", {}, { pendingIdle: true });
    await runner.advanceReviewers([reviewer]);
    expect(usageLimitStop).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "review-request", error: undefined }),
    );
    // Still waiting: no reminder, no continuation, no failure.
    expect(reviewer).toMatchObject({
      status: "running",
      requestId: "review-request",
      dispatchState: "sent",
    });
    expect(reviewer.continuationPrompt).toBeUndefined();
  });

  test("keeps a report it submitted when the decision ends in stop", async () => {
    const { reviewer, runner, bridge, beforeResult, send, providerUnavailable } = harness(
      "stop",
      {},
      { pendingIdle: true, queuedMail: true },
    );
    bridge.structured = SUBMITTED;
    await runner.advanceReviewers([reviewer]);
    expect(reviewer.status).toBe("completed");
    expect(reviewer.requestId).toBe("review-request");
    expect(reviewer.error).toBeUndefined();
    // No account can run another turn, so queued mail does not supersede it.
    expect(beforeResult).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(providerUnavailable).not.toHaveBeenCalled();
  });

  test("fails without a report when the decision ends in stop", async () => {
    const { reviewer, runner, providerUnavailable } = harness("stop", {}, { pendingIdle: true });
    await runner.advanceReviewers([reviewer]);
    expect(reviewer.status).toBe("failed");
    expect(reviewer.error).toContain("session failed");
    // Not the missing-result reminder the idle path would otherwise send.
    expect(reviewer.continuationPrompt).toBeUndefined();
    expect(providerUnavailable).not.toHaveBeenCalled();
  });

  test("delivers queued mail before accepting a submitted report on resend", async () => {
    const { reviewer, runner, bridge, beforeResult, providerUnavailable } = harness(
      "resend",
      {},
      { pendingIdle: true, queuedMail: true },
    );
    bridge.structured = SUBMITTED;
    await runner.advanceReviewers([reviewer]);
    expect(beforeResult).toHaveBeenCalledTimes(1);
    expect(reviewer).toMatchObject({
      status: "running",
      requestId: "mail-request",
      continuationPrompt: "Queued instructions",
    });
    // One next turn: the mail, not also a usage-limit continuation.
    expect(reviewer.usageLimitResends).toBeUndefined();
    expect(providerUnavailable).not.toHaveBeenCalled();
  });

  test("accepts a submitted report on resend when no mail is queued", async () => {
    const { reviewer, runner, bridge, beforeResult } = harness("resend", {}, { pendingIdle: true });
    bridge.structured = SUBMITTED;
    await runner.advanceReviewers([reviewer]);
    expect(beforeResult).toHaveBeenCalledTimes(1);
    expect(reviewer.status).toBe("completed");
    expect(reviewer.requestId).toBe("review-request");
  });

  test("continues on the new account without a report, ahead of queued mail", async () => {
    const { reviewer, runner, beforeResult, providerUnavailable } = harness(
      "resend",
      {},
      { pendingIdle: true, queuedMail: true },
    );
    await runner.advanceReviewers([reviewer]);
    expect(beforeResult).not.toHaveBeenCalled();
    expect(reviewer).toMatchObject({ status: "running", usageLimitResends: 1 });
    expect(reviewer.continuationPrompt).toContain("weekly usage limit ran out");
    expect(providerUnavailable).toHaveBeenCalledTimes(1);
  });

  test("an idle reviewer with no pending decision takes the ordinary path", async () => {
    const { reviewer, runner, bridge, usageLimitStop } = harness("stop");
    bridge.failed = false;
    bridge.structured = SUBMITTED;
    await runner.advanceReviewers([reviewer]);
    expect(usageLimitStop).not.toHaveBeenCalled();
    expect(reviewer.status).toBe("completed");
  });
});
