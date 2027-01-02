import { useEffect, useState } from "react";
import { DndContext } from "@dnd-kit/core";
import { PaneTree } from "../../apps/web/src/components/pane-layout/PaneTree";
import { usePaneLayoutStore } from "../../apps/web/src/stores/paneLayoutStore";
import type { PaneSplit } from "../../apps/web/src/types/paneLayout";
import {
  BRANCH_PUSH_SESSION_LABEL,
  type BuildPipeline,
  type PipelineSession,
} from "@orkestrator/protocol/build-pipeline";
import type { CreateTabOptions } from "../../apps/web/src/contexts/TerminalContext";
import { TerminalProvider, useTerminalContext } from "../../apps/web/src/contexts/TerminalContext";
import { MultiReviewTab } from "../../apps/web/src/components/review/MultiReviewTab";
import { BUILD_PIPELINE_VERSION } from "../../apps/web/src/stores/buildPipelineStore";
import { BuildChatTab } from "../../apps/web/src/components/build-pipeline/BuildChatTab";
import { useBuildPipelineStore } from "../../apps/web/src/stores/buildPipelineStore";
import { useConfigStore } from "../../apps/web/src/stores/configStore";
import { useEnvironmentStore } from "../../apps/web/src/stores/environmentStore";
import { useKanbanStore } from "../../apps/web/src/stores/kanbanStore";
import { TEST_STRUCTURED_REVIEW_REPORT } from "../../apps/web/src/components/build-pipeline/structured-review-test-fixture";
import {
  gapTestPipeline,
  skippedTestPipeline,
  testsLastPipeline,
  fullMachinePipeline,
  lostRunnerPipeline,
  notReadyPipeline,
  silentRunnerPipeline,
  twiceTestedPipeline,
  untestedPipeline,
} from "./tests-last-pipeline";
import { keyInformation } from "../../apps/web/src/components/build-pipeline/key-information-test-fixture";
import { validationRun } from "../../apps/web/src/components/build-pipeline/pipeline-test-fixture";
import { usePrMonitorStore } from "../../apps/web/src/stores/prMonitorStore";
import { useFlowGraphViewStore } from "../../apps/web/src/stores/flowGraphViewStore";
import type { Environment } from "../../apps/web/src/types";
import type { NativeAgentBackgroundTaskSummary } from "@orkestrator/protocol/native-agent";
import { appCommandStore } from "../../apps/web/src/test/app-command-store";

/**
 * A build pipeline in one of a few shapes, for the pipeline flow graph's
 * browser checks. `?scenario=` picks it:
 *
 * - `fanout`: a multi-model review in progress — a running reviewer, a failed
 *   one, one queued and one starting — with Verify, PR and PR status ahead.
 * - `verify-report`: Rework after a Verify with mixed criterion results.
 * - `live-findings`: `fanout` with a focused reviewer that has reported findings,
 *   in a review whose worktree moved.
 * - `publication-conflict`: local resolution before the PR can open.
 * - `loops`: a finished pipeline that went round the fix loop once, with its
 *   pull request open and CI failing.
 * - `new`: a pipeline still setting up its environment.
 * - `building`: Build running on Claude Opus at high effort, with live usage;
 *   `&usage=none` before its provider has reported any.
 * - `rewound-loop`: round 1's Verify restarted after round 2 failed, so four
 *   consecutive steps (Verify, Fix 2, Review 2, Verify 2) are one previous
 *   attempt beside the rerun.
 * - `code-rewind`: a finished single-review pipeline whose Build wrote the
 *   package plan and recorded the commit it started from, for "Rewind code to
 *   here" and "Prepare package again".
 * - `reviewer-rerun`: a two-reviewer panel that consolidated, paused in Address
 *   Findings, so one reviewer can be rerun on its own; the fake backend answers
 *   "Restart reviewer" with the rewind the real one records.
 * - `tests-last`: a finished build that ran its listed tests after a clean
 *   review; `tests-last-running` is in its Test step after a repair, and
 *   `tests-last-skipped` is an older one, paused on a test file that skipped
 *   itself; `tests-last-gaps` finished with checks that have no pass;
 *   `tests-last-not-ready` finished with a check its change still breaks;
 *   `tests-last-none` needed no test; `tests-last-twice` ran a failing suite
 *   again after a fix; `tests-last-waiting` waits for a full machine, and
 *   `tests-last-no-room` waited so long that its Test step did not complete;
 *   `tests-last-lost` did not complete because each of its runners was lost.
 *   `tests-last-silent` runs on a test runner that does not answer.
 * - `error-notice`: a failed pipeline with multi-line diagnostics.
 *   `&unbrokenError` starts with a single long error token instead.
 *
 * `&stageActivity=waiting` gives the current session a turn that ended while
 * an agent and a shell task it launched still run; `&stageActivity=compacting`
 * a running turn that is compacting. `&stageActivity=settled` shows a completed
 * shell task with no transcript. `&stageActivity=stopped` rehydrates an older
 * failed stage snapshot with stale live task entries. `&stageActivity=long-turn`
 * starts a shell task early enough that its launch is above the visible tail.
 *
 * `&longTranscript` gives the current session a transcript that overflows its
 * inspector; `&longTranscript=report` also files a review report in its footer;
 * `&longTranscript=stages` gives every session one.
 * `&restore=1` reloads the last saved snapshot into the review pass, or into the
 * build tab with `&view=build`. `&autoSteer=1` turns the Auto-steer setting on. `&steer=refused` makes the
 * backend refuse every steer, leaving the message queued.
 *
 * Every backend command lands in `window.__pipelineCommands`, and every tab the
 * graph asks to open in `window.__openedTabs`.
 */

declare global {
  interface Window {
    __pipelineCommands?: Array<{ command: string; args: unknown }>;
    __openedTabs?: Array<{ type: string; options?: CreateTabOptions }>;
  }
}

const START = Date.parse("2026-10-26T09:00:00.000Z");
const at = (seconds: number) => new Date(START + seconds * 1_000).toISOString();

function message(id: string, text: string) {
  return { id, role: "assistant", parts: [{ type: "text", content: text }] };
}

function transcriptEntry(key: string, entry: number) {
  return message(
    `${key}-${entry}`,
    `Transcript entry ${entry}. ${"This line gives the transcript enough height to scroll. ".repeat(6)}`,
  );
}

function stage(
  phase: PipelineSession["phase"],
  key: string,
  start: number,
  duration: number | null,
  overrides: Partial<PipelineSession> = {},
): PipelineSession {
  return {
    phase,
    agent: "claude",
    model: "opus",
    iteration: 0,
    sessionKey: key,
    sdkSessionId: `${key}-session`,
    status: duration === null ? "running" : "idle",
    startedAt: at(start),
    ...(duration === null ? {} : { completedAt: at(start + duration) }),
    label: `${key} label`,
    messages: [message(`${key}-1`, `Transcript of ${key}.`)],
    messageRevision: 1,
    ...overrides,
  };
}

const SNAPSHOT = {
  title: "Build pipeline flow graph",
  description:
    "Make the build pipeline tab look like **Multi Review**: a flow graph and an inspector.",
  acceptanceCriteria: "- Left-to-right graph\n- Inspector below",
  comments: [{ text: "Remember the *mobile* layout." }],
  images: [],
};

function base(overrides: Partial<BuildPipeline>): BuildPipeline {
  const pipeline: BuildPipeline = {
    id: "flow-pipeline",
    taskId: "flow-task",
    projectId: "flow-project",
    environmentId: "flow-environment",
    environmentType: "local",
    agentType: "claude",
    phase: "building",
    sessions: [],
    currentSessionIndex: 0,
    iteration: 0,
    maxIterations: 3,
    createdAt: at(0),
    taskTitle: SNAPSHOT.title,
    taskSnapshot: SNAPSHOT,
    backendRevision: 1,
    controller: "backend",
    ...overrides,
  };
  if (new URLSearchParams(window.location.search).has("adopted")) {
    const build = pipeline.sessions.find((session) => session.phase === "build");
    if (build) {
      build.adoptedFromTabId = "original-tab";
      build.adoptedBuildNotes = {
        summary: "Finished interactive feature work.",
        workDone: ["Updated the workspace picker."],
        tests: [{ name: "Workspace checks", result: "passed" }],
        decisions: [],
        notDone: [],
      };
    }
  }
  return pipeline;
}

const PANEL = [
  { agent: "claude" as const, model: "opus" },
  { agent: "codex" as const, model: "gpt-6.1-sol" },
  { agent: "pi" as const, model: "kimi-k3" },
  { agent: "cursor" as const, model: "grok-4.6" },
];

const FAILURE = "Reviewer process exited with code 137\nOut of memory while reading the package";

function fanout(): BuildPipeline {
  return base({
    phase: "reviewing",
    reviewers: PANEL,
    currentSessionIndex: 2,
    sessions: [
      stage("build", "build", 30, 600),
      stage("package-preparation", "prep", 640, 120, { label: "Package Preparation Session" }),
      stage("review", "rev-1", 800, null, { label: "Review 1", tokenCount: 81_000 }),
      stage("review", "rev-2", 800, 60, {
        label: "Review 2",
        agent: "codex",
        model: "gpt-6.1-sol",
        reviewerOutcome: "failed",
        error: FAILURE,
      }),
    ],
    reviewFanout: {
      reviewers: [
        { id: "r1", agent: "claude", model: "opus", status: "running", sessionKey: "rev-1" },
        {
          id: "r2",
          agent: "codex",
          model: "gpt-6.1-sol",
          status: "failed",
          error: FAILURE,
          sessionKey: "rev-2",
        },
        {
          id: "r3",
          agent: "pi",
          model: "kimi-k3",
          status: "pending",
          admissionState: "queued",
          queuePosition: 1,
        },
        {
          id: "r4",
          agent: "cursor",
          model: "grok-4.6",
          status: "pending",
          admissionState: "admitting",
        },
      ],
    },
  });
}

function loops(): BuildPipeline {
  return base({
    phase: "complete",
    iteration: 1,
    currentSessionIndex: 8,
    sessions: [
      stage("build", "build", 30, 600),
      stage("review", "review", 640, 120, {
        label: "Review Session",
        reviewIssueCounts: { P0: 0, P1: 2, P2: 1 },
      }),
      stage("address-findings", "address", 770, 200),
      stage("verify", "verify", 980, 90),
      stage("rework", "fix", 1080, 300, { iteration: 1 }),
      stage("review", "review-2", 1390, 100, {
        iteration: 1,
        label: "Review Session",
        reviewIssueCounts: { P0: 0, P1: 0, P2: 0 },
      }),
      stage("verify", "verify-2", 1500, 80, { iteration: 1 }),
      stage("pr", "pr", 1590, 60, { iteration: 1, model: "haiku" }),
      stage("resolve-conflicts", "conflicts", 1660, 90, { iteration: 1 }),
    ],
    verificationResult: "pass",
  });
}

function nestedRewinds(): BuildPipeline {
  const previous = (id: string) => ({ supersededBy: id, supersededAt: at(1800) });
  return base({
    phase: "verifying",
    currentSessionIndex: 5,
    sessions: [
      stage("build", "outer-build", 30, 50, previous("outer")),
      stage("review", "review-failed", 90, 50, {
        ...previous("inner"),
        label: "Review 1",
        reviewPassId: "pass",
        reviewerOutcome: "failed",
      }),
      stage("review", "review-retry", 150, 50, {
        ...previous("inner"),
        label: "Review 1",
        reviewPassId: "pass",
        reviewerOutcome: "completed",
      }),
      stage("verify", "inner-verify", 210, 50, previous("inner")),
      stage("review", "outer-review", 270, 50, previous("outer")),
      stage("verify", "live-verify", 330, null),
    ],
    rewinds: [
      {
        id: "inner",
        at: at(900),
        fromPhase: "failed",
        fromIteration: 1,
        iteration: 0,
        step: { kind: "session", phase: "review" },
        supersededSessions: 3,
        validationRun: validationRun({ error: "Retained validation failure", status: "failed" }),
      },
      {
        id: "outer",
        at: at(1800),
        fromPhase: "verifying",
        fromIteration: 0,
        iteration: 0,
        step: { kind: "session", phase: "build" },
        supersededSessions: 2,
      },
    ],
  });
}

function validationRewind(reviewing: boolean): BuildPipeline {
  const pipeline = fanout();
  pipeline.rewinds = [
    {
      id: "validation-rewind",
      at: at(780),
      fromPhase: "building",
      fromIteration: 0,
      iteration: 0,
      step: { kind: "validation", implementationPhase: "build" },
      supersededSessions: 0,
      replacementValidationRunId: "replacement-validation",
      validationRun: validationRun({
        id: "retained-validation",
        startedAt: at(765),
        completedAt: at(775),
        status: "failed",
        error: "Retained validation failure",
      }),
    },
  ];
  pipeline.validationRun = validationRun({
    id: "replacement-validation",
    startedAt: at(780),
    status: reviewing ? "completed" : "running",
    completedAt: reviewing ? at(790) : undefined,
  });
  pipeline.sessions = reviewing ? pipeline.sessions : pipeline.sessions.slice(0, 1);
  pipeline.currentSessionIndex = pipeline.sessions.length - 1;
  if (reviewing) {
    pipeline.reviewers = PANEL.slice(0, 2);
    pipeline.reviewFanout!.reviewers = pipeline.reviewFanout!.reviewers.slice(0, 2);
    pipeline.reviewFanout!.reviewers.forEach((reviewer) => {
      reviewer.status = "running";
      delete reviewer.error;
    });
    pipeline.sessions
      .filter((session) => session.phase === "review")
      .forEach((session) => {
        session.status = "running";
        delete session.completedAt;
        delete session.error;
        delete session.reviewerOutcome;
      });
  } else {
    pipeline.phase = "building";
    delete pipeline.reviewFanout;
  }
  return pipeline;
}

function validationHistory(): BuildPipeline {
  const run = validationRun({
    id: "current-validation",
    status: "running",
    startedAt: at(520),
    completedAt: undefined,
  });
  return base({
    phase: "preparing-package",
    iteration: 1,
    currentSessionIndex: 5,
    sessions: [
      stage("build", "build", 0, 50),
      stage("package-preparation", "prep-0", 60, 50, { label: "Package Preparation Session" }),
      stage("review", "review", 200, 50),
      stage("verify", "verify", 300, 50),
      stage("rework", "fix", 400, 50, { iteration: 1 }),
      stage("package-preparation", "prep-1", 460, 50, {
        iteration: 1,
        label: "Package Preparation Session",
      }),
    ],
    validationRun: run,
    validationHistory: [
      {
        runId: "archived-validation",
        iteration: 0,
        headRef: "b".repeat(40),
        status: "completed",
        startedAt: at(110),
        completedAt: at(140),
        commands: [
          {
            id: "old-test",
            command: "mise run old-test",
            status: "failed",
            exitCode: 1,
            durationMs: 20_000,
          },
          {
            id: "old-lint",
            command: "mise run old-lint",
            status: "passed",
            exitCode: 0,
            durationMs: 5000,
          },
        ],
      },
    ],
  });
}

const RERUN_PASS = "rerun-pass";

/** A consolidated two-reviewer pass, the pipeline paused in Address Findings. */
function reviewerRerun(): BuildPipeline {
  const pass = { reviewPassId: RERUN_PASS };
  return base({
    phase: "paused",
    pausedFromPhase: "addressing-findings",
    reviewers: PANEL.slice(0, 2),
    // The smallest package the snapshot validator accepts (a legacy inline one).
    reviewPackage: {
      id: "rerun-package",
      round: 1,
      preparedAt: at(760),
      targetBranch: "main",
      baseRef: "a".repeat(40),
      headRef: "b".repeat(40),
      commit: null,
      completeDiff: "",
      changedFiles: [],
      validation: [],
      skippedFiles: [],
      uncommittedFiles: [],
      limitations: [],
    } as BuildPipeline["reviewPackage"],
    currentSessionIndex: 4,
    sessions: [
      stage("build", "build", 30, 600),
      stage("package-preparation", "prep", 640, 120, { label: "Package Preparation Session" }),
      stage("review", "rerun-rev-1", 800, 200, {
        ...pass,
        label: "Review 1",
        reviewerOutcome: "completed",
      }),
      stage("review", "rerun-rev-2", 800, 220, {
        ...pass,
        label: "Review 2",
        agent: "codex",
        model: "gpt-6.1-sol",
        reviewerOutcome: "completed",
      }),
      stage("review", "rerun-consolidation", 1030, 90, { ...pass, label: "Consolidation" }),
      stage("address-findings", "rerun-address", 1130, 60),
    ],
  });
}

/**
 * What `restart_build_pipeline_reviewer` leaves for a slot of a consolidated
 * pass: Consolidation and every later step superseded by one rewind, the panel
 * live again with that slot queued and the other slot's report kept.
 */
function rerunReviewerSlot(current: BuildPipeline, reviewerId: string): Partial<BuildPipeline> {
  const rewindId = "reviewer-rerun";
  const supersededAt = at(1300);
  const sessions = current.sessions.map((session) =>
    session.sessionKey === "rerun-consolidation" || session.phase === "address-findings"
      ? { ...session, supersededBy: rewindId, supersededAt }
      : session,
  );
  return {
    phase: "reviewing",
    pausedFromPhase: undefined,
    sessions,
    rewinds: [
      {
        id: rewindId,
        at: supersededAt,
        fromPhase: current.phase,
        fromIteration: current.iteration,
        iteration: current.iteration,
        step: { kind: "session", phase: "review" },
        sessionKey: reviewerId,
        supersededSessions: 2,
      },
    ],
    reviewFanout: {
      reviewers: [
        { id: RERUN_PASS, agent: "claude" as const, model: "opus", sessionKey: "rerun-rev-1" },
        {
          id: `${RERUN_PASS}:1`,
          agent: "codex" as const,
          model: "gpt-6.1-sol",
          sessionKey: "rerun-rev-2",
        },
      ].map(({ sessionKey, ...reviewer }) =>
        sessionKey === reviewerId
          ? { ...reviewer, status: "pending" as const }
          : {
              ...reviewer,
              status: "completed" as const,
              sessionKey,
              report: TEST_STRUCTURED_REVIEW_REPORT,
            },
      ),
    },
  };
}

function scenario(): BuildPipeline {
  const params = new URLSearchParams(window.location.search);
  const name = params.get("scenario");
  if (name === "error-notice") {
    return base({
      phase: "failed",
      currentSessionIndex: -1,
      error: params.has("unbrokenError")
        ? "W".repeat(64)
        : "Build failed.\n\n- Web typecheck failed\n  Exit code: 1\n    Cannot find module",
    });
  }
  if (name === "tests-last" || name === "tests-last-running") {
    return base(testsLastPipeline(name === "tests-last-running", stage, at));
  }
  if (name === "tests-last-waiting" || name === "tests-last-no-room") {
    return base(fullMachinePipeline(name === "tests-last-no-room", stage, at));
  }
  if (name === "tests-last-lost") return base(lostRunnerPipeline(stage, at));
  if (name === "tests-last-silent") return base(silentRunnerPipeline(stage, at));
  if (name === "tests-last-skipped") return base(skippedTestPipeline(stage, at));
  if (name === "tests-last-gaps") return base(gapTestPipeline(stage, at));
  if (name === "tests-last-not-ready") return base(notReadyPipeline(stage, at));
  if (name === "tests-last-none") return base(untestedPipeline(stage, at));
  if (name === "tests-last-twice") return base(twiceTestedPipeline(stage, at));
  if (name === "reviewer-rerun") return reviewerRerun();
  if (name === "validation-history") return validationHistory();
  if (name === "nested-rewinds") return nestedRewinds();
  if (name === "validation-rewind") return validationRewind(false);
  if (name === "review-after-validation-rewind") return validationRewind(true);
  if (name === "live-findings") {
    // A focused reviewer with findings so far, in a review whose worktree moved.
    const pipeline = fanout();
    const issue = TEST_STRUCTURED_REVIEW_REPORT.issues[0] ?? {
      severity: "P2" as const,
      confidence: 90,
      category: "correctness" as const,
      title: "Retry drops the queued message",
      file: "src/queue.ts",
      line: 12,
      symbol: "retry",
      description: "The retry clears the queue.",
      evidence: "src/queue.ts:12",
      suggestion: "Keep the queue.",
      verification: "Run the queue test.",
    };
    pipeline.reviewFanout!.snapshotStale = true;
    pipeline.reviewFanout!.reviewers[0] = {
      ...pipeline.reviewFanout!.reviewers[0]!,
      lens: { label: "Security", instruction: "Look for injection." },
      provisionalFindings: [
        {
          id: "a".repeat(24),
          reportedAt: at(900),
          issue: { ...issue, title: "Retry drops the queued message" },
        },
      ],
    };
    return pipeline;
  }
  if (name === "failed-review") {
    const pipeline = fanout();
    pipeline.phase = "failed";
    pipeline.error = "Consolidation could not read the review package";
    pipeline.failureContext = {
      phase: "reviewing",
      kind: "stage-transition",
      sessionId: "consolidation-session",
    };
    pipeline.sessions = [
      ...pipeline.sessions.map((session) =>
        session.phase === "review"
          ? {
              ...session,
              status: "idle" as const,
              reviewerOutcome: "completed" as const,
            }
          : session,
      ),
      stage("review", "consolidation", 900, 30, { label: "Consolidation", status: "error" }),
    ];
    pipeline.currentSessionIndex = pipeline.sessions.length - 1;
    pipeline.reviewFanout!.reviewers = pipeline.reviewFanout!.reviewers.map((reviewer) => ({
      ...reviewer,
      status: "completed",
      report: TEST_STRUCTURED_REVIEW_REPORT,
    }));
    return pipeline;
  }
  if (name === "validation") {
    const pipeline = fanout();
    pipeline.sessions = pipeline.sessions.slice(0, 2);
    pipeline.currentSessionIndex = 1;
    delete pipeline.reviewFanout;
    pipeline.validationRun = validationRun({
      status: "running",
      startedAt: at(770),
      completedAt: undefined,
    });
    return pipeline;
  }
  if (name === "verify-report") {
    const verificationFeedback =
      "At **390 px**, the inspector covers the last line of the transcript. The desktop layout passes.";
    return base({
      phase: "reworking",
      iteration: 1,
      currentSessionIndex: 3,
      taskSnapshot: {
        ...SNAPSHOT,
        acceptanceCriteria:
          "- Lay out the graph from left to right.\n- Keep the full transcript readable on mobile.\n- Support keyboard navigation.",
      },
      verificationResult: "fail",
      verificationFeedback,
      sessions: [
        stage("build", "build", 30, 600),
        stage("review", "review", 640, 120),
        stage("verify", "verify", 780, 90, {
          structuredResultStatus: "accepted",
          verificationResult: "fail",
          verificationFeedback,
          messages: [
            {
              ...message(
                "ticket",
                "Check the pipeline graph and inspector against the acceptance criteria.",
              ),
              role: "user",
            },
            message(
              "desktop",
              "The graph flows left to right at desktop width. I also checked the inspector at the narrow breakpoint.",
            ),
            message(
              "mobile",
              "I reproduced the overlap in `PipelineFlow.spec.ts` at 390 × 844. The last line stays behind the controls even after scrolling to the bottom.",
            ),
          ],
          acceptanceCriteriaResults: [
            {
              id: "ac-1",
              status: "passed",
              evidence: "Each stage starts to the right of its predecessor.",
            },
            {
              id: "ac-2",
              status: "failed",
              evidence: "The controls obscure the last line at 390 × 844.",
            },
            {
              id: "ac-3",
              status: "not-checked",
              evidence: "The mobile check stopped before the keyboard test.",
            },
          ],
        }),
        stage("rework", "rework", 880, null, { iteration: 1 }),
      ],
    });
  }
  if (name === "ticket-tiles") {
    // A finished run, so the Ticket node can show the last Verify's ticks.
    const pipeline = loops();
    pipeline.sessions = pipeline.sessions.map((session) =>
      session.sessionKey === "verify-2"
        ? {
            ...session,
            acceptanceCriteriaResults: [
              {
                id: "ac-1",
                status: "passed",
                evidence: "PipelineFlow.spec.ts lays the graph out.",
              },
              { id: "ac-2", status: "not-checked", evidence: "Needs a real phone." },
            ],
          }
        : session,
    );
    pipeline.taskSnapshot = {
      ...SNAPSHOT,
      description: [
        "Make the build pipeline tab look like **Multi Review**.",
        "## Problem",
        "The ticket is one long blob.",
        "## Context",
        "The Ticket node is the first step.",
        "## Constraints",
        "Keep old snapshots readable.",
        "## Delivery",
        "Policy: push-no-pr",
        "## Rollout",
        "No flag.",
      ].join("\n\n"),
    };
    return pipeline;
  }
  if (name === "images") {
    const pipeline = fanout();
    pipeline.taskSnapshot = {
      ...SNAPSHOT,
      images: [
        {
          filename: "reference.svg",
          data: btoa(
            '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>',
          ),
        },
        {
          filename: "reference.bmp",
          data: "Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AA==",
        },
      ],
    };
    return pipeline;
  }
  if (name === "building") {
    const reported = new URLSearchParams(window.location.search).get("usage") !== "none";
    return base({
      phase: "building",
      sessions: [
        stage("build", "build", 30, null, {
          reasoningEffort: "high",
          ...(reported ? { tokenCount: 48_200 } : {}),
        }),
      ],
    });
  }
  if (name === "rewound-loop") {
    const previous = { supersededBy: "loop-rewind", supersededAt: at(1500) };
    return base({
      phase: "verifying",
      currentSessionIndex: 6,
      sessions: [
        stage("build", "build", 30, 300),
        stage("review", "review", 340, 200),
        stage("verify", "verify-1", 560, 100, { ...previous, verificationResult: "fail" }),
        stage("rework", "fix-2", 680, 200, { ...previous, iteration: 1 }),
        stage("review", "review-2", 900, 200, { ...previous, iteration: 1 }),
        stage("verify", "verify-2", 1120, 100, {
          ...previous,
          iteration: 1,
          status: "error",
          error: "Verification failed after 2 iterations",
        }),
        stage("verify", "verify-1-rerun", 1510, null),
      ],
      rewinds: [
        {
          id: "loop-rewind",
          at: at(1500),
          fromPhase: "failed",
          fromIteration: 1,
          iteration: 0,
          step: { kind: "session", phase: "verify" },
          sessionKey: "verify-1",
          supersededSessions: 4,
        },
      ],
    });
  }
  if (name === "code-rewind") {
    return base({
      phase: "complete",
      currentSessionIndex: 2,
      sessions: [
        stage("build", "build", 30, 600, {
          headAtStart: "a".repeat(40),
          producedReviewPackagePlan: true,
        }),
        stage("review", "review", 640, 300, { headAtStart: "b".repeat(40) }),
        stage("verify", "verify", 960, 200, { headAtStart: "c".repeat(40) }),
      ],
    });
  }
  if (name === "notes") {
    const pipeline = loops();
    pipeline.keyInformation = keyInformation;
    pipeline.taskSnapshot.acceptanceCriteriaItems = [
      { id: "phone", text: "Works on a real phone" },
    ];
    pipeline.sessions.findLast((session) => session.phase === "verify")!.acceptanceCriteriaResults =
      [{ id: "phone", status: "not-checked", evidence: "Needs a device." }];
    return pipeline;
  }
  if (name === "publication-conflict") {
    return base({
      phase: "resolving-conflicts",
      currentSessionIndex: 4,
      steps: {
        pr: { agent: "claude", model: "haiku" },
        "resolve-conflicts": { agent: "claude", model: "opus" },
      },
      sessions: [
        stage("build", "build", 30, 600),
        stage("review", "review", 640, 120),
        stage("verify", "verify", 770, 90),
        stage("pr", "publication", 870, 15, { model: "haiku", prPublication: "conflict" }),
        stage("resolve-conflicts", "resolution", 890, null),
      ],
      verificationResult: "pass",
    });
  }
  if (name === "loops") return loops();
  if (name === "new") return base({ phase: "waiting-for-setup", sessions: [] });
  return fanout();
}

function installBackend(pipeline: BuildPipeline) {
  let authoritative = pipeline;
  const save = (next: BuildPipeline) => {
    authoritative = next;
    sessionStorage.setItem("pipeline-flow-snapshot", JSON.stringify(next));
    return next;
  };
  window.__pipelineCommands = [];
  window.orkestrator = {
    invoke: async <T,>(command: string, args?: Record<string, unknown>) => {
      window.__pipelineCommands!.push({ command, args });
      const current = authoritative;
      const next = (changes: Partial<BuildPipeline>) =>
        save({ ...current, ...changes, backendRevision: current.backendRevision + 1 }) as T;
      switch (command) {
        case "get_build_pipeline":
          return {
            id: current.id,
            projectId: current.projectId,
            environmentId: current.environmentId,
            version: BUILD_PIPELINE_VERSION,
            revision: current.backendRevision,
            updatedAt: at(1800),
            snapshot: current,
          } as T;
        case "restart_build_pipeline_step":
          return next({});
        case "send_build_pipeline_message":
          return next({
            pendingUserMessages: [
              ...(current.pendingUserMessages ?? []),
              {
                id: `queued-${current.backendRevision}`,
                text: String(args?.text),
                createdAt: at(1800),
              },
            ],
          });
        case "steer_queued_build_pipeline_message": {
          if (new URLSearchParams(window.location.search).get("steer") === "refused") {
            return {
              pipeline: next({}),
              delivery: "queued",
              notice: "This turn cannot accept more steering.",
            } as T;
          }
          const uncertain = new URLSearchParams(window.location.search).get("steer") === "unknown";
          const message = current.pendingUserMessages?.find(
            (entry) => entry.id === args?.messageId,
          );
          return {
            pipeline: next({
              ...(uncertain && message
                ? {
                    pendingUserSteers: [
                      ...(current.pendingUserSteers ?? []),
                      { ...message, requestId: "fixture-steer" },
                    ],
                  }
                : {}),
              pendingUserMessages: current.pendingUserMessages?.filter(
                (message) => message.id !== args?.messageId,
              ),
            }),
            delivery: uncertain ? "unconfirmed" : "steered",
          } as T;
        }
        case "remove_queued_build_pipeline_message":
          return {
            pipeline: next({
              pendingUserMessages: current.pendingUserMessages?.filter(
                (message) => message.id !== args?.messageId,
              ),
            }),
            removed: true,
          } as T;
        case "preview_build_pipeline_code_rewind":
          return {
            pipelineId: current.id,
            sessionKey: args?.stageId,
            iteration: 0,
            targetCommit: "a".repeat(40),
            head: "c".repeat(40),
            commits: [
              { sha: "c".repeat(40), subject: "fix: address the review" },
              { sha: "b".repeat(40), subject: "feat: draw the flow graph" },
            ],
            commitCount: 2,
            upstream: { ref: "origin/flow", droppedCommits: 2 },
          } as T;
        case "rewind_build_pipeline_code":
          return next({ phase: "building" });
        case "cancel_build_pipeline":
          return next({
            phase: "failed",
            error: "Build cancelled by user",
            failureContext: undefined,
            pausedFromPhase: undefined,
          });
        case "fixture_progress": {
          const nextPipeline = save({
            ...current,
            backendRevision: current.backendRevision + 1,
            reviewFanout: {
              ...current.reviewFanout!,
              reviewers: current.reviewFanout!.reviewers.map((reviewer) =>
                reviewer.id === "r1"
                  ? {
                      ...reviewer,
                      status: "completed" as const,
                      report: TEST_STRUCTURED_REVIEW_REPORT,
                    }
                  : reviewer,
              ),
            },
            sessions: current.sessions.map((session) =>
              session.sessionKey === "rev-1"
                ? {
                    ...session,
                    status: "idle" as const,
                    completedAt: at(1000),
                    reviewerOutcome: "completed" as const,
                    messages: [message("rev-1-final", "Finished while inactive.")],
                    messageRevision: 2,
                  }
                : session,
            ),
          });
          // Simulate a tab eviction/missed event: the next mount must read the backend.
          appCommandStore(useBuildPipelineStore.def).setState({ pipelines: new Map() });
          return nextPipeline as T;
        }
        case "fixture_append_transcript": {
          const nextPipeline = save({
            ...current,
            backendRevision: current.backendRevision + 1,
            sessions: current.sessions.map((session, index) =>
              index === current.currentSessionIndex
                ? {
                    ...session,
                    messages: [
                      ...session.messages!,
                      transcriptEntry(session.sessionKey, session.messages!.length + 1),
                    ],
                    messageRevision: session.messageRevision! + 1,
                  }
                : session,
            ),
          });
          appCommandStore(useBuildPipelineStore.def).getState().replacePipeline(nextPipeline);
          return nextPipeline as T;
        }
        case "fixture_update_error": {
          const nextPipeline = save({
            ...current,
            error: String(args?.error),
            backendRevision: current.backendRevision + 1,
          });
          appCommandStore(useBuildPipelineStore.def).getState().replacePipeline(nextPipeline);
          return nextPipeline as T;
        }
        case "pause_build_pipeline":
          return next({ phase: "paused", pausedFromPhase: "reviewing" });
        case "resume_build_pipeline":
          return next({ phase: "reviewing", pausedFromPhase: undefined });
        case "retry_build_pipeline_reviewer":
          return next({
            reviewFanout: {
              reviewers: current.reviewFanout!.reviewers.map((reviewer) =>
                reviewer.id === args?.reviewerId
                  ? {
                      id: reviewer.id,
                      agent: reviewer.agent,
                      model: reviewer.model,
                      status: "pending",
                    }
                  : reviewer,
              ),
            },
          });
        case "restart_build_pipeline_reviewer":
          if (!current.reviewFanout) {
            return next(rerunReviewerSlot(current, String(args?.reviewerId)));
          }
          return next({
            reviewFanout: {
              reviewers: current.reviewFanout!.reviewers.map((reviewer) =>
                reviewer.id === args?.reviewerId
                  ? {
                      id: reviewer.id,
                      agent: reviewer.agent,
                      model: reviewer.model,
                      status: "pending",
                    }
                  : reviewer,
              ),
            },
          });
        case "stop_build_pipeline_reviewer":
          return next({
            reviewFanout: {
              reviewers: current.reviewFanout!.reviewers.map((reviewer) =>
                reviewer.id === args?.reviewerId
                  ? { ...reviewer, status: "cancelled", completedAt: at(1000) }
                  : reviewer,
              ),
            },
          });
        default:
          // Catalogue and status reads have nothing to say in this fixture.
          if (/^(get|list)_/.test(command)) return null as T;
          throw new Error(`Unexpected fixture command: ${command}`);
      }
    },
    listen: () => () => undefined,
  } as unknown as Window["orkestrator"];
}

function TabRecorder({ onOpen }: { onOpen: (options: CreateTabOptions) => void }) {
  const { setCreateTab } = useTerminalContext();
  useEffect(() => {
    window.__openedTabs = [];
    setCreateTab((type, options) => {
      window.__openedTabs!.push({ type, options });
      if (type === "multi-review" && options) onOpen(options);
      return true;
    });
    return () => setCreateTab(null);
  }, [setCreateTab, onOpen]);
  return null;
}

/** What the supervisor keeps of a stage's agent at work (`PipelineSession.activity`). */
function withStageActivity(pipeline: BuildPipeline, kind: string) {
  const session = pipeline.sessions[pipeline.currentSessionIndex]!;
  const launched = new Date(Date.now() - 4 * 60_000).toISOString();
  session.status = "running";
  session.turnStartedAt = new Date(Date.now() - 6 * 60_000).toISOString();
  session.messages = [
    message(
      "activity-1",
      "I'll run the full comparison in the background and review the bridge meanwhile.",
    ),
    {
      id: "activity-2",
      role: "assistant",
      parts: [
        {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolUseId: "toolu_review",
          backgroundTaskId: "agent-review",
          toolState: "success",
          toolArgs: { description: "Review the bridge changes", run_in_background: true },
        },
      ],
    },
    message("activity-3", "Both are running. I'll check the comparison output when it finishes."),
  ];
  const backgroundTasks: NativeAgentBackgroundTaskSummary[] = [
    {
      id: "agent-review",
      status: "running",
      kind: "agent",
      description: "Review the bridge changes",
      toolUseId: "toolu_review",
      startedAt: launched,
    },
    {
      id: "bash-compare",
      status: "running",
      kind: "shell",
      description: "Run the full transcript comparison",
      command: "bun scripts/compare-transcripts.ts --all",
      startedAt: launched,
      outputTail: "Compared 390 of 644 sessions",
    },
  ];
  if (kind === "settled") {
    session.messages = [];
    session.status = "idle";
    session.activity = {
      backgroundTasks: [
        { ...backgroundTasks[1]!, status: "completed", settledAt: new Date().toISOString() },
      ],
    };
    return;
  }
  if (kind === "stopped") {
    pipeline.phase = "failed";
    pipeline.error = "The stage was stopped";
    session.activity = {
      backgroundTasks: [
        ...backgroundTasks,
        {
          id: "setup-check",
          kind: "shell",
          status: "completed",
          description: "Check the transcript fixture",
          settledAt: new Date().toISOString(),
        },
      ],
    };
    return;
  }
  if (kind === "compacting") {
    session.activity = { backgroundTasks, turn: { compacting: true } };
    return;
  }
  if (kind === "long-turn") {
    // A foreground command Claude moved to the background early in a long
    // turn: its launch row sits far above the turn's last message.
    session.messages = [
      message("long-turn-1", "I'll rewrap the timing guide and check its links."),
      {
        id: "long-turn-2",
        role: "assistant",
        parts: [
          {
            type: "tool-invocation",
            content: "Bash",
            toolName: "Bash",
            toolUseId: "toolu_rewrap",
            toolState: "success",
            toolArgs: { command: "python3 scripts/rewrap.py docs/development/timing.md" },
            toolOutput:
              "Command did not complete within its 120s timeout and was moved to the background (ID: rewrap).",
          },
        ],
      },
      message("long-turn-3", "While that runs, I'll update the links in the other guides."),
      ...Array.from({ length: 40 }, (_, index) => transcriptEntry("long-turn-progress", index + 1)),
      message(
        "long-turn-4",
        "Every link now points at the living docs. The rewrap is still running.",
      ),
    ];
    session.awaitingBackgroundWork = true;
    session.activity = {
      backgroundTasks: [
        {
          id: "rewrap",
          status: "running",
          kind: "shell",
          description: "python3 scripts/rewrap.py docs/development/timing.md",
          command: "python3 scripts/rewrap.py docs/development/timing.md",
          toolUseId: "toolu_rewrap",
          startedAt: launched,
        },
      ],
    };
    return;
  }
  session.awaitingBackgroundWork = true;
  session.activity = { backgroundTasks };
}

/** Seeds the stores and the fake backend before the first render. */
function seed(): BuildPipeline {
  const params = new URLSearchParams(window.location.search);
  const stored = params.has("restore") ? sessionStorage.getItem("pipeline-flow-snapshot") : null;
  const pipeline: BuildPipeline = stored ? JSON.parse(stored) : scenario();
  if (params.has("unfinished")) pipeline.phase = "verifying";
  const delivered = params.get("delivered");
  if (delivered === "push-no-pr" || delivered === "commit-only") {
    // A build that ended on the ticket's policy instead of a pull request.
    pipeline.phase = "complete";
    pipeline.delivery = { policy: delivered, decidedAt: "2026-11-02T00:00:00.000Z" };
    pipeline.deliveryPolicy = delivered;
    pipeline.sessions = pipeline.sessions
      .filter((session) => session.phase !== "pr" && session.phase !== "resolve-conflicts")
      .map((session) => ({ ...session, status: "idle" as const }));
    if (delivered === "push-no-pr") {
      pipeline.sessions.push({
        ...pipeline.sessions.at(-1)!,
        phase: "pr",
        label: BRANCH_PUSH_SESSION_LABEL,
        sessionKey: `${pipeline.id}:pr:push`,
        sdkSessionId: `${pipeline.id}-push-session`,
      });
    }
    pipeline.currentSessionIndex = pipeline.sessions.length - 1;
  }
  if (params.has("remote")) {
    pipeline.environmentId = "remote-environment";
    pipeline.id = "remote-pipeline";
    pipeline.environmentType = "containerized";
    pipeline.sessions = pipeline.sessions.map((session) => ({
      ...session,
      sdkSessionId: `remote-${session.sessionKey}-session`,
    }));
  }
  if (params.has("longTranscript")) {
    const session = pipeline.sessions[pipeline.currentSessionIndex]!;
    const long = params.get("longTranscript") === "stages" ? pipeline.sessions : [session];
    for (const each of long) {
      each.messages = Array.from({ length: 40 }, (_, index) =>
        transcriptEntry(each.sessionKey, index + 1),
      );
    }
    if (params.get("longTranscript") === "report") {
      session.reviewReport = TEST_STRUCTURED_REVIEW_REPORT;
    }
  }
  const stageActivity = params.get("stageActivity");
  if (stageActivity) withStageActivity(pipeline, stageActivity);
  installBackend(pipeline);
  if (params.has("autoSteer")) {
    const { config } = appCommandStore(useConfigStore.def).getState();
    appCommandStore(useConfigStore.def).setState({
      config: { ...config, global: { ...config.global, autoSteer: true } },
    });
  }
  appCommandStore(useKanbanStore.def).setState({
    tasks:
      params.get("scenario") === "images"
        ? ([{ id: pipeline.taskId, ...SNAPSHOT, title: "Edited live ticket" }] as never)
        : [],
  });
  useFlowGraphViewStore.setState({ views: new Map(), collapsed: new Set() });
  appCommandStore(useBuildPipelineStore.def).setState({
    pipelines: params.has("restore") ? new Map() : new Map([[pipeline.id, pipeline]]),
    buildEnvironmentIds: new Set([pipeline.environmentId]),
  });
  const shipped = pipeline.sessions.some(
    (session) => session.phase === "pr" && session.prPublication !== "conflict",
  );
  const prUrl = shipped ? "https://github.com/acme/app/pull/42" : null;
  appCommandStore(useEnvironmentStore.def).setState({
    environments: [
      {
        id: pipeline.environmentId,
        projectId: pipeline.projectId,
        containerId: params.has("remote") ? "remote-container" : undefined,
        prUrl,
        prState: shipped ? "open" : null,
      } as Environment,
    ],
  });
  if (shipped) {
    appCommandStore(usePrMonitorStore.def).setState({
      states: new Map([
        [
          pipeline.environmentId,
          {
            environmentId: pipeline.environmentId,
            mode: "normal",
            checkInProgress: false,
            consecutiveErrors: 0,
            lastCheckAt: at(1800),
            prUrl,
            prState: "open",
            hasMergeConflicts: false,
            checkSummary: { passed: 2, total: 4, pending: 1 },
          },
        ],
      ]),
    });
  }
  return pipeline;
}

/** Production pane focus and lazy tab boundary, with deterministic pipeline data. */
function SplitPipelineViews({ pipeline }: { pipeline: BuildPipeline }) {
  useState(() => {
    const root: PaneSplit = {
      kind: "split",
      id: "pipeline-split",
      direction: "horizontal",
      sizes: [50, 50],
      depth: 1,
      children: [
        {
          kind: "leaf",
          id: "pipeline-build-pane",
          activeTabId: "build-tab",
          tabs: [
            {
              id: "build-tab",
              type: "claude-build",
              displayTitle: "Build",
              buildTabData: {
                pipelineId: pipeline.id,
                environmentId: pipeline.environmentId,
                taskId: pipeline.taskId,
                isLocal: true,
              },
            },
          ],
        },
        {
          kind: "leaf",
          id: "pipeline-review-pane",
          activeTabId: "review-tab",
          tabs: [
            {
              id: "review-tab",
              type: "multi-review",
              displayTitle: "Review pass",
              multiReviewTabData: {
                workflowId: pipeline.id,
                environmentId: pipeline.environmentId,
                pipelinePass: "review-pass-1",
                isLocal: true,
              },
            },
          ],
        },
      ],
    };
    appCommandStore(usePaneLayoutStore.def).setState({
      activeEnvironmentId: pipeline.environmentId,
      environments: new Map([
        [pipeline.environmentId, { containerId: null, activePaneId: "pipeline-build-pane", root }],
      ]),
    });
    return null;
  });
  const root = usePaneLayoutStore((state) => state.environments.get(pipeline.environmentId)?.root);
  const viewed = useBuildPipelineStore((state) => state.viewedSessionIds.get(pipeline.id));
  return (
    <div className="flex h-screen flex-col">
      <output aria-label="Shell selected session">{viewed ?? "none"}</output>
      <div className="relative min-h-0 flex-1">
        <DndContext>
          {root ? (
            <PaneTree
              node={root}
              containerId={null}
              environmentId={pipeline.environmentId}
              isActive
            />
          ) : null}
        </DndContext>
      </div>
    </div>
  );
}

/** Hides the tab with `display: none`, as `PaneLeafContainer` does when another tab takes over. */
function BuildPaneControls({ pipeline }: { pipeline: BuildPipeline }) {
  const [isActive, setIsActive] = useState(true);
  const [mount, setMount] = useState(0);
  return (
    <div className="flex h-screen flex-col">
      <div className="shrink-0">
        <button onClick={() => setIsActive(!isActive)}>
          {isActive ? "Activate other pane" : "Activate build pane"}
        </button>
        <button onClick={() => setMount(mount + 1)}>Reopen the tab</button>
        <button
          onClick={() => {
            const { pipelines, replacePipeline } = appCommandStore(
              useBuildPipelineStore.def,
            ).getState();
            const current = pipelines.get(pipeline.id)!;
            replacePipeline({
              ...current,
              phase: "complete",
              backendRevision: current.backendRevision + 1,
            });
          }}
        >
          Finish the run
        </button>
        {new URLSearchParams(window.location.search).has("longTranscript") ? (
          <button onClick={() => void window.orkestrator!.invoke("fixture_append_transcript")}>
            Append transcript entry
          </button>
        ) : null}
      </div>
      <div hidden={!isActive} className="relative flex min-h-0 flex-1 flex-col">
        <BuildChatTab
          key={mount}
          data={{
            pipelineId: pipeline.id,
            environmentId: pipeline.environmentId,
            taskId: pipeline.taskId,
            isLocal: true,
          }}
          isActive={isActive}
        />
      </div>
    </div>
  );
}

export function PipelineFlowFixture() {
  const [pipeline] = useState(seed);
  const [review, setReview] = useState<CreateTabOptions | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return params.has("restore") && params.get("view") !== "build"
      ? { multiReviewId: pipeline.id, multiReviewPipelinePass: "review-pass-1" }
      : null;
  });
  const [visible, setVisible] = useState(true);
  return (
    <TerminalProvider>
      <TabRecorder onOpen={setReview} />
      <main className="h-screen w-full bg-background text-foreground">
        {new URLSearchParams(window.location.search).has("split") ? (
          <SplitPipelineViews pipeline={pipeline} />
        ) : review ? (
          <>
            <button onClick={() => setVisible((value) => !value)}>
              {visible ? "Switch away" : "Return to review"}
            </button>
            {!visible ? (
              <button onClick={() => void window.orkestrator!.invoke("fixture_progress")}>
                Finish in background
              </button>
            ) : null}
            {visible ? (
              <MultiReviewTab
                data={{
                  environmentId: pipeline.environmentId,
                  workflowId: pipeline.id,
                  pipelinePass: review.multiReviewPipelinePass!,
                  isLocal: true,
                }}
                isActive
              />
            ) : (
              <p>Another tab</p>
            )}
          </>
        ) : new URLSearchParams(window.location.search).has("paneControls") ? (
          <BuildPaneControls pipeline={pipeline} />
        ) : (
          <BuildChatTab
            data={{
              pipelineId: pipeline.id,
              environmentId: pipeline.environmentId,
              taskId: pipeline.taskId,
              isLocal: true,
            }}
            isActive
          />
        )}
      </main>
    </TerminalProvider>
  );
}
