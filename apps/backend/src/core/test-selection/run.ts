/**
 * Runs a change's checked test list and records what it gave, for any workflow
 * that keeps a {@link ChangeTestState} on its record: the build pipeline's Test
 * step and Multi Review's.
 *
 * The run is the detached validation worker's: it queues for the machine,
 * survives a backend restart and keeps finished commands. Everything needed is
 * on the workflow's record, which a {@link ChangeTestSubject} reads and
 * writes, so each pass re-derives what to do next. What a workflow does with
 * the results (another fix, verification, a pull request) is its own.
 */
import { randomUUID } from "node:crypto";
import {
  changeTestFailuresForFix,
  forgetFixAsked,
  newChangeTestState,
  requiresChangeTests,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { formatLogError, type Logger } from "@orkestrator/protocol/logger";
import {
  isReviewValidationRun,
  newReviewValidationRun,
  REVIEW_VALIDATION_WORKER_LOST,
  REVIEW_VALIDATION_WORKER_SILENT_MS,
  type ReviewPackageReference,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import {
  askValidationRun,
  forgetUnread,
  parseReviewPackageReference,
  readLostWorkerNote,
  ValidationUnreadError,
  type ValidationQuestion,
} from "../review/index.js";
import {
  capacityRetryDue,
  clearCapacityStop,
  isPaused,
  pauseUnstarted,
  stopConcerns,
  stopForCapacity,
} from "./capacity.js";
import { checkTestList, earlierResults, listedTestFiles } from "./checker.js";
import { changeTestConfigFor } from "./config.js";
import { claimConcerns, claimedNames, judgeClaims } from "./failing-tests.js";
import { MAX_TEST_LISTS, type EnvironmentTestLists, type TestListRequest } from "./list-tests.js";
import {
  continueUnits,
  forgetPartialRuns,
  listRequests,
  prunePartialRuns,
  unmarkContinued,
} from "./partial-runs.js";
import { partialUnits, partUnits, planTestRun, runnableItems } from "./planner.js";
import { FAILURE_WAIT_MS, TEST_RUN_PREFIX } from "./run-id.js";
import type { ChangeTestScan } from "./scanner.js";
import { chooseParts, partFiles, partRequests, unmarkParts } from "./test-parts.js";
import { quotedRequests } from "./suite-request.js";
import type { TicketChecks } from "./ticket-checks.js";
import {
  judgeAgain,
  LOST_WORKER,
  markRunStarted,
  MAX_TEST_RUN_ATTEMPTS,
  neededAfterRun,
  requeueUnfinished,
  settleTestRun,
  SILENT_WORKER,
} from "./settle.js";

/**
 * The pause before a run whose worker may be gone is asked about again, doubled
 * each time up to the limit. A run that did not obey a stop is told again after
 * the same pauses.
 */
const LOST_RETRY_MS = 30_000;
const MAX_LOST_RETRY_MS = 10 * 60_000;
const retryPause = (tries: number): number =>
  Math.min(MAX_LOST_RETRY_MS, LOST_RETRY_MS * 2 ** Math.min(tries - 1, 10));

/** The parts of a workflow's record the runner reads and writes. */
export interface ChangeTestSubject {
  readonly environmentId: string;
  /** The round the sealed package names. */
  readonly round: number;
  tests: ChangeTestState | undefined;
  /** The run in progress, or the newest one. */
  run: ReviewValidationRun | undefined;
  /** The sealed results of the newest finished run. */
  resultPackage: ReviewPackageReference | undefined;
  /** Drops the run, or a stopped copy of it, keeping whatever history the workflow keeps. */
  archiveRun(run?: ReviewValidationRun): void;
  save(): Promise<unknown>;
  targetBranch(): Promise<string>;
  /** What the package has to say beside the run's own limitations. */
  limitations(): Promise<string[]>;
  /**
   * Set when the workflow goes on without a list from an agent, as long as
   * Orkestrator or the project's rules found something to run. Says why.
   */
  readonly withoutList?: string;
  /**
   * False when no step can be asked to correct the list now. Under the rules for
   * required checks what it lacks is then a gap, as it is once a correction was
   * asked for and did not help.
   */
  readonly asksForList?: boolean;
  /** What the change's ticket asks to run, for a workflow that has a ticket. */
  readonly ticketChecks?: TicketChecks;
  /** False when no Fix starts on a failure, so no suite is ended early for one. */
  readonly fixFollows?: boolean;
  /**
   * The id of the one entry to run now, whatever else is on the list. The others
   * stay as they are, and what they wait for ends or holds nothing meanwhile.
   */
  readonly only?: string;
}

export interface ChangeTestRunIo {
  invoke<T>(command: string, args: Record<string, unknown>): Promise<T>;
  /** The environment as it is now, to tell a run that is over from one that cannot be read. */
  environment?: ValidationQuestion["environment"];
  /** Writes one file under `.orkestrator/review-artifacts/` in the workspace. */
  writeArtifact(environmentId: string, path: string, contents: Buffer): Promise<void>;
  log: Pick<
    Logger<
      | "test-step.worker-lost"
      | "test-step.worker-uncertain"
      | "test-step.no-capacity"
      | "test-step.run-started"
      | "test-step.commit-moved"
      | "test-step.report-unavailable"
      | "test-step.listing-unavailable"
    >,
    "info" | "warn"
  >;
  /** Names the workflow in log lines. */
  logFields: Record<string, string>;
  /** Wall clock in milliseconds; the real one by default. */
  now?: () => number;
}

/**
 * - `waiting`: a run is in progress, or starts on a later pass.
 * - `settled`: every entry has its result, or no further run can give one.
 * - `failures`: a test failed that Fix can start on, while others still wait for
 *   room. A workflow that asks for no Fix goes on waiting for them.
 * - `no-capacity`: the machine had no room for a listed test within the overall
 *   limit, or it could not start in several runs, so the change is not tested. The workflow may not go on; a pass at or
 *   after `retryAt` queues the tests again.
 * - `list-problem`: the list cannot run until someone corrects it; `repeated`
 *   once a correction was asked for and did not help, which only a workflow from
 *   before the rules for required checks still meets.
 */
export type ChangeTestAdvance =
  | { kind: "waiting" }
  | { kind: "settled" }
  | { kind: "failures" }
  | { kind: "no-capacity"; reason: string; retryAt: string }
  | { kind: "list-problem"; problem: string; repeated: boolean };

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Whether a sealed package holds a Test step's results. */
export function isTestRunPackage(reference: { id: string } | undefined): boolean {
  return reference?.id.startsWith(TEST_RUN_PREFIX) === true;
}

/**
 * Drops the run a restart, a retry or a new step replaces. Its entries go back
 * to the queue unless they already have a result.
 */
export function forgetChangeTestRun(
  subject: Pick<ChangeTestSubject, "tests" | "run" | "archiveRun">,
  run: ReviewValidationRun | undefined = subject.run,
): void {
  const entry = subject.tests?.runs.find((candidate) => candidate.runId === run?.id);
  if (entry) entry.completedAt ??= new Date().toISOString();
  // It gave no result, so nothing was continued.
  if (subject.tests && run) {
    unmarkContinued(subject.tests, run.id);
    unmarkParts(subject.tests, run.id);
  }
  subject.archiveRun(run);
}

/** A person asked for the Test step again: every entry runs again, and says so. */
export function requeueEveryTest(state: ChangeTestState | undefined): void {
  if (!state) return;
  for (const item of state.items) {
    if (item.status !== "pending") item.rerunReason = "The Test step was started again.";
    item.status = "pending";
    delete item.coveredBy;
    delete item.gap;
    delete item.causeTried;
    delete item.unrepaired;
    forgetFixAsked(item);
    delete item.machineProblem;
    delete item.machineRetried;
    delete item.timedOut;
    delete item.continued;
    delete item.part?.passed;
    delete item.part?.owed;
  }
  forgetPartialRuns(state);
  state.attempts = 0;
  state.status = "listed";
  clearCapacityStop(state);
  delete state.repair;
  delete state.listProblem;
  delete state.listAsked;
}

/** Stops a run the workflow no longer waits for and keeps what it finished. */
export async function stopChangeTestRun(
  subject: ChangeTestSubject,
  io: Pick<ChangeTestRunIo, "invoke">,
): Promise<void> {
  const run = subject.run;
  if (!run) return;
  let stopped = run;
  if (run.status === "planned" || run.status === "running") {
    const cancelled = await io.invoke<unknown>("cancel_review_validation", {
      environmentId: subject.environmentId,
      run,
    });
    if (isReviewValidationRun(cancelled)) stopped = cancelled;
  }
  forgetChangeTestRun(subject, stopped);
}

/** One pass of the Test step: check the list, start its run, follow it, or record it. */
export async function advanceChangeTests(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
): Promise<ChangeTestAdvance> {
  const state = (subject.tests ??= newChangeTestState());
  const run = subject.run;
  const started = run && state.runs.find((entry) => entry.runId === run.id);
  if (run && started && !started.completedAt) return advanceRun(subject, io, state, run);
  // Those that wait run again anyway once Fix changed the code.
  if (state.status === "running" && hasFailuresBesideWaiting(subject, state))
    return { kind: "failures" };
  if (state.capacityStop && stopConcerns(state, subject.only)) {
    if (!capacityRetryDue(state, clock(io))) return noCapacity(state.capacityStop);
    clearCapacityStop(state);
  }
  // A list handed over meanwhile is checked at once.
  if (!state.handovers?.length && isPaused(state, clock(io))) return { kind: "waiting" };
  delete state.startAfter;
  return startRun(subject, io, state);
}

/** Whether Fix can start on a failure while everything else open waits for the machine. */
function hasFailuresBesideWaiting(
  { only }: Pick<ChangeTestSubject, "only">,
  state: ChangeTestState,
): boolean {
  const waiting = runnableItems(state);
  return (
    only === undefined &&
    waiting.length > 0 &&
    waiting.every((item) => item.capacityWaitMs !== undefined || item.unstarted !== undefined) &&
    changeTestFailuresForFix(state).length > 0
  );
}

const clock = (io: Pick<ChangeTestRunIo, "now">): number => io.now?.() ?? Date.now();
const noCapacity = ({
  reason,
  retryAt,
}: NonNullable<ChangeTestState["capacityStop"]>): ChangeTestAdvance => ({
  kind: "no-capacity",
  reason,
  retryAt,
});

/**
 * Checks the list against the committed change and starts a run for what it
 * still needs.
 */
async function startRun(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  current: ChangeTestState,
): Promise<ChangeTestAdvance> {
  const { environmentId } = subject;
  const quotes = quotedRequests(current);
  const partly = partFiles(current);
  const scan = await io.invoke<ChangeTestScan>("scan_change_tests", {
    environmentId,
    targetBranch: await subject.targetBranch(),
    listed: listedTestFiles(current),
    since: earlierResults(current),
    ...(quotes.length > 0 ? { quotes } : {}),
    ...(partly.length > 0 ? { parts: partly } : {}),
  });
  // Between two runs of one step on one commit the list is already checked.
  const continues =
    current.status === "running" && current.headRef === scan.head && !current.handovers?.length;
  let state = current;
  let config = changeTestConfigFor(scan);
  if (!continues) {
    const checked = checkTestList({
      state: current,
      scan,
      withoutList: subject.withoutList,
      ticket: subject.ticketChecks,
      noCorrection: subject.asksForList === false,
    });
    subject.tests = checked.state;
    if (checked.problem) {
      const repeated = current.listProblem !== undefined;
      if (!repeated) checked.state.listProblem = checked.problem;
      return { kind: "list-problem", problem: checked.problem, repeated };
    }
    ({ state, config } = checked);
    await applyClaims(subject, io, state);
  }
  const { only } = subject;
  if (runnableItems(state, only).length === 0) return { kind: "settled" };
  // Run by itself it answers for itself, not for the suite that includes it.
  if (only !== undefined)
    for (const item of state.items) if (item.id === only) delete item.coveredBy;

  prunePartialRuns(state, scan.head, scan.environment);
  const units = partialUnits(state, scan, config, only);
  const named = partUnits(state, scan, config, MAX_TEST_LISTS - units.length, only);
  const requests = [...listRequests(units), ...partRequests(named)];
  const found = requests.length === 0 ? undefined : await listTests(subject, io, requests);
  const continued = continueUnits(state, units, found);
  const parts = chooseParts(named, found?.lists.slice(units.length));
  const runId = `${TEST_RUN_PREFIX}${randomUUID()}`;
  const planned = planTestRun({
    state,
    scan,
    config,
    listDirectory: `.orkestrator/review-artifacts/${runId}-files`,
    only,
    fixFollows: subject.fixFollows,
    continued,
    parts,
  })!;
  for (const file of planned.listFiles) {
    await io.writeArtifact(environmentId, file.path, Buffer.from(file.contents));
  }
  subject.archiveRun();
  const run = newReviewValidationRun(runId, planned.plan);
  markRunStarted(state, run, planned.itemsByCommand, runReason(state), {
    partable: planned.partable,
    continued: planned.continued,
    parts: planned.parts,
    ...(scan.environment ? { environment: scan.environment } : {}),
  });
  subject.run = run;
  subject.resultPackage = undefined;
  // The run is on the record before the worker starts, so a restart between
  // the two finds it and starts it once.
  await subject.save();
  io.log.info("test-step.run-started", {
    ...io.logFields,
    runId,
    commands: planned.plan.commands.length,
    entries: state.runs.at(-1)?.items ?? 0,
  });
  return { kind: "waiting" };
}

/**
 * The tests of files of which only some run, and what is installed now. Without an
 * answer they run as a whole.
 */
async function listTests(
  { environmentId }: Pick<ChangeTestSubject, "environmentId">,
  io: ChangeTestRunIo,
  commands: TestListRequest[],
): Promise<EnvironmentTestLists | undefined> {
  try {
    return await io.invoke<EnvironmentTestLists>("list_change_tests", { environmentId, commands });
  } catch (error) {
    io.log.warn("test-step.listing-unavailable", {
      ...io.logFields,
      commands: commands.length,
      error: formatLogError(error),
    });
    return undefined;
  }
}

/**
 * Settles what a Fix said this machine cannot run from the results that are
 * there already. A Fix that only says so commits nothing, so its tests do not
 * run again, and they would go back to it for nothing. Where the results cannot
 * be read any more the entry runs once more, now with the names to look for.
 */
async function applyClaims(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  state: ChangeTestState,
): Promise<void> {
  const open = (state.cannotRunHere ?? []).filter((claim) => !claim.problem && !claim.holds);
  if (!requiresChangeTests(state) || open.length === 0) return;
  const failed = state.items.filter(
    (item) =>
      item.status === "failed" &&
      !item.gap &&
      item.machineProblem === undefined &&
      open.some((claim) => claimConcerns(claim, item)),
  );
  const reports = new Map<string, ReviewValidationTestReport | undefined>();
  for (const item of failed) {
    if (!item.runId || !item.commandId) continue;
    const key = `${item.runId} ${item.commandId}`;
    if (!reports.has(key)) {
      reports.set(key, await readReport(subject, io, state, item.runId, item.commandId));
    }
    const report = reports.get(key);
    if (report?.verdicts) judgeAgain(state, item, report);
    else {
      item.status = "pending";
      item.rerunReason = "Fix said that some of its tests cannot run on this machine.";
    }
  }
  const read = [...reports.values()].filter((report) => report?.verdicts !== undefined);
  judgeClaims(state, read as ReviewValidationTestReport[], (claim) =>
    state.items.some((item) => item.status === "pending" && claimConcerns(claim, item)),
  );
}

/** Why there is more than one run, for the reader. */
function runReason(state: ChangeTestState): string | undefined {
  if (state.runs.length === 0) return undefined;
  return runnableItems(state).some((item) => item.rerunReason)
    ? "Some listed tests had to run again; each says why."
    : "It runs listed tests that had not run yet.";
}

/** Follows the run and records it once it ends. */
async function advanceRun(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  state: ChangeTestState,
  current: ReviewValidationRun,
): Promise<ChangeTestAdvance> {
  let run = current;
  if (isActive(run)) {
    const next = await followRun(subject, io, state, run);
    // A long list makes a large record: write it only when something moved.
    const changed = JSON.stringify(next) !== JSON.stringify(run);
    run = next;
    subject.run = run;
    if (changed) await subject.save();
    // Nobody could ask, so what it shows is old: a queued command may run by now.
    if (isActive(run) && run.unread) return { kind: "waiting" };
    if (isActive(run) && onlyWaitsBesideFailure(subject, state, run, clock(io))) {
      run = await endForFailure(subject, io, state, run);
    }
    if (isActive(run)) return { kind: "waiting" };
  }
  if (subject.resultPackage?.id !== run.id && !(await sealRun(subject, io, state, run))) {
    return { kind: "waiting" };
  }
  const reports = await testReports(subject, io, run);
  const asked = neededAfterRun(state, run, reports);
  const now =
    asked &&
    (await listTests(
      subject,
      io,
      asked.map(({ request }) => request),
    ));
  settleTestRun(state, run, reports, {
    environment: now?.environment,
    lists: new Map(asked?.map(({ item }, index) => [item, now?.lists[index] ?? null] as const)),
  });
  // A stop or a pause is not the tests' doing.
  if (run.status === "cancelled" && !endedEarly(state, run))
    state.attempts = Math.max(0, state.attempts - 1);
  const produced = run.results.some(
    (result) => result.status === "passed" || result.status === "failed",
  );
  // Under the rules for required checks its entries say what stopped them.
  if (
    run.status === "failed" &&
    !produced &&
    state.attempts >= MAX_TEST_RUN_ATTEMPTS &&
    !requiresChangeTests(state) &&
    !state.partial?.some((partial) => partial.owed)
  ) {
    await subject.save();
    throw new Error(run.error ?? "The test runner stopped before any listed test finished");
  }
  requeueUnfinished(state);
  const { only } = subject;
  const stopped = stopForCapacity(state, clock(io), only);
  if (stopped) {
    io.log.info("test-step.no-capacity", {
      ...io.logFields,
      runId: run.id,
      waiting: runnableItems(state, only).length,
      cause: state.capacityStop!.cause ?? "no-room",
    });
  } else pauseUnstarted(state, clock(io));
  await subject.save();
  if (hasFailuresBesideWaiting(subject, state)) return { kind: "failures" };
  if (stopped) return noCapacity(state.capacityStop!);
  return runnableItems(state, only).length === 0 ? { kind: "settled" } : { kind: "waiting" };
}

const runEntry = (state: ChangeTestState, run: ReviewValidationRun) =>
  state.runs.find((candidate) => candidate.runId === run.id);
const endedEarly = (state: ChangeTestState, run: ReviewValidationRun): boolean =>
  runEntry(state, run)?.endedEarly === true;

/**
 * Whether a command of this run, or of one before it, failed and everything left
 * in this one has only waited for the machine for a while. That can go on for
 * hours. A run that was told to end for it already and still waits like that is
 * told again, after a pause.
 */
function onlyWaitsBesideFailure(
  { only }: Pick<ChangeTestSubject, "only">,
  state: ChangeTestState,
  run: ReviewValidationRun,
  now: number,
): boolean {
  if (!requiresChangeTests(state) || only !== undefined) return false;
  const left = Date.parse(runEntry(state, run)?.endAgain?.at ?? "") - now;
  if (left > 0 && left <= MAX_LOST_RETRY_MS) return false;
  const open = run.results.filter((result) =>
    ["pending", "queued", "running"].includes(result.status),
  );
  return (
    (run.results.some((result) => result.status === "failed") ||
      changeTestFailuresForFix(state).length > 0) &&
    open.some((result) => (result.capacityWaitMs ?? 0) >= FAILURE_WAIT_MS) &&
    open.every((result) => result.status !== "running") &&
    // One that has only just asked the machine may still get its turn.
    open.every((result) => !result.queueWait || (result.capacityWaitMs ?? 0) >= FAILURE_WAIT_MS)
  );
}

/** Ends such a run. What waited goes back in the queue, with the time it waited. */
async function endForFailure(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  state: ChangeTestState,
  run: ReviewValidationRun,
): Promise<ReviewValidationRun> {
  const entry = runEntry(state, run);
  if (!entry) return run;
  // On the record first: the run may end only after the answer to this was lost.
  // By then nothing says any more that a suite only waited for its next group.
  entry.endedEarly = true;
  entry.stillQueued = run.results.flatMap(({ id, status, capacityWaitMs }) =>
    status === "queued" || status === "pending"
      ? [{ commandId: id, waitedMs: Math.round(capacityWaitMs ?? 0) }]
      : [],
  );
  const tries = (entry.endAgain?.tries ?? 0) + 1;
  entry.endAgain = { tries, at: new Date(clock(io) + retryPause(tries)).toISOString() };
  await subject.save();
  let next = run;
  try {
    const ended = await io.invoke<unknown>("cancel_review_validation", {
      environmentId: subject.environmentId,
      run,
    });
    if (isReviewValidationRun(ended)) next = ended;
  } catch {
    // It still obeys the stop, turns out to be lost, or never heard of it. All
    // three show on a later pass, and the last one is told again.
  }
  if (!isActive(next)) delete entry.endAgain;
  subject.run = next;
  return next;
}

/**
 * The run as its worker last recorded it. A worker that is gone, as after a
 * restart of the machine, can record nothing any more, and neither can one that
 * hangs. The first is certain at once. The second may only be busy, so it counts
 * as lost after {@link REVIEW_VALIDATION_WORKER_SILENT_MS}, and only when two looks found the
 * same last sign of life: after the machine slept every worker looks silent.
 *
 * Cancelling then settles its run once nothing of it can run any more, for which
 * a worker that hangs is ended first. The step goes on with a new run: what had
 * not started is queued again and what was running is judged like any command the
 * machine cut off. While that is not certain the run stays as it is and is asked
 * about again, more and more rarely: a second worker could run a command twice,
 * and a step that failed instead would leave the change without its tests.
 *
 * Any other request without an answer says nothing about the run and is made
 * again (`review/validation-status.ts`). At its limit the count is saved with the
 * run, and the workflow stops where it can be resumed.
 */
async function followRun(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  state: ChangeTestState,
  run: ReviewValidationRun,
): Promise<ReviewValidationRun> {
  const input = { environmentId: subject.environmentId, run };
  const entry = runEntry(state, run);
  const lost = entry?.lost;
  const lostRun = (settled: ReviewValidationRun, hung = false): ReviewValidationRun => {
    delete entry?.lost;
    // The cancel was for the lost worker, not a person's stop.
    if (settled.status !== "cancelled") return settled;
    io.log.warn("test-step.worker-lost", { ...io.logFields, runId: run.id });
    return { ...settled, status: "failed", error: hung ? SILENT_WORKER : LOST_WORKER };
  };
  try {
    // A start finds the run it began earlier, which a machine that went down
    // right then leaves planned here and claimed there. It can be lost as well.
    const request = run.status === "planned" ? "start" : "status";
    const next = await askValidationRun({
      run,
      request,
      send: () => io.invoke<ReviewValidationRun>(`${request}_review_validation`, input),
      environment: io.environment ?? (async () => ({})),
      handles: isLostWorker,
      now: io.now,
    });
    if (!lost || next.unread) return next;
    // One that reports again may still obey a cancel it was sent meanwhile.
    if (!isActive(next)) return lost.tries > 0 ? lostRun(next, lost.hung) : next;
    if (entry && (lost.since || lost.tries === 0)) {
      // It answers again.
      if (lost.tries === 0) delete entry.lost;
      else delete lost.since;
      await subject.save();
    }
    return next;
  } catch (error) {
    if (error instanceof ValidationUnreadError) {
      subject.run = error.run;
      await subject.save();
    }
    if (!isLostWorker(error)) throw error;
    // The control did answer: it says that the worker does not.
    forgetUnread(run);
    const message = errorMessage(error);
    const now = clock(io);
    const note = readLostWorkerNote(message);
    const hangs = note !== undefined && !note.processEnded;
    // What was seen when it was told to end stays the reason: a process that hung
    // ends because of that, and one that had ended was never silent for long.
    const hung = lost?.hung === true || hangs;
    // Since when a reader is told that it does not answer.
    const since = note?.since ?? lost?.since;
    const wait = async (
      tries: number,
      pause: number,
      told = false,
    ): Promise<ReviewValidationRun> => {
      if (entry) {
        entry.lost = {
          tries,
          retryAt: new Date(now + pause).toISOString(),
          ...(since ? { since } : {}),
          ...(note?.processEnded ? { ended: true as const } : {}),
          ...(told && hung ? { hung: true as const } : {}),
        };
      }
      await subject.save();
      return run;
    };
    // A clock that was set back does not prolong the pause, and neither does it
    // outlast a process that ended meanwhile, once.
    const left = Date.parse(lost?.retryAt ?? "") - now;
    const justEnded = note?.processEnded === true && lost?.ended !== true;
    if (left > 0 && left <= MAX_LOST_RETRY_MS && !justEnded) return run;
    if (hangs && lost?.since !== note.since) {
      const silentMs = Math.max(0, now - Date.parse(note.since));
      io.log.warn("test-step.worker-uncertain", { ...io.logFields, runId: run.id });
      return wait(0, Math.max(LOST_RETRY_MS, REVIEW_VALIDATION_WORKER_SILENT_MS - silentMs));
    }
    let failure: unknown;
    const settled = await io
      .invoke<unknown>("cancel_review_validation", input)
      .catch((reason: unknown) => {
        failure = reason;
        return undefined;
      });
    if (isReviewValidationRun(settled) && !isActive(settled)) return lostRun(settled, hung);
    const tries = (lost?.tries ?? 0) + 1;
    if (tries === 1) {
      io.log.warn("test-step.worker-uncertain", {
        ...io.logFields,
        runId: run.id,
        ...(failure === undefined ? {} : { error: formatLogError(failure) }),
      });
    }
    return wait(tries, retryPause(tries), true);
  }
}

const isLostWorker = (error: unknown): boolean =>
  errorMessage(error).includes(REVIEW_VALIDATION_WORKER_LOST);

const isActive = (run: ReviewValidationRun): boolean =>
  run.status === "planned" || run.status === "running";

/**
 * Seals the run's evidence and classifies its failures against the merge
 * base, without asking GitHub. Resolves false when the commit moved under the
 * run, which makes its results nobody's.
 */
async function sealRun(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  state: ChangeTestState,
  run: ReviewValidationRun,
): Promise<boolean> {
  const targetBranch = await subject.targetBranch();
  const { round } = subject;
  let generated: unknown;
  try {
    generated = await io.invoke<unknown>("seal_change_test_run", {
      environmentId: subject.environmentId,
      run,
      round,
      targetBranch,
      additionalLimitations: await subject.limitations(),
      checkIds: state.items.flatMap((item) =>
        item.kind === "check" && item.runId === run.id && item.commandId ? [item.commandId] : [],
      ),
    });
  } catch (error) {
    if (!/HEAD changed/.test(errorMessage(error)) || state.attempts >= MAX_TEST_RUN_ATTEMPTS) {
      throw error;
    }
    io.log.warn("test-step.commit-moved", {
      ...io.logFields,
      runId: run.id,
      error: formatLogError(error),
    });
    for (const item of state.items) {
      if (item.runId === run.id && item.status === "pending") {
        item.rerunReason = "The branch got a new commit while it ran.";
      }
    }
    forgetChangeTestRun(subject, run);
    await subject.save();
    return false;
  }
  subject.resultPackage = parseReviewPackageReference(generated, {
    id: run.id,
    round,
    targetBranch,
  });
  // The per-test reader finds the package through the saved record.
  await subject.save();
  return true;
}

async function testReports(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  run: ReviewValidationRun,
): Promise<Map<string, ReviewValidationTestReport>> {
  const reports = new Map<string, ReviewValidationTestReport>();
  for (const result of run.results) {
    if (!result.stdoutPath) continue;
    const report = await readReport(subject, io, subject.tests, run.id, result.id);
    if (report) reports.set(result.id, report);
  }
  return reports;
}

/** One command's per-test results, with what its failing tests lack on the machine. */
async function readReport(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  state: ChangeTestState | undefined,
  runId: string,
  resultId: string,
): Promise<ReviewValidationTestReport | undefined> {
  try {
    return await io.invoke<ReviewValidationTestReport>("get_review_validation_tests", {
      environmentId: subject.environmentId,
      runId,
      resultId,
      ...(state && requiresChangeTests(state) ? { lookFor: claimedNames(state) } : {}),
    });
  } catch (error) {
    // The exit status still decides; only the detail per test is missing.
    io.log.warn("test-step.report-unavailable", {
      ...io.logFields,
      runId,
      resultId,
      error: formatLogError(error),
    });
    return undefined;
  }
}
