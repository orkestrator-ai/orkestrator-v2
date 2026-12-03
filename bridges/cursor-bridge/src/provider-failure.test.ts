/**
 * What a failed turn reports when `@cursor/sdk` (1.5.3) gave structured facts:
 * a 429's quota window (`RateLimitError.rateLimit`) and, on any SDK error,
 * `retryAfterMs`. Driven with the SDK's own error classes.
 */
import { describe, expect, test } from "bun:test";
import { CursorSdkError, NetworkError, RateLimitError } from "@cursor/sdk";
import { MAX_PROVIDER_RETRY_AFTER_MS } from "@orkestrator/protocol/provider-failures";
import { newSessionState } from "./agent-session.js";
import { followRun, type FollowableRun } from "./prompt.js";
import { publicContextUsage, publicStatus } from "./public.js";
import {
  CURSOR_RATE_LIMIT_LABEL,
  cursorErrorFacts,
  publicRateLimits,
  recordTurnFailure,
} from "./provider-failure.js";
import type { SessionState } from "./state.js";

function runningSession(): SessionState {
  const state = newSessionState();
  state.status = "running";
  state.promptSequence = 1;
  state.currentTurnOutput = null;
  return state;
}

function rejectingRun(error: unknown): FollowableRun {
  return {
    async *stream() {},
    cancel: async () => undefined,
    wait: () => Promise.reject(error),
  };
}

function finishedRun(): FollowableRun {
  return {
    async *stream() {},
    cancel: async () => undefined,
    wait: async () => ({ status: "finished", result: "done" }),
  };
}

const resetSeconds = Math.floor(Date.now() / 1000) + 600;

describe("a rate-limited turn", () => {
  test.each(["reject", "terminal"] as const)(
    "preserves quota and retry details on a %s failure",
    async (kind) => {
      const state = runningSession();
      const error = new RateLimitError("Too many requests", {
        rateLimit: { limit: 200, remaining: 0, reset: resetSeconds },
        retryAfterMs: 30_000,
      });

      const run =
        kind === "terminal"
          ? { ...finishedRun(), wait: async () => ({ status: "error", error }) }
          : rejectingRun(error);
      await followRun(state, run, state.promptSequence, {
        prompt: "x",
        images: [],
        requestId: "req-1",
      });

      const resetsAt = new Date(resetSeconds * 1000).toISOString();
      expect(state.status).toBe("error");
      expect(publicStatus(state)).toMatchObject({
        failureReason: "rate-limit",
        failedTurn: { id: "req-1", resetsAt, retryAfterMs: 30_000 },
        rateLimits: [
          {
            label: CURSOR_RATE_LIMIT_LABEL,
            usedPercent: 100,
            resetsAt,
            limit: 200,
            remaining: 0,
            retryAfterMs: 30_000,
          },
        ],
      });
      // Kept beside the failure for the capacity backoff (to-do 1010).
      expect(state.turnFailure).toMatchObject({ reason: "rate-limit", retryAfterMs: 30_000 });

      // The usage route carries the same window once usage exists.
      state.usage = { turn: { inputTokens: 1 }, updatedAt: new Date().toISOString() };
      expect(publicContextUsage(state)?.rateLimits).toEqual([
        expect.objectContaining({ label: CURSOR_RATE_LIMIT_LABEL, limit: 200 }),
      ]);
    },
  );

  test("is read through the SDK's wrapping", () => {
    const wrapped = new CursorSdkError("agent.send failed", {
      cause: new RateLimitError("Too many requests", {
        rateLimit: { limit: 10, remaining: 4 },
      }),
    });
    expect(cursorErrorFacts(wrapped)).toEqual({
      reason: "rate-limit",
      rateLimit: { limit: 10, remaining: 4 },
    });
  });

  test("a finished turn clears the exhausted window", async () => {
    const state = runningSession();
    recordTurnFailure(
      state,
      new RateLimitError("slow down", { rateLimit: { limit: 5, remaining: 0 } }),
      "slow down",
      "t1",
    );
    expect(publicRateLimits(state)).toHaveLength(1);
    await followRun(state, finishedRun(), state.promptSequence, { prompt: "x", images: [] });
    expect(publicRateLimits(state)).toBeUndefined();
    expect(publicStatus(state)).not.toHaveProperty("failureReason");
  });
});

describe("other failures", () => {
  test("keep retryAfterMs from any SDK error without naming a reason", async () => {
    const state = runningSession();
    await followRun(
      state,
      rejectingRun(new NetworkError("upstream unavailable", { retryAfterMs: 5_000 })),
      state.promptSequence,
      { prompt: "x", images: [] },
    );
    expect(state.turnFailure).toMatchObject({ retryAfterMs: 5_000 });
    expect(state.turnFailure).not.toHaveProperty("reason");
    expect(publicStatus(state)).not.toHaveProperty("failureReason");
    expect(publicStatus(state)).toMatchObject({ failedTurn: { retryAfterMs: 5_000 } });
  });

  test("an unclassified failure never inherits an earlier reason", async () => {
    const state = runningSession();
    await followRun(
      state,
      rejectingRun(new RateLimitError("Too many requests")),
      state.promptSequence,
      { prompt: "x", images: [] },
    );
    expect(publicStatus(state)).toMatchObject({ failureReason: "rate-limit" });

    // The same error text set by some other path is not this record's failure.
    state.error = "The state file could not be written";
    expect(publicStatus(state)).not.toHaveProperty("failureReason");

    state.status = "running";
    state.promptSequence += 1;
    await followRun(state, rejectingRun(new Error("something else")), state.promptSequence, {
      prompt: "y",
      images: [],
    });
    expect(publicStatus(state)).not.toHaveProperty("failureReason");
  });

  test("a retry hint is held to the shared day bound and an implausible reset is dropped", () => {
    expect(
      cursorErrorFacts(
        new RateLimitError("x", {
          retryAfterMs: 3 * 24 * 60 * 60 * 1000,
          rateLimit: { reset: 12 },
        }),
      ),
    ).toEqual({
      reason: "rate-limit",
      retryAfterMs: MAX_PROVIDER_RETRY_AFTER_MS,
      rateLimit: { reset: 12 },
    });
    expect(cursorErrorFacts(new NetworkError("x", { retryAfterMs: -5 }))).toEqual({});
    const state = newSessionState();
    recordTurnFailure(state, new RateLimitError("x", { rateLimit: { reset: 12 } }), "x", "t");
    expect(state.turnFailure?.resetsAt).toBeUndefined();
  });
});
