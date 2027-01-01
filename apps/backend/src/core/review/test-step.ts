/**
 * The Test step of a Multi Review that tests after its fixes: Review, Address
 * Findings, Test, PR (`docs/architecture/test-step.md`, "Multi Review").
 *
 * Choosing, checking, running and recording the tests is `core/test-selection/`,
 * shared with the build pipeline. This module owns what a Multi Review does
 * around it: when the step starts, when a failure goes back to Address
 * Findings, when it stops for the user, and when a pull request may open.
 *
 * While the step is current the review's phase is `preparing` with
 * `testing.active`; the run is `validationRun`, as preparation's is in the
 * other order, so the controls and views of a run work on both. Everything is
 * on the workflow record, so each pass re-derives what to do next.
 */
import type { AddressFindingsPreExistingFailurePolicy } from "@orkestrator/protocol/address-findings-pre-existing";
import { MAX_PIPELINE_VALIDATION_HISTORY } from "@orkestrator/protocol/build-pipeline";
import {
  askFixFor,
  blockingChangeTestFailures,
  handOverTests,
  needsChangeTestPass,
  newChangeTestState,
  openChangeTests,
  requiresChangeTests,
  unsettledChangeTests,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  MULTI_REVIEW_MAX_TEST_REPAIRS,
  multiReviewTestRound,
  type MultiReviewTesting,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import type { ReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { summarizeValidationRun } from "../build-pipeline/index.js";
import {
  createGitEnvironmentCommandRunner,
  writeEnvironmentReviewArtifact,
} from "../commands/review.js";
import type { EnvironmentMutationFence } from "../environments/index.js";
import type { StorageService } from "../storage/index.js";
import {
  clearCapacityStop,
  nameItems,
  recordTestGaps,
  requeueForRetry,
  resumeCapacityWait,
} from "../test-selection/index.js";
import {
  advanceChangeTests,
  forgetChangeTestRun,
  requeueEveryTest,
  stopChangeTestRun,
  type ChangeTestSubject,
} from "../test-selection/run.js";
import {
  consolidatedReportIsClean,
  interactiveAddressFindingsAutoPrSkipMessage,
  MULTI_REVIEW_AUTO_PR_MANUAL_ADDRESS_FINDINGS_MESSAGE,
  queueTestedAutoPr,
  skipAutoPr,
  supersedePendingAutoPr,
  type InteractiveAddressFindingsTurnOutcome,
} from "./auto-pr.js";
import { readHandedOverTestList } from "./test-step-prompts.js";
import { askValidationRun } from "./validation-status.js";

const log = createLogger("review");

const NO_PULL_REQUEST =
  "The tests this change needs have not all passed, so no PR agent was launched.";
const PROBLEM_LENGTH = 2_000;

export interface MultiReviewTestStepHost {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  save(workflow: MultiReviewWorkflow): Promise<unknown>;
  storage: Pick<StorageService, "getEnvironment">;
  fence: EnvironmentMutationFence;
  /** What Settings → Review says about failures the change did not cause. */
  preExistingFailures(): Promise<AddressFindingsPreExistingFailurePolicy>;
  /** Records an Address Findings turn that answers the Test step; the supervisor delivers it. */
  queueRepair(
    workflow: MultiReviewWorkflow,
    preExisting: AddressFindingsPreExistingFailurePolicy,
  ): void;
}

/**
 * Keeps what the step's run gave. Called when the step ends, before the next
 * Address Findings turn moves the round on, and when the run is dropped, with
 * the stopped copy of it when the caller has one.
 */
function keepRun(workflow: MultiReviewWorkflow, run = workflow.validationRun): void {
  const testing = workflow.testing;
  if (!testing || !run) return;
  const summary = summarizeValidationRun(run, multiReviewTestRound(workflow, run.id), false);
  if (!summary) return;
  testing.history = [
    ...(testing.history ?? []).filter((entry) => entry.runId !== run.id),
    summary,
  ].slice(-MAX_PIPELINE_VALIDATION_HISTORY);
}

function dropRun(workflow: MultiReviewWorkflow, run?: ReviewValidationRun): void {
  keepRun(workflow, run);
  delete workflow.validationRun;
}

function forgetRun(workflow: MultiReviewWorkflow): void {
  forgetChangeTestRun({
    tests: workflow.testing?.tests,
    run: workflow.validationRun,
    archiveRun: (run) => dropRun(workflow, run),
  });
}

function withoutVerdict(testing: MultiReviewTesting): void {
  delete testing.outcome;
  delete testing.problem;
  delete testing.completedAt;
}

/** Why the step is blocked, for the review and for the pull request that does not open. */
function recordProblem(workflow: MultiReviewWorkflow, problem: string): void {
  const text = problem.slice(0, PROBLEM_LENGTH);
  workflow.testing!.problem = text;
  skipAutoPr(workflow, `${NO_PULL_REQUEST} ${text}`);
}

/** Entries that hold the pull request: no result, or a failure the change could have caused. */
function openItems(state: ChangeTestState | undefined): ChangeTestItem[] {
  return state ? openChangeTests(state) : [];
}

/** What a new review that tests after its fixes starts with: the rules its list is judged by. */
export function newMultiReviewTesting(): MultiReviewTesting {
  return { order: "after-fixes", tests: newChangeTestState("required") };
}

/** Whether preparation has not handed over a list yet, nor failed to. */
export function awaitsFirstTestList(testing: MultiReviewTesting): boolean {
  const { tests, missingList } = testing;
  return (
    !missingList && (!tests || (!tests.headRef && !tests.submission && !tests.handovers?.length))
  );
}

/** Keeps the list preparation handed over, or why Orkestrator's own list is used instead. */
export function takeFirstTestList(
  testing: MultiReviewTesting,
  handedOver: ReturnType<typeof readHandedOverTestList>,
): void {
  if ("list" in handedOver) {
    testing.tests = handOverTests(testing.tests, "prepare", handedOver.list);
  } else {
    testing.missingList = handedOver.problem;
  }
}

/** Makes the Test step the current step; the next pass checks the list and starts its run. */
export function beginTestStep(workflow: MultiReviewWorkflow): void {
  const testing = workflow.testing!;
  forgetRun(workflow);
  const state = (testing.tests ??= newChangeTestState());
  state.attempts = 0;
  state.status = "listed";
  resumeCapacityWait(state);
  testing.active = true;
  testing.startedAt = new Date().toISOString();
  withoutVerdict(testing);
  delete testing.repairRequested;
  // An earlier "no pull request" reason says nothing about this run.
  supersedePendingAutoPr(workflow);
  if (workflow.autoPrLaunch?.state === "skipped") delete workflow.autoPrLaunch;
  workflow.phase = "preparing";
  delete workflow.activeRequest;
  delete workflow.validationStopRequested;
  delete workflow.error;
}

/**
 * The user starts the step: straight from the report, which accepts its
 * findings as they are, or again after it ended. `all` repeats passed tests too.
 */
export function startTestStepForUser(workflow: MultiReviewWorkflow, all: boolean): void {
  const testing = workflow.testing!;
  if (workflow.phase === "ready") {
    delete testing.autoPrProblem;
    if (!consolidatedReportIsClean(workflow) || workflow.addressFindingsLaunch) {
      testing.accepted = true;
    } else delete testing.accepted;
  }
  retryTestStep(workflow, all);
  delete testing.repairs;
  delete testing.tests?.gapRounds;
  beginTestStep(workflow);
}

/** Tests may have failed, or given no result, for a reason outside the code: run them again. */
export function retryTestStep(workflow: MultiReviewWorkflow, all = false): void {
  const state = workflow.testing?.tests;
  if (!state) return;
  if (all) requeueEveryTest(state);
  else requeueForRetry(state);
  delete state.listProblem;
  delete state.repair;
}

/** An Address Findings turn the user or the review started replaces what the step decided. */
export function noteAddressFindingsQueued(workflow: MultiReviewWorkflow): void {
  const testing = workflow.testing;
  if (!testing) return;
  withoutVerdict(testing);
  delete testing.repairs;
  delete testing.tests?.gapRounds;
  delete testing.repairRequested;
  delete testing.accepted;
  delete testing.autoPrProblem;
  delete testing.missingList;
}

/**
 * The user skipped an Address Findings turn. One that answered the Test step,
 * or ran on a report with nothing to fix, replaced the step's verdict when it
 * was queued, and nothing else would say why the review stops here.
 */
export function noteAddressFindingsSkipped(workflow: MultiReviewWorkflow): void {
  const testing = workflow.testing;
  if (!testing) return;
  const answersTests = testing.repairRequested === true || consolidatedReportIsClean(workflow);
  delete testing.repairRequested;
  if (!answersTests) return;
  const { tests } = testing;
  const open = openItems(tests);
  testing.outcome = "blocked";
  testing.completedAt = new Date().toISOString();
  recordProblem(
    workflow,
    tests?.listProblem
      ? `${tests.listProblem} Address Findings was skipped before it corrected the list.`
      : open.length > 0
        ? `Address Findings was skipped before these tests passed: ${nameItems(open, 5)}.`
        : "Address Findings was skipped, and the tests have not run since.",
  );
}

/**
 * Clears what an upstream restart invalidates. The caller has stopped the run
 * ({@link MultiReviewTestStep.stop}). A restarted preparation starts a new
 * list; any other step keeps the one it has, whose results the next check
 * judges against the code as it then is. A restarted Address Findings still
 * has to be told what is wrong with that list.
 */
export function resetTestStep(
  workflow: MultiReviewWorkflow,
  from: "prepare" | "later" | "address-findings",
): void {
  const testing = workflow.testing;
  if (!testing) return;
  if (from === "prepare") {
    workflow.testing = {
      order: testing.order,
      ...(testing.tests?.rules ? { tests: newChangeTestState(testing.tests.rules) } : {}),
    };
    return;
  }
  // Consolidation reads the plan of a run that preceded the review.
  forgetRun(workflow);
  noteAddressFindingsQueued(workflow);
  delete testing.active;
  delete testing.startedAt;
  if (testing.tests) {
    testing.tests.attempts = 0;
    testing.tests.status = "listed";
    if (from !== "address-findings") delete testing.tests.listProblem;
    delete testing.tests.repair;
  }
}

/**
 * Records a finished Address Findings turn and starts the step. A turn that
 * was stopped or failed changed an unknown part of the code, so nothing runs
 * until the user says so. Only a standard turn that finished on its own can
 * lead to an automatic pull request, as in the other order.
 */
export function settleAddressFindingsTurn(
  workflow: MultiReviewWorkflow,
  outcome: Exclude<InteractiveAddressFindingsTurnOutcome, "pending">,
  finalText: string | undefined,
): void {
  const testing = workflow.testing!;
  const problem =
    workflow.addressFindingsLaunch?.kind === "custom"
      ? MULTI_REVIEW_AUTO_PR_MANUAL_ADDRESS_FINDINGS_MESSAGE
      : outcome === "completed"
        ? undefined
        : interactiveAddressFindingsAutoPrSkipMessage(outcome);
  if (problem) testing.autoPrProblem = problem;
  else delete testing.autoPrProblem;
  if (outcome === "failed" || outcome === "interrupted") {
    if (problem) skipAutoPr(workflow, problem);
    return;
  }
  const handedOver = readHandedOverTestList(finalText);
  if ("list" in handedOver) {
    testing.tests = handOverTests(testing.tests, "fix", handedOver.list);
    delete testing.missingList;
  } else {
    testing.missingList = handedOver.problem;
    log.info("test-step.list-unreadable", { workflowId: workflow.id });
  }
  beginTestStep(workflow);
}

export class MultiReviewTestStep {
  constructor(private readonly host: MultiReviewTestStepHost) {}

  /** One pass of the step; the review has left it when `testing.active` is gone. */
  async advance(workflow: MultiReviewWorkflow): Promise<void> {
    if (workflow.validationStopRequested) {
      await this.finishStopped(workflow);
      return;
    }
    const advanced = await advanceChangeTests(this.subject(workflow), this.io(workflow));
    // Without room for its tests the change is not tested: the step stays the
    // current one, so no pull request opens, and queues them again by itself.
    if (advanced.kind === "waiting" || advanced.kind === "no-capacity") return;
    noteMissingList(workflow.testing!);
    if (advanced.kind === "settled" || advanced.kind === "failures") {
      await this.finish(workflow, advanced.kind === "failures");
      return;
    }
    const testing = workflow.testing!;
    const strict = requiresChangeTests(testing.tests);
    if (!advanced.repeated && this.mayRepair(workflow, strict)) {
      await this.returnToFix(workflow, strict);
      return;
    }
    // Address Findings is told what is wrong with the list whoever starts it.
    // Running the tests again without it asks afresh (`retryTestStep`).
    testing.tests!.listProblem = advanced.problem;
    await this.block(
      workflow,
      advanced.repeated
        ? `${advanced.problem} Address Findings was asked for it and did not provide it.`
        : advanced.problem,
    );
  }

  /** Stops the step's run and keeps what finished, before the step is left or restarted. */
  stop(workflow: MultiReviewWorkflow): Promise<void> {
    return stopChangeTestRun(this.subject(workflow), { invoke: this.host.invoke });
  }

  /** The user stopped the tests: record what finished, and leave the rest without a result. */
  private async finishStopped(workflow: MultiReviewWorkflow): Promise<void> {
    const run = workflow.validationRun;
    if (run && (run.status === "planned" || run.status === "running")) {
      const { environmentId } = workflow;
      const next = await askValidationRun({
        run,
        request: "cancel",
        send: () => this.host.invoke("cancel_review_validation", { environmentId, run }),
        environment: () => this.host.storage.getEnvironment(environmentId),
      });
      if (next === run) return;
      workflow.validationRun = next;
      await this.host.save(workflow);
      if (["planned", "running"].includes(workflow.validationRun.status)) return;
    }
    const tests = workflow.testing?.tests;
    const recorded = tests?.runs.find((entry) => entry.runId === workflow.validationRun?.id);
    if (recorded && !recorded.completedAt) {
      await advanceChangeTests(this.subject(workflow), this.io(workflow));
    }
    delete workflow.validationStopRequested;
    clearCapacityStop(tests);
    await this.block(workflow, "The tests were stopped before all of them had a result.");
  }

  /**
   * Every entry has its result, or none can be had. Under the rules for
   * required checks only what the change has to answer for blocks the review;
   * everything else without a pass becomes a gap, after at most one repair.
   *
   * While others still wait for the machine (`waiting`) a failure is repaired, or
   * blocks the review, all the same. The review cannot pass then.
   */
  private async finish(workflow: MultiReviewWorkflow, waiting = false): Promise<void> {
    const testing = workflow.testing!;
    const state = testing.tests!;
    // The list ran, so an earlier problem with it is settled.
    delete state.listProblem;
    const strict = requiresChangeTests(state);
    recordTestGaps(state);
    const asked = new Set(state.repair?.targets ?? []);
    const open = openItems(state).filter((item) => !waiting || item.status !== "pending");
    const required = strict ? open.filter(needsChangeTestPass) : open;
    const broken =
      (await this.host.preExistingFailures()) === "repair"
        ? state.items.filter((item) => item.alreadyBroken && !asked.has(item.target))
        : [];
    const unchanged = state.repair !== undefined && state.repair.headRef === state.headRef;
    const forGaps = required.length === 0 && open.length > 0;
    if (open.length + broken.length > 0 && !unchanged && this.mayRepair(workflow, forGaps)) {
      recordRepair(state, [...open, ...broken]);
      // Tests that waited for the machine keep that time, and wait on after the repair.
      if (waiting) resumeCapacityWait(state);
      await this.returnToFix(workflow, forGaps);
      return;
    }
    if (required.length === 0) {
      recordTestGaps(state, true);
      if (waiting) {
        await this.host.save(workflow);
        return;
      }
      delete state.repair;
      this.leave(workflow, "passed");
      queueTestedAutoPr(workflow);
      await this.host.save(workflow);
      return;
    }
    const why = unchanged
      ? " The last Address Findings turn committed nothing."
      : workflow.autoAddressFindings
        ? ` They still fail or give no result after ${MULTI_REVIEW_MAX_TEST_REPAIRS} repair turns.`
        : "";
    // The next start is not held to this turn's commit.
    delete state.repair;
    if (waiting) resumeCapacityWait(state);
    await this.block(
      workflow,
      `${required.length} listed ${required.length === 1 ? "entry" : "entries"} failed or gave no result: ${nameItems(required, 5)}.${why}`,
    );
  }

  /**
   * Whether an entry goes back to Address Findings without the user. Turns
   * asked for gaps alone have a bound of their own and use up none of the others.
   */
  private mayRepair(workflow: MultiReviewWorkflow, forGaps: boolean): boolean {
    const gapRounds = workflow.testing?.tests?.gapRounds ?? 0;
    const used = forGaps ? gapRounds : (workflow.testing?.repairs ?? 0) - gapRounds;
    return workflow.autoAddressFindings === true && used < MULTI_REVIEW_MAX_TEST_REPAIRS;
  }

  private async returnToFix(workflow: MultiReviewWorkflow, forGaps: boolean): Promise<void> {
    const testing = workflow.testing!;
    const repairs = (testing.repairs ?? 0) + 1;
    const gapRounds = (testing.tests?.gapRounds ?? 0) + (forGaps ? 1 : 0);
    delete testing.active;
    testing.completedAt = new Date().toISOString();
    keepRun(workflow);
    this.host.queueRepair(workflow, await this.host.preExistingFailures());
    testing.repairs = repairs;
    if (testing.tests && gapRounds > 0) testing.tests.gapRounds = gapRounds;
    await this.host.save(workflow);
  }

  private async block(workflow: MultiReviewWorkflow, problem: string): Promise<void> {
    this.leave(workflow, "blocked");
    recordProblem(workflow, problem);
    await this.host.save(workflow);
  }

  /** Ends the step where the review rests: on its report, or on its Address Findings tab. */
  private leave(
    workflow: MultiReviewWorkflow,
    outcome: NonNullable<MultiReviewTesting["outcome"]>,
  ): void {
    const testing = workflow.testing!;
    delete testing.active;
    testing.completedAt = new Date().toISOString();
    testing.outcome = outcome;
    delete testing.problem;
    keepRun(workflow);
    workflow.phase = testing.accepted || !workflow.addressFindingsLaunch ? "ready" : "interactive";
    const state = testing.tests;
    // Also for a stopped run and an unusable list: nothing is running any more.
    if (state) state.status = "finished";
    log.info("test-step.finished", {
      workflowId: workflow.id,
      outcome,
      failed: state ? blockingChangeTestFailures(state).length : 0,
      unsettled: state ? unsettledChangeTests(state).length : 0,
    });
  }

  private io(workflow: MultiReviewWorkflow): Parameters<typeof advanceChangeTests>[1] {
    return {
      invoke: this.host.invoke,
      environment: () => this.host.storage.getEnvironment(workflow.environmentId),
      writeArtifact: async (environmentId, path, contents) => {
        const environment = await this.host.storage.getEnvironment(environmentId);
        if (!environment) throw new Error("The Test step's workspace is unavailable");
        await writeEnvironmentReviewArtifact(
          environment,
          createGitEnvironmentCommandRunner(environment, this.host.fence),
          path,
          contents,
        );
      },
      log,
      logFields: { workflowId: workflow.id },
    };
  }

  private subject(workflow: MultiReviewWorkflow): ChangeTestSubject {
    const testing = workflow.testing!;
    return {
      environmentId: workflow.environmentId,
      round: 1 + (testing.repairs ?? 0),
      get tests() {
        return testing.tests;
      },
      set tests(tests) {
        if (tests) testing.tests = tests;
        else delete testing.tests;
      },
      get run() {
        return workflow.validationRun;
      },
      set run(run) {
        if (run) workflow.validationRun = run;
        else delete workflow.validationRun;
      },
      get resultPackage() {
        return testing.resultPackage;
      },
      set resultPackage(reference) {
        if (reference) testing.resultPackage = reference;
        else delete testing.resultPackage;
      },
      archiveRun: (run) => dropRun(workflow, run),
      save: () => this.host.save(workflow),
      targetBranch: async () => workflow.targetBranch,
      limitations: async () => [],
      // Nobody is asked twice for a list: the tests found by tracing and the
      // project's rules run instead, as long as there are any.
      withoutList: testing.missingList ?? "none.",
      asksForList: this.mayRepair(workflow, true),
    };
  }
}

/** The failures a repair is asked for, so the same commit is not sent round again. */
function recordRepair(state: ChangeTestState, items: ChangeTestItem[]): void {
  if (requiresChangeTests(state)) {
    askFixFor(items);
  }
  state.repair = {
    headRef: state.headRef!,
    targets: [
      ...new Set([...(state.repair?.targets ?? []), ...items.map((item) => item.target)]),
    ].slice(-1_000),
  };
}

/** Says beside the list that the newest fixes were not in it, for the reader and the pull request. */
function noteMissingList(testing: MultiReviewTesting): void {
  const notes = testing.tests?.notCovered;
  if (!testing.missingList || !notes) return;
  const note = `${testing.missingList} Orkestrator's own list was used for its changes.`.slice(
    0,
    600,
  );
  if (!notes.includes(note)) testing.tests!.notCovered = [note, ...notes].slice(0, 20);
}
