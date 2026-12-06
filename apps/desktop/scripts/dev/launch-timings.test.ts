import { describe, expect, test } from "bun:test";
import { parseLaunchTiming, summariseLaunchTimings } from "./launch-timings.js";

const LOG = [
  "Downloading Electron binary...",
  "[desktop.launch] mark stage=main-evaluated atMs=173 stepMs=173",
  "[toolchain] prepare.ready durationMs=1610",
  "[host] path.discovered version=2.40.0 platform=darwin shellSet=true loginShellPathResolved=true loginShellMs=14 inheritedPathEntries=23",
  '[Backend] {"type":"orkestrator-backend-startup","phase":"process"}',
  "[desktop.launch] complete main-evaluated=173 toolchain-ready=1841 backend.process=2679 first-window-shown=3141 first-window-loaded=3142 totalMs=3142",
].join("\n");

describe("launch timings", () => {
  test("reads the complete line, the login shell and the toolchain wait", () => {
    expect(parseLaunchTiming(LOG)).toEqual({
      stages: {
        "main-evaluated": 173,
        "toolchain-ready": 1841,
        "backend.process": 2679,
        "first-window-shown": 3141,
        "first-window-loaded": 3142,
      },
      totalMs: 3142,
      loginShellMs: 14,
      toolchainPrepareMs: 1610,
    });
  });

  test("an unfinished launch has no timing", () => {
    expect(parseLaunchTiming(LOG.split("\n").slice(0, 3).join("\n"))).toBeNull();
    expect(parseLaunchTiming("")).toBeNull();
  });

  test("calculates each step from the previous mark in the same sample", () => {
    const { stages } = summariseLaunchTimings([
      { stages: { start: 5, paint: 20, load: 25 }, totalMs: 25 },
      { stages: { start: 5, load: 15, paint: 19 }, totalMs: 19 },
    ]);
    expect(stages.find(({ stage }) => stage === "load")?.stepMs).toEqual({
      min: 5,
      max: 10,
      median: 8,
    });
    expect(stages.find(({ stage }) => stage === "paint")?.stepMs).toEqual({
      min: 4,
      max: 15,
      median: 10,
    });
  });

  test("summarises when each stage was reached and how long its step took", () => {
    const summary = summariseLaunchTimings([
      { stages: { a: 100, b: 300 }, totalMs: 300 },
      { stages: { a: 200, b: 300 }, totalMs: 300, loginShellMs: 10 },
      { stages: { a: 150, b: 500 }, totalMs: 500, loginShellMs: 30 },
    ]);
    expect(summary.runs).toBe(3);
    expect(summary.totalMs).toEqual({ median: 300, min: 300, max: 500 });
    expect(summary.stages).toEqual([
      {
        stage: "a",
        atMs: { median: 150, min: 100, max: 200 },
        stepMs: { median: 150, min: 100, max: 200 },
      },
      {
        stage: "b",
        atMs: { median: 300, min: 300, max: 500 },
        stepMs: { median: 200, min: 100, max: 350 },
      },
    ]);
    expect(summary.loginShellMs).toEqual({ median: 20, min: 10, max: 30 });
  });
});
