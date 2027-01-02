/**
 * What a Test step really ran: tests passed, failed and skipped, suites and
 * checks, and how long they took. One reading for the Test step, the Notes, a
 * pull request, a coordinator and the kept record, so they cannot disagree.
 *
 * The counts come from the commands that gave the list its results, never from
 * the list: a list names files and suites, and one suite can hold a thousand
 * tests. Unknown and zero stay apart. A command whose output held no count is
 * reported as such, and a total is given only when it can be worked out.
 *
 * Browser-safe. See `docs/architecture/test-step.md`, "What the results say".
 */
import type { PipelineValidationSummary } from "./build-pipeline-validation-summary.js";
import {
  isPassedPart,
  isPreExistingChangeTestFailure,
  isSkippedTestFile,
  suitePassedWhole,
  type ChangeTestItem,
  type ChangeTestState,
} from "./change-tests.js";
import { testGapCount } from "./test-gaps.js";
import type { ReviewValidationTestSummary } from "./review-validation-tests.js";
import type { ReviewValidationResult, ReviewValidationRun } from "./review-validation.js";

/** The part of a command's result that says what it ran; kept for earlier runs too. */
export type TestCommandResult = Pick<
  ReviewValidationResult,
  "id" | "command" | "status" | "durationMs"
> &
  Partial<Pick<ReviewValidationResult, "executedCommand" | "testsRun" | "testSummary">>;

export type TestCommandCount =
  /** `skipped` is null when the runner said only how many tests ran. */
  | { kind: "counted"; passed: number; failed: number; skipped: number | null; atLeast: boolean }
  /** The runner said that it ran no test. */
  | { kind: "none" }
  /** It ran, and its output does not say how many tests. */
  | { kind: "unknown" }
  /** It has not finished, or never ran. */
  | { kind: "not-run" };

/** What one command's output says about its tests. */
export function testCommandCount(result: TestCommandResult): TestCommandCount {
  const summary = result.testSummary;
  if (summary) {
    const { passed, failed, skipped } = summary;
    const atLeast =
      summary.partial === true || summary.lowerBound === true || result.status === "incomplete";
    if (passed + failed + skipped > 0) return { kind: "counted", passed, failed, skipped, atLeast };
    return atLeast && result.testsRun !== 0 ? { kind: "unknown" } : { kind: "none" };
  }
  if (result.testsRun !== undefined) {
    if (result.testsRun === 0) return { kind: "none" };
    // Every test of a command that passed has passed; a failed one gives no split.
    if (result.status === "passed") {
      return {
        kind: "counted",
        passed: result.testsRun,
        failed: 0,
        skipped: null,
        atLeast: false,
      };
    }
  }
  return result.status === "passed" || result.status === "failed" || result.status === "incomplete"
    ? { kind: "unknown" }
    : { kind: "not-run" };
}

/**
 * Whether a command is known to have executed no test, one that skipped every
 * test included; undefined when nothing says. The Test step judges by this and
 * every surface words its result by it, so none calls such a command a pass.
 */
export function ranWithoutTests(result: TestCommandResult): boolean | undefined {
  if (result.testsRun) return false;
  const counted = testCommandCount(result);
  if (counted.kind === "none") return true;
  if (counted.kind !== "counted") return undefined;
  if (counted.passed + counted.failed > 0) return false;
  return counted.atLeast && result.testsRun !== 0 ? undefined : true;
}

/** Whether to say that a command ran no tests where its status alone reads "passed". */
export function passedWithoutTests(result: TestCommandResult): boolean {
  return result.status === "passed" && ranWithoutTests(result) === true;
}

const count = (value: number, one: string, many = `${one}s`): string =>
  `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;

/** "27 tests passed, 0 failed, 0 skipped"; a skip count nobody reported is left out. */
export function testCountText(counts: {
  passed: number;
  failed: number;
  skipped: number | null;
  atLeast?: boolean;
}): string {
  const text = [
    `${count(counts.passed, "test")} passed`,
    `${counts.failed.toLocaleString("en-US")} failed`,
    ...(counts.skipped === null ? [] : [`${counts.skipped.toLocaleString("en-US")} skipped`]),
  ].join(", ");
  return counts.atLeast ? `At least ${text}` : text;
}

/** One command's count for a table or a list. */
export function testCommandCountText(result: TestCommandResult): string {
  return countText(testCommandCount(result));
}

/** A count in words; empty for what has not run. */
export function countText(counted: TestCommandCount): string {
  switch (counted.kind) {
    case "counted":
      return testCountText(counted);
    case "none":
      return "No tests ran";
    case "unknown":
      return "Number of tests unknown";
    case "not-run":
      return "";
  }
}

export type RecordedTestRun = ReviewValidationRun | PipelineValidationSummary;

function commandsOf(run: RecordedTestRun): {
  runId: string;
  commands: readonly TestCommandResult[];
} {
  return "plan" in run
    ? { runId: run.id, commands: run.results }
    : { runId: run.runId, commands: run.commands };
}

/** Finds the command that gave an entry its last result, if its run is recorded. */
export function testCommandResults(
  runs: readonly RecordedTestRun[],
): (item: Pick<ChangeTestItem, "runId" | "commandId">) => TestCommandResult | undefined {
  const results = new Map<string, TestCommandResult>();
  for (const run of runs) {
    const { runId, commands } = commandsOf(run);
    for (const result of commands) results.set(`${runId}\0${result.id}`, result);
  }
  return (item) => results.get(`${item.runId}\0${item.commandId}`);
}

/** A build's runs, oldest first: the ones it replaced, then the newest. */
export function recordedTestRuns(
  history: readonly PipelineValidationSummary[] | undefined,
  newest: ReviewValidationRun | undefined,
): RecordedTestRun[] {
  const earlier = (history ?? []).filter((run) => run.runId !== newest?.id);
  return newest ? [...earlier, newest] : earlier;
}

export interface TestResults {
  /**
   * `counted`: at least one command said how many tests it ran.
   * `none`: no test ran. `unknown`: tests ran, and no total can be given.
   */
  tests:
    | { kind: "counted"; passed: number; failed: number; skipped: number | null; atLeast: boolean }
    | { kind: "none" }
    | { kind: "unknown"; reason: "no-count" | "not-recorded" | "ran-again" };
  /** Test commands that ran and gave no count. */
  uncounted: number;
  suites: { passed: number; failed: number };
  checks: { passed: number; failed: number };
  /** Failures the evidence says the change did not cause. */
  preExisting: number;
  /** Entries without a result, the ones below included. */
  unfinished: number;
  /** Entries a problem on the machine kept from giving a result, before they are a gap. */
  machineProblems: number;
  /** Test gaps (`test-gaps.ts`): none of them passed. */
  gaps: number;
  /** Suites that exited 0 without running a test, in a workflow that does not call it a gap. */
  emptySuites: number;
  /** Files whose every test skipped itself. */
  skippedFiles: number;
  /** Files of which only a part ran, and passed. Absent without any. */
  parts?: number;
  /** Results this version has no word of its own for, by status. */
  other: Record<string, number>;
  /** Running time of the commands that gave these results. */
  durationMs: number;
  /** Nothing is known of these runs any more, only what the list recorded. */
  missingRuns: boolean;
}

/** A build's results, or undefined while its Test step has no list. */
export function buildTestResults(pipeline: {
  changeTests?: ChangeTestState | undefined;
  validationHistory?: readonly PipelineValidationSummary[] | undefined;
  validationRun?: ReviewValidationRun | undefined;
}): TestResults | undefined {
  return pipeline.changeTests
    ? testResults(
        pipeline.changeTests,
        recordedTestRuns(pipeline.validationHistory, pipeline.validationRun),
      )
    : undefined;
}

/**
 * Which of the reported paths is the file `target`. Runners name files from
 * where they ran, so a path that only ends alike counts when it is the only
 * one. Of several, nobody can tell which: undefined.
 */
function reportedFile(reported: readonly string[], target: string): number[] | undefined {
  const paths = reported.map((path) => path.replaceAll("\\", "/").replace(/^(?:\.{1,2}\/)+/, ""));
  const at = (test: (path: string) => boolean) =>
    paths.flatMap((path, index) => (test(path) ? [index] : []));
  const exact = at((path) => path === target);
  if (exact.length > 0) return exact;
  const alike = at((path) => target.endsWith(`/${path}`) || path.endsWith(`/${target}`));
  return alike.length > 1 ? undefined : alike;
}

interface Counted {
  runIndex: number;
  result: TestCommandResult;
  suite: boolean;
  count: Extract<TestCommandCount, { kind: "counted" }>;
}

/**
 * Takes out of each earlier result the files that ran again in a later run,
 * so a test repeated after a fix is counted once, with its last result.
 * Returns false when an earlier result does not say what that file gave.
 */
function withoutRepeats(counted: Counted[], files: { target: string; runIndex: number }[]) {
  let known = true;
  for (const earlier of counted) {
    const summary: ReviewValidationTestSummary | undefined = earlier.result.testSummary;
    const listed = summary?.files ?? [];
    const complete = summary?.files !== undefined && summary.filesOmitted !== true;
    const taken = new Set<number>();
    const names = listed.map(([file]) => file);
    const take = (indexes: readonly number[]) => {
      for (const index of indexes) {
        if (taken.has(index)) continue;
        taken.add(index);
        const [, passed, failed, skipped] = listed[index]!;
        earlier.count.passed -= passed;
        earlier.count.failed -= failed;
        if (earlier.count.skipped !== null) earlier.count.skipped -= skipped;
      }
    };
    for (const later of files) {
      if (later.runIndex <= earlier.runIndex) continue;
      const found = reportedFile(names, later.target);
      if (!found) {
        known = false;
        continue;
      }
      take(found);
      if (found.length > 0 || complete) continue;
      const command = `${earlier.result.command}\n${earlier.result.executedCommand ?? ""}`;
      if (earlier.suite || command.includes(later.target)) known = false;
    }
    // A JUnit report names files from the repository's root, so two of them agree.
    if (summary?.source !== "junit") continue;
    for (const later of counted) {
      if (later.runIndex <= earlier.runIndex || later.result.testSummary?.source !== "junit")
        continue;
      const again = new Set((later.result.testSummary.files ?? []).map(([file]) => file));
      take(names.flatMap((file, index) => (again.has(file) ? [index] : [])));
    }
  }
  return known;
}

/**
 * What a command gave that held only the tests a stopped file still needed, together
 * with those the runs before it finished. Undefined when its own part is not known.
 */
function continuedCount(
  result: TestCommandResult,
  { kept, ran }: NonNullable<ChangeTestItem["continued"]>,
): Pick<Counted, "result" | "count"> | undefined {
  const own: TestCommandCount = ran
    ? { kind: "counted", ...ran, failed: 0, atLeast: false }
    : testCommandCount(result);
  if (own.kind !== "counted") return undefined;
  const count = {
    ...own,
    passed: own.passed + kept.passed,
    skipped: own.skipped === null ? null : own.skipped + kept.skipped,
  };
  const summary = result.testSummary;
  if (summary?.files?.length !== 1) return { result, count };
  // A later run of the file takes all of these out again (`withoutRepeats`).
  const files: typeof summary.files = [
    [summary.files[0]![0], count.passed, count.failed, count.skipped ?? 0],
  ];
  return { result: { ...result, testSummary: { ...summary, files } }, count };
}

/**
 * What a command gave that held only a part of its file. That is the part's own account: a
 * runner may report what it was not asked for as skipped, and a list of a whole package.
 */
function partCount(
  result: TestCommandResult,
  target: string,
  { passed, skipped }: { passed: number; skipped: number },
): Pick<Counted, "result" | "count"> {
  const count = { kind: "counted", passed, skipped, failed: 0, atLeast: false } as const;
  const summary = result.testSummary;
  if (!summary?.files) return { result, count: { ...count } };
  // As in `continuedCount`, a later run of the file takes out what is counted here.
  const names = summary.files.map(([file]) => file);
  const [own] = reportedFile(names, target) ?? [];
  const { filesOmitted: _omitted, ...rest } = summary;
  const files: typeof summary.files = [
    [own === undefined ? target : names[own]!, passed, 0, skipped],
  ];
  return { result: { ...result, testSummary: { ...rest, files } }, count: { ...count } };
}

/** What the runs behind a list's results ran, each test counted once. */
export function testResults(state: ChangeTestState, runs: readonly RecordedTestRun[]): TestResults {
  const order = new Map<string, number>();
  const commandOf = testCommandResults(runs);
  runs.forEach((run, index) => order.set(commandsOf(run).runId, index));
  const results: TestResults = {
    tests: { kind: "none" },
    uncounted: 0,
    suites: { passed: 0, failed: 0 },
    checks: { passed: 0, failed: 0 },
    preExisting: 0,
    unfinished: 0,
    machineProblems: 0,
    gaps: testGapCount(state),
    emptySuites: 0,
    skippedFiles: 0,
    other: {},
    durationMs: 0,
    missingRuns: false,
  };
  const seen = new Set<string>();
  const counted: Counted[] = [];
  const files: { target: string; runIndex: number }[] = [];
  let ranWithoutRecord = 0;
  for (const item of state.items) {
    tally(results, state, item, commandOf(item));
    if (!item.runId || !item.commandId) {
      if (item.kind !== "check" && (item.status === "passed" || item.status === "failed"))
        ranWithoutRecord++;
      continue;
    }
    const key = `${item.runId}\0${item.commandId}`;
    const result = commandOf(item);
    const runIndex = order.get(item.runId);
    if (item.kind === "file" && runIndex !== undefined && item.status !== "pending")
      files.push({ target: item.target, runIndex });
    if (seen.has(key)) continue;
    seen.add(key);
    if (!result || runIndex === undefined) {
      results.missingRuns = true;
      if (item.kind !== "check" && item.status !== "skipped" && item.status !== "pending")
        ranWithoutRecord++;
      results.durationMs += item.durationMs ?? 0;
      continue;
    }
    results.durationMs += result.durationMs;
    if (item.kind === "check") continue;
    if (isPassedPart(item)) {
      const own = partCount(result, item.target, item.part!.passed!);
      counted.push({ runIndex, suite: false, ...own });
      continue;
    }
    if (item.continued) {
      const joined = continuedCount(result, item.continued);
      if (joined) counted.push({ runIndex, suite: false, ...joined });
      else results.uncounted++;
      continue;
    }
    const own = testCommandCount(result);
    if (own.kind === "unknown") results.uncounted++;
    if (own.kind !== "counted") continue;
    counted.push({ runIndex, result, suite: item.kind === "command", count: own });
  }
  results.uncounted += ranWithoutRecord;
  if (!withoutRepeats(counted, files)) {
    results.tests = { kind: "unknown", reason: "ran-again" };
  } else if (counted.length > 0) {
    const total = { passed: 0, failed: 0, skipped: 0 as number | null, atLeast: false };
    for (const { count: own } of counted) {
      total.passed += own.passed;
      total.failed += own.failed;
      total.skipped =
        total.skipped === null || own.skipped === null ? null : total.skipped + own.skipped;
      total.atLeast ||= own.atLeast;
    }
    results.tests = { kind: "counted", ...total, atLeast: total.atLeast || results.uncounted > 0 };
  } else if (results.uncounted > 0) {
    results.tests = {
      kind: "unknown",
      reason: results.uncounted === ranWithoutRecord ? "not-recorded" : "no-count",
    };
  }
  return results;
}

function tally(
  results: TestResults,
  state: ChangeTestState,
  item: ChangeTestItem,
  result: TestCommandResult | undefined,
): void {
  // Neither a pass nor something still open, whatever its status.
  if (item.gap) return;
  if (isPassedPart(item)) {
    results.parts = (results.parts ?? 0) + 1;
    return;
  }
  if (isPreExistingChangeTestFailure(item)) results.preExisting++;
  switch (item.status) {
    case "passed":
    case "failed":
      // The files that failed in a suite answer for it while one of them is open.
      if (item.status === "passed" && !suitePassedWhole(state, item)) return;
      if (item.kind === "command" && result && passedWithoutTests(result)) {
        results.emptySuites++;
        return;
      }
      if (item.kind === "command") results.suites[item.status]++;
      if (item.kind === "check") results.checks[item.status]++;
      return;
    case "pending":
    case "unfinished":
      results.unfinished++;
      if (item.machineProblem) results.machineProblems++;
      return;
    case "skipped":
      if (isSkippedTestFile(item)) results.skippedFiles++;
      return;
    default: {
      // A status of a newer version is named, never taken for a pass.
      const status = String(item.status).replaceAll("-", " ");
      results.other[status] = (results.other[status] ?? 0) + 1;
    }
  }
}

/** The commands of a list that are format, lint or type checks, by their text. */
export function changeTestCheckCommands(state: ChangeTestState | undefined): ReadonlySet<string> {
  return new Set([
    ...(state?.submission?.checks ?? []),
    ...(state?.items ?? []).flatMap((item) => (item.kind === "check" ? [item.target] : [])),
  ]);
}

/**
 * What the tests of one run gave, for a reader who opens an earlier one. The
 * list says which of its commands are checks, and those count no tests.
 */
export function testRunCount(
  run: RecordedTestRun,
  state: ChangeTestState | undefined,
): TestCommandCount {
  const checks = changeTestCheckCommands(state);
  const total: Extract<TestCommandCount, { kind: "counted" }> = {
    kind: "counted",
    passed: 0,
    failed: 0,
    skipped: 0,
    atLeast: false,
  };
  const seen = new Set<TestCommandCount["kind"]>();
  for (const result of commandsOf(run).commands) {
    if (checks.has(result.command)) continue;
    const own = testCommandCount(result);
    seen.add(own.kind);
    if (own.kind !== "counted") continue;
    total.passed += own.passed;
    total.failed += own.failed;
    total.skipped =
      total.skipped === null || own.skipped === null ? null : total.skipped + own.skipped;
    total.atLeast ||= own.atLeast;
  }
  if (seen.has("counted")) return { ...total, atLeast: total.atLeast || seen.has("unknown") };
  if (seen.has("unknown")) return { kind: "unknown" };
  return seen.has("not-run") ? { kind: "not-run" } : { kind: "none" };
}

/** "90 seconds", "3 minutes 5 seconds". */
export function testDurationText(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return "under 1 second";
  if (seconds < 120) return count(seconds, "second");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    return [
      count(minutes, "minute"),
      ...(seconds % 60 ? [count(seconds % 60, "second")] : []),
    ].join(" ");
  }
  const rest = minutes % 60;
  return [count(Math.floor(minutes / 60), "hour"), ...(rest ? [count(rest, "minute")] : [])].join(
    " ",
  );
}

/** Said while tests are queued or running and nothing says yet that none will run. */
export const NO_TEST_RESULT_YET = "No test has a result yet";

/** The leading words: the tests that ran, or that none did or nobody knows. */
export function testResultsHeadline(results: TestResults): string {
  const { tests } = results;
  if (tests.kind === "counted") return `${testCountText(tests)}.`;
  if (tests.kind === "none")
    return ranNoTests(results) ? "No tests ran." : `${NO_TEST_RESULT_YET}.`;
  switch (tests.reason) {
    case "ran-again":
      return "The number of tests is unknown, because some ran again and an earlier run does not list them.";
    case "not-recorded":
      return "The number of tests is unknown: it was not recorded.";
    case "no-count":
      return "The number of tests is unknown: the output does not say how many ran.";
  }
}

const list = (parts: string[]): string =>
  parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "");

/** What else ran, and what gave no result; one sentence each. */
export function testResultsFacts(results: TestResults): string[] {
  const { suites, checks } = results;
  const group = (status: "passed" | "failed") =>
    list([
      ...(suites[status] ? [count(suites[status], "suite")] : []),
      ...(checks[status] ? [count(checks[status], "check")] : []),
    ]);
  const passed = group("passed");
  const failed = group("failed");
  const { gaps, emptySuites, machineProblems } = results;
  const unexplained = results.unfinished - machineProblems;
  return [
    passed ? `${passed} passed.` : "",
    failed ? `${failed} failed.` : "",
    results.preExisting ? `${results.preExisting} failed without this change too.` : "",
    results.tests.kind === "counted" && results.uncounted
      ? `${count(results.uncounted, "command")} did not say how many tests ran.`
      : "",
    results.skippedFiles
      ? `${count(results.skippedFiles, "test file")} skipped ${results.skippedFiles === 1 ? "itself" : "themselves"}.`
      : "",
    results.parts
      ? `${count(results.parts, "test file")} ran only in part, which is no pass of the whole file.`
      : "",
    unexplained ? `${unexplained} without a result.` : "",
    machineProblems ? `${machineProblems} stopped by a problem on this machine.` : "",
    emptySuites ? `${count(emptySuites, "suite")} ran no tests.` : "",
    gaps ? `${gaps} without a pass ${gaps === 1 ? "needs" : "need"} a look.` : "",
    ...Object.entries(results.other).map(([status, value]) => `${value} ${status}.`),
    results.durationMs > 0 ? `${sentence(testDurationText(results.durationMs))}.` : "",
  ].filter(Boolean);
}

const sentence = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** "27 tests passed, 0 failed, 0 skipped. 1 suite and 3 checks passed. 90 seconds." */
export function testResultsText(results: TestResults): string {
  return [testResultsHeadline(results), ...testResultsFacts(results)].join(" ");
}

/**
 * Why no test ran, in the words of whoever decided it; undefined when nobody
 * said. A note says how the list was made, so it is the reason only for a list
 * without a test. Ask only when {@link ranNoTests}.
 */
export function noTestsReason(state: ChangeTestState | undefined): string | undefined {
  // A gap of the list gives the reason itself (`test-gaps.ts`).
  if (!state || state.listGap) return undefined;
  // What the check of the list recorded, for a change that goes on without a test.
  if (state.noTestsReason) return state.noTestsReason;
  const tests = state.items.filter((item) => item.kind !== "check");
  if (tests.some((item) => item.status === "passed" || item.status === "failed"))
    return "The tests that were chosen ran, and their commands found no test.";
  const leftOut = tests.find((item) => item.status === "skipped");
  return (
    state.submission?.noTestsReason ??
    leftOut?.detail ??
    (tests.length === 0 ? state.notes[0] : undefined)
  );
}

/** The results in one line, with the reason when no test ran. `testGapLine` names the gaps. */
export function testResultsLine(state: ChangeTestState, results: TestResults): string {
  const reason = ranNoTests(results) ? noTestsReason(state) : undefined;
  return `${testResultsText(results)}${reason ? ` Why no test ran: ${reason}` : ""}`;
}

/**
 * What a pull request says of the tests: the final result, once and in these
 * words. The full record beside it names each entry; this is the sentence a
 * reader sees first, and no agent has to add anything up.
 */
export function pullRequestResultRule(state: ChangeTestState, results: TestResults): string {
  const reason = ranNoTests(results) ? noTestsReason(state) : undefined;
  return `**Final result**: begin the \`Tests\` section with this sentence, which counts tests and not files, and change no number in it: "${testResultsText(results)}"${
    reason
      ? ` Give the reason no test ran, and do not call it a pass: ${JSON.stringify(reason)}.`
      : ""
  } State the final result only there and only once: do not repeat it elsewhere, do not report an earlier run's failures or missing tests as if they still stood, and do not write that these tests were not run.${
    results.gaps ? " What needs a look did not pass: never count it as passed." : ""
  } A warning listed under \`Needs a look\` is still true, so keep it.`;
}

/** Whether the step ended without running a single test, which is no pass. */
export function ranNoTests(results: TestResults): boolean {
  return results.tests.kind === "none" && results.unfinished === 0;
}
