/** Ends of a validation command that look the same from outside. */
import { expect, test } from "bun:test";
import { reviewValidationRunOptions } from "../../../../../tests/playwright-review-validation.js";
import { stoppedAtItsLimit } from "./validation-worker-ends.js";

const MINUTE = 60_000;
const end = { exitCode: 130, stopped: false, elapsedMs: 0, timeoutMs: 20 * MINUTE };

test.each([1_000, 10_000, MINUTE, 5 * MINUTE, 20 * MINUTE, 720 * MINUTE])(
  "a browser suite's own stop before a limit of %d ms counts as reaching it",
  (timeoutMs) => {
    // Its configuration loads a moment after the command started.
    for (const loadedAfterMs of [0, timeoutMs / 10]) {
      const { globalTimeout } = reviewValidationRunOptions(
        "line",
        {
          ORKESTRATOR_REVIEW_VALIDATION: "1",
          ORKESTRATOR_VALIDATION_DEADLINE_MS: String(timeoutMs),
        },
        loadedAfterMs,
      );
      const elapsedMs = loadedAfterMs + globalTimeout!;
      expect(stoppedAtItsLimit({ ...end, elapsedMs, timeoutMs })).toBe(true);
    }
  },
);

test("an interrupt long before the limit, a stop from outside and any other end do not", () => {
  expect(stoppedAtItsLimit({ ...end, elapsedMs: 19 * MINUTE - 1 })).toBe(false);
  const late = { ...end, elapsedMs: 19.5 * MINUTE };
  expect(stoppedAtItsLimit(late)).toBe(true);
  expect(stoppedAtItsLimit({ ...late, stopped: true })).toBe(false);
  for (const exitCode of [0, 1, 75, null]) {
    expect(stoppedAtItsLimit({ ...late, exitCode })).toBe(false);
  }
});
