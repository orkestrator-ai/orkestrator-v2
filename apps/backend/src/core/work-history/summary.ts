/**
 * Reduces a build or a Multi Review to its {@link WorkRecord}.
 *
 * Pure, and tolerant of any stored record: a field this backend never wrote,
 * or wrote in a shape it no longer knows, becomes `"unknown"`. Nothing here
 * reads error text, reports, messages or test output.
 */
import {
  isCancelledBuildPipeline,
  isSupersededPipelineSession,
  testsRunAfterFixes,
  type BuildPhase,
  type BuildPipeline,
  type PipelineSession,
} from "@orkestrator/protocol/build-pipeline";
import { countChangeTests, type ChangeTestState } from "@orkestrator/protocol/change-tests";
import {
  multiReviewTestRound,
  multiReviewTestStepEnded,
  type MultiReviewPhase,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { pipelineSessionStep } from "@orkestrator/protocol/pipeline-worker-mail";
import {
  UNKNOWN,
  WORK_HISTORY_LIMITS,
  WORK_HISTORY_VERSION,
  type Unknown,
  type WorkOutcome,
  type WorkRecord,
  type WorkStep,
  type WorkStepResult,
  type WorkTestCommand,
  type WorkTestRun,
} from "@orkestrator/protocol/work-history";
import { keptAddressFindingsTurns } from "./address-findings-turns.js";
import { safeCommand } from "./safe-command.js";
import { safeText, safeUrl } from "./safe-text.js";

/** Serialized size one record may have; the oldest test runs go first. */
export const MAX_WORK_RECORD_BYTES = 64 * 1024;

/** What the summary needs from outside the record itself. */
export interface WorkContext {
  /** When the work ended, when the store knows it. */
  endedAt?: string | undefined;
  now: Date;
  environment?:
    | { name?: string | undefined; prUrl?: string | null; prState?: string | null }
    | null
    | undefined;
  /** The ticket's number on the project's own board. */
  ticketNumber?: string | undefined;
  /** The ticket of the build a Multi Review's environment belongs to. */
  ticket?: WorkRecord["ticket"] | undefined;
  /** Counts of the change against its base, as last measured. */
  change?: { filesChanged: number; additions: number; deletions: number; truncated: boolean };
}

type Count = number | Unknown;

const LONG_CHECK = "long-check";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function count(value: unknown): Count {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : UNKNOWN;
}

function time(value: unknown): string {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : UNKNOWN;
}

function elapsed(startedAt: string, endedAt: string): Count {
  // Date.parse("unknown") is NaN, which `count` refuses.
  return count(Date.parse(endedAt) - Date.parse(startedAt));
}

/** The sum of the known values; unknown when there are none. */
function sum(values: readonly (Count | undefined)[]): Count {
  const known = values.filter((value) => value !== undefined && value !== UNKNOWN);
  return known.length ? known.reduce<number>((total, value) => total + value, 0) : UNKNOWN;
}

/**
 * The machine's part of the waiting, added up. Unknown as soon as one part that
 * did wait does not know its own: `waitedMs` beside it counts that wait, so a
 * partial total would show it as the run's own waiting.
 */
function machineWait(
  parts: readonly { readonly waitedMs: Count; readonly machineWaitMs?: Count }[],
): Count {
  const unmeasured = parts.some(
    ({ waitedMs, machineWaitMs = UNKNOWN }) =>
      machineWaitMs === UNKNOWN && waitedMs !== UNKNOWN && waitedMs > 0,
  );
  return unmeasured ? UNKNOWN : sum(parts.map((part) => part.machineWaitMs));
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function commandResult(status: unknown): WorkStepResult {
  switch (status) {
    case "passed":
    case "failed":
    case "skipped":
    case "incomplete":
      return status;
    case "pending":
    case "queued":
    case "running":
      return "unfinished";
    default:
      return UNKNOWN;
  }
}

function testCommand(result: Record<string, unknown>): WorkTestCommand {
  const summary = isRecord(result.testSummary) ? result.testSummary : undefined;
  const ran = count(result.testsRun);
  return {
    command: safeCommand(result.executedCommand ?? result.command),
    result: commandResult(result.status),
    exitCode: Number.isSafeInteger(result.exitCode) ? (result.exitCode as number) : UNKNOWN,
    waitedMs: count(result.queuedMs),
    machineWaitMs: count(result.machineWaitMs),
    ranMs: count(result.durationMs),
    tests:
      summary || ran !== UNKNOWN
        ? {
            ran,
            passed: count(summary?.passed),
            failed: count(summary?.failed),
            skipped: count(summary?.skipped),
            ...(summary?.partial === true || summary?.lowerBound === true ? { partial: true } : {}),
          }
        : UNKNOWN,
  };
}

/**
 * One test run, from the full record of a run or from the summary a later
 * round left of it (`PipelineValidationSummary`).
 */
function testRun(
  run: Record<string, unknown>,
  input: { round: number; source: WorkTestRun["source"]; skipped?: boolean },
): WorkTestRun {
  const results = list(run.results ?? run.commands).map(testCommand);
  const startedAt = time(run.startedAt);
  const endedAt = time(run.completedAt);
  const any = (result: WorkStepResult) => results.some((command) => command.result === result);
  let result: WorkStepResult;
  if (input.skipped) result = "skipped";
  else if (run.status === "cancelled") result = "cancelled";
  else if (run.status === "planned" || run.status === "running") result = "unfinished";
  else if (any("failed")) result = "failed";
  else if (run.status === "failed" || any("incomplete") || any("unfinished")) result = "incomplete";
  else result = run.status === "completed" && results.length > 0 ? "passed" : UNKNOWN;
  const omittedCommands = results.length - WORK_HISTORY_LIMITS.commands;
  return {
    id: safeText(run.id ?? run.runId),
    round: input.round,
    source: input.source,
    startedAt,
    endedAt,
    elapsedMs: elapsed(startedAt, endedAt),
    waitedMs: sum(results.map((command) => command.waitedMs)),
    machineWaitMs: machineWait(results),
    ranMs: sum(results.map((command) => command.ranMs)),
    result,
    commands: results.slice(0, WORK_HISTORY_LIMITS.commands),
    ...(omittedCommands > 0 ? { omittedCommands } : {}),
  };
}

/** A workflow's test runs, wherever its record keeps them. */
interface TestSource {
  validationRun?: unknown;
  validationHistory?: unknown;
  skippedValidationRunId?: unknown;
}

function testRuns(source: TestSource, currentRound: number): WorkTestRun[] {
  const runs = list(source.validationHistory).map((run) =>
    testRun(run, {
      round: roundOf(run.iteration),
      source: "tests",
      skipped: run.skipped === true,
    }),
  );
  if (isRecord(source.validationRun)) {
    runs.push(
      testRun(source.validationRun, {
        round: currentRound,
        source: "tests",
        skipped: source.skippedValidationRunId === source.validationRun.id,
      }),
    );
  }
  return runs;
}

function selectedTests(state: unknown): WorkRecord["tests"]["selected"] {
  if (!isRecord(state) || !Array.isArray(state.items) || state.items.length === 0) return undefined;
  try {
    const counts = countChangeTests(state as unknown as ChangeTestState);
    return {
      files: counts.files,
      commands: counts.commands,
      checks: counts.checks,
      passed: counts.passed,
      failed: counts.failed,
      alreadyBroken: counts.preExisting,
      skipped: counts.skipped,
      noResult: counts.unsettled,
      ...(counts.gaps > 0 ? { gaps: counts.gaps } : {}),
      suiteFiles: count(state.suiteFiles),
    };
  } catch {
    return undefined;
  }
}

function roundOf(iteration: unknown): number {
  return Number.isSafeInteger(iteration) && (iteration as number) >= 0
    ? (iteration as number) + 1
    : 1;
}

function step(
  input: Omit<WorkStep, "elapsedMs" | "waitedMs"> & { waitedMs?: Count | undefined },
): WorkStep {
  return {
    ...input,
    elapsedMs: elapsed(input.startedAt, input.endedAt),
    waitedMs: input.waitedMs ?? UNKNOWN,
  };
}

function runStep(run: WorkTestRun): WorkStep {
  return {
    step: run.source,
    round: run.round,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    elapsedMs: run.elapsedMs,
    waitedMs: run.waitedMs,
    result: run.result,
    runId: run.id,
  };
}

/** Later entries replace earlier ones with the same id: a full run beats its summary. */
function byId(runs: readonly WorkTestRun[]): WorkTestRun[] {
  return Array.from(new Map(runs.map((run) => [run.id, run])).values());
}

/** ISO times sort as text, and `"unknown"` sorts after every one of them. */
function inOrder<T extends { startedAt: string }>(items: readonly T[]): T[] {
  return items.toSorted((left, right) =>
    left.startedAt < right.startedAt ? -1 : left.startedAt > right.startedAt ? 1 : 0,
  );
}

function pullRequest(
  url: string | undefined,
  environment: WorkContext["environment"],
): WorkRecord["pullRequest"] {
  const known = safeUrl(url ?? environment?.prUrl);
  // Without the environment nobody can say there was none.
  if (!known) return environment ? "none" : UNKNOWN;
  const state = safeUrl(environment?.prUrl) === known ? environment?.prState : undefined;
  return {
    url: known,
    state: state === "open" || state === "merged" || state === "closed" ? state : UNKNOWN,
  };
}

function changeSize(context: WorkContext, reviewPackage: unknown): WorkRecord["change"] {
  const measured = context.change;
  if (measured && !measured.truncated) {
    return {
      files: count(measured.filesChanged),
      additions: count(measured.additions),
      deletions: count(measured.deletions),
    };
  }
  return {
    files: count(isRecord(reviewPackage) ? reviewPackage.changedFileCount : undefined),
    additions: UNKNOWN,
    deletions: UNKNOWN,
  };
}

/**
 * Bounds the lists, then leaves out more until the record fits: the oldest
 * runs, then commands of the run that is left, then the oldest steps.
 */
function bounded(record: WorkRecord): WorkRecord {
  let steps = record.steps.slice(-WORK_HISTORY_LIMITS.steps);
  let runs = record.tests.runs.slice(-WORK_HISTORY_LIMITS.runs);
  const build = (): WorkRecord => {
    const omitted = {
      steps: record.steps.length - steps.length,
      runs: record.tests.runs.length - runs.length,
    };
    return {
      ...record,
      steps,
      tests: { ...record.tests, runs },
      ...(omitted.steps || omitted.runs ? { omitted } : {}),
    };
  };
  let result = build();
  while (Buffer.byteLength(JSON.stringify(result)) > MAX_WORK_RECORD_BYTES) {
    const run = runs[0];
    if (runs.length > 1) runs = runs.slice(1);
    else if (run?.commands.length) {
      runs = [
        {
          ...run,
          commands: run.commands.slice(0, -1),
          omittedCommands: (run.omittedCommands ?? 0) + 1,
        },
      ];
    } else if (steps.length > 0) steps = steps.slice(1);
    else break;
    result = build();
  }
  return result;
}

function sessionResult(session: PipelineSession): WorkStepResult {
  if (session.skipped) return "skipped";
  if (isSupersededPipelineSession(session)) return "superseded";
  if (session.reviewerOutcome === "failed" || session.reviewerOutcome === "cancelled") {
    return session.reviewerOutcome;
  }
  if (session.status === "error") return "failed";
  if (session.phase === "verify" && session.verificationResult) {
    return session.verificationResult === "pass" ? "passed" : "failed";
  }
  return session.completedAt ? "completed" : "unfinished";
}

/** The first of these any member has decides for the group; a mixed panel still completed. */
const GROUP_RESULTS: readonly WorkStepResult[] = [
  "unfinished",
  "completed",
  "failed",
  "cancelled",
  "superseded",
  "skipped",
];

function sessionSteps(sessions: readonly PipelineSession[]): WorkStep[] {
  const groups = new Map<string, { name: string; sessions: PipelineSession[] }>();
  sessions.forEach((session, index) => {
    if (!isRecord(session)) return;
    const name = pipelineSessionStep({
      phase: session.phase,
      label: String(session.label ?? ""),
      sessionKey: String(session.sessionKey ?? ""),
    }).step;
    // Reviewers of one pass work side by side and are one step.
    const key =
      name === "review" && session.reviewPassId
        ? `review:${session.iteration}:${session.reviewPassId}:${session.supersededBy ?? ""}`
        : `session:${index}`;
    const group = groups.get(key) ?? { name, sessions: [] };
    group.sessions.push(session);
    groups.set(key, group);
  });
  return Array.from(groups.values(), ({ name, sessions: members }) => {
    const starts = members.map((session) => time(session.startedAt)).sort();
    const ends = members.map((session) => time(session.completedAt)).sort();
    const results = members.map(sessionResult);
    return step({
      step: name,
      round: roundOf(members[0]!.iteration),
      startedAt: starts[0]!,
      // One unknown end sorts last, so the group's end is unknown too.
      endedAt: ends.at(-1)!,
      result:
        members.length === 1
          ? results[0]!
          : (GROUP_RESULTS.find((result) => results.includes(result)) ?? UNKNOWN),
      ...(members.length > 1 ? { reviewers: members.length } : {}),
    });
  });
}

function phaseStep(phase: BuildPhase | undefined, pipeline: BuildPipeline): string | undefined {
  switch (phase) {
    case "creating-environment":
    case "starting-environment":
    case "waiting-for-setup":
      return "setup";
    case "building":
      return "build";
    case "reviewing":
      return "review";
    case "addressing-findings":
      return "address-findings";
    case "verifying":
      return "verify";
    case "reworking":
      return "rework";
    case "preparing-package":
      return testsRunAfterFixes(pipeline) || (pipeline.validationRun && !pipeline.reviewPackage)
        ? "tests"
        : "preparation";
    case "creating-pr":
      return "pr";
    case "resolving-conflicts":
      return "resolve-conflicts";
    default:
      return undefined;
  }
}

/**
 * Whether the work itself was in this step. A long check runs beside the step
 * that started it, and a superseded step is history.
 */
const inForeground = (entry: WorkStep) =>
  entry.result !== "superseded" && entry.step !== LONG_CHECK;

/** The live step that started last. */
function lastStep(steps: readonly WorkStep[]): string | undefined {
  return steps.findLast((entry) => inForeground(entry) && entry.startedAt !== UNKNOWN)?.step;
}

function buildTicket(pipeline: BuildPipeline, number: string | undefined): WorkRecord["ticket"] {
  const source = pipeline.source;
  const external =
    source?.type === "linear"
      ? source.issueIdentifier
      : source?.type === "github"
        ? `#${source.issueNumber}`
        : undefined;
  return {
    id: safeText(pipeline.taskId),
    number: safeText(number ?? external),
    title: safeText(pipeline.taskTitle),
  };
}

/** A step still open when the work ended ended with it. */
function closeLastStep(steps: WorkStep[], outcome: WorkOutcome): WorkStep[] {
  if (outcome !== "failed" && outcome !== "cancelled") return steps;
  const index = steps.findLastIndex(inForeground);
  const last = steps[index];
  return last?.result === "unfinished" && !last.runId
    ? steps.with(index, { ...last, result: outcome })
    : steps;
}

export function summarizeBuild(
  record: { id: string; projectId: string; environmentId: string },
  pipeline: BuildPipeline,
  context: WorkContext,
): WorkRecord {
  const cancelled = isCancelledBuildPipeline(pipeline);
  const outcome: WorkOutcome =
    pipeline.phase === "complete"
      ? "completed"
      : cancelled
        ? "cancelled"
        : pipeline.phase === "failed"
          ? "failed"
          : "stopped";
  const round = roundOf(pipeline.iteration);
  const startedAt = time(pipeline.createdAt);
  const endedAt = time(context.endedAt);

  const runs = inOrder(
    byId([
      ...testRuns({ validationHistory: pipeline.validationHistory }, round),
      ...list(pipeline.rewinds).flatMap((rewind) =>
        isRecord(rewind.validationRun)
          ? [
              testRun(rewind.validationRun, {
                round: roundOf(rewind.fromIteration),
                source: "tests",
              }),
            ]
          : [],
      ),
      ...testRuns({ ...pipeline, validationHistory: undefined }, round),
      ...list(pipeline.longChecks).map((check) =>
        testRun(
          { ...(isRecord(check.run) ? check.run : {}), id: check.id, startedAt: check.startedAt },
          { round: roundOf(check.iteration), source: LONG_CHECK },
        ),
      ),
    ]),
  );

  const sessions = Array.isArray(pipeline.sessions) ? pipeline.sessions : [];
  const steps = sessionSteps(sessions);
  const first = inOrder(steps)[0];
  // A build adopted from an open tab began in an environment that was already set up.
  if (!sessions.some((session) => isRecord(session) && session.adoptedFromTabId)) {
    steps.unshift(
      step({
        step: "setup",
        round: 1,
        startedAt,
        endedAt: first ? first.startedAt : outcome === "stopped" ? UNKNOWN : endedAt,
        result: first ? "completed" : outcome === "failed" ? "failed" : "unfinished",
      }),
    );
  }
  const ordered = closeLastStep(inOrder([...steps, ...runs.map(runStep)]), outcome);
  const failure = outcome === "failed" ? pipeline.failureContext : undefined;
  const reached =
    phaseStep(failure?.phase, pipeline) ??
    (outcome === "stopped"
      ? phaseStep(pipeline.phase === "paused" ? pipeline.pausedFromPhase : pipeline.phase, pipeline)
      : undefined) ??
    lastStep(ordered) ??
    UNKNOWN;
  const selected = selectedTests(pipeline.changeTests);

  return bounded({
    version: WORK_HISTORY_VERSION,
    kind: "build",
    id: record.id,
    projectId: record.projectId,
    environmentId: safeText(record.environmentId),
    environmentName: safeText(context.environment?.name),
    ticket: buildTicket(pipeline, context.ticketNumber),
    startedAt,
    endedAt,
    elapsedMs: elapsed(startedAt, endedAt),
    outcome,
    reachedStep: reached,
    ...(failure ? { failureKind: safeText(failure.kind, 64) } : {}),
    rounds: round,
    testOrder: testsRunAfterFixes(pipeline) ? "after-fixes" : "before-review",
    change: changeSize(context, pipeline.reviewPackage),
    waitedMs: sum(runs.map((run) => run.waitedMs)),
    machineWaitMs: machineWait(runs),
    steps: ordered,
    tests: { runs, ...(selected ? { selected } : {}) },
    pullRequest: pullRequest(pipeline.shippedPullRequestUrl, context.environment),
    recordedAt: context.now.toISOString(),
  });
}

/** The names a build uses for the same work, so the two read alike. */
const REVIEW_STEPS: Readonly<Record<string, string>> = {
  prepare: "preparation",
  consolidate: "consolidation",
};
const REVIEW_PHASE_STEPS: Partial<Record<MultiReviewPhase, string>> = {
  preparing: "preparation",
  reviewing: "review",
  consolidating: "consolidation",
  "addressing-findings": "address-findings",
};

/**
 * How a Multi Review ended. One with a Test step rests on `ready` or
 * `interactive` before that step too, so there the step's own outcome decides:
 * without one the review never got to its end.
 */
function reviewOutcome(workflow: MultiReviewWorkflow): WorkOutcome {
  const { phase, testing } = workflow;
  switch (phase) {
    case "ready":
    case "interactive":
    case "completed":
      if (testing && multiReviewTestStepEnded(workflow)) {
        return testing.outcome === "passed" ? "completed" : "failed";
      }
      return testing && phase !== "completed" ? "stopped" : "completed";
    case "failed":
      return "failed";
    case "cancelled":
    case "cancelling":
      return "cancelled";
    default:
      return "stopped";
  }
}

/**
 * Whether a stored Multi Review has ended. One that tests before its reviewers
 * ends when its report is ready. One with a Test step ends with that step: on
 * its report, or after an Address Findings turn that tested nothing, it still
 * has its tests ahead of it.
 */
export function reviewHasEnded(snapshot: unknown): boolean {
  if (!isRecord(snapshot)) return false;
  const { phase, testing } = snapshot as Partial<MultiReviewWorkflow>;
  if (phase === "ready" || phase === "interactive") {
    return !isRecord(testing) || multiReviewTestStepEnded({ testing });
  }
  return phase === "completed" || phase === "failed" || phase === "cancelled";
}

/** What held a review whose Test step did not pass, told without the problem's text. */
function testFailureKind(
  testing: NonNullable<MultiReviewWorkflow["testing"]>,
  runs: readonly WorkTestRun[],
  selected: WorkRecord["tests"]["selected"],
): string {
  if (testing.tests?.listProblem) return "test-list";
  if (runs.at(-1)?.result === "cancelled") return "tests-stopped";
  return selected && selected.failed > 0 ? "tests-failed" : "tests-unfinished";
}

/**
 * A Test step that has no run of its own: nothing to run, a list it could not
 * use, or an end before its first run started. A step with a run is that run.
 */
function stepWithoutRun(
  workflow: MultiReviewWorkflow,
  runs: readonly WorkTestRun[],
  roundAt: (startedAt: string) => number,
): WorkStep | undefined {
  const testing = workflow.testing;
  const startedAt = time(testing?.startedAt);
  if (!testing || startedAt === UNKNOWN) return undefined;
  if (runs.some((run) => run.startedAt !== UNKNOWN && run.startedAt >= startedAt)) return undefined;
  // Address Findings started since, so what is recorded now is not this step's end.
  const fixedAt = time(workflow.stepRuntimes?.["address-findings"]?.startedAt);
  const left = fixedAt !== UNKNOWN && fixedAt > startedAt;
  return step({
    step: "tests",
    round: roundAt(startedAt),
    startedAt,
    endedAt: left ? UNKNOWN : time(testing.completedAt),
    result:
      testing.outcome === "passed"
        ? "passed"
        : left || testing.outcome === "blocked"
          ? "incomplete"
          : "unfinished",
  });
}

function reviewersStep(workflow: MultiReviewWorkflow): WorkStep | undefined {
  const started = list(workflow.reviewers).filter((reviewer) => reviewer.startedAt);
  if (started.length === 0) return undefined;
  const statuses = started.map((reviewer) => reviewer.status);
  return step({
    step: "review",
    round: 1,
    startedAt: started.map((reviewer) => time(reviewer.startedAt)).sort()[0]!,
    endedAt: started
      .map((reviewer) => time(reviewer.completedAt))
      .sort()
      .at(-1)!,
    result:
      statuses.includes("running") || statuses.includes("pending")
        ? "unfinished"
        : statuses.includes("completed")
          ? "completed"
          : statuses.includes("cancelled")
            ? "cancelled"
            : "failed",
    reviewers: started.length,
  });
}

/** When anything in this Multi Review last started; a retry starts something again. */
export function reviewLastStartedAt(workflow: MultiReviewWorkflow): string | undefined {
  const { stepRuntimes, testing, validationRun } = workflow;
  return [
    ...(isRecord(stepRuntimes) ? Object.values(stepRuntimes) : []),
    ...list(workflow.reviewers),
    validationRun,
    testing,
  ]
    .map((entry) => time(isRecord(entry) ? entry.startedAt : undefined))
    .filter((at) => at !== UNKNOWN)
    .sort()
    .at(-1);
}

/** When the work last did something: its latest known step time. */
export function lastActivityAt(record: WorkRecord): string | undefined {
  return record.steps
    .flatMap((entry) => [entry.startedAt, entry.endedAt])
    .filter((at) => at !== UNKNOWN)
    .sort()
    .at(-1);
}

/**
 * The turns of each step: every Address Findings turn, with the round noted for
 * it if one was, and the newest of any other.
 */
function reviewTurns(record: unknown, workflow: MultiReviewWorkflow) {
  const kept = keptAddressFindingsTurns(record).map((turn) => ({
    kind: "address-findings",
    startedAt: time(turn.startedAt),
    endedAt: time(turn.completedAt),
    round: turn.round,
  }));
  const runtimes = isRecord(workflow.stepRuntimes) ? workflow.stepRuntimes : {};
  const newest = Object.entries(runtimes).flatMap(([kind, runtime]) => {
    if (!isRecord(runtime)) return [];
    const startedAt = time(runtime.startedAt);
    const round = kept.find((turn) => turn.kind === kind && turn.startedAt === startedAt)?.round;
    return [{ kind, startedAt, endedAt: time(runtime.completedAt), round }];
  });
  const current = newest.find((turn) => turn.kind === "address-findings")?.startedAt;
  return [...kept.filter((turn) => turn.startedAt !== current), ...newest];
}

/**
 * The round of what started at a time, as {@link multiReviewTestRound} counts
 * them: an Address Findings turn after a test run opens the next one. A review
 * that tests before its reviewers has one round. The test history is bounded, so
 * for an old turn the round noted for it comes first ({@link reviewTurns}).
 */
function roundsOf(
  workflow: MultiReviewWorkflow,
  runs: readonly WorkTestRun[],
  turns: ReturnType<typeof reviewTurns>,
): (startedAt: string) => number {
  return (startedAt) => {
    if (!workflow.testing || startedAt === UNKNOWN) return 1;
    const run = runs.findLast((entry) => entry.startedAt < startedAt);
    if (!run) return 1;
    const fixed = turns.some(
      (turn) =>
        turn.kind === "address-findings" &&
        turn.startedAt > run.startedAt &&
        turn.startedAt <= startedAt,
    );
    return (run.round === UNKNOWN ? 1 : run.round) + (fixed ? 1 : 0);
  };
}

export function summarizeReview(
  record: { id: string; environmentId: string; addressFindingsTurns?: unknown },
  workflow: MultiReviewWorkflow,
  context: WorkContext,
): WorkRecord {
  const outcome = reviewOutcome(workflow);
  const { testing, validationRun } = workflow;
  const startedAt = time(workflow.createdAt);
  const runs = inOrder(
    byId(
      testRuns(
        { validationRun, validationHistory: testing?.history },
        isRecord(validationRun) ? roundOf(multiReviewTestRound(workflow, validationRun.id)) : 1,
      ),
    ),
  );
  const turns = reviewTurns(record, workflow);
  const roundAt = roundsOf(workflow, runs, turns);
  const untested = stepWithoutRun(workflow, runs, roundAt);
  const review = reviewersStep(workflow);
  const ordered = inOrder([
    ...turns.map(({ kind, startedAt, endedAt, round }) =>
      step({
        step: REVIEW_STEPS[kind] ?? safeText(kind, 64),
        round: kind === "address-findings" ? (round ?? roundAt(startedAt)) : 1,
        startedAt,
        endedAt,
        result: endedAt === UNKNOWN ? "unfinished" : "completed",
      }),
    ),
    ...(review ? [review] : []),
    ...runs.map(runStep),
    ...(untested ? [untested] : []),
  ]);
  const steps = closeLastStep(ordered, outcome);
  const last = steps.at(-1);
  // A runtime says when a turn stopped, not whether it failed.
  if ((outcome === "failed" || outcome === "cancelled") && last?.result === "completed") {
    if (last.step !== "review") steps[steps.length - 1] = { ...last, result: UNKNOWN };
  }
  const running = workflow.phase === "paused" ? workflow.pausedFromPhase : workflow.phase;
  // A review whose steps recorded no time still says where it stopped.
  const testEnded = multiReviewTestStepEnded(workflow);
  const reached =
    // Its phase is preparation's while the Test step is current.
    (testing?.active || testEnded ? "tests" : undefined) ??
    (outcome === "stopped" && running ? REVIEW_PHASE_STEPS[running] : undefined) ??
    lastStep(steps) ??
    UNKNOWN;
  // A last step nobody saw end leaves the end unknown; an earlier step's is not it.
  const lastEnd =
    steps.at(-1)?.endedAt === UNKNOWN
      ? undefined
      : steps
          .map((entry) => entry.endedAt)
          .filter((at) => at !== UNKNOWN)
          .sort()
          .at(-1);
  // The Test step records its own end; a later save, such as a pull request's, is not it.
  const ownEnd =
    testEnded && workflow.phase !== "failed" && workflow.phase !== "cancelled"
      ? testing?.completedAt
      : undefined;
  const endedAt = time(ownEnd ?? context.endedAt ?? (outcome === "stopped" ? undefined : lastEnd));
  const selected = selectedTests(testing?.tests);
  const failureKind =
    outcome === "failed" && testing && testEnded
      ? testFailureKind(testing, runs, selected)
      : undefined;
  return bounded({
    version: WORK_HISTORY_VERSION,
    kind: "multi-review",
    id: record.id,
    projectId: workflow.projectId,
    environmentId: record.environmentId,
    environmentName: safeText(context.environment?.name),
    ticket: context.ticket ?? UNKNOWN,
    startedAt,
    endedAt,
    elapsedMs: elapsed(startedAt, endedAt),
    outcome,
    reachedStep: reached,
    ...(failureKind ? { failureKind } : {}),
    rounds: Math.max(1, ...ordered.map((entry) => (entry.round === UNKNOWN ? 1 : entry.round))),
    testOrder: testing ? testing.order : "before-review",
    change: changeSize(context, workflow.reviewPackage),
    waitedMs: sum(runs.map((run) => run.waitedMs)),
    machineWaitMs: machineWait(runs),
    steps,
    tests: { runs, ...(selected ? { selected } : {}) },
    pullRequest: pullRequest(undefined, context.environment),
    recordedAt: context.now.toISOString(),
  });
}
