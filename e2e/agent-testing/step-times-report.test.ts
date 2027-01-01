import { expect, test } from "bun:test";
import { stepTimesReport } from "./step-times-report";

const BEGAN = Date.parse("2027-01-01T00:00:00Z");
type Result = Parameters<typeof stepTimesReport>[1];
type Step = Result["steps"][number];

function step(title: string, from: number, duration: number, line?: number, category = "pw:api") {
  return {
    title,
    category,
    startTime: new Date(BEGAN + from * 1000),
    duration: duration < 0 ? -1 : duration * 1000,
    ...(line ? { location: { file: "/repo/e2e/save.spec.ts", line, column: 1 } } : {}),
    steps: [],
  } as Step;
}

function report(steps: Step[], duration: number, status: Result["status"] = "timedOut") {
  return stepTimesReport(
    { title: "a case" },
    { status, startTime: new Date(BEGAN), duration: duration * 1000, steps },
  );
}

test("names the step that was running, the longest ones and the cost of the routes", () => {
  expect(
    report(
      [
        step("Before Hooks", 0, 1, undefined, "hook"),
        step('Navigate to "/"', 1, 46, 10),
        step("Fulfill request", 2, 20),
        step("Fulfill request", 3, 24),
        step("Reload", 47, 68, 12),
        step('Expect "toBeVisible"', 115, 5, 13, "expect"),
        step("After Hooks", 120, 36, undefined, "hook"),
      ],
      156,
    ),
  ).toBe(
    [
      'Where the time went in "a case" (timedOut after 156.0 s):',
      "  last step: Expect (save.spec.ts:13), from 115.0 s for 5.0 s",
      "  68.0 s: Reload (save.spec.ts:12)",
      "  46.0 s: Navigate to (save.spec.ts:10)",
      "  5.0 s: Expect (save.spec.ts:13)",
      "  2 requests answered by the suite's routes, 44.0 s in total",
      "  36.0 s: clean-up after the case",
    ].join("\n"),
  );
});

test("counts a step that never ended up to the end of the case", () => {
  const text = report(
    [step("Click", 10, -1, 4), step("After Hooks", 120, 1, undefined, "hook")],
    121,
  );
  expect(text).toContain("last step: Click (save.spec.ts:4), from 10.0 s for 110.0 s");
});

test("says when the case waited for a promise of its own, whatever the page still asked for", () => {
  const text = report(
    [
      step("Click", 1, 1, 4),
      step("Continue request", 110, 0, 9),
      step("After Hooks", 120, 1, undefined, "hook"),
    ],
    121,
  );
  expect(text).toContain(
    "no step ran for the last 118.0 s: the case waited for something Playwright does not record, after Click (save.spec.ts:4)",
  );
});

test("leaves out what a title quotes: login links and typed text", () => {
  const text = report(
    [
      step('Navigate to "/__orkestrator/agent-test/login?code=one-shot"', 0, 1, 2),
      step("Navigate to /login?code=one-shot", 1, 1, 3),
      step('Fill "typed-secret" getByLabel("Token")', 2, 1, 4),
      step("locator.fill(typed-secret)", 3, 1, 5),
    ],
    4,
    "failed",
  );
  expect(text).not.toMatch(/one-shot|typed-secret/);
  expect(text).toContain("Fill (save.spec.ts:4)");
});

test("says nothing about a case that passed or was skipped", () => {
  expect(report([step("Click", 0, 1)], 1, "passed")).toBeNull();
  expect(report([], 0, "skipped")).toBeNull();
});
