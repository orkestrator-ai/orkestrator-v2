/**
 * Runs a part of a test file where a step asked for one
 * (`docs/architecture/test-step.md`, "A part of a test file"): a few tests by their full
 * names, or one module, class or describe block.
 *
 * Only a step's own choice can be a part. Whoever else asks for the file, a change to it
 * or to what its tests share, a repair, a failure, and every doubt about which tests are
 * meant end in a run of the whole file, with the reason on the entry. A part that passed
 * never counts as a pass of its file (`isPassedPart`).
 */
import {
  CHANGE_TEST_LIMITS,
  changeTestPart,
  changeTestPartText,
  isPassedPart,
  isSkippedTestFile,
  type ChangeTestItem,
  type ChangeTestState,
  type SubmittedTest,
} from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { ChangeTestNamedRunner } from "./config.js";
import type { TestListing, TestListRequest } from "./list-tests.js";
import {
  bytesOf,
  clip,
  fitsRecord,
  MAX_NAMES_BYTES,
  number,
  ofSeveralFiles,
  resultsOf,
  someOf,
} from "./partial-runs.js";
import { ruledRunner } from "./ruled-runner.js";
import type { ChangeTestScan } from "./scanner.js";
import {
  fromCwd,
  joined,
  testRunnerAdapter,
  type ListedTest,
  type TestRunnerAdapter,
} from "./test-runners.js";

/** An entry of which a part is to run, and how its file is run. */
export interface PartUnit {
  item: ChangeTestItem;
  /** The command as the project has it, for its time limit. */
  template: string;
  /** The command that runs the file, made to name each test. */
  command: string;
  cwd: string;
  /** The words that name the file to the command. */
  files: string[];
  /** The command takes a whole package, and so does its list. */
  package: boolean;
  adapter: TestRunnerAdapter;
  /** The project's own rule names and lists the tests. */
  rule?: ChangeTestNamedRunner;
}

/** A unit whose tests are known. */
export interface ChosenPart extends PartUnit {
  tests: ListedTest[];
}

/** From here on all of the file runs. The first reason stays. */
export function runWhole(item: ChangeTestItem, why: string): void {
  if (!item.part || item.part.whole) return;
  item.part.whole = clip(why, CHANGE_TEST_LIMITS.note);
}

/** Names asked for twice count once. */
const union = (held: readonly string[], more: readonly string[]): string[] => [
  ...new Set([...held, ...more]),
];

/** Takes an entry's result away, so that it runs (again) with the next ones. */
function runOnceMore(item: ChangeTestItem, why: string): void {
  item.status = "pending";
  item.rerunReason = clip(why, CHANGE_TEST_LIMITS.reason);
  delete item.detail;
  delete item.runId;
  delete item.commandId;
  // One whose part skipped itself may be a gap by now, which says nothing of its other tests.
  delete item.gap;
  delete item.part?.passed;
}

/** Whether the entry holds the result of a part, which passed or skipped itself. */
const hasPartResult = (item: ChangeTestItem): boolean =>
  isPassedPart(item) || (isSkippedTestFile(item) && changeTestPart(item)?.passed !== undefined);

/**
 * Joins one more request for a file with the entry it has. `asked` is the handed-over
 * entry when a step asked, and undefined when the whole file was asked for otherwise.
 */
export function joinPart(
  item: ChangeTestItem,
  asked: Pick<SubmittedTest, "tests" | "section"> | undefined,
  isNew: boolean,
  why: string,
): void {
  const tests = asked?.tests ?? [];
  const sections = asked?.section ? [asked.section] : [];
  if (tests.length + sections.length === 0) {
    runWhole(item, why);
    return;
  }
  if (isNew) {
    item.part = { tests: [...tests], sections };
    return;
  }
  const part = changeTestPart(item);
  // It was asked for as a whole before, and a part adds nothing to that.
  if (!part) return;
  const held = part.tests.length + part.sections.length;
  part.tests = union(part.tests, tests);
  part.sections = union(part.sections, sections);
  const now = part.tests.length + part.sections.length;
  if (now > CHANGE_TEST_LIMITS.partNames)
    runWhole(item, "More of its tests are asked for by name than an entry holds.");
  if (now > held && hasPartResult(item)) runOnceMore(item, "A step asked for more of its tests.");
}

/** The files the scan has to say of whether a part of them is enough. */
export function partFiles(state: ChangeTestState): string[] {
  return [
    ...new Set([
      ...state.items.filter((item) => changeTestPart(item)).map((item) => item.target),
      ...(state.handovers ?? []).flatMap(({ list }) =>
        list.tests.filter((test) => test.tests || test.section).map((test) => test.target),
      ),
    ]),
  ];
}

/** Why the change or an earlier run needs all of this file, or undefined. */
function neededWhole(
  item: ChangeTestItem,
  state: ChangeTestState,
  scan: ChangeTestScan,
  changed: ReadonlySet<string>,
): string | undefined {
  if (changed.has(item.target)) return "The change edits this file.";
  const shared = scan.parts?.find((entry) => entry.file === item.target);
  if (!shared) return "Nothing says whether the change edits what its tests share.";
  if (shared.via) {
    return shared.traced === false
      ? `The change edits ${shared.via}, and nothing shows that its tests do not use it.`
      : `The change edits ${shared.via}, which its tests share.`;
  }
  if (hasPartResult(item)) return undefined;
  const ranAt = [item.headRef, ...state.runs.map((run) => run.headRef)];
  return ranAt.some((head) => head !== undefined && head !== scan.head)
    ? "The code changed after the first tests ran, as in a repair."
    : undefined;
}

/** Turns each part into a run of its whole file where the checked change asks for that. */
export function widenParts(
  items: readonly ChangeTestItem[],
  state: ChangeTestState,
  scan: ChangeTestScan,
): void {
  const changed = new Set(scan.changedFiles.map((file) => file.path));
  for (const item of items) {
    if (!item.part) continue;
    const why = changeTestPart(item) && neededWhole(item, state, scan, changed);
    if (why) runWhole(item, why);
    // Its own request for the whole file may have come after the part had its result.
    if (item.part.whole && item.part.passed) {
      if (isSkippedTestFile(item) || (item.status === "unfinished" && !item.gap))
        runOnceMore(item, "Only a part of it had run, and now all of it is asked for.");
      delete item.part.passed;
    }
  }
}

/** What to ask the environment for each unit. */
export const partRequests = (units: readonly PartUnit[]): TestListRequest[] =>
  units.map(({ adapter, command, files, cwd }) => ({
    command: adapter.listing(command, files),
    cwd,
  }));

/** The listed tests a part names, or why that is not certain. */
function testsOf(unit: PartUnit, listed: readonly ListedTest[]): ListedTest[] | string {
  const { item, adapter } = unit;
  const part = item.part!;
  const file = fromCwd(unit.cwd, item.target);
  const spelled = listed.map((test) => ({
    test,
    names: adapter.spellings(test, file, item.target),
  }));
  const plain = (name: string): string =>
    adapter.separators.length === 1 ? joined([name], adapter.separators[0]!) : name.trim();
  const chosen = new Set<ListedTest>();
  for (const asked of part.tests) {
    const name = plain(asked);
    const found = spelled.filter(({ names }) => names.includes(name));
    if (found.length !== 1) {
      return found.length === 0
        ? `It has no test with the full name "${clip(asked, 200)}".`
        : `${number(found.length)} of its tests have the name "${clip(asked, 200)}".`;
    }
    chosen.add(found[0]!.test);
  }
  for (const asked of part.sections) {
    const name = plain(asked);
    /** What stands before the section, such as the program that holds its module. */
    const places = new Set<string>();
    for (const { test, names } of spelled) {
      const inside = names.find((spelling) =>
        adapter.separators.some((separator) => spelling.startsWith(`${name}${separator}`)),
      );
      if (inside === undefined) continue;
      if (test.reopened?.includes(name))
        return `More than one of its sections has the name "${clip(asked, 200)}".`;
      places.add(test.id.endsWith(inside) ? test.id.slice(0, -inside.length) : "");
      chosen.add(test);
    }
    if (places.size !== 1) {
      return places.size === 0
        ? `It has no section with the full name "${clip(asked, 200)}".`
        : `${number(places.size)} sections have the name "${clip(asked, 200)}".`;
    }
  }
  const foreign = [...chosen].find((test) => unit.package && !adapter.isFrom?.(test, item.target));
  if (foreign) return `Nothing shows that "${clip(foreign.name, 200)}" is a test of this file.`;
  // A test that cannot be named runs with all others like it.
  const grouped = [...chosen].some((test) => test.group);
  const tests = listed.filter((test) => chosen.has(test) || (grouped && test.group));
  const taken = new Set(tests);
  const others = listed.filter((test) => !taken.has(test));
  const mistaken = adapter.mistakenFor?.(tests, others);
  return mistaken
    ? `The runner or its report cannot tell "${clip(mistaken.name, 200)}" from a test that is asked for.`
    : tests;
}

/**
 * Finds the tests of each part in the lists. One whose list is not certain, or in which a
 * name or a section is missing or there twice, runs as a whole.
 */
export function chooseParts(
  units: readonly PartUnit[],
  lists: ReadonlyArray<TestListing | null> | undefined,
): ChosenPart[] {
  // The tests each of them asks for are on the record while it runs.
  let asking = 0;
  return units.flatMap((unit, index): ChosenPart[] => {
    const { item, adapter } = unit;
    const whole = (why: string): [] => {
      runWhole(item, why);
      return [];
    };
    const listing = lists?.[index];
    const listed = listing && adapter.readListing(listing);
    if (!listed) return whole("Its tests could not be listed for certain.");
    const tests = testsOf(unit, listed);
    if (typeof tests === "string") return whole(tests);
    if (tests.length === listed.length) return whole("The part holds every test there is.");
    const ids = tests.map((test) => test.id);
    const { contents } = adapter.running(unit.command, unit.files, tests, "");
    asking += bytesOf(ids);
    if (
      !fitsRecord(ids) ||
      Buffer.byteLength(contents) > MAX_NAMES_BYTES ||
      asking > CHANGE_TEST_LIMITS.partialTotalBytes
    )
      return whole("The part has more tests than can be asked for by name.");
    item.part!.size = {
      tests: tests.length,
      total: listed.length,
      ...(unit.package ? { package: true as const } : {}),
    };
    return [{ ...unit, tests }];
  });
}

/**
 * Notes that a run holds only these tests. The command stays off the entry: a version from
 * before this would read its pass as one of the whole file.
 */
export function markPartStarted(chosen: ChosenPart, runId: string, commandId: string): void {
  const { item, tests, command, cwd, rule } = chosen;
  delete item.commandId;
  item.part!.run = {
    runId,
    commandId,
    asked: tests.map((test) => test.id),
    command,
    cwd,
    ...(rule ? { ruled: true as const } : {}),
  };
}

/** The command of this run that runs the entry's part. */
export function partCommand(item: ChangeTestItem, runId: string): string | undefined {
  const run = item.part?.run;
  return run?.runId === runId ? run.commandId : undefined;
}

/** The run ended before the command could start, or another one ran in its place. */
export function unmarkParts(state: ChangeTestState, runId: string, commandId?: string): void {
  for (const { part } of state.items) {
    if (part?.run?.runId !== runId) continue;
    if (commandId === undefined || part.run.commandId === commandId) delete part.run;
  }
}

/** What a part's run means for its entry. */
export type PartOutcome =
  /** Every test of it has a result. Only what its own file reported counts. */
  | { status: "passed" | "skipped"; detail: string; passed: number; skipped: number }
  /** It gave something else than what was asked for, so the whole file has to run. */
  | { status: "whole"; why: string; detail: string }
  /** It was stopped and shows no failure, so it may run again. */
  | { status: "stopped" };

/**
 * Reads the run of a part. An exit code of 0 is not enough: most runners pass over a name
 * they do not have. A failure does not count yet, because a test may need what another one
 * of its file leaves behind.
 */
export function readPart(
  item: ChangeTestItem,
  result: ReviewValidationResult,
  report: ReviewValidationTestReport | undefined,
): PartOutcome {
  const run = item.part!.run!;
  const { target } = item;
  const adapter = run.ruled
    ? ruledRunner({ command: "", list: "" }, target, new Set(run.asked))
    : testRunnerAdapter(run.command)!;
  const rows = report?.tests ?? [];
  const failing = [...resultsOf(rows, adapter.idOf)].flatMap(([id, row]) =>
    row.status === "failed" ? [id] : [],
  );
  const own = adapter.idNamesFile
    ? rows
    : rows.filter((row) => adapter.isOf(row, fromCwd(run.cwd, target), target));
  const results = resultsOf(ofSeveralFiles(adapter, own) ? [] : own, adapter.idOf);
  const statusOf = (id: string): "passed" | "skipped" | undefined => {
    const row = results.get(id);
    if (!row || row.cleanupOpen || row.status === "failed") return undefined;
    if (row.status === "passed") return "passed";
    return adapter.skippedItself(row) ? "skipped" : undefined;
  };
  const failed = new Set(failing);
  const missing = run.asked.filter((id) => statusOf(id) === undefined && !failed.has(id));
  const skipped = run.asked.filter((id) => statusOf(id) === "skipped").length;
  const unanswered = `${number(missing.length)} of the ${number(run.asked.length)} tests asked for by name gave no result: ${someOf(missing, failing.length > 0 ? 2 : 5)}.`;
  // A runner that does not heed the names may run any number of others.
  const asked = new Set(run.asked);
  const runsWith = adapter.runsWith?.(run.asked);
  const others = [...results].flatMap(([id, row]) =>
    row.status === "passed" &&
    !asked.has(id) &&
    !runsWith?.(id) &&
    (item.part!.size?.package || adapter.isOf(row, fromCwd(run.cwd, target), target))
      ? [id]
      : [],
  );
  const unasked = `${number(others.length)} ${others.length === 1 ? "test" : "tests"} ran that nobody asked for: ${someOf(others)}.`;
  if (failing.length > 0) {
    const why = "It failed when only a part of it ran.";
    return {
      status: "whole",
      why,
      detail: `${why} Failing: ${someOf(failing, missing.length > 0 ? 2 : 5)}. ${missing.length > 0 ? `${unanswered} ` : ""}All of it runs once before that counts.`,
    };
  }
  if (result.status === "incomplete") return { status: "stopped" };
  // The worker fails a command that ran no test, also when each of them skipped itself.
  const onlySkipped =
    result.status === "failed" && result.exitCode === 0 && skipped === run.asked.length;
  if (result.status === "failed" && !onlySkipped) {
    const why = "Its command failed when only a part of it ran.";
    return {
      status: "whole",
      why,
      detail: `${why} ${missing.length > 0 ? `${unanswered} ` : ""}All of it runs once before that counts.`,
    };
  }
  if (missing.length > 0) {
    return {
      status: "whole",
      why: "The runner did not run the tests that were asked for by name.",
      detail: `${unanswered} All of it runs.`,
    };
  }
  if (others.length > 0) {
    return {
      status: "whole",
      why: "The runner ran other tests than the ones that were asked for by name.",
      detail: `${unasked} All of it runs.`,
    };
  }
  const size = changeTestPartText(item);
  return skipped === run.asked.length
    ? {
        status: "skipped",
        detail: `Only a part of it ran, and every test of that skipped itself: ${size}.`,
        passed: 0,
        skipped,
      }
    : {
        status: "passed",
        detail: `Only a part of it ran, and that passed: ${size}.`,
        passed: run.asked.length - skipped,
        skipped,
      };
}
