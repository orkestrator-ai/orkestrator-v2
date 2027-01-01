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

/** `outer` with the steps inside it, and failed unless `failed` is false. */
function holding(outer: Step, steps: Step[], failed = true): Step {
  return { ...outer, steps, ...(failed ? { error: { message: "typed-secret" } } : {}) };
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

test("names the request that failed in the set-up, and does not call the set-up a silent wait", () => {
  const text = report(
    [
      holding(step("Before Hooks", 0, 40, undefined, "hook"), [
        step('Fixture "context"', 0, 1, undefined, "fixture"),
        holding(step("beforeEach hook", 1, 39, 7, "hook"), [
          step("Navigate to /", 1, 4, 8),
          holding(step('GET "/login?code=typed-secret"', 5, 35, 9), []),
        ]),
      ]),
      step("After Hooks", 40, 1, undefined, "hook"),
    ],
    41,
    "failed",
  );
  expect(text).toBe(
    [
      'Where the time went in "a case" (failed after 41.0 s):',
      "  failed in the set-up: GET (save.spec.ts:9), from 5.0 s for 35.0 s",
      "  1.0 s: clean-up after the case",
    ].join("\n"),
  );
});

test("names a clean-up request that never ended after a body that passed", () => {
  const cleanup = (duration: number) =>
    report(
      [
        step("Before Hooks", 0, 1, undefined, "hook"),
        step("Click", 1, 9, 4),
        holding(step("After Hooks", 10, duration, undefined, "hook"), [
          holding(step('Fixture "cleanup"', 11, duration < 0 ? -1 : 119, 60, "fixture"), [
            step("DELETE /environment", 12, 3, 20),
            step("POST /invoke", 15, -1, 21),
          ]),
        ]),
      ],
      130,
    );
  // The hook ends when its limit passes, or never, when the worker is stopped.
  for (const text of [cleanup(120), cleanup(-1)]) {
    expect(text).toContain("last step: Click (save.spec.ts:4), from 1.0 s for 9.0 s");
    expect(text).toContain(
      "never ended in the clean-up: POST (save.spec.ts:21), from 15.0 s for 115.0 s",
    );
    expect(text).toContain("120.0 s: clean-up after the case");
    expect(text).not.toContain("DELETE");
  }
});

test("names the fixture when it waited for a promise of its own", () => {
  const text = report(
    [
      step("Click", 0, 10, 4),
      holding(step("After Hooks", 10, 30, undefined, "hook"), [
        holding(step('Fixture "cleanup"', 10, 30, 60, "fixture"), []),
      ]),
    ],
    40,
  );
  expect(text).toContain(
    'failed in the clean-up: Fixture "cleanup" (save.spec.ts:60), from 10.0 s for 30.0 s',
  );
});

test("leaves out a hook's failed step when the hook went on and succeeded", () => {
  const text = report(
    [
      step("Click", 0, 10, 4),
      holding(
        step("After Hooks", 10, 2, undefined, "hook"),
        [holding(step("DELETE /gone", 10, 1, 20), [])],
        false,
      ),
    ],
    12,
    "failed",
  );
  expect(text).not.toContain("in the clean-up");
});

test("counts a silent wait from the end of the set-up", () => {
  const steps = [
    step("Before Hooks", 0, 60, undefined, "hook"),
    step("After Hooks", 120, 1, undefined, "hook"),
  ];
  expect(report(steps, 121)).toContain("no step ran for the last 60.0 s");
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
