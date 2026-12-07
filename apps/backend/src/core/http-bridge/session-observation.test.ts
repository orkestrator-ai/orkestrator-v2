import { describe, expect, test } from "bun:test";
import { recordPipelineSessionActivity } from "../build-pipeline/session-activity.js";
import type { PipelineSession } from "@orkestrator/protocol/build-pipeline";
import { sessionObservationFromSnapshot } from "./session-observation.js";

describe("sessionObservationFromSnapshot activity", () => {
  test("carries the snapshot's tasks and running turn activity", () => {
    const observation = sessionObservationFromSnapshot(
      "claude",
      {
        status: "running",
        activity: "compacting",
        thinkingTokens: 1_234,
        backgroundTasks: {
          "bash-1": {
            status: "running",
            description: "Run the comparison",
            toolUseId: "toolu_1",
            startedAt: Date.UTC(2026, 11, 6, 21),
          },
        },
      },
      undefined,
    );
    expect(observation.activity).toEqual({
      backgroundTasks: [
        expect.objectContaining({
          id: "bash-1",
          status: "running",
          description: "Run the comparison",
          toolUseId: "toolu_1",
          startedAt: "2026-12-06T21:00:00.000Z",
        }),
      ],
      turn: { compacting: true, thinkingTokens: 1_200 },
    });
  });

  test("an idle snapshot with no task record reports no activity at all", () => {
    expect(
      sessionObservationFromSnapshot(
        "codex",
        { status: "idle", activity: "compacting", thinkingTokens: 50 },
        undefined,
      ),
    ).not.toHaveProperty("activity");
  });

  test("only an empty task record clears an existing snapshot", () => {
    const session: PipelineSession = {
      phase: "build",
      iteration: 0,
      sessionKey: "build",
      sdkSessionId: "sdk-build",
      status: "running",
      startedAt: "2026-12-06T20:00:00.000Z",
      label: "Build",
      activity: { backgroundTasks: [{ id: "task", status: "running" }] },
    };
    const initial = session.activity;
    for (const fields of [
      {},
      { backgroundTasks: null },
      { backgroundTasks: [] },
      { backgroundTasks: "bad" },
      { backgroundTasks: { task: { status: "unknown" } } },
    ]) {
      const observation = sessionObservationFromSnapshot(
        "claude",
        { status: "running", ...fields },
        undefined,
      );
      expect(recordPipelineSessionActivity(session, observation.activity, true).changed).toBe(
        false,
      );
      expect(session.activity).toBe(initial);
    }
    const empty = sessionObservationFromSnapshot(
      "claude",
      { status: "running", backgroundTasks: {} },
      undefined,
    );
    expect(recordPipelineSessionActivity(session, empty.activity, true).transition).toBe(true);
    expect(session.activity).toBeUndefined();
  });

  test("passes an intact long output path from the bridge to the stage snapshot", () => {
    const outputFile = `/tmp/${"a".repeat(1_020)}`;
    const observation = sessionObservationFromSnapshot(
      "claude",
      { status: "idle", backgroundTasks: { shell: { status: "completed", outputFile } } },
      undefined,
    );
    expect(observation.activity?.backgroundTasks?.[0]?.outputFile).toBe(outputFile);
  });

  test("an empty task record reports that there are no tasks", () => {
    expect(
      sessionObservationFromSnapshot("claude", { status: "idle", backgroundTasks: {} }, undefined)
        .activity,
    ).toEqual({ backgroundTasks: [] });
  });
});
