import { describe, expect, test } from "bun:test";
import {
  BRANCH_PUSH_SESSION_LABEL,
  clearPrPublication,
  isBranchPushSession,
  latestPrSession,
  pendingPrPublication,
  pipelineDeliverySummary,
  pipelineDeliveryTooLateNote,
  pipelineReachedPullRequestStage,
  BUILD_PIPELINE_AGENTS,
  BUILD_PIPELINE_VERSION,
  BUILD_STEP_KEYS,
  executionModeForSessionPhase,
  isActiveBuildPhase,
  isBuildPipeline,
  isCancelledBuildPipeline,
  isBuildStepConfigs,
  isStartBuildPipelineInput,
  isPipelineIndependentReviewLabel,
  pipelineIndependentReviewLabel,
  pipelineIndependentReviewSlot,
  pipelineReviewerConfigs,
  stepKeyForSessionPhase,
  usesReviewFanout,
  MAX_BUILD_PIPELINE_ITERATIONS,
  MAX_PIPELINE_USER_MESSAGES,
  MAX_PIPELINE_USER_MESSAGE_LENGTH,
  REVIEW_PACKAGE_SESSION_LABEL,
  isReviewPackagePreparationSession,
  reviewValidationStage,
  isVerificationVerdict,
  VERIFICATION_VERDICT_SCHEMA,
  taskSnapshotCriteria,
  verificationCriterionResults,
  type BuildPipeline,
  type BuildStepConfig,
  type BuildStepKey,
  type PipelineSessionPhase,
  MAX_PIPELINE_ROUND_REVIEW_REPORTS,
  MAX_PIPELINE_VALIDATION_HISTORY,
  MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH,
  isPipelineQualifiedAgent,
  unqualifiedPipelineAgent,
} from "./build-pipeline.js";
import type { StructuredReviewReport } from "./structured-review.js";
import {
  AGENT_INTERACTION_KINDS,
  AGENT_INTERACTION_LIMITS,
  AGENT_INTERACTION_PROVIDERS,
  AGENT_INTERACTION_SUMMARY_VERSION,
  agentInteractionPolicyAction,
  INTERACTIVE_AGENT_INTERACTION_POLICY,
  UNATTENDED_AGENT_INTERACTION_POLICY,
} from "./agent-interactions.js";

function snapshot(): BuildPipeline {
  return {
    id: "pipeline-1",
    taskId: "task-1",
    projectId: "project-1",
    environmentId: "environment-1",
    environmentType: "local",
    agentType: "codex",
    phase: "building",
    sessions: [],
    currentSessionIndex: -1,
    iteration: 0,
    maxIterations: 3,
    createdAt: "2026-07-29T00:00:00.000Z",
    taskTitle: "Task",
    taskSnapshot: {
      title: "Task",
      description: "",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    backendRevision: 1,
    controller: "backend",
  };
}

function interactionTranscriptEntry(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: "question-1",
    provider: "codex",
    kind: "question",
    phase: "build",
    requestedAt: 1,
    resolvedAt: 2,
    outcome: "auto-declined-headless",
    title: "Choose safely",
    body: "A choice was requested.",
    questions: [{ prompt: "Which option?", options: ["Safe"] }],
    ...overrides,
  };
}

function pendingInteractionResolution(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    journalId: "journal-1",
    sessionKey: "build-0",
    sessionId: "session-1",
    interactionId: "question-1",
    provider: "codex",
    kind: "question",
    phase: "build",
    requestedAt: 1,
    claimedAt: 2,
    action: "decline-and-continue",
    title: "Choose safely",
    body: "A choice was requested.",
    questions: [{ prompt: "Which option?", options: ["Safe"] }],
    ...overrides,
  };
}

function snapshotWithInteractions({
  pending,
  transcript,
}: {
  pending?: unknown;
  transcript?: unknown;
}): unknown {
  return {
    ...snapshot(),
    sessions: [
      {
        phase: "build",
        iteration: 0,
        sessionKey: "build-0",
        sdkSessionId: "session-1",
        status: "running",
        startedAt: "2026-07-29T00:00:00.000Z",
        label: "Build",
        ...(transcript === undefined ? {} : { interactionTranscript: transcript }),
      },
    ],
    currentSessionIndex: 0,
    ...(pending === undefined ? {} : { pendingInteractionResolution: pending }),
  };
}

describe("build pipeline protocol", () => {
  test("bounds the original prompt tab identity on an adopted Build", () => {
    const session = {
      phase: "build",
      iteration: 0,
      sessionKey: "build-0",
      sdkSessionId: "original-session",
      status: "idle",
      startedAt: "2026-11-09T01:00:00.000Z",
      label: "Build",
    };
    const withTab = (adoptedFromTabId: unknown) => ({
      ...snapshot(),
      sessions: [{ ...session, adoptedFromTabId }],
      currentSessionIndex: 0,
    });
    expect(isBuildPipeline(withTab("original-tab"))).toBe(true);
    const withDigest = (adoptedAttemptDigest: unknown) => ({
      ...withTab("original-tab"),
      sessions: [{ ...session, adoptedFromTabId: "original-tab", adoptedAttemptDigest }],
    });
    expect(isBuildPipeline(withDigest("a".repeat(64)))).toBe(true);
    for (const invalid of [null, "", "a".repeat(63), "z".repeat(64), 7]) {
      expect(isBuildPipeline(withDigest(invalid))).toBe(false);
    }
    expect(isBuildPipeline(withTab(undefined))).toBe(true);
    for (const invalid of [null, "", " ", "x".repeat(257), 7, {}]) {
      expect(isBuildPipeline(withTab(invalid))).toBe(false);
    }
  });
  test("validates durable skip intents and validation run markers", () => {
    for (const phase of ["build", "rework", "review", "address-findings", "verify"]) {
      expect(isBuildPipeline({ ...snapshot(), skipRequest: { phase } })).toBe(true);
    }
    for (const skipRequest of [
      null,
      {},
      "review",
      { phase: "pr" },
      { phase: "resolve-conflicts" },
      { phase: "building" },
      { phase: "review", extra: true },
    ]) {
      expect(isBuildPipeline({ ...snapshot(), skipRequest })).toBe(false);
    }
    expect(isBuildPipeline({ ...snapshot(), skippedValidationRunId: "run-1" })).toBe(true);
    for (const skippedValidationRunId of [null, "", 1, true, {}]) {
      expect(isBuildPipeline({ ...snapshot(), skippedValidationRunId })).toBe(false);
    }
  });

  test("completion identities remain optional for legacy snapshots and validate as revisions", () => {
    expect(isBuildPipeline(snapshot())).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), phase: "complete", completionRevision: 1 })).toBe(true);
    for (const completionRevision of [null, "1", -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(isBuildPipeline({ ...snapshot(), completionRevision })).toBe(false);
    }
  });

  test("accepts a backend-owned snapshot and exposes the current version", () => {
    expect(BUILD_PIPELINE_VERSION).toBe(2);
    expect(isBuildPipeline(snapshot())).toBe(true);
  });

  test("validates persisted session cache reads and review overlap", () => {
    const overlap = {
      version: 1,
      reviewers: 1,
      sourceFindings: 1,
      citedSourceFindings: 1,
      consolidatedFindings: 1,
      singleSourceFindings: 1,
      positions: [
        {
          position: 1,
          sourceFindings: 1,
          citedSourceFindings: 1,
          consolidatedFindings: 1,
          singleSourceFindings: 1,
          novelFindings: 1,
        },
      ],
    };
    const withSession = (fields: Record<string, unknown>) => ({
      ...snapshot(),
      sessions: [
        {
          phase: "review",
          iteration: 1,
          sessionKey: "review-1",
          sdkSessionId: "session-1",
          status: "idle",
          startedAt: snapshot().createdAt,
          label: "Consolidation",
          ...fields,
        },
      ],
      currentSessionIndex: 0,
    });
    expect(isBuildPipeline(withSession({}))).toBe(true);
    for (const cacheReadTokens of [0, 8_000, Number.MAX_SAFE_INTEGER]) {
      expect(isBuildPipeline(withSession({ cacheReadTokens, reviewOverlap: overlap }))).toBe(true);
    }
    for (const cacheReadTokens of [
      -1,
      0.5,
      Number.NaN,
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      "8",
      null,
    ]) {
      expect(isBuildPipeline(withSession({ cacheReadTokens }))).toBe(false);
    }
    for (const reviewOverlap of [
      null,
      {},
      { ...overlap, version: 2 },
      { ...overlap, sourceFindings: -1 },
      { ...overlap, reviewers: 2 },
      { ...overlap, title: "finding text" },
      { ...overlap, positions: [{ ...overlap.positions[0], novelFindings: 0.5 }] },
    ]) {
      expect(isBuildPipeline(withSession({ reviewOverlap }))).toBe(false);
    }
  });

  test("accepts interactive-request as a fail-closed workflow failure", () => {
    expect(
      isBuildPipeline({
        ...snapshot(),
        phase: "failed",
        failureContext: {
          phase: "building",
          kind: "interactive-request",
          sessionId: "session-1",
        },
      }),
    ).toBe(true);
  });

  test("validates persisted build-pipeline interaction authority", () => {
    const session = {
      phase: "build" as const,
      iteration: 0,
      sessionKey: "build-0",
      sdkSessionId: "session-1",
      status: "running" as const,
      startedAt: "2026-07-29T00:00:00.000Z",
      label: "Build",
    };
    const withSession = (override: Record<string, unknown>) => ({
      ...snapshot(),
      sessions: [{ ...session, ...override }],
      currentSessionIndex: 0,
    });

    // Snapshots written before interaction authority was persisted remain
    // readable, while new snapshots must carry the complete unattended pair.
    expect(isBuildPipeline(withSession({}))).toBe(true);
    expect(
      isBuildPipeline(
        withSession({
          origin: "build-pipeline",
          interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
          validationHeadAtStart: "1111111111111111111111111111111111111111",
          validationWorktreeStatusAtStart: "clean",
        }),
      ),
    ).toBe(true);
    expect(
      isBuildPipeline(
        withSession({
          origin: "build-pipeline",
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        withSession({
          interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        withSession({
          origin: "build-pipeline",
          interactionPolicy: INTERACTIVE_AGENT_INTERACTION_POLICY,
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        withSession({
          origin: "interactive-native",
          interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        withSession({
          origin: "build-pipeline",
          interactionPolicy: {
            ...UNATTENDED_AGENT_INTERACTION_POLICY,
            authorization: "await-user",
          },
        }),
      ),
    ).toBe(false);

    for (const invalid of ["", "not-a-commit", 1, null]) {
      expect(isBuildPipeline(withSession({ validationHeadAtStart: invalid }))).toBe(false);
    }
    for (const invalid of ["modified", "read-only", 1, null]) {
      expect(
        isBuildPipeline(
          withSession({
            validationWorktreeStatusAtStart: invalid,
          }),
        ),
      ).toBe(false);
    }
    expect(
      isBuildPipeline(
        withSession({
          validationWorktreeStatusAtStart: "clean",
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        withSession({
          validationHeadAtStart: "1111111111111111111111111111111111111111",
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        withSession({
          validationWorktreeStatusAtStart: "unknown",
        }),
      ),
    ).toBe(true);

    // A substituted default records what was configured and why.
    const modelSubstitution = {
      requestedModelId: "opencode/claude-sonnet-5",
      modelId: "opencode-go/gpt-5.6-luna",
      message: "claude-sonnet-5 isn't available with your OpenCode login; using GPT-5.6 Luna.",
    };
    expect(isBuildPipeline(withSession({ modelSubstitution }))).toBe(true);
    for (const invalid of [
      null,
      "opencode/claude-sonnet-5",
      { ...modelSubstitution, requestedModelId: "" },
      { ...modelSubstitution, modelId: undefined },
      { ...modelSubstitution, message: "x".repeat(2049) },
    ]) {
      expect(isBuildPipeline(withSession({ modelSubstitution: invalid }))).toBe(false);
    }

    // A fix turn's content fingerprint is a SHA-256 digest or nothing.
    expect(isBuildPipeline(withSession({ reworkWorktreeFingerprintAtStart: "a".repeat(64) }))).toBe(
      true,
    );
    for (const invalid of ["", "a".repeat(63), "z".repeat(64), 1, null]) {
      expect(isBuildPipeline(withSession({ reworkWorktreeFingerprintAtStart: invalid }))).toBe(
        false,
      );
    }

    // The baseline path set travels with the head it was observed at.
    expect(
      isBuildPipeline(
        withSession({
          validationHeadAtStart: "1111111111111111111111111111111111111111",
          validationWorktreeStatusAtStart: "dirty",
          validationUncommittedPathsAtStart: ["src/forgotten.ts"],
        }),
      ),
    ).toBe(true);
    expect(
      isBuildPipeline(
        withSession({
          validationHeadAtStart: "1111111111111111111111111111111111111111",
          validationWorktreeStatusAtStart: "clean",
          validationUncommittedPathsAtStart: [],
        }),
      ),
    ).toBe(true);
    for (const invalid of ["src/a.ts", [1], [null], {}]) {
      expect(
        isBuildPipeline(
          withSession({
            validationHeadAtStart: "1111111111111111111111111111111111111111",
            validationWorktreeStatusAtStart: "dirty",
            validationUncommittedPathsAtStart: invalid,
          }),
        ),
      ).toBe(false);
    }
    // Paths without an observation to anchor them are not a baseline at all.
    expect(
      isBuildPipeline(
        withSession({
          validationUncommittedPathsAtStart: [],
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        withSession({
          validationWorktreeStatusAtStart: "unknown",
          validationUncommittedPathsAtStart: [],
        }),
      ),
    ).toBe(false);
    // A snapshot written before the path list existed still loads, so an
    // in-flight pipeline is not stranded by the upgrade.
    expect(
      isBuildPipeline(
        withSession({
          validationHeadAtStart: "1111111111111111111111111111111111111111",
          validationWorktreeStatusAtStart: "dirty",
        }),
      ),
    ).toBe(true);
  });

  test("rejects a client-authored or malformed snapshot", () => {
    const { controller: _controller, ...clientAuthored } = snapshot();
    expect(isBuildPipeline(clientAuthored)).toBe(false);
    expect(isBuildPipeline({ ...snapshot(), currentSessionIndex: 0 })).toBe(false);
  });

  test("rejects every malformed top-level snapshot field", () => {
    const session = {
      phase: "build" as const,
      iteration: 0,
      sessionKey: "build-0",
      sdkSessionId: "session-1",
      status: "running" as const,
      startedAt: "2026-07-29T00:00:00.000Z",
      label: "Build",
    };
    const withSession: BuildPipeline = {
      ...snapshot(),
      sessions: [session],
      currentSessionIndex: 0,
    };
    const invalid: Array<[string, unknown]> = [
      ["non-record", null],
      ["array", []],
      ["controller", { ...snapshot(), controller: "client" }],
      ["id type", { ...snapshot(), id: 1 }],
      ["taskId type", { ...snapshot(), taskId: 1 }],
      ["projectId type", { ...snapshot(), projectId: 1 }],
      ["environmentId type", { ...snapshot(), environmentId: 1 }],
      ["environmentType", { ...snapshot(), environmentType: "remote" }],
      ["agentType", { ...snapshot(), agentType: "unknown" }],
      ["phase", { ...snapshot(), phase: "unknown" }],
      ["sessions type", { ...snapshot(), sessions: {} }],
      ["session item", { ...snapshot(), sessions: [{}] }],
      ["negative iteration", { ...snapshot(), iteration: -1 }],
      ["fractional iteration", { ...snapshot(), iteration: 0.5 }],
      ["fractional maxIterations", { ...snapshot(), maxIterations: 1.5 }],
      ["unsafe maxIterations", { ...snapshot(), maxIterations: Number.MAX_SAFE_INTEGER + 1 }],
      ["negative backendRevision", { ...snapshot(), backendRevision: -1 }],
      ["fractional backendRevision", { ...snapshot(), backendRevision: 0.5 }],
      ["taskTitle type", { ...snapshot(), taskTitle: 1 }],
      ["taskSnapshot", { ...snapshot(), taskSnapshot: {} }],
      ["verificationFeedback", { ...snapshot(), verificationFeedback: 1 }],
      ["structuredReview", { ...snapshot(), structuredReview: {} }],
      ["structuredReviewRequestId", { ...snapshot(), structuredReviewRequestId: "" }],
      ["pausedFromPhase", { ...snapshot(), pausedFromPhase: "paused" }],
      ["error", { ...snapshot(), error: 1 }],
      ["failureContext", { ...snapshot(), failureContext: {} }],
      ["reconnectAttempt", { ...snapshot(), reconnectAttempt: {} }],
      ["pendingPromptAttempt", { ...snapshot(), pendingPromptAttempt: {} }],
      ["activePromptContext", { ...snapshot(), activePromptContext: {} }],
      ["pendingUserMessages", { ...snapshot(), pendingUserMessages: {} }],
      ["stageRetryRequested", { ...snapshot(), stageRetryRequested: 1 }],
      ["reviewRetryRequested", { ...snapshot(), reviewRetryRequested: 1 }],
      ["source", { ...snapshot(), source: { type: "unknown" } }],
      ["featurePlanId", { ...snapshot(), featurePlanId: "" }],
      ["admissionKey", { ...snapshot(), admissionKey: "" }],
      ["sourceLinkedAt", { ...snapshot(), sourceLinkedAt: "invalid" }],
      ["completionCommentStatus", { ...snapshot(), completionCommentStatus: "unknown" }],
      ["completionCommentError", { ...snapshot(), completionCommentError: 1 }],
      ["completionCommentId", { ...snapshot(), completionCommentId: "" }],
      ["completionCommentPostedAt", { ...snapshot(), completionCommentPostedAt: "invalid" }],
      ["fractional currentSessionIndex", { ...snapshot(), currentSessionIndex: -0.5 }],
      ["negative index with sessions", { ...withSession, currentSessionIndex: -1 }],
      ["out-of-range index with sessions", { ...withSession, currentSessionIndex: 1 }],
    ];

    for (const [field, value] of invalid) {
      if (isBuildPipeline(value)) {
        throw new Error(`Accepted malformed snapshot field: ${field}`);
      }
    }
  });

  test("validates every persisted optional state branch", () => {
    const valid = {
      ...snapshot(),
      phase: "paused" as const,
      sessions: [
        {
          phase: "review" as const,
          iteration: 1,
          sessionKey: "review-1",
          sdkSessionId: "session-1",
          status: "running" as const,
          startedAt: "2026-07-29T00:01:00.000Z",
          label: "Review",
          messages: [],
          messageRevision: 2,
          structuredRequestId: "structured-1",
          origin: "build-pipeline" as const,
          interactionPolicy: UNATTENDED_AGENT_INTERACTION_POLICY,
          interactionSummary: {
            version: AGENT_INTERACTION_SUMMARY_VERSION,
            entries: [
              {
                provider: "codex" as const,
                kind: "question" as const,
                phase: "review",
                sessionId: "session-1",
                firstSeenAt: 1,
                lastResolvedAt: 2,
                outcome: "auto-declined" as const,
                count: 1,
              },
            ],
          },
          autoDeclineCount: 1,
          interactionTranscript: [
            {
              id: "question-1",
              provider: "codex" as const,
              kind: "question" as const,
              phase: "review" as const,
              requestedAt: 1,
              resolvedAt: 2,
              outcome: "auto-declined-headless" as const,
              title: "Choose safely",
              body: "A choice was requested.",
              questions: [{ prompt: "Which option?", options: ["Safe"] }],
            },
          ],
        },
      ],
      currentSessionIndex: 0,
      verificationResult: "fail" as const,
      verificationFeedback: "A test failed.",
      structuredReviewRequestId: "review-request",
      pausedFromPhase: "reviewing" as const,
      error: "Paused by user",
      failureContext: {
        phase: "reviewing" as const,
        kind: "prompt-dispatch" as const,
        sessionId: "session-1",
        prompt: "continue",
        useTaskImages: false,
        requestId: "request-1",
        structuredReview: true,
      },
      reconnectAttempt: {
        id: "reconnect-1",
        phase: "reviewing" as const,
        kind: "stage-transition" as const,
        startedAt: "2026-07-29T00:02:00.000Z",
      },
      pendingPromptAttempt: {
        id: "attempt-1",
        sessionId: "session-1",
        requestId: "request-1",
        phase: "reviewing" as const,
        prompt: "review",
        useTaskImages: false,
        structuredReview: true,
        startedAt: "2026-07-29T00:03:00.000Z",
        dispatchVersion: 1 as const,
        dispatchingAt: "2026-07-29T00:03:01.000Z",
      },
      activePromptContext: {
        phase: "reviewing" as const,
        kind: "prompt-dispatch" as const,
      },
      pendingInteractionResolution: {
        journalId: "journal-1",
        sessionKey: "review-1",
        sessionId: "session-1",
        interactionId: "question-1",
        provider: "codex" as const,
        kind: "question" as const,
        phase: "review" as const,
        requestedAt: 1,
        claimedAt: 1,
        action: "decline-and-continue" as const,
        title: "Choose safely",
        questions: [{ prompt: "Which option?", options: ["Safe"] }],
      },
      interactionSummary: {
        version: AGENT_INTERACTION_SUMMARY_VERSION,
        entries: [
          {
            provider: "codex" as const,
            kind: "question" as const,
            phase: "review",
            sessionId: "session-1",
            firstSeenAt: 1,
            lastResolvedAt: 2,
            outcome: "auto-declined" as const,
            count: 1,
          },
        ],
      },
      autoDeclineCount: 1,
      stallWarning: {
        sessionId: "session-1",
        detectedAt: "2026-07-29T00:03:30.000Z",
      },
      interactionRetryRequested: true,
      source: {
        type: "github" as const,
        repositoryOwner: "owner",
        repositoryName: "repository",
        issueNumber: 7,
        issueUrl: "https://example.test/issues/7",
        status: "open",
        updatedAt: "2026-07-29T00:04:00.000Z",
      },
      featurePlanId: "feature-1",
      sourceLinkedAt: "2026-07-29T00:05:00.000Z",
      completionCommentStatus: "posted" as const,
      completionCommentId: "comment-1",
      completionCommentPostedAt: "2026-07-29T00:06:00.000Z",
    };

    expect(isBuildPipeline(valid)).toBe(true);
    expect(
      isBuildPipeline({
        ...valid,
        pendingPromptAttempt: {
          ...valid.pendingPromptAttempt,
          dispatchVersion: undefined,
          dispatchingAt: undefined,
        },
      }),
    ).toBe(true);

    const invalidOverrides: Array<Record<string, unknown>> = [
      { createdAt: "yesterday" },
      { verificationResult: "maybe" },
      { structuredReviewRequestId: "" },
      { pausedFromPhase: "paused" },
      { failureContext: { phase: "building", kind: "unknown" } },
      { reconnectAttempt: { ...valid.reconnectAttempt, startedAt: "invalid" } },
      { pendingPromptAttempt: { ...valid.pendingPromptAttempt, requestId: "" } },
      { pendingPromptAttempt: { ...valid.pendingPromptAttempt, dispatchVersion: 2 } },
      { pendingPromptAttempt: { ...valid.pendingPromptAttempt, dispatchingAt: "invalid" } },
      {
        pendingInteractionResolution: {
          ...valid.pendingInteractionResolution,
          action: "approve",
        },
      },
      { interactionSummary: { version: 99, entries: [] } },
      { autoDeclineCount: -1 },
      { stallWarning: { sessionId: "session-1", detectedAt: "invalid" } },
      { interactionRetryRequested: "yes" },
      { source: { ...valid.source, issueNumber: 0 } },
      { featurePlanId: "" },
      { sourceLinkedAt: "invalid" },
      { completionCommentStatus: "unknown" },
      { completionCommentPostedAt: "invalid" },
      { sessions: [{ ...valid.sessions[0], messageRevision: -1 }] },
      { sessions: [{ ...valid.sessions[0], startedAt: "invalid" }] },
      { sessions: [{ ...valid.sessions[0], autoDeclineCount: -1 }] },
      {
        sessions: [
          {
            ...valid.sessions[0],
            interactionTranscript: [
              {
                ...valid.sessions[0].interactionTranscript[0],
                outcome: "answered",
              },
            ],
          },
        ],
      },
    ];
    for (const override of invalidOverrides) {
      expect(isBuildPipeline({ ...valid, ...override })).toBe(false);
    }
  });

  test("validates interaction totals on the session as well as the pipeline", () => {
    const session = {
      phase: "build" as const,
      iteration: 0,
      sessionKey: "build-0",
      sdkSessionId: "session-1",
      status: "running" as const,
      startedAt: "2026-07-29T00:00:00.000Z",
      label: "Build",
    };
    const withSession = (overrides: Record<string, unknown>) => ({
      ...snapshot(),
      sessions: [{ ...session, ...overrides }],
      currentSessionIndex: 0,
    });
    const summaryEntry = {
      provider: "codex" as const,
      kind: "question" as const,
      phase: "build",
      sessionId: "session-1",
      firstSeenAt: 1,
      lastResolvedAt: 2,
      outcome: "auto-declined" as const,
      count: 1,
    };
    const interactionSummary = {
      version: AGENT_INTERACTION_SUMMARY_VERSION,
      entries: [summaryEntry],
    };

    expect(isBuildPipeline(withSession({ interactionSummary, autoDeclineCount: 1 }))).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), interactionSummary, autoDeclineCount: 1 })).toBe(true);

    // The per-session copy drives the stage badges. It is validated by the same
    // guard as the pipeline-level total, and a malformed one has to fail the
    // whole snapshot rather than reaching the renderer unchecked.
    for (const invalid of [
      { version: 99, entries: [] },
      {
        version: AGENT_INTERACTION_SUMMARY_VERSION,
        entries: [{ ...summaryEntry, count: 0 }],
      },
      {
        version: AGENT_INTERACTION_SUMMARY_VERSION,
        entries: [{ ...summaryEntry, outcome: "shrugged" }],
      },
      { version: AGENT_INTERACTION_SUMMARY_VERSION, entries: {} },
      "summary",
    ]) {
      expect(isBuildPipeline(withSession({ interactionSummary: invalid }))).toBe(false);
      expect(isBuildPipeline({ ...snapshot(), interactionSummary: invalid })).toBe(false);
    }

    // 1.5 declines never happened: a bare `>= 0` check would let it through and
    // the badge would render a fractional count.
    for (const autoDeclineCount of [1.5, -1, "1", null, Number.NaN]) {
      expect(isBuildPipeline(withSession({ autoDeclineCount }))).toBe(false);
      expect(isBuildPipeline({ ...snapshot(), autoDeclineCount })).toBe(false);
    }
  });

  test("rejects a transcript that is not an array of well-formed entries", () => {
    for (const transcript of ["not-an-array", {}, 7, null]) {
      expect(isBuildPipeline(snapshotWithInteractions({ transcript }))).toBe(false);
    }
    // The id is the recording's idempotency key, so a blank one would let the
    // same interaction be appended on every supervisor pass.
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          transcript: [interactionTranscriptEntry({ id: "" })],
        }),
      ),
    ).toBe(false);

    for (const questions of [
      [{ prompt: "Which option?" }],
      [{ prompt: "Which option?", options: "Safe" }],
      [{ prompt: "Which option?", options: null }],
      ["Which option?"],
      [null],
    ]) {
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            transcript: [interactionTranscriptEntry({ questions })],
          }),
        ),
      ).toBe(false);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ questions }),
          }),
        ),
      ).toBe(false);
    }
    // An empty option list is not malformed: an approval has no options at all.
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          transcript: [
            interactionTranscriptEntry({
              questions: [{ prompt: "Which option?", options: [] }],
            }),
          ],
        }),
      ),
    ).toBe(true);
  });

  test("rejects a stall warning that names no session or no moment", () => {
    const detectedAt = "2026-07-29T00:03:30.000Z";
    expect(
      isBuildPipeline({
        ...snapshot(),
        stallWarning: {
          sessionId: "session-1",
          detectedAt,
        },
      }),
    ).toBe(true);

    // The warning is rendered against a session and aged from its timestamp;
    // either one missing leaves a badge the user cannot act on.
    for (const stallWarning of [
      {},
      { detectedAt },
      { sessionId: "", detectedAt },
      { sessionId: "session-1" },
      { sessionId: "session-1", detectedAt: "" },
      { sessionId: 1, detectedAt },
      "x",
      [],
      null,
    ]) {
      expect(isBuildPipeline({ ...snapshot(), stallWarning })).toBe(false);
    }
  });

  test("rejects a transcript whose per-field-legal question text overflows the budget", () => {
    // Every field here is individually within its maximum, yet the aggregate
    // would serialize to well over a hundred megabytes. The weight is in the
    // nested question and option text rather than the entry titles, which is
    // the part of the lower bound that has to walk into `questions` before
    // anything is serialized.
    const maxText = "x".repeat(AGENT_INTERACTION_LIMITS.maxTextLength);
    const transcript = Array.from({ length: 16 }, (_, index) =>
      interactionTranscriptEntry({
        id: `question-${index}`,
        body: undefined,
        questions: Array.from({ length: AGENT_INTERACTION_LIMITS.maxQuestionsPerRequest }, () => ({
          prompt: maxText,
          options: Array.from(
            { length: AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion },
            () => maxText,
          ),
        })),
      }),
    );

    expect(isBuildPipeline(snapshotWithInteractions({ transcript }))).toBe(false);
    // A single entry already overflows on its own, so the sum cannot be an
    // artefact of the entry count.
    expect(isBuildPipeline(snapshotWithInteractions({ transcript: [transcript[0]] }))).toBe(false);
  });

  test("binds every unattended interaction kind to its fail-closed action", () => {
    const inputKinds = [
      "question",
      "mcp-form",
      "mcp-url",
      "elicitation",
      "terminal-selection",
    ] as const;
    const authorizationKinds = [
      "plan-approval",
      "command-approval",
      "file-approval",
      "permission",
    ] as const;

    // The policy table is what decides behaviour, so pin it directly rather
    // than through the persistence validator.
    for (const kind of inputKinds) {
      expect(agentInteractionPolicyAction(UNATTENDED_AGENT_INTERACTION_POLICY, kind)).toBe(
        "decline-and-continue",
      );
    }
    for (const kind of authorizationKinds) {
      expect(agentInteractionPolicyAction(UNATTENDED_AGENT_INTERACTION_POLICY, kind)).toBe(
        "deny-and-fail",
      );
    }
  });

  test("accepts a persisted interaction record regardless of the current policy", () => {
    // A snapshot records what already happened. Cross-checking it against the
    // live policy table would make a later reclassification (say, promoting
    // `mcp-url` to an authorization) retroactively invalidate every pipeline
    // that had auto-declined one — which the supervisor skips and the renderer
    // deletes. Both actions and every kind must therefore still parse.
    for (const kind of AGENT_INTERACTION_KINDS) {
      for (const action of ["decline-and-continue", "deny-and-fail"] as const) {
        expect(
          isBuildPipeline(
            snapshotWithInteractions({
              pending: pendingInteractionResolution({ kind, action }),
            }),
          ),
        ).toBe(true);
      }
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            transcript: [interactionTranscriptEntry({ kind })],
          }),
        ),
      ).toBe(true);
    }

    // The action vocabulary itself is still closed.
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({ action: "answer-and-continue" }),
        }),
      ),
    ).toBe(false);
    // And a transcript entry still only ever describes a successful decline.
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          transcript: [interactionTranscriptEntry({ outcome: "denied" })],
        }),
      ),
    ).toBe(false);
  });

  test("derives the accepted providers and kinds from the protocol vocabularies", () => {
    for (const provider of AGENT_INTERACTION_PROVIDERS) {
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ provider }),
            transcript: [interactionTranscriptEntry({ provider })],
          }),
        ),
      ).toBe(true);
    }
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({ provider: "gemini" }),
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({ kind: "shell-approval" }),
        }),
      ),
    ).toBe(false);
  });

  test("enforces identifier and presentation text boundaries", () => {
    const maxId = "i".repeat(AGENT_INTERACTION_LIMITS.maxIdLength);
    const oversizedId = `${maxId}i`;
    for (const field of ["journalId", "sessionKey", "sessionId", "interactionId"]) {
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ [field]: maxId }),
          }),
        ),
      ).toBe(true);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ [field]: oversizedId }),
          }),
        ),
      ).toBe(false);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ [field]: "" }),
          }),
        ),
      ).toBe(false);
    }
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          transcript: [interactionTranscriptEntry({ id: maxId })],
        }),
      ),
    ).toBe(true);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          transcript: [interactionTranscriptEntry({ id: oversizedId })],
        }),
      ),
    ).toBe(false);

    const maxText = "t".repeat(AGENT_INTERACTION_LIMITS.maxTextLength);
    const oversizedText = `${maxText}t`;
    for (const [field, valid, invalid] of [
      ["title", maxText, oversizedText],
      ["body", maxText, oversizedText],
    ]) {
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ [field]: valid }),
          }),
        ),
      ).toBe(true);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ [field]: invalid }),
          }),
        ),
      ).toBe(false);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ [field]: "" }),
          }),
        ),
      ).toBe(false);
    }
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            questions: [{ prompt: maxText, options: [maxText] }],
          }),
        }),
      ),
    ).toBe(true);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            questions: [{ prompt: oversizedText, options: ["Safe"] }],
          }),
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            questions: [{ prompt: "Which?", options: [oversizedText] }],
          }),
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            questions: [{ prompt: "", options: ["Safe"] }],
          }),
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            questions: [{ prompt: "Which?", options: [""] }],
          }),
        }),
      ),
    ).toBe(false);
  });

  test("enforces interaction collection bounds and nested record shapes", () => {
    const question = { prompt: "Which option?", options: ["Safe"] };
    const maxQuestions = Array.from(
      { length: AGENT_INTERACTION_LIMITS.maxQuestionsPerRequest },
      () => question,
    );
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({ questions: maxQuestions }),
        }),
      ),
    ).toBe(true);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({ questions: [...maxQuestions, question] }),
        }),
      ),
    ).toBe(false);

    const maxOptions = Array.from(
      { length: AGENT_INTERACTION_LIMITS.maxOptionsPerQuestion },
      (_, index) => `option-${index}`,
    );
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            questions: [{ prompt: "Which option?", options: maxOptions }],
          }),
        }),
      ),
    ).toBe(true);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            questions: [
              {
                prompt: "Which option?",
                options: [...maxOptions, "one-too-many"],
              },
            ],
          }),
        }),
      ),
    ).toBe(false);

    const maxTranscript = Array.from(
      { length: AGENT_INTERACTION_LIMITS.maxWorkflowSummaries },
      (_, index) => interactionTranscriptEntry({ id: `question-${index}` }),
    );
    expect(isBuildPipeline(snapshotWithInteractions({ transcript: maxTranscript }))).toBe(true);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          transcript: [...maxTranscript, interactionTranscriptEntry({ id: "overflow" })],
        }),
      ),
    ).toBe(false);

    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: { ...pendingInteractionResolution(), unexpected: true },
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            questions: [{ ...question, unexpected: true }],
          }),
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          transcript: [{ ...interactionTranscriptEntry(), unexpected: true }],
        }),
      ),
    ).toBe(false);
  });

  test("rejects unknown interaction presentation enums", () => {
    for (const [field, value] of [
      ["provider", "gemini"],
      ["kind", "custom-approval"],
      ["phase", "deploy"],
    ]) {
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ [field]: value }),
          }),
        ),
      ).toBe(false);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            transcript: [interactionTranscriptEntry({ [field]: value })],
          }),
        ),
      ).toBe(false);
    }
  });

  test("accepts only renderable, ordered interaction epochs", () => {
    const maxRenderableEpoch = 8.64e15;
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({
            requestedAt: maxRenderableEpoch,
            claimedAt: maxRenderableEpoch,
          }),
          transcript: [
            interactionTranscriptEntry({
              requestedAt: maxRenderableEpoch,
              resolvedAt: maxRenderableEpoch,
            }),
          ],
        }),
      ),
    ).toBe(true);

    for (const value of [-1, 1.5, maxRenderableEpoch + 1]) {
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ requestedAt: value, claimedAt: value }),
          }),
        ),
      ).toBe(false);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            pending: pendingInteractionResolution({ claimedAt: value }),
          }),
        ),
      ).toBe(false);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            transcript: [
              interactionTranscriptEntry({
                requestedAt: value,
                resolvedAt: value,
              }),
            ],
          }),
        ),
      ).toBe(false);
      expect(
        isBuildPipeline(
          snapshotWithInteractions({
            transcript: [interactionTranscriptEntry({ resolvedAt: value })],
          }),
        ),
      ).toBe(false);
    }
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          pending: pendingInteractionResolution({ requestedAt: 2, claimedAt: 1 }),
        }),
      ),
    ).toBe(false);
    expect(
      isBuildPipeline(
        snapshotWithInteractions({
          transcript: [interactionTranscriptEntry({ requestedAt: 2, resolvedAt: 1 })],
        }),
      ),
    ).toBe(false);
  });

  test("rejects aggregate interaction payloads above the serialized byte limit", () => {
    const maxText = "x".repeat(AGENT_INTERACTION_LIMITS.maxTextLength);
    const oversizedPending = pendingInteractionResolution({
      questions: Array.from({ length: AGENT_INTERACTION_LIMITS.maxQuestionsPerRequest }, () => ({
        prompt: maxText,
        options: [],
      })),
    });
    expect(new TextEncoder().encode(JSON.stringify(oversizedPending)).byteLength).toBeGreaterThan(
      AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes,
    );
    expect(isBuildPipeline(snapshotWithInteractions({ pending: oversizedPending }))).toBe(false);

    const oversizedTranscript = Array.from({ length: 17 }, (_, index) =>
      interactionTranscriptEntry({
        id: `question-${index}`,
        title: maxText,
        body: undefined,
        questions: [],
      }),
    );
    expect(
      new TextEncoder().encode(JSON.stringify(oversizedTranscript)).byteLength,
    ).toBeGreaterThan(AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes);
    expect(isBuildPipeline(snapshotWithInteractions({ transcript: oversizedTranscript }))).toBe(
      false,
    );
  });

  test("validates every source variant", () => {
    const base = snapshot();
    expect(
      isBuildPipeline({
        ...base,
        source: { type: "kanban", taskId: "task-1" },
      }),
    ).toBe(true);
    expect(
      isBuildPipeline({
        ...base,
        source: {
          type: "linear",
          issueId: "linear-id",
          issueIdentifier: "ENG-1",
          issueUrl: "https://example.test/ENG-1",
          status: "Started",
          teamKey: "ENG",
          updatedAt: "2026-07-29T00:00:00.000Z",
        },
      }),
    ).toBe(true);
    expect(
      isBuildPipeline({
        ...base,
        source: { type: "linear", issueId: "", issueIdentifier: "ENG-1" },
      }),
    ).toBe(false);
    expect(
      isBuildPipeline({
        ...base,
        source: { type: "kanban", taskId: "" },
      }),
    ).toBe(false);
  });

  test("accepts per-step configuration and rejects keys no step reads", () => {
    const base = snapshot();
    const steps = {
      build: { agent: "claude", model: "claude-a", reasoningEffort: "high" },
      review: { agent: "codex" },
      "address-findings": { agent: "opencode", model: "provider/model" },
    };
    expect(isBuildPipeline({ ...base, steps })).toBe(true);
    expect(
      isBuildPipeline({
        ...base,
        sessions: [
          {
            phase: "review",
            agent: "codex",
            iteration: 0,
            sessionKey: "key",
            sdkSessionId: "session",
            status: "running",
            startedAt: base.createdAt,
            label: "Review Session",
          },
        ],
        currentSessionIndex: 0,
      }),
    ).toBe(true);

    expect(isBuildStepConfigs(steps)).toBe(true);
    expect(isBuildStepConfigs({ build: { agent: "codex", fastMode: true } })).toBe(true);
    expect(isBuildStepConfigs({ build: { agent: "codex", fastMode: false } })).toBe(true);
    expect(isBuildStepConfigs({ build: { agent: "codex", fastMode: "fast" } })).toBe(false);
    expect(isBuildStepConfigs({ "resolve-conflicts": { agent: "codex" } })).toBe(true);
    // The fix stage follows the build step, so a key for it would never be read.
    expect(isBuildStepConfigs({ fix: { agent: "claude" } })).toBe(false);
    expect(isBuildStepConfigs({ build: { agent: "gemini" } })).toBe(false);
    expect(isBuildStepConfigs({ build: { agent: "claude", model: "" } })).toBe(false);
    expect(isBuildPipeline({ ...base, steps: { verify: {} } })).toBe(false);
    expect(
      isBuildPipeline({
        ...base,
        sessions: [
          {
            phase: "build",
            agent: "gemini",
            iteration: 0,
            sessionKey: "key",
            sdkSessionId: "session",
            status: "running",
            startedAt: base.createdAt,
            label: "Build Session",
          },
        ],
        currentSessionIndex: 0,
      }),
    ).toBe(false);
  });

  test("rejects a step map that is not a record of steps at all", () => {
    // `Object.entries` is happy with a string or a number and returns nothing
    // for them, so without the record guard every one of these would read as an
    // empty — and therefore valid — configuration.
    for (const value of [null, undefined, [], "x", 123, true, () => undefined]) {
      expect(isBuildStepConfigs(value)).toBe(false);
    }
    expect(isBuildStepConfigs({})).toBe(true);
  });

  test("accepts an explicitly unset step but not a null one", () => {
    // A launcher that clears a step leaves the key behind with `undefined`,
    // which survives a structured clone but not JSON; both must round-trip.
    expect(isBuildStepConfigs({ build: undefined })).toBe(true);
    expect(isBuildStepConfigs({ build: undefined, review: { agent: "codex" } })).toBe(true);
    // `null` is not "unset": it would reach the launcher as a configured step
    // and be dereferenced for its agent.
    expect(isBuildStepConfigs({ build: null })).toBe(false);
  });

  test("rejects a step whose harness, model or effort is unusable", () => {
    const invalid: unknown[] = [
      { build: {} },
      { build: { model: "claude-a" } },
      { build: { agent: "gemini" } },
      { build: { agent: null } },
      { build: { agent: 1 } },
      // A blank string is not "unset": it would be sent to the provider as the
      // model or effort to run under.
      { build: { agent: "claude", model: "" } },
      { build: { agent: "claude", reasoningEffort: "" } },
      { build: { agent: "claude", model: 123 } },
      { build: { agent: "claude", reasoningEffort: 123 } },
      { build: { agent: "claude", model: ["claude-a"] } },
      { build: [] },
      { build: "claude" },
    ];
    for (const value of invalid) {
      expect(isBuildStepConfigs(value)).toBe(false);
    }
    expect(
      isBuildStepConfigs({
        build: { agent: "claude", model: "claude-a", reasoningEffort: "high" },
      }),
    ).toBe(true);
    expect(isBuildStepConfigs({ build: { agent: "claude" } })).toBe(true);
  });

  test("rejects a prototype-polluting key from a parsed snapshot", () => {
    // JSON.parse makes `__proto__` an own enumerable key, so `Object.entries`
    // sees it. It is not a step, and carrying it through would put a key on the
    // record that nothing reads and every consumer inherits.
    const parsed = JSON.parse('{"__proto__":{"agent":"claude"}}') as unknown;
    expect(Object.keys(parsed as object)).toEqual(["__proto__"]);
    expect(isBuildStepConfigs(parsed)).toBe(false);
    expect(isBuildPipeline({ ...snapshot(), steps: parsed })).toBe(false);
    expect(isBuildStepConfigs(JSON.parse('{"constructor":{"agent":"claude"}}'))).toBe(false);
  });

  test("rejects a snapshot or a start request whose step map is malformed", () => {
    const base = snapshot();
    const input = {
      taskId: base.taskId,
      projectId: base.projectId,
      taskTitle: base.taskTitle,
      taskSnapshot: base.taskSnapshot,
      environmentType: base.environmentType,
      agentType: base.agentType,
    };
    for (const steps of [
      null,
      [],
      "build",
      7,
      { build: null },
      { build: { agent: "claude", reasoningEffort: "" } },
      { fix: { agent: "claude" } },
    ]) {
      expect(isBuildPipeline({ ...base, steps })).toBe(false);
      expect(isStartBuildPipelineInput({ ...input, steps })).toBe(false);
    }
    // Absent is not malformed: every step falls back to the repository default.
    expect(isBuildPipeline({ ...base, steps: undefined })).toBe(true);
    expect(isStartBuildPipelineInput({ ...input, steps: undefined })).toBe(true);
  });

  test("carries a reviewer panel only when it names more than one reviewer", () => {
    const base = snapshot();
    const input = {
      taskId: base.taskId,
      projectId: base.projectId,
      taskTitle: base.taskTitle,
      taskSnapshot: base.taskSnapshot,
      environmentType: base.environmentType,
      agentType: base.agentType,
    };
    const reviewers: BuildStepConfig[] = [
      { agent: "claude", model: "opus" },
      { agent: "codex", model: "gpt-5.6", reasoningEffort: "high" },
    ];
    expect(isStartBuildPipelineInput({ ...input, reviewers })).toBe(true);
    expect(isBuildPipeline({ ...base, reviewers })).toBe(true);
    // A pipeline started before fan-out existed has none, and reads its single
    // reviewer out of `steps.review` instead.
    expect(pipelineReviewerConfigs({ ...base, reviewers: undefined })).toEqual([
      { agent: base.agentType },
    ]);
    expect(usesReviewFanout({ ...base, reviewers })).toBe(true);
    expect(usesReviewFanout({ ...base, reviewers: undefined })).toBe(false);
    expect(pipelineIndependentReviewLabel(0)).toBe("Review 1");
    expect(pipelineIndependentReviewLabel(1)).toBe("Review 2");
    expect(pipelineIndependentReviewSlot("Review 1")).toBe(0);
    expect(pipelineIndependentReviewSlot("Review 2")).toBe(1);
    expect(pipelineIndependentReviewSlot("Review Session")).toBeNull();
    expect(pipelineIndependentReviewSlot("Package Preparation Session")).toBeNull();
    expect(isPipelineIndependentReviewLabel("Review 32")).toBe(true);
    expect(isPipelineIndependentReviewLabel("Review Session")).toBe(false);
    for (const malformed of [null, [], "claude", [{ agent: "gemini", model: "x" }]]) {
      expect(isStartBuildPipelineInput({ ...input, reviewers: malformed })).toBe(false);
      expect(isBuildPipeline({ ...base, reviewers: malformed })).toBe(false);
    }
  });

  test("validates the environment options a launcher forwards to provisioning", () => {
    const base = snapshot();
    const input = {
      taskId: base.taskId,
      projectId: base.projectId,
      taskTitle: base.taskTitle,
      taskSnapshot: base.taskSnapshot,
      environmentType: base.environmentType,
      agentType: base.agentType,
    };
    const environmentOptions = {
      name: "feature-dark-mode",
      networkAccessMode: "restricted",
      portMappings: [{ containerPort: 5173, hostPort: 5173, protocol: "tcp" }],
    };
    expect(isStartBuildPipelineInput({ ...input, environmentOptions })).toBe(true);
    expect(isBuildPipeline({ ...base, environmentOptions })).toBe(true);
    for (const malformed of [
      { networkAccessMode: "open" },
      { portMappings: [{ containerPort: 70000, hostPort: 1, protocol: "tcp" }] },
      { portMappings: [{ containerPort: 1, hostPort: 1, protocol: "sctp" }] },
      { unexpected: true },
    ]) {
      expect(isStartBuildPipelineInput({ ...input, environmentOptions: malformed })).toBe(false);
    }
  });

  test("records the harness a session ran on, and only a known one", () => {
    const base = snapshot();
    const withAgent = (agent: unknown) => ({
      ...base,
      sessions: [
        {
          phase: "review",
          ...(agent === undefined ? {} : { agent }),
          iteration: 0,
          sessionKey: "review-key",
          sdkSessionId: "review-session",
          status: "idle",
          startedAt: base.createdAt,
          label: "Review Session",
        },
      ],
      currentSessionIndex: 0,
    });

    for (const agent of BUILD_PIPELINE_AGENTS) {
      expect(isBuildPipeline(withAgent(agent))).toBe(true);
    }
    // Absent on every snapshot written before per-step harnesses existed; those
    // fall back to `agentType` rather than failing to load at all.
    expect(isBuildPipeline(withAgent(undefined))).toBe(true);
    for (const agent of ["gemini", "", null, 1, ["codex"]]) {
      expect(isBuildPipeline(withAgent(agent))).toBe(false);
    }
  });

  test("maps every phase to its own step, except Rework and package preparation", () => {
    expect(stepKeyForSessionPhase("build")).toBe("build");
    expect(stepKeyForSessionPhase("review")).toBe("review");
    expect(stepKeyForSessionPhase("address-findings")).toBe("address-findings");
    expect(stepKeyForSessionPhase("verify")).toBe("verify");
    expect(stepKeyForSessionPhase("pr")).toBe("pr");
    expect(stepKeyForSessionPhase("resolve-conflicts")).toBe("resolve-conflicts");
    // Rework has no launcher control of its own; it is build work.
    expect(stepKeyForSessionPhase("rework")).toBe("build");
    // Package preparation without its own step runs under Address Findings.
    expect(stepKeyForSessionPhase("package-preparation")).toBe("address-findings");
  });

  test("maps every member of the phase union to a configurable step", () => {
    // A `Record` over the union, not a hand-picked list: adding a phase makes
    // this fail to compile rather than silently leaving it unasserted, which is
    // how a phase would end up resolving its harness from a step nobody
    // configures.
    const expected: Record<PipelineSessionPhase, BuildStepKey> = {
      build: "build",
      review: "review",
      "address-findings": "address-findings",
      verify: "verify",
      rework: "build",
      "package-preparation": "address-findings",
      pr: "pr",
      "resolve-conflicts": "resolve-conflicts",
    };
    const phases = Object.keys(expected) as PipelineSessionPhase[];

    for (const phase of phases) {
      const step = stepKeyForSessionPhase(phase);
      expect(step).toBe(expected[phase]);
      // A step key the launcher never writes could never be read back.
      expect(BUILD_STEP_KEYS).toContain(step);
    }
    // Every configurable step is reachable from some phase, so no launcher
    // control can be configured and then never consulted.
    expect(new Set(phases.map(stepKeyForSessionPhase))).toEqual(new Set(BUILD_STEP_KEYS));
  });

  test("publishes the configurable step keys in launcher order, immutably", () => {
    expect([...BUILD_STEP_KEYS]).toEqual([
      "build",
      "review",
      "address-findings",
      "verify",
      "pr",
      "resolve-conflicts",
    ]);
    // The guard tests membership against this list, and the launcher renders it
    // in order; a consumer mutating it would change both at once.
    expect(Object.isFrozen(BUILD_STEP_KEYS)).toBe(true);
    expect(() => {
      (BUILD_STEP_KEYS as BuildStepKey[]).push("rework" as BuildStepKey);
    }).toThrow();
    expect(BUILD_STEP_KEYS).toHaveLength(6);
  });

  test("classifies only nonterminal, nonpaused phases as active", () => {
    expect(isActiveBuildPhase("building")).toBe(true);
    expect(isActiveBuildPhase("paused")).toBe(false);
    expect(isActiveBuildPhase("complete")).toBe(false);
    expect(isActiveBuildPhase("failed")).toBe(false);
  });

  test("tells a cancel from a failure, both of which end in failed", () => {
    expect(isCancelledBuildPipeline({ phase: "failed", error: "Build cancelled" })).toBe(true);
    expect(
      isCancelledBuildPipeline({
        phase: "failed",
        error: "Build cancelled, but stopping every agent could not be confirmed: offline",
      }),
    ).toBe(true);
    expect(isCancelledBuildPipeline({ phase: "failed", error: "Build stage failed" })).toBe(false);
    expect(isCancelledBuildPipeline({ phase: "failed" })).toBe(false);
    expect(isCancelledBuildPipeline({ phase: "paused", error: "Build cancelled" })).toBe(false);
    expect(
      isCancelledBuildPipeline({
        phase: "failed",
        error: "Build cancelled",
        failureContext: { phase: "building", kind: "prompt-dispatch" },
      }),
    ).toBe(true);
  });

  test("validates bounded start requests at the gateway boundary", () => {
    const pipeline = snapshot();
    const input = {
      taskId: pipeline.taskId,
      projectId: pipeline.projectId,
      taskTitle: pipeline.taskTitle,
      taskSnapshot: pipeline.taskSnapshot,
      environmentType: pipeline.environmentType,
      agentType: pipeline.agentType,
      maxIterations: 3,
    };
    expect(isStartBuildPipelineInput(input)).toBe(true);
    expect(
      isStartBuildPipelineInput({
        ...input,
        steps: { build: { agent: "claude", model: "claude-a" } },
      }),
    ).toBe(true);
    expect(
      isStartBuildPipelineInput({
        ...input,
        steps: { build: { agent: "claude" }, deploy: { agent: "codex" } },
      }),
    ).toBe(false);
    expect(isStartBuildPipelineInput({ ...input, maxIterations: 11 })).toBe(false);
    expect(
      isStartBuildPipelineInput({
        ...input,
        taskSnapshot: { ...input.taskSnapshot, images: [{ filename: 7, data: "" }] },
      }),
    ).toBe(false);
  });

  test("rejects malformed start request identifiers, enums, sources, and limits", () => {
    const base = {
      taskId: "task-1",
      projectId: "project-1",
      taskTitle: "Task",
      taskSnapshot: snapshot().taskSnapshot,
      environmentType: "local",
      agentType: "codex",
    };
    const invalid: unknown[] = [
      null,
      { ...base, taskId: "" },
      { ...base, projectId: "" },
      { ...base, taskTitle: "" },
      { ...base, environmentType: "remote" },
      { ...base, agentType: "unknown" },
      { ...base, existingEnvironmentId: "" },
      { ...base, featurePlanId: "" },
      { ...base, namingPrompt: 1 },
      { ...base, maxIterations: 0 },
      { ...base, maxIterations: 1.5 },
      { ...base, source: { type: "kanban", taskId: "" } },
      {
        ...base,
        source: {
          type: "github",
          repositoryOwner: "owner",
          repositoryName: "repo",
          issueNumber: -1,
          issueUrl: "url",
          status: "open",
        },
      },
      {
        ...base,
        taskSnapshot: {
          ...base.taskSnapshot,
          comments: [{ text: 4 }],
        },
      },
    ];
    for (const value of invalid) {
      expect(isStartBuildPipelineInput(value)).toBe(false);
    }
  });

  test("accepts and bounds the queued user message list", () => {
    const message = {
      id: "message-1",
      text: "also update the README",
      createdAt: "2026-07-29T00:00:00.000Z",
    };
    expect(isBuildPipeline({ ...snapshot(), pendingUserMessages: [] })).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), pendingUserMessages: [message] })).toBe(true);

    const invalid = [
      // Over the queue bound: a client that ignored sendMessage's limit, or a
      // hand-edited file, must not be able to grow this without bound.
      Array.from({ length: MAX_PIPELINE_USER_MESSAGES + 1 }, (_unused, index) => ({
        ...message,
        id: `message-${index}`,
      })),
      [{ ...message, text: "" }],
      [{ ...message, text: "x".repeat(MAX_PIPELINE_USER_MESSAGE_LENGTH + 1) }],
      [{ ...message, id: "" }],
      [{ ...message, createdAt: "not-a-date" }],
      [{ id: "message-1", text: "hello" }],
      "not-an-array",
    ];
    for (const pendingUserMessages of invalid) {
      expect(isBuildPipeline({ ...snapshot(), pendingUserMessages })).toBe(false);
    }
  });

  test("validates and bounds retained steering attempts", () => {
    const attempt = {
      id: "m",
      text: "check this",
      createdAt: "2026-07-29T00:00:00.000Z",
      requestId: "r",
    };
    expect(isBuildPipeline({ ...snapshot(), pendingUserSteers: [attempt] })).toBe(true);
    for (const waiting of [{ sessionId: "s" }, { sessionId: "s", runId: "run", checks: 2 }]) {
      const unread = { ...attempt, waiting };
      expect(isBuildPipeline({ ...snapshot(), pendingUserSteers: [unread] })).toBe(true);
    }
    for (const invalid of [
      "bad",
      [{ ...attempt, requestId: "" }],
      [{ ...attempt, requestId: undefined }],
      [{ ...attempt, text: "" }],
      [{ ...attempt, waiting: true }],
      [{ ...attempt, waiting: { sessionId: "" } }],
      [{ ...attempt, waiting: { sessionId: "s", runId: 1 } }],
      [{ ...attempt, waiting: { sessionId: "s", checks: -1 } }],
      Array.from({ length: MAX_PIPELINE_USER_MESSAGES + 1 }, () => attempt),
    ]) {
      expect(isBuildPipeline({ ...snapshot(), pendingUserSteers: invalid })).toBe(false);
    }
  });

  test("validates the review-retry request flag", () => {
    expect(isBuildPipeline({ ...snapshot(), reviewRetryRequested: true })).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), reviewRetryRequested: false })).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), reviewRetryRequested: "yes" })).toBe(false);
  });

  test("validates the failed-stage retry request flag", () => {
    expect(isBuildPipeline({ ...snapshot(), stageRetryRequested: true })).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), stageRetryRequested: false })).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), stageRetryRequested: "yes" })).toBe(false);
  });

  test("validates the session fields the supervisor derives deadlines from", () => {
    const session = {
      phase: "review" as const,
      iteration: 0,
      sessionKey: "key",
      sdkSessionId: "session-1",
      status: "idle" as const,
      startedAt: "2026-07-29T00:00:00.000Z",
      label: "Review Session",
    };
    const withSession = (overrides: Record<string, unknown>) => ({
      ...snapshot(),
      sessions: [{ ...session, ...overrides }],
      currentSessionIndex: 0,
    });

    expect(
      isBuildPipeline(
        withSession({
          messagesFingerprint: "3:{}",
          messagesPersistedAt: "2026-07-29T00:00:01.000Z",
          turnStartedAt: "2026-07-29T00:00:01.500Z",
          structuredWaitStartedAt: "2026-07-29T00:00:02.000Z",
          structuredResultStatus: "pending",
          structuredReportRepairAttempts: 2,
        }),
      ),
    ).toBe(true);
    expect(isBuildPipeline(withSession({ structuredResultStatus: "accepted" }))).toBe(true);
    expect(isBuildPipeline(withSession({ producedReviewPackagePlan: true }))).toBe(true);
    expect(isBuildPipeline(withSession({ producedReviewPackagePlan: false }))).toBe(true);
    expect(isBuildPipeline(withSession({ producedReviewPackagePlan: "yes" }))).toBe(false);
    expect(isBuildPipeline(withSession({ structuredResultStatus: "complete" }))).toBe(false);
    expect(isBuildPipeline(withSession({ structuredReportRepairAttempts: 0 }))).toBe(true);
    expect(
      isBuildPipeline(withSession({ completedAt: "2026-07-29T00:01:00.000Z", tokenCount: 12_345 })),
    ).toBe(true);

    expect(isBuildPipeline(withSession({ usageFinalizationPolls: 12 }))).toBe(true);
    for (const polls of [-1, 1.5, 13, Number.NaN, "1", null]) {
      expect(isBuildPipeline(withSession({ usageFinalizationPolls: polls }))).toBe(false);
    }

    // A malformed timestamp here is not cosmetic: the supervisor subtracts it
    // from now() to decide whether to fail a stalled turn.
    expect(isBuildPipeline(withSession({ structuredWaitStartedAt: "soon" }))).toBe(false);
    expect(isBuildPipeline(withSession({ messagesPersistedAt: 0 }))).toBe(false);
    expect(isBuildPipeline(withSession({ turnStartedAt: "soon" }))).toBe(false);
    expect(isBuildPipeline(withSession({ turnStartedAt: "March 5 2020" }))).toBe(false);
    expect(isBuildPipeline(withSession({ turnStartedAt: 0 }))).toBe(false);
    expect(isBuildPipeline(withSession({ messagesFingerprint: "" }))).toBe(false);
    for (const completedAt of ["soon", "March 5 2020", 0, null]) {
      expect(isBuildPipeline(withSession({ completedAt }))).toBe(false);
    }
    for (const tokenCount of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "12", null]) {
      expect(isBuildPipeline(withSession({ tokenCount }))).toBe(false);
    }
    // The repair budget is compared against a bound, and the supervisor refuses
    // to persist a snapshot this rejects — so a value that cannot be counted
    // has to fail here rather than strand every later save.
    for (const repairs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "2", null]) {
      expect(isBuildPipeline(withSession({ structuredReportRepairAttempts: repairs }))).toBe(false);
    }
  });

  test("rejects a timestamp Date.parse would accept but toISOString never emits", () => {
    // Date.parse("March 5 2020") succeeds. Every timestamp in a snapshot comes
    // from toISOString, so accepting looser shapes only lets a legacy or
    // hand-edited record through into deadline arithmetic.
    for (const createdAt of [
      "March 5 2020",
      "2026-07-29",
      "2026-07-29T00:00:00",
      "29/07/2026",
      "",
    ]) {
      expect(isBuildPipeline({ ...snapshot(), createdAt })).toBe(false);
    }
    for (const createdAt of [
      "2026-07-29T00:00:00.000Z",
      "2026-07-29T00:00:00Z",
      "2026-07-29T00:00:00.000+01:00",
    ]) {
      expect(isBuildPipeline({ ...snapshot(), createdAt })).toBe(true);
    }
  });

  test("bounds maxIterations the same way on the record as at the gateway", () => {
    expect(isBuildPipeline({ ...snapshot(), maxIterations: 1 })).toBe(true);
    expect(
      isBuildPipeline({
        ...snapshot(),
        maxIterations: MAX_BUILD_PIPELINE_ITERATIONS,
      }),
    ).toBe(true);
    // The gateway caps starts at this bound, so a record above it can only come
    // from a writer that bypassed it — and it drives the fix-loop iteration cap.
    expect(
      isBuildPipeline({
        ...snapshot(),
        maxIterations: MAX_BUILD_PIPELINE_ITERATIONS + 1,
      }),
    ).toBe(false);
    expect(isBuildPipeline({ ...snapshot(), maxIterations: 0 })).toBe(false);
  });

  test("validates structured reports at both pipeline and review-session boundaries", () => {
    const report = {
      reviewScope: {
        targetBranch: "main",
        baseRef: "base",
        commit: { sha: "head", subject: "feat: build" },
        filesReviewed: [],
        filesSkipped: [],
        filesLeftUncommitted: [],
        commandsRun: [],
        commandsNotRun: [],
        limitations: [],
      },
      whatChanged: {
        overview: "o",
        before: "b",
        after: "a",
        keyCodeChanges: [],
        userImpact: "u",
      },
      riskProfile: {
        changeTypes: ["feature"],
        riskAreas: [],
        overallRisk: "low",
        reasoning: "r",
      },
      testResults: { total: 0, passed: 0, failed: 0, notRun: 0, failures: [] },
      strengths: [],
      issues: [],
      testCoverageGaps: [],
      verdict: { ready: "yes", reasoning: "r" },
      summaryOfChange: "s",
      reviewSummary: "r",
    } as unknown as StructuredReviewReport;

    expect(isBuildPipeline({ ...snapshot(), structuredReview: report })).toBe(true);
    expect(
      isBuildPipeline({
        ...snapshot(),
        structuredReview: { ...report, issues: "not-an-array" },
      }),
    ).toBe(false);

    // Per-round copies: one per round, rounds 0 to the maximum iteration.
    const rounds = (count: number) =>
      Array.from({ length: count }, (_, iteration) => ({
        iteration,
        sessionKey: `review-${iteration}`,
        report,
      }));
    expect(
      isBuildPipeline({
        ...snapshot(),
        roundReviewReports: rounds(MAX_PIPELINE_ROUND_REVIEW_REPORTS),
      }),
    ).toBe(true);
    expect(
      isBuildPipeline({
        ...snapshot(),
        roundReviewReports: rounds(MAX_PIPELINE_ROUND_REVIEW_REPORTS + 1),
      }),
    ).toBe(false);
    expect(
      isBuildPipeline({
        ...snapshot(),
        roundReviewReports: [{ iteration: 0, sessionKey: "", report }],
      }),
    ).toBe(false);
    expect(
      isBuildPipeline({
        ...snapshot(),
        roundReviewReports: [{ iteration: 0, sessionKey: "review-0", report: {} }],
      }),
    ).toBe(false);

    // Earlier forward passes' validation summaries.
    const summary = (runId: string) => ({
      runId,
      iteration: 0,
      status: "completed" as const,
      headRef: "a".repeat(40),
      startedAt: "2026-07-29T00:00:00.000Z",
      completedAt: "2026-07-29T00:01:00.000Z",
      commands: [
        { id: "test", command: "bun test", status: "failed", exitCode: 1, durationMs: 1000 },
      ],
    });
    const history = (count: number) =>
      Array.from({ length: count }, (_, index) => summary(`run-${index}`));
    expect(
      isBuildPipeline({
        ...snapshot(),
        validationHistory: history(MAX_PIPELINE_VALIDATION_HISTORY),
      }),
    ).toBe(true);
    expect(
      isBuildPipeline({
        ...snapshot(),
        validationHistory: history(MAX_PIPELINE_VALIDATION_HISTORY + 1),
      }),
    ).toBe(false);
    expect(
      isBuildPipeline({
        ...snapshot(),
        validationHistory: [{ ...summary("run-0"), status: "running" }],
      }),
    ).toBe(false);
    expect(
      isBuildPipeline({
        ...snapshot(),
        validationHistory: [
          {
            ...summary("run-0"),
            commands: [
              {
                id: "test",
                command: "x".repeat(MAX_PIPELINE_VALIDATION_SUMMARY_TEXT_LENGTH + 1),
                status: "passed",
                exitCode: 0,
                durationMs: 1,
              },
            ],
          },
        ],
      }),
    ).toBe(false);

    // Waiting time is optional: older summaries have none.
    for (const [waited, valid] of [
      [61_000, true],
      [-1, false],
      ["61000", false],
    ] as const) {
      const [command] = summary("run-0").commands;
      for (const field of ["queuedMs", "machineWaitMs"])
        expect(
          isBuildPipeline({
            ...snapshot(),
            validationHistory: [
              { ...summary("run-0"), commands: [{ ...command, [field]: waited }] },
            ],
          }),
        ).toBe(valid);
    }

    const reviewSession = {
      phase: "review" as const,
      iteration: 0,
      sessionKey: "review-0",
      sdkSessionId: "review-session-1",
      status: "idle" as const,
      startedAt: "2026-07-29T00:00:00.000Z",
      label: "Review Session",
      reviewReport: report,
    };
    expect(
      isBuildPipeline({
        ...snapshot(),
        sessions: [reviewSession],
        currentSessionIndex: 0,
      }),
    ).toBe(true);
    expect(
      isBuildPipeline({
        ...snapshot(),
        sessions: [{ ...reviewSession, reviewReport: {} }],
        currentSessionIndex: 0,
      }),
    ).toBe(false);
    expect(
      isBuildPipeline({
        ...snapshot(),
        sessions: [{ ...reviewSession, phase: "verify" }],
        currentSessionIndex: 0,
      }),
    ).toBe(false);
  });

  test("validates the immutable review package persisted between build and review", () => {
    const reviewPackage = {
      id: "review-package-build-abc-r1",
      round: 1,
      preparedAt: "2026-08-29T00:00:00.000Z",
      targetBranch: "main",
      baseRef: "0".repeat(40),
      headRef: "1".repeat(40),
      commit: { sha: "1".repeat(40), subject: "feat: build", committedFiles: ["src/app.ts"] },
      completeDiff: "diff --git a/src/app.ts b/src/app.ts",
      changedFiles: [
        {
          path: "src/app.ts",
          status: "M",
          content: "export const ready = true;",
          contentSha256: "a".repeat(64),
          omittedReason: null,
        },
      ],
      validation: [],
      skippedFiles: [],
      uncommittedFiles: [],
      limitations: [],
    };

    expect(isBuildPipeline({ ...snapshot(), reviewPackage })).toBe(true);
    expect(
      isBuildPipeline({
        ...snapshot(),
        reviewPackage: { ...reviewPackage, changedFiles: [null] },
      }),
    ).toBe(false);

    const referenceSha256 = "a".repeat(64);
    const reference = {
      kind: "file",
      id: "review-package-build-abc-r1",
      round: 1,
      preparedAt: "2026-08-29T00:00:00.000Z",
      targetBranch: "main",
      baseRef: "0".repeat(40),
      headRef: "1".repeat(40),
      filePath: `.orkestrator/review-artifacts/review-package-build-abc-r1/review-package-${referenceSha256}.json`,
      sha256: referenceSha256,
      bytes: 1024,
      changedFileCount: 1,
      diffCharacters: 37,
      limitations: [],
    };
    expect(isBuildPipeline({ ...snapshot(), reviewPackage: reference })).toBe(true);
    expect(
      isBuildPipeline({
        ...snapshot(),
        reviewPackage: { ...reference, filePath: "review-package.json" },
      }),
    ).toBe(false);
    expect(
      isBuildPipeline({
        ...snapshot(),
        reviewPackage: { ...reference, completeDiff: "must not remain inline" },
      }),
    ).toBe(false);
  });

  test("accepts the blank environmentId a pipeline holds before provisioning", () => {
    // Deliberate: the record exists before its environment does, and that window
    // is exactly when a crash used to orphan the pipeline.
    expect(isBuildPipeline({ ...snapshot(), environmentId: "" })).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), projectId: "" })).toBe(false);
    expect(isBuildPipeline({ ...snapshot(), id: "" })).toBe(false);
    expect(isBuildPipeline({ ...snapshot(), taskId: "" })).toBe(false);
  });
});

describe("verification verdict contract", () => {
  test("accepts exactly the two contract fields", () => {
    expect(isVerificationVerdict({ complete: true, rationale: "Clean." })).toBe(true);
    expect(isVerificationVerdict({ complete: false, rationale: "" })).toBe(true);
  });

  test("rejects anything the schema would have rejected", () => {
    // `additionalProperties: false` is part of the contract, so a payload that
    // merely carries these two fields is not a verdict — the transcript would
    // otherwise render an unrelated tool result as a verification outcome.
    expect(
      isVerificationVerdict({
        complete: true,
        rationale: "Clean.",
        stage: "verify",
      }),
    ).toBe(false);
    expect(isVerificationVerdict({ complete: "yes", rationale: "Clean." })).toBe(false);
    expect(isVerificationVerdict({ complete: true })).toBe(false);
    expect(isVerificationVerdict([])).toBe(false);
    expect(isVerificationVerdict(null)).toBe(false);
  });

  test("describes the shape the supervisor constrains the turn to", () => {
    expect(VERIFICATION_VERDICT_SCHEMA).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["complete", "rationale", "acceptanceCriteria"],
      properties: {
        complete: { type: "boolean" },
        rationale: { type: "string" },
        acceptanceCriteria: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "status", "evidence"],
            properties: {
              id: { type: "string" },
              status: { type: "string", enum: ["passed", "failed", "not-checked"] },
              evidence: { type: "string" },
            },
          },
        },
      },
    });
  });

  // The guard and the schema are derived from one field map, and these tests
  // fail if that ever stops being true. A guard with its own hardcoded field
  // list would keep passing the assertion above while silently refusing every
  // verdict the supervisor now asks for.
  test("the guard requires exactly the fields the schema declares", () => {
    const properties = VERIFICATION_VERDICT_SCHEMA.properties as Record<string, { type: string }>;
    const fields = Object.keys(properties);
    const sample: Record<string, unknown> = {};
    for (const [field, { type }] of Object.entries(properties)) {
      sample[field] =
        type === "boolean"
          ? true
          : type === "array"
            ? [{ id: "ac-1", status: "passed", evidence: "bun test" }]
            : "text";
    }

    expect(isVerificationVerdict(sample)).toBe(true);
    expect(VERIFICATION_VERDICT_SCHEMA.required).toEqual(fields);

    // Dropping any one declared field, or adding one the schema does not
    // declare, must fail the guard. The criteria are the one field an old
    // verdict may lack.
    for (const field of fields) {
      const { [field]: _omitted, ...missingOne } = sample;
      expect(isVerificationVerdict(missingOne)).toBe(field === "acceptanceCriteria");
    }
    expect(isVerificationVerdict({ ...sample, extra: 1 })).toBe(false);
    expect(
      isVerificationVerdict({
        ...sample,
        acceptanceCriteria: [{ id: "ac-1", status: "maybe", evidence: "" }],
      }),
    ).toBe(false);
    expect(
      isVerificationVerdict({
        ...sample,
        acceptanceCriteria: [{ id: "ac-1", status: "passed", evidence: "", extra: 1 }],
      }),
    ).toBe(false);
  });

  test("criterion results follow the snapshot: skipped ones are not checked, unknown ids dropped", () => {
    const criteria = [
      { id: "ac-1", text: "One" },
      { id: "ac-2", text: "Two" },
    ];
    expect(
      verificationCriterionResults(criteria, {
        complete: false,
        rationale: "r",
        acceptanceCriteria: [
          { id: "ac-9", status: "passed", evidence: "nope" },
          { id: "ac-1", status: "failed", evidence: ` ${"x".repeat(3_000)} ` },
        ],
      }),
    ).toEqual([
      { id: "ac-1", status: "failed", evidence: `${"x".repeat(1_999)}…` },
      { id: "ac-2", status: "not-checked", evidence: "Verify did not report on this criterion." },
    ]);
    expect(verificationCriterionResults(criteria, { complete: true, rationale: "r" })).toEqual(
      criteria.map(({ id }) => ({
        id,
        status: "not-checked",
        evidence: "Verify did not report on this criterion.",
      })),
    );
  });

  test("an old snapshot's criteria are derived from its text with stable ids", () => {
    const snapshot = {
      title: "t",
      description: "",
      acceptanceCriteria: "- One\n- Two",
      comments: [],
      images: [],
    };
    expect(taskSnapshotCriteria(snapshot)).toEqual([
      { id: "ac-1", text: "One" },
      { id: "ac-2", text: "Two" },
    ]);
    expect(
      taskSnapshotCriteria({ ...snapshot, acceptanceCriteriaItems: [{ id: "ac-5", text: "X" }] }),
    ).toEqual([{ id: "ac-5", text: "X" }]);
  });

  test("the schema and all nested containers cannot be mutated by a consumer", () => {
    // The supervisor hands this object straight to the provider, so a mutation
    // here would change what every future turn is constrained to.
    const required = VERIFICATION_VERDICT_SCHEMA.required as string[];
    const properties = VERIFICATION_VERDICT_SCHEMA.properties as Record<string, { type: string }>;

    expect(Object.isFrozen(VERIFICATION_VERDICT_SCHEMA)).toBe(true);
    expect(Object.isFrozen(required)).toBe(true);
    expect(Object.isFrozen(properties)).toBe(true);
    expect(Object.isFrozen(properties.complete)).toBe(true);
    expect(Object.isFrozen(properties.rationale)).toBe(true);

    expect(() => {
      (VERIFICATION_VERDICT_SCHEMA as { type: string }).type = "array";
    }).toThrow();
    expect(() => {
      required.push("extra");
    }).toThrow();
    expect(() => {
      required.pop();
    }).toThrow();
    expect(() => {
      properties.extra = { type: "number" };
    }).toThrow();
    expect(() => {
      delete properties.complete;
    }).toThrow();
    expect(() => {
      properties.complete.type = "string";
    }).toThrow();

    expect(VERIFICATION_VERDICT_SCHEMA.type).toBe("object");
    expect(VERIFICATION_VERDICT_SCHEMA).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["complete", "rationale", "acceptanceCriteria"],
      properties: {
        complete: { type: "boolean" },
        rationale: { type: "string" },
        acceptanceCriteria: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "status", "evidence"],
            properties: {
              id: { type: "string" },
              status: { type: "string", enum: ["passed", "failed", "not-checked"] },
              evidence: { type: "string" },
            },
          },
        },
      },
    });
  });
});

describe("execution mode policy", () => {
  test("keeps every validation stage writable on every harness", () => {
    expect(executionModeForSessionPhase("review", "codex")).toBe("build");
    expect(executionModeForSessionPhase("verify", "codex")).toBe("build");
    expect(executionModeForSessionPhase("review", "claude")).toBe("build");
    expect(executionModeForSessionPhase("verify", "claude")).toBe("build");
    expect(executionModeForSessionPhase("review", "opencode")).toBe("build");
    expect(executionModeForSessionPhase("verify", "opencode")).toBe("build");
  });

  test("never sandboxes a stage that has to write", () => {
    const writing: PipelineSessionPhase[] = [
      "build",
      "address-findings",
      "rework",
      "pr",
      "resolve-conflicts",
    ];
    for (const phase of writing) {
      for (const agent of BUILD_PIPELINE_AGENTS) {
        expect(executionModeForSessionPhase(phase, agent)).toBe("build");
      }
    }
  });

  test("publishes one agent list that the guard is built from", () => {
    expect([...BUILD_PIPELINE_AGENTS].sort()).toEqual([
      "antigravity",
      "claude",
      "codex",
      "cursor",
      "grok",
      "opencode",
      "pi",
    ]);
    expect(Object.isFrozen(BUILD_PIPELINE_AGENTS)).toBe(true);
    // Every published agent must satisfy the snapshot guard, or the list and
    // the validator would disagree about what an agent is.
    for (const agent of BUILD_PIPELINE_AGENTS) {
      expect(isBuildStepConfigs({ build: { agent } })).toBe(true);
    }
  });

  test("a native platform is not a pipeline agent until it is qualified", () => {
    expect(isPipelineQualifiedAgent("antigravity")).toBe(false);
    expect(isPipelineQualifiedAgent("grok")).toBe(true);
    expect(isPipelineQualifiedAgent("gemini")).toBe(false);
    expect(unqualifiedPipelineAgent({ agentType: "claude" })).toBeUndefined();
    expect(unqualifiedPipelineAgent({ agentType: "antigravity" })).toBe("antigravity");
    expect(
      unqualifiedPipelineAgent({
        agentType: "codex",
        steps: { review: { agent: "claude" }, verify: { agent: "antigravity" } },
      }),
    ).toBe("antigravity");
    expect(
      unqualifiedPipelineAgent({ agentType: "codex", reviewers: [{ agent: "antigravity" }] }),
    ).toBe("antigravity");
    expect(
      unqualifiedPipelineAgent({ agentType: "codex", reviewPreparation: { agent: "antigravity" } }),
    ).toBe("antigravity");
  });
});

describe("review package preparation session", () => {
  test("routes validation and preparation using the same state as the supervisor", () => {
    const validationRun = {
      id: "run-1",
      status: "running" as const,
      startedAt: new Date().toISOString(),
      plan: { headRef: "a".repeat(40), commands: [], limitations: ["No commands"] },
      results: [],
    };
    expect(reviewValidationStage({ validationRun }, "preparing-package")).toBe("validation");
    expect(
      reviewValidationStage(
        { validationRun: { ...validationRun, status: "cancelled" } },
        "preparing-package",
      ),
    ).toBe("review-package");
    // Validation belongs to package preparation; a held run does not take
    // over Build or Rework.
    for (const phase of ["building", "reworking"] as const) {
      expect(reviewValidationStage({ validationRun }, phase)).toBeNull();
    }
    {
      const phase = "preparing-package" as const;
      const cancelled = { ...validationRun, status: "cancelled" as const };
      expect(
        reviewValidationStage(
          { validationRun: cancelled, skippedValidationRunId: cancelled.id },
          phase,
        ),
      ).toBe("validation");
      expect(
        reviewValidationStage(
          { validationRun: cancelled, skippedValidationRunId: "old-run" },
          phase,
        ),
      ).toBe("review-package");
      expect(
        reviewValidationStage(
          {
            validationRun: cancelled,
            skippedValidationRunId: cancelled.id,
            reviewRetryRequested: true,
          },
          phase,
        ),
      ).toBe("review-package");
      expect(
        reviewValidationStage(
          {
            validationRun: cancelled,
            skippedValidationRunId: cancelled.id,
            reviewPackage: {} as BuildPipeline["reviewPackage"],
          },
          phase,
        ),
      ).toBeNull();
    }
    expect(
      reviewValidationStage({ validationRun, reviewRetryRequested: true }, "preparing-package"),
    ).toBe("review-package");
    expect(
      reviewValidationStage(
        { validationRun, reviewPackage: {} as BuildPipeline["reviewPackage"] },
        "preparing-package",
      ),
    ).toBeNull();
    expect(reviewValidationStage({ validationRun }, "reviewing")).toBeNull();
  });

  test("publishes the dedicated session label the backend writes", () => {
    expect(REVIEW_PACKAGE_SESSION_LABEL).toBe("Package Preparation Session");
  });

  test("recognizes the labelled session and reused structured turns", () => {
    expect(
      isReviewPackagePreparationSession({
        label: REVIEW_PACKAGE_SESSION_LABEL,
        phase: "package-preparation",
      }),
    ).toBe(true);
    // The phase, not the display label, marks the preparation session.
    expect(
      isReviewPackagePreparationSession({ label: REVIEW_PACKAGE_SESSION_LABEL, phase: "rework" }),
    ).toBe(false);
    expect(
      isReviewPackagePreparationSession({
        label: "Build Session",
        phase: "build",
        structuredRequestId: "prep-1",
      }),
    ).toBe(true);
    expect(
      isReviewPackagePreparationSession({
        label: "Fix Session",
        phase: "rework",
        structuredResultStatus: "accepted",
      }),
    ).toBe(true);
    expect(
      isReviewPackagePreparationSession({
        label: "Review Session",
        phase: "review",
        structuredRequestId: "review-1",
      }),
    ).toBe(false);
    expect(
      isReviewPackagePreparationSession({
        label: "Verification Session",
        phase: "verify",
        structuredResultStatus: "accepted",
      }),
    ).toBe(false);
    expect(
      isReviewPackagePreparationSession({
        label: "Build Session",
        phase: "build",
      }),
    ).toBe(false);
    expect(isReviewPackagePreparationSession(undefined)).toBe(false);
  });

  test("keeps the sticky plan marker after live request bookkeeping is cleared", () => {
    expect(
      isReviewPackagePreparationSession({
        label: "Build Session",
        phase: "build",
        producedReviewPackagePlan: true,
      }),
    ).toBe(true);
  });

  test("does not treat other phases with leftover structured bookkeeping as preparation", () => {
    for (const phase of ["address-findings", "pr", "resolve-conflicts"] as const) {
      expect(
        isReviewPackagePreparationSession({
          label: "Later Session",
          phase,
          structuredRequestId: "stale-1",
          structuredResultStatus: "accepted",
        }),
      ).toBe(false);
    }
  });

  test("does not treat a resumed fan-out or review-preparation build as the package turn", () => {
    expect(
      isReviewPackagePreparationSession(
        {
          label: "Build Session",
          phase: "build",
          structuredRequestId: "resume-1",
          structuredResultStatus: "pending",
        },
        { reviewers: [{ agent: "codex" }, { agent: "claude" }], agentType: "codex" },
      ),
    ).toBe(false);
    expect(
      isReviewPackagePreparationSession(
        {
          label: "Build Session",
          phase: "build",
          structuredRequestId: "resume-1",
          structuredResultStatus: "pending",
        },
        { agentType: "codex", reviewPreparation: { agent: "codex" } },
      ),
    ).toBe(false);
  });
});

describe("reconnect attempt harness", () => {
  test("accepts a recorded harness, an absent one, and nothing else", () => {
    const attempt = {
      id: "attempt-1",
      phase: "reviewing" as const,
      kind: "stage-transition" as const,
      startedAt: new Date(0).toISOString(),
    };
    // Recorded so the supervisor can tell whose outage it is: a stage
    // transition fails before its own session exists, so no session names it.
    expect(
      isBuildPipeline({
        ...snapshot(),
        reconnectAttempt: { ...attempt, agent: "codex" },
      }),
    ).toBe(true);
    // Absent on attempts written before per-step harnesses existed.
    expect(isBuildPipeline({ ...snapshot(), reconnectAttempt: attempt })).toBe(true);
    for (const agent of ["", "gpt", null, 3, {}]) {
      expect(
        isBuildPipeline({
          ...snapshot(),
          reconnectAttempt: { ...attempt, agent },
        }),
      ).toBe(false);
    }
  });
});

describe("pipeline restart requests", () => {
  test("accepts each durable restart kind and rejects malformed requests", () => {
    for (const restartRequest of [
      { kind: "session", phase: "review" },
      { kind: "review-package", implementationPhase: "build" },
      { kind: "validation", implementationPhase: "rework" },
    ] as const) {
      expect(isBuildPipeline({ ...snapshot(), restartRequest })).toBe(true);
    }
    for (const restartRequest of [
      { kind: "session", phase: "unknown" },
      { kind: "validation", implementationPhase: "review" },
      { kind: "session", phase: "review", extra: true },
    ]) {
      expect(isBuildPipeline({ ...snapshot(), restartRequest })).toBe(false);
    }
  });
});

describe("pipeline delivery", () => {
  const decidedAt = "2026-11-02T00:00:00.000Z";

  test("accepts legacy delivery records and validates a pinned PR target", () => {
    const legacy = { policy: "open-pr", decidedAt };
    expect(isBuildPipeline({ ...snapshot(), delivery: legacy })).toBe(true);
    expect(isBuildPipeline({ ...snapshot(), delivery: { ...legacy, targetBranch: "dev" } })).toBe(
      true,
    );
    for (const targetBranch of [" ", null, 42]) {
      expect(isBuildPipeline({ ...snapshot(), delivery: { ...legacy, targetBranch } })).toBe(false);
    }
  });

  test("the summary says what happened instead of a pull request", () => {
    expect(pipelineDeliverySummary({ policy: "open-pr" })).toBeUndefined();
    expect(pipelineDeliverySummary({ policy: "push-no-pr" })).toBe(
      "The branch was pushed and no pull request was opened.",
    );
    expect(pipelineDeliverySummary({ policy: "commit-only" })).toContain(
      "The commits were kept in the environment",
    );
    expect(pipelineDeliverySummary({ policy: "commit-only", uncommittedPaths: 2 })).toContain(
      "2 uncommitted paths also remain",
    );
  });

  test("an edit is too late only once the run has decided, and only if it differs", () => {
    const decided = {
      phase: "creating-pr" as const,
      delivery: { policy: "open-pr" as const, decidedAt },
    };
    expect(pipelineDeliveryTooLateNote({ phase: "building" }, "push-no-pr")).toBeUndefined();
    expect(pipelineDeliveryTooLateNote(decided, "open-pr")).toBeUndefined();
    // No policy means open-pr.
    expect(pipelineDeliveryTooLateNote(decided, undefined)).toBeUndefined();
    expect(pipelineDeliveryTooLateNote(decided, "push-no-pr")).toContain("Too late for this build");
    expect(
      pipelineDeliveryTooLateNote(
        { ...decided, phase: "failed", error: "Build cancelled by the user" },
        "push-no-pr",
      ),
    ).toBeUndefined();
  });

  test("a push session shares the PR phase without reaching the pull request stage", () => {
    const push = { phase: "pr" as const, label: BRANCH_PUSH_SESSION_LABEL };
    const ship = { phase: "pr" as const, label: "PR Creation Session" };
    expect(isBranchPushSession(push)).toBe(true);
    expect(isBranchPushSession(ship)).toBe(false);
    expect(pipelineReachedPullRequestStage({ sessions: [push] as never })).toBe(false);
    expect(pipelineReachedPullRequestStage({ sessions: [push, ship] as never })).toBe(true);
  });

  test("a pending publication follows the newest live PR session", () => {
    const pr = (overrides: Record<string, unknown> = {}) => ({
      phase: "pr" as const,
      label: "PR Creation Session",
      ...overrides,
    });
    const resolver = { phase: "resolve-conflicts" as const, label: "Resolve" };
    const conflict = pr({ prPublication: "conflict" });
    expect(pendingPrPublication({ sessions: [] })).toBe(false);
    expect(pendingPrPublication({ sessions: [conflict, resolver] as never })).toBe(true);
    // A later PR that pushed takes over from the earlier conflict.
    const pushed = pr({ prPublication: "pushed" });
    expect(pendingPrPublication({ sessions: [conflict, resolver, pushed] as never })).toBe(false);
    expect(latestPrSession({ sessions: [conflict, resolver, pushed] as never })).toBe(
      pushed as never,
    );
    // A superseded PR session is history: the earlier conflict is live again.
    const superseded = pr({ prPublication: "pushed", supersededBy: "rewind-1" });
    expect(pendingPrPublication({ sessions: [conflict, resolver, superseded] as never })).toBe(
      true,
    );
    // A push-only session shares the phase and carries no publication.
    const push = pr({ label: BRANCH_PUSH_SESSION_LABEL });
    expect(pendingPrPublication({ sessions: [conflict, resolver, push] as never })).toBe(false);
    expect(pendingPrPublication({ sessions: [resolver] as never })).toBe(false);
  });

  test("publication evidence is validated on PR sessions and cleared together", () => {
    const base = {
      phase: "pr",
      iteration: 0,
      sessionKey: "pr-0",
      sdkSessionId: "pr-session",
      status: "idle",
      startedAt: "2026-11-09T01:00:00.000Z",
      label: "PR Creation Session",
    };
    const evidence = {
      prPublication: "conflict",
      prPublishedHead: "a".repeat(40),
      prRemoteHead: "b".repeat(64),
      prCheckedAt: "2026-11-09T01:05:00.000Z",
      prTrackedBaseline: "c".repeat(64),
    };
    const valid = (session: Record<string, unknown>) =>
      isBuildPipeline({ ...snapshot(), sessions: [session], currentSessionIndex: 0 });
    expect(valid({ ...base, ...evidence })).toBe(true);
    expect(valid({ ...base, ...evidence, phase: "build", label: "Build" })).toBe(false);
    for (const invalid of [
      { prPublishedHead: "abc" },
      { prRemoteHead: "z".repeat(40) },
      { prCheckedAt: "yesterday" },
      { prTrackedBaseline: "C".repeat(64) },
      { prPublication: "merged" },
    ]) {
      expect(valid({ ...base, ...evidence, ...invalid })).toBe(false);
    }
    const session = { ...base, ...evidence } as never as Parameters<typeof clearPrPublication>[0];
    clearPrPublication(session);
    expect(valid(session as never)).toBe(true);
    for (const key of Object.keys(evidence)) expect(key in session).toBe(false);
  });

  test("a start request's policy is checked", () => {
    const start = {
      taskId: "t",
      projectId: "p",
      taskTitle: "T",
      environmentType: "local",
      agentType: "claude",
      taskSnapshot: {
        title: "T",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
    };
    expect(isStartBuildPipelineInput({ ...start, deliveryPolicy: "push-no-pr" })).toBe(true);
    expect(isStartBuildPipelineInput({ ...start, deliveryPolicy: "merge" })).toBe(false);
  });
});

test("legacy delivery warnings cover active delivery but exclude finished and pre-Verify runs", () => {
  for (const phase of ["creating-pr", "resolving-conflicts"] as const) {
    expect(pipelineDeliveryTooLateNote({ phase }, "commit-only")).toContain("Too late");
  }
  expect(
    pipelineDeliveryTooLateNote({ phase: "paused", pausedFromPhase: "creating-pr" }, "push-no-pr"),
  ).toContain("Too late");
  for (const phase of ["building", "verifying", "complete", "failed"] as const) {
    expect(pipelineDeliveryTooLateNote({ phase }, "commit-only")).toBeUndefined();
  }
  expect(
    pipelineDeliveryTooLateNote(
      { phase: "complete", delivery: { policy: "open-pr", decidedAt: "2026-11-02T00:00:00Z" } },
      "commit-only",
    ),
  ).toBeUndefined();
});

test("cancellation timestamp is optional for old snapshots and must be an ISO date", () => {
  expect(isBuildPipeline(snapshot())).toBe(true);
  expect(isBuildPipeline({ ...snapshot(), cancelledAt: "2026-11-03T15:00:00.000Z" })).toBe(true);
  expect(isBuildPipeline({ ...snapshot(), cancelledAt: "yesterday" })).toBe(false);
});

test("validates bounded durable coordinator restart history", () => {
  const entry = { key: "a".repeat(64), intent: "b".repeat(64), step: { phase: "build", round: 1 } };
  expect(isBuildPipeline({ ...snapshot(), coordinatorRestarts: [entry] })).toBe(true);
  for (const coordinatorRestarts of [
    null,
    [{}],
    [{ ...entry, key: "raw-request" }],
    [{ ...entry, step: { phase: "build", round: 0 } }],
    [{ ...entry, step: { phase: "build", round: 1, sessionKey: "s".repeat(1025) } }],
    Array(1025).fill(entry),
  ])
    expect(isBuildPipeline({ ...snapshot(), coordinatorRestarts })).toBe(false);
});
