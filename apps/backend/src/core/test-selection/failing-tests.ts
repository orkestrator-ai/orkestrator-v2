/**
 * Judges a failed command test by test: which failures this machine explains,
 * because their own output names a program or library that is missing on it, and
 * which the change still has to answer for (`docs/architecture/test-step.md`,
 * "A problem on this machine").
 */
import {
  CHANGE_TEST_LIMITS,
  type ChangeTestClaim,
  type ChangeTestFailure,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationMissing,
  ReviewValidationTestCase,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";

import { FAILED_BEFORE } from "./gaps.js";
import { shownToolName } from "./missing-tool.js";

type Verdict = NonNullable<ReviewValidationTestReport["verdicts"]>[number];

export interface FailingTest {
  file: string | null;
  title: string;
  verdict?: Verdict;
  /** What it lacks on this machine. Empty for an ordinary failure. */
  lacks: ReviewValidationMissing[];
}

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

/** One spelling of a test's name: runners join its groups in different ways. */
const plainTitle = (title: string): string =>
  title
    .replace(/\s+\[\d+(?:\.\d+)?\s*m?s\]\s*$/, "")
    .replaceAll(" › ", " > ")
    .replace(/\s+/g, " ")
    .trim();
const titleOf = (test: ReviewValidationTestCase): string =>
  plainTitle([...test.groups, test.name].join(" > "));

/** Whether a runner's spelling of a path names this repository file. */
export function samePath(reported: string | null, target: string): boolean {
  if (!reported) return false;
  const file = reported.replaceAll("\\", "/").replace(/^(?:\.{1,2}\/)+/, "");
  return file === target || target.endsWith(`/${file}`) || file.endsWith(`/${target}`);
}

/** Whether two names can be the same test's; one may leave out the outer groups. */
function sameTitle(one: string, other: string): boolean {
  return one === other || one.endsWith(` > ${other}`) || other.endsWith(` > ${one}`);
}

const sameTest = (
  test: { file: string | null; title: string },
  other: { file: string | null; title: string },
): boolean =>
  (test.file === null || other.file === null || samePath(test.file, other.file)) &&
  sameTitle(test.title, other.title);

/** It passed without the change on this machine, so nothing is missing here. */
const passesWithoutChange = (verdict: Verdict | undefined): boolean =>
  verdict?.reasons.includes("passed-on-merge-base") === true;

const isAbout = (claim: ChangeTestClaim, test: { file: string | null; title: string }): boolean => {
  const named = plainTitle(claim.test);
  // "a.test.ts > name" is a usual way to name a test too.
  const [first = "", ...rest] = named.split(" > ");
  if (samePath(test.file, first.replace(/^\.\//, ""))) {
    return rest.length === 0 || sameTitle(rest.join(" > "), test.title);
  }
  return sameTitle(named, test.title);
};

/** Whether the machine and the test's own output bear a claim out. */
const bornOut = (
  claim: ChangeTestClaim,
  test: ReviewValidationTestCase,
  report: ReviewValidationTestReport,
): boolean =>
  test.namesMissing?.includes(claim.missing) === true &&
  report.lookedFor?.some(
    (entry) =>
      entry.name === claim.missing && entry.state === "missing" && !entry.projectDependency,
  ) === true;

/** The failing tests of a command, of `file` alone when it is given. */
export function failingTests(
  report: ReviewValidationTestReport | undefined,
  claims: readonly ChangeTestClaim[] = [],
  file?: string,
): FailingTest[] {
  if (!report) return [];
  const mine = (reported: string | null): boolean => file === undefined || samePath(reported, file);
  const verdicts = (report.verdicts ?? []).filter(
    (entry) => entry.outcome === "failed" && mine(entry.file),
  );
  const cases = report.tests
    .filter((test) => test.status === "failed" && mine(test.file))
    .map((test) => ({ test, file: test.file, title: titleOf(test) }));
  const lacksOf = (entry: (typeof cases)[number], verdict?: Verdict): ReviewValidationMissing[] => {
    if (passesWithoutChange(verdict)) return [];
    if (entry.test.missing?.length) return entry.test.missing;
    return claims
      .filter((claim) => isAbout(claim, entry) && bornOut(claim, entry.test, report))
      .map((claim) => ({
        kind: /\.so(?:\.|$)|\.dylib$/.test(claim.missing) ? "library" : "program",
        name: shownToolName(claim.missing),
      }));
  };
  // One the runner passed on a retry is no failure of the command.
  const retried = (report.verdicts ?? [])
    .filter((entry) => entry.outcome === "flaky")
    .map((entry) => ({ file: entry.file, title: plainTitle(entry.name) }));
  const matched = new Set<(typeof cases)[number]>();
  const tests = verdicts.map((verdict): FailingTest => {
    const known = { file: verdict.file, title: plainTitle(verdict.name) };
    const own = cases.filter((entry) => sameTest(known, entry));
    for (const entry of own) matched.add(entry);
    // One name can stand for several runs, as in two browsers: all have to lack it.
    const lacks = own.map((entry) => lacksOf(entry, verdict));
    return {
      ...known,
      verdict,
      lacks: lacks.every((entry) => entry.length > 0) ? unique(lacks.flat()) : [],
    };
  });
  for (const entry of cases) {
    if (!matched.has(entry) && !retried.some((test) => sameTest(test, entry))) {
      tests.push({ file: entry.file, title: entry.title, lacks: unique(lacksOf(entry)) });
    }
  }
  return tests;
}

function unique(missing: readonly ReviewValidationMissing[]): ReviewValidationMissing[] {
  return [...new Map(missing.map((entry) => [entry.name, entry])).values()];
}

/** Whether the named tests account for every failure of the command. */
export function testsExplainFailure(report: ReviewValidationTestReport): boolean {
  const named = Math.max(
    (report.verdicts ?? []).filter((entry) => entry.outcome === "failed").length,
    report.tests.filter((test) => test.status === "failed").length,
  );
  return (
    (report.unattributed !== true || report.verdictsOmitted === true) &&
    report.summary?.partial !== true &&
    named > 0 &&
    (report.summary?.failed ?? 0) <= named
  );
}

const quoted = (names: readonly string[]): string => {
  const shown = names.slice(0, 5).map((name) => `\`${clip(name, 100)}\``);
  if (names.length > shown.length) shown.push(`${names.length - shown.length} more`);
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0]!;
};

/** "The tools `a` and `b` are missing on this machine." */
export function missingWords(names: readonly ReviewValidationMissing[]): string {
  const missing = unique(names);
  const sentences: string[] = [];
  for (const [kind, one, many] of [
    ["program", "tool", "tools"],
    ["library", "library", "libraries"],
    ["package", "system package", "system packages"],
  ] as const) {
    const names = missing.filter((entry) => entry.kind === kind).map((entry) => entry.name);
    if (names.length === 0) continue;
    sentences.push(
      `The ${names.length === 1 ? one : many} ${quoted(names)} ${names.length === 1 ? "is" : "are"} missing on this machine.`,
    );
  }
  return sentences.join(" ");
}

const missingSentence = (tests: readonly FailingTest[]): string =>
  missingWords(tests.flatMap((test) => test.lacks));

const keyOf = (test: { file?: string | null; title: string }): string =>
  `${test.file ?? ""}\0${clip(test.title, CHANGE_TEST_LIMITS.testName)}`;
const failureKey = (failure: ChangeTestFailure): string => `${failure.file ?? ""}\0${failure.test}`;

/** What a run showed of an entry's tests. */
export interface SeenTests {
  /** Failures this machine does not explain. */
  failing: readonly FailingTest[];
  /** Failures it does explain. */
  lacking: readonly FailingTest[];
  report: ReviewValidationTestReport;
}

/**
 * Whether a run shows that a test which failed because of the change no longer
 * does. One the run says nothing about was perhaps taken away or renamed, so it
 * still has to pass, unless the runner prints only how many tests passed. A
 * JUnit report names them all, and a run in which none passed shows no repair.
 */
function isRepaired(failure: ChangeTestFailure, { report }: SeenTests): boolean {
  const known = { file: failure.file ?? null, title: failure.test };
  const own = report.tests.filter((test) =>
    sameTest(known, { file: test.file, title: titleOf(test) }),
  );
  if (own.length > 0) return own.every((test) => test.status === "passed");
  const namesPasses = report.tests.some((test) => test.status === "passed" && !test.count);
  return (
    !namesPasses &&
    report.summary?.source === "output" &&
    report.summary.passed > 0 &&
    testsExplainFailure(report)
  );
}

/** The tests that failed because of the change before and that this run does not show at all. */
export function vanishedFailures(
  before: readonly ChangeTestFailure[] | undefined,
  seen: SeenTests,
): ChangeTestFailure[] {
  const shown = new Set([...seen.failing, ...seen.lacking].map(keyOf));
  return (before ?? []).filter(
    (failure) => failure.caused && !shown.has(failureKey(failure)) && !isRepaired(failure, seen),
  );
}

/**
 * Notes which tests of a failed entry the change still answers for, and which
 * are new since a Fix was asked for it. `before` is what is known of them.
 * Returns false when the entry can only answer as a whole.
 */
export function noteFailures(
  item: ChangeTestItem,
  seen: SeenTests,
  before: readonly ChangeTestFailure[] | undefined = item.failures,
): boolean {
  // From before the tests were told apart: nothing says which one it was.
  if (item.caused && !before) return false;
  const known = new Map((before ?? []).map((failure) => [failureKey(failure), failure]));
  const open = seen.failing
    .filter((test) => test.verdict?.verdict !== "unrelated")
    .map((test): ChangeTestFailure => {
      const earlier = known.get(keyOf(test));
      const caused = test.verdict?.verdict === "related" || earlier?.caused;
      return {
        ...(test.file ? { file: clip(test.file, CHANGE_TEST_LIMITS.target) } : {}),
        test: clip(test.title, CHANGE_TEST_LIMITS.testName),
        open: true,
        ...(caused ? { caused: true as const } : {}),
        ...(earlier?.asked ? { asked: true as const } : {}),
      };
    });
  const vanished = vanishedFailures(before, seen).map(({ open: _open, ...failure }) => failure);
  const failures = [...open, ...vanished];
  const caused = failures.some((failure) => failure.caused);
  if (failures.some((failure) => !failure.test) || failures.length > CHANGE_TEST_LIMITS.failures) {
    delete item.failures;
    if (caused || (before ?? []).some((failure) => failure.caused)) item.caused = true;
    return false;
  }
  if (caused) item.caused = true;
  else delete item.caused;
  // Fix was shown other failures than these, so these get their own look.
  if (item.fixAsked && known.size > 0 && open.some((failure) => !failure.asked)) {
    delete item.fixAsked;
  }
  if (failures.length > 0) item.failures = failures;
  else delete item.failures;
  return true;
}

/** The names Fix sessions gave, for the reader to look for on the machine. */
export function claimedNames(state: ChangeTestState): string[] {
  return [...new Set((state.cannotRunHere ?? []).map((claim) => claim.missing))];
}

/** Whether an entry holds, or may hold, a failing test a claim names. */
export function claimConcerns(claim: ChangeTestClaim, item: ChangeTestItem): boolean {
  if (item.kind === "file" && isAbout(claim, { file: item.target, title: "" })) return true;
  if (!item.failures) return item.kind !== "check";
  return item.failures.some((failure) =>
    isAbout(claim, { file: failure.file ?? null, title: failure.test }),
  );
}

/** What of a failed entry this machine explains, or undefined when it explains nothing. */
export type MachineJudgement = Pick<ChangeTestItem, "verdict" | "detail" | "machineProblem">;

/** The failing test names of a file, for the reader. */
export function failingNames(names: string[], prefix = "Failed"): string {
  const unique = [...new Set(names)];
  const rest = unique.length - 3;
  return `${prefix}: ${unique.slice(0, 3).join("; ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** Parts the failures of a report by whether this machine explains them. */
export function seenTests(
  report: ReviewValidationTestReport | undefined,
  claims: readonly ChangeTestClaim[] | undefined,
  file?: string,
): SeenTests | undefined {
  const tests = failingTests(report, claims, file);
  if (!report || tests.length === 0) return undefined;
  // What fails without the change too needs no other explanation.
  const lacksSomething = (test: FailingTest): boolean =>
    test.lacks.length > 0 && test.verdict?.verdict !== "unrelated";
  return {
    failing: tests.filter((test) => !lacksSomething(test)),
    lacking: tests.filter(lacksSomething),
    report,
  };
}

/**
 * Judges a failed entry some of whose tests cannot run on this machine. When
 * that is all that is wrong with it, it is a problem of the machine. Otherwise
 * only the rest counts, so that no Fix is asked for what it cannot repair.
 * `cutShort` says in words what of the command never ran. What fails without the
 * change too stays `unrelated`, and is named when it lacks something as well.
 */
export function judgeWithMachine(
  seen: SeenTests | undefined,
  before: readonly ChangeTestFailure[] | undefined,
  cutShort?: string,
): MachineJudgement | undefined {
  if (!seen) return undefined;
  const { failing, lacking, report } = seen;
  const known = failing.filter(
    (test) => test.verdict?.verdict === "unrelated" && test.lacks.length > 0,
  );
  if (lacking.length === 0 && known.length === 0) return undefined;
  const open = failing.filter((test) => test.verdict?.verdict !== "unrelated");
  const vanished = vanishedFailures(before, seen);
  const explained = testsExplainFailure(report);
  const names = (tests: readonly { title: string }[]): string[] => tests.map((test) => test.title);
  if (open.length === 0 && vanished.length === 0 && explained && !cutShort) {
    const own = lacking.length > 0 ? lacking : known;
    const others = failing.length - (lacking.length > 0 ? 0 : known.length);
    const earlier = (before ?? []).some(
      (failure) => failure.caused && lacking.some((test) => keyOf(test) === failureKey(failure)),
    );
    return {
      verdict: lacking.length > 0 ? "undetermined" : "unrelated",
      machineProblem: missingSentence([...lacking, ...known]),
      detail: [
        `${failingNames(names(own), lacking.length > 0 ? "Cannot run here" : "Cannot run here, with or without the change")}.`,
        others > 0
          ? `${others} more ${others === 1 ? "fails" : "fail"} without the change too.`
          : "",
        earlier ? FAILED_BEFORE : "",
      ]
        .filter(Boolean)
        .join(" "),
    };
  }
  if (lacking.length === 0) return undefined;
  const own =
    open.length > 0
      ? failingNames(names(open))
      : vanished.length > 0
        ? `${failingNames(
            vanished.map((failure) => failure.test),
            "Failed before, and not in the results any more",
          )}`
        : "Something in it failed that no named test explains";
  return {
    verdict: open.some((test) => test.verdict?.verdict === "related") ? "related" : "undetermined",
    detail: [
      `${own}.`,
      cutShort ? `${cutShort.replace(/\.$/, "")}.` : "",
      `${lacking.length} more cannot run here: ${missingSentence(lacking)}`,
    ]
      .filter(Boolean)
      .join(" "),
  };
}

/**
 * Says of each claim whether the results bear it out, and why not. Only the
 * runs that hold its test count: another suite says nothing about it.
 */
export function judgeClaims(
  state: ChangeTestState,
  reports: Iterable<ReviewValidationTestReport>,
  /** Claims to leave as they are, because their test still has to run. */
  waits: (claim: ChangeTestClaim) => boolean = () => false,
): void {
  if (!state.cannotRunHere) return;
  const all = [...reports];
  state.cannotRunHere = state.cannotRunHere.map((claim) => {
    if (waits(claim)) return claim;
    const failing = all.flatMap((report) =>
      report.tests
        .filter((test) => test.status === "failed")
        .map((test) => ({ report, test, file: test.file, title: titleOf(test) }))
        .filter((entry) => isAbout(claim, entry)),
    );
    const { problem: _problem, holds: _holds, ...plain } = claim;
    const refuse = (problem: string): ChangeTestClaim => ({
      ...plain,
      problem: clip(problem, CHANGE_TEST_LIMITS.note),
    });
    const name = `\`${clip(claim.missing, 100)}\``;
    if (failing.length === 0) {
      const shown = all.some((report) =>
        report.tests.some((test) => isAbout(claim, { file: test.file, title: titleOf(test) })),
      );
      if (shown) return plain;
      // This run did not hold it, which says nothing about an earlier answer.
      return claim.holds || claim.problem
        ? claim
        : refuse("No failing test of that name is in the results.");
    }
    for (const { report, test, ...known } of failing) {
      const looked = report.lookedFor?.find((entry) => entry.name === claim.missing);
      if (looked?.state === "installed") return refuse(`${name} is installed on this machine.`);
      if (!test.namesMissing?.includes(claim.missing)) {
        return refuse(`The test's own output does not say that ${name} is missing.`);
      }
      if (looked?.state !== "missing") {
        return refuse(`Orkestrator could not check whether ${name} is missing on this machine.`);
      }
      if (looked.projectDependency) {
        return refuse(`The change itself edits ${name} in the project's own packages.`);
      }
      const verdict = report.verdicts?.find(
        (entry) =>
          entry.outcome === "failed" &&
          sameTest({ file: entry.file, title: plainTitle(entry.name) }, known),
      );
      if (passesWithoutChange(verdict)) {
        return refuse("It passes on this machine without the change.");
      }
    }
    return { ...plain, holds: true };
  });
}
