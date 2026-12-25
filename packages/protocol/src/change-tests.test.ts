import { describe, expect, test } from "bun:test";
import {
  blockingChangeTestFailures,
  canAcceptChangeTest,
  changeTestResultKey,
  changeTestSizeText,
  countChangeTests,
  handOverTests,
  isChangeTestState,
  isRefusedTicketCheck,
  newChangeTestState,
  parseSubmittedTestList,
  requiresChangeTests,
  unsettledChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
  type SubmittedTestList,
} from "./change-tests.js";
import { parseImplementationHandover } from "./implementation-handover.js";
import { resolvePipelineTestOrder } from "./pipeline-test-order.js";

const list = (overrides: Partial<SubmittedTestList> = {}): SubmittedTestList => ({
  tests: [{ kind: "file", target: "src/a.test.ts", reason: "Covers it." }],
  checks: ["lint"],
  testFilesCommand: null,
  fullSuiteCommand: null,
  notCovered: [],
  noTestsReason: null,
  ...overrides,
});

describe("a handed-over test list", () => {
  test("is trimmed and bounded", () => {
    const parsed = parseSubmittedTestList({
      ...list(),
      tests: [{ kind: "file", target: " ./src/a.test.ts ", reason: "x".repeat(900) }],
      checks: ["  lint ", ""],
    });
    expect(parsed.tests[0]!.target).toBe("src/a.test.ts");
    expect(parsed.tests[0]!.reason.length).toBe(300);
    expect(parsed.checks).toEqual(["lint"]);
  });

  test("refuses paths outside the repository and a command without {files}", () => {
    for (const target of ["/etc/passwd", "../x.test.ts", "-rf", "a//b.test.ts"]) {
      expect(() =>
        parseSubmittedTestList(list({ tests: [{ kind: "file", target, reason: "" }] })),
      ).toThrow("repository root");
    }
    expect(() => parseSubmittedTestList(list({ testFilesCommand: "bun test" }))).toThrow("{files}");
  });

  test("an empty list needs a reason to be handed over at all", () => {
    const handover = (testList: SubmittedTestList) => ({
      complete: true,
      summary: "Done.",
      filesChanged: [],
      commandsRun: [],
      notes: [],
      limitations: [],
      testList,
    });
    expect(() => parseImplementationHandover(handover(list({ tests: [] })))).toThrow();
    const reasoned = handover(list({ tests: [], noTestsReason: "Only a comment changed." }));
    expect(parseImplementationHandover(reasoned).testList.noTestsReason).toBe(
      "Only a comment changed.",
    );
    expect(() => parseImplementationHandover({ ...handover(list()), testList: undefined })).toThrow(
      "testList",
    );
  });
});

describe("a change's test state", () => {
  test("keeps one unchecked list per step", () => {
    let state = handOverTests(undefined, "build", list());
    state = handOverTests(state, "fix", list());
    state = handOverTests(state, "fix", list({ checks: ["newer"] }));
    expect(state.handovers!.map(({ by }) => by)).toEqual(["build", "fix"]);
    expect(state.handovers![1]!.list.checks).toEqual(["newer"]);
    expect(isChangeTestState(state)).toBe(true);
  });

  test("rejects a malformed record", () => {
    const state = newChangeTestState();
    expect(isChangeTestState(state)).toBe(true);
    expect(isChangeTestState({ ...state, version: 2 })).toBe(false);
    expect(isChangeTestState({ ...state, headRef: "main" })).toBe(false);
    expect(isChangeTestState({ ...state, items: [{ id: "t1" }] })).toBe(false);
    const item = {
      id: "t1",
      kind: "file",
      target: "a.test.ts",
      addedBy: "build",
      reason: "",
      status: "pending",
    };
    expect(isChangeTestState({ ...state, items: [item] })).toBe(true);
    expect(isChangeTestState({ ...state, items: [item, item] })).toBe(false);
  });

  test("a file that skipped every test needs a result; a suite left out does not", () => {
    const item = (id: string, kind: "file" | "command") => ({
      id,
      kind,
      target: id,
      addedBy: "build" as const,
      reason: "",
      status: "skipped" as const,
    });
    const state = { ...newChangeTestState(), items: [item("a", "file"), item("b", "command")] };
    expect(unsettledChangeTests(state).map(({ id }) => id)).toEqual(["a"]);
    expect(countChangeTests(state)).toMatchObject({ skipped: 1, unsettled: 1 });
  });

  describe("with required checks", () => {
    const COMMIT = "a".repeat(40);
    const failed: ChangeTestItem = {
      id: "t1",
      kind: "command",
      target: "npm run e2e",
      addedBy: "orkestrator",
      reason: "The ticket asks for it.",
      status: "failed",
      verdict: "undetermined",
      headRef: COMMIT,
      ticket: true,
    };
    const state = (item: Partial<ChangeTestItem> = {}): ChangeTestState => ({
      ...newChangeTestState("required"),
      status: "finished",
      headRef: COMMIT,
      items: [{ ...failed, ...item }],
    });
    const accepted = { reason: "Known.", acceptedAt: new Date(0).toISOString(), headRef: COMMIT };

    test("a record holds the ticket's mark, a machine problem and an acceptance", () => {
      expect(isChangeTestState(state({ machineProblem: "No tool.", machineRetried: true }))).toBe(
        true,
      );
      expect(isChangeTestState(state({ accepted }))).toBe(true);
      expect(isChangeTestState(state({ accepted: { ...accepted, reason: "" } }))).toBe(false);
      expect(isChangeTestState(state({ accepted: { ...accepted, headRef: "main" } }))).toBe(false);
      expect(isChangeTestState({ ...state(), rules: "lenient" })).toBe(false);
      expect(isChangeTestState({ ...state(), noTestsReason: "Only a rename." })).toBe(true);
      expect(requiresChangeTests(state())).toBe(true);
      expect(requiresChangeTests(newChangeTestState())).toBe(false);
    });

    test("an accepted entry stops blocking, and still did not pass", () => {
      expect(blockingChangeTestFailures(state())).toHaveLength(1);
      const after = state({ accepted });
      expect(blockingChangeTestFailures(after)).toEqual([]);
      expect(countChangeTests(after)).toMatchObject({ passed: 0, accepted: 1 });
    });

    test("only an entry that blocks a finished list can be accepted", () => {
      const can = (value: ChangeTestState) => canAcceptChangeTest(value, value.items[0]!);
      expect(can(state())).toBe(true);
      expect(can(state({ status: "unfinished" }))).toBe(true);
      expect(can(state({ status: "pending" }))).toBe(false);
      expect(can(state({ status: "passed" }))).toBe(false);
      expect(can(state({ verdict: "unrelated" }))).toBe(false);
      expect(can({ ...state(), status: "running" })).toBe(false);
      const { rules: _rules, ...before } = state();
      expect(can(before)).toBe(false);
    });
  });

  test("a result is named by what a person could have seen of it", () => {
    const item: ChangeTestItem = {
      id: "t1",
      kind: "file",
      target: "src/a.test.ts",
      addedBy: "build",
      reason: "Covers it.",
      status: "failed",
      headRef: "a".repeat(40),
      runId: "run-1",
      commandId: "test-01",
      detail: "Failed: adds",
    };
    const key = changeTestResultKey(item);
    expect(changeTestResultKey({ ...item })).toBe(key);
    for (const newer of [
      { status: "unfinished" as const },
      { headRef: "b".repeat(40) },
      { runId: "run-2" },
      { detail: "Failed: subtracts" },
    ]) {
      expect(changeTestResultKey({ ...item, ...newer })).not.toBe(key);
    }
  });

  test("a ticket's command without any run is refused, one that ran is not", () => {
    const item: ChangeTestItem = {
      id: "t1",
      kind: "command",
      target: "npm test -- <path>",
      addedBy: "orkestrator",
      reason: "The ticket asks for it.",
      status: "unfinished",
      ticket: true,
    };
    expect(isRefusedTicketCheck(item)).toBe(true);
    expect(isRefusedTicketCheck({ ...item, runId: "run-1" })).toBe(false);
    expect(isRefusedTicketCheck({ ...item, ticket: undefined })).toBe(false);
  });

  test("states its size against the whole suite", () => {
    const item = (id: string, kind: "file" | "command" | "check") => ({
      id,
      kind,
      target: id,
      addedBy: "build" as const,
      reason: "",
      status: "passed" as const,
    });
    const state = {
      ...newChangeTestState(),
      suiteFiles: 5_208,
      items: [item("a", "file"), item("b", "file"), item("c", "command"), item("d", "check")],
    };
    expect(changeTestSizeText(state)).toBe("2 of 5,208 test files, 1 suite or command and 1 check");
  });
});

test("a project that never chose, or whose choice is unreadable, tests after the fixes", () => {
  expect(resolvePipelineTestOrder(undefined)).toBe("after-fixes");
  expect(resolvePipelineTestOrder({})).toBe("after-fixes");
  expect(resolvePipelineTestOrder({ pipelineTestOrder: "sometimes" })).toBe("after-fixes");
  expect(resolvePipelineTestOrder({ pipelineTestOrder: "before-review" })).toBe("before-review");
});
