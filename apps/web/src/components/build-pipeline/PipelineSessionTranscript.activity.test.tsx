/**
 * What a build stage shows of its agent's work beyond the transcript: the
 * same background-task cards and status line an interactive tab shows, drawn
 * from the task snapshot the supervisor keeps on the stage's session.
 */
import { afterAll, afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import type { PipelineSessionActivity } from "@orkestrator/protocol/build-pipeline-session-activity";
import {
  TRANSCRIPT_ARTIFACT_COMMANDS,
  type ArtifactPublicationView,
} from "@orkestrator/protocol/transcript-artifact-commands";
import {
  cleanupNodeScopes,
  FakeNodeClient,
  renderInAppCommandScope,
  renderInNodeScope,
} from "@/test/render-in-node-scope";
import type { BuildPipeline, PipelineSession } from "@/stores/buildPipelineStore";
import * as realVirtualizedMessageList from "@/components/chat/VirtualizedMessageList";

const realVirtualizedMessageListSnapshot = { ...realVirtualizedMessageList };

/* react-virtuoso measures a real viewport, so its rows never render under happy-dom. */
mock.module("@/components/chat/VirtualizedMessageList", () => ({
  VirtualizedMessageList: ({
    messages,
    renderMessage,
    footer,
  }: {
    messages: unknown[];
    renderMessage: (index: number, message: unknown, previous: unknown) => ReactNode;
    footer?: ReactNode;
  }) => (
    <div>
      {messages.map((message, index) => (
        <div key={index}>{renderMessage(index, message, null)}</div>
      ))}
      {footer}
    </div>
  ),
}));

const { PipelineSessionTranscript } = await import("./PipelineSessionTranscript");

afterEach(() => {
  cleanupNodeScopes();
  cleanup();
  setSystemTime();
});
afterAll(() => {
  mock.module("@/components/chat/VirtualizedMessageList", () => realVirtualizedMessageListSnapshot);
});

const agentLaunch = {
  id: "assistant-background-agent",
  role: "assistant",
  content: "",
  createdAt: "2026-12-06T21:00:00.000Z",
  parts: [
    {
      type: "tool-invocation",
      content: "Agent",
      toolName: "Agent",
      toolUseId: "agent-launch",
      backgroundTaskId: "child-task",
      toolState: "success",
      toolArgs: { description: "Review the bridge", run_in_background: true },
    },
  ],
};

function renderStage(
  overrides: Partial<PipelineSession> & { activity?: PipelineSessionActivity },
  messages: unknown[] = [],
  phase?: BuildPipeline["phase"],
  client?: FakeNodeClient,
) {
  const session: PipelineSession = {
    phase: "build",
    iteration: 0,
    sessionKey: "pipeline-1:build:0:key",
    sdkSessionId: "build-session",
    status: "running",
    startedAt: "2026-12-06T20:50:00.000Z",
    turnStartedAt: "2026-12-06T20:59:00.000Z",
    label: "Build",
    messages,
    ...overrides,
  };
  const pipeline = {
    id: "pipeline-1",
    environmentId: "env-1",
    agentType: "claude",
    phase: phase ?? (session.status === "running" ? "building" : "complete"),
    sessions: [session],
    currentSessionIndex: 0,
  } as unknown as BuildPipeline;
  const view = (
    <PipelineSessionTranscript
      pipeline={pipeline}
      session={session}
      visible
      isActive={false}
      ownsGlobalShortcuts={false}
      environmentId="env-1"
      containerId={undefined}
      composer={false}
    />
  );
  return client ? renderInNodeScope(view, { client }) : renderInAppCommandScope(view);
}

describe("pipeline stage background tasks", () => {
  test("a running task with no transcript row gets a card, without a stop control", () => {
    renderStage({
      awaitingBackgroundWork: true,
      activity: {
        backgroundTasks: [
          {
            id: "watcher",
            status: "running",
            description: "Watch the comparison",
            startedAt: "2026-12-06T21:00:00.000Z",
          },
        ],
      },
    });
    expect(
      screen.getAllByRole("button", { name: /Task Watch the comparison Running/ }),
    ).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Stop Watch the comparison" }) === null).toBe(true);
    expect(screen.getByText("Claude is waiting on background work…")).toBeTruthy();
  });

  test("a running agent's launch row carries its task, so it is drawn once", () => {
    renderStage(
      {
        awaitingBackgroundWork: true,
        activity: {
          backgroundTasks: [
            {
              id: "child-task",
              status: "running",
              description: "Review the bridge",
              toolUseId: "agent-launch",
            },
          ],
        },
      },
      [agentLaunch],
    );
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.queryByText("Finished") === null).toBe(true);
    expect(screen.queryByRole("button", { name: /Task Review the bridge/ }) === null).toBe(true);
  });

  test("joins a launch by background task ID when the launch tool-use ID is unavailable", () => {
    renderStage(
      {
        activity: {
          backgroundTasks: [
            { id: "child-task", status: "running", description: "Review the bridge" },
          ],
        },
      },
      [agentLaunch],
    );
    expect(screen.getAllByText("Running")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /Task Review the bridge/ }) === null).toBe(true);
  });

  test("shows the command and restores a settled shell task with no transcript", () => {
    const shell = {
      id: "shell",
      kind: "shell" as const,
      status: "running" as const,
      description: "Compare snapshots",
      command: "bun run compare",
    };
    const running = renderStage({ activity: { backgroundTasks: [shell] } });
    const card = screen.getByRole("button", { name: /Shell Compare snapshots Running/ });
    fireEvent.click(card);
    expect(screen.getAllByText("bun run compare").length).toBeGreaterThan(0);
    running.unmount();
    renderStage({
      status: "idle",
      activity: {
        backgroundTasks: [{ ...shell, status: "completed", settledAt: "2026-12-06T21:00:00.000Z" }],
      },
    });
    expect(screen.getByRole("button", { name: /Shell Compare snapshots Completed/ })).toBeTruthy();
  });

  test.each(["paused", "failed", "complete"] as const)(
    "shows retained outcomes and suppresses stale running cards on a %s pipeline",
    (phase) => {
      renderStage(
        {
          activity: {
            backgroundTasks: [
              { id: "child-task", status: "running", description: "Review the bridge" },
              { id: "leftover", status: "running", description: "Unconfirmed task" },
              { id: "done", status: "completed", description: "Comparison finished" },
            ],
          },
        },
        [agentLaunch],
        phase,
      );
      expect(screen.queryByText("Running") === null).toBe(true);
      expect(screen.queryByText("Unconfirmed task") === null).toBe(true);
      expect(
        screen.getByRole("button", { name: /Task Comparison finished Completed/ }),
      ).toBeTruthy();
    },
  );

  test("shows thinking tokens and elapsed time from the turn clock only while thinking", () => {
    setSystemTime(new Date("2026-12-06T21:00:30.000Z"));
    const activity = { turn: { thinkingTokens: 1_200 } };
    const running = renderStage({ activity });
    expect(screen.getByText("~1.2k tokens")).toBeTruthy();
    expect(screen.getByText("1m 30s")).toBeTruthy();
    running.unmount();
    renderStage({ activity, awaitingBackgroundWork: true });
    expect(screen.getByText("Claude is waiting on background work…")).toBeTruthy();
    expect(screen.queryByText("1m 30s") === null).toBe(true);
  });

  test("a foreground launch ends with the model turn, not with the stage", () => {
    const pending = {
      ...agentLaunch,
      id: "foreground-launch",
      parts: [
        {
          type: "tool-invocation",
          content: "Agent",
          toolName: "Agent",
          toolUseId: "foreground",
          toolState: "pending",
          toolArgs: { description: "Review the bridge" },
        },
      ],
    };
    const running = renderStage({}, [pending]);
    expect(screen.getByText("Active")).toBeTruthy();
    running.unmount();
    // The stage still runs, but its turn is over and it only waits on other work.
    renderStage({ awaitingBackgroundWork: true }, [pending]);
    expect(screen.getByText("Ended")).toBeTruthy();
  });

  describe("where a launched task's card sits", () => {
    // A foreground command Claude moved to the background part-way through a
    // long turn: its launch row is far above the turn's last message.
    const shellLaunch = {
      id: "assistant-shell-launch",
      role: "assistant",
      content: "",
      createdAt: "2026-12-09T09:08:08.000Z",
      parts: [
        {
          type: "tool-invocation",
          content: "Bash",
          toolName: "Bash",
          toolUseId: "toolu_rewrap",
          toolState: "success",
          toolArgs: { command: "python3 rewrap.py" },
          toolOutput:
            "Command did not complete within its 120s timeout and was moved to the background (ID: rewrap).",
          createdAt: "2026-12-09T09:08:08.000Z",
          settledAt: "2026-12-09T09:10:08.000Z",
        },
      ],
    };
    const update = (id: string, text: string, createdAt: string) => ({
      id,
      role: "assistant",
      content: text,
      createdAt,
      parts: [{ type: "text", content: text }],
    });
    const rewrap = {
      id: "rewrap",
      kind: "shell" as const,
      status: "running" as const,
      description: "python3 rewrap.py",
      command: "python3 rewrap.py",
      toolUseId: "toolu_rewrap",
      startedAt: "2026-12-09T09:10:08.000Z",
    };
    const textOrder = (container: HTMLElement, ...texts: string[]) => {
      const content = container.textContent ?? "";
      return texts.map((text) => content.indexOf(text));
    };

    test("a running task's card is drawn below the newest message, as the tab draws it", () => {
      const { container } = renderStage(
        { awaitingBackgroundWork: true, activity: { backgroundTasks: [rewrap] } },
        [
          shellLaunch,
          update("assistant-summary", "The summary of the build", "2026-12-09T09:15:00.000Z"),
        ],
      );
      expect(screen.getAllByText("Running")).toHaveLength(1);
      const [summary, card, waiting] = textOrder(
        container,
        "The summary of the build",
        "python3 rewrap.py",
        "Claude is waiting on background work…",
      );
      expect(summary).toBeGreaterThanOrEqual(0);
      expect(card).toBeGreaterThan(summary!);
      expect(waiting).toBeGreaterThan(card!);
    });

    test("a settled task's card is released where it stopped, not at the bottom", () => {
      const { container } = renderStage(
        {
          activity: {
            backgroundTasks: [
              { ...rewrap, status: "completed", settledAt: "2026-12-09T09:12:00.000Z" },
            ],
          },
        },
        [
          shellLaunch,
          update("assistant-progress", "Still checking the links", "2026-12-09T09:11:00.000Z"),
          update("assistant-summary", "The summary of the build", "2026-12-09T09:15:00.000Z"),
        ],
      );
      expect(screen.queryByText("Running") === null).toBe(true);
      const [progress, card, summary] = textOrder(
        container,
        "Still checking the links",
        "python3 rewrap.py",
        "The summary of the build",
      );
      expect(progress).toBeGreaterThanOrEqual(0);
      expect(card).toBeGreaterThan(progress!);
      expect(summary).toBeGreaterThan(card!);
    });

    test("a foreground Claude agent moves from the tail to its recorded settlement position", () => {
      const launch = {
        type: "tool-invocation",
        content: "Agent",
        toolName: "Agent",
        toolUseId: "foreground",
        toolArgs: { description: "Check the docs" },
      };
      const rows = [
        update("assistant-progress", "Still checking the links", "2026-12-09T09:11:00.000Z"),
        update("assistant-summary", "The summary of the build", "2026-12-09T09:15:00.000Z"),
      ];
      const launchRow = { ...shellLaunch, id: "foreground-launch" };
      const active = renderStage({}, [
        { ...launchRow, parts: [{ ...launch, toolState: "pending" }] },
        ...rows,
      ]);
      const [activeSummary, activeCard] = textOrder(
        active.container,
        "The summary of the build",
        "Check the docs",
      );
      expect(activeSummary).toBeGreaterThanOrEqual(0);
      expect(activeCard).toBeGreaterThan(activeSummary!);
      active.unmount();

      const settled = renderStage({}, [
        {
          ...launchRow,
          parts: [{ ...launch, toolState: "success", settledAt: "2026-12-09T09:12:00.000Z" }],
        },
        ...rows,
      ]);
      const [progress, card, summary] = textOrder(
        settled.container,
        "Still checking the links",
        "Check the docs",
        "The summary of the build",
      );
      expect(progress).toBeGreaterThanOrEqual(0);
      expect(card).toBeGreaterThan(progress!);
      expect(summary).toBeGreaterThan(card!);
    });

    test("a publication from the ledger appears above the running card and wait status", async () => {
      const backendId = "bk_stage-artifacts";
      const publishedAt = "2026-12-09T09:16:00.000Z";
      const publication: ArtifactPublicationView = {
        ref: {
          schemaVersion: 1,
          artifactId: "art_stage0001",
          publicationId: "pub_stage0001",
          revision: 1,
          kind: "chart",
          title: "Build timing chart",
          summary: "Duration per build step",
          provenance: { backendId, origin: "agent" },
        },
        publishedAt,
        conversationSequence: 1,
        kind: "chart",
        receipt: {
          receiptId: "rcpt_stage0001",
          completedAt: publishedAt,
          profile: null,
          captures: [],
          semantics: "not-assessed",
        },
        source: { sha256: "a", byteLength: 1, effectiveSha256: "a" },
        availability: "available",
      };
      const client = new FakeNodeClient({
        invoke: {
          [TRANSCRIPT_ARTIFACT_COMMANDS.capabilities]: { backendId },
          [TRANSCRIPT_ARTIFACT_COMMANDS.listPublications]: {
            publications: [publication],
            nextSequence: null,
          },
        },
      });
      const { container } = renderStage(
        { awaitingBackgroundWork: true, activity: { backgroundTasks: [rewrap] } },
        [
          shellLaunch,
          update("assistant-summary", "The summary of the build", "2026-12-09T09:15:00.000Z"),
        ],
        "building",
        client,
      );
      await screen.findByText("Build timing chart");
      const [summary, artifact, card, waiting] = textOrder(
        container,
        "The summary of the build",
        "Build timing chart",
        "python3 rewrap.py",
        "Claude is waiting on background work…",
      );
      expect(summary).toBeGreaterThanOrEqual(0);
      expect(artifact).toBeGreaterThan(summary!);
      expect(card).toBeGreaterThan(artifact!);
      expect(waiting).toBeGreaterThan(card!);
    });

    test.each(["building", "paused", "failed"] as const)(
      "retains a rowless settlement at its recorded position on a %s pipeline",
      (phase) => {
        const { container } = renderStage(
          {
            awaitingBackgroundWork: true,
            activity: {
              backgroundTasks: [
                rewrap,
                {
                  id: "rowless",
                  kind: "shell",
                  status: "completed",
                  description: "Compare reports",
                  settledAt: "2026-12-09T09:12:00.000Z",
                },
                {
                  id: "earlier",
                  kind: "shell",
                  status: "completed",
                  description: "Prepare comparison data",
                  settledAt: "2026-12-09T09:07:00.000Z",
                },
              ],
            },
          },
          [
            shellLaunch,
            update("assistant-progress", "Still checking the links", "2026-12-09T09:11:00.000Z"),
            update("assistant-summary", "The summary of the build", "2026-12-09T09:15:00.000Z"),
          ],
          phase,
        );
        expect(
          screen.getAllByRole("button", { name: /Shell Compare reports Completed/ }),
        ).toHaveLength(1);
        expect(
          screen.getAllByRole("button", { name: /Shell Prepare comparison data Completed/ }),
        ).toHaveLength(1);
        const [progress, settled, summary, earlier, live, waiting] = textOrder(
          container,
          "Still checking the links",
          "Compare reports",
          "The summary of the build",
          "Prepare comparison data",
          "Running",
          "Claude is waiting on background work…",
        );
        expect(progress).toBeGreaterThanOrEqual(0);
        expect(settled).toBeGreaterThan(progress!);
        expect(summary).toBeGreaterThan(settled!);
        expect(earlier).toBeGreaterThan(summary!);
        if (phase === "building") {
          expect(live).toBeGreaterThan(earlier!);
          expect(waiting).toBeGreaterThan(live!);
        } else {
          expect(live).toBe(-1);
          expect(waiting).toBe(-1);
        }
      },
    );
  });

  test("the status line says when the turn is compacting", () => {
    renderStage({ activity: { turn: { compacting: true } } });
    expect(screen.getByText("Compacting conversation…")).toBeTruthy();
  });
});
