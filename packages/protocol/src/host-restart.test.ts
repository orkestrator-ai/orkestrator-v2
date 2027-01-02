import { describe, expect, test } from "bun:test";
import {
  asSentence,
  isActiveHostRestart,
  isCancellableHostRestart,
  runHostRestart,
  type HostRestartJob,
  type HostRestartReport,
} from "./host-restart.js";
import { hostRestartJobFixture } from "./testing/host-maintenance-fixtures.js";

const NOW = Date.parse("2026-10-16T12:00:00.000Z");

/** Runs one job on a clock that only sleeping moves. */
async function run(
  job: Partial<HostRestartJob>,
  options: {
    /** What each look finds, in order; the last repeats. */
    idle?: boolean[];
    /** How long each look takes. */
    lookMs?: number;
    /** Cancel once this much time has passed. */
    cancelAfterMs?: number;
    recorded?: "restarting" | "cancelled" | null;
    restart?: () => Promise<void>;
  } = {},
) {
  let at = NOW;
  let looks = 0;
  const controller = new AbortController();
  const reports: HostRestartReport[] = [];
  const restartedAt: number[] = [];
  await runHostRestart({
    job: hostRestartJobFixture(job),
    signal: controller.signal,
    isIdle: async () => {
      at += options.lookMs ?? 0;
      const idle = options.idle ?? [true];
      return idle[Math.min(looks++, idle.length - 1)]!;
    },
    report: async (report) => {
      reports.push(report);
      if (report.state !== "restarting") return report.state;
      return options.recorded === undefined ? "restarting" : options.recorded;
    },
    restart: async () => {
      restartedAt.push(at - NOW);
      await options.restart?.();
    },
    sleep: async (ms) => {
      at += ms;
      if (options.cancelAfterMs !== undefined && at - NOW >= options.cancelAfterMs)
        controller.abort();
    },
    now: () => at,
    delayMs: 5_000,
    idlePollMs: 15_000,
    stuckMs: 60_000,
  });
  return { states: reports.map((report) => report.state), reports, restartedAt };
}

const whenIdle = (seconds: number): Partial<HostRestartJob> => ({
  drain: "when-idle",
  idleDeadline: new Date(NOW + seconds * 1000).toISOString(),
});

describe("runHostRestart", () => {
  test("now restarts after the short delay, whatever is running", async () => {
    const { restartedAt, states } = await run({}, { idle: [false] });
    expect(restartedAt).toEqual([5_000]);
    // A process that is still here long after is reported, not assumed gone.
    expect(states).toEqual(["restarting", "failed"]);
  });

  test("when idle waits for running work, and again for work that begins in the delay", async () => {
    const { restartedAt, states } = await run(whenIdle(3_600), {
      idle: [false, true, false, true, true],
    });
    expect(restartedAt).toEqual([15_000 + 5_000 + 15_000 + 5_000]);
    expect(states[0]).toBe("waiting-for-idle");
  });

  test("when idle gives up at its deadline and interrupts nothing", async () => {
    const { restartedAt, reports } = await run(whenIdle(60), { idle: [false] });
    expect(restartedAt).toEqual([]);
    expect(reports.at(-1)).toMatchObject({
      state: "failed",
      error: expect.stringContaining("nothing was restarted"),
    });
  });

  test.each([
    ["at the deadline", 60, { idle: [false, false, false, false, true] }],
    ["by a look that ends after the deadline", 60, { lookMs: 61_000 }],
    ["before it, when the delay ends after it", 3, {}],
  ])("idle found %s restarts nothing", async (_when, seconds, options) => {
    const { restartedAt, states } = await run(whenIdle(seconds), options);
    expect(restartedAt).toEqual([]);
    expect(states).toEqual(["waiting-for-idle", "failed"]);
  });

  test("a restart cancelled in the delay, or on record, does not happen", async () => {
    expect(await run({}, { cancelAfterMs: 5_000 })).toMatchObject({ restartedAt: [], states: [] });
    const { restartedAt, states } = await run({}, { recorded: "cancelled" });
    expect(restartedAt).toEqual([]);
    expect(states).toEqual(["restarting"]);
  });

  test("a restart that cannot be recorded does not happen and is reported", async () => {
    const { restartedAt, states } = await run({}, { recorded: null });
    expect(restartedAt).toEqual([]);
    expect(states).toEqual(["restarting", "failed"]);
  });

  test("an error while restarting is the reason it failed", async () => {
    const { reports } = await run(
      {},
      {
        restart: async () => {
          throw new Error("The service is being reinstalled");
        },
      },
    );
    expect(reports.at(-1)).toMatchObject({
      state: "failed",
      error: "The service is being reinstalled",
    });
  });
});

test("a restart can be cancelled until it begins", () => {
  expect(isCancellableHostRestart(hostRestartJobFixture())).toBe(true);
  expect(isCancellableHostRestart(hostRestartJobFixture({ state: "restarting" }))).toBe(false);
  expect(isActiveHostRestart(hostRestartJobFixture({ state: "restarting" }))).toBe(true);
  expect(isActiveHostRestart(hostRestartJobFixture({ state: "succeeded" }))).toBe(false);
  expect(isActiveHostRestart(null)).toBe(false);
});

test("a reason reads as one sentence", () => {
  expect(asSentence("EACCES: permission denied, mkdir '/data'")).toBe(
    "EACCES: permission denied, mkdir '/data'.",
  );
  expect(asSentence(" It did not become idle in the time given. ")).toBe(
    "It did not become idle in the time given.",
  );
});
