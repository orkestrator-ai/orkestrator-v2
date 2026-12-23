/**
 * Writes a validation run's results onto the entries it was started for.
 *
 * A command's exit status decides whether it passed. The per-test results the
 * worker collected only say which files of a group a failure belongs to, so
 * the next run repeats those files and not the whole group.
 */
import {
  CHANGE_TEST_LIMITS,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import type {
  ReviewValidationTestCase,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { ValidationFailureVerdict } from "@orkestrator/protocol/validation-failure-triage";

/** Runs a test that gives no result may have at one commit. */
export const MAX_TEST_RUN_ATTEMPTS = 3;

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;
const VERDICT_RANK: Record<ValidationFailureVerdict, number> = {
  unrelated: 0,
  undetermined: 1,
  related: 2,
};
const worst = (verdicts: ValidationFailureVerdict[]): ValidationFailureVerdict =>
  verdicts.reduce(
    (current, next) => (VERDICT_RANK[next] > VERDICT_RANK[current] ? next : current),
    "unrelated",
  );

type Verdict = NonNullable<ReviewValidationTestReport["verdicts"]>[number];
const ON_TARGET = ["failed-on-merge-base", "failed-on-target-ci", "failed-on-same-base"];

/** What the triage says about one entry's failures, taken together. */
function judged(verdicts: readonly Verdict[]): Pick<ChangeTestItem, "verdict" | "alreadyBroken"> {
  if (verdicts.length === 0) return { verdict: "undetermined" };
  const verdict = worst(verdicts.map((entry) => entry.verdict));
  const alreadyBroken =
    verdict === "unrelated" &&
    verdicts.every((entry) => entry.reasons.some((reason) => ON_TARGET.includes(reason)));
  return { verdict, ...(alreadyBroken ? { alreadyBroken: true as const } : {}) };
}

/** Whether a runner's spelling of a path names this repository file. */
function samePath(reported: string | null, target: string): boolean {
  if (!reported) return false;
  const file = reported.replaceAll("\\", "/").replace(/^(?:\.{1,2}\/)+/, "");
  return file === target || target.endsWith(`/${file}`) || file.endsWith(`/${target}`);
}

function settle(
  item: ChangeTestItem,
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  outcome: Pick<ChangeTestItem, "status"> &
    Partial<Pick<ChangeTestItem, "verdict" | "alreadyBroken" | "detail" | "durationMs">>,
): void {
  delete item.verdict;
  delete item.alreadyBroken;
  delete item.detail;
  item.status = outcome.status;
  item.headRef = run.plan.headRef;
  item.runId = run.id;
  item.commandId = result.id;
  item.durationMs = Math.round(outcome.durationMs ?? result.durationMs);
  if (outcome.verdict) item.verdict = outcome.verdict;
  if (outcome.alreadyBroken) item.alreadyBroken = true;
  if (outcome.detail) item.detail = clip(outcome.detail, CHANGE_TEST_LIMITS.note);
}

function fileDuration(cases: ReviewValidationTestCase[]): number | undefined {
  const timed = cases.filter((test) => test.durationMs !== undefined);
  return timed.length ? timed.reduce((sum, test) => sum + test.durationMs!, 0) : undefined;
}

/** The failing test names of a file, for the reader. */
function failingNames(names: string[]): string {
  const unique = [...new Set(names)];
  const rest = unique.length - 3;
  return `Failed: ${unique.slice(0, 3).join("; ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

function settleCommand(
  items: ChangeTestItem[],
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
): void {
  const limitation = result.limitation?.trim();
  const ended = result.status === "passed" || result.status === "failed";
  const files = items.every((item) => item.kind === "file");
  if (!ended && !(files && report?.tests.length)) {
    for (const item of items) {
      settle(item, result, run, {
        status: "unfinished",
        detail:
          limitation ||
          (result.status === "skipped"
            ? "The runner skipped this command."
            : "The run stopped before this finished."),
      });
    }
    return;
  }
  const verdicts = (report?.verdicts ?? []).filter((entry) => entry.outcome === "failed");
  if (!files) {
    for (const item of items) {
      if (result.status === "passed") {
        settle(item, result, run, { status: "passed" });
        continue;
      }
      const named = verdicts.map((entry) => entry.name);
      settle(item, result, run, {
        status: "failed",
        // Failures no test explains (a type or lint error) stay open.
        ...judged(verdicts),
        detail:
          named.length > 0 ? failingNames(named) : limitation || `Exit code ${result.exitCode}.`,
      });
    }
    return;
  }

  const complete =
    report?.summary?.source === "junit" && !report.summary.partial && report.omitted === 0;
  const casesOf = new Map(
    items.map((item) => [
      item.id,
      (report?.tests ?? []).filter((test) => samePath(test.file, item.target)),
    ]),
  );
  const anyMatched = [...casesOf.values()].some((cases) => cases.length > 0);
  let explained = false;
  for (const item of items) {
    const cases = casesOf.get(item.id)!;
    const own = verdicts.filter((entry) => samePath(entry.file, item.target));
    const failing = cases.filter((test) => test.status === "failed");
    const durationMs = fileDuration(cases);
    if (result.status !== "passed" && (failing.length > 0 || own.length > 0)) {
      // A test the runner passed on a retry has no failed verdict of its own.
      explained = true;
      settle(item, result, run, {
        status: "failed",
        ...judged(own),
        detail: failingNames([...own, ...failing].map((entry) => entry.name)),
        durationMs,
      });
    } else if (cases.length > 0) {
      const skipped = cases.every((test) => test.status === "skipped");
      settle(item, result, run, {
        status: skipped ? "skipped" : "passed",
        durationMs,
        ...(skipped ? { detail: "Every test in this file skipped itself." } : {}),
      });
    } else if (result.status === "passed" && !(complete && anyMatched)) {
      settle(item, result, run, { status: "passed" });
    } else {
      settle(item, result, run, {
        status: "unfinished",
        detail:
          result.status === "passed"
            ? "The run passed, but it reported no test from this file."
            : limitation || "The run reported no result for this file.",
      });
    }
  }
  if (result.status !== "failed" || explained) return;
  // The command failed and no test says why: a file that did not load, a
  // crash, or a runner that names nothing. Every file it left without a
  // result has to answer for it, or all of them when each one passed.
  const open = items.filter((item) => item.status === "unfinished");
  for (const item of open.length > 0 ? open : items) {
    settle(item, result, run, {
      status: "failed",
      verdict: "undetermined",
      detail: `The command failed without naming a failing test. ${limitation || `Exit code ${result.exitCode}.`}`,
    });
  }
}

/** The failing test files a suite's triage named, by repository path. */
function suiteFailures(
  report: ReviewValidationTestReport | undefined,
): Map<string, { verdicts: Verdict[]; names: string[] }> | null {
  const failed = (report?.verdicts ?? []).filter((entry) => entry.outcome === "failed");
  // Only a complete account may replace the suite's own failure.
  if (
    failed.length === 0 ||
    failed.some((entry) => !entry.file) ||
    !report?.summary ||
    report.summary.failed > failed.length
  ) {
    return null;
  }
  const files = new Map<string, { verdicts: Verdict[]; names: string[] }>();
  for (const entry of failed) {
    const known = files.get(entry.file!) ?? { verdicts: [], names: [] };
    known.verdicts.push(entry);
    known.names.push(entry.name);
    files.set(entry.file!, known);
  }
  return files;
}

/**
 * A failed suite whose failures all name a file is replaced by those files, so
 * a repair repeats them and not the whole suite. The suite entry stays as
 * run, with a note of what failed in it.
 */
function splitSuiteFailure(
  state: ChangeTestState,
  suite: ChangeTestItem,
  result: ReviewValidationResult,
  run: ReviewValidationRun,
  report: ReviewValidationTestReport | undefined,
): void {
  const failures = suiteFailures(report);
  if (!failures) return;
  let nextId = Math.max(0, ...state.items.map((item) => Number(item.id.slice(1)) || 0));
  for (const [file, { verdicts, names }] of failures) {
    let item = state.items.find((entry) => entry.kind === "file" && entry.target === file);
    if (!item) {
      nextId += 1;
      item = {
        id: `t${nextId}`,
        kind: "file",
        target: file,
        addedBy: "orkestrator",
        reason: clip(`Failed in \`${suite.target}\`.`, CHANGE_TEST_LIMITS.reason),
        status: "pending",
        attempts: 1,
      };
      state.items.push(item);
    }
    settle(item, result, run, {
      status: "failed",
      ...judged(verdicts),
      detail: failingNames(names),
    });
  }
  settle(suite, result, run, {
    status: "passed",
    detail: `Every test passed except in ${failures.size} ${failures.size === 1 ? "file" : "files"}, listed separately.`,
  });
}

/** Records that a run started for these entries. */
export function markRunStarted(
  state: ChangeTestState,
  run: ReviewValidationRun,
  itemsByCommand: ReadonlyMap<string, string[]>,
  reason?: string,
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
    },
  ].slice(-CHANGE_TEST_LIMITS.runs);
}

/**
 * Applies a run that ended, however it ended: the results of finished
 * commands count, and the rest is recorded as unfinished.
 */
export function settleTestRun(
  state: ChangeTestState,
  run: ReviewValidationRun,
  reports: ReadonlyMap<string, ReviewValidationTestReport>,
): void {
  const mine = state.items.filter((item) => item.runId === run.id && item.status === "pending");
  for (const result of run.results) {
    const own = mine.filter((item) => item.commandId === result.id && !item.coveredBy);
    if (own.length === 0) continue;
    const report = reports.get(result.id);
    settleCommand(own, result, run, report);
    const suite = own.length === 1 && own[0]!.kind === "command" ? own[0]! : undefined;
    if (!suite) continue;
    if (suite.status === "failed") splitSuiteFailure(state, suite, result, run, report);
    for (const covered of mine.filter((item) => item.coveredBy === suite.id)) {
      // `splitSuiteFailure` already settled the files that failed.
      if (covered.status !== "pending") continue;
      if (suite.status === "passed") {
        settle(covered, result, run, {
          status: "passed",
          detail: `Ran as part of \`${suite.target}\`.`,
        });
        // The suite's time is not this file's.
        delete covered.durationMs;
      } else {
        settle(covered, result, run, {
          status: "unfinished",
          detail: `\`${suite.target}\` gave no result for this file.`,
        });
      }
    }
  }
  const entry = state.runs.find((candidate) => candidate.runId === run.id);
  if (entry) entry.completedAt = run.completedAt ?? new Date().toISOString();
}

/**
 * Puts entries without a result back in the queue. Returns how many another
 * run may still settle; at the attempt limit it changes nothing.
 */
export function requeueUnfinished(state: ChangeTestState): number {
  if (state.attempts >= MAX_TEST_RUN_ATTEMPTS) return 0;
  let count = 0;
  for (const item of state.items) {
    // An entry that never started (no such file) gains nothing from a rerun.
    if (item.status !== "unfinished" || !item.runId) continue;
    item.status = "pending";
    item.rerunReason = clip(
      `It gave no result the first time: ${item.detail ?? "the run stopped"}`,
      CHANGE_TEST_LIMITS.reason,
    );
    delete item.coveredBy;
    count += 1;
  }
  return count;
}
