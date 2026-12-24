import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import type { ChangeTestState } from "@orkestrator/protocol/change-tests";
import type { MultiReviewTesting, MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";

/** Content no record may ever hold, planted in every free-text field of the fixtures. */
export const PRIVATE = "PRIVATE-CONTENT";

/** Yesterday, so the work is always recent enough to be kept. */
const START = Math.floor(Date.now() / 60_000) * 60_000 - 24 * 60 * 60_000;

/** `minute(5)` is five minutes into the work. */
export const minute = (at: number): string => new Date(START + at * 60_000).toISOString();

export function session(
  phase: PipelineSession["phase"],
  start: number,
  end: number | undefined,
  extra: Partial<PipelineSession> = {},
): PipelineSession {
  return {
    phase,
    iteration: 0,
    sessionKey: `${phase}-${start}`,
    sdkSessionId: `sdk-${phase}-${start}`,
    status: "idle",
    startedAt: minute(start),
    ...(end === undefined ? {} : { completedAt: minute(end) }),
    label: phase,
    messages: [{ text: PRIVATE }],
    ...extra,
  };
}

export function testRun(
  id: string,
  start: number,
  end: number | undefined,
  results: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    plan: { headRef: "a".repeat(40), commands: [], limitations: [PRIVATE] },
    status: end === undefined ? "running" : "completed",
    startedAt: minute(start),
    ...(end === undefined ? {} : { completedAt: minute(end) }),
    error: PRIVATE,
    results: results.map((result, index) => ({
      id: `command-${index}`,
      status: "passed",
      exitCode: 0,
      stdoutPath: `/${PRIVATE}/out`,
      stderrPath: null,
      stdoutBytes: 1,
      stderrBytes: 0,
      durationMs: 0,
      limitation: PRIVATE,
      ...result,
    })),
    ...extra,
  } as unknown as NonNullable<BuildPipeline["validationRun"]>;
}

export function build(overrides: Partial<BuildPipeline> = {}): BuildPipeline {
  return {
    id: "pipeline-1",
    taskId: "ticket-1",
    projectId: "project-1",
    environmentId: "environment-1",
    environmentType: "local",
    agentType: "claude",
    phase: "complete",
    sessions: [],
    currentSessionIndex: 0,
    iteration: 0,
    maxIterations: 3,
    createdAt: minute(0),
    taskTitle: "Keep the timings",
    taskSnapshot: { title: "Keep the timings", description: PRIVATE, acceptanceCriteria: PRIVATE },
    backendRevision: 1,
    controller: "backend",
    ...overrides,
  } as BuildPipeline;
}

export function review(overrides: Partial<MultiReviewWorkflow> = {}): MultiReviewWorkflow {
  return {
    version: 1,
    controller: "backend",
    id: "review-1",
    environmentId: "environment-1",
    projectId: "project-1",
    targetBranch: "main",
    reviewInstruction: PRIVATE,
    reviewers: [
      {
        id: "r1",
        agent: "claude",
        model: "opus",
        status: "completed",
        startedAt: minute(12),
        completedAt: minute(20),
      },
      {
        id: "r2",
        agent: "codex",
        model: "gpt",
        status: "failed",
        error: PRIVATE,
        startedAt: minute(12),
        completedAt: minute(18),
      },
    ],
    addressFindingsModel: { agent: "codex", model: "gpt" },
    stepRuntimes: {
      prepare: { startedAt: minute(0), completedAt: minute(3) },
      consolidate: { startedAt: minute(20), completedAt: minute(24) },
    },
    validationRun: testRun("run-1", 3, 11, [
      { command: "mise run test", durationMs: 240_000, queuedMs: 60_000, testsRun: 12 },
    ]),
    phase: "ready",
    createdAt: minute(0),
    updatedAt: minute(24),
    backendRevision: 1,
    ...overrides,
  } as MultiReviewWorkflow;
}

/** A checked list of one test file with this result. */
export function testItem(status: ChangeTestState["items"][number]["status"]): ChangeTestState {
  return {
    status: "finished",
    items: [
      {
        id: "test-1",
        kind: "file",
        target: "src/app.test.ts",
        addedBy: "fix",
        reason: PRIVATE,
        status,
      },
    ],
    notes: [PRIVATE],
    notCovered: [PRIVATE],
    runs: [],
    attempts: 1,
    suiteFiles: 400,
  } as unknown as ChangeTestState;
}

/** A review with findings, its Address Findings turn, and a Test step that passed. */
export function testedReview(
  testing: Partial<MultiReviewTesting> = {},
  overrides: Partial<MultiReviewWorkflow> = {},
): MultiReviewWorkflow {
  return review({
    phase: "interactive",
    stepRuntimes: {
      ...review().stepRuntimes,
      "address-findings": { startedAt: minute(25), completedAt: minute(30) },
    },
    validationRun: testRun("run-2", 31, 40, [
      { command: "mise run test", durationMs: 360_000, queuedMs: 120_000, testsRun: 12 },
    ]),
    testing: {
      order: "after-fixes",
      tests: testItem("passed"),
      startedAt: minute(30),
      completedAt: minute(41),
      outcome: "passed",
      ...testing,
    },
    ...overrides,
  });
}
