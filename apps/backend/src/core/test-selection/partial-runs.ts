/**
 * Continues a test file that was stopped partway (`docs/architecture/test-step.md`,
 * "Continuing a file that was stopped"). The tests that finished are kept, the runner
 * is asked which tests the file holds, and the next run holds only those without a
 * result. What each runner does in its own way is in `test-runners.ts`.
 *
 * Whatever is not certain ends in a run of the whole file, as it was before.
 */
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
import type { EnvironmentTestLists, TestListRequest } from "./list-tests.js";
import { fromCwd, testRunnerAdapter, type ListedTest } from "./test-runners.js";

/** Runs that may continue one file at one commit, each of which has to finish more tests. */
export const MAX_CONTINUED_RUNS = 5;

/** What the plan needs to know of an entry that waits to go on. */
export interface PartialUnit {
  partial: PartialTestRun;
  entries: ChangeTestItem[];
  /** The command as the project has it, for its time limit. */
  template: string;
  /** The words that name its files to the command. */
  files: string;
}

/** A unit whose tests are known, and those that still have to run. */
export interface ContinuedUnit extends PartialUnit {
  tests: ListedTest[];
}

/** One argument of a command holds 128 KiB. */
const MAX_NAMES_BYTES = 120_000;

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;
const number = (value: number): string => value.toLocaleString("en-US");
const bytesOf = (names: readonly string[]): number =>
  names.reduce((sum, name) => sum + Buffer.byteLength(name) + 1, 0);
const fitsRecord = (names: readonly string[]): boolean =>
  names.length <= CHANGE_TEST_LIMITS.partialTests &&
  bytesOf(names) <= CHANGE_TEST_LIMITS.partialBytes;
const isOpen = (item: ChangeTestItem | undefined): boolean =>
  item?.status === "pending" || item?.status === "unfinished";

/** "a, b, c and 4 more" */
function someOf(names: readonly string[], shown = 5): string {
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
function resultsOf(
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

/**
 * The results of a stopped command, each with the listed file it belongs to where the
 * runner names something else, so that the files it finished keep their result.
 */
export function withListedFiles(
  entry: ChangeTestRun | undefined,
  result: ReviewValidationResult,
  items: readonly ChangeTestItem[],
  report: ReviewValidationTestReport | undefined,
): ReviewValidationTestReport | undefined {
  const command = entry?.partable?.find((one) => one.commandId === result.id);
  const byFile = command && testRunnerAdapter(command.command)?.byFile;
  if (!byFile || !report || result.status !== "incomplete" || report.omitted > 0) return report;
  const files = items.map(({ target }) => ({ target, file: fromCwd(command.cwd, target) }));
  return { ...report, tests: byFile(report.tests, files) };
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
    if (adapter.oneByOne(command.command) && open.filter((item) => rowsOf.has(item)).length > 1)
      return;
  }
  const units = command.package ? [open] : open.map((item) => [item]);
  for (const unit of units) {
    if (unit.length === 0) continue;
    const known = partialOf(state, unit[0]!);
    if (known?.whole) continue;
    const rows = command.package ? report.tests : (rowsOf.get(unit[0]!) ?? []);
    if (rows.some((row) => row.status === "failed")) continue;
    const results = resultsOf(rows, adapter.idOf);
    const done = [...results.keys()];
    if (done.length === 0 || !fitsRecord(done)) continue;
    const held = (state.partial ?? []).filter((partial) => partial !== known);
    const size = held.reduce((sum, one) => sum + bytesOf(one.done), bytesOf(done));
    if (
      held.length >= CHANGE_TEST_LIMITS.partialRuns ||
      size > CHANGE_TEST_LIMITS.partialTotalBytes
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
        skipped: done.filter((id) => results.get(id)!.status === "skipped"),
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
 * Works out what is left of each unit from the lists. One whose list is not certain,
 * or whose finished tests are not all in it, runs as a whole.
 */
export function continueUnits(
  units: readonly PartialUnit[],
  found: EnvironmentTestLists | undefined,
): ContinuedUnit[] {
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
 * Reads a continued run. Only the tests it was asked for count, and the file passes
 * once every one of them has a result. An exit code of 0 says less: most runners pass
 * over a name they do not have.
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
  const results = resultsOf(report?.tests ?? [], adapter.idOf);
  const failing = [...results].filter(([, row]) => row.status === "failed").map(([id]) => id);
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
  if (failing.length > 0 || result.status === "failed") {
    // Some tests need what another test of their file leaves behind.
    wholeFrom(partial, "It failed when only the rest of it ran.");
    return unfinished(
      `${partial.whole} ${failing.length > 0 ? `Failing: ${someOf(failing)}. ` : ""}All of it runs once more before that counts.`,
    );
  }
  const answers = (id: string): boolean => {
    const row = results.get(id);
    return row?.status === "passed" || (row?.status === "skipped" && adapter.skippedItself(row));
  };
  const answered = asked.filter(answers);
  const total = partial.total ?? partial.done.length + asked.length;
  const missing = asked.filter((id) => !answers(id));
  const skippedNow = answered.filter((id) => results.get(id)!.status === "skipped");
  if (missing.length === 0 && result.status === "passed") {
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
      ? `${number(missing.length)} of the ${number(asked.length)} tests asked for by name gave no result: ${someOf(missing)}.`
      : `${number(partial.done.length)} of its ${number(total)} tests have finished in ${number(partial.runs + 1)} runs.`;
  if (!fitsRecord(partial.done)) {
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
