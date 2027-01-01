/**
 * A cancelled build or review is reported to its coordinator as someone's
 * decision to stop the work, never as a failure to recover from (#2057, to-do
 * 7545 (retired) task 4: a Codex coordinator restarted a build the user had
 * cancelled).
 */
import { describe, expect, test } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { coordinatorRestartRefusal } from "../build-pipeline/restart-targets.js";
import { BUILD_CANCELLED_NOTICE, buildPipelineStatus } from "./build-pipeline-status.js";
import {
  MULTI_REVIEW_CANCELLED_NOTICE,
  multiReviewStatus,
  renderCoordinatorStatusNotice,
} from "./status-wakes.js";
import { newChangeTestState, type ChangeTestItem } from "@orkestrator/protocol/change-tests";
import { resumeRefusal } from "../control-mcp/coordinator-tools.js";
import { workflowSummary } from "../build-pipeline/control-workflow-summary.js";

describe("the tests of a completed build", () => {
  const COMMIT = "a".repeat(40);
  const details = (item: Partial<ChangeTestItem> | null, noTestsReason?: string) =>
    buildPipelineStatus(
      {
        phase: "complete",
        changeTests: {
          ...newChangeTestState("required"),
          status: "finished",
          headRef: COMMIT,
          ...(noTestsReason ? { noTestsReason } : {}),
          items: item
            ? [
                {
                  id: "t1",
                  kind: "command",
                  target: "npm run e2e",
                  addedBy: "build",
                  reason: "",
                  status: "passed",
                  ...item,
                },
              ]
            : [],
        },
      },
      "p",
    )!.details.join("\n");

  test("names each gap with its reason, and asks nobody to approve it", () => {
    const gap = "The tool `npm` is missing on this machine. A second try gave the same.";
    const lines = details({ status: "unfinished", gap });
    expect(lines).toContain("1 without a pass needs a look.");
    expect(lines).toContain(
      `Tests need a look: \`npm run e2e\` (${gap.slice(0, -1)}). Nobody has to approve this; name it in your report.`,
    );
    expect(details(null, "Only a rename.")).toContain(
      "Tests: No tests ran. Why no test ran: Only a rename.",
    );
    expect(details({})).not.toMatch(/look|approve|no tests? ran/i);
  });

  test("many gaps stay one line of the one message sent anyway", () => {
    const status = buildPipelineStatus(
      {
        phase: "complete",
        changeTests: {
          ...newChangeTestState("required"),
          status: "finished",
          headRef: COMMIT,
          items: Array.from({ length: 300 }, (_, index) => ({
            id: `t${index}`,
            kind: "file" as const,
            target: `src/a-rather-long-directory-name/part-${index}.test.ts`,
            addedBy: "build" as const,
            reason: "",
            status: "skipped" as const,
            gap: `Every test in this file skipped itself. ${index} ${"x".repeat(400)}`,
          })),
        },
      },
      "p",
    )!;
    const { body } = renderCoordinatorStatusNotice(
      { kind: "build-pipeline", id: "p", label: "Many" },
      status,
    );
    const lines = body.split("\n").filter((line) => line.includes("Tests need a look"));
    expect(lines).toHaveLength(1);
    // Whole, with how many it leaves out: the message does not cut it.
    expect(lines[0]).toMatch(
      /; and \d+ more\. Nobody has to approve this; name it in your report\.$/,
    );
  });
});

const CANCELLED_AT = "2026-11-10T01:00:00.000Z";
const RESTART_TOOLS = /restart_build_pipeline_step|resume_build_pipeline|start_build_pipeline/;

describe("a cancelled build's coordinator notice", () => {
  test("is a cancel, not a failure, and offers nothing that would restart it", () => {
    const status = buildPipelineStatus(
      {
        phase: "failed",
        cancelledAt: CANCELLED_AT,
        error: "Build cancelled",
        taskTitle: "Add clampPercent",
        // A step failure before the cancel does not make it restartable.
        failureContext: { phase: "reworking", kind: "stage-transition" },
      },
      "pipeline-1",
    )!;
    expect(status).toMatchObject({
      state: "cancelled",
      tone: "info",
      terminal: true,
      headline: "was cancelled",
      mode: "off",
    });
    expect(status.details).toEqual(["Task: Add clampPercent", BUILD_CANCELLED_NOTICE]);
    expect(status.tools).toEqual(['get_build_pipeline { "pipelineId": "pipeline-1" }']);

    const rendered = renderCoordinatorStatusNotice(
      { kind: "build-pipeline", id: "pipeline-1", label: "Add clampPercent" },
      status,
    );
    expect(rendered.subject).toBe("Build pipeline Add clampPercent was cancelled");
    expect(rendered.notice).toMatchObject({ state: "cancelled", tone: "info" });
    expect(rendered.body).toContain(BUILD_CANCELLED_NOTICE);
    expect(rendered.body).not.toMatch(RESTART_TOOLS);
    expect(rendered.body.split("\n")[0]).toBe("Build pipeline `pipeline-1` was cancelled.");
  });

  test("says whose decision it is and not to start another build unasked", () => {
    expect(BUILD_CANCELLED_NOTICE).toContain("If you did not cancel it yourself, the user did");
    expect(BUILD_CANCELLED_NOTICE).toContain(
      "do not start another build for this ticket, unless the user asks you to",
    );
  });

  test("a legacy cancel recorded only in the error reads the same", () => {
    expect(buildPipelineStatus({ phase: "failed", error: "Build cancelled" }, "p")).toMatchObject({
      state: "cancelled",
      details: [BUILD_CANCELLED_NOTICE],
    });
  });

  test("keeps the reason when stopping every agent could not be confirmed", () => {
    const error = "Build cancelled, but stopping every agent could not be confirmed: offline";
    expect(
      buildPipelineStatus({ phase: "failed", cancelledAt: CANCELLED_AT, error }, "p")?.details,
    ).toEqual([`Error: ${error}`, BUILD_CANCELLED_NOTICE]);
  });

  test("each cancel is its own notice; a real failure is still a failure", () => {
    const key = (cancelledAt: string) =>
      buildPipelineStatus({ phase: "failed", cancelledAt, error: "Build cancelled" }, "p")!.key;
    // A build the user restarted from the UI and cancelled again is news again.
    expect(key(CANCELLED_AT)).not.toBe(key("2026-11-10T02:00:00.000Z"));
    expect(key(CANCELLED_AT)).not.toBe("failed");
    const failed = buildPipelineStatus(
      {
        phase: "failed",
        error: "Claude usage limit reached",
        failureContext: { phase: "reworking", kind: "stage-transition" },
      },
      "p",
    )!;
    expect(failed).toMatchObject({ key: "failed", state: "failed", tone: "failure" });
    expect(failed.details.join(" ")).not.toContain(BUILD_CANCELLED_NOTICE);
  });
});

describe("refusals a coordinator gets on a cancelled build", () => {
  const cancelled = {
    phase: "failed",
    cancelledAt: CANCELLED_AT,
    error: "Build cancelled",
  } as unknown as BuildPipeline;

  test("restart_build_pipeline_step does not invite a new build", () => {
    const message = coordinatorRestartRefusal(cancelled, undefined)?.message ?? "";
    expect(message).toContain("was cancelled, so it cannot be restarted");
    expect(message).toContain("the user did");
    expect(message).toContain("do not start another build for this ticket unless the user asks");
    // The wording Codex followed into a second build (to-do 7545 (retired) task 4, #2057).
    expect(message).not.toContain("Start a new build if the work is still wanted");
  });

  test("resume_build_pipeline says the same", () => {
    const message = resumeRefusal({ phase: "failed", error: "Build cancelled" });
    expect(message).toContain("cancelled, not paused");
    expect(message).toContain("do not start another build for this ticket unless the user asks");
  });

  test("get_build_pipeline shows that the failed build was cancelled", () => {
    expect(
      workflowSummary({
        id: "p",
        phase: "failed",
        error: "Build cancelled",
        cancelledAt: CANCELLED_AT,
      }),
    ).toMatchObject({ phase: "failed", cancelledAt: CANCELLED_AT });
    expect(workflowSummary({ id: "p", phase: "failed", error: "boom" })).not.toHaveProperty(
      "cancelledAt",
    );
  });
});

describe("a cancelled Multi Review's coordinator notice", () => {
  test("says the same: stopped on purpose, not to be launched again unasked", () => {
    const status = multiReviewStatus({ phase: "cancelled" }, "review-1")!;
    expect(status).toMatchObject({ state: "cancelled", headline: "was cancelled", terminal: true });
    expect(status.details).toEqual([MULTI_REVIEW_CANCELLED_NOTICE]);
    expect(MULTI_REVIEW_CANCELLED_NOTICE).toContain(
      "If you did not cancel it yourself, the user did",
    );
    expect(MULTI_REVIEW_CANCELLED_NOTICE).toContain(
      "Do not launch it again unless the user asks you to",
    );
    expect(status.tools.join(" ")).not.toMatch(/launch_multi_review|start_multi_review/);
  });
});

describe("a build that Build stopped before review", () => {
  test("completes with the reason, so the coordinator does not read it as lost work", () => {
    const status = buildPipelineStatus(
      {
        phase: "complete",
        taskTitle: "Add an export button",
        sessions: [
          {
            phase: "build",
            iteration: 0,
            sessionKey: "pipeline-1:build:0:a",
            sdkSessionId: "sdk-build",
            status: "idle",
            startedAt: CANCELLED_AT,
            label: "Build Session",
            buildOutcome: {
              continueReview: false,
              stopKind: "no-work-needed",
              stopReason: "The export button already exists.",
              reportedAt: CANCELLED_AT,
              appliedAt: CANCELLED_AT,
            },
          },
        ],
      } satisfies Partial<BuildPipeline>,
      "pipeline-1",
    )!;
    expect(status).toMatchObject({ state: "completed", headline: "completed" });
    expect(status.details).toContain(
      "Build found no further work, so review, fixes and the pull request were skipped: The export button already exists.",
    );
  });
});

describe("a build that waits for a signed-in account", () => {
  const waiting = {
    phase: "failed",
    taskTitle: "Add a button",
    error: "The fix session failed: the Codex account is signed out.",
    failureContext: { phase: "addressing-findings", kind: "stage-transition" },
    providerRecovery: {
      phase: "addressing-findings",
      iteration: 0,
      pending: {
        state: "account",
        cause: "authentication",
        agent: "codex",
        since: "2027-01-01T00:00:00.000Z",
      },
    },
  };

  test("names the cause and the provider, and stays followed", () => {
    const status = buildPipelineStatus(waiting, "p")!;
    expect(status).toMatchObject({
      state: "waiting",
      terminal: false,
      // A stopped build is told whatever the wake setting is, as a failed one is.
      mode: "off",
      headline: "stopped: the Codex account is signed out",
    });
    expect(status.details.join("\n")).toContain("the Codex account is signed out.");
    expect(status.details.join("\n")).toContain("goes on by itself");
    // Restarting it would race the build's own continuation.
    expect(status.tools).toEqual(['get_build_pipeline { "pipelineId": "p" }']);
    expect(workflowSummary({ ...waiting, id: "p" }).error).toBe(waiting.error);
  });

  test("is an ordinary failure once it no longer waits", () => {
    const { pending: _pending, ...providerRecovery } = waiting.providerRecovery;
    expect(buildPipelineStatus({ ...waiting, providerRecovery }, "p")).toMatchObject({
      key: "failed",
      terminal: true,
    });
  });
});
