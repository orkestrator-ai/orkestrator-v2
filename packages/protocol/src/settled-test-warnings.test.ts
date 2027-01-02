import { describe, expect, test } from "bun:test";
import { emptyKeyInformation } from "./build-pipeline-key-information.js";
import { pipelineFollowUps } from "./build-pipeline-notes.js";
import {
  newChangeTestState,
  splitSuiteDetail,
  type ChangeTestItem,
  type ChangeTestState,
} from "./change-tests.js";
import { isSettledByTestStep, isSettledNotDone } from "./settled-test-warnings.js";

const item = (
  kind: ChangeTestItem["kind"],
  target: string,
  status: ChangeTestItem["status"] = "passed",
): ChangeTestItem => ({ id: target, kind, target, addedBy: "build", reason: "", status });

const state = (items: ChangeTestItem[], extra: Partial<ChangeTestState> = {}): ChangeTestState => ({
  ...newChangeTestState(),
  status: "finished",
  items,
  ...extra,
});

const RAN = state([
  item("file", "apps/web/src/App.test.tsx"),
  item("command", "mise run test:browser:files -- e2e/Requests.spec.ts"),
  item("check", "mise run format:check"),
  item("check", "mise run lint"),
  item("check", "mise run typecheck"),
  item("check", "mise run guards"),
]);

describe("warnings the Test step settled", () => {
  test.each([
    // The two that were left standing in a pull request.
    [
      "Test step on the review fixes (131 test files, the browser spec and 4 checks)",
      "Recorded by the Test step: everything passed except the popup's own test file.",
    ],
    ["Format, lint, typecheck and guards after the repair", "Left to the Test step."],
    ["`mise run lint`", undefined],
    ["mise run typecheck", "One error."],
    ["src/App.test.tsx", "Not run in this stage."],
    ["mise run test:files -- apps/web/src/App.test.tsx", undefined],
    ["e2e/Requests.spec.ts", undefined],
    ["Focused unit tests", "Left to the pipeline's Test step."],
  ])("%s", (text, detail) => {
    expect(isSettledByTestStep({ text, detail }, RAN)).toBe(true);
  });
});

describe("warnings that stay", () => {
  test.each([
    ["Focused unit tests", "The runner did not start."],
    ["apps/web/src/Other.test.tsx", "Left to the Test step."],
    ["mise run test:browser", "Left to the Test step."],
    ["The full test suite", "Left to the Test step."],
    ["Tried on a real phone", "Left to the Test step."],
    ["Migration on the shared database", "Left to the Test step."],
  ])("%s", (text, detail) => {
    expect(isSettledByTestStep({ text, detail }, RAN)).toBe(false);
  });

  test.each([
    [
      "a file that ran beside a suite that did not",
      "src/App.test.tsx and the full test suite",
      "Left to the Test step.",
    ],
    [
      "a file named only in the detail",
      "src/App.test.tsx",
      "apps/web/src/Other.test.tsx was not run either.",
    ],
    ["a command named only in the detail", "src/App.test.tsx", "Nor was `mise run test:perf`."],
  ])("%s", (_name, text, detail) => {
    expect(isSettledByTestStep({ text, detail }, RAN)).toBe(false);
  });

  test("tests and a check, when only the check ran", () => {
    const lintOnly = state([item("check", "mise run lint")]);
    const both = { text: "Unit tests and lint", detail: "Left to the Test step." };
    expect(isSettledByTestStep(both, lintOnly)).toBe(false);
    expect(isSettledByTestStep({ ...both, text: "Lint" }, lintOnly)).toBe(true);
    expect(isSettledByTestStep(both, RAN)).toBe(true);
  });

  test("a kind of check the step did not run", () => {
    const withoutLint = state([item("command", "bun test"), item("check", "mise run typecheck")]);
    const lint = { text: "Lint and typecheck", detail: "Left to the Test step." };
    expect(isSettledByTestStep(lint, withoutLint)).toBe(false);
  });

  test("while the step has a failure, an open entry or no results", () => {
    const left = { text: "Focused unit tests", detail: "Left to the Test step." };
    for (const status of ["failed", "unfinished", "pending"] as const) {
      const open = state([item("file", "a.test.ts"), item("file", "b.test.ts", status)]);
      expect(isSettledByTestStep(left, open)).toBe(false);
      expect(isSettledByTestStep({ text: "b.test.ts" }, open)).toBe(false);
    }
    expect(isSettledByTestStep(left, undefined)).toBe(false);
    expect(isSettledByTestStep(left, state([]))).toBe(false);
    expect(isSettledByTestStep(left, { ...RAN, status: "running" })).toBe(false);
    // Checks alone are no answer to missing tests.
    expect(isSettledByTestStep(left, state([item("check", "mise run lint")]))).toBe(false);
  });

  test("while a check has no pass, also once it is recorded as a gap", () => {
    const gap = { ...item("file", "b.test.ts", "skipped"), gap: "Every test skipped itself." };
    const withGap = state([item("file", "a.test.ts"), gap]);
    const left = { text: "Focused unit tests", detail: "Left to the Test step." };
    expect(isSettledByTestStep(left, withGap)).toBe(false);
    expect(isSettledByTestStep({ text: "b.test.ts" }, withGap)).toBe(false);
    expect(isSettledByTestStep({ text: "a.test.ts" }, withGap)).toBe(true);
  });

  test("about a file of which only a part passed, or about tests in general then", () => {
    const part = {
      ...item("file", "src/b.test.ts", "unfinished"),
      runId: "run-1",
      commandId: "test-01",
      part: {
        tests: ["a"],
        sections: [],
        passed: { runId: "run-1", commandId: "test-01", passed: 1, skipped: 0 },
      },
    };
    const tests = state([...RAN.items, part]);
    expect(isSettledByTestStep({ text: "src/b.test.ts", detail: "Not run." }, tests)).toBe(false);
    expect(
      isSettledByTestStep({ text: "Unit tests", detail: "Left to the Test step." }, tests),
    ).toBe(false);
    expect(isSettledByTestStep({ text: "src/App.test.tsx" }, tests)).toBe(true);
  });

  test("the full suite, unless that very command passed", () => {
    const suite = state([item("command", "mise run test")], {
      submission: {
        tests: [],
        checks: [],
        testFilesCommand: null,
        fullSuiteCommand: "mise run test",
        notCovered: [],
        noTestsReason: null,
      },
    });
    const full = { text: "The full test suite", detail: "Left to the Test step." };
    expect(isSettledByTestStep(full, suite)).toBe(true);
  });
});

describe("a failure the step did not clear up", () => {
  const left = { text: "`mise run test`", detail: "Left to the Test step." };
  const suite = { ...item("command", "mise run test"), detail: splitSuiteDetail(1) };

  test("keeps the warning of the suite it was found in, until the file passes", () => {
    const unclear = { ...item("file", "a.test.ts", "failed"), verdict: "undetermined" as const };
    expect(isSettledByTestStep(left, state([suite, unclear]))).toBe(false);
    expect(isSettledByTestStep(left, state([suite, item("file", "a.test.ts")]))).toBe(true);
  });

  test("clears only the warning of the suite whose files passed", () => {
    const own = { ...suite, failedFiles: ["a.test.ts"] };
    const other = {
      ...item("command", "mise run test:slow"),
      detail: splitSuiteDetail(1),
      failedFiles: ["b.test.ts"],
    };
    const list = state([
      own,
      other,
      item("file", "a.test.ts"),
      item("file", "b.test.ts", "failed"),
    ]);
    expect(isSettledByTestStep(left, list)).toBe(true);
    expect(isSettledByTestStep({ ...left, text: "`mise run test:slow`" }, list)).toBe(false);
  });

  test("keeps the warning when the build went on with a gap", () => {
    const gap = {
      ...item("command", "mise run test", "failed"),
      gap: "It failed, and the cause is unclear.",
    };
    const list = state([gap, item("file", "b.test.ts")]);
    expect(isSettledByTestStep(left, list)).toBe(false);
    expect(isSettledByTestStep({ text: "Focused unit tests", detail: left.detail }, list)).toBe(
      false,
    );
  });
});

test("a line of undone work goes only when it says nothing else", () => {
  expect(isSettledNotDone("Unit tests were not run: left to the Test step.", RAN)).toBe(true);
  expect(
    isSettledNotDone("Unit tests were left to the Test step. The importer is unfinished.", RAN),
  ).toBe(false);
  expect(isSettledNotDone("Unit tests were not run.", RAN)).toBe(false);
});

test("follow-ups drop what the step settled, only in a build that tests after its fixes", () => {
  const pipeline = {
    sessions: [],
    taskSnapshot: undefined as never,
    keyInformation: {
      ...emptyKeyInformation("2026-12-25T00:00:00.000Z"),
      notDone: ["Tests were left to the Test step.", "Not tried on a real phone."],
      tests: [
        {
          name: "Focused unit tests",
          result: "not-run" as const,
          details: "Left to the Test step.",
        },
        { name: "mise run test:perf", result: "not-run" as const },
      ],
    },
    changeTests: RAN,
  };
  expect(
    pipelineFollowUps({ ...pipeline, testOrder: "after-fixes" }).map((entry) => entry.text),
  ).toEqual(["Not tried on a real phone.", "mise run test:perf"]);
  expect(pipelineFollowUps(pipeline)).toHaveLength(4);
});
