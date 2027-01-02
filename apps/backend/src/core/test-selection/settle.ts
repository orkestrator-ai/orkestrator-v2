/**
 * Writes a validation run's results onto the entries it was started for.
 *
 * A command's exit status decides whether it passed. The per-test results the
 * worker collected only say which files of a group a failure belongs to, so
 * the next run repeats those files and not the whole group.
 */
import {
  CHANGE_TEST_LIMITS,
  forgetFixAsked,
  isPassedPart,
  isPreExistingChangeTestFailure,
  isSkippedTestFile,
  requiresChangeTests,
  splitSuiteDetail,
  type ChangeTestItem,
  type ChangeTestRun,
  type ChangeTestState,
  type ChangeTestStopCause,
} from "@orkestrator/protocol/change-tests";
import {
  REVIEW_VALIDATION_WORKER_SILENT_MS,
  type ReviewValidationResult,
  type ReviewValidationRun,
  type ReviewValidationTestCase,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { ranWithoutTests } from "@orkestrator/protocol/test-results";
import {
  capacityWaitOf,
  clearCapacityStop,
  hoursText,
  keepUnstarted,
  keepWaiting,
  widerResult,
} from "./capacity.js";
import { CHANGE_TEST_RULES_FILE } from "./config.js";
import {
  causeOfCheck,
  causeOfFailures,
  MORE_THAN_NAMED,
  type TestVerdict as Verdict,
} from "./failure-cause.js";
import {
  failingNames,
  judgeClaims,
  judgeWithMachine,
  missingWords,
  noteFailures,
  samePath,
  seenTests,
  vanishedFailures,
  type SeenTests,
} from "./failing-tests.js";
import {
  lackingOnMachine,
  MISSED_GROUPS_LIMITATION,
  MISSING_TOOL_LIMITATION,
  NO_TESTS_LIMITATION,
} from "./missing-tool.js";
import {
  continuedCommand,
  continuedDetail,
  doneFileLists,
  dropSettledPartials,
  isOwed,
  isSpent,
  keepPartialRuns,
  markContinued,
  partialOf,
  readContinuedRun,
  renewPartialRuns,
  unmarkContinued,
  withListedFiles,
  type AfterRun,
} from "./partial-runs.js";
import type { PlannedTestRun } from "./planner.js";
import { keepPassesBesideSkips, skipCheckGoesOn } from "./skip-check.js";
import { markPartStarted, partCommand, readPart, runWhole, unmarkParts } from "./test-parts.js";
import { fromCwd, testRunnerAdapter } from "./test-runners.js";

/** Runs a test that gives no result may have at one commit. */
export const MAX_TEST_RUN_ATTEMPTS = 3;
/** Runs a command may have at one commit that all end at the same time limit. */
export const MAX_TIMED_OUT_RUNS = 2;
/** The error of a run whose worker is certainly gone, as after a restart of the machine. */
export const LOST_WORKER =
  "The test runner stopped before this finished, for example because the machine restarted.";
/** The error of a run whose worker still had a process but gave no sign of life for too long. */
export const SILENT_WORKER = `The test runner did not answer for ${hoursText(REVIEW_VALIDATION_WORKER_SILENT_MS)}, so it was ended before this finished.`;
const lostWorkerError = (run: ReviewValidationRun): string | undefined =>
  [LOST_WORKER, SILENT_WORKER].find((error) => error === run.error);
/** Output this recent when the limit ended a command shows that it was still working. */
const PROGRESS_WINDOW_MS = 5 * 60_000;

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;
const NOTHING_TESTED = "The command exited 0, so nothing was tested.";
const ALL_SKIPPED = "Every test in this file skipped itself.";
const SKIP_IN_DOUBT =
  "Its tests passed, but its command failed and no test says why. A file beside it skipped itself, and runs alone to show whether that is the reason.";
const SKIP_UNCLEAR = "Its command failed, perhaps only because another file in it skipped itself.";
const SKIP_NO_REASON =
  "Its command failed, and the file that skipped itself beside it was not shown to be the reason.";
const SKIP_CONTROL =
  "It passed in a command that failed, so it runs alone to show whether the runner succeeds without the file that skipped itself.";
const SKIP_CHECK =
  "Its command failed although no test in it did, so it runs alone to show whether its skip is why.";

/** Writes an outcome's words onto an entry, cut to what a record may hold. */
function noteWords(
  item: ChangeTestItem,
  { detail, machineProblem }: Pick<ChangeTestItem, "detail" | "machineProblem">,
): void {
  if (detail) item.detail = clip(detail, CHANGE_TEST_LIMITS.note);
  if (machineProblem) item.machineProblem = clip(machineProblem, CHANGE_TEST_LIMITS.note);
}

function settle(
  item: ChangeTestItem,
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  outcome: Pick<ChangeTestItem, "status"> &
    Partial<
      Pick<
        ChangeTestItem,
        "verdict" | "alreadyBroken" | "causeTried" | "detail" | "durationMs" | "machineProblem"
      >
    >,
  /** The failing tests behind a failure, when they are known by name. */
  seen?: SeenTests,
  before = item.failures,
): void {
  delete item.gap;
  delete item.causeTried;
  delete item.unrepaired;
  delete item.machineProblem;
  delete item.verdict;
  delete item.alreadyBroken;
  delete item.detail;
  delete item.failedFiles;
  delete item.continued;
  delete item.part?.run;
  delete item.part?.passed;
  if (outcome.status === "failed") runWhole(item, "It failed before.");
  item.status = outcome.status;
  item.headRef = run.plan.headRef;
  item.runId = run.id;
  item.commandId = result.id;
  item.durationMs = Math.round(outcome.durationMs ?? result.durationMs);
  if (outcome.verdict) item.verdict = outcome.verdict;
  if (outcome.verdict === "undetermined" && outcome.causeTried)
    item.causeTried = clip(outcome.causeTried, CHANGE_TEST_LIMITS.note);
  if (
    outcome.status === "passed" ||
    (outcome.status === "failed" && outcome.verdict === "unrelated")
  ) {
    delete item.caused;
    delete item.failures;
  } else if (outcome.status === "failed" && !(seen && noteFailures(item, seen, before))) {
    // An empty or unclear rerun does not show that the change no longer breaks it.
    if (outcome.verdict === "related") item.caused = true;
  }
  if (outcome.alreadyBroken) item.knownBroken = true;
  else if (outcome.status === "passed" || outcome.status === "failed") delete item.knownBroken;
  // A pass ends what was tried for an earlier problem of the machine.
  if (outcome.status === "passed") delete item.machineRetried;
  if (outcome.status === "passed" || outcome.status === "failed") delete item.skipCheck;
  delete item.besideSkip;
  delete item.capacityWaitMs;
  delete item.unstarted;
  if (!TIMED_OUT.test(result.limitation?.trim() ?? "")) delete item.timedOut;
  if (outcome.alreadyBroken) item.alreadyBroken = true;
  noteWords(item, outcome);
}

/** Why a command gave no result that lies with the command, a stop by a person or the commit. */
const NOT_THE_MACHINE =
  /^(?:Validation command timed out|Validation command produced no output|Validation output limit|Validation command was interrupted|Validation working directory|Stopped by the user|Covering validation|A prerequisite did not pass|One or more groups|Repository HEAD)/;

const TIMED_OUT = /^Validation command timed out/;

/** Whether a group of this command failed while others had not run at all. */
const missedGroups = (result: ReviewValidationResult): boolean =>
  result.status === "failed" &&
  (result.limitation?.trim() ?? "").startsWith(MISSED_GROUPS_LIMITATION);

/**
 * Notes that a command reached its time limit, and says how far it got. Run
 * again unchanged at the same commit it would most likely end the same way, so
 * {@link requeueUnfinished} allows that once. A longer limit is a change.
 */
function noteTimeout(
  item: ChangeTestItem,
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
): void {
  const limitMs = run.plan.commands.find((command) => command.id === result.id)?.timeoutMs;
  if (limitMs === undefined) return;
  const { headRef } = run.plan;
  const before = item.timedOut;
  const runs = before?.headRef === headRef && limitMs <= before.limitMs ? before.runs + 1 : 1;
  item.timedOut = { headRef, limitMs, runs };
  const ended = result.executionUpdatedAt
    ? Date.parse(result.executionUpdatedAt)
    : Date.parse(result.startedAt ?? "") + result.durationMs;
  const silentMs = Math.max(0, ended - Date.parse(result.lastOutputAt ?? ""));
  const counts = report?.summary;
  const tests = result.testsRun ?? (counts ? counts.passed + counts.failed : undefined);
  const progress =
    silentMs <= PROGRESS_WINDOW_MS
      ? "It was still making progress"
      : Number.isFinite(silentMs)
        ? `It had printed nothing for ${hoursText(silentMs)}`
        : "It had printed nothing";
  item.detail = clip(
    `Too long for its time limit of ${hoursText(limitMs)}${runs > 1 ? `, ${runs} times at this commit` : ""}. ${progress} when it was stopped${tests ? `, after ${tests.toLocaleString("en-US")} ${tests === 1 ? "test" : "tests"}` : ""}. Give it a longer limit under \`timeLimits\` in \`${CHANGE_TEST_RULES_FILE}\`, or split it.`,
    CHANGE_TEST_LIMITS.note,
  );
}

/** Whether another unchanged run at this commit would only reach the same limit again. */
const tooLong = (item: ChangeTestItem): boolean =>
  item.timedOut !== undefined &&
  item.timedOut.headRef === item.headRef &&
  item.timedOut.runs >= MAX_TIMED_OUT_RUNS;

/** Whether the per-test results hold a failure of their own. */
const showsFailure = (report: ReviewValidationTestReport | undefined): boolean =>
  (report?.summary?.failed ?? 0) > 0 ||
  failedVerdicts(report).length > 0 ||
  (report?.tests ?? []).some((test) => test.status === "failed");

/** Whether the report holds a failure, or the output names one outside any test. */
const showsAnyFailure = (report: ReviewValidationTestReport | undefined): boolean =>
  showsFailure(report) || report?.outsideTests === true;

/** Whether a command failed while neither its complete report nor its output holds a failure. */
const failedWithoutFailure = (
  result: ReviewValidationResult,
  report: ReviewValidationTestReport | undefined,
): boolean =>
  result.status === "failed" &&
  !missedGroups(result) &&
  report?.summary?.source === "junit" &&
  !report.summary.partial &&
  !report.summary.lowerBound &&
  report.omitted === 0 &&
  !showsAnyFailure(report) &&
  (result.testSummary?.failed ?? 0) === 0;

/** Ends what is said of a command that seems to have stopped for a tool, without proof. */
const UNCONFIRMED = "Nothing confirms that only a missing tool stopped it.";

/**
 * What this machine lacks for a command that ran, in words: what the command's
 * own output names, once that was looked up, or Docker that cannot be used. The
 * worker's word on a missing tool is no proof, because it only read the output
 * and the exit code, so it never counts without that look.
 */
function lackedBy(
  { limitation }: ReviewValidationResult,
  report: ReviewValidationTestReport | undefined,
): string | undefined {
  const stopped = report?.stoppedBy;
  if (stopped && !stopped.refused) return missingWords(stopped.missing);
  const said = lackingOnMachine(limitation);
  return said && MISSING_TOOL_LIMITATION.test(said) ? undefined : said;
}

/**
 * What to say of a failed command that seems to have stopped for something
 * missing while no look proves it: the look refused it, or there was nothing to
 * look up. It stays a failure, and a part of it may not have run.
 */
function unconfirmedStop(
  result: ReviewValidationResult,
  report: ReviewValidationTestReport | undefined,
): string | undefined {
  if (result.status !== "failed" || lackedBy(result, report) !== undefined) return undefined;
  const code = `Exit code ${result.exitCode}.`;
  if (report?.stoppedBy?.refused) return `${code} ${report.stoppedBy.refused}`;
  const said = MISSING_TOOL_LIMITATION.exec(result.limitation?.trim() ?? "")?.[0];
  if (!said) return undefined;
  const name = /`[^`]+`/.exec(said)?.[0];
  return `${code} ${name ? `Its output says that ${name} is missing. ` : ""}${UNCONFIRMED}`;
}

/**
 * What on the machine kept a command from giving a result: a missing tool,
 * Docker that cannot be used, a lost worker, a run that was cut off. Undefined
 * for everything a repair of the code or a person's stop explains.
 */
function machineProblemOf(
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
): string | undefined {
  const limitation = result.limitation?.trim() ?? "";
  if (result.status === "failed") {
    // Only a failure explains the exit status. Tests that passed before a later
    // part missed its tool or Docker leave that part without a result. The
    // result keeps its own count, for when the detailed report cannot be read.
    return showsFailure(report) || (result.testSummary?.failed ?? 0) > 0
      ? undefined
      : lackedBy(result, report);
  }
  if (result.status === "passed" || result.status === "skipped") return undefined;
  if (run.status === "cancelled" || /HEAD changed/.test(run.error ?? "")) return undefined;
  if (NOT_THE_MACHINE.test(limitation)) return undefined;
  if (limitation && !limitation.startsWith("Validation was cancelled")) return limitation;
  return run.error?.trim() || "The test runner stopped before this finished.";
}

/**
 * Whether a command is known to have executed no test; undefined when nothing
 * says. The shown counts read the same record (`test-results.ts`), so a command
 * judged here to have run nothing is never shown as a pass.
 */
function ranNoTests(
  result: ReviewValidationResult,
  report?: ReviewValidationTestReport,
): boolean | undefined {
  const testSummary = report?.summary ?? result.testSummary;
  const known = ranWithoutTests({ ...result, ...(testSummary ? { testSummary } : {}) });
  if (known !== undefined) return known;
  // The counts could not be collected, but the worker saw the runner say it.
  return /\b(?:ran no tests|no tests ran)\b/i.test(result.limitation ?? "") ? true : undefined;
}

/** How a command that names its tests was planned, before its files were filled in. */
type PlannedFiles = NonNullable<ChangeTestRun["partable"]>[number];

/** The one listed file each result of a command belongs to; a result without one is left out. */
type ResultOwners = ReadonlyMap<ReviewValidationTestCase, ChangeTestItem>;

/**
 * Finds the file of each result. A path can fit several files, as `src/a.test.ts` also fits
 * `nested/src/a.test.ts`. It then belongs to the one it names in full, or to none: otherwise
 * the skip of one file would excuse another one in which no test was found.
 */
function ownersOf(
  items: readonly ChangeTestItem[],
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
  planned: PlannedFiles | undefined,
): ResultOwners {
  const cwd = run.plan.commands.find((command) => command.id === result.id)?.cwd ?? ".";
  // unittest names a class, which only its adapter can tell the file of.
  const adapter = planned && testRunnerAdapter(planned.command);
  const owners = new Map<ReviewValidationTestCase, ChangeTestItem>();
  for (const test of report?.tests ?? []) {
    if (test.file === null) continue;
    const fitting = items.filter(
      ({ target }) =>
        samePath(test.file, target) || adapter?.isOf(test, fromCwd(cwd, target), target) === true,
    );
    const file = test.file.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
    // A report's paths were read from the top of the repository, printed ones were not.
    const named = (target: string): string =>
      report!.summary?.source === "junit" ? target : fromCwd(cwd, target);
    const owner =
      fitting.length > 1 ? fitting.find(({ target }) => named(target) === file) : fitting[0];
    if (owner) owners.set(test, owner);
  }
  return owners;
}

/**
 * Whether a result names a test file, and not a package or a class as Go and many JUnit
 * reports do. A Go package may end like a file: `github.com/nats-io/nats.go`.
 */
function namesTestFile({ file, runner }: ReviewValidationTestCase, target: string): boolean {
  if (file === null || runner === "go") return false;
  const extension = /\.\w+$/.exec(target)?.[0];
  return (
    /\.(?:[cm]?[jt]sx?|py|rb|php|exs|go|rs)$/i.test(file) ||
    (extension !== undefined && file.endsWith(extension))
  );
}

/**
 * The files of a command in which every test it found skipped itself, when the runner
 * accepted that. The worker still fails such a command, because nothing was tested, so its
 * status says nothing about them. Empty unless the whole account shows it: a run that found
 * no test, a cut report and any sign of a failure are judged as before. `owners` is absent
 * when a test ran, or when nothing says whether one did.
 */
function skippedByThemselves(
  items: readonly ChangeTestItem[],
  result: ReviewValidationResult,
  report: ReviewValidationTestReport | undefined,
  planned: PlannedFiles | undefined,
  owners: ResultOwners | undefined,
): ReadonlySet<ChangeTestItem> {
  const summary = report?.summary;
  const accepted =
    (result.status === "passed" || result.status === "failed") && result.exitCode === 0;
  if (
    !accepted ||
    !summary ||
    summary.skipped === 0 ||
    summary.partial ||
    summary.lowerBound ||
    report.omitted > 0 ||
    showsAnyFailure(report) ||
    !owners
  ) {
    return new Set();
  }
  // Totals, a package or a class name no file, so they speak only for one that had the
  // command to itself. A package's unit tests are listed under the file it starts with,
  // whichever they are in.
  const allOfThem =
    planned?.package === true ||
    (items.length === 1 && !report.tests.some((test) => namesTestFile(test, items[0]!.target)));
  return new Set(allOfThem ? items : owners.values());
}

export const UNKNOWN_COUNT = "How many tests ran is unknown.";

function fileDuration(cases: ReviewValidationTestCase[]): number | undefined {
  const timed = cases.filter((test) => test.durationMs !== undefined);
  return timed.length ? timed.reduce((sum, test) => sum + test.durationMs!, 0) : undefined;
}

/** How the validation worker words the two skips that need no run of their own. */
const COVERED_BY = /^Covered by ([A-Za-z0-9_-]+) \(/;
const ON_DEMAND_NOT_RUN = "On demand, not run:";

/** The passed command whose run included this skipped one. */
function coveringResult(
  result: ReviewValidationResult,
  run: ReviewValidationRun,
): ReviewValidationResult | undefined {
  const id =
    result.status === "skipped" ? COVERED_BY.exec(result.limitation?.trim() ?? "")?.[1] : undefined;
  return run.results.find(
    (candidate) =>
      candidate.id === id &&
      candidate.status === "passed" &&
      // A replacement that ran in its place covers less.
      (candidate.executedCommand === undefined || candidate.executedCommand === candidate.command),
  );
}

/** What a suite the project's rules left out means for the reader, or undefined. */
export function leftOutSuiteNote(item: ChangeTestItem): string | undefined {
  return item.kind !== "file" && item.status === "skipped"
    ? clip(
        `\`${clip(item.target, 200)}\`: ${item.detail ?? "not run for this change."}`,
        CHANGE_TEST_LIMITS.note,
      )
    : undefined;
}

const failedVerdicts = (report: ReviewValidationTestReport | undefined): Verdict[] =>
  (report?.verdicts ?? []).filter((entry) => entry.outcome === "failed");

/** Whether something in the command failed that no named test accounts for. */
function hasUnexplainedFailure(report: ReviewValidationTestReport | undefined): boolean {
  return (
    report?.unattributed === true ||
    report?.summary?.partial === true ||
    (report?.summary?.failed ?? 0) > failedVerdicts(report).length
  );
}

/**
 * What the runner showed of this test's file, `fileComplete`. Where only the next
 * file starting shows that it was done, that one has to be asked for as well, from
 * the same folder: a test may run other test files itself.
 */
function shownComplete(
  test: ReviewValidationTestCase,
  target: string,
  asked: readonly ChangeTestItem[],
): boolean | undefined {
  if (test.nextFile === undefined) return test.fileComplete;
  const [file, next] = [test.file ?? "", test.nextFile].map((name) => name.replace(/^\.\//, ""));
  if (!target.endsWith(file!)) return false;
  const nextTarget = target.slice(0, target.length - file!.length) + next;
  return asked.some((item) => item.target === nextTarget) && test.fileComplete;
}

/**
 * Whether only a part of a file's tests may have run. One a stopped command left
 * needs proof that it was done, by its own path (`isFile`): a complete report, or
 * the runner's word for this file. A command that ended by itself, as after a
 * crash, loses only a file its runner is known to have left partway.
 */
function ranPartly(
  cases: ReviewValidationTestCase[],
  target: string,
  asked: readonly ChangeTestItem[],
  result: ReviewValidationResult,
  completeReport: boolean,
  isFile: (test: ReviewValidationTestCase) => boolean,
): boolean {
  if (result.status === "passed") return false;
  return cases.some((test) => {
    const shown = shownComplete(test, target, asked);
    if (result.status === "failed") return shown === false;
    return !(shown ?? completeReport) || !isFile(test);
  });
}
/** Two packages can each have a file of the reported name. */
const fitsOne = (reported: string | null, items: readonly ChangeTestItem[]): boolean =>
  items.filter((item) => samePath(reported, item.target)).length === 1;
const RAN_PARTLY = "Not all of its tests ran.";

function settleCommand(
  items: ChangeTestItem[],
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
  strict: boolean,
  claims: ChangeTestState["cannotRunHere"],
  planned?: PlannedFiles,
): void {
  const lacked = strict ? lackedBy(result, report) : undefined;
  const unconfirmed = strict ? unconfirmedStop(result, report) : undefined;
  // A look on the machine knows better than what the worker read from the output.
  const said = result.limitation?.trim();
  const limitation =
    unconfirmed ?? (lacked && MISSING_TOOL_LIMITATION.test(said ?? "") ? lacked : said);
  const covering = coveringResult(result, run);
  // Only a test has to run tests; a type check passes without any.
  const judgesTests = strict && items.some((item) => item.kind !== "check");
  const settleWithoutTests = (why: string, untested = items): void => {
    for (const item of untested) {
      settle(item, result, run, {
        status: "failed",
        verdict: "undetermined",
        detail: `Ran no tests. ${why}`,
      });
    }
  };
  if (covering) {
    if (judgesTests && ranNoTests(covering)) {
      settleWithoutTests(`\`${covering.command}\` ran in its place and exited 0 without any.`);
      return;
    }
    for (const item of items) {
      settle(item, result, run, {
        status: "passed",
        detail: `Ran as part of \`${covering.command}\`.`,
      });
      delete item.durationMs;
    }
    return;
  }
  if (result.status === "skipped" && limitation?.startsWith(ON_DEMAND_NOT_RUN)) {
    for (const item of items) settle(item, result, run, { status: "skipped", detail: limitation });
    return;
  }
  const machineProblem = strict ? machineProblemOf(result, run, report) : undefined;
  const ended = !machineProblem && (result.status === "passed" || result.status === "failed");
  const none = judgesTests && ended ? ranNoTests(result, report) : false;
  const files = items.every((item) => item.kind === "file");
  // A report that names its skipped tests says it per file, below.
  if (none && result.exitCode === 0 && !(files && report?.tests.length)) {
    settleWithoutTests(NOTHING_TESTED);
    return;
  }
  const uncounted =
    judgesTests && none === undefined && result.status === "passed"
      ? { detail: UNKNOWN_COUNT }
      : {};
  if (!ended && !(files && report?.tests.length)) {
    for (const item of items) {
      settle(item, result, run, {
        status: "unfinished",
        detail:
          machineProblem ??
          (limitation ||
            (result.status === "skipped"
              ? "The runner skipped this command."
              : "The run stopped before this finished.")),
        machineProblem,
      });
    }
    return;
  }
  const verdicts = failedVerdicts(report);
  if (!files) {
    const judgement = causeOfFailures(verdicts);
    // Beside a failure what the machine lacks still kept a part of the command
    // from running, and so may what only seems to be missing.
    const missing = missedGroups(result) ? `${limitation}.` : (lacked ?? unconfirmed);
    // Failures only the result's own count knows. Said first, so that the entry
    // does not read as one that only lacked its tool or Docker.
    const unnamed =
      verdicts.length === 0 && (lacked ?? unconfirmed ?? lackingOnMachine(limitation)) !== undefined
        ? (report?.summary?.failed ?? result.testSummary?.failed ?? 0)
        : 0;
    const seen = strict ? seenTests(report, claims) : undefined;
    for (const item of items) {
      if (result.status === "passed") {
        settle(item, result, run, {
          status: "passed",
          ...(item.kind === "check" ? {} : uncounted),
        });
        continue;
      }
      const machine = judgeWithMachine(
        seen,
        item.failures,
        missedGroups(result) ? limitation : unconfirmed,
      );
      // Where a part of the command never ran, more is wrong than what fails anyway.
      if (machine && !(machine.verdict === "unrelated" && missing)) {
        // Another part of the command ended for a tool of its own.
        const field = machine.machineProblem ? "machineProblem" : "detail";
        if (lacked && !machine[field]?.includes(lacked)) machine[field] += ` ${lacked}`;
        const known = machine.verdict === "unrelated" ? judgement : {};
        settle(item, result, run, { status: "failed", ...known, ...machine }, seen);
        continue;
      }
      const explained =
        item.kind === "check" && strict && !missedGroups(result)
          ? causeOfCheck(
              report?.check,
              // What is unexplained can add to the failure but never excuse it.
              judgement.verdict === "unrelated" && hasUnexplainedFailure(report)
                ? { verdict: "undetermined" }
                : judgement,
              limitation || `Exit code ${result.exitCode}.`,
            )
          : undefined;
      if (explained) {
        // It answers as a whole: what is wrong need not be one of the tests it names.
        // Those the change broke as well are named too, so that Fix gets both.
        const stop = /[.!?…]$/.test(explained.detail) ? "" : ".";
        const detail =
          judgement.verdict === "related"
            ? `${explained.detail}${stop} ${failingNames(verdicts.map((entry) => entry.name))}.`
            : explained.detail;
        settle(item, result, run, { status: "failed", ...explained, detail });
        continue;
      }
      const named = verdicts.map((entry) => entry.name);
      settle(
        item,
        result,
        run,
        {
          status: "failed",
          // Failures no test explains (a type or lint error, a crash) stay open,
          // even beside named ones the change did not cause.
          ...(judgement.verdict === "unrelated" && (missing || hasUnexplainedFailure(report))
            ? { verdict: "undetermined" as const, causeTried: MORE_THAN_NAMED }
            : judgement),
          detail:
            named.length > 0
              ? `${failingNames(named)}${missing ? `. ${missing}` : ""}`
              : unnamed > 0
                ? `${unnamed} ${unnamed === 1 ? "test" : "tests"} failed, but no name was recorded. ${limitation || lacked}`
                : limitation === NO_TESTS_LIMITATION
                  ? `${limitation}. Exit code ${result.exitCode}.`
                  : limitation || `${none ? "Ran no tests. " : ""}Exit code ${result.exitCode}.`,
        },
        seen,
      );
    }
    return;
  }

  const complete =
    report?.summary?.source === "junit" && !report.summary.partial && report.omitted === 0;
  const owners =
    ranNoTests(result, report) === true ? ownersOf(items, result, run, report, planned) : undefined;
  const casesOf = new Map(
    items.map((item) => [
      item.id,
      (report?.tests ?? []).filter(
        (test) => samePath(test.file, item.target) && (!owners || owners.get(test) === item),
      ),
    ]),
  );
  const anyMatched = [...casesOf.values()].some((cases) => cases.length > 0);
  const isFile = (test: ReviewValidationTestCase): boolean => fitsOne(test.file, items);
  const skippedThemselves = skippedByThemselves(items, result, report, planned, owners);
  let explained = false;
  const missed: ChangeTestItem[] = [];
  for (const item of items) {
    const cases = casesOf.get(item.id)!;
    const own = verdicts.filter((entry) => samePath(entry.file, item.target));
    const failing = cases.filter((test) => test.status === "failed");
    const durationMs = fileDuration(cases);
    if (skippedThemselves.has(item)) {
      settle(item, result, run, { status: "skipped", durationMs, detail: ALL_SKIPPED });
    } else if (result.status !== "passed" && (failing.length > 0 || own.length > 0)) {
      // A test the runner passed on a retry has no failed verdict of its own.
      explained = true;
      settleFailedFile(item, result, run, report, strict, claims, durationMs);
    } else if (ranPartly(cases, item.target, items, result, complete, isFile)) {
      settle(item, result, run, {
        status: "unfinished",
        detail: limitation ? `${RAN_PARTLY} ${limitation}` : RAN_PARTLY,
        machineProblem,
      });
    } else if (cases.length > 0) {
      const skipped = cases.every((test) => test.status === "skipped");
      settle(item, result, run, {
        status: skipped ? "skipped" : "passed",
        durationMs,
        ...(skipped ? { detail: ALL_SKIPPED } : {}),
      });
    } else if (result.status === "passed" && !(complete && anyMatched)) {
      // Without a name its tests may be among those that skipped themselves, or be none.
      if (none) settleWithoutTests(NOTHING_TESTED, [item]);
      else settle(item, result, run, { status: "passed", ...uncounted });
    } else if (missedGroups(result)) {
      missed.push(item);
    } else {
      settle(item, result, run, {
        status: "unfinished",
        detail:
          result.status === "passed"
            ? "The run passed, but it reported no test from this file."
            : limitation || "The run reported no result for this file.",
        machineProblem,
      });
    }
  }
  for (const item of missed) {
    // The failure is another file's, so this one only never got its turn.
    if (explained) keepWaiting(item, result);
    else settle(item, result, run, { status: "unfinished", detail: limitation });
  }
  if (result.status !== "failed" || explained) return;
  // The worker failed it only because nothing was tested, which each file says itself.
  if (items.every((item) => skippedThemselves.has(item))) return;
  // The command failed and no test says why: a file that did not load, a
  // crash, or a runner that names nothing. Every file it left without a
  // result has to answer for it, or all of them when each one passed.
  const open = items.filter((item) => item.status === "unfinished");
  const skipped = items.filter((item) => item.status === "skipped");
  const passed = items.filter((item) => item.status === "passed");
  const whole = !machineProblem && open.length === 0 && complete;
  // A runner may refuse a file that skipped itself, which looks the same as a
  // crash. The skipped file has no pass either way.
  if (whole && skipped.length > 0 && !showsAnyFailure(report)) {
    doubtPasses(passed, skipped, result, run, report);
    return;
  }
  // Beside a failure of its own, such as an error outside any test, a file that
  // skipped itself still tested nothing. Without a pass it answers all the same:
  // nothing else would keep that failure.
  const answers = whole && passed.length > 0 ? passed : items;
  for (const item of open.length > 0 ? open : answers) {
    if (machineProblem) {
      settle(item, result, run, { status: "unfinished", detail: machineProblem, machineProblem });
      continue;
    }
    settle(item, result, run, {
      status: "failed",
      ...causeOfFailures([]),
      detail: `${whole && skipped.includes(item) ? `${ALL_SKIPPED} ` : ""}The command failed without naming a failing test. ${limitation || `Exit code ${result.exitCode}.`}`,
    });
  }
}

/**
 * Puts the passes of such a command in doubt, and starts the check that settles
 * them (`skip-check.ts`). Where running the skipped files apart cannot decide,
 * the others run again without them at once.
 */
function doubtPasses(
  passed: ChangeTestItem[],
  skipped: ChangeTestItem[],
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
): void {
  if (passed.length === 0) return;
  const { exitCode } = result;
  // A signal ended a command with a code above 128, and no runner reports a skip so.
  const check =
    exitCode !== null && exitCode <= 128 && failedWithoutFailure(result, report)
      ? { runId: run.id, commandId: result.id, exitCode }
      : undefined;
  // One already apart that still shares a command cannot run apart: its runner
  // takes a whole package. A single pass gains nothing from a run beside its own.
  const separates = passed.length > 1 && !skipped.some((item) => item.skipCheck);
  // The shortest one stands for the runner's normal end.
  const control = passed.reduce((shortest, item) =>
    (item.durationMs ?? 0) < (shortest.durationMs ?? 0) ? item : shortest,
  );
  for (const item of passed) {
    const { durationMs } = item;
    settle(item, result, run, {
      status: "unfinished",
      detail: check && separates ? SKIP_IN_DOUBT : SKIP_UNCLEAR,
      durationMs,
    });
    if (check && separates && item !== control) {
      item.besideSkip = { skipped: skipped.map(({ id }) => id), control: control.id };
    }
  }
  if (!check) return;
  for (const item of skipped) item.skipCheck = check;
  // The check costs none of the tries: each file that skipped itself starts one
  // at most, because it does not run beside the others again.
  if (!separates) {
    requeue(passed, () => SKIP_UNCLEAR);
    return;
  }
  requeue([control], () => SKIP_CONTROL);
  requeue(skipped, () => SKIP_CHECK);
  for (const item of [control, ...skipped]) delete item.detail;
}

/** Notes whether files that ran apart for their skip failed as their command did before. */
function noteRefusedSkips(
  own: ChangeTestItem[],
  result: ReviewValidationResult,
  report: ReviewValidationTestReport | undefined,
): void {
  const refused =
    own.every((item) => isSkippedTestFile(item) && item.skipCheck?.exitCode === result.exitCode) &&
    failedWithoutFailure(result, report) &&
    // A command that runs a whole package says nothing about these files alone.
    report!.tests.every((test) => test.status === "skipped");
  for (const item of own) {
    if (!item.skipCheck) continue;
    const { refused: _before, ...check } = item.skipCheck;
    item.skipCheck = refused ? { ...check, refused } : check;
  }
}

/** Settles a file whose own tests failed, alone or as a part of a suite. */
function settleFailedFile(
  item: ChangeTestItem,
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
  strict: boolean,
  claims: ChangeTestState["cannotRunHere"],
  durationMs?: number,
  before = item.failures,
): void {
  const seen = strict ? seenTests(report, claims, item.target) : undefined;
  const own = failedVerdicts(report).filter((entry) => samePath(entry.file, item.target));
  const failing = (report?.tests ?? []).filter(
    (test) => test.status === "failed" && samePath(test.file, item.target),
  );
  const machine = judgeWithMachine(seen, before);
  settle(
    item,
    result,
    run,
    {
      status: "failed",
      ...(!machine || machine.verdict === "unrelated" ? causeOfFailures(own) : {}),
      ...(machine ?? {
        detail: failingNames([...own, ...failing].map((entry) => entry.name)),
      }),
      durationMs,
    },
    seen,
    before,
  );
}

/** Why a file is on the list that only a suite's failure put there. */
export const suiteFailureReason = (suite: string): string =>
  clip(`Failed in \`${suite}\`.`, CHANGE_TEST_LIMITS.reason);

/** The failing test files a suite's triage named, by repository path. */
function suiteFailures(report: ReviewValidationTestReport | undefined): Set<string> | null {
  const failed = failedVerdicts(report);
  // Only a complete account may replace the suite's own failure. A list cut at
  // its bound still is one: failures are kept first, and the summary counts
  // them all. Files it does not show are settled as such (`settleCovered`).
  if (
    failed.length === 0 ||
    failed.some((entry) => !entry.file) ||
    report?.summary?.source !== "junit" ||
    hasUnexplainedFailure(report)
  ) {
    return null;
  }
  const files = new Set(failed.map((entry) => entry.file!));
  // Nor may they stand for another file that was left partway.
  return report.tests.some((test) => test.fileComplete === false && !files.has(test.file ?? ""))
    ? null
    : files;
}

/**
 * A failed suite whose named files explain the whole failure is replaced by
 * those files, so a repair repeats them and not the suite. The suite entry
 * stays as run, with a note of what failed in it. Any other failed suite stays
 * failed and runs again after the repair, also one that answers for a test which
 * is gone while no file is left to answer for it.
 */
function splitSuiteFailure(
  state: ChangeTestState,
  suite: ChangeTestItem,
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
  strict: boolean,
): void {
  // A machine that lacks what every failing test needs is one gap, not one per file.
  const failures = suite.machineProblem ? null : suiteFailures(report);
  if (!failures) return;
  const claims = state.cannotRunHere;
  const seen = strict ? seenTests(report, claims) : undefined;
  if (seen && losesGone(suite, seen)) return;
  let nextId = Math.max(0, ...state.items.map((item) => Number(item.id.slice(1)) || 0));
  const files: ChangeTestItem[] = [];
  for (const file of failures) {
    let item = state.items.find((entry) => entry.kind === "file" && entry.target === file);
    if (!item) {
      nextId += 1;
      item = {
        id: `t${nextId}`,
        kind: "file",
        target: file,
        addedBy: "orkestrator",
        reason: suiteFailureReason(suite.target),
        status: "pending",
        attempts: 1,
      };
      state.items.push(item);
    }
    const known = suite.failures?.filter((failure) => failure.file === file) ?? [];
    settleFailedFile(
      item,
      result,
      run,
      report,
      strict,
      claims,
      undefined,
      // An entry of its own that answers as a whole goes on doing so.
      item.caused && !item.failures ? undefined : [...(item.failures ?? []), ...known],
    );
    files.push(item);
  }
  // The suite failed because of the change before, and nothing shows that these
  // are other failures: they answer for it now, unless one of them already does.
  // Where its tests are known by name, that is only so for one that is gone.
  const owed = suite.caused && (!seen || !suite.failures || hasGone(suite, seen, files));
  if (owed && !files.some((item) => item.verdict === "related")) {
    for (const item of files) if (item.verdict === "undetermined") item.caused = true;
  }
  settle(suite, result, run, {
    status: "passed",
    detail: splitSuiteDetail(failures.size),
  });
  if (files.some((item) => item.alreadyBroken)) suite.knownBroken = true;
  if (files.length <= CHANGE_TEST_LIMITS.splitFiles) {
    suite.failedFiles = files.map((item) => item.target);
  }
}

/** Whether a test this suite answered for is gone, and none of its files answers for it. */
const hasGone = (suite: ChangeTestItem, seen: SeenTests, files: ChangeTestItem[]): boolean =>
  vanishedFailures(suite.failures, seen).some(
    (failure) => !files.some((item) => item.caused && item.target === failure.file),
  );

/**
 * Whether splitting this suite would lose a test it answers for. That one is
 * gone, and a file takes it over only with a failure that is still open, or as
 * the file it was in: one that only lacks something here answers for nothing.
 */
const losesGone = (suite: ChangeTestItem, seen: SeenTests): boolean =>
  seen.failing.every((test) => test.verdict?.verdict === "unrelated") &&
  vanishedFailures(suite.failures, seen).some(
    (failure) => !seen.lacking.some((test) => test.file !== null && test.file === failure.file),
  );

/** Finds a file's cases in a suite's report, which may hold thousands of files. */
function casesByFile(
  report: ReviewValidationTestReport | undefined,
): (target: string) => ReviewValidationTestCase[] {
  const files = new Map<string, ReviewValidationTestCase[]>();
  for (const test of report?.tests ?? []) {
    if (!test.file) continue;
    const known = files.get(test.file);
    if (known) known.push(test);
    else files.set(test.file, [test]);
  }
  return (target) =>
    files.get(target) ??
    [...files].filter(([file]) => samePath(file, target)).flatMap(([, cases]) => cases);
}

/**
 * Settles the files a suite ran in their place. A passed suite vouches for
 * them unless its complete report leaves one out; a failed one only for the
 * files its report shows.
 */
function settleCovered(
  covered: ChangeTestItem[],
  suite: ChangeTestItem,
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
  strict: boolean,
  claims: ChangeTestState["cannotRunHere"],
): void {
  const casesOf = casesByFile(report);
  const reported = covered.map((item) => ({ item, cases: casesOf(item.target) }));
  const whole = report?.summary?.source === "junit" && !report.summary.partial && !report.omitted;
  // A suite that ran nothing vouches for nothing, and neither do its files.
  if (strict && suite.status === "failed" && result.exitCode === 0) {
    for (const item of covered) {
      settle(item, result, run, {
        status: "failed",
        verdict: "undetermined",
        detail: suite.detail,
      });
      delete item.durationMs;
    }
    return;
  }
  const vouches =
    suite.status === "passed" &&
    result.status !== "failed" &&
    !(whole && reported.some(({ cases }) => cases.length > 0));
  // A suite also runs files that are not on the list, and a short name may be one of
  // those. The next file, under the same folder, shows which one it is.
  const isFile = (test: ReviewValidationTestCase, target: string): boolean =>
    test.file === target || (test.nextFile !== undefined && fitsOne(test.file, covered));
  for (const { item, cases } of reported) {
    const own = failedVerdicts(report).filter((entry) => samePath(entry.file, item.target));
    const failing = cases.filter((test) => test.status === "failed");
    if (result.status !== "passed" && (own.length > 0 || failing.length > 0)) {
      settleFailedFile(item, result, run, report, strict, claims);
    } else if (
      ranPartly(cases, item.target, covered, result, whole, (test) => isFile(test, item.target))
    ) {
      settle(item, result, run, {
        status: "unfinished",
        detail: `\`${suite.target}\` stopped before all tests of this file ran.`,
      });
    } else if (whole && cases.length > 0 && cases.every((test) => test.status === "skipped")) {
      settle(item, result, run, { status: "skipped", detail: ALL_SKIPPED });
    } else if (vouches || cases.some((test) => test.status === "passed")) {
      settle(item, result, run, {
        status: "passed",
        detail: `Ran as part of \`${suite.target}\`.`,
      });
    } else if (missedGroups(result)) {
      // The suite's failure is judged by itself, so this file runs on its own.
      keepWaiting(item, result);
      delete item.coveredBy;
      continue;
    } else {
      settle(item, result, run, {
        status: "unfinished",
        detail: `\`${suite.target}\` gave no result for this file.`,
      });
    }
    // Its suite hit a problem of the machine, and so did this file.
    if (item.status === "unfinished" && suite.machineProblem) {
      item.machineProblem = suite.machineProblem;
    }
    // The suite's time is not this file's.
    delete item.durationMs;
  }
}

/**
 * Judges a failed entry again at the commit it failed at, now that a Fix said
 * what this machine lacks. Without evidence for that it stays as it is.
 */
export function judgeAgain(
  state: ChangeTestState,
  item: ChangeTestItem,
  report: ReviewValidationTestReport,
): void {
  const file = item.kind === "file" ? item.target : undefined;
  const seen = seenTests(report, state.cannotRunHere, file);
  const cutShort =
    (file ? undefined : report.stoppedBy?.refused) ??
    [MISSED_GROUPS_LIMITATION, UNCONFIRMED].find((words) => item.detail?.includes(words));
  const machine = judgeWithMachine(seen, item.failures, cutShort);
  if (!seen || !machine) return;
  // Something else in the command keeps it from being the target branch's own failure.
  if (machine.verdict === "unrelated" && item.verdict !== "unrelated") return;
  delete item.machineProblem;
  item.verdict = machine.verdict;
  if (machine.verdict !== "undetermined") delete item.causeTried;
  noteWords(item, machine);
  noteFailures(item, seen);
}

/**
 * Settles the entries of a command that held only the tests they still needed. A failure
 * there does not count yet, and neither does a time limit it reached with more tests done.
 */
function settleContinued(
  state: ChangeTestState,
  items: ChangeTestItem[],
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
  environment: string | undefined,
): void {
  const partial = partialOf(state, items[0]!)!;
  const outcome = readContinuedRun(state, partial, result, run, report, environment);
  const stopped = result.status === "incomplete";
  const machineProblem =
    stopped && requiresChangeTests(state) ? machineProblemOf(result, run, report) : undefined;
  for (const item of items) {
    const { timedOut } = item;
    if (outcome.status !== "unfinished") {
      const { status, continued, durationMs } = outcome;
      const words = continuedDetail(continued);
      const detail = status === "skipped" ? `${ALL_SKIPPED} ${words}` : words;
      settle(item, result, run, { status, detail, durationMs });
      item.continued = continued;
      continue;
    }
    settle(item, result, run, { status: "unfinished", detail: outcome.detail, machineProblem });
    if (timedOut) item.timedOut = timedOut;
    if (!stopped || !TIMED_OUT.test(result.limitation?.trim() ?? "") || partial.whole) continue;
    const spent = isSpent(state, item);
    if (outcome.progressed && !spent) continue;
    if (spent && timedOut) item.timedOut = { ...timedOut, runs: partial.runs };
    noteTimeout(item, result, run, report);
    // Another one would only go on past what it may have.
    if (spent) item.timedOut!.runs = Math.max(item.timedOut!.runs, MAX_TIMED_OUT_RUNS);
  }
}

/** Settles the entry of a command that held only the part of its file a step asked for. */
function settlePart(
  state: ChangeTestState,
  item: ChangeTestItem,
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
): void {
  const outcome = readPart(item, result, report);
  if (outcome.status === "stopped") {
    const machineProblem = requiresChangeTests(state)
      ? machineProblemOf(result, run, report)
      : undefined;
    const detail =
      machineProblem ?? (result.limitation?.trim() || "The run stopped before this finished.");
    settle(item, result, run, { status: "unfinished", detail, machineProblem });
    if (TIMED_OUT.test(result.limitation?.trim() ?? "")) noteTimeout(item, result, run, report);
    return;
  }
  const { detail } = outcome;
  if (outcome.status === "skipped") {
    settle(item, result, run, { status: "skipped", detail });
    // Says that only a part of it ran, for a later request for more of the file.
    item.part!.passed = {
      runId: run.id,
      commandId: result.id,
      passed: 0,
      skipped: outcome.skipped,
    };
    return;
  }
  // Never `passed`: that is for the whole file, also where a version without parts reads it.
  settle(item, result, run, { status: "unfinished", detail });
  if (outcome.status === "whole") {
    runWhole(item, outcome.why);
    item.part!.owed = true;
    return;
  }
  const { passed, skipped } = outcome;
  item.part!.passed = { runId: run.id, commandId: result.id, passed, skipped };
  delete item.machineRetried;
}

/** Records that a run started for these entries. */
export function markRunStarted(
  state: ChangeTestState,
  run: ReviewValidationRun,
  itemsByCommand: ReadonlyMap<string, string[]>,
  reason?: string,
  planned: Partial<Pick<PlannedTestRun, "partable" | "continued" | "parts">> & {
    environment?: string;
  } = {},
): void {
  const items = new Map(state.items.map((item) => [item.id, item]));
  let started = 0;
  for (const [commandId, ids] of itemsByCommand) {
    for (const id of ids) {
      const item = items.get(id);
      if (!item) continue;
      started += 1;
      item.runId = run.id;
      item.commandId = commandId;
      item.attempts = (item.attempts ?? 0) + 1;
      for (const covered of state.items) {
        if (covered.coveredBy !== item.id) continue;
        covered.runId = run.id;
        covered.commandId = commandId;
        covered.attempts = (covered.attempts ?? 0) + 1;
      }
    }
  }
  for (const [commandId, unit] of planned.continued ?? []) markContinued(unit, run.id, commandId);
  for (const [commandId, unit] of planned.parts ?? []) markPartStarted(unit, run.id, commandId);
  state.status = "running";
  state.attempts += 1;
  state.runs = [
    ...state.runs,
    {
      runId: run.id,
      headRef: run.plan.headRef,
      startedAt: run.startedAt,
      items: started,
      ...(reason ? { reason: clip(reason, CHANGE_TEST_LIMITS.note) } : {}),
      ...(planned.environment ? { environment: planned.environment } : {}),
      ...(planned.partable?.length ? { partable: planned.partable } : {}),
    },
  ].slice(-CHANGE_TEST_LIMITS.runs);
}

/**
 * Whether nothing of this command ran. The worker records a start time once its
 * process is there, whatever it says about the end. A cooperative command
 * starts its runner before it waits, and goes back to waiting between two
 * groups, so its time running says whether it got further.
 */
function hadNotStarted(result: ReviewValidationResult, lost: boolean): boolean {
  if (result.status === "pending") return true;
  const idle = result.startedAt === undefined || result.durationMs === 0;
  if (result.status === "queued") return idle;
  if (result.status !== "incomplete") return false;
  if (result.startedAt === undefined) return true;
  // A worker that had only stopped reporting for a while, as after the machine
  // slept, still obeys the cancel and marks what it kept waiting as cancelled.
  return lost && idle && isCancelled(result);
}

/**
 * The result of a command that still waited when its run was ended for another
 * one's failure. It goes on waiting, with the time it waited for the machine.
 * `queued` holds those that waited then: a suite can have run a part before.
 */
function stillWaiting(
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  queued: ChangeTestRun["stillQueued"] = [],
): ReviewValidationResult | undefined {
  const source = widerResult(result, run) ?? result;
  const known = queued.find((entry) => entry.commandId === source.id);
  if (known && ["pending", "queued", "running", "incomplete"].includes(source.status))
    return { ...source, capacityWaitMs: Math.max(known.waitedMs, source.capacityWaitMs ?? 0) };
  return hadNotStarted(source, true)
    ? { ...source, capacityWaitMs: source.capacityWaitMs ?? 0 }
    : undefined;
}

const isCancelled = (result: ReviewValidationResult): boolean =>
  (result.limitation?.trim() ?? "").startsWith("Validation was cancelled");

/**
 * Why a command that never started has to be queued again, or undefined when it
 * started or was not to run: a person stopped it, the commit moved, or the
 * command itself cannot run. Whether it started decides, not what the error
 * says, so an unknown one can never turn a test into a gap.
 */
function unstartedOf(
  result: ReviewValidationResult,
  run: ReviewValidationRun,
): { reason: string; cause: ChangeTestStopCause; waitedMs?: number } | undefined {
  const lostError = lostWorkerError(run);
  const lost = lostError !== undefined;
  if ((run.status === "cancelled" && !lost) || /HEAD changed/.test(run.error ?? "")) {
    return undefined;
  }
  // One left to a wider command shares that one's fate.
  const source = widerResult(result, run) ?? result;
  if (!hadNotStarted(source, lost)) return undefined;
  const limitation = source.limitation?.trim() ?? "";
  if (NOT_THE_MACHINE.test(limitation)) return undefined;
  // The wait for the run's own other commands is not the machine's. An older
  // worker says only what a command waits for, not for how long.
  const waitedMs = source.capacityWaitMs ?? (source.queueWait ? source.queuedMs : undefined);
  const waited = waitedMs === undefined ? {} : { waitedMs };
  if (lost && (source.status !== "incomplete" || isCancelled(source))) {
    return { reason: lostError, cause: "runner-lost", ...waited };
  }
  const reason =
    (isCancelled(source) ? "" : limitation) ||
    run.error?.trim() ||
    limitation ||
    "The test runner stopped before this started.";
  return { reason, cause: "not-started", ...waited };
}

/**
 * What {@link settleTestRun} has to know of the environment after this run: undefined for
 * nothing, or the lists it needs beside what is installed there, each with its entry.
 */
export function neededAfterRun(
  state: ChangeTestState,
  run: ReviewValidationRun,
  reports: ReadonlyMap<string, ReviewValidationTestReport>,
): ReturnType<typeof doneFileLists> | undefined {
  const entry = state.runs.find((candidate) => candidate.runId === run.id);
  const lists = run.results.flatMap((result) => {
    const own = state.items.filter(
      (item) =>
        item.runId === run.id &&
        item.status === "pending" &&
        item.commandId === result.id &&
        !item.coveredBy,
    );
    return doneFileLists(entry, result, own, reports.get(result.id));
  });
  const continued = state.partial?.some((partial) => partial.run?.runId === run.id) === true;
  return continued || lists.length > 0 ? lists : undefined;
}

/**
 * Applies a run that ended, however it ended: the results of finished
 * commands count, and the rest is recorded as unfinished. `after` is what the
 * environment answered since ({@link neededAfterRun}).
 */
export function settleTestRun(
  state: ChangeTestState,
  run: ReviewValidationRun,
  reports: ReadonlyMap<string, ReviewValidationTestReport>,
  after: AfterRun = {},
): void {
  const strict = requiresChangeTests(state);
  const entry = state.runs.find((candidate) => candidate.runId === run.id);
  const endedEarly = entry?.endedEarly === true && run.status === "cancelled";
  const mine = state.items.filter((item) => item.runId === run.id && item.status === "pending");
  let waited = false;
  for (const result of run.results) {
    const own = mine.filter(
      (item) =>
        (item.commandId ?? partCommand(item, run.id) ?? continuedCommand(state, item, run.id)) ===
          result.id && !item.coveredBy,
    );
    if (own.length === 0) continue;
    const continues = own[0]!.commandId === undefined;
    const expired =
      capacityWaitOf(result, run) ??
      (endedEarly ? stillWaiting(result, run, entry.stillQueued) : undefined);
    // What never started costs no try, however often that happens:
    // `stopForCapacity` ends the step when it keeps happening.
    const unstarted = expired ? undefined : unstartedOf(result, run);
    if (expired || unstarted) {
      waited = true;
      unmarkContinued(state, run.id, result.id);
      unmarkParts(state, run.id, result.id);
      const covering = new Set(own.map((item) => item.id));
      for (const item of mine) {
        if (!covering.has(item.id) && !covering.has(item.coveredBy ?? "")) continue;
        if (expired) keepWaiting(item, expired);
        else keepUnstarted(item, unstarted!, unstarted!.waitedMs);
      }
      continue;
    }
    const report = reports.get(result.id);
    if (partCommand(own[0]!, run.id) === result.id && result.status !== "skipped") {
      settlePart(state, own[0]!, result, run, report);
      continue;
    }
    if (continues && result.status !== "skipped") {
      settleContinued(state, own, result, run, report, after.environment);
      continue;
    }
    // A wider command ran in its place, and that one ran all of it.
    unmarkContinued(state, run.id, result.id);
    if (partCommand(own[0]!, run.id)) runWhole(own[0]!, "Another command ran in its place.");
    const listed = withListedFiles(entry, result, own, report, after);
    const planned = entry?.partable?.find((one) => one.commandId === result.id);
    settleCommand(own, result, run, listed, strict, state.cannotRunHere, planned);
    keepPartialRuns(state, entry, result, own, report);
    noteRefusedSkips(own, result, report);
    if (TIMED_OUT.test(result.limitation?.trim() ?? "")) {
      for (const item of own) {
        if (item.status === "unfinished") noteTimeout(item, result, run, report);
      }
    }
    const suite = own.length === 1 && own[0]!.kind === "command" ? own[0]! : undefined;
    if (!suite) continue;
    // Its files cannot stand for a part of it that never ran.
    const cutShort =
      missedGroups(result) ||
      (strict && (lackedBy(result, report) ?? unconfirmedStop(result, report)) !== undefined);
    if (suite.status === "failed" && !cutShort) {
      splitSuiteFailure(state, suite, result, run, report, strict);
    }
    // `splitSuiteFailure` already settled the files that failed.
    settleCovered(
      mine.filter((item) => item.coveredBy === suite.id && item.status === "pending"),
      suite,
      result,
      run,
      report,
      strict,
      state.cannotRunHere,
    );
  }
  keepPassesBesideSkips(state);
  if (strict) judgeClaims(state, reports.values());
  // The run gave everything it could start a result, so it counts as no try.
  if (waited && mine.every((item) => item.status !== "unfinished")) {
    state.attempts = Math.max(0, state.attempts - 1);
  }
  const leftOut = mine.flatMap((item) => leftOutSuiteNote(item) ?? []);
  state.notCovered = [...new Set([...leftOut, ...state.notCovered])].slice(
    0,
    CHANGE_TEST_LIMITS.notes,
  );
  dropSettledPartials(state);
  if (!entry) return;
  entry.completedAt = run.completedAt ?? new Date().toISOString();
  delete entry.partable;
  delete entry.environment;
}

/**
 * Puts entries back in the queue. A file stays with the suite that runs it
 * when that suite is queued again too, so it does not run twice.
 */
function requeue(items: ChangeTestItem[], reason: (item: ChangeTestItem) => string): number {
  const queued = new Set(items.map((item) => item.id));
  for (const item of items) {
    item.rerunReason = clip(reason(item), CHANGE_TEST_LIMITS.reason);
    item.status = "pending";
    delete item.machineProblem;
    delete item.gap;
    delete item.causeTried;
    delete item.unrepaired;
    delete item.besideSkip;
    delete item.continued;
    if (item.coveredBy && !queued.has(item.coveredBy)) delete item.coveredBy;
  }
  return items.length;
}

/** An entry that never started (no such file) gains nothing from a rerun. */
const gaveNoResult = (item: ChangeTestItem): boolean =>
  item.status === "unfinished" && item.runId !== undefined && !item.gap && !isPassedPart(item);

/**
 * Puts entries without a result back in the queue. Returns how many another
 * run may still settle; at the attempt limit it changes nothing. An entry a
 * problem of the machine stopped runs once more, whatever the limit says, and
 * one that reached its time limit runs once more unchanged, and not again. A
 * file in doubt because another one skipped itself waits while that is checked,
 * and then runs again whatever the limit says: only its check used the tries up. So
 * does one that has to go on, or to start over, after it was stopped partway
 * (`partial-runs.ts`), which has a limit of its own.
 */
export function requeueUnfinished(state: ChangeTestState): number {
  const spent = state.attempts >= MAX_TEST_RUN_ATTEMPTS;
  // A Fix was asked about it and it still ends the same way, which can take hours.
  const hopeless = (item: ChangeTestItem): boolean =>
    requiresChangeTests(state) &&
    item.fixAsked === true &&
    (item.timedOut !== undefined ||
      /^Validation command (?:timed out|produced no output)/.test(item.detail ?? ""));
  const open = state.items.filter(
    (item) =>
      gaveNoResult(item) &&
      !item.besideSkip &&
      !tooLong(item) &&
      (isOwed(state, item) ||
        // A part that did not do: now all of its file runs.
        item.part?.owed === true ||
        (!isSpent(state, item) &&
          (item.machineProblem ? !item.machineRetried : !spent && !hopeless(item)))),
  );
  const goesOn = skipCheckGoesOn(state, new Set(open));
  const released = state.items.filter(
    (item) => gaveNoResult(item) && item.besideSkip !== undefined && !goesOn(item),
  );
  for (const item of open) {
    if (isOwed(state, item) || item.part?.owed) {
      delete item.part?.owed;
      continue;
    }
    if (item.machineProblem) item.machineRetried = true;
  }
  const queued = new Set(open.map((item) => item.id));
  for (const partial of state.partial ?? [])
    if (partial.items.some((id) => queued.has(id))) delete partial.owed;
  return requeue([...open, ...released], (item) =>
    item.besideSkip
      ? SKIP_NO_REASON
      : `It gave no result the first time: ${item.detail ?? "the run stopped"}`,
  );
}

/**
 * Queues everything without a pass again, gaps included, for a person who
 * retries the step: the cause may be outside the code. A Fix may be asked for
 * each of them once more.
 */
export function requeueForRetry(state: ChangeTestState): number {
  state.attempts = 0;
  clearCapacityStop(state);
  renewPartialRuns(state);
  const items = state.items.filter(
    (item) =>
      (item.status === "unfinished" && item.runId !== undefined && !isPassedPart(item)) ||
      isSkippedTestFile(item) ||
      (item.status === "failed" &&
        (item.gap !== undefined || !isPreExistingChangeTestFailure(item))),
  );
  for (const item of items) {
    delete item.machineRetried;
    delete item.timedOut;
    forgetFixAsked(item);
  }
  return requeue(items, () => "The Test step was retried.");
}
