import { expect, test } from "bun:test";
import {
  isReviewValidationRun,
  isReviewValidationTestCase,
  isReviewValidationTestReport,
  newReviewValidationRun,
} from "./review-workflow.js";

const docker = { kind: "program", name: "docker" };

test("a report says what a command stopped for, within bounds", () => {
  const report = { resultId: "tests", status: "failed", tests: [], omitted: 0 };
  const valid = (stoppedBy: unknown) => isReviewValidationTestReport({ ...report, stoppedBy });
  expect(valid(undefined)).toBe(true);
  expect(valid({ missing: [docker] })).toBe(true);
  expect(valid({ missing: [docker], refused: "It is installed here." })).toBe(true);
  expect(valid({})).toBe(false);
  expect(valid({ missing: [{ kind: "service", name: "docker" }] })).toBe(false);
  expect(valid({ missing: Array(9).fill(docker) })).toBe(false);
  expect(valid({ missing: [docker], refused: "x".repeat(501) })).toBe(false);
});

test("a test says whether its whole file ran, and by which next file that shows", () => {
  const passed = { file: "a.test.ts", groups: [], name: "one", status: "passed", runner: "bun" };
  const valid = (extra: object) => isReviewValidationTestCase({ ...passed, ...extra });
  expect(valid({})).toBe(true);
  expect(valid({ fileComplete: false })).toBe(true);
  expect(valid({ fileComplete: true, nextFile: "b.test.ts" })).toBe(true);
  expect(valid({ fileComplete: "yes" })).toBe(false);
  expect(valid({ fileComplete: true, nextFile: 2 })).toBe(false);
  expect(valid({ fileComplete: true, nextFile: "x".repeat(1_025) })).toBe(false);
});

test("a run keeps what a command names as missing, and one without it is as good", () => {
  const run = newReviewValidationRun("run-1", {
    headRef: "a".repeat(40),
    commands: [
      {
        id: "tests",
        command: "make tests",
        cwd: ".",
        dependsOn: [],
        resources: [],
        weight: 1,
        timeoutMs: 1_000,
      },
    ],
    limitations: [],
  });
  const valid = (stoppedBy: unknown) =>
    isReviewValidationRun({ ...run, results: [{ ...run.results[0], stoppedBy }] });
  expect(valid(undefined)).toBe(true);
  expect(valid([docker])).toBe(true);
  expect(valid(["docker"])).toBe(false);
  expect(valid([{ kind: "program", name: "" }])).toBe(false);
});
