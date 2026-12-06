import { describe, expect, test } from "bun:test";
import { BACKEND_STARTUP_PHASES } from "@orkestrator/protocol/backend-startup";
import {
  createLaunchTimeline,
  isLaunchStage,
  LAUNCH_STAGES,
  type LaunchTimelineSink,
} from "../electron/launch-timeline.js";

function recordingSink() {
  const marks: Array<Parameters<LaunchTimelineSink["mark"]>[0]> = [];
  const completes: Array<Parameters<LaunchTimelineSink["complete"]>[0]> = [];
  const sink: LaunchTimelineSink = {
    mark: (fields) => marks.push(fields),
    complete: (fields) => completes.push(fields),
  };
  return { sink, marks, completes };
}

describe("launch timeline", () => {
  test("marks each stage once with its time and the step from the previous mark", () => {
    let now = 100.4;
    const { sink, marks } = recordingSink();
    const timeline = createLaunchTimeline({ now: () => now, sink });
    timeline.mark("main-evaluated");
    now = 250;
    timeline.mark("app-ready");
    timeline.mark("app-ready");
    now = 900;
    timeline.backendPhase("storage");
    expect(marks).toEqual([
      { stage: "main-evaluated", atMs: 100, stepMs: 100 },
      { stage: "app-ready", atMs: 250, stepMs: 150 },
      { stage: "backend.storage", atMs: 900, stepMs: 650 },
    ]);
  });

  test("completes once the first window has both loaded and painted, in either order", () => {
    let now = 10;
    const { sink, completes } = recordingSink();
    const timeline = createLaunchTimeline({ now: () => now, sink });
    timeline.mark("app-ready");
    now = 40;
    timeline.mark("first-window-shown");
    expect(completes).toEqual([]);
    now = 45;
    timeline.mark("first-window-loaded");
    expect(completes).toEqual([
      { "app-ready": 10, "first-window-shown": 40, "first-window-loaded": 45, totalMs: 45 },
    ]);
    // A second window's marks are not part of the launch.
    now = 90;
    timeline.mark("first-window-created");
    expect(completes).toHaveLength(1);
    expect(timeline.snapshot()["first-window-created"]).toBeUndefined();
  });

  test("lists every backend phase between the spawn and the ready line", () => {
    const spawned = LAUNCH_STAGES.indexOf("backend-spawned");
    const ready = LAUNCH_STAGES.indexOf("backend-ready-line");
    expect(LAUNCH_STAGES.slice(spawned + 1, ready)).toEqual(
      BACKEND_STARTUP_PHASES.map((phase) => `backend.${phase}` as const),
    );
    expect(isLaunchStage("backend.storage")).toBe(true);
    expect(isLaunchStage("/Users/someone")).toBe(false);
  });
});
