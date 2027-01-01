/** Scans, lists and runs for the tests of this folder. */
import {
  handOverTests,
  type ChangeTestState,
  type SubmittedTestList,
} from "@orkestrator/protocol/change-tests";
import {
  newReviewValidationRun,
  type ReviewValidationResult,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { parseChangeTestConfig } from "./config.js";
import { planTestRun } from "./planner.js";
import type { ChangeTestScan } from "./scanner.js";
import type { TestListing } from "./list-tests.js";
import { markRunStarted, neededAfterRun, settleTestRun } from "./settle.js";

export const NO_RULES = { rules: null, scheduler: null };

export const A = "a".repeat(40);
export const B = "b".repeat(40);

export function scanOf(
  overrides: Partial<ChangeTestScan> = {},
  tests: string[] = [],
): ChangeTestScan {
  const direct = overrides.direct ?? [];
  return {
    head: A,
    mergeBase: "0".repeat(40),
    changedFiles: [{ path: "src/app.ts", deleted: false }],
    globalChanges: [],
    testFileCount: 100,
    browserTestCount: 0,
    bunProject: true,
    direct,
    untested: [],
    files: [...new Set([...tests, ...direct.map((use) => use.file)])].map((file) => ({
      file,
      package: ".",
      runner: "bun" as const,
    })),
    missing: [],
    directories: [],
    since: [],
    config: { rules: null, scheduler: null },
    incomplete: false,
    ...overrides,
  };
}

export function list(
  files: string[],
  overrides: Partial<SubmittedTestList> = {},
): SubmittedTestList {
  return {
    tests: files.map((target) => ({ kind: "file" as const, target, reason: "Covers it." })),
    checks: ["lint"],
    testFilesCommand: null,
    fullSuiteCommand: "all",
    notCovered: [],
    noTestsReason: null,
    ...overrides,
  };
}

/** The files, and the full suite because the project's instructions ask for it. */
export const listWithSuite = (files: string[]): SubmittedTestList =>
  list(files, {
    tests: [
      ...list(files).tests,
      { kind: "command", target: "all", reason: "The instructions ask for it." },
    ],
    fullSuiteRequest: "Run the full suite on every pull request.",
  });

export const handed = (
  submitted: SubmittedTestList,
  by: "build" | "fix" = "build",
  state?: ChangeTestState,
) => handOverTests(state, by, submitted);
export const targets = (state: ChangeTestState, kind = "file") =>
  state.items.filter((item) => item.kind === kind).map((item) => item.target);
export const entry = (state: ChangeTestState, target: string) =>
  state.items.find((item) => item.target === target)!;

/** Runs everything pending, with one outcome per command. */
export function runAll(
  state: ChangeTestState,
  scan: ChangeTestScan,
  outcome: (command: string) => Partial<ReviewValidationResult> = () => ({}),
  report: (command: string) => ReviewValidationTestReport | undefined = () => undefined,
  /** What the environment answers when it is asked to list tests. */
  listing?: (command: string) => TestListing,
): ReviewValidationRun {
  const environment = listing && "packages";
  const planned = planTestRun({
    state,
    scan,
    config: parseChangeTestConfig(scan.config),
    listDirectory: "lists",
  })!;
  const run = newReviewValidationRun(`run-${state.runs.length + 1}`, planned.plan);
  markRunStarted(state, run, planned.itemsByCommand, undefined, { ...planned, environment });
  run.status = "completed";
  run.results = run.results.map((result) => ({
    ...result,
    status: "passed",
    exitCode: 0,
    startedAt: run.startedAt,
    durationMs: 1_000,
    ...outcome(result.command),
  }));
  const reports = new Map<string, ReviewValidationTestReport>();
  for (const result of run.results) {
    const found = report(result.command);
    if (found) reports.set(result.id, found);
  }
  const needed = listing && neededAfterRun(state, run, reports);
  settleTestRun(state, run, reports, {
    environment,
    lists: new Map(needed?.map(({ item, request }) => [item, listing!(request.command)] as const)),
  });
  return run;
}

/** The report of a command that stopped for a program the reader found to be missing. */
export const lacksTool = (
  name: string,
  overrides: Partial<ReviewValidationTestReport> = {},
): ReviewValidationTestReport => ({
  resultId: "",
  status: "failed",
  tests: [],
  omitted: 0,
  stoppedBy: { missing: [{ kind: "program", name }] },
  ...overrides,
});

/** One test of a suite: whether it passed, or what the triage says of its failure. */
export interface SuiteTest {
  test: string;
  is: "passed" | "related" | "undetermined" | "unrelated";
  /** Another file than the suite's one. */
  file?: string;
  /** What its error names and the machine lacks. */
  lacks?: string[];
  /** What only the rest of its output names. */
  says?: string[];
  reasons?: string[];
}

/**
 * The per-test results of a suite, as the reader answers them when it is asked
 * to look for `lookFor` on a machine that has `installed`.
 */
export function suiteReport(
  tests: readonly SuiteTest[],
  lookFor: readonly string[] = [],
  installed: readonly string[] = [],
): ReviewValidationTestReport {
  const failing = tests.filter((one) => one.is !== "passed");
  const fileOf = (one: SuiteTest) => one.file ?? "tests/tools.test.ts";
  return {
    resultId: "",
    status: failing.length > 0 ? "failed" : "passed",
    summary: {
      passed: tests.length - failing.length,
      failed: failing.length,
      skipped: 0,
      // Printed lines, so the suite stays one entry (`splitSuiteFailure`).
      source: "output",
    },
    tests: tests.map((one) => {
      const names = (one.says ?? []).filter((name) => lookFor.includes(name));
      return {
        file: fileOf(one),
        groups: ["tools"],
        name: one.test,
        status: one.is === "passed" ? ("passed" as const) : ("failed" as const),
        runner: "bun",
        ...(one.lacks
          ? { missing: one.lacks.map((name) => ({ kind: "program" as const, name })) }
          : {}),
        ...(names.length > 0 ? { namesMissing: names } : {}),
      };
    }),
    omitted: 0,
    verdicts: failing.map((one) => ({
      file: fileOf(one),
      name: `tools > ${one.test}`,
      outcome: "failed" as const,
      verdict: one.is as Exclude<SuiteTest["is"], "passed">,
      reasons: one.reasons ?? ["not-import-traceable"],
    })),
    lookedFor: lookFor.map((name) => ({
      name,
      state: installed.includes(name) ? ("installed" as const) : ("missing" as const),
    })),
  };
}

export function report(
  files: Record<string, "passed" | "failed" | "skipped">,
  overrides: Partial<ReviewValidationTestReport> = {},
): ReviewValidationTestReport {
  const tests = Object.entries(files).map(([file, status]) => ({
    file,
    groups: [],
    name: `${file} case`,
    status,
    durationMs: 5,
    runner: "junit",
  }));
  const count = (status: string) => tests.filter((one) => one.status === status).length;
  return {
    resultId: "",
    status: "passed",
    summary: {
      passed: count("passed"),
      failed: count("failed"),
      skipped: count("skipped"),
      source: "junit",
    },
    tests,
    omitted: 0,
    verdicts: tests
      .filter((one) => one.status === "failed")
      .map((one) => ({
        file: one.file,
        name: one.name,
        outcome: "failed",
        verdict: "related",
        reasons: ["imports-changed-code"],
      })),
    ...overrides,
  };
}
