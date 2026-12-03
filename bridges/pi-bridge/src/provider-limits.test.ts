import { describe, expect, test } from "bun:test";
import { newSessionState } from "./agent-session.js";
import {
  MAX_RETRY_AFTER_MS,
  rateLimitWindowsFromHeaders,
  recordProviderResponse,
  retryAfterMsFromHeaders,
} from "./provider-limits.js";

const NOW = Date.parse("2026-12-03T12:00:00Z");

describe("retry-after", () => {
  test("reads milliseconds, seconds and an HTTP date, bounded to a day", () => {
    expect(retryAfterMsFromHeaders({ "retry-after-ms": "1500" }, NOW)).toBe(1_500);
    expect(retryAfterMsFromHeaders({ "Retry-After": "20" }, NOW)).toBe(20_000);
    expect(retryAfterMsFromHeaders({ "retry-after": "Thu, 03 Dec 2026 12:01:00 GMT" }, NOW)).toBe(
      60_000,
    );
    expect(retryAfterMsFromHeaders({ "retry-after": "999999999" }, NOW)).toBe(MAX_RETRY_AFTER_MS);
    expect(retryAfterMsFromHeaders({ "retry-after": "soon" }, NOW)).toBeUndefined();
    expect(retryAfterMsFromHeaders({ "retry-after": "-5" }, NOW)).toBeUndefined();
    expect(retryAfterMsFromHeaders(undefined, NOW)).toBeUndefined();
  });
});

describe("rate-limit windows", () => {
  test("OpenAI-style requests and tokens, with Go-duration resets", () => {
    const windows = rateLimitWindowsFromHeaders(
      {
        "x-ratelimit-limit-requests": "60",
        "x-ratelimit-remaining-requests": "59",
        "x-ratelimit-reset-requests": "1s",
        "x-ratelimit-limit-tokens": "150000",
        "x-ratelimit-remaining-tokens": "149984",
        "x-ratelimit-reset-tokens": "6m0s",
      },
      "openai",
      NOW,
    );
    expect(windows).toEqual([
      {
        label: "openai requests",
        limit: 60,
        remaining: 59,
        usedPercent: 1.7,
        resetsAt: "2026-12-03T12:00:01.000Z",
      },
      {
        label: "openai tokens",
        limit: 150000,
        remaining: 149984,
        usedPercent: 0,
        resetsAt: "2026-12-03T12:06:00.000Z",
      },
    ]);
  });

  test("Anthropic families keep their units; an unparseable value is left out, never copied", () => {
    const windows = rateLimitWindowsFromHeaders(
      {
        "anthropic-ratelimit-input-tokens-limit": "400000",
        "anthropic-ratelimit-input-tokens-remaining": "0",
        "anthropic-ratelimit-input-tokens-reset": "2026-12-03T12:00:30Z",
        "anthropic-ratelimit-output-tokens-limit": "lots",
        "anthropic-ratelimit-output-tokens-remaining": "x",
      },
      "anthropic",
      NOW,
      30_000,
    );
    expect(windows).toEqual([
      {
        label: "anthropic input tokens",
        limit: 400000,
        remaining: 0,
        usedPercent: 100,
        resetsAt: "2026-12-03T12:00:30.000Z",
        retryAfterMs: 30_000,
      },
    ]);
    expect(JSON.stringify(windows)).not.toContain("lots");
  });

  test("the generic form reads an epoch or a delay in seconds", () => {
    expect(
      rateLimitWindowsFromHeaders(
        { "x-ratelimit-limit": "10", "x-ratelimit-remaining": "4", "x-ratelimit-reset": "30" },
        undefined,
        NOW,
      ),
    ).toEqual([
      {
        label: "requests",
        limit: 10,
        remaining: 4,
        usedPercent: 60,
        resetsAt: "2026-12-03T12:00:30.000Z",
      },
    ]);
    expect(
      rateLimitWindowsFromHeaders(
        { "x-ratelimit-remaining": "4", "x-ratelimit-reset": String(NOW / 1_000 + 60) },
        "p",
        NOW,
      ),
    ).toEqual([{ label: "p requests", remaining: 4, resetsAt: "2026-12-03T12:01:00.000Z" }]);
  });
});

describe("recordProviderResponse", () => {
  test("a failed response sets the turn's wait, a successful one does not, windows merge by label", () => {
    const state = newSessionState();
    recordProviderResponse(state, { status: 429, headers: { "retry-after": "5" } }, "openai", NOW);
    expect(state.turnRetryAfterMs).toBe(5_000);
    recordProviderResponse(
      state,
      {
        status: 200,
        headers: { "x-ratelimit-limit-requests": "60", "x-ratelimit-remaining-requests": "1" },
      },
      "openai",
      NOW,
    );
    expect(state.turnRetryAfterMs).toBe(5_000);
    recordProviderResponse(
      state,
      {
        status: 200,
        headers: { "x-ratelimit-limit-requests": "60", "x-ratelimit-remaining-requests": "30" },
      },
      "openai",
      NOW,
    );
    expect(state.rateLimits).toEqual([
      { label: "openai requests", limit: 60, remaining: 30, usedPercent: 50 },
    ]);
    recordProviderResponse(state, { status: 503, headers: {} }, "openai", NOW);
    expect(state.turnRetryAfterMs).toBeUndefined();
    recordProviderResponse(state, { status: "bad", headers: null }, undefined, NOW);
  });
});
