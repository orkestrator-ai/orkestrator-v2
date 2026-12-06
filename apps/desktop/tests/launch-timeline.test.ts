import { EventEmitter } from "node:events";
import { describe, expect, mock, test } from "bun:test";
import { BACKEND_STARTUP_PHASES } from "@orkestrator/protocol/backend-startup";
import {
  createLaunchTimeline,
  trackStartupWindow,
  isLaunchStage,
  LAUNCH_STAGES,
  type LaunchTimelineSink,
} from "../electron/launch-timeline.js";

import { schedulePeriodicToolchainFullCheck } from "../electron/toolchain-startup.js";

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

  test("completes once the first window has loaded, painted and mounted, in any order", () => {
    let now = 10;
    const { sink, completes } = recordingSink();
    const timeline = createLaunchTimeline({ now: () => now, sink });
    timeline.mark("app-ready");
    now = 40;
    timeline.mark("first-window-shown");
    expect(completes).toEqual([]);
    now = 45;
    timeline.mark("first-window-loaded");
    expect(completes).toEqual([]);
    now = 70;
    timeline.mark("workspace-mounted");
    expect(completes).toEqual([
      {
        "app-ready": 10,
        "first-window-shown": 40,
        "first-window-loaded": 45,
        "workspace-mounted": 70,
        totalMs: 70,
      },
    ]);
    // A second window's marks are not part of the launch.
    now = 90;
    timeline.mark("first-window-created");
    expect(completes).toHaveLength(1);
    expect(timeline.snapshot()["first-window-created"]).toBeUndefined();
  });

  test("only the startup window can start maintenance, and will-quit aborts and reports it", async () => {
    const { sink, completes } = recordingSink();
    const app = new EventEmitter();
    const first = new EventEmitter();
    const later = new EventEmitter();
    const check = mock(
      (signal: AbortSignal) =>
        new Promise<boolean>((resolve) => {
          signal.addEventListener("abort", () => resolve(false), { once: true });
        }),
    );
    const report = mock((_outcome: string, _durationMs: number) => {});
    const audit = schedulePeriodicToolchainFullCheck({
      onQuit: (cancel) => {
        app.once("will-quit", cancel);
        return () => {
          app.off("will-quit", cancel);
        };
      },
      check,
      report,
    });
    let audited: Promise<void> | undefined;
    const startup = trackStartupWindow(createLaunchTimeline({ sink }), () => {
      audited = audit.windowReady();
    });
    try {
      startup.created(first);
      startup.loaded();
      later.emit("ready-to-show");
      expect(completes).toHaveLength(0);
      expect(check).not.toHaveBeenCalled();
      first.emit("ready-to-show");
      // Maintenance waits for load and paint only, not for the workspace.
      expect(completes).toHaveLength(0);
      expect(check).toHaveBeenCalledTimes(1);
      app.emit("will-quit");
      await audited;
      expect(report).toHaveBeenCalledWith("aborted", expect.any(Number));
      expect(app.listenerCount("will-quit")).toBe(0);
    } finally {
      audit.dispose();
    }
  });

  test("marks the workspace mounted from the startup window's exact main-frame marker", () => {
    const { sink, marks, completes } = recordingSink();
    const timeline = createLaunchTimeline({ sink });
    const mainFrame = {};
    const contents = Object.assign(new EventEmitter(), { mainFrame });
    const window = Object.assign(new EventEmitter(), { webContents: contents });
    const startup = trackStartupWindow(timeline);
    startup.created(window);
    contents.emit("console-message", { frame: {}, message: "[DesktopStartup] mounted" });
    contents.emit("console-message", { frame: mainFrame, message: "mounted" });
    contents.emit("console-message", { frame: mainFrame, message: "[DesktopStartup] ready" });
    expect(marks.map(({ stage }) => stage)).toEqual(["first-window-created"]);
    window.emit("ready-to-show");
    startup.loaded();
    contents.emit("console-message", { frame: mainFrame, message: "[DesktopStartup] mounted" });
    expect(marks.map(({ stage }) => stage)).toEqual([
      "first-window-created",
      "first-window-shown",
      "first-window-loaded",
      "workspace-mounted",
    ]);
    expect(completes).toHaveLength(1);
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
