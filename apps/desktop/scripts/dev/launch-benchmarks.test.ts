import { expect, mock, test } from "bun:test";
import { benchmarkLauncherArgs, measureProfileLaunch } from "../measure-launch.js";
import { measureToolchainCheckPairs } from "../measure-toolchain-check.js";

test("bare benchmark arguments turn off both host and credential seeding", () => {
  expect(benchmarkLauncherArgs("sample", [])).toEqual([
    "--profile",
    "sample",
    "--no-host-seed",
    "--no-agent-credentials",
  ]);
  for (const args of [
    ["--profile", "another"],
    ["--host-seed"],
    ["--credential-source", "codex"],
    ["--use-dev-worktree-folder"],
  ]) {
    expect(() => benchmarkLauncherArgs("sample", args)).toThrow("isolated");
  }
});

function launcher() {
  return {
    pid: 123,
    hasExited: mock(() => false),
    cancel: mock(() => {}),
  };
}

test("an already-running profile is neither reset, measured nor stopped", async () => {
  const reset = mock(() => {});
  const start = mock(launcher);
  const timing = mock(async () => null);
  const stop = mock(async () => {});
  await expect(
    measureProfileLaunch({
      status: () => ({ status: "ready", live: { backend: true } }),
      reset,
      launch: start,
      timing,
      stop,
    }),
  ).rejects.toThrow("already has live processes");
  for (const operation of [reset, start, timing, stop]) expect(operation).not.toHaveBeenCalled();
});

test("an unrelated live manifest cannot supply timings or trigger profile cleanup", async () => {
  const owned = launcher();
  const timing = mock(async () => null);
  const stop = mock(async () => {});
  const status = mock()
    .mockReturnValueOnce({ status: "ready", live: {}, pids: { launcher: 123 }, logDir: "stale" })
    .mockReturnValue({ status: "ready", live: { launcher: true }, pids: { launcher: 456 } });
  await expect(measureProfileLaunch({ status, launch: () => owned, timing, stop })).rejects.toThrow(
    "belongs to another launcher",
  );
  expect(timing).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  expect(owned.cancel).toHaveBeenCalledTimes(1);
});

test("a freshly owned ready manifest is measured and passed to identity-checked cleanup", async () => {
  const owned = launcher();
  const result = { totalMs: 50, stages: {} };
  const ready = {
    status: "ready",
    live: { launcher: true },
    pids: { launcher: 123 },
    logDir: "this-run",
  };
  const status = mock().mockReturnValueOnce({ status: "stopped", live: {} }).mockReturnValue(ready);
  const timing = mock(async () => result);
  const stop = mock(async () => {
    owned.hasExited.mockReturnValue(true);
  });
  await expect(
    measureProfileLaunch({ status, launch: () => owned, timing, stop }),
  ).resolves.toEqual(result);
  expect(timing).toHaveBeenCalledWith("this-run");
  expect(stop).toHaveBeenCalledWith(ready);
  expect(owned.cancel).not.toHaveBeenCalled();
});

test("each benchmark pair starts with current stamps then aged stamps", async () => {
  const now = Date.UTC(2026, 11, 6);
  const week = 7 * 24 * 60 * 60 * 1_000;
  let fullCheckAt = 0;
  const observed: boolean[] = [];
  const { current, due } = await measureToolchainCheckPairs({
    runs: 3,
    now: () => now,
    setFullCheckAt: async (value) => {
      fullCheckAt = value;
    },
    timeCheck: async () => {
      const deferred = now - fullCheckAt >= week;
      observed.push(deferred);
      return { deferred, durationMs: deferred ? 9 : 4 };
    },
  });
  expect(observed).toEqual([false, true, false, true, false, true]);
  expect(current).toEqual([4, 4, 4]);
  expect(due).toEqual([9, 9, 9]);
});
