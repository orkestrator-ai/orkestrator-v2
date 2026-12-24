/**
 * How a wrapped test run tells its wrapper how long it has waited for the
 * machine.
 *
 * `mise run test:logged -- mise run test` puts one group limit around a whole
 * nested run, and that run queues for host capacity (`test-admission.ts`).
 * The wrapper sees only output, so without this file it counted the queue
 * against the limit and stopped runs whose tests had hardly started.
 *
 * The wrapper (`defaultRunGroup`) names a private file in
 * {@link TEST_WAIT_STATE_ENV}; the nested run's admission writes the wait it
 * has added up. A command that never queues writes nothing and is timed on the
 * wall clock, as before.
 */
import { closeSync, openSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";

export const TEST_WAIT_STATE_ENV = "ORKESTRATOR_TEST_WAIT_STATE";

/** Longest a heartbeat may be old for its open wait to be carried to now. */
export const TEST_WAIT_HEARTBEAT_STALE_MS = 5_000;
const MAX_WAIT_STATE_BYTES = 512;

export interface TestWaitState {
  /** Nothing of the nested run is running: every group it has started queuing waits. */
  waiting: boolean;
  /** Wait added up so far, in wall time: parallel groups are not counted twice. */
  waitedMs: number;
  /** `Date.now()` of this write. */
  heartbeat: number;
}

let sequence = 0;

/** Replaces the file. Best effort: a wait that cannot be reported is counted as running. */
export function writeTestWaitState(file: string, state: TestWaitState): void {
  const temporary = `${file}.${process.pid}.${++sequence}`;
  try {
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch {
    rmSync(temporary, { force: true });
  }
}

/**
 * Milliseconds the nested run has waited, never more than `elapsedMs`; 0 when
 * it reported none. An open wait runs on from its last heartbeat, but only
 * while the heartbeat is fresh: a run that died or hangs stops waiting, so its
 * limit still ends it.
 */
export function readTestWaitMs(file: string, elapsedMs: number, now = Date.now()): number {
  let text: string;
  try {
    const descriptor = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(MAX_WAIT_STATE_BYTES);
      text = buffer.toString("utf8", 0, readSync(descriptor, buffer, 0, buffer.length, 0));
    } finally {
      closeSync(descriptor);
    }
  } catch {
    return 0;
  }
  let state: Partial<TestWaitState> | null;
  try {
    state = JSON.parse(text) as Partial<TestWaitState> | null;
  } catch {
    return 0;
  }
  if (!state || !Number.isFinite(state.waitedMs) || !Number.isFinite(state.heartbeat)) return 0;
  const age = now - state.heartbeat!;
  const open = state.waiting === true && age > 0 && age <= TEST_WAIT_HEARTBEAT_STALE_MS ? age : 0;
  return Math.min(Math.max(0, elapsedMs), Math.max(0, state.waitedMs!) + open);
}

export type GroupLimit =
  | { state: "within"; checkAgainMs: number }
  | { state: "running-exceeded" }
  | { state: "waiting-exceeded" };

/** Shortest gap between two checks, for a run that waits with little of its limit left. */
export const GROUP_LIMIT_CHECK_MS = 250;

/** Whether a group is past its running or its waiting limit, and when to look again. */
export function checkGroupLimit(input: {
  elapsedMs: number;
  waitedMs: number;
  runningLimitMs: number;
  waitingLimitMs: number;
}): GroupLimit {
  const runningLeft = input.runningLimitMs - (input.elapsedMs - input.waitedMs);
  if (runningLeft <= 0) return { state: "running-exceeded" };
  const waitingLeft = input.waitingLimitMs - input.waitedMs;
  if (waitingLeft <= 0) return { state: "waiting-exceeded" };
  return {
    state: "within",
    checkAgainMs: Math.max(
      Math.min(GROUP_LIMIT_CHECK_MS, input.runningLimitMs),
      Math.min(runningLeft, waitingLeft),
    ),
  };
}
