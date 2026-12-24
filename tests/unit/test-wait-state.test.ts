import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkGroupLimit,
  readTestWaitMs,
  TEST_WAIT_HEARTBEAT_STALE_MS,
  writeTestWaitState,
} from "../../scripts/test-wait-state";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});
function stateFile(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "ork-wait-state-"));
  directories.push(directory);
  return path.join(directory, "group.wait");
}
const MINUTE = 60_000;

describe("readTestWaitMs", () => {
  test("a command that reported nothing, or nothing readable, has not waited", () => {
    const file = stateFile();
    expect(readTestWaitMs(file, 1_000)).toBe(0);
    for (const text of ["", "{", "null", '{"waitedMs":"9","heartbeat":1}']) {
      writeFileSync(file, text);
      expect(readTestWaitMs(file, 1_000)).toBe(0);
    }
  });

  test("an open wait runs on from a fresh heartbeat only", () => {
    const file = stateFile();
    writeTestWaitState(file, { waiting: true, waitedMs: 10_000, heartbeat: 1_000 });
    expect(readTestWaitMs(file, MINUTE, 1_400)).toBe(10_400);
    // The run died or hangs: from here on it is not waiting.
    expect(readTestWaitMs(file, MINUTE, 1_001 + TEST_WAIT_HEARTBEAT_STALE_MS)).toBe(10_000);
    writeTestWaitState(file, { waiting: false, waitedMs: 10_000, heartbeat: 1_000 });
    expect(readTestWaitMs(file, MINUTE, 1_400)).toBe(10_000);
  });

  test("a wait is never longer than the group has existed", () => {
    const file = stateFile();
    writeTestWaitState(file, { waiting: false, waitedMs: 10 * MINUTE, heartbeat: 1 });
    expect(readTestWaitMs(file, MINUTE)).toBe(MINUTE);
  });
});

describe("checkGroupLimit", () => {
  const limits = { runningLimitMs: 30 * MINUTE, waitingLimitMs: 120 * MINUTE };

  test("20 minutes of waiting leave a 30-minute limit 20 minutes to run", () => {
    expect(checkGroupLimit({ elapsedMs: 30 * MINUTE, waitedMs: 20 * MINUTE, ...limits })).toEqual({
      state: "within",
      checkAgainMs: 20 * MINUTE,
    });
    expect(
      checkGroupLimit({ elapsedMs: 50 * MINUTE, waitedMs: 20 * MINUTE, ...limits }).state,
    ).toBe("running-exceeded");
  });

  test("without a wait the limit is the wall clock", () => {
    expect(checkGroupLimit({ elapsedMs: 30 * MINUTE, waitedMs: 0, ...limits }).state).toBe(
      "running-exceeded",
    );
  });

  test("waiting has a limit of its own", () => {
    expect(
      checkGroupLimit({ elapsedMs: 121 * MINUTE, waitedMs: 120 * MINUTE, ...limits }).state,
    ).toBe("waiting-exceeded");
  });
});
