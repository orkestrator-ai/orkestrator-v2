import { afterEach, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEV_PROFILE_SENTINEL } from "../../electron/runtime-profile.js";
import { parseDevArguments } from "./arguments.js";
import {
  benchmarkLauncherArgs,
  coldResetArguments,
  measureProfileLaunch,
  profileHasStorage,
  resetForColdRun,
} from "../measure-launch.js";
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

const temporaryRoots: string[] = [];
afterEach(async () => {
  for (const root of temporaryRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function temporaryProfileRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "measure-launch-profile-"));
  temporaryRoots.push(root);
  return path.join(root, "profiles", "sample");
}

test("a profile that was never started, or was fully reset, has no storage to reset", async () => {
  const profileRoot = await temporaryProfileRoot();
  expect(await profileHasStorage(profileRoot)).toBe(false);
  await mkdir(path.join(profileRoot, "data", "portable-inputs"), { recursive: true });
  expect(await profileHasStorage(profileRoot)).toBe(false);
});

test("a started profile, or one reset with its toolchains kept, has storage to reset", async () => {
  const kept = await temporaryProfileRoot();
  await mkdir(path.join(kept, "data", "toolchains"), { recursive: true });
  await writeFile(path.join(kept, "profile.json"), "{}");
  await writeFile(path.join(kept, DEV_PROFILE_SENTINEL), "{}");
  expect(await profileHasStorage(kept)).toBe(true);

  const started = await temporaryProfileRoot();
  await mkdir(path.join(started, "data"), { recursive: true });
  await writeFile(path.join(started, "data", "orkestrator.sqlite"), "");
  expect(await profileHasStorage(started)).toBe(true);
});

test("cold mode launches a never-started profile without resetting it", async () => {
  const reset = mock(() => ({ status: 1 }));
  await resetForColdRun({ run: 1, hasStorage: async () => false, reset });
  expect(reset).not.toHaveBeenCalled();
});

test("cold mode resets an existing profile before every run and keeps its toolchains", async () => {
  const reset = mock(() => ({ status: 0 }));
  const hasStorage = mock(async () => true).mockResolvedValueOnce(false);
  for (const run of [1, 2, 3]) await resetForColdRun({ run, hasStorage, reset });
  expect(reset).toHaveBeenCalledTimes(2);
  expect(parseDevArguments(coldResetArguments("sample"))).toMatchObject({
    profile: "sample",
    keepToolchains: true,
  });
});

test("a failed reset of an existing profile still stops the benchmark", async () => {
  await expect(
    resetForColdRun({ run: 2, hasStorage: async () => true, reset: () => ({ status: 1 }) }),
  ).rejects.toThrow("dev:reset failed for run 2");
});

test("the launch waits for an asynchronous reset to finish", async () => {
  const order: string[] = [];
  const owned = launcher();
  const ready = { status: "ready", live: { launcher: true }, pids: { launcher: 123 }, logDir: "x" };
  const status = mock().mockReturnValueOnce({ status: "missing", live: {} }).mockReturnValue(ready);
  await measureProfileLaunch({
    status,
    reset: async () => {
      await Promise.resolve();
      order.push("reset");
    },
    launch: () => {
      order.push("launch");
      return owned;
    },
    timing: async () => ({ totalMs: 1, stages: {} }),
    stop: async () => {
      owned.hasExited.mockReturnValue(true);
    },
  });
  expect(order).toEqual(["reset", "launch"]);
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
