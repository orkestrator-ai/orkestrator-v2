import { expect, test } from "bun:test";
import { isReviewValidationRun, newReviewValidationRun } from "./review-validation.js";

const run = (unread: unknown) => ({
  ...newReviewValidationRun("review-validation-1", {
    headRef: "a".repeat(40),
    commands: [],
    limitations: ["None"],
  }),
  unread,
});
const retryAt = "2026-12-31T09:05:00.000Z";

test("a run says how often it was asked about without an answer", () => {
  expect(isReviewValidationRun(run(undefined))).toBe(true);
  expect(isReviewValidationRun(run({ tries: 1, retryAt }))).toBe(true);
  expect(isReviewValidationRun(run({ tries: 30, retryAt, exhausted: true }))).toBe(true);
});

test.each([
  null,
  {},
  { tries: 0, retryAt },
  { tries: 1.5, retryAt },
  { tries: 1, retryAt: "soon" },
  { tries: 1, retryAt, exhausted: false },
])("a damaged count is refused: %j", (unread) => {
  expect(isReviewValidationRun(run(unread))).toBe(false);
});
