/**
 * Continues a test file that was stopped partway (`docs/architecture/test-step.md`,
 * "Continuing a file that was stopped"). The tests that finished are kept, the runner
 * is asked which tests the file holds, and the next run holds only those without a
 * result. What each runner does in its own way is in `test-runners.ts`.
 *
 * Whatever is not certain ends in a run of the whole file, as it was before.
 */
import { createHash } from "node:crypto";
import {
  CHANGE_TEST_LIMITS,
  type ChangeTestItem,
  type ChangeTestRun,
  type ChangeTestState,
  type PartialTestRun,
} from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationRun,
  ReviewValidationTestCase,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import type { EnvironmentTestLists, TestListing, TestListRequest } from "./list-tests.js";
import {
  fromCwd,
  testRunnerAdapter,
  type ListedTest,
  type TestRunnerAdapter,
} from "./test-runners.js";

/** Runs that may continue one file at one commit, each of which has to finish more tests. */
export const MAX_CONTINUED_RUNS = 5;

/** What the plan needs to know of an entry that waits to go on. */
export interface PartialUnit {
  partial: PartialTestRun;
  entries: ChangeTestItem[];
  /** The command as the project has it, for its time limit. */
  template: string;
  /** The words that name its files to the command, not quoted for a shell. */
  files: string[];
}

/** A unit whose tests are known, and those that still have to run. */
export interface ContinuedUnit extends PartialUnit {
  tests: ListedTest[];
}

/** One argument of a command holds 128 KiB. */
export const MAX_NAMES_BYTES = 120_000;

export const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;
export const number = (value: number): string => value.toLocaleString("en-US");
export const bytesOf = (names: readonly string[]): number =>
  names.reduce((sum, name) => sum + Buffer.byteLength(name) + 1, 0);
export const fitsRecord = (names: readonly string[]): boolean =>
  names.length <= CHANGE_TEST_LIMITS.partialTests &&
  bytesOf(names) <= CHANGE_TEST_LIMITS.partialBytes;
/** What the record holds of one file, with the tests a run is going through now. */
const sizeOf = ({ done, skipped, run }: PartialTestRun): number =>
  bytesOf(done) + bytesOf(skipped) + bytesOf(run?.asked ?? []);
const totalSize = (partials: readonly PartialTestRun[] | undefined): number =>
  (partials ?? []).reduce((sum, partial) => sum + sizeOf(partial), 0);
/** One value for a list of tests, whatever its order. */
const listHash = (ids: readonly string[]): string =>
  createHash("sha256")
    .update(JSON.stringify([...ids].sort()))
    .digest("hex");
const isOpen = (item: ChangeTestItem | undefined): boolean =>
  item?.status === "pending" || item?.status === "unfinished";

/** "a, b, c and 4 more" */
export function someOf(names: readonly string[], shown = 5): string {
  const rest = names.length - shown;
  const named = names.slice(0, shown).map((name) => clip(name, 120));
  return `${named.join(", ")}${rest > 0 ? ` and ${number(rest)} more` : ""}`;
}

/** "a second run", "2 later runs" */
const inRuns = (runs: number): string => (runs === 1 ? "a second run" : `${runs} later runs`);

/** What an entry says that passed in more than one run. */
export const continuedDetail = ({
  rest,
  total,
  runs,
}: NonNullable<ChangeTestItem["continued"]>): string =>
  `Continued: ${number(rest)} of ${number(total)} tests ran in ${inRuns(runs)}.`;

export function partialOf(
  state: ChangeTestState,
  item: Pick<ChangeTestItem, "id">,
): PartialTestRun | undefined {
  return state.partial?.find((partial) => partial.items.includes(item.id));
}

/** The command of this run that continues the entry, which the entry itself does not name. */
export function continuedCommand(
  state: ChangeTestState,
  item: Pick<ChangeTestItem, "id">,
  runId: string,
): string | undefined {
  const run = partialOf(state, item)?.run;
  return run?.runId === runId ? run.commandId : undefined;
}

/** Forgets what was kept of one file, which then starts again. */
export function dropPartial(state: ChangeTestState, partial: PartialTestRun): void {
  const left = state.partial?.filter((one) => one !== partial) ?? [];
  if (left.length > 0) state.partial = left;
  else delete state.partial;
}

/** From here on the file runs as a whole at this commit, once whatever its tries say. */
function wholeFrom(partial: PartialTestRun, why: string): void {
  partial.whole = clip(why, CHANGE_TEST_LIMITS.note);
  partial.owed = true;
  partial.done = [];
  partial.skipped = [];
}

/**
 * Forgets what may not be joined with the next run: an entry that got its result
 * another way, another commit, and other packages or settings. One that runs as a
 * whole for a reason of its own goes on doing so at its commit.
 */
export function prunePartialRuns(
  state: ChangeTestState,
  head: string,
  environment: string | undefined,
): void {
  const byId = new Map(state.items.map((item) => [item.id, item]));
  for (const partial of state.partial ?? []) {
    const same = partial.headRef === head && partial.items.every((id) => isOpen(byId.get(id)));
    if (!same || (!partial.whole && partial.environment !== environment))
      dropPartial(state, partial);
  }
}

/** Forgets what was kept of entries that have their result now. */
export function dropSettledPartials(state: ChangeTestState): void {
  const open = new Set(state.items.filter(isOpen).map((item) => item.id));
  for (const partial of state.partial ?? [])
    if (!partial.items.every((id) => open.has(id))) dropPartial(state, partial);
}

/** For a person who starts the tests again: nothing is kept from before. */
export function forgetPartialRuns(state: ChangeTestState): void {
  delete state.partial;
}

/** For a person who retries the step: what can go on does, with all its runs. */
export function renewPartialRuns(state: ChangeTestState): void {
  for (const partial of state.partial ?? []) {
    if (partial.whole || partial.done.length === 0) dropPartial(state, partial);
    else partial.runs = 0;
  }
}

/** The tests of these results by id. A failure counts, whatever the others of its name say. */
export function resultsOf(
  rows: readonly ReviewValidationTestCase[],
  idOf: (row: ReviewValidationTestCase) => string | null,
): Map<string, ReviewValidationTestCase> {
  const found = new Map<string, ReviewValidationTestCase>();
  for (const row of rows) {
    const id = idOf(row);
    if (id !== null && found.get(id)?.status !== "failed") found.set(id, row);
  }
  return found;
}

/** Whether several files go by these results, as when a test ran one with a like name. */
export const ofSeveralFiles = (
  adapter: TestRunnerAdapter,
  rows: readonly ReviewValidationTestCase[],
): boolean => !adapter.idNamesFile && new Set(rows.map((row) => row.file)).size > 1;

/** What is known of the environment once a run ended. */
export interface AfterRun {
  /** What is installed and set up now. */
  environment?: string;
  /** What {@link doneFileLists} asked for, by entry. */
  lists?: ReadonlyMap<string, TestListing | null>;
}

/** The entries a stopped command seems to be done with, for a runner that names no file. */
function doneEntries(
  entry: ChangeTestRun | undefined,
  result: ReviewValidationResult,
  items: readonly ChangeTestItem[],
  report: ReviewValidationTestReport | undefined,
) {
  const command = entry?.partable?.find((one) => one.commandId === result.id);
  const adapter = command && testRunnerAdapter(command.command);
  if (
    !command ||
    !adapter?.doneFiles ||
    !report ||
    result.status !== "incomplete" ||
    report.omitted > 0
  )
    return undefined;
  const files = items.map((item) => fromCwd(command.cwd, item.target));
  const done = adapter.doneFiles(report.tests, files).map((at) => items[at]!);
  return { command, adapter, report, done };
}

/** What to ask the environment before {@link withListedFiles} counts a file as done. */
export function doneFileLists(
  entry: ChangeTestRun | undefined,
  result: ReviewValidationResult,
  items: readonly ChangeTestItem[],
  report: ReviewValidationTestReport | undefined,
): Array<{ item: string; request: TestListRequest }> {
  const found = doneEntries(entry, result, items, report);
  return (found?.done ?? []).map((item) => {
    const { command, adapter } = found!;
    const files = [fromCwd(command.cwd, item.target)];
    return {
      item: item.id,
      request: { command: adapter.listing(command.command, files), cwd: command.cwd },
    };
  });
}

/**
 * The results of a stopped command, each with the listed file it belongs to where the
 * runner names something else, so that the files it finished keep their result. Such a
 * file is done once every test of its own list is, in an environment that is the same.
 */
export function withListedFiles(
  entry: ChangeTestRun | undefined,
  result: ReviewValidationResult,
  items: readonly ChangeTestItem[],
  report: ReviewValidationTestReport | undefined,
  after: AfterRun,
): ReviewValidationTestReport | undefined {
  const found = doneEntries(entry, result, items, report);
  if (!found || !entry?.environment || after.environment !== entry.environment) return report;
  const { command, adapter } = found;
  const results = resultsOf(found.report.tests, adapter.idOf);
  const done = found.done.filter((item) => {
    const listing = after.lists?.get(item.id);
    const listed = listing && adapter.readListing(listing);
    return listed?.every(({ id }) => {
      const row = results.get(id);
      return row !== undefined && row.status !== "failed" && row.fileComplete === true;
    });
  });
  const tests = found.report.tests.map((row) => {
    const owner = done.find((item) =>
      adapter.isOf(row, fromCwd(command.cwd, item.target), item.target),
    );
    if (!owner) return row;
    const { nextFile: _next, ...rest } = row;
    return { ...rest, file: owner.target };
  });
  return { ...found.report, tests };
}

/**
 * Keeps the finished tests of each file this stopped command left without a result.
 * A file with a failing test keeps none: that failure is judged by itself.
 */
export function keepPartialRuns(
  state: ChangeTestState,
  entry: ChangeTestRun | undefined,
  result: ReviewValidationResult,
  items: readonly ChangeTestItem[],
  report: ReviewValidationTestReport | undefined,
): void {
  const command = entry?.partable?.find((one) => one.commandId === result.id);
  const adapter = command && testRunnerAdapter(command.command);
  if (!entry?.environment || !command || !adapter || !report) return;
  if (result.status !== "incomplete") return;
  const open = items.filter((item) => item.kind === "file" && item.status === "unfinished");
  // Two listed files may both fit a short name.
  const ownerOf = (row: ReviewValidationTestCase): ChangeTestItem | undefined => {
    const owners = items.filter((item) =>
      adapter.isOf(row, fromCwd(command.cwd, item.target), item.target),
    );
    return owners.length === 1 ? owners[0] : undefined;
  };
  const rowsOf = new Map<ChangeTestItem, ReviewValidationTestCase[]>();
  if (!command.package) {
    for (const row of report.tests) {
      const owner = ownerOf(row);
      if (owner) rowsOf.set(owner, [...(rowsOf.get(owner) ?? []), row]);
    }
    // One of them may have run the other itself, from elsewhere or with other settings.
    // That one may not have finished a test of its own yet, so only the first counts.
    const holding = open.filter((item) => rowsOf.has(item));
    if (adapter.oneByOne(command.command) && holding.some((item) => item !== open[0])) return;
  }
  const units = command.package ? [open] : open.map((item) => [item]);
  for (const unit of units) {
    if (unit.length === 0) continue;
    const known = partialOf(state, unit[0]!);
    if (known?.whole) continue;
    const rows = command.package ? report.tests : (rowsOf.get(unit[0]!) ?? []);
    if (rows.some((row) => row.status === "failed")) continue;
    if (!command.package && ofSeveralFiles(adapter, rows)) continue;
    const results = resultsOf(
      rows.filter((row) => !row.cleanupOpen),
      adapter.idOf,
    );
    const done = [...results.keys()];
    const skipped = done.filter((id) => results.get(id)!.status === "skipped");
    if (done.length === 0 || !fitsRecord(done)) continue;
    const held = (state.partial ?? []).filter((partial) => partial !== known);
    if (
      held.length >= CHANGE_TEST_LIMITS.partialRuns ||
      totalSize(held) + bytesOf(done) + bytesOf(skipped) > CHANGE_TEST_LIMITS.partialTotalBytes
    )
      continue;
    const durationMs =
      command.package || items.length === 1
        ? result.durationMs
        : rows.reduce((sum, row) => sum + (row.durationMs ?? 0), 0);
    state.partial = [
      ...held,
      {
        items: unit.map((item) => item.id),
        headRef: entry.headRef,
        command: command.command,
        cwd: command.cwd,
        ...(command.package ? { package: true as const } : {}),
        environment: entry.environment,
        done,
        skipped,
        durationMs: Math.round(durationMs),
        runs: known?.runs ?? 0,
      },
    ];
  }
}

/** What to ask the environment for each unit. */
export const listRequests = (units: readonly PartialUnit[]): TestListRequest[] =>
  units.map(({ partial, files }) => ({
    command: testRunnerAdapter(partial.command)!.listing(partial.command, files),
    cwd: partial.cwd,
  }));

/**
 * Works out what is left of each unit from the lists. One whose list is not certain or
 * not the one from before, or whose finished tests are not all in it, runs as a whole.
 */
export function continueUnits(
  state: ChangeTestState,
  units: readonly PartialUnit[],
  found: EnvironmentTestLists | undefined,
): ContinuedUnit[] {
  // The tests each of them asks for are on the record while it runs.
  let asking = 0;
  return units.flatMap((unit, index): ContinuedUnit[] => {
    const { partial } = unit;
    const adapter = testRunnerAdapter(partial.command)!;
    const whole = (why: string): [] => {
      wholeFrom(partial, why);
      // That run is the one that starts now.
      delete partial.owed;
      for (const item of unit.entries)
        item.rerunReason = clip(`It was stopped partway. ${why}`, CHANGE_TEST_LIMITS.reason);
      return [];
    };
    const listing = found?.lists[index];
    const listed = listing && adapter.readListing(listing);
    if (!listed) return whole("Its tests could not be listed for certain, so all of it runs.");
    if (found.environment !== partial.environment)
      return whole("The packages or settings changed since it was stopped, so all of it runs.");
    const ids = new Set(listed.map((test) => test.id));
    // A test that was asked for and gave no result may be the one that is gone.
    const hash = listHash([...ids]);
    if ((partial.listed ?? hash) !== hash)
      return whole("The list of its tests is another one than before, so all of it runs.");
    if (!partial.done.every((id) => ids.has(id)))
      return whole("The names of its tests change from run to run, so all of it runs.");
    const done = new Set(partial.done);
    const open = listed.filter((test) => !done.has(test.id));
    // Every test finished and it still did not end, which only a whole run can show.
    if (open.length === 0)
      return whole("All of its tests had finished and it did not end, so all of it runs.");
    const grouped = open.some((test) => test.group);
    const tests = grouped ? listed.filter((test) => test.group || !done.has(test.id)) : open;
    const asked = new Set(tests.map((test) => test.id));
    const { contents } = adapter.running(partial.command, unit.files, tests, "");
    if (!fitsRecord([...asked]) || Buffer.byteLength(contents) > MAX_NAMES_BYTES)
      return whole("It has more tests than can be asked for by name, so all of it runs.");
    const size = bytesOf([...asked]);
    if (totalSize(state.partial) + asking + size > CHANGE_TEST_LIMITS.partialTotalBytes)
      return whole("Too much is kept of other files to go on with this one, so all of it runs.");
    asking += size;
    partial.listed = hash;
    partial.done = partial.done.filter((id) => !asked.has(id));
    partial.skipped = partial.skipped.filter((id) => !asked.has(id));
    partial.rest ??= asked.size;
    partial.total = listed.length;
    return [{ ...unit, tests }];
  });
}

/**
 * Notes that a run holds only these tests. The command stays off the entries: a version
 * from before this would read its pass as one of the whole file.
 */
export function markContinued(
  { partial, tests, entries }: ContinuedUnit,
  runId: string,
  commandId: string,
): void {
  partial.runs += 1;
  partial.run = { runId, commandId, asked: tests.map((test) => test.id) };
  delete partial.owed;
  const words = `It was stopped partway, so only ${number(tests.length)} of its ${number(partial.total!)} tests run, those without a result.`;
  for (const item of entries) {
    delete item.commandId;
    item.rerunReason = words;
  }
}

/** The run ended before the command could start, so it was none. */
export function unmarkContinued(state: ChangeTestState, runId: string, commandId?: string): void {
  for (const partial of state.partial ?? []) {
    const { run } = partial;
    if (run?.runId !== runId || (commandId !== undefined && run.commandId !== commandId)) continue;
    partial.runs -= 1;
    delete partial.run;
  }
}

/** What a continued run means for the entries it was for. */
export type ContinuedOutcome =
  | {
      status: "passed" | "skipped";
      continued: NonNullable<ChangeTestItem["continued"]>;
      durationMs: number;
    }
  | { status: "unfinished"; detail: string; progressed: boolean };

/**
 * Reads a continued run. Only the tests it was asked for count, from the file it was
 * for, and the file passes once every one of them has a result. An exit code of 0 says
 * less: most runners pass over a name they do not have.
 */
export function readContinuedRun(
  state: ChangeTestState,
  partial: PartialTestRun,
  result: ReviewValidationResult,
  run: Pick<ReviewValidationRun, "status">,
  report: ReviewValidationTestReport | undefined,
  environment: string | undefined,
): ContinuedOutcome {
  const adapter = testRunnerAdapter(partial.command)!;
  const { asked } = partial.run!;
  delete partial.run;
  const rows = report?.tests ?? [];
  // A failure counts wherever it is from, and a pass only from the file itself.
  const failing = [...resultsOf(rows, adapter.idOf)].flatMap(([id, row]) =>
    row.status === "failed" ? [id] : [],
  );
  const target = state.items.find((item) => item.id === partial.items[0])!.target;
  const own = adapter.idNamesFile
    ? rows
    : rows.filter((row) => adapter.isOf(row, fromCwd(partial.cwd, target), target));
  const results = resultsOf(ofSeveralFiles(adapter, own) ? [] : own, adapter.idOf);
  const answers = (id: string): boolean => {
    const row = results.get(id);
    if (!row || row.cleanupOpen) return false;
    return row.status === "passed" || (row.status === "skipped" && adapter.skippedItself(row));
  };
  const answered = asked.filter(answers);
  const missing = asked.filter((id) => !answers(id));
  const unanswered = `${number(missing.length)} of the ${number(asked.length)} tests asked for by name gave no result: ${someOf(missing)}.`;
  const unfinished = (detail: string, progressed = false): ContinuedOutcome => ({
    status: "unfinished",
    detail: clip(detail, CHANGE_TEST_LIMITS.note),
    progressed,
  });
  if (environment !== partial.environment) {
    wholeFrom(
      partial,
      environment === undefined
        ? "Nothing shows that the packages and settings stayed the same while it was continued."
        : "The packages or settings changed while it was continued.",
    );
    return unfinished(`${partial.whole} All of it runs again.`);
  }
  // The worker fails a command that ran no test, also when each of them skipped itself.
  const onlySkipped =
    result.status === "failed" &&
    result.exitCode === 0 &&
    missing.length === 0 &&
    answered.every((id) => results.get(id)!.status === "skipped");
  const ended = result.status === "passed" || onlySkipped;
  if (failing.length > 0 || (result.status === "failed" && !ended)) {
    // Some tests need what another test of their file leaves behind.
    wholeFrom(partial, "It failed when only the rest of it ran.");
    const why =
      failing.length > 0
        ? `Failing: ${someOf(failing)}. `
        : missing.length > 0
          ? `${unanswered} `
          : "";
    return unfinished(`${partial.whole} ${why}All of it runs once more before that counts.`);
  }
  const total = partial.total ?? partial.done.length + asked.length;
  const skippedNow = answered.filter((id) => results.get(id)!.status === "skipped");
  if (missing.length === 0 && ended) {
    // One that ran again beside the others is counted there.
    const kept = partial.done.filter((id) => !answers(id));
    const skippedBefore = new Set(partial.skipped);
    const skipped = kept.filter((id) => skippedBefore.has(id)).length;
    dropPartial(state, partial);
    return {
      status: partial.skipped.length + skippedNow.length === total ? "skipped" : "passed",
      continued: {
        runs: partial.runs,
        rest: partial.rest ?? asked.length,
        total,
        kept: { passed: kept.length - skipped, skipped },
        ran: { passed: answered.length - skippedNow.length, skipped: skippedNow.length },
      },
      durationMs: partial.durationMs + result.durationMs,
    };
  }
  partial.done.push(...answered);
  partial.skipped.push(...skippedNow);
  partial.durationMs += Math.round(result.durationMs);
  // A person's stop says nothing about the file.
  if (run.status === "cancelled") partial.runs -= 1;
  const progressed = answered.length > 0;
  const words =
    result.status === "passed"
      ? unanswered
      : `${number(partial.done.length)} of its ${number(total)} tests have finished in ${number(partial.runs + 1)} runs.`;
  if (
    !fitsRecord(partial.done) ||
    totalSize(state.partial) > CHANGE_TEST_LIMITS.partialTotalBytes
  ) {
    wholeFrom(partial, "It has more tests than can be kept, so all of it runs.");
  } else if (result.status === "passed" && !progressed) {
    // Asking for the same names again would end the same way.
    wholeFrom(partial, "Its tests could not be run by name, so all of it runs.");
  } else if (progressed && partial.runs < MAX_CONTINUED_RUNS) {
    partial.owed = true;
  }
  return unfinished(words, progressed);
}

/** Whether the entry gets another run, whatever its tries say. */
export const isOwed = (state: ChangeTestState, item: ChangeTestItem): boolean =>
  partialOf(state, item)?.owed === true;

/** Whether the entry was continued as often as it may be. */
export const isSpent = (state: ChangeTestState, item: ChangeTestItem): boolean => {
  const partial = partialOf(state, item);
  return partial !== undefined && !partial.whole && partial.runs >= MAX_CONTINUED_RUNS;
};
