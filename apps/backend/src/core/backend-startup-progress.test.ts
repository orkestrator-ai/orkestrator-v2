import { expect, test } from "bun:test";
import {
  BACKEND_STARTUP_LINE_TYPE,
  BACKEND_STARTUP_PHASES,
  backendStartupLine,
  createBackendStartupProgress,
  createDatabaseUpgradeReporter,
  parseBackendStartupLine,
} from "./backend-startup-progress.js";
import {
  BACKEND_UPGRADE_LINE_TYPE,
  parseBackendUpgradeLine,
} from "@orkestrator/protocol/backend-startup";

test("each phase is one content-free JSON line that parses back", () => {
  for (const phase of BACKEND_STARTUP_PHASES) {
    const line = backendStartupLine(phase);
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({ type: BACKEND_STARTUP_LINE_TYPE, phase });
    expect(parseBackendStartupLine(line.trimEnd())).toBe(phase);
  }
});

test("other stdout lines are not startup phases", () => {
  for (const line of [
    "",
    "[backend] starting",
    '{"type":"orkestrator-backend-ready","url":"http://127.0.0.1:1"}',
    `{"type":"${BACKEND_STARTUP_LINE_TYPE}","phase":"from-a-newer-backend"}`,
    `{"type":"${BACKEND_STARTUP_LINE_TYPE}"`,
    "null",
  ]) {
    expect(parseBackendStartupLine(line)).toBeNull();
  }
});

test("reports each phase once, in the order reached", () => {
  const written: string[] = [];
  const progress = createBackendStartupProgress((text) => written.push(text));
  progress("process");
  progress("storage");
  progress("process");
  expect(written.map((line) => parseBackendStartupLine(line.trimEnd()))).toEqual([
    "process",
    "storage",
  ]);
});

test("a database upgrade is one content-free line per report, which older launchers ignore", () => {
  const written: string[] = [];
  const recorded: unknown[] = [];
  const report = createDatabaseUpgradeReporter(
    (text) => written.push(text),
    (progress) => recorded.push(progress),
  );
  report({ completed: 1, total: 3 });
  report(null);
  expect(written.map((line) => JSON.parse(line))).toEqual([
    { type: BACKEND_UPGRADE_LINE_TYPE, state: "running", completed: 1, total: 3 },
    { type: BACKEND_UPGRADE_LINE_TYPE, state: "ended" },
  ]);
  expect(recorded).toEqual([{ completed: 1, total: 3 }, null]);
  const lines = written.map((line) => line.trimEnd());
  expect(lines.map(parseBackendUpgradeLine)).toEqual([{ completed: 1, total: 3 }, null]);
  // What a desktop from before upgrade lines makes of them: not a phase.
  expect(lines.map(parseBackendStartupLine)).toEqual([null, null]);
});

test("other or malformed stdout lines are not upgrade reports", () => {
  for (const line of [
    "",
    "[backend] starting",
    backendStartupLine("storage").trimEnd(),
    `{"type":"${BACKEND_UPGRADE_LINE_TYPE}"`,
    `{"type":"${BACKEND_UPGRADE_LINE_TYPE}","state":"paused"}`,
    `{"type":"${BACKEND_UPGRADE_LINE_TYPE}","state":"running","completed":4,"total":3}`,
    `{"type":"${BACKEND_UPGRADE_LINE_TYPE}","state":"running","completed":"1","total":3}`,
  ]) {
    expect(parseBackendUpgradeLine(line)).toBeUndefined();
  }
});
