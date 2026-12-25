/**
 * Reduces a build or Multi Review to the test results kept after its
 * environment is deleted (`@orkestrator/protocol/kept-test-results`), without
 * the output, which `kept-test-output.ts` adds.
 */
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import type { ChangeTestState } from "@orkestrator/protocol/change-tests";
import {
  KEPT_TEST_RESULTS_LIMITS,
  KEPT_TEST_RESULTS_VERSION,
  type KeptTestCommand,
  type KeptTestResults,
  type KeptTestRun,
} from "@orkestrator/protocol/kept-test-results";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import {
  changeTestCheckCommands,
  noTestsReason,
  passedWithoutTests,
  ranNoTests,
  recordedTestRuns,
  testCommandCountText,
  testResults,
  testResultsFacts,
  testResultsHeadline,
} from "@orkestrator/protocol/test-results";
import type { WorkKind } from "@orkestrator/protocol/work-history";
import { safeCommand } from "./safe-command.js";
import { redactOutput } from "./safe-output.js";
import { safeText } from "./safe-text.js";

const LIMITS = KEPT_TEST_RESULTS_LIMITS;

/** What a record of either kind says about its tests. */
interface TestedWork {
  tests: ChangeTestState | undefined;
  runs: ReturnType<typeof recordedTestRuns>;
}

function testedWork(kind: WorkKind, snapshot: unknown): TestedWork {
  if (kind === "build") {
    const build = snapshot as BuildPipeline;
    return {
      tests: build.changeTests,
      runs: recordedTestRuns(build.validationHistory, build.validationRun),
    };
  }
  const review = snapshot as MultiReviewWorkflow;
  return {
    tests: review.testing?.tests,
    runs: recordedTestRuns(review.testing?.history, review.validationRun),
  };
}

const whole = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;

const FINISHED = new Set(["passed", "failed", "incomplete"]);
/** Whether the command ran, so that there is output to read. */
export const commandRan = (command: Pick<KeptTestCommand, "status">): boolean =>
  FINISHED.has(command.status);

function keptRun(
  run: TestedWork["runs"][number],
  isCheck: (runId: string, command: { id: string; command: string }) => boolean,
): KeptTestRun {
  const [id, commands] = "plan" in run ? [run.id, run.results] : [run.runId, run.commands];
  return {
    id,
    startedAt: run.startedAt,
    status: run.status,
    commands: commands.slice(0, LIMITS.commands).map((command) => ({
      id: command.id,
      command: safeCommand(command.executedCommand ?? command.command),
      status: command.status,
      exitCode: Number.isSafeInteger(command.exitCode) ? command.exitCode : null,
      durationMs: whole(command.durationMs),
      ...(isCheck(id, command) ? { check: true } : {}),
      tests: testCommandCountText(command),
      ...(passedWithoutTests(command) ? { ranNone: true } : {}),
    })),
  };
}

/** Undefined for work that has no tests to show. */
export function summarizeKeptTests(
  kind: WorkKind,
  record: { id: string; environmentId: string },
  snapshot: unknown,
  context: {
    projectId: string;
    environmentName: string | undefined;
    ticketId: string | undefined;
    endedAt: string | null;
    now: Date;
  },
): KeptTestResults | undefined {
  const { tests, runs } = testedWork(kind, snapshot);
  const listed = tests && (tests.items.length > 0 || tests.status === "finished");
  if (!listed && runs.length === 0) return undefined;
  // An entry points only at its newest run, so an earlier one is known by its command.
  const checkCommands = changeTestCheckCommands(tests);
  const checks = new Set<string>();
  for (const item of tests?.items ?? []) {
    if (item.kind === "check" && item.runId && item.commandId)
      checks.add(`${item.runId}\0${item.commandId}`);
  }
  const isCheck = (runId: string, command: { id: string; command: string }) =>
    checks.has(`${runId}\0${command.id}`) || checkCommands.has(command.command);
  const results = listed ? testResults(tests, runs) : undefined;
  const none = results !== undefined && ranNoTests(results);
  const reason = none ? noTestsReason(tests) : undefined;
  return {
    version: KEPT_TEST_RESULTS_VERSION,
    kind,
    id: record.id,
    projectId: context.projectId,
    environmentId: record.environmentId,
    environmentName: safeText(context.environmentName),
    ticketId: context.ticketId ?? null,
    endedAt: context.endedAt,
    updatedAt: context.now.toISOString(),
    headline: results ? testResultsHeadline(results) : null,
    facts: results ? testResultsFacts(results) : [],
    ...(none ? { ranNone: true } : {}),
    ...(reason ? { reason: safeText(redactOutput(reason), LIMITS.text) } : {}),
    runs: runs.slice(-LIMITS.runs).map((run) => keptRun(run, isCheck)),
  };
}

const outputSize = (command: KeptTestCommand): number =>
  Buffer.byteLength(command.output?.stdout ?? "") + Buffer.byteLength(command.output?.stderr ?? "");

/**
 * `next` with what an earlier write already kept: the output, which commands
 * were checks, the names of an environment that is gone, and runs its record
 * has since dropped.
 */
export function withKeptOutput(
  previous: KeptTestResults | undefined,
  next: KeptTestResults,
): KeptTestResults {
  if (!previous) return next;
  const known = new Map(previous.runs.map((run) => [run.id, run]));
  const runs = next.runs.map((run) => {
    const before = new Map(known.get(run.id)?.commands.map((entry) => [entry.id, entry]));
    return {
      ...run,
      commands: run.commands.map((command) => {
        const earlier = before.get(command.id);
        return {
          ...command,
          ...(earlier?.check ? { check: true } : {}),
          ...(earlier?.output && commandRan(command) ? { output: earlier.output } : {}),
        };
      }),
    };
  });
  const current = new Set(runs.map((run) => run.id));
  return bounded({
    ...next,
    environmentName:
      next.environmentName === "unknown" ? previous.environmentName : next.environmentName,
    ticketId: next.ticketId ?? previous.ticketId,
    runs: [...previous.runs.filter((run) => !current.has(run.id)), ...runs]
      .toSorted((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0))
      .slice(-LIMITS.runs),
  });
}

/** Leaves out the output of the oldest runs once the whole is too large. */
export function bounded(results: KeptTestResults): KeptTestResults {
  let room = LIMITS.outputBytes;
  const runs = results.runs.toReversed().map((run) => ({
    ...run,
    commands: run.commands.map((command): KeptTestCommand => {
      const size = outputSize(command);
      if (size === 0) return command;
      room -= size;
      return room >= 0
        ? command
        : { ...command, output: { stdout: "", stderr: "", missing: "limit" } };
    }),
  }));
  return { ...results, runs: runs.toReversed() };
}
