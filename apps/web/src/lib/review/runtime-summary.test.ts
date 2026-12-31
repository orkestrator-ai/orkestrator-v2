import { describe, expect, test } from "bun:test";
import { formatRuntimeParts, runtimeParts, runtimeSummary } from "./runtime-summary";

describe("runtimeSummary", () => {
  const now = Date.parse("2026-08-14T00:01:35.000Z");

  test("matches the Multi Review tile wording for settled and live turns", () => {
    expect(
      runtimeSummary(
        {
          startedAt: "2026-08-14T00:00:00.000Z",
          completedAt: "2026-08-14T00:01:35.000Z",
          tokenCount: 12_345,
        },
        false,
        now,
      ),
    ).toBe("1m 35s · 12k tokens");
    expect(runtimeSummary({ startedAt: "2026-08-14T00:01:28.000Z" }, true, now)).toBe(
      "7s · Tokens pending",
    );
  });

  test("shows a step that took more than an hour in hours and minutes", () => {
    const startedAt = "2026-08-14T00:00:00.000Z";
    const completedAt = "2026-08-14T17:23:33.000Z";
    expect(runtimeSummary({ startedAt, completedAt }, false, now)).toBe("17h 23m");
    expect(runtimeSummary({ startedAt }, true, Date.parse(completedAt))).toBe(
      "17h 23m · Tokens pending",
    );
  });

  test("reports only tokens when a settled turn has no honest end time", () => {
    expect(
      runtimeSummary({ startedAt: "2026-08-14T00:00:00.000Z", tokenCount: 500 }, false, now),
    ).toBe("500 tokens");
    expect(runtimeSummary({ startedAt: "2026-08-14T00:00:00.000Z" }, false, now)).toBeNull();
  });

  test("rejects a missing or unparseable start", () => {
    expect(runtimeSummary({}, true, now)).toBeNull();
    expect(runtimeSummary({ startedAt: "soon" }, true, now)).toBeNull();
  });

  test("splits the line into parts for views that lay them out side by side", () => {
    expect(
      runtimeParts({ startedAt: "2026-08-14T00:01:28.000Z", tokenCount: 1_200 }, true, now),
    ).toEqual({
      elapsed: "7s",
      tokens: "1.2k",
      tokensPending: false,
      live: true,
      liveStartedAt: Date.parse("2026-08-14T00:01:28.000Z"),
    });
    expect(runtimeParts({ startedAt: "2026-08-14T00:01:28.000Z" }, true, now)).toEqual({
      elapsed: "7s",
      tokens: null,
      tokensPending: true,
      live: true,
      liveStartedAt: Date.parse("2026-08-14T00:01:28.000Z"),
    });
    // A recorded end wins over a stale running flag.
    expect(
      runtimeParts(
        { startedAt: "2026-08-14T00:00:00.000Z", completedAt: "2026-08-14T00:00:30.000Z" },
        true,
        now,
      ),
    ).toEqual({ elapsed: "30s", tokens: null, tokensPending: false, live: false });
    expect(
      formatRuntimeParts({ elapsed: null, tokens: "500", tokensPending: false, live: false }),
    ).toBe("500 tokens");
  });
});
