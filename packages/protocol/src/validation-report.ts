/**
 * The review package's reading summary of its own validation evidence.
 *
 * A round's validation runs the whole plan once, and an aggregate suite that
 * fails for reasons that have nothing to do with the change (a test already
 * broken on the target branch, a host conflict) used to bury the one result a
 * reader needed: whether the change's own tests passed. Readers then left the
 * change unverified, or spent the round reproducing the unrelated failure.
 *
 * The report answers that first. `changedTests` lists the commands the plan
 * scoped to this change's own tests (`scope: "changed"`) with their results,
 * apart from every other command. `failures` lists every failing test the
 * failure triage named, each with one plain label; `pre-existing` marks a test
 * that also failed on the merge base (rerun on a checkout of it, the target
 * branch's CI there, or another pipeline validated on the same merge base).
 * `outcome` sums it up for the change: `passed-except-pre-existing` when the
 * only failures are ones the merge base already has, so a failure the branch
 * inherited does not fail the branch's validation. It is derived from the package's
 * own `validation`, `validationPlan` and `failureTriage` when the package is
 * sealed, and never runs anything. Browser-safe.
 */

import type { ReviewValidationPlan } from "./review-validation.js";
import {
  MAX_TRIAGED_FAILURES,
  VALIDATION_FAILURE_RUNNERS,
  type TriagedValidationFailure,
  type ValidationFailureRunner,
  type ValidationFailureTriage,
} from "./validation-failure-triage.js";

export const VALIDATION_REPORT_VERSION = 1;

/**
 * One label per failing test, in the order a reader should care about them.
 *
 * - `caused-by-change`: the triage verdict is `related`.
 * - `pre-existing`: the same test also failed on the merge base: when its
 *   file was rerun on a checkout of that commit, on the target branch's CI
 *   there, or in another pipeline validated on that base without having
 *   changed it.
 * - `flaky`: it failed and then passed when the runner retried it.
 * - `unrelated`: the triage established it is not this branch's doing on
 *   other evidence (its complete import graph reaches no changed file).
 * - `undetermined`: the evidence cannot decide; the reader judges it.
 */
export const VALIDATION_REPORT_FAILURE_LABELS = [
  "caused-by-change",
  "pre-existing",
  "flaky",
  "unrelated",
  "undetermined",
] as const;
export type ValidationReportFailureLabel = (typeof VALIDATION_REPORT_FAILURE_LABELS)[number];

/**
 * The round's validation, judged for this change.
 *
 * - `passed`: at least one check ran, all checks that ran passed, and the
 *   planned changed-scope checks have passing evidence.
 * - `passed-except-pre-existing`: each failed execution is accounted for,
 *   the planned changed-scope checks have passing evidence, and every failing
 *   test is `unrelated` and labelled `pre-existing` (or `flaky` alongside one).
 * - `failed`: the evidence does not support either passing outcome.
 *
 * A round with no executed checks can omit the outcome.
 */
export const VALIDATION_REPORT_OUTCOMES = [
  "passed",
  "passed-except-pre-existing",
  "failed",
] as const;
export type ValidationReportOutcome = (typeof VALIDATION_REPORT_OUTCOMES)[number];

export type ValidationReportCommandStatus = "passed" | "failed" | "skipped" | "incomplete";

export interface ValidationReportCommand {
  /** The plan command's id. */
  id: string;
  /** Exactly the package's `validation[].command` this entry reports. */
  command: string;
  status: ValidationReportCommandStatus;
  exitCode: number | null;
  /**
   * Tests the command's output reported running. Absent when it printed no
   * recognizable count; a changed-scope command that ran none has failed.
   */
  testsRun?: number;
}

export interface ValidationReportFailure {
  /** Exactly the package's `validation[].command` whose output named the test. */
  command: string;
  runner: ValidationFailureRunner;
  file: string | null;
  name: string;
  label: ValidationReportFailureLabel;
  /**
   * What rerunning the test's file on a checkout of the merge base showed:
   * `failed` there too, or `passed` (the rerun did not report it failing).
   * Absent when it was not rerun.
   */
  onMergeBase?: "failed" | "passed";
}

export interface ValidationReport {
  version: typeof VALIDATION_REPORT_VERSION;
  /**
   * The round's validation judged for this change. See
   * {@link VALIDATION_REPORT_OUTCOMES}. Absent on older reports and when
   * no checks ran.
   */
  outcome?: ValidationReportOutcome;
  /**
   * The plan's `scope: "changed"` commands and their results, in plan order.
   * Empty when the plan named none; {@link changedTestsNote} then says why.
   */
  changedTests: ValidationReportCommand[];
  /** Why {@link changedTests} is empty, or what it cannot show. */
  changedTestsNote?: string;
  /** `git merge-base HEAD origin/<target>` the `pre-existing` labels refer to. */
  mergeBase: string | null;
  /** Every failing test the triage listed, most actionable label first. */
  failures: ValidationReportFailure[];
  /** Failures the triage counted but did not list (its own caps). */
  omittedFailures: number;
  /**
   * Failed or incomplete commands whose output did not account for their
   * failure (a type error, a crash, a timeout, a count mismatch), and failed
   * commands the triage did not read at all. Judge each from its diagnostics.
   */
  unexplainedCommands: string[];
  counts: Record<ValidationReportFailureLabel, number>;
}

export const MAX_VALIDATION_REPORT_COMMANDS = 32;
const MAX_TEXT_LENGTH = 8_192;

/** Notes the report uses; exported so tests and prompts can name them. */
export const CHANGED_TESTS_NOTE_NO_PLAN =
  "This package has no validation plan, so no command was scoped to the change's own tests.";
export const CHANGED_TESTS_NOTE_NONE_PLANNED =
  "The validation plan scoped no command to the change's own tests. Read the result of each command that ran; a suite that is not listed did not run.";
export const CHANGED_TESTS_NOTE_UNMATCHED =
  "The recorded validation does not line up with the plan, so the changed tests' commands could not be identified.";

/** The label one triaged failure gets; see {@link VALIDATION_REPORT_FAILURE_LABELS}. */
export function validationReportFailureLabel(
  failure: Pick<TriagedValidationFailure, "verdict" | "reasons" | "outcome">,
): ValidationReportFailureLabel {
  // Merge-base evidence comes first: the triage itself makes either reason
  // `unrelated`, whatever the import graph said.
  if (
    failure.reasons.includes("failed-on-merge-base") ||
    failure.reasons.includes("failed-on-target-ci") ||
    failure.reasons.includes("failed-on-same-base")
  )
    return "pre-existing";
  if (failure.verdict === "related") return "caused-by-change";
  if (failure.verdict === "undetermined") return "undetermined";
  if (failure.outcome === "flaky" || failure.reasons.includes("passed-on-retry")) return "flaky";
  return "unrelated";
}

interface ReportValidationEntry {
  command: string;
  status: ValidationReportCommandStatus;
  exitCode: number | null;
  limitation?: string;
  testsRun?: number;
}

/**
 * Builds the report from what a package holds. `validation` must be in plan
 * order (it is: preparation maps each run result in place), and a plan whose
 * command count differs is not matched by position.
 */
export function buildValidationReport(input: {
  validation: readonly ReportValidationEntry[];
  validationPlan?: ReviewValidationPlan;
  failureTriage?: ValidationFailureTriage;
}): ValidationReport {
  const { validation, validationPlan, failureTriage } = input;
  const changedTests: ValidationReportCommand[] = [];
  let changedTestsNote: string | undefined;
  let hasUnverifiedChangedTests = false;
  if (!validationPlan) changedTestsNote = CHANGED_TESTS_NOTE_NO_PLAN;
  else if (validationPlan.commands.length !== validation.length)
    changedTestsNote = CHANGED_TESTS_NOTE_UNMATCHED;
  else {
    const passingChangedIds = new Set(
      validationPlan.commands
        .filter(
          (planned, index) => planned.scope === "changed" && validation[index]?.status === "passed",
        )
        .map((planned) => planned.id),
    );
    validationPlan.commands.forEach((planned, index) => {
      if (planned.scope !== "changed") return;
      const entry = validation[index]!;
      // This marker is written by the worker only for a skipped command whose
      // covering command passed. Require that result in this report as well.
      const coveringId =
        entry.status === "skipped"
          ? /^Covered by ([A-Za-z0-9_-]+) \((?:identical command|repository-declared coverage)\)$/.exec(
              entry.limitation ?? "",
            )?.[1]
          : undefined;
      if (entry.status !== "passed" && !(coveringId && passingChangedIds.has(coveringId))) {
        hasUnverifiedChangedTests = true;
      }
      changedTests.push({
        id: planned.id,
        command: entry.command,
        status: entry.status,
        exitCode: entry.exitCode,
        ...(entry.testsRun === undefined ? {} : { testsRun: entry.testsRun }),
      });
    });
    if (changedTests.length === 0) changedTestsNote = CHANGED_TESTS_NOTE_NONE_PLANNED;
  }

  const order = new Map(VALIDATION_REPORT_FAILURE_LABELS.map((label, index) => [label, index]));
  const failures: ValidationReportFailure[] = (failureTriage?.commands ?? [])
    .flatMap((command) =>
      command.failures.map((failure) => ({
        command: command.command,
        runner: failure.runner,
        file: failure.file,
        name: failure.name,
        label: validationReportFailureLabel(failure),
        ...(failure.reasons.includes("failed-on-merge-base")
          ? { onMergeBase: "failed" as const }
          : failure.reasons.includes("passed-on-merge-base")
            ? { onMergeBase: "passed" as const }
            : {}),
      })),
    )
    // Stable: equal labels keep the triage's own order.
    .sort((left, right) => order.get(left.label)! - order.get(right.label)!);
  const counts = Object.fromEntries(
    VALIDATION_REPORT_FAILURE_LABELS.map((label) => [
      label,
      failures.filter((failure) => failure.label === label).length,
    ]),
  ) as Record<ValidationReportFailureLabel, number>;

  const failedEntries = validation.filter((entry) => FAILING_STATUSES.includes(entry.status));
  // The classifier retains failed executions in input order, up to its cap.
  // Command text is a consistency check because separate executions can share it.
  const unexplainedCommands = failedEntries
    .filter((entry, index) => {
      const triage = failureTriage?.commands[index];
      return (
        entry.status === "incomplete" ||
        triage?.command !== entry.command ||
        triage.unattributed ||
        triage.failures.length === 0
      );
    })
    .map((entry) => entry.command)
    .slice(0, MAX_VALIDATION_REPORT_COMMANDS);
  const omittedFailures = (failureTriage?.commands ?? []).reduce(
    (total, command) => total + command.omittedFailures,
    0,
  );

  const outcome = validationReportOutcome({
    validation,
    hasUnverifiedChangedTests,
    changedTestsNote,
    failureTriage,
    unexplainedCommands,
    omittedFailures,
  });
  return {
    version: VALIDATION_REPORT_VERSION,
    ...(outcome ? { outcome } : {}),
    changedTests,
    ...(changedTestsNote ? { changedTestsNote } : {}),
    mergeBase: failureTriage?.mergeBase ?? null,
    failures,
    omittedFailures,
    unexplainedCommands,
    counts,
  };
}

const FAILING_STATUSES: readonly string[] = ["failed", "incomplete"];

function validationReportOutcome(input: {
  validation: readonly ReportValidationEntry[];
  hasUnverifiedChangedTests: boolean;
  changedTestsNote?: string;
  failureTriage?: ValidationFailureTriage;
  unexplainedCommands: readonly string[];
  omittedFailures: number;
}): ValidationReportOutcome | undefined {
  if (input.validation.every((entry) => entry.status === "skipped")) return undefined;

  if (input.hasUnverifiedChangedTests) return "failed";
  if (!input.validation.some((entry) => FAILING_STATUSES.includes(entry.status))) return "passed";
  if (
    input.unexplainedCommands.length > 0 ||
    input.omittedFailures > 0 ||
    input.changedTestsNote === CHANGED_TESTS_NOTE_UNMATCHED
  )
    return "failed";
  const failures = (input.failureTriage?.commands ?? []).flatMap((command) => command.failures);
  if (failures.length === 0) return "failed";
  // Only a failure the triage judged `unrelated` can be inherited; anything
  // `related` or `undetermined` stays the branch's to judge.
  const inherited = failures.every((failure) => {
    if (failure.verdict !== "unrelated") return false;
    const label = validationReportFailureLabel(failure);
    return label === "pre-existing" || label === "flaky";
  });
  return inherited &&
    failures.some((failure) => validationReportFailureLabel(failure) === "pre-existing")
    ? "passed-except-pre-existing"
    : "failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_TEXT_LENGTH;
}

function isCommand(value: unknown): value is string {
  // Match the package validation-entry limit, including the quoted cwd prefix.
  return typeof value === "string" && value.length > 0 && value.length <= 100_000;
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

const STATUSES: readonly string[] = ["passed", "failed", "skipped", "incomplete"];

export function isValidationReport(value: unknown): value is ValidationReport {
  if (
    !isRecord(value) ||
    value.version !== VALIDATION_REPORT_VERSION ||
    (value.outcome !== undefined &&
      !VALIDATION_REPORT_OUTCOMES.includes(value.outcome as ValidationReportOutcome)) ||
    !Array.isArray(value.changedTests) ||
    value.changedTests.length > MAX_VALIDATION_REPORT_COMMANDS ||
    !value.changedTests.every(
      (entry) =>
        isRecord(entry) &&
        isText(entry.id) &&
        isCommand(entry.command) &&
        STATUSES.includes(String(entry.status)) &&
        (entry.exitCode === null || Number.isSafeInteger(entry.exitCode)) &&
        (entry.testsRun === undefined || isCount(entry.testsRun)),
    ) ||
    (value.changedTestsNote !== undefined && !isText(value.changedTestsNote)) ||
    !(
      value.mergeBase === null ||
      (typeof value.mergeBase === "string" && /^[a-f0-9]{40}$/.test(value.mergeBase))
    ) ||
    !Array.isArray(value.failures) ||
    value.failures.length > MAX_TRIAGED_FAILURES ||
    !value.failures.every(
      (entry) =>
        isRecord(entry) &&
        isCommand(entry.command) &&
        VALIDATION_FAILURE_RUNNERS.includes(entry.runner as ValidationFailureRunner) &&
        (entry.file === null || isText(entry.file)) &&
        isText(entry.name) &&
        VALIDATION_REPORT_FAILURE_LABELS.includes(entry.label as ValidationReportFailureLabel) &&
        (entry.onMergeBase === undefined ||
          entry.onMergeBase === "failed" ||
          entry.onMergeBase === "passed"),
    ) ||
    !isCount(value.omittedFailures) ||
    !Array.isArray(value.unexplainedCommands) ||
    value.unexplainedCommands.length > MAX_VALIDATION_REPORT_COMMANDS ||
    !value.unexplainedCommands.every(isCommand) ||
    !isRecord(value.counts)
  )
    return false;
  const counts = value.counts;
  return VALIDATION_REPORT_FAILURE_LABELS.every((label) => isCount(counts[label]));
}

const LABEL_TEXT: Record<ValidationReportFailureLabel, string> = {
  "caused-by-change": "caused by this change",
  "pre-existing": "pre-existing (also fails on the merge base)",
  flaky: "flaky (passed on retry)",
  unrelated: "unrelated to this change",
  undetermined: "undetermined",
};

/** Plain-text label for a reader, e.g. in a prompt or a summary line. */
export function validationReportLabelText(label: ValidationReportFailureLabel): string {
  return LABEL_TEXT[label];
}

const OUTCOME_TEXT: Record<ValidationReportOutcome, string> = {
  passed: "Passed: all checks that ran passed.",
  "passed-except-pre-existing":
    "Passed for this change: failures are accounted for by merge-base or successful retry evidence, and any planned changed-scope checks passed or were covered by passing changed-scope checks.",
  failed:
    "Not passed: a changed-scope check lacks passing evidence, a check was incomplete, or failures remain unaccounted for. See the results below.",
};

/** Plain-text summary of an outcome, e.g. in a prompt or a summary line. */
export function validationReportOutcomeText(outcome: ValidationReportOutcome): string {
  return OUTCOME_TEXT[outcome];
}

/**
 * The report as short Markdown: the outcome, the changed tests, then each
 * failing test with its label. Bounded by the report's own caps.
 */
export function renderValidationReportMarkdown(report: ValidationReport): string {
  const lines = report.outcome ? ["### Outcome", `- ${OUTCOME_TEXT[report.outcome]}`, ""] : [];
  lines.push("### Changed tests");
  if (report.changedTests.length === 0) {
    lines.push(`- ${report.changedTestsNote ?? CHANGED_TESTS_NOTE_NONE_PLANNED}`);
  } else {
    for (const entry of report.changedTests) {
      const exit = entry.exitCode === null ? "" : ` (exit ${entry.exitCode})`;
      const ran =
        entry.testsRun === undefined
          ? ""
          : `, ${entry.testsRun} ${entry.testsRun === 1 ? "test" : "tests"} ran`;
      lines.push(`- \`${entry.command}\`: ${entry.status}${exit}${ran}`);
    }
    if (report.changedTestsNote) lines.push(`- ${report.changedTestsNote}`);
  }
  lines.push("", "### Failing tests");
  if (report.failures.length === 0 && report.unexplainedCommands.length === 0) {
    lines.push("- None.");
  }
  for (const failure of report.failures) {
    const where = failure.file ? `${failure.file}: ` : "";
    // A failure the merge base does not share points at the change (or a
    // flake that only shows under load), whatever its label.
    const base = failure.onMergeBase === "passed" ? "; passes when rerun on the merge base" : "";
    lines.push(`- ${where}${failure.name} — ${LABEL_TEXT[failure.label]}${base}`);
  }
  if (report.omittedFailures > 0) {
    lines.push(`- ${report.omittedFailures} more failing tests were counted but not listed.`);
  }
  for (const command of report.unexplainedCommands) {
    lines.push(`- \`${command}\` did not pass, and no listed test explains it; read its output.`);
  }
  if (report.counts["pre-existing"] > 0 && report.mergeBase) {
    lines.push("", `Pre-existing failures also failed on merge base \`${report.mergeBase}\`.`);
  }
  return lines.join("\n");
}
