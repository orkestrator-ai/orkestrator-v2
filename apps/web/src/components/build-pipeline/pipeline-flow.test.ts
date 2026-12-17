import { describe, expect, test } from "bun:test";
import { BRANCH_PUSH_SESSION_LABEL } from "@orkestrator/protocol/build-pipeline";
import {
  REVIEW_PACKAGE_SESSION_LABEL,
  pipelineIndependentReviewLabel,
} from "@orkestrator/protocol/build-pipeline";
import type { ReviewerRecord } from "@orkestrator/protocol/review-fanout";
import {
  pipelineFlowModel,
  pipelineReviewPassNodes,
  pipelineReviewerStartFailures,
  pipelineRestartableReviewerId,
  pipelineReviewWorktreeChanged,
  pipelineSkipAction,
  pipelineStoppableReviewerId,
  type PipelineFlowModel,
} from "./pipeline-flow";
import { pipelineNodeView } from "./PipelineFlowGraph";
import { pipelineFlowLayout } from "./pipeline-flow-layout";
import { flowNodeHeight } from "@/components/flow-graph/flow-graph-model";
import {
  CREATED,
  build,
  rewoundToFirstVerify,
  session,
  sessionlessReviewerRetry,
  validationRun,
} from "./pipeline-test-fixture";
import { TEST_STRUCTURED_REVIEW_REPORT } from "./structured-review-test-fixture";
import type { ValidationSummary } from "./pipeline-stage-groups";
import type { BuildPipeline } from "@/stores/buildPipelineStore";

const PANEL = [
  { agent: "claude" as const, model: "opus" },
  { agent: "codex" as const, model: "gpt-6.1" },
  { agent: "pi" as const, model: "kimi" },
];

/** `title:state`, with a trailing `~` for a faded placeholder, column by column. */
function line(model: PipelineFlowModel): string[][] {
  const byId = new Map(model.nodes.map((node) => [node.id, node]));
  return model.columns.map((column) =>
    column.nodeIds.map((id) => {
      const node = byId.get(id)!;
      return `${node.title}:${node.state}${node.placeholder ? "~" : ""}`;
    }),
  );
}

function reviewer(slot: number, key: string, start: number, overrides = {}) {
  return session("review", key, start, {
    label: pipelineIndependentReviewLabel(slot),
    ...overrides,
  });
}

describe("pipelineFlowModel", () => {
  test.each(["pending", "running", "failed"] as const)(
    "a %s sessionless retry replaces superseded consolidation history",
    (status) => {
      const pipeline = sessionlessReviewerRetry(status);
      const model = pipelineFlowModel(pipeline);
      const reviewers = model.nodes.filter((node) => node.title === "Reviewer 1");
      expect(reviewers).toHaveLength(1);
      expect(reviewers[0]).toMatchObject({
        state: status === "pending" ? "not-started" : status,
        earlierAttempts: 1,
        placeholder: false,
      });
      expect(reviewers[0]!.reviewer).toBe(pipeline.reviewFanout!.reviewers[0]);
      expect(reviewers[0]!.error).toBe(status === "failed" ? "Retry creation failed" : undefined);
      expect(model.columns.filter((column) => column.kind === "review")).toHaveLength(1);
    },
  );

  test.each([0, 1] as const)(
    "an idle current preparation session stays running while it collects its result in round %d",
    (iteration) => {
      const model = pipelineFlowModel(
        build({
          phase: "preparing-package",
          iteration,
          currentSessionIndex: 1,
          sessions: [
            session(iteration === 0 ? "build" : "rework", "work", 0),
            session("package-preparation", "prep", 60, {
              label: REVIEW_PACKAGE_SESSION_LABEL,
              status: "idle",
              completedAt: undefined,
            }),
          ],
        }),
      );
      expect(model.nodes.find((node) => node.id === "prep")?.state).toBe("running");
    },
  );

  for (const dedicated of [true, false]) {
    test.each(["failed", "incomplete"] as const)(
      `${dedicated ? "dedicated" : "synthetic"} preparation reflects completed validation with %s commands`,
      (status) => {
        const run = validationRun();
        run.results[0] = { ...run.results[0]!, status, exitCode: status === "failed" ? 1 : null };
        const model = pipelineFlowModel(
          build({
            phase: "reviewing",
            sessions: [
              session("build", "work", 0),
              ...(dedicated
                ? [
                    session("package-preparation", "prep", 60, {
                      label: REVIEW_PACKAGE_SESSION_LABEL,
                    }),
                  ]
                : []),
            ],
            validationRun: run,
          }),
        );
        const prep = model.nodes.find((node) => node.kind === "prepare")!;
        expect(prep).toMatchObject({ state: "failed", hasValidation: true, placeholder: false });
        expect(Boolean(prep.session)).toBe(dedicated);
        const outgoing = model.edges.filter((edge) => edge.from === prep.id);
        expect(outgoing.length).toBeGreaterThan(0);
        expect(outgoing.every((edge) => edge.state === "pending")).toBe(true);
      },
    );
  }

  test("live sessionless failures retain reviewer retry metadata while consolidating", () => {
    const failed = {
      id: "failed",
      agent: "claude" as const,
      model: "opus",
      status: "failed" as const,
      error: "Creation failed",
    };
    const model = pipelineFlowModel(
      build({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        reviewFanout: {
          reviewers: [
            failed,
            {
              id: "survivor",
              agent: "codex",
              model: "gpt",
              status: "completed",
              sessionKey: "survivor",
            },
          ],
          consolidation: {
            sessionKey: "consolidation",
            providerSessionId: "consolidation-session",
            requestId: "request",
            state: "sent",
            agent: "claude",
            createdAt: "2026-07-29T00:02:00.000Z",
          },
        },
        sessions: [
          reviewer(1, "survivor", 60, { reviewPassId: "failed", reviewerOutcome: "completed" }),
          session("review", "consolidation", 120, {
            label: "Consolidation",
            reviewPassId: "failed",
            sessionlessReviewers: [
              { id: "failed", slot: 0, agent: "claude", model: "opus", error: "Creation failed" },
            ],
          }),
        ],
      }),
    );
    expect(model.nodes.find((node) => node.id === "reviewer:failed")?.reviewer).toBe(failed);
  });

  test("a retry of a sessionless failure stays in its original pass", () => {
    const model = pipelineFlowModel(
      build({
        phase: "addressing-findings",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          reviewer(1, "survivor", 60, { reviewPassId: "pass", reviewerOutcome: "completed" }),
          session("review", "old-consolidation", 120, {
            label: "Consolidation",
            reviewPassId: "pass",
            superseded: true,
            sessionlessReviewers: [
              { id: "failed", slot: 0, agent: "claude", error: "Creation failed" },
            ],
          }),
          reviewer(0, "retry", 180, { reviewPassId: "pass", reviewerOutcome: "completed" }),
          session("review", "new-consolidation", 240, {
            label: "Consolidation",
            reviewPassId: "pass",
          }),
          session("address-findings", "address", 300),
        ],
      }),
    );
    expect(model.columns.filter((column) => column.kind === "review")).toHaveLength(1);
    expect(model.nodes.find((node) => node.id === "retry")).toMatchObject({
      earlierAttempts: 1,
      state: "complete",
    });
    expect(model.nodes.some((node) => node.id === "reviewer:failed")).toBe(false);
  });

  test("reload preserves sessionless failures in a retired review pass", () => {
    const pipeline = build({
      phase: "addressing-findings",
      reviewers: PANEL.slice(0, 2),
      sessions: [
        session("build", "build", 0),
        reviewer(1, "survivor", 60, { reviewPassId: "pass-1", reviewerOutcome: "completed" }),
        session("review", "consolidation", 120, {
          label: "Consolidation",
          reviewPassId: "pass-1",
          sessionlessReviewers: [
            {
              id: "failed-before-session",
              slot: 0,
              agent: "claude",
              model: "opus",
              error: "Provider session creation failed",
            },
          ],
        }),
        session("address-findings", "address", 180, { status: "running" }),
      ],
    });
    const model = pipelineFlowModel(JSON.parse(JSON.stringify(pipeline)));
    const failed = model.nodes.find((node) => node.id === "reviewer:failed-before-session");
    expect(failed).toMatchObject({
      kind: "reviewer",
      state: "failed",
      agent: "claude",
      model: "opus",
      error: "Provider session creation failed",
    });
    expect(failed?.session).toBeUndefined();
    const pass = pipelineReviewPassNodes(model, failed!.passKey!);
    expect(pass.filter((node) => node.kind === "reviewer")).toHaveLength(2);
    expect(pass.map((node) => node.id)).toContain("consolidation");
    expect(model.columns.find((column) => column.kind === "review")?.nodeIds).toEqual([
      "reviewer:failed-before-session",
      "survivor",
    ]);
  });

  describe("reviewers whose agent could not start", () => {
    const BRIDGE_MISSING = "cursor bridge directory not found: /data/resources/cursor-bridge";
    const view = (node: PipelineFlowModel["nodes"][number], pipeline: BuildPipeline) =>
      pipelineNodeView({
        node,
        pipeline,
        pullRequest: null,
        now: Date.parse(CREATED),
        modelLabel: (_agent, model) => model ?? "default",
        canOpen: false,
        onOpen: () => {},
        contextMenu: null,
      });

    test("the live pass names the reviewer that could not start, with the reason", () => {
      const pipeline = build({
        phase: "reviewing",
        reviewers: [
          { agent: "claude", model: "opus" },
          { agent: "cursor", model: "auto" },
        ],
        reviewFanout: {
          reviewers: [
            {
              id: "running",
              agent: "claude",
              model: "opus",
              status: "running",
              sessionKey: "running",
              providerSessionId: "running-session",
            },
            {
              id: "unstartable",
              agent: "cursor",
              model: "auto",
              status: "failed",
              error: BRIDGE_MISSING,
              startFailed: true,
            },
          ],
        },
        sessions: [reviewer(0, "running", 60, { reviewPassId: "running", status: "running" })],
      });
      const model = pipelineFlowModel(pipeline);
      const node = model.nodes.find((candidate) => candidate.id === "reviewer:unstartable")!;
      expect(node).toMatchObject({ state: "failed", startFailed: true, error: BRIDGE_MISSING });
      expect(view(node, pipeline)).toMatchObject({
        statusLabel: "Could not start",
        statusWord: { text: "could not start", tone: "destructive" },
        error: BRIDGE_MISSING,
      });
      const { failures, panelSize } = pipelineReviewerStartFailures(model);
      expect(failures.map((failure) => failure.id)).toEqual(["reviewer:unstartable"]);
      expect(panelSize).toBe(2);
    });

    test("a reviewer that failed after its session started is not one", () => {
      const pipeline = build({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        reviewFanout: {
          reviewers: [
            {
              id: "failed",
              agent: "claude",
              model: "opus",
              status: "failed",
              error: "The reviewer session failed",
            },
            { id: "pending", agent: "codex", model: "gpt", status: "pending" },
          ],
        },
        sessions: [],
      });
      const model = pipelineFlowModel(pipeline);
      expect(
        model.nodes.find((node) => node.id === "reviewer:failed")?.startFailed,
      ).toBeUndefined();
      expect(pipelineReviewerStartFailures(model).failures).toEqual([]);
    });

    test("a finished pass keeps its sessionless reviewers as unable to start", () => {
      const pipeline = build({
        phase: "addressing-findings",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          reviewer(1, "survivor", 60, { reviewPassId: "pass-1", reviewerOutcome: "completed" }),
          session("review", "consolidation", 120, {
            label: "Consolidation",
            reviewPassId: "pass-1",
            sessionlessReviewers: [
              {
                id: "unstartable",
                slot: 0,
                agent: "cursor",
                error: BRIDGE_MISSING,
                startFailed: true,
              },
            ],
          }),
          session("address-findings", "address", 180, { status: "running" }),
        ],
      });
      const model = pipelineFlowModel(pipeline);
      const node = model.nodes.find((candidate) => candidate.id === "reviewer:unstartable")!;
      expect(node.startFailed).toBe(true);
      expect(view(node, pipeline).statusWord).toEqual({
        text: "could not start",
        tone: "destructive",
      });
      expect(pipelineReviewerStartFailures(model)).toMatchObject({
        failures: [{ id: "reviewer:unstartable", error: BRIDGE_MISSING }],
        panelSize: 2,
      });
    });

    test("a later pass whose panel all started clears the notice", () => {
      const pipeline = build({
        phase: "reviewing",
        iteration: 1,
        reviewers: PANEL.slice(0, 2),
        sessions: [
          reviewer(1, "survivor", 60, { reviewPassId: "pass-1", reviewerOutcome: "completed" }),
          session("review", "consolidation", 120, {
            label: "Consolidation",
            reviewPassId: "pass-1",
            sessionlessReviewers: [
              {
                id: "unstartable",
                slot: 0,
                agent: "cursor",
                error: BRIDGE_MISSING,
                startFailed: true,
              },
            ],
          }),
          session("address-findings", "address", 180),
          reviewer(0, "second-0", 240, {
            reviewPassId: "pass-2",
            iteration: 1,
            status: "running",
          }),
          reviewer(1, "second-1", 240, {
            reviewPassId: "pass-2",
            iteration: 1,
            status: "running",
          }),
        ],
      });
      const model = pipelineFlowModel(pipeline);
      // The first pass's node is still history on the graph.
      expect(model.nodes.find((node) => node.id === "reviewer:unstartable")?.startFailed).toBe(
        true,
      );
      expect(pipelineReviewerStartFailures(model).failures).toEqual([]);
    });
  });

  test.each([false, true])("full panel restart preserves history (legacy=%s)", (legacy) => {
    const pass = (id: string) => (legacy ? {} : { reviewPassId: id });
    const model = pipelineFlowModel(
      build({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          session("build", "build", 0),
          reviewer(0, "pipeline-1:review:0:old-1", 60, pass("old")),
          reviewer(1, "pipeline-1:review:0:old-2", 60, pass("old")),
          session("review", "old-consolidation", 120, { label: "Consolidation", ...pass("old") }),
          reviewer(0, "pipeline-1:review:0:new-1", 180, {
            ...pass("new"),
            status: "running",
            completedAt: undefined,
          }),
          reviewer(1, "pipeline-1:review:0:new-2", 180, {
            ...pass("new"),
            status: "running",
            completedAt: undefined,
          }),
        ],
      }),
    );
    const reviews = model.columns.filter((c) => c.kind === "review");
    expect(reviews).toHaveLength(2);
    const old = pipelineReviewPassNodes(model, reviews[0]!.key);
    const fresh = pipelineReviewPassNodes(model, reviews[1]!.key);
    expect(old.map((n) => n.id)).toContain("old-consolidation");
    expect(old.filter((n) => n.kind === "reviewer")).toHaveLength(2);
    expect(fresh.some((n) => n.id === "old-consolidation")).toBe(false);
    expect(fresh.filter((n) => n.kind === "reviewer")).toHaveLength(2);
  });

  test("a full panel relaunched before its first session does not replace the previous panel", () => {
    const model = pipelineFlowModel(
      build({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          reviewer(0, "old-1", 60, { reviewPassId: "old", reviewerOutcome: "cancelled" }),
          reviewer(1, "old-2", 60, { reviewPassId: "old", reviewerOutcome: "failed" }),
        ],
        reviewFanout: {
          reviewers: [
            { id: "new", agent: "claude", model: "opus", status: "pending" },
            { id: "new-2", agent: "codex", model: "gpt", status: "pending" },
          ],
        },
      }),
    );
    expect(model.columns.filter((c) => c.kind === "review")).toHaveLength(2);
    expect(model.nodes.some((n) => n.id === "old-1")).toBe(true);
    expect(model.nodes.some((n) => n.id === "old-2")).toBe(true);
  });

  test("a single reviewer retry stays in its durable panel", () => {
    const model = pipelineFlowModel(
      build({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          reviewer(0, "old", 60, { reviewPassId: "panel", reviewerOutcome: "failed" }),
          reviewer(1, "peer", 60, { reviewPassId: "panel", reviewerOutcome: "completed" }),
          reviewer(0, "old:attempt-2", 180, {
            reviewPassId: "panel",
            status: "running",
            completedAt: undefined,
          }),
        ],
      }),
    );
    expect(model.columns.filter((c) => c.kind === "review")).toHaveLength(1);
    expect(model.nodes.find((n) => n.id === "old:attempt-2")?.earlierAttempts).toBe(1);
  });

  test("discarded consolidation stays cancelled and loses its accepted report", () => {
    const model = pipelineFlowModel(
      build({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          reviewer(0, "rev-1", 60, { reviewPassId: "panel", reviewerOutcome: "completed" }),
          reviewer(1, "rev-2", 60, { reviewPassId: "panel", reviewerOutcome: "failed" }),
          session("review", "discarded", 120, {
            label: "Consolidation",
            reviewPassId: "panel",
            superseded: true,
          }),
        ],
        reviewFanout: {
          reviewers: [
            {
              id: "panel",
              agent: "claude",
              model: "opus",
              status: "completed",
              sessionKey: "rev-1",
            },
            { id: "r2", agent: "codex", model: "gpt", status: "pending" },
          ],
        },
      }),
    );
    expect(model.nodes.find((n) => n.id === "discarded")).toMatchObject({
      state: "cancelled",
      issueCounts: undefined,
    });
  });

  test("Address handoff ignores leftover live fanout and preserves its completed pass", () => {
    const model = pipelineFlowModel(
      build({
        phase: "addressing-findings",
        reviewers: PANEL.slice(0, 2),
        currentSessionIndex: 3,
        sessions: [
          reviewer(0, "rev-1", 60),
          reviewer(1, "rev-2", 60),
          session("review", "consolidation", 120, { label: "Consolidation" }),
          session("address-findings", "address", 180, {
            status: "running",
            completedAt: undefined,
          }),
        ],
        reviewFanout: {
          reviewers: [
            { id: "r1", agent: "claude", model: "opus", status: "completed", sessionKey: "rev-1" },
            { id: "r2", agent: "codex", model: "gpt", status: "completed", sessionKey: "rev-2" },
          ],
          consolidation: {
            sessionKey: "consolidation",
            providerSessionId: "sdk",
            requestId: "request",
            state: "prepared",
            agent: "claude",
            createdAt: "2026-07-29T00:00:00.000Z",
          },
        },
      }),
    );
    expect(model.columns.filter((c) => c.kind === "review")).toHaveLength(1);
    expect(model.nodes.find((n) => n.id === "consolidation")?.state).toBe("complete");
  });

  test("a clean panel review goes from Consolidation straight to Verify", () => {
    const clean = { ...TEST_STRUCTURED_REVIEW_REPORT, issues: [], testCoverageGaps: [] };
    const model = pipelineFlowModel(
      build({
        phase: "verifying",
        reviewers: PANEL.slice(0, 2),
        currentSessionIndex: 4,
        structuredReview: clean,
        sessions: [
          session("build", "build", 0),
          session("package-preparation", "prep", 60, { label: REVIEW_PACKAGE_SESSION_LABEL }),
          reviewer(0, "rev-1", 120),
          reviewer(1, "rev-2", 120),
          session("review", "consolidation", 180, {
            label: "Consolidation",
            reviewReport: clean,
          }),
          session("verify", "verify", 240, { status: "running", completedAt: undefined }),
        ],
        // Left over for the moment between opening Verify and dropping it.
        reviewFanout: {
          reviewers: [
            { id: "r1", agent: "claude", model: "opus", status: "completed", sessionKey: "rev-1" },
            { id: "r2", agent: "codex", model: "gpt", status: "completed", sessionKey: "rev-2" },
          ],
          report: clean,
        },
      }),
    );
    expect(line(model)).toEqual([
      ["Ticket:complete"],
      ["Setup:complete"],
      ["Build:complete"],
      ["Prepare:complete"],
      ["Reviewer 1:complete", "Reviewer 2:complete"],
      ["Consolidation:complete"],
      ["Verify:running"],
      ["PR:not-started~"],
      ["PR status:not-started~"],
      ["Notes:not-started~"],
    ]);
  });

  test("historical failures keep only their own error", () => {
    const model = pipelineFlowModel(
      build({
        phase: "failed",
        error: "Verify failed",
        currentSessionIndex: 3,
        failureContext: {
          phase: "verifying",
          kind: "stage-transition",
          sessionId: "verify-session",
        },
        sessions: [
          session("build", "first-build", 0, { status: "error", error: "Build failed" }),
          session("review", "old-consolidation", 60, { label: "Consolidation", status: "error" }),
          session("build", "build-retry", 120),
          session("verify", "verify", 180, { status: "error" }),
        ],
      }),
    );
    expect(model.nodes.find((n) => n.id === "first-build")?.error).toBe("Build failed");
    expect(model.nodes.find((n) => n.id === "old-consolidation")?.error).toBeUndefined();
    expect(model.nodes.find((n) => n.id === "verify")?.error).toBe("Verify failed");
  });

  test("live consolidation falls back to the configured model and effort on old sessions", () => {
    const model = pipelineFlowModel(
      build({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          reviewer(0, "rev-1", 60),
          reviewer(1, "rev-2", 60),
          session("review", "consolidation", 120, { label: "Consolidation" }),
        ],
        reviewFanout: {
          reviewers: [
            { id: "r1", agent: "claude", model: "opus", status: "completed", sessionKey: "rev-1" },
            { id: "r2", agent: "codex", model: "gpt", status: "completed", sessionKey: "rev-2" },
          ],
          consolidation: {
            sessionKey: "consolidation",
            providerSessionId: "sdk",
            requestId: "request",
            state: "prepared",
            agent: "claude",
            model: "opus",
            reasoningEffort: "high",
            createdAt: "2026-07-29T00:00:00.000Z",
          },
        },
      }),
    );
    expect(model.nodes.find((n) => n.id === "consolidation")).toMatchObject({
      model: "opus",
      reasoningEffort: "high",
    });
  });

  test("failed preparation carries the failure without a synthetic Fix or another Prepare", () => {
    const model = pipelineFlowModel(
      build({
        phase: "failed",
        reviewers: PANEL,
        error: "Preparation failed",
        currentSessionIndex: 1,
        failureContext: { phase: "reworking", kind: "stage-transition", sessionId: "prep-session" },
        sessions: [
          session("build", "build", 0),
          session("package-preparation", "prep", 60, {
            label: REVIEW_PACKAGE_SESSION_LABEL,
            status: "error",
          }),
        ],
      }),
    );
    expect(model.nodes.filter((n) => n.kind === "prepare")).toHaveLength(1);
    expect(model.nodes.some((n) => n.kind === "fix")).toBe(false);
    expect(model.nodes.find((n) => n.id === "prep")).toMatchObject({
      state: "failed",
      error: "Preparation failed",
    });
  });

  test("review startup failure has no empty columns and remains connected", () => {
    const model = pipelineFlowModel(
      build({
        phase: "failed",
        reviewers: PANEL,
        error: "Settings unavailable",
        failureContext: { phase: "reviewing", kind: "stage-transition" },
        sessions: [session("build", "build", 0)],
      }),
    );
    expect(model.columns.every((column) => column.nodeIds.length > 0)).toBe(true);
    for (let index = 1; index < model.columns.length; index++) {
      expect(
        model.edges.some(
          (edge) =>
            model.columns[index - 1]!.nodeIds.includes(edge.from) &&
            model.columns[index]!.nodeIds.includes(edge.to),
        ),
      ).toBe(true);
    }
    expect(model.nodes.find((n) => n.id.endsWith(":startup"))).toMatchObject({
      kind: "review",
      state: "failed",
      error: "Settings unavailable",
    });
  });

  test("a new pipeline shows Ticket and Setup, then every definite step faded", () => {
    const model = pipelineFlowModel(build({ phase: "waiting-for-setup", sessions: [] }));
    expect(line(model)).toEqual([
      ["Ticket:complete"],
      ["Setup:running"],
      ["Build:not-started~"],
      ["Review:not-started~"],
      ["Verify:not-started~"],
      ["PR:not-started~"],
      ["PR status:not-started~"],
      ["Notes:not-started~"],
    ]);
    // Address, Fix and conflict resolution only appear once they start.
    expect(model.nodes.some((node) => ["address", "fix", "conflicts"].includes(node.kind))).toBe(
      false,
    );
  });

  test("a fan-out pipeline shows its preparation, every reviewer and consolidation ahead", () => {
    const model = pipelineFlowModel(
      build({
        phase: "building",
        reviewers: PANEL,
        sessions: [session("build", "build", 0, { status: "running", completedAt: undefined })],
      }),
    );
    expect(line(model)).toEqual([
      ["Ticket:complete"],
      ["Setup:complete"],
      ["Build:running"],
      ["Prepare:not-started~"],
      ["Reviewer 1:not-started~", "Reviewer 2:not-started~", "Reviewer 3:not-started~"],
      ["Consolidation:not-started~"],
      ["Verify:not-started~"],
      ["PR:not-started~"],
      ["PR status:not-started~"],
      ["Notes:not-started~"],
    ]);
    const placeholderReviewer = model.nodes.find((node) => node.title === "Reviewer 2");
    expect(placeholderReviewer).toMatchObject({ agent: "codex", model: "gpt-6.1" });
  });

  test("repeated passes run to the right as new nodes, never looping back", () => {
    const model = pipelineFlowModel(
      build({
        phase: "verifying",
        iteration: 1,
        currentSessionIndex: 6,
        sessions: [
          session("build", "build", 0),
          session("review", "review", 60, { label: "Review Session" }),
          session("address-findings", "address", 120),
          session("verify", "verify", 180),
          session("rework", "fix", 240, { iteration: 1 }),
          session("review", "review-2", 300, { iteration: 1, label: "Review Session" }),
          session("verify", "verify-2", 360, {
            iteration: 1,
            status: "running",
            completedAt: undefined,
          }),
        ],
      }),
    );
    expect(line(model)).toEqual([
      ["Ticket:complete"],
      ["Setup:complete"],
      ["Build:complete"],
      ["Review:complete"],
      ["Address Findings:complete"],
      ["Verify:complete"],
      ["Rework:complete"],
      ["Review 2:complete"],
      ["Verify 2:running"],
      ["PR:not-started~"],
      ["PR status:not-started~"],
      ["Notes:not-started~"],
    ]);
    expect(model.columns.map((column) => column.label)).toEqual([
      "Ticket",
      "Setup",
      "Build",
      "Review",
      "Address Findings",
      "Verify",
      "Rework",
      "Review 2",
      "Verify 2",
      "PR",
      "PR status",
      "Notes",
    ]);
    // Every edge runs from one column to the next one.
    const columnOf = new Map<string, number>();
    model.columns.forEach((column, index) =>
      column.nodeIds.forEach((id) => columnOf.set(id, index)),
    );
    for (const edge of model.edges) {
      expect(columnOf.get(edge.to)! - columnOf.get(edge.from)!).toBe(1);
    }
  });

  test("projects the live fan-out: queue position, admission and failures", () => {
    const reviewers: ReviewerRecord[] = [
      {
        id: "r1",
        agent: "claude",
        model: "opus",
        status: "running",
        sessionKey: "rev-1",
        providerSessionId: "rev-1-session",
      },
      {
        id: "r2",
        agent: "codex",
        model: "gpt",
        status: "failed",
        error: "Provider exited\nwith a trace",
        sessionKey: "rev-2",
        providerSessionId: "rev-2-session",
      },
      {
        id: "r3",
        agent: "pi",
        model: "kimi",
        status: "pending",
        admissionState: "queued",
        queuePosition: 1,
      },
    ];
    const model = pipelineFlowModel(
      build({
        phase: "reviewing",
        reviewers: PANEL,
        reviewFanout: { reviewers },
        sessions: [
          session("build", "build", 0),
          session("package-preparation", "prep", 60, { label: REVIEW_PACKAGE_SESSION_LABEL }),
          reviewer(0, "rev-1", 120, { status: "running", completedAt: undefined }),
          reviewer(1, "rev-2", 120),
        ],
        validationRun: validationRun(),
      }),
    );
    expect(line(model).slice(3)).toEqual([
      ["Prepare:complete"],
      ["Reviewer 1:running", "Reviewer 2:failed", "Reviewer 3:not-started"],
      ["Consolidation:not-started~"],
      ["Verify:not-started~"],
      ["PR:not-started~"],
      ["PR status:not-started~"],
      ["Notes:not-started~"],
    ]);
    const prepare = model.nodes.find((node) => node.kind === "prepare")!;
    expect(prepare.hasValidation).toBe(true);
    const failed = model.nodes.find((node) => node.title === "Reviewer 2")!;
    expect(failed.error).toBe("Provider exited\nwith a trace");
    const queued = model.nodes.find((node) => node.title === "Reviewer 3")!;
    expect(queued.reviewer?.queuePosition).toBe(1);
    expect(queued.placeholder).toBe(false);
    // A queued reviewer waits for admission, not input: its edge stays pending.
    expect(model.edges.find((edge) => edge.to === queued.id)?.state).toBe("pending");
  });

  test("keeps a retired pass's reviewer outcomes and issue counts from the sessions", () => {
    const model = pipelineFlowModel(
      build({
        phase: "addressing-findings",
        reviewers: PANEL.slice(0, 2),
        currentSessionIndex: 4,
        sessions: [
          session("build", "build", 0),
          reviewer(0, "rev-1", 60, {
            reviewerOutcome: "completed",
            reviewIssueCounts: { P0: 1, P1: 0, P2: 2 },
          }),
          reviewer(1, "rev-2", 60, { reviewerOutcome: "failed", error: "Out of credit" }),
          session("review", "consolidation", 120, {
            label: "Consolidation",
            reviewReport: TEST_STRUCTURED_REVIEW_REPORT,
          }),
          session("address-findings", "address", 180, {
            status: "running",
            completedAt: undefined,
          }),
        ],
      }),
    );
    const byTitle = new Map(model.nodes.map((node) => [node.title, node]));
    expect(byTitle.get("Reviewer 1")?.issueCounts).toEqual({ P0: 1, P1: 0, P2: 2 });
    expect(byTitle.get("Reviewer 2")).toMatchObject({ state: "failed", error: "Out of credit" });
    expect(byTitle.get("Consolidation")?.issueCounts).toBeDefined();
    expect(byTitle.get("Address Findings")?.state).toBe("running");
  });

  test("a retried reviewer replaces its failed attempt in the same slot", () => {
    const model = pipelineFlowModel(
      build({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        reviewFanout: {
          reviewers: [
            { id: "r1", agent: "claude", model: "opus", status: "completed", sessionKey: "rev-1" },
            {
              id: "r2",
              agent: "codex",
              model: "gpt",
              status: "pending",
              admissionState: "admitting",
            },
          ],
        },
        sessions: [
          session("build", "build", 0),
          reviewer(0, "rev-1", 60, { reviewerOutcome: "completed" }),
          reviewer(1, "rev-2", 60, { reviewerOutcome: "failed", error: "boom" }),
        ],
      }),
    );
    const slot = model.nodes.filter((node) => node.title === "Reviewer 2");
    expect(slot).toHaveLength(1);
    expect(slot[0]).toMatchObject({ state: "not-started", earlierAttempts: 1 });
    expect(slot[0]!.reviewer?.admissionState).toBe("admitting");
  });

  test("a fan-out that failed without consolidating carries the failure on consolidation", () => {
    const model = pipelineFlowModel(
      build({
        phase: "failed",
        error: "No reviewer produced a valid report",
        failureContext: { phase: "reviewing", kind: "stage-transition" },
        reviewers: PANEL.slice(0, 2),
        reviewFanout: {
          reviewers: [
            { id: "r1", agent: "claude", model: "opus", status: "failed", sessionKey: "rev-1" },
            { id: "r2", agent: "codex", model: "gpt", status: "failed", sessionKey: "rev-2" },
          ],
        },
        sessions: [
          session("build", "build", 0),
          reviewer(0, "rev-1", 60),
          reviewer(1, "rev-2", 60),
        ],
      }),
    );
    // The reviewers failed on their own records, so the stage keeps its error
    // on the reviewers; nothing extra is invented.
    expect(model.nodes.filter((node) => node.state === "failed").map((node) => node.title)).toEqual(
      ["Reviewer 1", "Reviewer 2"],
    );
    const consolidation = model.nodes.find((node) => node.kind === "consolidation");
    expect(consolidation?.state).toBe("not-started");
  });

  test("a stage that failed before its session existed gets a failed node of its own", () => {
    const model = pipelineFlowModel(
      build({
        phase: "failed",
        error: "Could not start the verifier",
        failureContext: { phase: "verifying", kind: "stage-transition" },
        sessions: [
          session("build", "build", 0),
          session("review", "review", 60, { label: "Review Session" }),
        ],
      }),
    );
    const verify = model.nodes.find((node) => node.kind === "verify" && !node.placeholder);
    expect(verify).toMatchObject({ state: "failed", error: "Could not start the verifier" });
  });

  test.each(["verifying", "creating-pr"] as const)(
    "historical reviewer failure cannot mask %s startup failure",
    (phase) => {
      const model = pipelineFlowModel(
        build({
          phase: "failed",
          error: "Could not start next stage",
          failureContext: { phase, kind: "stage-transition" },
          reviewers: PANEL.slice(0, 2),
          sessions: [
            session("build", "build", 0),
            reviewer(0, "rev-1", 60, { reviewerOutcome: "completed" }),
            reviewer(1, "rev-2", 60, { reviewerOutcome: "failed", error: "Old failure" }),
            session("review", "consolidation", 120, { label: "Consolidation" }),
            ...(phase === "creating-pr" ? [session("verify", "verify", 180)] : []),
          ],
        }),
      );
      expect(
        model.nodes.find((node) => node.kind === (phase === "verifying" ? "verify" : "ship")),
      ).toMatchObject({
        placeholder: false,
        state: "failed",
        error: "Could not start next stage",
      });
      expect(model.nodes.find((node) => node.id === "rev-2")?.state).toBe("failed");
    },
  );

  test.each(["planned", "running", "completed", "cancelled", "failed"] as const)(
    "dedicated preparation carries %s validation status and completion time",
    (status) => {
      const run = validationRun({
        status,
        completedAt:
          status === "planned" || status === "running" ? undefined : "2026-07-29T00:04:00.000Z",
        error: status === "failed" ? "Runner died" : undefined,
      });
      const model = pipelineFlowModel(
        build({
          phase: "reviewing",
          reviewers: PANEL,
          sessions: [
            session("build", "build", 0),
            session("package-preparation", "prep", 60, { label: REVIEW_PACKAGE_SESSION_LABEL }),
          ],
          validationRun: run,
        }),
      );
      const prep = model.nodes.find((node) => node.id === "prep")!;
      expect(prep).toMatchObject({
        state:
          status === "planned" || status === "running"
            ? "running"
            : status === "completed"
              ? "complete"
              : status,
        hasValidation: true,
        completedAt: run.completedAt,
      });
      expect(prep.session?.sessionKey).toBe("prep");
      if (status === "failed") expect(prep.error).toBe("Runner died");
    },
  );

  test("a completed stage with no recorded end ends when the next stage started", () => {
    const at = (seconds: number) => new Date(Date.parse(CREATED) + seconds * 1_000).toISOString();
    const model = pipelineFlowModel(
      build({
        phase: "verifying",
        reviewers: PANEL,
        currentSessionIndex: 4,
        sessions: [
          session("build", "build", 0, { completedAt: undefined }),
          session("package-preparation", "prep", 60, {
            label: REVIEW_PACKAGE_SESSION_LABEL,
            completedAt: undefined,
          }),
          reviewer(0, "rev-1", 125),
          reviewer(1, "rev-2", 120),
          session("address-findings", "address", 400, { completedAt: undefined }),
          session("verify", "verify", 500, { status: "running", completedAt: undefined }),
        ],
        validationRun: validationRun({ startedAt: at(70), completedAt: at(110) }),
      }),
    );
    const node = (id: string) => model.nodes.find((candidate) => candidate.id === id)!;
    expect(node("build").completedAt).toBe(at(60));
    // The validation run's own end wins over the next stage's start.
    expect(node("prep").completedAt).toBe(at(110));
    // A recorded end is kept.
    expect(node("rev-1").completedAt).toBe(at(175));
    expect(node("address").completedAt).toBe(at(500));
    expect(node("verify").completedAt).toBeUndefined();
    // The record itself is not rewritten.
    expect(node("build").session?.completedAt).toBeUndefined();
  });

  test.each(["build", "prepare"] as const)(
    "%s remains bounded by the first reviewer attempt after retries collapse",
    (kind) => {
      const model = pipelineFlowModel(
        build({
          phase: "complete",
          reviewers: PANEL.slice(0, 2),
          sessions: [
            session(kind === "build" ? "build" : "rework", "before", 0, {
              ...(kind === "prepare" ? { label: REVIEW_PACKAGE_SESSION_LABEL } : {}),
              completedAt: undefined,
            }),
            reviewer(0, "survivor", 60, {
              reviewPassId: "panel",
              reviewerOutcome: "completed",
              completedAt: undefined,
            }),
            reviewer(1, "old", 50, { reviewPassId: "panel", reviewerOutcome: "failed" }),
            session("review", "discarded", 120, {
              label: "Consolidation",
              reviewPassId: "panel",
              superseded: true,
            }),
            reviewer(1, "retry", 180, {
              reviewPassId: "panel",
              reviewerOutcome: "completed",
              completedAt: undefined,
            }),
            session("review", "consolidation", 240, {
              label: "Consolidation",
              reviewPassId: "panel",
            }),
          ],
        }),
      );
      expect(model.nodes.some((node) => node.id === "old" || node.id === "discarded")).toBe(false);
      expect(model.nodes.find((node) => node.id === "before")?.completedAt).toBe(
        new Date(Date.parse(CREATED) + 50_000).toISOString(),
      );
      // Neither the first consolidation nor its replacement is an exact reviewer end.
      for (const id of ["survivor", "retry"]) {
        expect(model.nodes.find((node) => node.id === id)).toMatchObject({ state: "complete" });
        expect(model.nodes.find((node) => node.id === id)?.completedAt).toBeUndefined();
      }
    },
  );

  test("a missing reviewer start still bounds preparation by the original consolidation", () => {
    const model = pipelineFlowModel(
      build({
        phase: "complete",
        reviewers: PANEL.slice(0, 1),
        sessions: [
          session("package-preparation", "prep", 0, {
            label: REVIEW_PACKAGE_SESSION_LABEL,
            completedAt: undefined,
          }),
          reviewer(0, "old", 60, {
            startedAt: undefined,
            reviewPassId: "panel",
            reviewerOutcome: "failed",
          }),
          session("review", "discarded", 120, {
            label: "Consolidation",
            reviewPassId: "panel",
            superseded: true,
          }),
          reviewer(0, "retry", 180, {
            startedAt: undefined,
            reviewPassId: "panel",
            reviewerOutcome: "completed",
          }),
          session("review", "consolidation", 240, {
            label: "Consolidation",
            reviewPassId: "panel",
          }),
        ],
      }),
    );
    expect(model.nodes.some((node) => node.id === "discarded")).toBe(false);
    expect(model.nodes.find((node) => node.id === "prep")?.completedAt).toBe(
      new Date(Date.parse(CREATED) + 120_000).toISOString(),
    );
  });

  test("parallel reviewers without recorded ends keep their durations unknown", () => {
    const model = pipelineFlowModel(
      build({
        phase: "complete",
        reviewers: PANEL,
        sessions: [
          reviewer(0, "first", 60, { completedAt: undefined }),
          reviewer(1, "second", 75, { completedAt: undefined }),
          reviewer(2, "recorded", 80),
          session("review", "consolidation", 240, { label: "Consolidation" }),
        ],
      }),
    );
    for (const id of ["first", "second"]) {
      expect(model.nodes.find((node) => node.id === id)).toMatchObject({ state: "complete" });
      expect(model.nodes.find((node) => node.id === id)?.completedAt).toBeUndefined();
    }
    expect(model.nodes.find((node) => node.id === "recorded")?.completedAt).toBe(
      new Date(Date.parse(CREATED) + 130_000).toISOString(),
    );
  });

  test.each([undefined, "invalid"])(
    "inference skips a column with start %s and uses the nearest started successor",
    (startedAt) => {
      const model = pipelineFlowModel(
        build({
          phase: "complete",
          sessions: [
            session("build", "build", 0, { completedAt: undefined }),
            session("review", "unknown-start", 60, { startedAt }),
            session("address-findings", "address", 180),
            // A legacy clock skew must not move Build's boundary past Address.
            session("verify", "verify", 120),
          ],
        }),
      );
      expect(model.nodes.find((node) => node.id === "build")?.completedAt).toBe(
        new Date(Date.parse(CREATED) + 180_000).toISOString(),
      );
    },
  );

  test("a completed final PR stage without a successor start keeps its end unknown", () => {
    const model = pipelineFlowModel(
      build({
        phase: "complete",
        sessions: [session("pr", "ship", 60, { completedAt: undefined })],
      }),
    );
    expect(model.nodes.find((node) => node.id === "ship")).toMatchObject({ state: "complete" });
    expect(model.nodes.find((node) => node.id === "ship")?.completedAt).toBeUndefined();
  });

  test("failed and stopped stages are not given an end they never recorded", () => {
    const model = pipelineFlowModel(
      build({
        phase: "verifying",
        currentSessionIndex: 2,
        sessions: [
          session("build", "build", 0, { status: "error", completedAt: undefined }),
          session("build", "rebuild", 3_600, { superseded: true, completedAt: undefined }),
          session("verify", "verify", 7_200, { status: "running", completedAt: undefined }),
        ],
      }),
    );
    expect(model.nodes.find((node) => node.id === "build")).toMatchObject({ state: "failed" });
    expect(model.nodes.find((node) => node.id === "build")?.completedAt).toBeUndefined();
    expect(model.nodes.find((node) => node.id === "rebuild")?.completedAt).toBeUndefined();
  });

  test.each(["build", "fix"] as const)(
    "single-review %s validation continues at Review without a Build placeholder",
    (phase) => {
      const model = pipelineFlowModel(
        build({
          phase: "reviewing",
          iteration: phase === "fix" ? 1 : 0,
          sessions: [
            session(phase === "fix" ? "rework" : "build", phase, 0, {
              iteration: phase === "fix" ? 1 : 0,
            }),
          ],
          validationRun: validationRun({ status: "running", completedAt: undefined }),
        }),
      );
      expect(model.columns.map((column) => column.kind)).toEqual([
        "ticket",
        "setup",
        phase,
        "prepare",
        "review",
        "verify",
        "ship",
        "pr",
        "notes",
      ]);
      expect(model.nodes.some((node) => node.kind === "build" && node.placeholder)).toBe(false);
    },
  );

  test("cancelled and paused pipelines mark the step they stopped in", () => {
    const cancelled = pipelineFlowModel(
      build({
        phase: "failed",
        error: "Build cancelled",
        currentSessionIndex: 0,
        sessions: [session("build", "build", 0, { completedAt: undefined })],
      }),
    );
    expect(cancelled.nodes.find((node) => node.kind === "build")?.state).toBe("cancelled");
    expect(cancelled.nodes.some((node) => node.placeholder)).toBe(false);
    expect(cancelled.nodes.some((node) => node.kind === "pr")).toBe(false);

    const paused = pipelineFlowModel(
      build({
        phase: "paused",
        pausedFromPhase: "building",
        currentSessionIndex: 0,
        sessions: [session("build", "build", 0, { completedAt: undefined })],
      }),
    );
    expect(paused.nodes.find((node) => node.kind === "build")?.state).toBe("paused");
    expect(paused.nodes.some((node) => node.placeholder)).toBe(true);
  });

  test("the PR status node shows the environment's PR only once the pipeline reached the PR stage", () => {
    const pullRequest = {
      url: "https://github.com/acme/app/pull/12",
      state: "open" as const,
      checks: { passed: 3, total: 4, pending: 1 },
    };
    const early = pipelineFlowModel(
      build({ phase: "building", sessions: [session("build", "build", 0)] }),
      pullRequest,
    );
    expect(early.nodes.findLast((node) => node.kind === "pr")).toMatchObject({
      kind: "pr",
      state: "not-started",
      placeholder: true,
    });

    const shipped = pipelineFlowModel(
      build({
        phase: "complete",
        currentSessionIndex: 1,
        sessions: [session("build", "build", 0), session("pr", "pr", 60)],
      }),
      pullRequest,
    );
    expect(line(shipped)).toEqual([
      ["Ticket:complete"],
      ["Setup:complete"],
      ["Build:complete"],
      ["PR:complete"],
      ["PR status:complete"],
      ["Notes:complete"],
    ]);
    const closed = pipelineFlowModel(
      build({ phase: "complete", sessions: [session("pr", "pr", 0)] }),
      { ...pullRequest, state: "closed" },
    );
    expect(closed.nodes.findLast((node) => node.kind === "pr")?.state).toBe("cancelled");
  });

  describe("a run that ends without a pull request", () => {
    const decidedAt = "2026-11-02T00:00:00.000Z";
    const pushSession = () => ({
      ...session("pr", "push", 60),
      label: BRANCH_PUSH_SESSION_LABEL,
    });
    const pullRequest = {
      url: "https://github.com/acme/repo/pull/1",
      state: "open" as const,
      checks: null,
    };

    test("push-no-pr shows a Push step and no PR ahead", () => {
      const model = pipelineFlowModel(
        build({ sessions: [session("build", "build", 0)], deliveryPolicy: "push-no-pr" }),
      );
      const last = model.nodes.slice(-3, -1);
      expect(last.map((node) => node.title)).toEqual(["Push", "No PR"]);
      expect(last.every((node) => node.placeholder)).toBe(true);
      expect(last[1]?.noPullRequest).toBe("push-no-pr");
      expect(model.columns.find((column) => column.kind === "ship")?.label).toBe("Push");
    });

    test("commit-only shows no PR stage ahead and ends at the outcome", () => {
      const model = pipelineFlowModel(
        build({ sessions: [session("build", "build", 0)], deliveryPolicy: "commit-only" }),
      );
      expect(model.nodes.some((node) => node.kind === "ship")).toBe(false);
      expect(model.nodes.findLast((node) => node.kind === "pr")).toMatchObject({
        title: "No PR",
        noPullRequest: "commit-only",
      });
    });

    test("a finished push reads as complete with no pull request", () => {
      const pipeline = build({
        phase: "complete",
        sessions: [session("build", "build", 0), pushSession()],
        delivery: { policy: "push-no-pr", decidedAt },
      });
      const model = pipelineFlowModel(pipeline, pullRequest);
      expect(line(model).slice(-3, -1)).toEqual([["Push:complete"], ["No PR:complete"]]);
      const node = model.nodes.findLast((node) => node.kind === "pr")!;
      expect(
        pipelineNodeView({
          node,
          pipeline,
          pullRequest,
          now: 0,
          modelLabel: () => "",
          canOpen: false,
          onOpen: () => undefined,
          contextMenu: null,
        }).detail,
      ).toBe("Branch pushed, no PR opened");
    });

    test("the decision wins over a later edit of the last-seen policy", () => {
      const model = pipelineFlowModel(
        build({
          phase: "creating-pr",
          sessions: [session("build", "build", 0), session("pr", "ship", 60)],
          deliveryPolicy: "push-no-pr",
          delivery: { policy: "open-pr", decidedAt },
        }),
      );
      expect(model.nodes.findLast((node) => node.kind === "pr")).toMatchObject({
        title: "PR status",
      });
      expect(model.nodes.findLast((node) => node.kind === "pr")?.noPullRequest).toBeUndefined();
    });
  });

  describe("the Notes step", () => {
    const notes = (model: ReturnType<typeof pipelineFlowModel>) =>
      model.nodes.find((node) => node.kind === "notes");

    test("is always last, ahead of the run until the run is done", () => {
      const model = pipelineFlowModel(build({ sessions: [session("build", "build", 0)] }));
      expect(model.nodes.at(-1)).toMatchObject({
        kind: "notes",
        state: "not-started",
        placeholder: true,
      });
      expect(model.edges.at(-1)?.to).toBe(model.nodes.at(-1)!.id);
    });

    test("is done when the run is, whether or not it opened a pull request", () => {
      for (const delivery of ["open-pr", "commit-only"] as const) {
        const model = pipelineFlowModel(
          build({
            phase: "complete",
            sessions: [session("build", "build", 0)],
            delivery: { policy: delivery, decidedAt: CREATED },
          }),
        );
        expect(notes(model)).toMatchObject({ state: "complete", placeholder: false });
      }
    });

    test("stays readable on a failed run, and a cancelled run that never shipped has none", () => {
      const failed = pipelineFlowModel(
        build({ phase: "failed", error: "Verify failed", sessions: [session("verify", "v", 0)] }),
      );
      expect(notes(failed)).toMatchObject({ state: "not-started", placeholder: true });
      const cancelled = pipelineFlowModel(
        build({ phase: "failed", error: "Build cancelled", sessions: [session("build", "b", 0)] }),
      );
      expect(notes(cancelled)).toBeUndefined();
    });
  });

  test("conflict resolution appears after the PR stage only once it runs", () => {
    const model = pipelineFlowModel(
      build({
        phase: "resolving-conflicts",
        currentSessionIndex: 2,
        sessions: [
          session("build", "build", 0),
          session("pr", "pr", 60),
          session("resolve-conflicts", "conflicts", 120, {
            status: "running",
            completedAt: undefined,
          }),
        ],
      }),
    );
    expect(line(model).slice(3)).toEqual([
      ["PR:complete"],
      ["Resolve conflicts:running"],
      ["PR status:not-started~"],
      ["Notes:not-started~"],
    ]);
  });

  test("an older pipeline without the outcome fields renders from what it has", () => {
    const model = pipelineFlowModel(
      build({
        phase: "complete",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          session("build", "build", 0, { agent: undefined }),
          reviewer(0, "rev-1", 60),
          reviewer(1, "rev-2", 60, { status: "error" }),
          session("review", "consolidation", 120, { label: "Consolidation" }),
          session("verify", "verify", 180),
        ],
      }),
    );
    expect(line(model)[3]).toEqual(["Reviewer 1:complete", "Reviewer 2:failed"]);
    expect(model.nodes.find((node) => node.kind === "build")?.agent).toBe("codex");
    expect(model.nodes.some((node) => node.placeholder)).toBe(false);
  });

  test("falls back to the configured reviewer model and the pipeline's report", () => {
    const model = pipelineFlowModel(
      build({
        phase: "addressing-findings",
        reviewers: PANEL.slice(0, 2),
        structuredReview: TEST_STRUCTURED_REVIEW_REPORT,
        structuredReviewRequestId: "request-1",
        sessions: [session("build", "build", 0), reviewer(1, "rev-2", 60, { model: undefined })],
      }),
    );
    expect(model.nodes.find((node) => node.title === "Reviewer 2")?.model).toBe("gpt-6.1");

    const classic = pipelineFlowModel(
      build({
        phase: "addressing-findings",
        structuredReview: TEST_STRUCTURED_REVIEW_REPORT,
        structuredReviewRequestId: "request-1",
        sessions: [
          session("build", "build", 0),
          session("review", "review", 60, {
            label: "Review Session",
            structuredRequestId: "request-1",
          }),
        ],
      }),
    );
    const total = TEST_STRUCTURED_REVIEW_REPORT.issues.length;
    const counts = classic.nodes.find((node) => node.kind === "review")?.issueCounts;
    expect(counts && counts.P0 + counts.P1 + counts.P2).toBe(total);
  });

  test("narrows to one review pass with its preparation", () => {
    const model = pipelineFlowModel(
      build({
        phase: "addressing-findings",
        reviewers: PANEL.slice(0, 2),
        sessions: [
          session("build", "build", 0),
          session("package-preparation", "prep", 30, { label: REVIEW_PACKAGE_SESSION_LABEL }),
          reviewer(0, "rev-1", 60),
          reviewer(1, "rev-2", 60),
          session("review", "consolidation", 120, { label: "Consolidation" }),
          session("address-findings", "address", 180),
        ],
      }),
    );
    const passKey = model.nodes.find((node) => node.kind === "reviewer")!.passKey!;
    expect(pipelineReviewPassNodes(model, passKey).map((node) => node.title)).toEqual([
      "Prepare",
      "Reviewer 1",
      "Reviewer 2",
      "Consolidation",
    ]);
  });
});

describe("pipelineFlowLayout", () => {
  test("puts columns left to right at a fixed width and stacks a column's nodes", () => {
    const geometry = pipelineFlowLayout({
      width: 600,
      columns: [
        { key: "a", label: "A", nodes: [{ id: "a", height: 64 }] },
        {
          key: "b",
          label: "B",
          nodes: [
            { id: "b1", height: 64 },
            { id: "b2", height: 64 },
          ],
        },
        { key: "c", label: "C", nodes: [{ id: "c", height: 64 }] },
      ],
    });
    const a = geometry.rects.get("a")!;
    const b1 = geometry.rects.get("b1")!;
    const b2 = geometry.rects.get("b2")!;
    const c = geometry.rects.get("c")!;
    expect(b1.x).toBeGreaterThan(a.x + a.width);
    expect(c.x).toBeGreaterThan(b1.x + b1.width);
    expect(b2.y).toBeGreaterThan(b1.y + b1.height);
    // Single nodes centre on the stack.
    expect(a.y + a.height / 2).toBeCloseTo((b1.y + b2.y + b2.height) / 2, 0);
    expect(geometry.width).toBeGreaterThanOrEqual(c.x + c.width);
    expect(geometry.labels.map((label) => label.text)).toEqual(["A", "B", "C"]);
  });

  test("centres a running node's taller face on the same line as its neighbours", () => {
    const running = flowNodeHeight({ state: "running", runtime: null });
    const idle = flowNodeHeight({ state: "not-started", runtime: null });
    expect(running).toBeGreaterThan(idle);
    const geometry = pipelineFlowLayout({
      width: 1200,
      columns: [
        { key: "a", label: "A", nodes: [{ id: "a", height: idle }] },
        { key: "b", label: "B", nodes: [{ id: "b", height: running }] },
        {
          key: "c",
          label: "C",
          nodes: [
            { id: "c1", height: running },
            { id: "c2", height: idle },
          ],
        },
        { key: "d", label: "D", nodes: [{ id: "d", height: idle }] },
      ],
    });
    const centre = (id: string) => {
      const rect = geometry.rects.get(id)!;
      return rect.y + rect.height / 2;
    };
    expect(geometry.rects.get("b")!.height).toBe(running);
    // Straight edges stay straight: a, b and d share one centre line.
    expect(Math.abs(centre("a") - centre("b"))).toBeLessThanOrEqual(1);
    expect(Math.abs(centre("b") - centre("d"))).toBeLessThanOrEqual(1);
    const c1 = geometry.rects.get("c1")!;
    const c2 = geometry.rects.get("c2")!;
    expect(c2.y).toBeGreaterThan(c1.y + c1.height);
    expect(Math.abs(centre("a") - (c1.y + c2.y + c2.height) / 2)).toBeLessThanOrEqual(1);
    expect(geometry.height).toBeGreaterThanOrEqual(c2.y + c2.height);
  });
});

describe("pipelineStoppableReviewerId", () => {
  const record = (id: string, status: ReviewerRecord["status"]): ReviewerRecord => ({
    id,
    agent: "claude",
    model: "opus",
    status,
  });
  const panel = (overrides: Partial<BuildPipeline> = {}) =>
    build({
      phase: "reviewing",
      reviewers: PANEL,
      reviewFanout: {
        reviewers: [
          record("queued", "pending"),
          record("working", "running"),
          record("done", "completed"),
          record("failed", "failed"),
          record("stopped", "cancelled"),
        ],
      },
      ...overrides,
    });
  const stoppable = (pipeline: ReturnType<typeof build>) =>
    pipelineFlowModel(pipeline).nodes.flatMap((node) => {
      const id = pipelineStoppableReviewerId(pipeline, node);
      return id ? [id] : [];
    });

  test("offers only the reviewers that can still report, in a running review", () => {
    expect(stoppable(panel())).toEqual(["queued", "working"]);
  });

  test("offers nothing once the review is not running", () => {
    expect(stoppable(panel({ phase: "paused", pausedFromPhase: "reviewing" }))).toEqual([]);
    expect(
      stoppable(
        panel({
          phase: "failed",
          failureContext: { phase: "reviewing", kind: "stage-transition" },
        }),
      ),
    ).toEqual([]);
  });
});

describe("pipelineRestartableReviewerId", () => {
  const record = (id: string, status: ReviewerRecord["status"]): ReviewerRecord => ({
    id,
    agent: "claude",
    model: "opus",
    status,
  });
  const restartable = (pipeline: BuildPipeline) =>
    pipelineFlowModel(pipeline).nodes.flatMap((node) => {
      const id = pipelineRestartableReviewerId(pipeline, node);
      return id ? [id] : [];
    });

  test("offers every live reviewer but a queued or failed one", () => {
    const pipeline = build({
      phase: "reviewing",
      reviewers: PANEL,
      reviewFanout: {
        reviewers: [
          record("queued", "pending"),
          record("working", "running"),
          record("done", "completed"),
          record("failed", "failed"),
          record("stopped", "cancelled"),
        ],
      },
    });
    expect(restartable(pipeline)).toEqual(["working", "done", "stopped"]);
  });

  test("a retired pass of the current round offers its sessions, an earlier round does not", () => {
    const sessions = [session("build", "work", 0), reviewer(0, "first", 60)];
    const packaged = {
      reviewers: PANEL,
      reviewPackage: { headRef: "a".repeat(40) } as BuildPipeline["reviewPackage"],
      sessions,
      phase: "verifying" as const,
    };
    expect(restartable(build(packaged))).toEqual(["first"]);
    expect(restartable(build({ ...packaged, iteration: 1 }))).toEqual([]);
    expect(restartable(build({ ...packaged, reviewPackage: undefined }))).toEqual([]);
  });
});

describe("pipelineReviewWorktreeChanged", () => {
  test("reads the live pass, then the newest review of the round", () => {
    expect(pipelineReviewWorktreeChanged(build({ phase: "reviewing" }))).toBe(false);
    expect(
      pipelineReviewWorktreeChanged(
        build({ phase: "reviewing", reviewFanout: { reviewers: [], snapshotStale: true } }),
      ),
    ).toBe(true);
    const changed = session("review", "merge", 60, {
      label: "Consolidation",
      reviewWorktreeChanged: true,
    });
    expect(pipelineReviewWorktreeChanged(build({ sessions: [changed] }))).toBe(true);
    // A later review of the round that left the worktree alone clears the warning.
    const clean = session("review", "merge-2", 90, { label: "Consolidation" });
    expect(pipelineReviewWorktreeChanged(build({ sessions: [changed, clean] }))).toBe(false);
  });
});

describe("pipelineSkipAction", () => {
  const skipOf = (pipeline: ReturnType<typeof build>, id: string) =>
    pipelineSkipAction(
      pipeline,
      pipelineFlowModel(pipeline).nodes.find((node) => node.id === id)!,
    );

  test("offers the running agent stage, not finished ones", () => {
    const pipeline = build({
      phase: "addressing-findings",
      currentSessionIndex: 1,
      sessions: [
        session("build", "work", 0),
        session("address-findings", "address", 60, { status: "running", completedAt: undefined }),
      ],
    });
    expect(skipOf(pipeline, "address")).toEqual({
      stageId: "address-session",
      label: "Skip to verification",
    });
    expect(skipOf(pipeline, "work")).toBeNull();
  });

  test("historical validation cannot skip the replacement run", () => {
    const pipeline = rewoundToFirstVerify({
      phase: "reworking",
      validationRun: validationRun({ id: "replacement", status: "running" }),
    });
    pipeline.rewinds![0]!.validationRun = validationRun({ id: "discarded" });
    const model = pipelineFlowModel(pipeline, null, {
      expandedAttempts: new Set(["rewind-1"]),
    });
    const historical = model.nodes.find((node) => node.id === "validation:discarded")!;
    expect(historical.hasValidation).toBe(true);
    expect(pipelineSkipAction(pipeline, historical)).toBeNull();
  });

  test("review preparation cannot be skipped", () => {
    const pipeline = build({
      phase: "reworking",
      currentSessionIndex: 1,
      sessions: [
        session("build", "work", 0),
        session("package-preparation", "prep", 60, {
          label: REVIEW_PACKAGE_SESSION_LABEL,
          status: "running",
          completedAt: undefined,
        }),
      ],
    });
    expect(skipOf(pipeline, "prep")).toBeNull();
  });

  test("an unsealed validation run is the only skippable step, even while paused", () => {
    const sessions = [
      session("build", "work", 0),
      session("package-preparation", "prep", 60, { label: REVIEW_PACKAGE_SESSION_LABEL }),
    ];
    const running = build({
      phase: "reworking",
      currentSessionIndex: 1,
      sessions,
      validationRun: validationRun({ id: "run-1", status: "running", completedAt: undefined }),
    });
    expect(skipOf(running, "prep")).toEqual({
      stageId: "validation:run-1",
      label: "Skip validation",
    });
    expect(skipOf(running, "work")).toBeNull();

    const paused = build({
      ...running,
      phase: "paused",
      pausedFromPhase: "reworking",
      validationRun: validationRun({ id: "run-1", status: "cancelled" }),
    });
    expect(skipOf(paused, "prep")?.stageId).toBe("validation:run-1");
    expect(skipOf({ ...paused, phase: "failed" }, "prep")).toBeNull();
  });
});

describe("pipelineFlowModel after a restart rewound the pipeline", () => {
  test("interleaved rewinds have one complete group each and bypass all history", () => {
    const pipeline = rewoundToFirstVerify();
    const old = pipeline.sessions.filter((entry) => entry.supersededBy);
    // A later rewind surrounds the earlier rewind's history.
    pipeline.sessions = [
      session("build", "before", 0),
      session("review", "outer-review", 1, { supersededBy: "outer" }),
      ...old,
      session("rework", "outer-fix", 2, { supersededBy: "outer" }),
      session("verify", "live", 3, { status: "running" }),
    ];
    pipeline.currentSessionIndex = pipeline.sessions.length - 1;
    for (const expandedAttempts of [new Set<string>(), new Set(["outer", "rewind-1"])]) {
      const model = pipelineFlowModel(pipeline, null, { expandedAttempts });
      const ids = model.columns.flatMap((column) => column.nodeIds);
      expect(new Set(ids).size).toBe(ids.length);
      const attempts = model.nodes.filter((node) => node.kind === "attempt");
      expect(attempts.map((node) => node.attemptId)).toEqual(["outer", "rewind-1"]);
      expect(attempts[0]!.attemptSessionKeys).toEqual(["outer-review", "outer-fix"]);
      const keys = attempts.flatMap((node) => node.attemptSessionKeys!);
      expect(keys.sort()).toEqual(
        pipeline.sessions
          .filter((entry) => entry.supersededBy)
          .map((entry) => entry.sessionKey)
          .sort(),
      );
      expect(model.edges.find((edge) => edge.from === "before" && edge.to === "live")?.route).toBe(
        "bypass",
      );
      if (expandedAttempts.size) {
        for (const key of keys)
          expect(model.nodes.find((node) => node.id === key)?.session?.sessionKey).toBe(key);
      }
    }
  });

  test("expanded history retains both reviewer retries in the same slot and pass", () => {
    const superseded = { supersededBy: "rewind-1", reviewPassId: "pass" };
    const pipeline = build({
      sessions: [
        reviewer(0, "failed", 1, { ...superseded, reviewerOutcome: "failed" }),
        reviewer(0, "retry", 2, { ...superseded, reviewerOutcome: "completed" }),
      ],
    });
    const model = pipelineFlowModel(pipeline, null, { expandedAttempts: new Set(["rewind-1"]) });
    expect(
      model.nodes
        .filter((node) => node.kind === "reviewer" && node.superseded)
        .map((node) => node.id),
    ).toEqual(["failed", "retry"]);
    expect(
      model.columns.find((column) => column.kind === "review" && column.superseded)?.nodeIds,
    ).toEqual(["failed", "retry"]);
  });

  test("a rewind keeps discarded validation evidence accessible when expanded", () => {
    const pipeline = rewoundToFirstVerify();
    const run = validationRun();
    pipeline.rewinds![0]!.validationRun = run;
    const model = pipelineFlowModel(pipeline, null, { expandedAttempts: new Set(["rewind-1"]) });
    expect(model.nodes.find((node) => node.id === `validation:${run.id}`)).toMatchObject({
      superseded: true,
      hasValidation: true,
      validationRun: run,
    });
    expect(model.nodes.find((node) => node.kind === "attempt")?.validationRun).toBe(run);
  });

  test("validation-only attempts stay expandable without superseded sessions", () => {
    const pipeline = rewoundToFirstVerify();
    pipeline.rewinds![0]!.validationRun = validationRun();
    pipeline.sessions = [];
    const model = pipelineFlowModel(pipeline, null, { expandedAttempts: new Set(["rewind-1"]) });
    expect(model.nodes.find((node) => node.kind === "attempt")?.attemptSessionKeys).toEqual([]);
    expect(model.nodes.find((node) => node.id === "validation:validation-1")?.superseded).toBe(
      true,
    );
  });

  test.each([false, true])(
    "validation-only history precedes an intact live panel, consolidation=%s",
    (consolidating) => {
      const pipeline = rewoundToFirstVerify({
        phase: "reviewing",
        reviewers: PANEL.slice(0, 2),
        validationRun: validationRun({ id: "replacement", startedAt: "2026-07-29T00:09:59.999Z" }),
        sessions: [
          session("build", "build", 0),
          reviewer(0, "r1-session", 610, { reviewPassId: "r1" }),
          reviewer(1, "r2-session", 610, { reviewPassId: "r1" }),
          ...(consolidating
            ? [
                session("review", "consolidation", 620, {
                  label: "Consolidation",
                  reviewPassId: "r1",
                  status: "running",
                }),
              ]
            : []),
        ],
        reviewFanout: {
          reviewers: PANEL.slice(0, 2).map((config, slot) => ({
            ...config,
            id: `r${slot + 1}`,
            sessionKey: `r${slot + 1}-session`,
            status: "completed",
          })),
          ...(consolidating
            ? {
                consolidation: {
                  requestId: "consolidation-result",
                  sessionKey: "consolidation",
                  providerSessionId: "consolidation-session",
                  agent: "claude",
                  state: "sent",
                  createdAt: "2026-07-29T00:10:20.000Z",
                },
              }
            : {}),
        },
      });
      pipeline.rewinds![0]!.validationRun = validationRun();
      pipeline.rewinds![0]!.supersededSessions = 0;
      pipeline.rewinds![0]!.replacementValidationRunId = "replacement";
      pipeline.rewinds![0]!.step = { kind: "validation", implementationPhase: "build" };
      for (const expandedAttempts of [new Set<string>(), new Set(["rewind-1"])]) {
        const model = pipelineFlowModel(pipeline, null, { expandedAttempts });
        const columns = model.columns.filter(
          (column) => column.kind === "review" && !column.superseded,
        );
        expect(columns).toHaveLength(1);
        expect(
          model.columns.findIndex((column) => column.nodeIds.includes("attempt:rewind-1")),
        ).toBeLessThan(
          model.columns.findIndex((column) => column.nodeIds.includes("validation:replacement")),
        );
        expect(columns[0]!.nodeIds).toEqual(["r1-session", "r2-session"]);
        const reviewers = model.nodes.filter(
          (node) => node.kind === "reviewer" && !node.superseded,
        );
        expect(reviewers).toHaveLength(2);
        expect(reviewers.every((node) => node.session && !node.placeholder)).toBe(true);
        expect(
          model.columns.findIndex((column) => column.nodeIds.includes("attempt:rewind-1")),
        ).toBeLessThan(model.columns.indexOf(columns[0]!));
        if (consolidating)
          expect(model.nodes.find((node) => node.id === "consolidation")?.passKey).toBe(
            reviewers[0]!.passKey,
          );
      }
    },
  );

  test("collapses the superseded run into one previous-attempt node before the rerun", () => {
    const model = pipelineFlowModel(rewoundToFirstVerify());

    expect(line(model)).toEqual([
      ["Ticket:complete"],
      ["Setup:complete"],
      ["Build:complete"],
      ["Review:complete"],
      ["Previous attempt:cancelled"],
      // The rerun is numbered as the live run's first Verify.
      ["Verify:running"],
      ["PR:not-started~"],
      ["PR status:not-started~"],
      ["Notes:not-started~"],
    ]);
    const attempt = model.nodes.find((node) => node.kind === "attempt")!;
    expect(attempt).toMatchObject({
      id: "attempt:rewind-1",
      superseded: true,
      attemptId: "rewind-1",
      attemptExpanded: false,
      attemptSessionKeys: ["verify-1", "fix-2", "review-2", "verify-2"],
    });
    expect(model.nodes.some((node) => node.id === "verify-1")).toBe(false);
    expect(model.columns.find((column) => column.kind === "attempt")?.superseded).toBe(true);
    // The live line routes over the attempt; the attempt branches off Review.
    expect(model.edges.find((edge) => edge.id === "review-1->verify-1-rerun")).toMatchObject({
      route: "bypass",
      state: "active",
    });
    expect(model.edges.find((edge) => edge.id === "review-1->attempt:rewind-1")).toMatchObject({
      state: "pending",
    });
    expect(
      model.edges.find((edge) => edge.id === "review-1->attempt:rewind-1")?.route,
    ).toBeUndefined();
  });

  test("an expanded attempt shows its steps greyed, titled by round", () => {
    const model = pipelineFlowModel(rewoundToFirstVerify(), null, {
      expandedAttempts: new Set(["rewind-1"]),
    });

    expect(line(model).slice(4)).toEqual([
      ["Previous attempt:cancelled"],
      ["Verify · round 1:complete"],
      ["Rework · round 2:complete"],
      ["Review · round 2:complete"],
      ["Verify · round 2:failed"],
      ["Verify:running"],
      ["PR:not-started~"],
      ["PR status:not-started~"],
      ["Notes:not-started~"],
    ]);
    const superseded = model.nodes.filter((node) => node.superseded && node.kind !== "attempt");
    expect(superseded.map((node) => node.id)).toEqual([
      "verify-1",
      "fix-2",
      "review-2",
      "verify-2",
    ]);
    expect(superseded.every((node) => node.attemptId === "rewind-1" && !node.passKey)).toBe(true);
    // Superseded review columns do not take the live run's review numbers.
    expect(
      model.columns.filter((column) => column.kind === "review").map((column) => column.label),
    ).toEqual(["Review", "Review · round 2"]);
    expect(model.edges.find((edge) => edge.id === "attempt:rewind-1->verify-1")).toBeDefined();
    expect(model.edges.find((edge) => edge.id === "review-1->verify-1-rerun")?.route).toBe(
      "bypass",
    );
  });

  test("a superseded failure never stands for the live run's stop", () => {
    const pipeline = rewoundToFirstVerify({
      phase: "failed",
      currentSessionIndex: 5,
      error: "Could not start the verification",
      failureContext: { phase: "verifying", kind: "stage-transition" },
      sessions: rewoundToFirstVerify().sessions.slice(0, 6),
    });

    const model = pipelineFlowModel(pipeline, null, { expandedAttempts: new Set(["rewind-1"]) });

    const stop = model.nodes.find((node) => node.id === "stopped:verifying");
    expect(stop).toMatchObject({ state: "failed", error: "Could not start the verification" });
    expect(model.nodes.find((node) => node.id === "verify-2")?.error).toBe(
      "Verification failed after 2 iterations",
    );
  });

  test("a rerun of a fan-out review keeps the superseded panel in one column", () => {
    const superseded = { supersededBy: "rewind-1", supersededAt: "2026-07-29T00:10:00.000Z" };
    const pipeline = build({
      phase: "reviewing",
      reviewers: PANEL.slice(0, 2),
      currentSessionIndex: 4,
      sessions: [
        session("build", "build-1", 0),
        reviewer(0, "old-r1", 60, { ...superseded, reviewPassId: "pass-1" }),
        reviewer(1, "old-r2", 61, { ...superseded, reviewPassId: "pass-1" }),
        session("review", "old-consolidation", 120, {
          ...superseded,
          label: "Consolidation",
          reviewPassId: "pass-1",
        }),
        reviewer(0, "new-r1", 600, { reviewPassId: "pass-2", status: "running" }),
      ],
      rewinds: [
        {
          id: "rewind-1",
          at: "2026-07-29T00:10:00.000Z",
          fromPhase: "addressing-findings",
          fromIteration: 0,
          iteration: 0,
          step: { kind: "session", phase: "review" },
          sessionKey: "old-r1",
          supersededSessions: 3,
        },
      ],
    });

    const model = pipelineFlowModel(pipeline, null, { expandedAttempts: new Set(["rewind-1"]) });

    const supersededColumns = model.columns.filter((column) => column.superseded);
    expect(supersededColumns.map((column) => column.nodeIds)).toEqual([
      ["attempt:rewind-1"],
      ["old-r1", "old-r2"],
      ["old-consolidation"],
    ]);
    const liveReviewColumns = model.columns.filter(
      (column) => column.kind === "review" && !column.superseded,
    );
    expect(liveReviewColumns.map((column) => column.label)).toEqual(["Review"]);
    expect(model.nodes.find((node) => node.id === "new-r1")?.passKey).toBeDefined();
  });

  test("a record without rewinds projects exactly as before", () => {
    const pipeline = build({
      phase: "verifying",
      currentSessionIndex: 2,
      sessions: [
        session("build", "build-1", 0),
        session("review", "review-1", 60),
        session("verify", "verify-1", 120, { status: "running", completedAt: undefined }),
      ],
    });
    const model = pipelineFlowModel(pipeline);
    expect(model.nodes.some((node) => node.superseded)).toBe(false);
    expect(model.columns.some((column) => column.superseded)).toBe(false);
    expect(model.edges.some((edge) => edge.route)).toBe(false);
  });
});

describe("earlier passes' validation", () => {
  const at = (seconds: number) => new Date(Date.parse(CREATED) + seconds * 1_000).toISOString();
  const summary = (overrides: Partial<ValidationSummary> = {}): ValidationSummary => ({
    runId: "validation-0",
    iteration: 0,
    status: "completed",
    headRef: "b".repeat(40),
    startedAt: at(110),
    completedAt: at(140),
    commands: [
      { id: "test", command: "mise run test", status: "failed", exitCode: 1, durationMs: 20_000 },
      { id: "lint", command: "mise run lint", status: "passed", exitCode: 0, durationMs: 5_000 },
    ],
    ...overrides,
  });
  const twoPasses = (overrides: Partial<BuildPipeline> = {}) =>
    build({
      phase: "reviewing",
      iteration: 1,
      currentSessionIndex: 5,
      sessions: [
        session("build", "build", 0),
        session("package-preparation", "prep-0", 60, { label: REVIEW_PACKAGE_SESSION_LABEL }),
        session("review", "review-0", 200),
        session("verify", "verify-0", 300),
        session("rework", "fix-1", 400, { iteration: 1 }),
        session("package-preparation", "prep-1", 460, {
          iteration: 1,
          label: REVIEW_PACKAGE_SESSION_LABEL,
        }),
      ],
      validationRun: validationRun({
        id: "validation-1",
        status: "running",
        startedAt: at(520),
        completedAt: undefined,
      }),
      validationHistory: [summary()],
      ...overrides,
    });

  test("an older Prepare node keeps its own checks", () => {
    const pipeline = twoPasses();
    const model = pipelineFlowModel(pipeline);
    const older = model.nodes.find((node) => node.id === "prep-0")!;
    expect(older).toMatchObject({ hasValidation: true, state: "failed", completedAt: at(140) });
    expect(older.validationRun?.id).toBe("validation-0");
    expect(older.validationRun?.results.map((result) => result.status)).toEqual([
      "failed",
      "passed",
    ]);
    // Nothing is fetched or stopped for an archived run.
    expect(older.validationRun?.results.every((result) => result.stdoutPath === null)).toBe(true);
    const newest = model.nodes.find((node) => node.id === "prep-1")!;
    expect(newest).toMatchObject({ hasValidation: true, state: "running" });
    expect(newest.validationRun).toBeUndefined();
    // Only the live run can be skipped.
    expect(pipelineSkipAction(pipeline, older)).toBeNull();
    expect(pipelineSkipAction(pipeline, newest)?.label).toBe("Skip validation");
  });

  test("a package written in the build turn gets a Prepare node of its own", () => {
    const pipeline = twoPasses();
    pipeline.sessions.splice(1, 1);
    pipeline.currentSessionIndex = 4;
    const model = pipelineFlowModel(pipeline);
    const node = model.nodes.find((candidate) => candidate.id === "validation:validation-0")!;
    expect(node).toMatchObject({ kind: "prepare", title: "Prepare", hasValidation: true });
    expect(node.validationRun?.id).toBe("validation-0");
    const kinds = model.columns.map((column) => column.kind);
    expect(kinds.indexOf("prepare")).toBe(kinds.indexOf("build") + 1);
  });

  test.each(["reviewing", "verifying"] as const)(
    "an archived replacement after %s stays on its live preparation",
    (fromPhase) => {
      const pipeline = twoPasses({
        validationHistory: [summary({ runId: "replacement", startedAt: at(350) })],
        rewinds: [
          {
            id: "restart-validation",
            at: at(350),
            fromPhase,
            fromIteration: 0,
            iteration: 0,
            step: { kind: "validation", implementationPhase: "build" },
            supersededSessions: 2,
            replacementValidationRunId: "replacement",
            validationRun: validationRun({ id: "original", startedAt: at(110) }),
          },
        ],
      });
      for (const entry of pipeline.sessions.slice(2, 4)) {
        entry.supersededBy = "restart-validation";
        entry.supersededAt = at(350);
      }
      for (const expandedAttempts of [new Set<string>(), new Set(["restart-validation"])]) {
        const model = pipelineFlowModel(pipeline, null, { expandedAttempts });
        expect(model.nodes.find((node) => node.id === "prep-0")).toMatchObject({
          hasValidation: true,
          state: "failed",
          validationRun: { id: "replacement" },
        });
        expect(model.nodes.filter((node) => node.validationRun?.id === "replacement")).toHaveLength(
          1,
        );
      }
    },
  );

  test("an earlier Build-anchored failure cannot hide review startup failure", () => {
    const model = pipelineFlowModel(
      twoPasses({
        phase: "failed",
        error: "Settings unavailable",
        failureContext: { phase: "reviewing", kind: "stage-transition" },
        reviewers: PANEL,
        sessions: [session("build", "build", 0)],
        validationRun: undefined,
      }),
    );
    expect(model.nodes.find((node) => node.id === "validation:validation-0")?.state).toBe("failed");
    expect(model.nodes.find((node) => node.id.endsWith(":startup"))).toMatchObject({
      kind: "review",
      state: "failed",
      error: "Settings unavailable",
    });
  });

  test("archived node details and chips use its own run and retained skip marker", () => {
    const pipeline = twoPasses({
      sessions: [session("build", "build", 0), session("rework", "fix", 400, { iteration: 1 })],
      validationHistory: [summary({ status: "cancelled", skipped: true })],
    });
    pipeline.validationRun!.plan.commands.push({
      ...pipeline.validationRun!.plan.commands[0]!,
      id: "extra",
    });
    const model = pipelineFlowModel(pipeline);
    const node = model.nodes.find((candidate) => candidate.id === "validation:validation-0")!;
    const view = pipelineNodeView({
      node,
      pipeline,
      pullRequest: null,
      now: Date.parse(at(600)),
      canOpen: false,
      onOpen: () => {},
      contextMenu: null,
      modelLabel: (_agent, model) => model ?? "",
    });
    expect(view.detail).toBe("2 checks");
    expect(view.statusWord?.text).toBe("skipped");
    expect(view.statusLabel).toBe("Skipped");
    expect(view.validation).toEqual([
      { id: "test", label: "test", status: "failed" },
      { id: "lint", label: "lint", status: "passed" },
    ]);
  });

  test("a run already shown live or on a rewind is not drawn twice", () => {
    const pipeline = twoPasses({
      validationHistory: [summary({ runId: "validation-1", startedAt: at(520) })],
    });
    const model = pipelineFlowModel(pipeline);
    expect(model.nodes.filter((node) => node.validationRun).length).toBe(0);
    expect(model.nodes.find((node) => node.id === "prep-0")?.hasValidation).toBeUndefined();
  });

  test("a superseded pass shows its checks only inside its previous attempt", () => {
    const rewound = twoPasses();
    for (const entry of rewound.sessions) {
      entry.supersededBy = "rewind-1";
      entry.supersededAt = at(600);
    }
    rewound.rewinds = [
      {
        id: "rewind-1",
        at: at(600),
        fromPhase: "reviewing",
        fromIteration: 1,
        iteration: 0,
        step: { kind: "session", phase: "build" },
        supersededSessions: rewound.sessions.length,
      },
    ];
    rewound.sessions.push(session("build", "build-again", 610));
    rewound.currentSessionIndex = rewound.sessions.length - 1;
    rewound.iteration = 0;
    rewound.phase = "building";
    delete rewound.validationRun;
    const collapsed = pipelineFlowModel(rewound);
    expect(collapsed.nodes.some((node) => node.validationRun?.id === "validation-0")).toBe(false);
    const expanded = pipelineFlowModel(rewound, null, { expandedAttempts: new Set(["rewind-1"]) });
    expect(expanded.nodes.find((node) => node.id === "validation:validation-0")).toMatchObject({
      superseded: true,
      attemptId: "rewind-1",
      state: "failed",
    });
  });
});

test("retired sessionless failures preserve generic failure classification", () => {
  for (const startFailed of [false, undefined]) {
    const pipeline = build({
      phase: "addressing-findings",
      reviewers: PANEL.slice(0, 2),
      sessions: [
        reviewer(1, "survivor", 60, { reviewPassId: "pass-1", reviewerOutcome: "completed" }),
        session("review", "consolidation", 120, {
          label: "Consolidation",
          reviewPassId: "pass-1",
          sessionlessReviewers: [
            {
              id: "dispatch-failure",
              slot: 0,
              agent: "cursor",
              error: "Dispatch refused",
              startFailed,
            },
          ],
        }),
        session("address-findings", "address", 180, { status: "running" }),
      ],
    });
    const model = pipelineFlowModel(pipeline);
    const node = model.nodes.find((entry) => entry.id === "reviewer:dispatch-failure")!;
    expect(node.startFailed).not.toBe(true);
    expect(node.state).toBe("failed");
    expect(pipelineReviewerStartFailures(model).failures).toEqual([]);
  }
});
