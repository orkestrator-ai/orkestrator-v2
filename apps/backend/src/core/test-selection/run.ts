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
  newChangeTestState,
  requiresChangeTests,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { formatLogError, type Logger } from "@orkestrator/protocol/logger";
import {
  isReviewValidationRun,
  newReviewValidationRun,
  REVIEW_VALIDATION_WORKER_LOST,
  type ReviewPackageReference,
  type ReviewValidationRun,
  type ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { parseReviewPackageReference } from "../review/index.js";
import { validationPreparation } from "../review/validation-service.js";
import {
  capacityRetryDue,
  clearCapacityStop,
  isPaused,
  pauseUnstarted,
  stopForCapacity,
} from "./capacity.js";
import { checkTestList, earlierResults, listedTestFiles, quotedRequests } from "./checker.js";
import { parseChangeTestConfig } from "./config.js";
import { planTestRun, runnableItems } from "./planner.js";
import type { ChangeTestScan } from "./scanner.js";
import type { TicketChecks } from "./ticket-checks.js";
import {
  LOST_WORKER,
  markRunStarted,
  MAX_TEST_RUN_ATTEMPTS,
  requeueUnfinished,
  settleTestRun,
} from "./settle.js";

/** Id prefix of a Test step's run and of the package that seals its results. */
export const TEST_RUN_PREFIX = "change-tests-";

/**
 * The pause before a run whose worker may be gone is asked about again, doubled
 * each time up to the limit.
 */
const LOST_RETRY_MS = 30_000;
const MAX_LOST_RETRY_MS = 10 * 60_000;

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
}

export interface ChangeTestRunIo {
  invoke<T>(command: string, args: Record<string, unknown>): Promise<T>;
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
    delete item.fixAsked;
    delete item.machineProblem;
    delete item.machineRetried;
    delete item.timedOut;
  }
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
  if (state.capacityStop) {
    if (!capacityRetryDue(state, clock(io))) return noCapacity(state.capacityStop);
    clearCapacityStop(state);
  }
  // A list handed over meanwhile is checked at once.
  if (!state.handovers?.length && isPaused(state, clock(io))) return { kind: "waiting" };
  delete state.startAfter;
  return startRun(subject, io, state);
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
  const scan = await io.invoke<ChangeTestScan>("scan_change_tests", {
    environmentId,
    targetBranch: await subject.targetBranch(),
    listed: listedTestFiles(current),
    since: earlierResults(current),
    ...(quotes.length > 0 ? { quotes } : {}),
  });
  // Between two runs of one step on one commit the list is already checked.
  const continues =
    current.status === "running" && current.headRef === scan.head && !current.handovers?.length;
  let state = current;
  let config = parseChangeTestConfig(scan.config);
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
  }
  if (runnableItems(state).length === 0) return { kind: "settled" };

  const runId = `${TEST_RUN_PREFIX}${randomUUID()}`;
  const planned = planTestRun({
    state,
    scan,
    config,
    listDirectory: `.orkestrator/review-artifacts/${runId}-files`,
  })!;
  for (const file of planned.listFiles) {
    await io.writeArtifact(environmentId, file.path, Buffer.from(file.contents));
  }
  subject.archiveRun();
  const run = newReviewValidationRun(runId, planned.plan);
  markRunStarted(state, run, planned.itemsByCommand, runReason(state));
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
  if (run.status === "planned" || run.status === "running") {
    const next = await followRun(subject, io, state, run);
    // A long list makes a large record: write it only when something moved.
    const changed = JSON.stringify(next) !== JSON.stringify(run);
    run = next;
    subject.run = run;
    if (changed) await subject.save();
    if (run.status === "planned" || run.status === "running") return { kind: "waiting" };
  }
  if (subject.resultPackage?.id !== run.id && !(await sealRun(subject, io, state, run))) {
    return { kind: "waiting" };
  }
  settleTestRun(state, run, await testReports(subject, io, run));
  // A stop or a pause is not the tests' doing.
  if (run.status === "cancelled") state.attempts = Math.max(0, state.attempts - 1);
  const produced = run.results.some(
    (result) => result.status === "passed" || result.status === "failed",
  );
  // Under the rules for required checks its entries say what stopped them.
  if (
    run.status === "failed" &&
    !produced &&
    state.attempts >= MAX_TEST_RUN_ATTEMPTS &&
    !requiresChangeTests(state)
  ) {
    await subject.save();
    throw new Error(run.error ?? "The test runner stopped before any listed test finished");
  }
  requeueUnfinished(state);
  if (stopForCapacity(state, clock(io))) {
    io.log.info("test-step.no-capacity", {
      ...io.logFields,
      runId: run.id,
      waiting: runnableItems(state).length,
      cause: state.capacityStop!.cause ?? "no-room",
    });
    await subject.save();
    return noCapacity(state.capacityStop!);
  }
  pauseUnstarted(state, clock(io));
  await subject.save();
  return runnableItems(state).length === 0 ? { kind: "settled" } : { kind: "waiting" };
}

/**
 * The run as its worker last recorded it. A worker that is gone, as after a
 * restart of the machine, can record nothing any more. Cancelling settles its
 * run once that is certain, so the step goes on with a new one: what had not
 * started is queued again and what was running is judged like any command the
 * machine cut off. While it is not certain the run stays as it is and is asked
 * about again, more and more rarely: a second worker could run a command twice,
 * and a step that failed instead would leave the change without its tests.
 */
async function followRun(
  subject: ChangeTestSubject,
  io: ChangeTestRunIo,
  state: ChangeTestState,
  run: ReviewValidationRun,
): Promise<ReviewValidationRun> {
  const input = { environmentId: subject.environmentId, run };
  const entry = state.runs.find((candidate) => candidate.runId === run.id);
  const lost = entry?.lost;
  const lostRun = (settled: ReviewValidationRun): ReviewValidationRun => {
    delete entry?.lost;
    // The cancel was for the lost worker, not a person's stop.
    if (settled.status !== "cancelled") return settled;
    io.log.warn("test-step.worker-lost", { ...io.logFields, runId: run.id });
    return { ...settled, status: "failed", error: LOST_WORKER };
  };
  try {
    // A start finds the run it began earlier, which a machine that went down
    // right then leaves planned here and claimed there. It can be lost as well.
    const next = await io.invoke<ReviewValidationRun>(
      run.status === "planned" ? "start_review_validation" : "status_review_validation",
      input,
    );
    // One that reports again may still obey a cancel it was sent meanwhile.
    return !lost || isActive(next) ? next : lostRun(next);
  } catch (error) {
    if (!errorMessage(error).includes(REVIEW_VALIDATION_WORKER_LOST)) throw error;
    const now = clock(io);
    // A clock that was set back does not prolong the pause.
    const left = Date.parse(lost?.retryAt ?? "") - now;
    if (left > 0 && left <= MAX_LOST_RETRY_MS) return run;
    let failure: unknown;
    const settled = await io
      .invoke<unknown>("cancel_review_validation", input)
      .catch((reason: unknown) => {
        failure = reason;
        return undefined;
      });
    if (isReviewValidationRun(settled) && !isActive(settled)) return lostRun(settled);
    const tries = (lost?.tries ?? 0) + 1;
    const pause = Math.min(MAX_LOST_RETRY_MS, LOST_RETRY_MS * 2 ** Math.min(tries - 1, 10));
    if (entry) entry.lost = { tries, retryAt: new Date(now + pause).toISOString() };
    if (tries === 1) {
      io.log.warn("test-step.worker-uncertain", {
        ...io.logFields,
        runId: run.id,
        ...(failure === undefined ? {} : { error: formatLogError(failure) }),
      });
    }
    await subject.save();
    return run;
  }
}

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
    generated = await io.invoke<unknown>("generate_review_package", {
      environmentId: subject.environmentId,
      packageId: run.id,
      round,
      targetBranch,
      // Whatever ended the run, its finished commands count.
      preparation: validationPreparation(
        run.status === "completed" ? run : { ...run, status: "cancelled" },
        { allowCancelled: true },
      ),
      expectedHead: run.plan.headRef,
      validationPlan: run.plan,
      additionalLimitations: await subject.limitations(),
      targetCi: false,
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
    try {
      reports.set(
        result.id,
        await io.invoke<ReviewValidationTestReport>("get_review_validation_tests", {
          environmentId: subject.environmentId,
          runId: run.id,
          resultId: result.id,
        }),
      );
    } catch (error) {
      // The exit status still decides; only the detail per test is missing.
      io.log.warn("test-step.report-unavailable", {
        ...io.logFields,
        runId: run.id,
        resultId: result.id,
        error: formatLogError(error),
      });
    }
  }
  return reports;
}
