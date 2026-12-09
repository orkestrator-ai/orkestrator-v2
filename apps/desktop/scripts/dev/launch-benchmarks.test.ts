import { afterEach, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  runLaunchBenchmark,
} from "../measure-launch.js";
import { measureToolchainCheckPairs } from "../measure-toolchain-check.js";
import { isRemovedProfileSkeleton } from "./profile-io.js";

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

async function temporaryDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "measure-launch-profile-"));
  temporaryRoots.push(root);
  return root;
}

async function temporaryProfileRoot(): Promise<string> {
  return path.join(await temporaryDirectory(), "profiles", "sample");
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

test("cold mode launches when pruning removes the skeleton after the initial stat", async () => {
  const profileRoot = await temporaryProfileRoot();
  await mkdir(path.join(profileRoot, "data", "portable-inputs"), { recursive: true });
  const checkSkeleton = mock(async (root: string) => {
    await rm(root, { recursive: true });
    return isRemovedProfileSkeleton(root);
  });
  const reset = mock(() => ({ status: 1 }));
  const owned = launcher();
  const start = mock(() => owned);
  const ready = { status: "ready", live: { launcher: true }, pids: { launcher: 123 }, logDir: "x" };
  const timing = { totalMs: 1, stages: {} };

  await expect(
    measureProfileLaunch({
      status: mock().mockReturnValueOnce({ status: "missing", live: {} }).mockReturnValue(ready),
      reset: () =>
        resetForColdRun({
          run: 1,
          hasStorage: () => profileHasStorage(profileRoot, checkSkeleton),
          reset,
        }),
      launch: start,
      timing: async () => timing,
      stop: async () => {
        owned.hasExited.mockReturnValue(true);
      },
    }),
  ).resolves.toEqual(timing);
  expect(checkSkeleton).toHaveBeenCalledWith(profileRoot);
  expect(reset).not.toHaveBeenCalled();
  expect(start).toHaveBeenCalledTimes(1);
});

test.skipIf(process.platform !== "linux").each(["", "relative-config"])(
  "cold benchmark measures a fresh profile and resets it before repeated runs with XDG_CONFIG_HOME=%j",
  async (configHome) => {
    const repoRoot = await temporaryDirectory();
    const scripts = path.join(repoRoot, "apps", "desktop", "scripts");
    await mkdir(scripts, { recursive: true });
    expect(process.cwd()).not.toBe(repoRoot);
    const expectedConfigRoot = path.resolve(repoRoot, configHome);
    const fakeChild = `
      import assert from "node:assert/strict";
      import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
      import path from "node:path";
      import { resolveRuntimeProfile } from ${JSON.stringify(path.resolve(import.meta.dir, "../../electron/runtime-profile.ts"))};
      import { processStartTime } from ${JSON.stringify(path.resolve(import.meta.dir, "profile-io.ts"))};

      const repoRoot = ${JSON.stringify(repoRoot)};
      assert.equal(process.cwd(), repoRoot);
      assert.equal(process.env.XDG_CONFIG_HOME, ${JSON.stringify(expectedConfigRoot)});
      assert.deepEqual(process.argv.slice(2, 4), ["--profile", "sample"]);
      const { profileRoot, logDir } = resolveRuntimeProfile({
        repositoryRoot: process.cwd(), requestedId: process.argv[3], flavor: "agent-test",
      });
      const statusPath = path.join(profileRoot, "test-status.json");
      const state = path.join(profileRoot, "storage");
      const events = path.join(repoRoot, "events");

      switch (path.basename(process.argv[1])) {
        case "dev-status.ts":
          assert.equal(process.argv[4], "--json");
          console.log(existsSync(statusPath) ? readFileSync(statusPath, "utf8") :
            JSON.stringify({ status: "missing", live: {} }));
          break;
        case "dev-reset.ts":
          assert.deepEqual(process.argv.slice(4), ["--keep-toolchains"]);
          unlinkSync(state);
          appendFileSync(events, "reset\\n");
          break;
        case "dev-test.ts": {
          assert.deepEqual(process.argv.slice(4), ["--no-host-seed", "--no-agent-credentials"]);
          assert.ok(!existsSync(state), "launch must start with fresh storage");
          mkdirSync(logDir, { recursive: true });
          writeFileSync(state, "used");
          writeFileSync(path.join(logDir, "electron.log"),
            "[desktop.launch] complete first-window-shown=1 workspace-mounted=2 totalMs=3\\n");
          appendFileSync(events, "launch\\n");
          const launcherStart = processStartTime(process.pid);
          assert.notEqual(launcherStart, null);
          process.once("SIGTERM", () => {
            unlinkSync(statusPath);
            process.exit(0);
          });
          // Bound the fake launcher's lifetime even if the benchmark fails before cleanup.
          setTimeout(() => process.exit(1), 8_000);
          const temporaryStatus = statusPath + ".tmp";
          writeFileSync(temporaryStatus, JSON.stringify({
            status: "ready", live: { launcher: true }, pids: { launcher: process.pid },
            processStartTimes: { launcher: launcherStart }, logDir,
          }));
          renameSync(temporaryStatus, statusPath);
          break;
        }
      }
    `;
    for (const script of ["dev-status.ts", "dev-reset.ts", "dev-test.ts"]) {
      await writeFile(path.join(scripts, script), fakeChild);
    }

    await runLaunchBenchmark(["--profile", "sample", "--mode", "cold", "--runs", "3"], repoRoot, {
      ...process.env,
      HOME: repoRoot,
      XDG_CONFIG_HOME: configHome,
    });
    expect(await readFile(path.join(repoRoot, "events"), "utf8")).toBe(
      "launch\nreset\nlaunch\nreset\nlaunch\n",
    );
    const result = JSON.parse(
      await readFile(path.join(repoRoot, "output", "launch-timings", "head-cold.json"), "utf8"),
    );
    expect(result).toMatchObject({ runs: 3, totalMs: { median: 3, min: 3, max: 3 } });
  },
  15_000,
);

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
