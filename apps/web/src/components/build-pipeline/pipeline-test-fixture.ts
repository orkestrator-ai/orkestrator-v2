/** Pipeline records for the build pipeline's unit tests. */
import type { ChangeTestState } from "@orkestrator/protocol/change-tests";
import type { BuildPipeline, PipelineSession } from "@/stores/buildPipelineStore";
import type { ValidationRun } from "./pipeline-stage-groups";

export const CREATED = "2026-07-29T00:00:00.000Z";

/** A session starting `startSeconds` after the pipeline was created. */
export function session(
  phase: PipelineSession["phase"],
  key: string,
  startSeconds: number,
  overrides: Partial<PipelineSession> = {},
): PipelineSession {
  const startedAt = new Date(Date.parse(CREATED) + startSeconds * 1_000).toISOString();
  return {
    phase,
    iteration: 0,
    sessionKey: key,
    sdkSessionId: `${key}-session`,
    status: "idle",
    startedAt,
    completedAt: new Date(Date.parse(startedAt) + 50_000).toISOString(),
    label: `${key} label`,
    ...overrides,
  };
}

export function build(overrides: Partial<BuildPipeline>): BuildPipeline {
  return {
    id: "pipeline-1",
    taskId: "task-1",
    projectId: "project-1",
    environmentId: "env-1",
    environmentType: "local",
    agentType: "codex",
    phase: "building",
    sessions: [],
    currentSessionIndex: 0,
    iteration: 0,
    maxIterations: 3,
    createdAt: CREATED,
    taskTitle: "Grouped",
    taskSnapshot: {
      title: "Grouped",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    backendRevision: 1,
    controller: "backend",
    ...overrides,
  };
}

/** A retry whose failed sessionless attempt survives on retired consolidation history. */
export function sessionlessReviewerRetry(status: "pending" | "running" | "failed"): BuildPipeline {
  return build({
    phase: "reviewing",
    reviewers: [
      { agent: "claude", model: "opus" },
      { agent: "codex", model: "gpt" },
    ],
    reviewFanout: {
      reviewers: [
        {
          id: "retry",
          agent: "claude",
          model: "opus",
          status,
          error: status === "failed" ? "Retry creation failed" : undefined,
        },
        {
          id: "survivor",
          agent: "codex",
          model: "gpt",
          status: "completed",
          sessionKey: "survivor",
        },
      ],
    },
    sessions: [
      session("review", "survivor", 60, {
        label: "Review 2",
        reviewPassId: "retry",
        reviewerOutcome: "completed",
      }),
      session("review", "discarded", 120, {
        label: "Consolidation",
        reviewPassId: "retry",
        superseded: true,
        sessionlessReviewers: [
          { id: "retry", slot: 0, agent: "claude", model: "opus", error: "Creation failed" },
        ],
      }),
    ],
  });
}

export function validationRun(overrides: Partial<ValidationRun> = {}): ValidationRun {
  const command = {
    id: "test",
    command: "mise run test",
    cwd: ".",
    dependsOn: [] as string[],
    resources: ["turbo"],
    weight: 2 as const,
    timeoutMs: 1_200_000,
  };
  return {
    id: "validation-1",
    status: "completed",
    startedAt: "2026-07-29T00:03:00.000Z",
    completedAt: "2026-07-29T00:03:30.000Z",
    plan: {
      headRef: "a".repeat(40),
      commands: [command, { ...command, id: "lint" }],
      limitations: [],
    },
    results: ["test", "lint"].map((id) => ({
      id,
      command: "mise run test",
      status: "passed" as const,
      exitCode: 0,
      stdoutPath: ".orkestrator/test.stdout",
      stderrPath: ".orkestrator/test.stderr",
      stdoutBytes: 24,
      stderrBytes: 0,
      durationMs: 3_000,
      limitation: null,
    })),
    ...overrides,
  };
}

/**
 * Round 2's Verify failed; the user restarted round 1's Verify, which now
 * runs again. Verify 1, Fix 2, Review 2 and Verify 2 are the previous attempt.
 */
export function rewoundToFirstVerify(overrides: Partial<BuildPipeline> = {}): BuildPipeline {
  const superseded = { supersededBy: "rewind-1", supersededAt: "2026-07-29T00:10:00.000Z" };
  return build({
    phase: "verifying",
    iteration: 0,
    currentSessionIndex: 6,
    sessions: [
      session("build", "build-1", 0),
      session("review", "review-1", 60),
      session("verify", "verify-1", 120, { ...superseded, verificationResult: "fail" }),
      session("rework", "fix-2", 180, { ...superseded, iteration: 1 }),
      session("review", "review-2", 240, { ...superseded, iteration: 1 }),
      session("verify", "verify-2", 300, {
        ...superseded,
        iteration: 1,
        status: "error",
        error: "Verification failed after 2 iterations",
      }),
      session("verify", "verify-1-rerun", 600, { status: "running", completedAt: undefined }),
    ],
    rewinds: [
      {
        id: "rewind-1",
        at: "2026-07-29T00:10:00.000Z",
        fromPhase: "failed",
        fromIteration: 1,
        iteration: 0,
        step: { kind: "session", phase: "verify" },
        sessionKey: "verify-1",
        supersededSessions: 4,
      },
    ],
    ...overrides,
  });
}

const TESTED_COMMIT = "c".repeat(40);

/** The run that gave `changeTests()` its results: a check, then the test files. */
export function testedRun(overrides: Partial<ValidationRun> = {}): ValidationRun {
  const run = validationRun();
  const commands = [
    { id: "test-01", command: "bun run typecheck", scope: "general" as const },
    {
      id: "test-02",
      command: "bun test tests/unit/totals.test.ts tests/unit/invoice.test.ts",
      scope: "changed" as const,
    },
  ];
  return {
    ...run,
    plan: {
      ...run.plan,
      commands: commands.map((command) => ({ ...run.plan.commands[0]!, ...command })),
    },
    results: [
      { ...run.results[0]!, id: "test-01", command: commands[0]!.command, durationMs: 6_200 },
      {
        ...run.results[0]!,
        id: "test-02",
        command: commands[1]!.command,
        durationMs: 2_760,
        testSummary: { passed: 27, failed: 0, skipped: 1, source: "output" },
      },
    ],
    ...overrides,
  };
}

/** The checked list of a build that tests after its fixes, with every result in. */
export function changeTests(overrides: Partial<ChangeTestState> = {}): ChangeTestState {
  return {
    version: 1,
    status: "finished",
    headRef: TESTED_COMMIT,
    suiteFiles: 5_208,
    items: [
      {
        id: "t1",
        kind: "file",
        target: "tests/unit/totals.test.ts",
        addedBy: "build",
        reason: "Covers the new rounding rule.",
        status: "passed",
        durationMs: 1_840,
        attempts: 1,
        runId: "validation-1",
        commandId: "test-02",
      },
      {
        id: "t2",
        kind: "file",
        target: "tests/unit/invoice.test.ts",
        addedBy: "orkestrator",
        reason: "Uses src/totals.ts, which the change edits, and was not on the list.",
        status: "passed",
        durationMs: 920,
        attempts: 2,
        runId: "validation-1",
        commandId: "test-02",
        rerunReason: "src/totals.ts changed after it passed.",
      },
      {
        id: "t3",
        kind: "check",
        target: "bun run typecheck",
        addedBy: "build",
        reason: "Type check",
        status: "passed",
        durationMs: 6_200,
        attempts: 1,
        runId: "validation-1",
        commandId: "test-01",
      },
    ],
    notes: ["2 test files use the changed code directly."],
    notCovered: ["Browser tests cannot be traced from the code they use."],
    runs: [
      {
        runId: "validation-1",
        headRef: TESTED_COMMIT,
        startedAt: CREATED,
        completedAt: CREATED,
        items: 3,
      },
    ],
    attempts: 1,
    ...overrides,
  };
}

/** A build in the order Build, Review, Fix, Test, Verify, PR. */
export function testsLastBuild(overrides: Partial<BuildPipeline>): BuildPipeline {
  return build({ testOrder: "after-fixes", ...overrides });
}
