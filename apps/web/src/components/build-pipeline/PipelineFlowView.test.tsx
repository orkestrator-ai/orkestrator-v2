import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { act } from "react";
import { buildPipelineFixture } from "@/test/build-pipeline-fixture";
import { environmentStore } from "@/stores/environmentStore";
import { useFlowGraphViewStore } from "@/stores/flowGraphViewStore";
import { reloadFlowReaderStore } from "@/test/flow-reader-reload";
import { useFlowReaderStore } from "@/stores/flowReaderStore";
import { keyInformation } from "./key-information-test-fixture";
import { BUILD_PIPELINE_VERSION } from "@orkestrator/protocol/build-pipeline";
import { omitBuildPipelineListDetail } from "@orkestrator/protocol/build-pipeline-detail";
import { PipelineKeyInformationTab } from "./PipelineKeyInformationTab";
import { PipelineReviewTab } from "./PipelineReviewTab";
import { TEST_STRUCTURED_REVIEW_REPORT } from "./structured-review-test-fixture";
import { REVIEW_BLOCKED_ERROR_PREFIX } from "@orkestrator/protocol/structured-review";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { installControlledTimeout } from "../../../../../tests/helpers/controlled-timeout";
import { PIPELINE_SIGN_IN_POLL_MS } from "./PipelineSignInCard";
import { formatObservedAt } from "@/lib/view-freshness";
import {
  CREATED,
  build,
  rewoundToFirstVerify,
  session,
  sessionlessReviewerRetry,
  validationRun,
} from "./pipeline-test-fixture";
import {
  BuildChatTab,
  getBuildPipelineControlMock,
  graphNode,
  inspector,
  nodeTitles,
  queryGraphNode,
  renderPipelineTab,
  retryReviewerMock,
  retryStageMock,
  restartStepMock,
  restoreBuildChatTabMocks,
  selectNode,
  buildChatScope,
  cleanupBuildChatScope,
  pipelineStore,
  renderInBuildChat,
} from "./build-chat-tab-test-support";

import * as eligibility from "./pipeline-flow";
import * as faces from "./PipelineFlowGraph";

afterAll(restoreBuildChatTabMocks);
afterEach(cleanupBuildChatScope);
afterEach(() => {
  cleanup();
  buildChatScope().store(environmentStore).setState({ environments: [] });
  useFlowGraphViewStore.setState({
    views: new Map(),
    collapsed: new Set(),
    expandedAttempts: new Set(),
  });
});

const reviewing = () =>
  build({
    phase: "reviewing",
    reviewers: [
      { agent: "claude", model: "opus" },
      { agent: "codex", model: "gpt" },
    ],
    reviewFanout: {
      reviewers: [
        { id: "r1", agent: "claude", model: "opus", status: "failed", error: "Failed" },
        { id: "r2", agent: "codex", model: "gpt", status: "running" },
      ],
    },
  });

test.each(["chat", "review", "key information"])(
  "%s retries an omitted detail read at the same revision",
  async (view) => {
    const full = buildPipelineFixture({ phase: "complete", keyInformation, backendRevision: 31 });
    const summary = { ...omitBuildPipelineListDetail(full), detailOmitted: true };
    const read = Promise.withResolvers<never>();
    getBuildPipelineControlMock.mockClear();
    getBuildPipelineControlMock.mockReturnValueOnce(read.promise);
    getBuildPipelineControlMock.mockResolvedValueOnce({
      version: BUILD_PIPELINE_VERSION,
      id: full.id,
      projectId: full.projectId,
      environmentId: full.environmentId,
      revision: full.backendRevision,
      updatedAt: CREATED,
      snapshot: full,
    });
    const data = {
      pipelineId: full.id,
      environmentId: full.environmentId,
      taskId: full.taskId,
      isLocal: true,
    };
    pipelineStore().getState().replacePipeline(summary);

    if (view === "chat") renderPipelineTab(summary);
    else if (view === "review") {
      renderInBuildChat(
        <PipelineReviewTab
          pipelineId={full.id}
          environmentId={full.environmentId}
          passKey="review-pass-1"
          isActive
        />,
      );
    } else {
      renderInBuildChat(<PipelineKeyInformationTab data={data} />);
    }
    expect(screen.getByRole("status").textContent).toContain("Loading");
    // The workflow domain loads lazily. Wait until the request owns the rejection.
    await waitFor(() => expect(getBuildPipelineControlMock).toHaveBeenCalledTimes(1));
    await act(async () => read.reject(new Error("offline")));
    expect(screen.getByRole("alert").textContent).toContain("Could not load");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(pipelineStore().getState().pipelines.get(full.id)?.keyInformation).toEqual(
        keyInformation,
      ),
    );
    expect(screen.queryByRole("button", { name: "Retry" }) === null).toBe(true);
    expect(
      screen.getByTestId(
        view === "chat"
          ? "build-pipeline-header"
          : view === "review"
            ? "pipeline-review-header"
            : "pipeline-key-information-tab",
      ),
    ).toBeTruthy();
  },
);

describe("pipeline inspector controls", () => {
  test.each([true, false])(
    "skipped validation shows Skipped with a dedicated session: %s",
    (dedicated) => {
      const run = validationRun({ status: "cancelled" });
      const pipeline = build({
        phase: "reviewing",
        sessions: [
          session("build", "work", 0),
          ...(dedicated
            ? [session("package-preparation", "prep", 60, { label: "Package Preparation Session" })]
            : []),
        ],
        validationRun: run,
        skippedValidationRunId: run.id,
      });
      renderPipelineTab(JSON.parse(JSON.stringify(pipeline)));
      expect(graphNode("Prepare").getAttribute("data-flow-state")).toBe("cancelled");
      expect(graphNode("Prepare").textContent).toContain("skipped");
      selectNode("Prepare");
      expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Skipped");
    },
  );

  test("archived synthetic Prepare cannot retry the later failed Verify", async () => {
    retryStageMock.mockClear();
    const pipeline = build({
      phase: "failed",
      iteration: 1,
      currentSessionIndex: 3,
      failureContext: { phase: "verifying", kind: "stage-transition" },
      error: "Verify could not start",
      sessions: [
        session("build", "build", 0),
        session("review", "review", 240),
        session("rework", "fix", 300, { iteration: 1 }),
        session("review", "review-1", 400, { iteration: 1 }),
      ],
      validationHistory: [
        {
          runId: "archived",
          iteration: 0,
          status: "completed",
          headRef: "a".repeat(40),
          startedAt: new Date(Date.parse(CREATED) + 180_000).toISOString(),
          completedAt: new Date(Date.parse(CREATED) + 210_000).toISOString(),
          commands: [
            {
              id: "old-test",
              command: "mise run old-test",
              status: "failed",
              exitCode: 1,
              durationMs: 3000,
            },
          ],
        },
      ],
      validationRun: validationRun({ id: "live" }),
    });
    renderPipelineTab(JSON.parse(JSON.stringify(pipeline)));
    selectNode("Prepare");
    expect(graphNode("Prepare").textContent).toContain("1 check");
    expect(within(inspector()).queryByRole("button", { name: "Retry failed step" }) === null).toBe(
      true,
    );
    fireEvent.contextMenu(graphNode("Prepare"));
    expect(screen.queryByRole("menuitem", { name: "Retry failed step" }) === null).toBe(true);
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(within(inspector()).getByText("mise run old-test")).toBeTruthy();
    expect(within(inspector()).queryByText("mise run test") === null).toBe(true);
    expect(within(inspector()).queryByRole("button", { name: /Stop|Restart|Skip/ }) === null).toBe(
      true,
    );
    expect(retryStageMock).not.toHaveBeenCalled();
    selectNode("Verify");
    fireEvent.click(within(inspector()).getByRole("button", { name: "Retry failed step" }));
    await waitFor(() => expect(retryStageMock).toHaveBeenCalledTimes(1));
    expect(retryStageMock).toHaveBeenCalledWith(pipeline.id);
  });

  test("an Address node shows the typed report Verify read", () => {
    renderPipelineTab(
      JSON.parse(
        JSON.stringify(
          build({
            phase: "verifying",
            currentSessionIndex: 3,
            sessions: [
              session("build", "work", 0),
              session("review", "review", 60),
              session("address-findings", "address", 120, {
                addressFindingsReportKind: "address-findings-result",
                addressFindingsResult: {
                  complete: false,
                  summary: "Fixed the inverted branch.",
                  filesChanged: ["src/app.ts"],
                  commandsRun: [
                    { command: "bun test src/app.test.ts", result: "passed", summary: "Passes." },
                    { command: "bun run lint", result: "failed", summary: "Pre-existing." },
                  ],
                  notes: [],
                  limitations: ["Lint fails on origin/main too."],
                  omitted: { filesChanged: 2 },
                },
              }),
              session("verify", "verify", 180, { status: "running", completedAt: undefined }),
            ],
          }),
        ),
      ),
    );
    selectNode("Address Findings");
    const report = screen.getByTestId("pipeline-address-report");
    expect(report.textContent).toContain("Address report");
    expect(report.textContent).toContain("incomplete · 3 files · 2 checks (1 failed)");
    expect(report.textContent).toContain("Fixed the inverted branch.");
    expect(report.textContent).toContain("Lint fails on origin/main too.");
    expect(report.textContent).toContain("and 2 more");
    // A Verify node has no Address report of its own.
    selectNode("Verify");
    expect(screen.queryByTestId("pipeline-address-report") === null).toBe(true);
  });

  test("skipped agent sessions show Skipped after snapshot reload", () => {
    renderPipelineTab(
      JSON.parse(
        JSON.stringify(
          build({
            phase: "verifying",
            currentSessionIndex: 1,
            sessions: [
              session("build", "work", 0, { skipped: true }),
              session("verify", "verify", 120, { status: "running", completedAt: undefined }),
            ],
          }),
        ),
      ),
    );
    expect(graphNode("Build").getAttribute("data-flow-state")).toBe("cancelled");
    expect(graphNode("Build").textContent).toContain("skipped");
    selectNode("Build");
    expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Skipped");
  });

  test.each(["reviewers", "consolidation"] as const)(
    "retired fan-out history shows skipped %s and preserves completed reviewers",
    (stage) => {
      const interrupted = stage === "reviewers";
      const pipeline = build({
        phase: "verifying",
        currentSessionIndex: interrupted ? 2 : 3,
        reviewers: [
          { agent: "claude", model: "opus" },
          { agent: "codex", model: "gpt" },
        ],
        sessions: [
          session("review", "review-1", 60, {
            label: "Review 1",
            reviewPassId: "pass-1",
            reviewerOutcome: "completed",
            skipped: interrupted,
          }),
          session("review", "review-2", 60, {
            label: "Review 2",
            reviewPassId: "pass-1",
            reviewerOutcome: interrupted ? "cancelled" : "completed",
            skipped: interrupted,
          }),
          ...(!interrupted
            ? [
                session("review", "merge", 120, {
                  label: "Consolidation",
                  reviewPassId: "pass-1",
                  skipped: true,
                }),
              ]
            : []),
          session("verify", "verify", 180, { status: "running", completedAt: undefined }),
        ],
      });
      renderPipelineTab(JSON.parse(JSON.stringify(pipeline)));
      for (const title of ["Reviewer 1", "Reviewer 2"]) {
        expect(graphNode(title).getAttribute("data-flow-state")).toBe(
          interrupted ? "cancelled" : "complete",
        );
        if (interrupted) expect(graphNode(title).textContent).toContain("skipped");
        selectNode(title);
        expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe(
          interrupted ? "Skipped" : "Complete",
        );
      }
      if (!interrupted) {
        expect(graphNode("Consolidation").getAttribute("data-flow-state")).toBe("cancelled");
        expect(graphNode("Consolidation").textContent).toContain("skipped");
        selectNode("Consolidation");
        expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Skipped");
      }
    },
  );

  test("a second sessionless failure exposes retry after superseded consolidation", async () => {
    const pipeline = sessionlessReviewerRetry("failed");
    retryReviewerMock.mockClear();
    renderPipelineTab(pipeline);
    selectNode("Reviewer 1");
    expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Failed");
    expect(graphNode("Reviewer 1").textContent).toContain("Retry creation failed");
    const retry = within(inspector()).getByRole("button", { name: "Retry reviewer" });
    expect(retry.hasAttribute("disabled")).toBe(false);
    fireEvent.contextMenu(graphNode("Reviewer 1"));
    expect(screen.getByRole("menuitem", { name: "Retry reviewer" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(retry);
    await waitFor(() => expect(retryReviewerMock).toHaveBeenCalledWith(pipeline.id, "retry"));
  });

  test("a reviewer whose agent could not start is named above the graph (todo 1090)", () => {
    const reason = "codex bridge directory not found: /data/resources/codex-bridge";
    const pipeline = build({
      phase: "reviewing",
      reviewers: [
        { agent: "claude", model: "opus" },
        { agent: "codex", model: "gpt" },
      ],
      reviewFanout: {
        reviewers: [
          { id: "r1", agent: "claude", model: "opus", status: "running" },
          {
            id: "r2",
            agent: "codex",
            model: "gpt",
            status: "failed",
            error: reason,
            startFailed: true,
          },
        ],
      },
    });
    renderPipelineTab(pipeline);
    const notice = screen.getByTestId("reviewer-start-failures");
    expect(notice.textContent).toContain(
      "Reviewer 2 (Codex) could not start, so this review is missing its findings.",
    );
    expect(notice.textContent).toContain(`Reviewer 2 · Codex: ${reason}`);
    fireEvent.click(within(notice).getByRole("button", { name: "Show reviewer" }));
    expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Could not start");
    expect(graphNode("Reviewer 2").textContent).toContain(reason);
  });

  test("a reviewer that could not review is failed, with its reason (#2221)", () => {
    const reason = "No shell command could run in the container.";
    const pipeline = build({
      phase: "reviewing",
      reviewers: [
        { agent: "claude", model: "opus" },
        { agent: "codex", model: "gpt" },
      ],
      reviewFanout: {
        reviewers: [
          { id: "r1", agent: "claude", model: "opus", status: "running" },
          {
            id: "r2",
            agent: "codex",
            model: "gpt",
            status: "failed",
            error: `${REVIEW_BLOCKED_ERROR_PREFIX}${reason}`,
            agentStarted: true,
          },
        ],
      },
    });
    renderPipelineTab(pipeline);
    expect(screen.queryByTestId("reviewer-start-failures") === null).toBe(true);
    fireEvent.click(graphNode("Reviewer 2"));
    expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Could not review");
    // The node's face shows the reviewer's own reason, not the backend prefix.
    expect(graphNode("Reviewer 2").textContent).toContain(reason);
    expect(graphNode("Reviewer 2").textContent).not.toContain(REVIEW_BLOCKED_ERROR_PREFIX);
  });

  test("an ordinary reviewer failure raises no start notice", () => {
    renderPipelineTab(reviewing());
    expect(screen.queryByTestId("reviewer-start-failures") === null).toBe(true);
  });

  for (const dedicated of [true, false]) {
    test.each(["failed", "incomplete"] as const)(
      `${dedicated ? "dedicated" : "synthetic"} Prepare inspector reflects %s validation commands`,
      (status) => {
        const run = validationRun();
        run.results[0] = { ...run.results[0]!, status, exitCode: status === "failed" ? 1 : null };
        renderPipelineTab(
          build({
            phase: "reviewing",
            sessions: [
              session("build", "work", 0),
              ...(dedicated
                ? [
                    session("package-preparation", "prep", 60, {
                      label: "Package Preparation Session",
                    }),
                  ]
                : []),
            ],
            validationRun: run,
          }),
        );
        selectNode("Prepare");
        expect(graphNode("Prepare").getAttribute("data-flow-state")).toBe("failed");
        expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Failed");
      },
    );
  }

  test("only the focused active view publishes its session, including reactivation", () => {
    const pipeline = build({
      phase: "reviewing",
      reviewers: [
        { agent: "claude", model: "opus" },
        { agent: "codex", model: "gpt" },
      ],
      sessions: [
        session("build", "build", 0),
        session("review", "reviewer", 60, {
          label: "Review 1",
          reviewPassId: "pass",
          status: "running",
        }),
      ],
      currentSessionIndex: 1,
    });
    pipelineStore().setState({
      pipelines: new Map([[pipeline.id, pipeline]]),
      viewedSessionIds: new Map(),
    });
    const Views = ({
      active,
      focused = active,
    }: {
      active: "build" | "review";
      focused?: "build" | "review";
    }) => (
      <>
        <section aria-label="Build view">
          <BuildChatTab
            data={{
              pipelineId: pipeline.id,
              environmentId: pipeline.environmentId,
              taskId: pipeline.taskId,
              isLocal: true,
            }}
            isActive={active === "build"}
            ownsGlobalShortcuts={focused === "build"}
          />
        </section>
        <section aria-label="Review view">
          <PipelineReviewTab
            pipelineId={pipeline.id}
            environmentId={pipeline.environmentId}
            passKey="review-pass-1"
            isActive={active === "review"}
            ownsGlobalShortcuts={focused === "review"}
          />
        </section>
      </>
    );
    const { rerender } = renderInBuildChat(<Views active="build" />);
    fireEvent.click(
      within(screen.getByRole("region", { name: "Build view" })).getByRole("tab", {
        name: /^Build,/,
      }),
    );
    expect(pipelineStore().getState().viewedSessionIds.get(pipeline.id)).toBe("build-session");
    // Hidden review follows progress but must not overwrite the visible selection.
    act(() =>
      pipelineStore()
        .getState()
        .replacePipeline({
          ...pipeline,
          backendRevision: 2,
          sessions: [
            ...pipeline.sessions.map((entry) =>
              entry.phase === "review"
                ? { ...entry, status: "idle" as const, reviewerOutcome: "completed" as const }
                : entry,
            ),
            session("review", "consolidation", 120, {
              label: "Consolidation",
              reviewPassId: "pass",
              status: "running",
            }),
          ],
          currentSessionIndex: 2,
        }),
    );
    expect(pipelineStore().getState().viewedSessionIds.get(pipeline.id)).toBe("build-session");
    rerender(<Views active="review" />);
    expect(pipelineStore().getState().viewedSessionIds.get(pipeline.id)).toBe(
      "consolidation-session",
    );
    rerender(<Views active="build" />);
    expect(pipelineStore().getState().viewedSessionIds.get(pipeline.id)).toBe("build-session");
  });

  test.each(["pending", "running"] as const)(
    "follows a %s reviewer retry instead of discarded consolidation",
    (status) => {
      const pipeline = reviewing();
      pipeline.reviewFanout!.reviewers[0] = { id: "r1", agent: "claude", model: "opus", status };
      pipeline.reviewFanout!.reviewers[1]!.status = "completed";
      pipeline.sessions = [
        session("review", "failed", 60, {
          label: "Review 1",
          reviewPassId: "r1",
          reviewerOutcome: "failed",
        }),
        session("review", "completed", 60, {
          label: "Review 2",
          reviewPassId: "r1",
          reviewerOutcome: "completed",
        }),
        session("review", "discarded", 120, {
          label: "Consolidation",
          reviewPassId: "r1",
          superseded: true,
        }),
      ];
      pipeline.reviewFanout!.reviewers[1]!.sessionKey = "completed";
      renderPipelineTab(pipeline);
      expect(graphNode("Reviewer 1").getAttribute("aria-selected")).toBe("true");
      expect(graphNode("Consolidation").getAttribute("data-flow-state")).toBe("cancelled");
    },
  );

  test("collapsed inspector retains an accessible name", () => {
    renderPipelineTab(reviewing());
    expect(screen.getByRole("tabpanel", { name: /^Reviewer 2,/ })).toBe(inspector());
    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    expect(screen.getByRole("tabpanel", { name: "Reviewer 2" })).toBe(inspector());
  });

  test.each(["cancelled", "interactive-request", "consolidated", "other-stage"])(
    "does not offer reviewer retry for %s",
    (reason) => {
      const pipeline = reviewing();
      if (reason === "cancelled") {
        pipeline.phase = "failed";
        pipeline.error = "Build cancelled by user";
      } else if (reason === "interactive-request") {
        pipeline.phase = "failed";
        pipeline.failureContext = { phase: "reviewing", kind: "interactive-request" };
      } else if (reason === "other-stage") {
        pipeline.phase = "failed";
        pipeline.failureContext = { phase: "verifying", kind: "stage-transition" };
      } else {
        pipeline.reviewFanout!.report = TEST_STRUCTURED_REVIEW_REPORT;
      }
      renderPipelineTab(pipeline);
      selectNode("Reviewer 1");
      expect(within(inspector()).queryByRole("button", { name: "Retry reviewer" }) === null).toBe(
        true,
      );
      fireEvent.contextMenu(graphNode("Reviewer 1"));
      expect(screen.queryByRole("menuitem", { name: "Retry reviewer" }) === null).toBe(true);
    },
  );

  test.each(["reviewing", "paused", "failed"] as const)(
    "offers retry for a failed reviewer in %s review",
    (phase) => {
      const pipeline = reviewing();
      pipeline.phase = phase;
      if (phase === "paused") pipeline.pausedFromPhase = "reviewing";
      if (phase === "failed")
        pipeline.failureContext = { phase: "reviewing", kind: "stage-transition" };
      renderPipelineTab(pipeline);
      selectNode("Reviewer 1");
      expect(
        within(inspector())
          .getByRole("button", { name: "Retry reviewer" })
          .hasAttribute("disabled"),
      ).toBe(false);
    },
  );

  test.each(["verifying", "creating-pr"] as const)(
    "a %s startup failure remains visible and retryable after a reviewer failure",
    (phase) => {
      renderPipelineTab(
        build({
          phase: "failed",
          error: "Could not launch the next stage",
          failureContext: { phase, kind: "stage-transition" },
          reviewers: reviewing().reviewers,
          sessions: [
            session("build", "build", 0),
            session("review", "rev-1", 60, {
              label: "Review 1",
              reviewerOutcome: "failed",
              error: "Historical reviewer failure",
            }),
            session("review", "rev-2", 60, { label: "Review 2", reviewerOutcome: "completed" }),
            session("review", "consolidation", 120, { label: "Consolidation" }),
            ...(phase === "creating-pr" ? [session("verify", "verify", 180)] : []),
          ],
        }),
      );
      selectNode(phase === "verifying" ? "Verify" : "PR");
      expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Failed");
      expect(graphNode(phase === "verifying" ? "Verify" : "PR").textContent).toContain(
        "Could not launch the next stage",
      );
      expect(
        within(inspector())
          .getByRole("button", { name: "Retry failed step" })
          .hasAttribute("disabled"),
      ).toBe(false);
    },
  );

  test("validation keeps Prepare running until terminal evidence arrives", () => {
    const pipeline = build({
      phase: "reviewing",
      sessions: [
        session("build", "build", 0),
        session("package-preparation", "prep", 60, { label: "Package Preparation Session" }),
      ],
      validationRun: validationRun({ status: "running", completedAt: undefined }),
    });
    renderPipelineTab(pipeline, { isActive: true });
    selectNode("Prepare");
    expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Running");
    act(() =>
      pipelineStore().setState({
        pipelines: new Map([[pipeline.id, { ...pipeline, validationRun: validationRun() }]]),
      }),
    );
    expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Complete");
  });
});

describe("pipeline zoom controls", () => {
  const largePanel = () => {
    const reviewers = Array.from({ length: 16 }, (_, index) => ({
      id: `r${index + 1}`,
      agent: "claude" as const,
      model: "opus",
      status: "running" as const,
    }));
    return build({
      phase: "reviewing",
      reviewers: reviewers.map(({ agent, model }) => ({ agent, model })),
      reviewFanout: { reviewers },
    });
  };

  test("toggle the zoom level between 100% and the whole graph in view", () => {
    renderPipelineTab(largePanel());
    const controls = screen.getByRole("group", { name: "Zoom" });
    const level = screen.getByTestId("pipeline-zoom-level");
    expect(level.textContent).toBe("100%");
    expect(within(controls).getAllByRole("button")).toHaveLength(4);
    expect(level.getAttribute("aria-label")).toBe("Zoom 100%, fit to view");
    fireEvent.click(level);
    const fitted = Number.parseInt(level.textContent!, 10);
    expect(fitted).toBeLessThan(100);
    expect(fitted).toBeGreaterThanOrEqual(20);
    expect(level.getAttribute("aria-label")).toBe(`Zoom ${fitted}%, reset to 100%`);
    fireEvent.click(level);
    expect(level.textContent).toBe("100%");
  });
});

describe("failed node faces", () => {
  const error =
    '\n  Reviewer exited with code 1\nTraceback (most recent call last):\n  File "review.py", line 4';

  test("show only the error's first line and keep the whole text as the description", () => {
    const pipeline = reviewing();
    pipeline.reviewFanout!.reviewers[0]!.error = error;
    renderPipelineTab(pipeline);
    const node = graphNode("Reviewer 1");
    expect(node.getAttribute("data-flow-state")).toBe("failed");
    const face = node.querySelector<HTMLElement>("[data-flow-node-error]")!;
    expect(face.textContent).toBe("Reviewer exited with code 1");
    expect(face.className).toContain("truncate");
    expect(face.getAttribute("aria-hidden")).toBe("true");
    const description = document.getElementById(node.getAttribute("aria-describedby")!)!;
    expect(description.textContent).toBe(error);
    expect(description.className).toContain("sr-only");
  });

  test("open the whole error in the tooltip", async () => {
    const pipeline = reviewing();
    pipeline.reviewFanout!.reviewers[0]!.error = error;
    renderPipelineTab(pipeline);
    const node = graphNode("Reviewer 1");
    fireEvent.click(node);
    act(() => node.focus());
    const tooltip = await screen.findByTestId("pipeline-node-error-tooltip");
    expect(tooltip.textContent).toContain("Reviewer exited with code 1");
    expect(tooltip.textContent).toContain('File "review.py", line 4');
  });
});

describe("a pipeline a restart rewound", () => {
  test("shows the superseded run as one previous attempt that expands into greyed steps", async () => {
    renderPipelineTab(rewoundToFirstVerify());

    expect(nodeTitles()).toEqual([
      "Ticket",
      "Setup",
      "Build",
      "Review",
      "Previous attempt",
      "Verify",
      "PR",
      "PR status",
      "Notes",
    ]);
    // The rerun is followed, not the history.
    expect(screen.getByTestId("pipeline-inspector-status").textContent).toBe("Running");
    // The step count is the live run's; the previous attempt is history.
    expect(screen.getByText(/^5 of 8 steps/)).toBeTruthy();

    selectNode("Previous attempt");
    expect(
      within(inspector()).getByText(/rewound the pipeline from round 2 to Verify of round 1/),
    ).toBeTruthy();
    expect(within(inspector()).queryByRole("button", { name: "Restart from here" }) === null).toBe(
      true,
    );
    fireEvent.click(within(inspector()).getByRole("button", { name: "Show steps" }));

    await waitFor(() => expect(queryGraphNode("Rework · round 2")).not.toBeNull());
    const fix = graphNode("Rework · round 2");
    expect(fix.hasAttribute("data-flow-superseded")).toBe(true);
    selectNode("Verify · round 2");
    expect(within(inspector()).getByText(/Superseded by a restart/)).toBeTruthy();
    // History is read, never restarted or retried.
    expect(within(inspector()).queryByRole("button", { name: "Restart from here" }) === null).toBe(
      true,
    );
    expect(within(inspector()).queryByRole("button", { name: "Retry failed step" }) === null).toBe(
      true,
    );

    selectNode("Previous attempt");
    fireEvent.click(within(inspector()).getByRole("button", { name: "Hide steps" }));
    await waitFor(() => expect(queryGraphNode("Rework · round 2") === null).toBe(true));
  });

  test("each historical reviewer retry opens its own transcript", async () => {
    const pipeline = rewoundToFirstVerify();
    const superseded = { supersededBy: "rewind-1", reviewPassId: "pass", label: "Review 1" };
    pipeline.sessions.splice(
      3,
      0,
      session("review", "failed-review", 1, {
        ...superseded,
        reviewerOutcome: "failed",
        agent: "codex",
        status: "error",
        error: "Codex's login was refused.",
      }),
      session("review", "retry-review", 2, { ...superseded, reviewerOutcome: "completed" }),
    );
    pipeline.currentSessionIndex = pipeline.sessions.length - 1;
    renderPipelineTab(pipeline, { isActive: true });
    for (const [index, key] of ["failed-review", "retry-review"].entries()) {
      selectNode("Previous attempt");
      const buttons = within(inspector()).getAllByRole("button", { name: "Review 1 · round 1" });
      fireEvent.click(buttons[index]!);
      await waitFor(() =>
        expect(pipelineStore().getState().viewedSessionIds.get(pipeline.id)).toBe(`${key}-session`),
      );
      expect(within(inspector()).queryByRole("region", { name: "Sign in to Codex" })).toBeFalsy();
    }
  });

  test.each([true, false])(
    "retained validation opens its own checks with sessions=%s",
    async (withSessions) => {
      const pipeline = rewoundToFirstVerify();
      if (!withSessions) pipeline.sessions = [];
      pipeline.rewinds![0]!.validationRun = validationRun({
        error: "Historical validation failure",
        status: "failed",
      });
      renderPipelineTab(pipeline);
      selectNode("Previous attempt");
      fireEvent.click(within(inspector()).getByRole("button", { name: "Validation" }));
      await waitFor(() =>
        expect(within(inspector()).getByText("Historical validation failure")).toBeTruthy(),
      );
      expect(
        within(inspector()).queryByRole("button", { name: "Restart from here" }) === null,
      ).toBe(true);
    },
  );

  test("historical validation cannot restart the newer live run", async () => {
    const pipeline = rewoundToFirstVerify({
      phase: "building",
      sessions: [session("build", "build", 0)],
      currentSessionIndex: 0,
      validationRun: validationRun({
        id: "live",
        startedAt: "2026-07-29T00:11:00.000Z",
        status: "running",
      }),
    });
    pipeline.rewinds![0]!.validationRun = validationRun({ id: "retained" });
    restartStepMock.mockClear();
    renderPipelineTab(pipeline);
    selectNode("Previous attempt");
    fireEvent.click(within(inspector()).getByRole("button", { name: "Show steps" }));
    await waitFor(() => expect(queryGraphNode("Validation")).not.toBeNull());
    selectNode("Validation");
    expect(within(inspector()).queryByRole("button", { name: "Restart validation" }) === null).toBe(
      true,
    );
    fireEvent.contextMenu(graphNode("Validation"));
    expect(screen.queryByRole("menuitem", { name: "Restart validation" }) === null).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(restartStepMock).not.toHaveBeenCalled();
    selectNode("Prepare");
    fireEvent.click(within(inspector()).getByRole("button", { name: "Restart validation" }));
    await waitFor(() =>
      expect(restartStepMock).toHaveBeenCalledWith(pipeline.id, "validation:live"),
    );
  });

  test("a live step still offers restart", () => {
    renderPipelineTab(rewoundToFirstVerify());
    selectNode("Review");
    expect(within(inspector()).getByRole("button", { name: "Restart from here" })).toBeTruthy();
  });
});

describe("node face rows", () => {
  const rows = (node: HTMLElement) =>
    [...node.querySelectorAll<HTMLElement>("[data-flow-node-row]")].map((row) => [
      row.getAttribute("data-flow-node-row"),
      row.textContent,
    ]);
  const running = (overrides: Partial<Parameters<typeof session>[3]> = {}) =>
    build({
      phase: "building",
      agentType: "claude",
      sessions: [
        session("build", "build", 0, {
          status: "running",
          completedAt: undefined,
          agent: "claude",
          model: "opus",
          reasoningEffort: "high",
          ...overrides,
        }),
      ],
    });

  test("ticks live durations without rebuilding actions or hidden faces", () => {
    let now = Date.parse(CREATED) + 5000;
    const date = spyOn(Date, "now").mockImplementation(() => now);
    const interval = spyOn(window, "setInterval");
    const actions = spyOn(eligibility, "pipelineSkipAction");
    const views = spyOn(faces, "pipelineNodeView");
    try {
      renderPipelineTab(running(), { isActive: true });
      const tick = interval.mock.calls.find(([, ms]) => ms === 1000)?.[0];
      if (typeof tick !== "function") throw new Error("Missing flow clock");
      const advance = () => {
        actions.mockClear();
        views.mockClear();
        const progress = screen.getByTestId("pipeline-progress");
        const before = progress.textContent;
        now += 1000;
        act(() => {
          tick();
        });
        expect(progress.textContent).not.toBe(before);
        expect(actions).not.toHaveBeenCalled();
        expect(views).not.toHaveBeenCalled();
      };
      advance();
      expect(graphNode("Build").textContent).toContain("6s");
      const toggle = screen.getByRole("button", { name: "Pipeline" });
      fireEvent.click(toggle);
      expect(views.mock.calls.map(([props]) => props.node.title)).toEqual(["Build"]);
      expect(actions).toHaveBeenCalledTimes(1);
      advance();
      fireEvent.click(toggle);
      expect(views.mock.calls.length).toBeGreaterThan(1);
      expect(graphNode("Build").textContent).toContain("7s");
    } finally {
      views.mockRestore();
      actions.mockRestore();
      interval.mockRestore();
      date.mockRestore();
    }
  });

  test("a running node puts its title, model and clock on three rows", () => {
    const now = Date.parse("2026-07-29T00:02:35.000Z");
    const dateNow = Date.now;
    Date.now = () => now;
    try {
      renderPipelineTab(running({ tokenCount: 48_200 }));
      const node = graphNode("Build");
      expect(rows(node)).toEqual([
        ["title", "Build"],
        ["detail", "claude · Opus · high"],
        ["runtime", "2m 35s · 48k tokensrunning"],
      ]);
      // The title is never squeezed by the clock: it shares its row with nothing.
      const title = node.querySelector<HTMLElement>("[data-flow-node-title]")!;
      expect(title.className).toContain("shrink-0");
      // Only the subtitle truncates, with its whole text in the tooltip.
      const detail = node.querySelector<HTMLElement>("[data-flow-node-detail]")!;
      expect(detail.className).toContain("truncate");
      expect(detail.title).toBe("claude · Opus · high");
      // The graph gives the taller face its own height, so its edges meet its centre.
      expect(node.style.height).toBe("82px");
    } finally {
      Date.now = dateNow;
    }
  });

  test("a running node whose provider has not reported usage shows a dash", () => {
    const now = Date.parse("2026-07-29T00:00:10.000Z");
    const dateNow = Date.now;
    Date.now = () => now;
    try {
      renderPipelineTab(running());
      const node = graphNode("Build");
      expect(screen.getByLabelText("Build runtime and token usage").textContent).toBe("10s · —");
      expect(node.textContent).not.toContain("Tokens pending");
      expect(node.getAttribute("aria-label")).toBe("Build, Running, 10s");
      selectNode("Build");
      expect(inspector().textContent).not.toContain("Tokens pending");
    } finally {
      Date.now = dateNow;
    }
  });

  test("every step that ran has its clock on the third row, the ticket its start", () => {
    renderPipelineTab(
      build({
        phase: "verifying",
        agentType: "claude",
        currentSessionIndex: 1,
        sessions: [
          // Recorded before stage sessions kept their end time.
          session("build", "build", 0, { completedAt: undefined }),
          session("verify", "verify", 3_420, { status: "running", completedAt: undefined }),
        ],
      }),
    );
    const runtimeRow = (title: string) =>
      graphNode(title).querySelector<HTMLElement>('[data-flow-node-row="runtime"]')?.textContent;
    const started = formatObservedAt(CREATED)!;
    const ticket = graphNode("Ticket");
    expect(runtimeRow("Ticket")).toBeUndefined();
    const startRow = ticket.querySelector('[data-flow-node-row="start"]');
    expect(startRow?.tagName).toBe("TIME");
    expect(startRow?.getAttribute("datetime")).toBe(CREATED);
    expect(startRow?.textContent).toBe(`Started ${started}`);
    expect(ticket.getAttribute("aria-label")).toBe(`Ticket, Started with, Started ${started}`);
    expect(ticket.style.height).toBe("82px");
    expect(runtimeRow("Setup")).toBe("0s");
    expect(runtimeRow("Build")).toBe("57m 0s");
  });

  test.each([undefined, "not-a-date"])(
    "a ticket with invalid or missing createdAt (%s) has no start or runtime row",
    (createdAt) => {
      const pipeline = build({});
      if (createdAt === undefined) Reflect.deleteProperty(pipeline, "createdAt");
      else pipeline.createdAt = createdAt;
      renderPipelineTab(pipeline);
      const ticket = graphNode("Ticket");
      expect(ticket.querySelector('[data-flow-node-row="start"]') === null).toBe(true);
      expect(ticket.querySelector('[data-flow-node-row="runtime"]') === null).toBe(true);
      expect(ticket.getAttribute("aria-label")).toBe("Ticket, Started with");
      expect(ticket.style.height).toBe("64px");
    },
  );

  test("steps ahead keep two rows, with their badge beside the title", () => {
    renderPipelineTab(running());
    const verify = graphNode("Verify");
    expect(verify.hasAttribute("data-flow-placeholder")).toBe(true);
    expect(rows(verify)).toEqual([
      ["title", "Verifyahead"],
      ["detail", "claude · Provider default"],
    ]);
    expect(verify.style.height).toBe("64px");
    expect(rows(graphNode("PR status"))).toEqual([
      ["title", "PR status"],
      ["detail", "No pull request yet"],
    ]);
  });

  test.each([false, true])("renders a production-shaped idle Build (paused: %s)", (paused) => {
    renderPipelineTab(
      build({
        phase: paused ? "paused" : "reviewing",
        ...(paused ? { pausedFromPhase: "building" as const } : {}),
        agentType: "claude",
        sessions: [
          {
            phase: "build",
            iteration: 0,
            sessionKey: "build",
            sdkSessionId: "build-session",
            status: "idle",
            startedAt: "2026-07-29T00:00:00.000Z",
            label: "Build Session",
            ...(paused ? { completedAt: "2026-07-29T00:00:50.000Z" } : { tokenCount: 1_200 }),
          },
        ],
      }),
    );
    const node = graphNode("Build");
    expect(node.getAttribute("data-flow-state")).toBe(paused ? "paused" : "complete");
    expect(screen.getByLabelText("Build runtime and token usage").textContent).toBe(
      paused ? "50s" : "1.2k tokens",
    );
    expect(node.style.height).toBe("82px");
  });

  test("a finished node keeps its final runtime on the third row", () => {
    renderPipelineTab(
      build({
        phase: "reviewing",
        agentType: "claude",
        sessions: [
          session("build", "build", 0, {
            agent: "claude",
            model: "opus",
            reasoningEffort: "high",
            tokenCount: 120_000,
          }),
        ],
      }),
    );
    const node = graphNode("Build");
    expect(node.getAttribute("data-flow-state")).toBe("complete");
    expect(rows(node)).toEqual([
      ["title", "Build"],
      ["detail", "claude · Opus · high"],
      ["runtime", "50s · 120k tokens"],
    ]);
    // Finishing does not change the node's height, so the graph does not jump.
    expect(node.style.height).toBe("82px");
  });
});

describe("Notes node labels and selection", () => {
  test.each(["building", "complete"] as const)(
    "labels %s notes with the current follow-up count",
    (phase) => {
      renderPipelineTab(build({ phase, keyInformation }));
      const notes = graphNode("Notes");
      expect(notes.getAttribute("aria-label")).toContain(phase === "complete" ? "Final" : "So far");
      expect(notes.querySelector('[data-flow-node-row="detail"]')?.textContent).toBe(
        "2 items to look at",
      );
    },
  );

  test("labels a single follow-up and an empty list", () => {
    const pipeline = build({ phase: "building", keyInformation: { ...keyInformation, tests: [] } });
    renderPipelineTab(pipeline);
    expect(graphNode("Notes").textContent).toContain("1 item to look at");
    act(() =>
      pipelineStore().setState({
        pipelines: new Map([[pipeline.id, { ...pipeline, keyInformation: undefined }]]),
      }),
    );
    expect(graphNode("Notes").textContent).toContain("Nothing flagged");
  });

  test.each(["open-pr", "push-no-pr", "commit-only"] as const)(
    "completed %s runs land on Notes rather than delivery",
    (policy) => {
      buildChatScope()
        .store(environmentStore)
        .setState({
          environments: [
            { id: "env-1", prUrl: "https://github.com/acme/widget/pull/7", prState: "open" },
          ],
        } as never);
      renderPipelineTab(
        build({
          phase: "complete",
          delivery: { policy, decidedAt: "2026-11-04T00:00:00.000Z" },
          sessions: [
            session("build", "build", 0),
            session("verify", "verify", 60),
            ...(policy === "commit-only" ? [] : [session("pr", "ship", 120)]),
          ],
        }),
      );
      expect(graphNode("Notes").getAttribute("data-flow-state")).toBe("complete");
      expect(graphNode("Notes").getAttribute("aria-selected")).toBe("true");
      expect(
        graphNode(policy === "open-pr" ? "PR status" : "No PR").getAttribute("aria-selected"),
      ).toBe("false");
    },
  );

  test.each(["building", "failed"] as const)("a %s run does not land on Notes", (phase) => {
    renderPipelineTab(build({ phase, sessions: [session("build", "build", 0)] }));
    expect(graphNode("Notes").getAttribute("aria-selected")).toBe("false");
    expect(graphNode("Build").getAttribute("aria-selected")).toBe("true");
  });

  test("a node the user picked keeps the selection when the run completes", () => {
    const pipeline = build({ sessions: [session("build", "build", 0)] });
    renderPipelineTab({ ...pipeline, phase: "building" });
    fireEvent.click(graphNode("Build"));
    act(() =>
      pipelineStore().setState({
        pipelines: new Map([[pipeline.id, { ...pipeline, phase: "complete" }]]),
      }),
    );
    expect(graphNode("Notes").getAttribute("data-flow-state")).toBe("complete");
    expect(graphNode("Build").getAttribute("aria-selected")).toBe("true");
  });
});

describe("sign-in recovery in the pipeline inspector", () => {
  const retryLabel = "Retry reviewer";
  const firstFailure = "Codex's first login was refused.";
  const secondFailure = "Codex's second login was refused.";
  const code = "FIXTURE-DEVICE-CODE";
  const signInLabel = "Sign in to Codex";
  const region = () => within(inspector()).getByRole("region", { name: signInLabel });

  function reviewFailures(second: "failed" | "running" = "failed") {
    return build({
      phase: "reviewing",
      currentSessionIndex: 1,
      reviewers: [{ agent: "codex" }, { agent: "codex" }],
      reviewFanout: {
        reviewers: [
          {
            id: "r1",
            agent: "codex",
            model: "gpt",
            status: "failed",
            sessionKey: "review-one",
            error: firstFailure,
          },
          { id: "r2", agent: "codex", model: "gpt", status: second, sessionKey: "review-two" },
        ],
      },
      sessions: [
        session("review", "review-one", 10, {
          label: "Review 1",
          reviewPassId: "r1",
          status: "error",
          agent: "codex",
        }),
        session("review", "review-two", 11, {
          label: "Review 2",
          reviewPassId: "r1",
          agent: "codex",
          status: second === "failed" ? "error" : "running",
          ...(second === "failed" ? { error: secondFailure } : {}),
        }),
      ],
    });
  }

  test("uses the failed reviewer's live error while the peer is still running", async () => {
    retryReviewerMock.mockClear();
    const pipeline = reviewFailures("running");
    renderPipelineTab(pipeline);
    selectNode("Reviewer 1");
    expect(within(region()).getByText(firstFailure)).toBeTruthy();
    fireEvent.click(within(region()).getByRole("button", { name: retryLabel }));
    await waitFor(() => expect(retryReviewerMock).toHaveBeenCalledWith(pipeline.id, "r1"));
    selectNode("Reviewer 2");
    expect(within(inspector()).queryByRole("region", { name: signInLabel })).toBeFalsy();
  });

  test("switching reviewers drops the device code and fences an in-flight auth poll", async () => {
    retryReviewerMock.mockClear();
    const response = Promise.withResolvers<{ state: string }>();
    const authClient = buildChatScope().client as FakeNodeClient;
    authClient.respond("begin_native_agent_sign_in", { code });
    authClient.respond("get_native_agent_auth_status", () =>
      authClient.calls("get_native_agent_auth_status").length === 1
        ? { state: "needs-auth" }
        : response.promise,
    );
    const timer = installControlledTimeout(PIPELINE_SIGN_IN_POLL_MS);
    try {
      const pipeline = reviewFailures();
      const { unmount } = renderPipelineTab(pipeline);
      selectNode("Reviewer 1");
      fireEvent.click(within(region()).getByRole("button", { name: signInLabel }));
      await within(region()).findByText(code);
      await waitFor(() => expect(timer.pendingCount()).toBe(1));
      await act(async () => {
        expect(timer.advance()).toBe(1);
      });
      await act(async () => {
        expect(timer.advance()).toBe(1);
      });
      expect(authClient.calls("get_native_agent_auth_status")).toHaveLength(2);

      selectNode("Reviewer 2");
      expect(within(region()).queryByText(code)).toBeFalsy();
      expect(within(region()).getByText(secondFailure)).toBeTruthy();
      await act(async () => response.resolve({ state: "signed-in" }));
      expect(retryReviewerMock).not.toHaveBeenCalled();
      fireEvent.click(within(region()).getByRole("button", { name: retryLabel }));
      await waitFor(() => expect(retryReviewerMock).toHaveBeenCalledWith(pipeline.id, "r2"));
      unmount();
      timer.assertDrained();
    } finally {
      response.resolve({ state: "signed-in" });
      timer.restore();
    }
  });

  test("stage retry shares the pending guard and keeps errors visible for another attempt", async () => {
    const pipeline = build({
      phase: "failed",
      error: firstFailure,
      failureContext: { phase: "building", kind: "prompt-dispatch", sessionId: "build-session" },
      sessions: [session("build", "build", 0, { status: "error" })],
    });
    const firstRetry = Promise.withResolvers<typeof pipeline>();
    const backend = buildChatScope().client as FakeNodeClient;
    backend.respond("retry_build_pipeline_stage", () =>
      backend.calls("retry_build_pipeline_stage").length === 1
        ? firstRetry.promise
        : { ...pipeline, phase: "building", error: undefined, backendRevision: 3 },
    );
    renderPipelineTab(pipeline);
    selectNode("Build");
    const label = "Retry failed step";
    const header = within(inspector()).getAllByRole("button", { name: label })[0]!;
    fireEvent.click(header);
    for (const button of within(inspector()).getAllByRole("button", { name: label })) {
      expect(button.hasAttribute("disabled")).toBe(true);
      fireEvent.click(button);
    }
    expect(backend.calls("retry_build_pipeline_stage")).toHaveLength(1);
    await act(async () => firstRetry.resolve({ ...pipeline, backendRevision: 2 }));
    const cardRetry = within(region()).getByRole("button", { name: label });
    expect(cardRetry.hasAttribute("disabled")).toBe(false);

    // Rejection from the card itself stays in the card and frees the button.
    backend.respond("retry_build_pipeline_stage", () => {
      throw new Error("Backend refused this retry");
    });
    fireEvent.click(cardRetry);
    expect((await within(region()).findByRole("alert")).textContent).toContain(
      "Backend refused this retry",
    );
    backend.respond("retry_build_pipeline_stage", {
      ...pipeline,
      phase: "building",
      error: undefined,
      backendRevision: 3,
    });
    fireEvent.click(within(region()).getByRole("button", { name: label }));
    await waitFor(() => expect(backend.calls("retry_build_pipeline_stage")).toHaveLength(3));
  });

  test("a confirmed login during a pending control leaves the reviewer retry available", async () => {
    retryReviewerMock.mockClear();
    const pipeline = reviewFailures();
    const paused = Promise.withResolvers<typeof pipeline>();
    const authClient = buildChatScope().client as FakeNodeClient;
    authClient.respond("pause_build_pipeline", () => paused.promise);
    authClient.respond("begin_native_agent_sign_in", { code });
    authClient.respond("get_native_agent_auth_status", () =>
      authClient.calls("get_native_agent_auth_status").length === 1
        ? { state: "signed-out" }
        : { state: "signed-in" },
    );
    const timer = installControlledTimeout(PIPELINE_SIGN_IN_POLL_MS);
    try {
      renderPipelineTab(pipeline);
      selectNode("Reviewer 1");
      fireEvent.click(within(region()).getByRole("button", { name: signInLabel }));
      await within(region()).findByText(code);
      await waitFor(() => expect(timer.pendingCount()).toBe(1));
      fireEvent.click(screen.getByRole("button", { name: "Pause" }));
      expect(
        within(region()).getByRole("button", { name: retryLabel }).hasAttribute("disabled"),
      ).toBe(true);
      await act(async () => {
        expect(timer.advance()).toBe(1);
      });
      await act(async () => {
        expect(timer.advance()).toBe(1);
      });
      expect(within(region()).getByRole("alert").textContent).toContain("Another pipeline control");
      expect(retryReviewerMock).not.toHaveBeenCalled();
      await act(async () =>
        paused.resolve({
          ...pipeline,
          phase: "paused",
          pausedFromPhase: "reviewing",
          backendRevision: 2,
        }),
      );
      fireEvent.click(within(region()).getByRole("button", { name: retryLabel }));
      await waitFor(() => expect(retryReviewerMock).toHaveBeenCalledWith(pipeline.id, "r1"));
      timer.assertDrained();
    } finally {
      paused.resolve(pipeline);
      timer.restore();
    }
  });
});

describe("pipeline reader state and a collapsed inspector", () => {
  const withValidation = () =>
    build({
      phase: "reviewing",
      reviewers: reviewing().reviewers,
      reviewFanout: {
        reviewers: [
          { id: "r1", agent: "claude", model: "opus", status: "completed" },
          { id: "r2", agent: "codex", model: "gpt", status: "running" },
        ],
      },
      sessions: [
        session("build", "build", 0),
        session("package-preparation", "prep", 60, { label: "Package Preparation Session" }),
      ],
      validationRun: validationRun(),
    });

  test("a reload keeps the pinned step and its Tests tab", async () => {
    const pipeline = withValidation();
    renderPipelineTab(pipeline);
    expect(graphNode("Prepare").getAttribute("aria-selected")).toBe("false");
    selectNode("Prepare");
    fireEvent.mouseDown(within(inspector()).getByRole("tab", { name: "Tests" }));
    fireEvent.click(within(inspector()).getByRole("tab", { name: "Tests" }));
    expect(
      within(inspector()).getByRole("tab", { name: "Tests" }).getAttribute("aria-selected"),
    ).toBe("true");

    // Reload: the tab unmounts and the window's stores start again.
    cleanup();
    await reloadFlowReaderStore();
    renderPipelineTab(pipeline);
    expect(graphNode("Prepare").getAttribute("aria-selected")).toBe("true");
    expect(
      within(inspector()).getByRole("tab", { name: "Tests" }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  test("collapsed, the selected step's actions follow a newer snapshot", async () => {
    retryReviewerMock.mockClear();
    const pipeline = reviewing();
    pipeline.reviewFanout!.reviewers[0]!.status = "running";
    delete pipeline.reviewFanout!.reviewers[0]!.error;
    renderPipelineTab(pipeline);
    selectNode("Reviewer 1");
    fireEvent.click(screen.getByRole("button", { name: "Pipeline" }));
    expect(screen.queryByRole("tablist", { name: "Build pipeline" }) === null).toBe(true);
    expect(within(inspector()).queryByRole("button", { name: "Retry reviewer" }) === null).toBe(
      true,
    );

    const failed = reviewing();
    act(() =>
      pipelineStore().setState({
        pipelines: new Map([[failed.id, { ...failed, backendRevision: 2 }]]),
      }),
    );
    const retry = within(inspector()).getByRole("button", { name: "Retry reviewer" });
    expect(retry.hasAttribute("disabled")).toBe(false);
    fireEvent.click(retry);
    await waitFor(() => expect(retryReviewerMock).toHaveBeenCalledWith(failed.id, "r1"));
  });

  test("the graph's context menu works again after a collapse and re-expand", async () => {
    renderPipelineTab(reviewing());
    const toggle = screen.getByRole("button", { name: "Pipeline" });
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    fireEvent.contextMenu(graphNode("Reviewer 1"));
    expect(await screen.findByRole("menuitem", { name: "Retry reviewer" })).toBeTruthy();
  });

  test("the header's graph toggle keeps the overview offset across collapse and expand", () => {
    const descriptors = ["clientHeight", "scrollHeight"].map(
      (name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const,
    );
    // Only the overview has a size; happy-dom lays nothing out.
    for (const [name, size] of [
      ["clientHeight", 400],
      ["scrollHeight", 2000],
    ] as const) {
      Object.defineProperty(HTMLElement.prototype, name, {
        configurable: true,
        get(this: HTMLElement) {
          return this.hasAttribute("data-flow-overview") ? size : 0;
        },
      });
    }
    try {
      const pipeline = reviewing();
      renderPipelineTab(pipeline);
      const overview = screen.getByTestId("pipeline-flow-scroll");
      const toggle = screen.getByRole("button", { name: "Pipeline" });
      // The toggle is portalled into the tab header, outside the overview.
      expect(overview.contains(toggle)).toBe(false);
      overview.scrollTop = 530;
      fireEvent.click(toggle);
      const viewKey = Object.keys(useFlowReaderStore.getState().entries).find((key) =>
        key.endsWith(pipeline.id),
      );
      expect(useFlowReaderStore.getState().entries[viewKey!]?.scrollTop?.expanded).toBe(530);
      // The collapsed inspector is shorter; the browser clamps the offset.
      overview.scrollTop = 0;
      fireEvent.click(toggle);
      expect(overview.scrollTop).toBe(530);
    } finally {
      for (const [name, descriptor] of descriptors) {
        if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
        else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
      }
    }
  });

  test("the Tests tab's validation time advances on the overview's clock", () => {
    let now = Date.parse("2026-07-29T00:03:10.000Z");
    const date = spyOn(Date, "now").mockImplementation(() => now);
    const interval = spyOn(window, "setInterval");
    try {
      renderPipelineTab(
        build({
          phase: "reviewing",
          sessions: [
            session("build", "build", 0),
            session("package-preparation", "prep", 60, {
              label: "Package Preparation Session",
            }),
          ],
          validationRun: validationRun({ status: "running", completedAt: undefined }),
        }),
        { isActive: true },
      );
      selectNode("Prepare");
      fireEvent.mouseDown(within(inspector()).getByRole("tab", { name: "Tests" }));
      fireEvent.click(within(inspector()).getByRole("tab", { name: "Tests" }));
      expect(within(inspector()).getByText(/Validation: 10\.0s\./)).toBeTruthy();
      const tick = interval.mock.calls.find(([, ms]) => ms === 1000)?.[0];
      if (typeof tick !== "function") throw new Error("Missing flow clock");
      now += 2000;
      act(() => {
        tick();
      });
      expect(within(inspector()).getByText(/Validation: 12\.0s\./)).toBeTruthy();
    } finally {
      interval.mockRestore();
      date.mockRestore();
    }
  });
});
