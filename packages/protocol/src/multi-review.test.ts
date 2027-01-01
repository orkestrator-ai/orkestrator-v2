import { reviewPackageArtifactPath } from "./review-artifacts";
import { REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS } from "./review-fanout";
import { describe, expect, test } from "bun:test";
import {
  MULTI_REVIEW_MAX_REVIEWERS,
  MULTI_REVIEW_MAX_SNAPSHOT_PATHS,
  MULTI_REVIEW_WORKFLOW_VERSION,
  isMultiReviewTerminalPhase,
  isMultiReviewWorkflow,
  isMultiReviewStepControlInput,
  isRestartMultiReviewStepInput,
  isStartMultiReviewCustomAddressFindingsInput,
  isStartMultiReviewInput,
  isLaunchMultiReviewActionInput,
  multiReviewPausedByUser,
  omitMultiReviewListDetail,
} from "./multi-review";
import { newReviewValidationRun } from "./review-validation";
import type { StructuredReviewReport } from "./structured-review";

const report: StructuredReviewReport = {
  reviewScope: {
    targetBranch: "main",
    baseRef: "origin/main...HEAD",
    commit: null,
    filesReviewed: [],
    filesSkipped: [],
    filesLeftUncommitted: [],
    commandsRun: [],
    commandsNotRun: [],
    limitations: [],
  },
  whatChanged: {
    overview: "Change",
    before: "Before",
    after: "After",
    keyCodeChanges: [],
    userImpact: "None",
  },
  riskProfile: { changeTypes: [], riskAreas: [], overallRisk: "low", reasoning: "Low" },
  testResults: { total: 0, passed: 0, failed: 0, notRun: 0, failures: [] },
  strengths: [],
  issues: [],
  testCoverageGaps: [],
  verdict: { ready: "yes", reasoning: "Ready" },
  summaryOfChange: "Change",
  reviewSummary: "Clean",
};

describe("multi review protocol", () => {
  test("validates persisted consolidation overlap and accepts older workflows without it", () => {
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-overlap",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [{ id: "reviewer-1", agent: "claude", model: "opus", status: "pending" }],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      phase: "reviewing",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      backendRevision: 1,
    };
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
    expect(isMultiReviewWorkflow(workflow)).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, consolidationOverlap: overlap })).toBe(true);
    for (const consolidationOverlap of [
      null,
      {},
      { ...overlap, version: 2 },
      { ...overlap, sourceFindings: -1 },
      { ...overlap, reviewers: 2 },
      { ...overlap, title: "finding text" },
      { ...overlap, positions: [{ ...overlap.positions[0], novelFindings: 0.5 }] },
    ]) {
      expect(isMultiReviewWorkflow({ ...workflow, consolidationOverlap })).toBe(false);
    }
  });

  test("validates step restarts with an optional model override", () => {
    const restart = {
      workflowId: "multi-1",
      kind: "consolidate",
      model: { agent: "codex", model: "gpt-5.6", reasoningEffort: "high" },
    };
    expect(isRestartMultiReviewStepInput(restart)).toBe(true);
    expect(isRestartMultiReviewStepInput({ workflowId: "multi-1", kind: "address-findings" })).toBe(
      true,
    );
    expect(isRestartMultiReviewStepInput({ ...restart, kind: "reviewers" })).toBe(false);
    expect(isRestartMultiReviewStepInput({ ...restart, model: { agent: "codex" } })).toBe(false);
    expect(isRestartMultiReviewStepInput({ ...restart, rendererOnly: true })).toBe(false);
  });

  test("validates strict pause and resume step inputs", () => {
    expect(isMultiReviewStepControlInput({ workflowId: "multi-1", kind: "prepare" })).toBe(true);
    expect(isMultiReviewStepControlInput({ workflowId: "multi-1", kind: "consolidate" })).toBe(
      true,
    );
    expect(isMultiReviewStepControlInput({ workflowId: "multi-1", kind: "reviewers" })).toBe(false);
    expect(
      isMultiReviewStepControlInput({
        workflowId: "multi-1",
        kind: "address-findings",
        rendererOnly: true,
      }),
    ).toBe(false);
  });

  test("complete launch validates bounded caller identity and exact dialog selections", () => {
    const input = {
      environmentId: "env",
      requestId: "click",
      reviewers: [{ agent: "codex", model: "default" }],
      reviewModel: { agent: "codex", model: "gpt-5.6" },
      addressFindingsModel: { agent: "claude", model: "default" },
    };
    expect(isLaunchMultiReviewActionInput(input)).toBe(true);
    expect(isLaunchMultiReviewActionInput({ ...input, autoAddressFindings: true })).toBe(true);
    expect(isLaunchMultiReviewActionInput({ ...input, autoAddressFindings: false })).toBe(true);
    expect(isLaunchMultiReviewActionInput({ ...input, autoAddressFindings: "true" })).toBe(false);
    expect(isLaunchMultiReviewActionInput({ ...input, autoAddressFindings: null })).toBe(false);
    expect(isLaunchMultiReviewActionInput({ ...input, autoPr: true })).toBe(true);
    expect(isLaunchMultiReviewActionInput({ ...input, autoPr: "true" })).toBe(false);
    expect(isLaunchMultiReviewActionInput({ ...input, reviewInstruction: "" })).toBe(true);
    expect(isLaunchMultiReviewActionInput({ ...input, reviewInstruction: "   " })).toBe(true);
    // Omitted model rows are filled from saved defaults by the backend.
    expect(isLaunchMultiReviewActionInput({ requestId: "button-1", environmentId: "env-1" })).toBe(
      true,
    );
    const { reviewers: _reviewers, addressFindingsModel: _fixModel, ...withoutRows } = input;
    expect(isLaunchMultiReviewActionInput(withoutRows)).toBe(true);
    for (const override of [
      { requestId: " " },
      { requestId: "x".repeat(257) },
      { reviewers: [] },
      { addressFindingsModel: { agent: "invalid", model: "default" } },
      { reviewers: null },
      { addressFindingsModel: null },
      { projectId: "forged" },
      { targetBranch: "--upload-pack=bad" },
      { reviewInstruction: "x".repeat(100_001) },
      { reviewInstruction: null },
      { scope: {} },
    ])
      expect(isLaunchMultiReviewActionInput({ ...input, ...override })).toBe(false);
  });
  test("accepts one-to-many reviewer selections and rejects unbounded input", () => {
    const input = {
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [{ agent: "claude", model: "opus" }],
      reviewModel: { agent: "claude", model: "sonnet", reasoningEffort: "medium" },
      addressFindingsModel: { agent: "codex", model: "gpt-5.6", reasoningEffort: "high" },
    };
    expect(isStartMultiReviewInput(input)).toBe(true);
    expect(isStartMultiReviewInput({ ...input, autoAddressFindings: true })).toBe(true);
    expect(isStartMultiReviewInput({ ...input, autoAddressFindings: false })).toBe(true);
    expect(isStartMultiReviewInput({ ...input, autoAddressFindings: "true" })).toBe(false);
    expect(isStartMultiReviewInput({ ...input, autoAddressFindings: null })).toBe(false);
    expect(isStartMultiReviewInput({ ...input, autoPr: true })).toBe(true);
    expect(isStartMultiReviewInput({ ...input, autoPr: false })).toBe(true);
    expect(isStartMultiReviewInput({ ...input, autoPr: 1 })).toBe(false);
    expect(isStartMultiReviewInput({ ...input, reviewers: [] })).toBe(false);
    expect(
      isStartMultiReviewInput({
        ...input,
        reviewers: Array.from({ length: MULTI_REVIEW_MAX_REVIEWERS + 1 }, () => input.reviewers[0]),
      }),
    ).toBe(false);
  });

  test("requires a consolidated report in every actionable phase", () => {
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-1",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [
        { id: "reviewer-1", agent: "claude", model: "opus", status: "completed", report },
      ],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      reviewModel: { agent: "claude", model: "sonnet" },
      reviewSessionKey: "review-session",
      reviewSession: {
        agent: "claude",
        model: "sonnet",
        sessionKey: "review-session",
        providerSessionId: "provider-review",
        requestIds: ["request-1"],
        status: "idle",
        startedAt: new Date(0).toISOString(),
      },
      phase: "ready",
      consolidatedReport: report,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      backendRevision: 2,
    };
    expect(isMultiReviewWorkflow(workflow)).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        consolidationModel: { agent: "codex", model: "gpt-5.6", reasoningEffort: "high" },
      }),
    ).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, consolidationModel: { agent: "unknown" } })).toBe(
      false,
    );
    expect(isMultiReviewWorkflow({ ...workflow, autoAddressFindings: true })).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, autoAddressFindings: false })).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, autoAddressFindings: "true" })).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, autoAddressFindings: null })).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, autoPr: true })).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, autoPr: "true" })).toBe(false);
    for (const autoPrLaunch of [
      { state: "pending", requestId: "multi-review-pr:1" },
      { state: "pending", requestId: "multi-review-pr:1", attempts: 2, message: "tab limit" },
      {
        state: "launched",
        requestId: "multi-review-pr:1",
        addressFindingsIdentity: "a".repeat(64),
      },
      { state: "launched", requestId: "multi-review-pr:1", tabId: "agent-job-1" },
      { state: "pending", requestId: "multi-review-pr:1", basis: "clean-review" },
      { state: "skipped", requestId: "multi-review-pr:1", message: "PR exists" },
      { state: "failed", requestId: "multi-review-pr:1", attempts: 3, message: "boom" },
    ]) {
      expect(isMultiReviewWorkflow({ ...workflow, autoPrLaunch })).toBe(true);
    }
    for (const autoPrLaunch of [
      { state: "unknown", requestId: "multi-review-pr:1" },
      { state: "pending", requestId: "" },
      { state: "pending", requestId: "multi-review-pr:1", attempts: -1 },
      { state: "launched", requestId: "multi-review-pr:1", tabId: "" },
      { state: "failed", requestId: "multi-review-pr:1", message: "x".repeat(4_097) },
      { state: "pending", requestId: "multi-review-pr:1", extra: true },
      { state: "pending", requestId: "multi-review-pr:1", addressFindingsIdentity: "" },
      { state: "pending", requestId: "multi-review-pr:1", addressFindingsIdentity: "a".repeat(65) },
      { state: "pending", requestId: "multi-review-pr:1", addressFindingsIdentity: 42 },
      { state: "pending", requestId: "multi-review-pr:1", basis: "address-findings" },
    ]) {
      expect(isMultiReviewWorkflow({ ...workflow, autoPrLaunch })).toBe(false);
    }
    expect(isMultiReviewWorkflow({ ...workflow, validationStopRequested: true })).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, validationStopRequested: "yes" })).toBe(false);
    expect(
      isMultiReviewWorkflow({ ...workflow, addressFindingsSessionKey: "next-fix-session" }),
    ).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, addressFindingsSessionKey: "" })).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, phase: "interactive" })).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        phase: "paused",
        pausedFromPhase: "consolidating",
        pausedStep: "consolidate",
      }),
    ).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        phase: "paused",
        pausedFromPhase: "consolidating",
        pausedStep: "address-findings",
      }),
    ).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, phase: "paused" })).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, consolidatedReport: undefined })).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        phase: "interactive",
        consolidatedReport: undefined,
      }),
    ).toBe(false);
  });

  test("accepts the speed a session was opened with on both session slots", () => {
    const session = {
      agent: "claude" as const,
      model: "sonnet",
      sessionKey: "review-session",
      providerSessionId: "provider-review",
      requestIds: ["request-1"],
      status: "idle" as const,
      startedAt: new Date(0).toISOString(),
    };
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-1",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [
        { id: "reviewer-1", agent: "claude", model: "opus", status: "completed", report },
      ],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      phase: "preparing",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      backendRevision: 2,
    };

    // A session record is spread from its whole selection, so a workflow that
    // pinned a speed persists it here. Rejecting the key would hide the
    // workflow from its own supervisor rather than merely dropping a field.
    expect(isMultiReviewWorkflow({ ...workflow, reviewSession: session })).toBe(true);
    for (const fastMode of [true, false]) {
      expect(isMultiReviewWorkflow({ ...workflow, reviewSession: { ...session, fastMode } })).toBe(
        true,
      );
      expect(
        isMultiReviewWorkflow({ ...workflow, addressFindingsSession: { ...session, fastMode } }),
      ).toBe(true);
    }
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...session, fastMode: "yes" },
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...session, unknownKey: true },
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...session, usageFinalizationPolls: 12 },
      }),
    ).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...session, usageFinalizationPolls: 13 },
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...session, idleResultPolls: 1, observedRunning: true },
      }),
    ).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...session, idleResultPolls: 6 },
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...session, observedRunning: "yes" },
      }),
    ).toBe(false);
    // Consolidation moves to its own session and keeps preparation's aside.
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        reviewSession: { ...session, openedFor: "consolidate" },
        preparationSession: { ...session, openedFor: "prepare" },
      }),
    ).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...session, openedFor: "review" },
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({ ...workflow, preparationSession: { ...session, status: "done" } }),
    ).toBe(false);
  });

  test("validates per-step runtimes and cumulative fix-session usage", () => {
    const timestamp = new Date(0).toISOString();
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-runtimes",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [{ id: "reviewer-1", agent: "claude", model: "opus", status: "pending" }],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      addressFindingsSession: {
        agent: "codex",
        model: "gpt-5.6",
        sessionKey: "fix-session",
        providerSessionId: "provider-fix",
        requestIds: ["request-1"],
        status: "running",
        startedAt: timestamp,
        tokenCount: 65_000,
      },
      stepRuntimes: {
        prepare: {
          startedAt: timestamp,
          completedAt: timestamp,
          tokenCount: 40_000,
          tokenBaseline: 0,
        },
        consolidate: { startedAt: timestamp, tokenBaseline: 40_000 },
      },
      phase: "consolidating",
      createdAt: timestamp,
      updatedAt: timestamp,
      backendRevision: 1,
    };
    expect(isMultiReviewWorkflow(workflow)).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, stepRuntimes: {} })).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...workflow.addressFindingsSession, tokenCount: -1 },
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({ ...workflow, stepRuntimes: { review: { startedAt: timestamp } } }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({ ...workflow, stepRuntimes: { prepare: { startedAt: "soon" } } }),
    ).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, stepRuntimes: { prepare: {} } })).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        stepRuntimes: { "address-findings": { startedAt: timestamp, tokenCount: 1.5 } },
      }),
    ).toBe(false);
    // Consolidation's read-only turn ran without the command sandbox (todo 0190 (retired)).
    const consolidate = (commandSandboxOff: unknown) => ({
      ...workflow,
      stepRuntimes: { consolidate: { startedAt: timestamp, commandSandboxOff } },
    });
    expect(isMultiReviewWorkflow(consolidate("bwrap is missing."))).toBe(true);
    expect(isMultiReviewWorkflow(consolidate("x".repeat(1_025)))).toBe(false);
    expect(isMultiReviewWorkflow(consolidate(false))).toBe(false);
  });

  test("carries progress and stall timestamps on both supervised session kinds", () => {
    const timestamp = new Date(0).toISOString();
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-stall",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [
        {
          id: "reviewer-1",
          agent: "claude",
          model: "opus",
          status: "running",
          providerSessionId: "provider-1",
          startedAt: timestamp,
          progressAt: timestamp,
          progressDigest: "a".repeat(64),
          stalledSince: timestamp,
        },
      ],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      addressFindingsSession: {
        agent: "codex",
        model: "gpt-5.6",
        sessionKey: "fix-session",
        providerSessionId: "provider-fix",
        requestIds: ["request-1"],
        status: "running",
        startedAt: timestamp,
        progressAt: timestamp,
        progressDigest: "b".repeat(64),
        stalledSince: timestamp,
      },
      phase: "reviewing",
      createdAt: timestamp,
      updatedAt: timestamp,
      backendRevision: 2,
    };
    expect(isMultiReviewWorkflow(workflow)).toBe(true);
    // The renderer reads these as clocks, so an unparseable one must be rejected
    // at the boundary rather than rendered as an unbounded stall.
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        reviewers: [{ ...workflow.reviewers[0], progressAt: "soon" }],
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        reviewers: [{ ...workflow.reviewers[0], progressDigest: "not-a-digest" }],
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressFindingsSession: { ...workflow.addressFindingsSession, stalledSince: "soon" },
      }),
    ).toBe(false);
  });

  test("treats an interactive handoff as a terminal workflow", () => {
    expect(isMultiReviewTerminalPhase("interactive")).toBe(true);
    expect(isMultiReviewTerminalPhase("completed")).toBe(true);
    expect(isMultiReviewTerminalPhase("cancelled")).toBe(true);
    expect(isMultiReviewTerminalPhase("ready")).toBe(false);
    expect(isMultiReviewTerminalPhase("addressing-findings")).toBe(false);
    expect(isMultiReviewTerminalPhase("paused")).toBe(false);
  });

  test("accepts a pending address dispatch only on an interactive workflow", () => {
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-address",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [
        { id: "reviewer-1", agent: "claude", model: "opus", status: "completed", report },
      ],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      addressFindingsSession: {
        agent: "codex",
        model: "gpt-5.6",
        sessionKey: "fix-session",
        providerSessionId: "provider-fix",
        requestIds: ["request-1"],
        status: "idle",
        startedAt: new Date(0).toISOString(),
      },
      phase: "interactive",
      consolidatedReport: report,
      addressPromptPending: true,
      addressPromptAttempts: 1,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      backendRevision: 2,
    };
    expect(isMultiReviewWorkflow(workflow)).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, phase: "ready" })).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, addressPromptPending: "yes" })).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, addressPromptAttempts: -1 })).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        addressPromptPending: undefined,
        addressPromptAttempts: 1,
      }),
    ).toBe(false);
    const custom = {
      ...workflow,
      customAddressFindingsInstruction: "Fix the inactive-tab regression",
      customAddressFindingsModel: { agent: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      addressSessionKey: "interactive-launch-1",
      addressRequestId: "address-launch-1",
      addressTabId: "fix-tab-launch-1",
    };
    expect(isMultiReviewWorkflow(custom)).toBe(true);
    expect(isMultiReviewWorkflow({ ...custom, customAddressFindingsModel: undefined })).toBe(false);
    expect(isMultiReviewWorkflow({ ...custom, customAddressFindingsInstruction: undefined })).toBe(
      false,
    );
    expect(isMultiReviewWorkflow({ ...custom, consolidatedReport: undefined })).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...custom,
        addressPromptPending: undefined,
        addressPromptAttempts: undefined,
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...custom,
        addressPromptPending: undefined,
        addressPromptAttempts: undefined,
        addressSessionKey: undefined,
        addressRequestId: undefined,
        addressTabId: undefined,
        customAddressFindingsInstruction: undefined,
        customAddressFindingsModel: undefined,
        addressFindingsTabId: "fix-tab-launch-1",
        presentationError: "The tab could not be opened",
      }),
    ).toBe(true);
  });

  test("validates a bounded custom Address Findings intent", () => {
    const input = {
      workflowId: "multi-1",
      addressFindingsModel: { agent: "codex", model: "gpt-5.4", reasoningEffort: "high" },
      instruction: "Fix the inactive-tab regression",
    };
    expect(isStartMultiReviewCustomAddressFindingsInput(input)).toBe(true);
    expect(isStartMultiReviewCustomAddressFindingsInput({ ...input, instruction: " " })).toBe(
      false,
    );
    expect(isStartMultiReviewCustomAddressFindingsInput({ ...input, rendererOnly: true })).toBe(
      false,
    );
  });

  test("rejects unsafe branches, empty instructions, and duplicate reviewer identities", () => {
    const input = {
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [{ agent: "claude", model: "opus" }],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
    };
    expect(isStartMultiReviewInput({ ...input, targetBranch: "main; touch /tmp/x" })).toBe(false);
    expect(isStartMultiReviewInput({ ...input, reviewInstruction: "  " })).toBe(false);
    expect(
      isStartMultiReviewInput({ ...input, reviewers: [{ ...input.reviewers[0], id: "injected" }] }),
    ).toBe(false);

    const reviewer = { id: "same", agent: "claude", model: "opus", status: "pending" };
    expect(
      isMultiReviewWorkflow({
        version: MULTI_REVIEW_WORKFLOW_VERSION,
        controller: "backend",
        id: "workflow-1",
        environmentId: "env-1",
        projectId: "project-1",
        targetBranch: "main",
        reviewers: [reviewer, reviewer],
        addressFindingsModel: input.addressFindingsModel,
        phase: "reviewing",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
        backendRevision: 1,
      }),
    ).toBe(false);
  });

  test("validates the durable review worktree snapshot", () => {
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-snapshot",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [{ id: "reviewer-1", agent: "claude", model: "opus", status: "pending" }],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      reviewWorktreeSnapshot: {
        status: "dirty",
        head: "1".repeat(40),
        paths: ["src/feature.ts"],
        fingerprint: "a".repeat(64),
        capturedAt: new Date(0).toISOString(),
      },
      phase: "reviewing",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      backendRevision: 1,
    };

    expect(isMultiReviewWorkflow(workflow)).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        reviewWorktreeSnapshot: { ...workflow.reviewWorktreeSnapshot, fingerprint: "bad" },
      }),
    ).toBe(false);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        reviewWorktreeSnapshot: { ...workflow.reviewWorktreeSnapshot, status: "clean" },
      }),
    ).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, reviewSnapshotStale: true })).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, reviewSnapshotStale: "yes" })).toBe(false);

    // `Date.parse` coerces its argument, so a numeric capturedAt would sail
    // through a check that only asserted the parse succeeded: 0 stringifies to
    // "0", which V8 reads as a valid date.
    for (const capturedAt of [0, 1, null, {}, ["2020-01-01"], "not a date"]) {
      expect(
        isMultiReviewWorkflow({
          ...workflow,
          reviewWorktreeSnapshot: { ...workflow.reviewWorktreeSnapshot, capturedAt },
        }),
      ).toBe(false);
    }

    // A clean snapshot pins the empty path set; a dirty one must name at least
    // one path, and neither may exceed the persisted bound.
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        reviewWorktreeSnapshot: {
          ...workflow.reviewWorktreeSnapshot,
          status: "clean",
          paths: [],
        },
      }),
    ).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        reviewWorktreeSnapshot: {
          ...workflow.reviewWorktreeSnapshot,
          paths: Array.from({ length: MULTI_REVIEW_MAX_SNAPSHOT_PATHS + 1 }, () => "src/a.ts"),
        },
      }),
    ).toBe(false);
  });

  test("requires a cancellation timestamp exactly while cancellation is active", () => {
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-cancel",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [{ id: "reviewer-1", agent: "claude", model: "opus", status: "running" }],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      phase: "cancelling",
      cancellingSince: new Date(0).toISOString(),
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      backendRevision: 2,
    };
    expect(isMultiReviewWorkflow(workflow)).toBe(true);
    expect(isMultiReviewWorkflow({ ...workflow, cancellingSince: undefined })).toBe(false);
    expect(isMultiReviewWorkflow({ ...workflow, phase: "reviewing" })).toBe(false);
  });

  test("accepts bounded durable schema-repair state", () => {
    const workflow = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-repair",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [
        {
          id: "reviewer-1",
          agent: "claude",
          model: "opus",
          status: "running",
          requestId: "repair-request",
          dispatchState: "prepared",
          schemaRepairAttempts: 1,
          schemaRepairPrompt: "Return corrected JSON.",
        },
      ],
      addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
      phase: "reviewing",
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      backendRevision: 2,
    };
    expect(isMultiReviewWorkflow(workflow)).toBe(true);
    expect(
      isMultiReviewWorkflow({
        ...workflow,
        reviewers: [{ ...workflow.reviewers[0], schemaRepairAttempts: 4 }],
      }),
    ).toBe(false);
  });

  test("accepts a step's bounded reminder and restart-continuation state", () => {
    const step = {
      version: MULTI_REVIEW_WORKFLOW_VERSION,
      controller: "backend",
      id: "workflow-step-follow-up",
      environmentId: "env-1",
      projectId: "project-1",
      targetBranch: "main",
      reviewers: [{ id: "reviewer-1", agent: "codex", model: "default", status: "pending" }],
      addressFindingsModel: { agent: "codex", model: "default" },
      phase: "preparing",
      activeRequest: {
        kind: "prepare",
        requestId: "continuation-request",
        state: "prepared",
        createdAt: new Date(0).toISOString(),
        continuationPrompt: "Continue the discovery work from where it stopped.",
        resultReminderSent: true,
        restartContinuationSent: true,
      },
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
      backendRevision: 2,
    };
    expect(isMultiReviewWorkflow(step)).toBe(true);
    for (const activeRequest of [
      { ...step.activeRequest, continuationPrompt: "x".repeat(4_097) },
      { ...step.activeRequest, resultReminderSent: "yes" },
      { ...step.activeRequest, restartContinuationSent: 1 },
    ]) {
      expect(isMultiReviewWorkflow({ ...step, activeRequest })).toBe(false);
    }
  });
});

test("preparation and immutable package references survive strict workflow validation", () => {
  const timestamp = new Date(0).toISOString();
  const workflow = {
    version: 1,
    controller: "backend",
    id: "package-workflow",
    environmentId: "env",
    projectId: "project",
    targetBranch: "main",
    reviewers: [{ id: "reviewer", agent: "claude", model: "opus", status: "pending" }],
    addressFindingsModel: { agent: "codex", model: "default" },
    phase: "preparing",
    activeRequest: {
      kind: "prepare",
      requestId: "prepare-1",
      state: "dispatching",
      createdAt: timestamp,
      usageFinalizationPolls: REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS,
    },
    createdAt: timestamp,
    updatedAt: timestamp,
    backendRevision: 1,
  };
  expect(isMultiReviewWorkflow(workflow)).toBe(true);
  expect(
    isMultiReviewWorkflow({
      ...workflow,
      activeRequest: {
        ...workflow.activeRequest,
        usageFinalizationPolls: REVIEW_FANOUT_MAX_FINAL_USAGE_POLLS + 1,
      },
    }),
  ).toBe(false);
  expect(isMultiReviewTerminalPhase("preparing")).toBe(false);
  const id = "review-package-multi-test";
  const sha256 = "a".repeat(64);
  const reviewPackage = {
    kind: "file",
    id,
    round: 1,
    preparedAt: timestamp,
    targetBranch: "main",
    baseRef: "1".repeat(40),
    headRef: "2".repeat(40),
    filePath: reviewPackageArtifactPath(id, sha256),
    sha256,
    bytes: 1024,
    changedFileCount: 1,
    diffCharacters: 200,
    limitations: [],
  };
  // Use the canonical path constructor; package identity is checked by the protocol.
  const { activeRequest: _request, ...reviewing } = workflow;
  const candidate = { ...reviewing, phase: "reviewing", reviewPackage };
  expect(isMultiReviewWorkflow(candidate)).toBe(true);
  expect(
    isMultiReviewWorkflow({
      ...candidate,
      addressFindingsLaunch: {
        kind: "custom",
        instruction: "Repeat the selected fix from the beginning",
        model: { agent: "codex", model: "gpt-5.6", reasoningEffort: "high" },
      },
      restartAddressFindingsAfterConsolidation: true,
    }),
  ).toBe(true);
  expect(isMultiReviewWorkflow({ ...candidate, reviewTestCoverage: "lenient" })).toBe(true);
  expect(isMultiReviewWorkflow({ ...candidate, reviewTestCoverage: "none" })).toBe(false);
  // Repair policy belongs to the backend record, outside this strict shape.
  expect(
    isMultiReviewWorkflow({ ...candidate, addressFindingsPreExistingFailures: "repair" }),
  ).toBe(false);
  expect(
    isMultiReviewWorkflow({
      ...candidate,
      addressFindingsLaunch: {
        kind: "custom",
        instruction: "",
        model: workflow.addressFindingsModel,
      },
    }),
  ).toBe(false);
  expect(
    isMultiReviewWorkflow({ ...candidate, reviewPackage: { ...reviewPackage, sha256: "bad" } }),
  ).toBe(false);
  expect(
    isMultiReviewWorkflow({
      ...candidate,
      reviewPackage: { ...reviewPackage, targetBranch: "other" },
    }),
  ).toBe(false);
});

describe("multi review list rows", () => {
  const base = {
    version: MULTI_REVIEW_WORKFLOW_VERSION,
    controller: "backend",
    id: "workflow-list",
    environmentId: "env-1",
    projectId: "project-1",
    targetBranch: "main",
    reviewers: [
      {
        id: "reviewer-1",
        agent: "claude",
        model: "opus",
        status: "completed",
        report,
        continuationPrompt: "Continue",
      },
    ],
    addressFindingsModel: { agent: "codex", model: "gpt-5.6" },
    phase: "ready",
    consolidatedReport: report,
    reviewPackagePaths: ["a.ts"],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    backendRevision: 1,
  };

  test("leaves out evidence and prompts but keeps the reports the guard requires", () => {
    expect(isMultiReviewWorkflow(base)).toBe(true);
    const row = omitMultiReviewListDetail(base);
    expect(isMultiReviewWorkflow(row)).toBe(true);
    expect("reviewPackagePaths" in row).toBe(false);
    expect("continuationPrompt" in row.reviewers[0]!).toBe(false);
    expect(row.reviewers[0]!.report).toBe(report);
    expect(row.consolidatedReport).toBe(report);
    // The input is untouched.
    expect(base.reviewers[0]!.continuationPrompt).toBe("Continue");
    expect(base.reviewPackagePaths).toEqual(["a.ts"]);
  });

  test("a paused consolidation with no review package still passes the guard", () => {
    const paused = {
      ...base,
      phase: "paused",
      pausedFromPhase: "consolidating",
      pausedStep: "consolidate",
      consolidatedReport: undefined,
    };
    expect(isMultiReviewWorkflow(paused)).toBe(true);
    const row = omitMultiReviewListDetail(paused);
    expect(isMultiReviewWorkflow(row)).toBe(true);
    expect(row.reviewers[0]!.report).toBe(report);
    expect("reviewPackagePaths" in row).toBe(false);
  });
});

test("only a pause whose tests could not be read is not a person's", () => {
  const run = newReviewValidationRun("run-1", {
    headRef: "a".repeat(40),
    commands: [],
    limitations: ["None"],
  });
  const unread = { tries: 30, retryAt: new Date(0).toISOString() };
  const stopped = { ...run, unread: { ...unread, exhausted: true as const } };
  expect(multiReviewPausedByUser({ phase: "paused", validationRun: stopped })).toBe(false);
  // A release from before the automatic pause wrote no such note.
  expect(multiReviewPausedByUser({ phase: "paused" })).toBe(true);
  expect(multiReviewPausedByUser({ phase: "paused", validationRun: { ...run, unread } })).toBe(
    true,
  );
  expect(multiReviewPausedByUser({ phase: "preparing" })).toBe(false);
});
