import { describe, expect, test } from "bun:test";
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

  test("an empty task record reports that there are no tasks", () => {
    expect(
      sessionObservationFromSnapshot("claude", { status: "idle", backgroundTasks: {} }, undefined)
        .activity,
    ).toEqual({ backgroundTasks: [] });
  });
});
