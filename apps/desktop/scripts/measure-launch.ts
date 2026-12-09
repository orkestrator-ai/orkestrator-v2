/**
 * Measures desktop launch to first window and to a mounted workspace on a
 * throwaway `dev:test` profile (efficiency plan items 3001 and 3005). Each run
 * starts the profile, waits for its `desktop.launch` `complete` line in
 * `electron.log`, and stops it again.
 *
 *   bun apps/desktop/scripts/measure-launch.ts --profile <name> --runs 5 \
 *     --mode warm --label after -- --headless --no-agent-credentials \
 *     --no-host-seed --agent-platforms claude
 *
 * `--mode cold` resets the profile (keeping its downloaded toolchains) before
 * every run, so each launch opens fresh storage; `warm` restarts it as it is.
 * A profile with no storage yet (never started, or fully reset) is already
 * fresh, so cold mode launches it without a reset, which would refuse it.
 * Arguments after `--` go to `dev:test`. The summary is printed and written to
 * `output/launch-timings/<label>-<mode>.json`. Use a disposable profile. Host seeding and agent credentials are disabled.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { parseAgentTestArguments } from "./dev/arguments.js";
import { stopTrackedRuntimeProcesses } from "./dev/lifecycle.js";
import { isRemovedProfileSkeleton } from "./dev/profile-io.js";
import {
  defaultRuntimeProfileRoots,
  resolveRuntimeProfile,
  type RuntimeStatusManifest,
} from "../electron/runtime-profile.js";
import { installFatalRejectionGuard } from "@orkestrator/protocol/fatal-rejections";
import {
  parseLaunchTiming,
  summariseLaunchTimings,
  type LaunchTiming,
} from "./dev/launch-timings.js";

function argumentValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

type ProfileStatus = RuntimeStatusManifest & { live: Record<string, boolean> };

export function benchmarkLauncherArgs(profile: string, forwarded: string[]): string[] {
  const args = ["--profile", profile, "--no-host-seed", "--no-agent-credentials", ...forwarded];
  try {
    if (forwarded.includes("--profile")) throw new Error("A second --profile is not allowed");
    parseAgentTestArguments(args);
  } catch (error) {
    throw new Error("Benchmark arguments must keep the selected profile isolated", {
      cause: error,
    });
  }
  return args;
}

/**
 * Whether a profile folder holds anything a cold reset would have to clear.
 *
 * A profile that has never been started has no folder, and a full reset
 * leaves only empty directories. Neither has storage to clear, and `dev:reset`
 * refuses both because they carry no profile sentinel.
 */
export async function profileHasStorage(
  profileRoot: string,
  isSkeleton = isRemovedProfileSkeleton,
): Promise<boolean> {
  try {
    await lstat(profileRoot);
    if (await isSkeleton(profileRoot)) return false;
    // The skeleton check also returns false on traversal errors. Recheck the
    // root in case pruning removed it while we were walking it.
    await lstat(profileRoot);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** `dev:reset` arguments for a cold run: clear the profile, keep its toolchains. */
export function coldResetArguments(profile: string): string[] {
  return ["--profile", profile, "--keep-toolchains"];
}

/**
 * The cold-mode reset before one run: `dev:reset --keep-toolchains` whenever
 * the profile has storage, and nothing for a profile that has none yet.
 */
export async function resetForColdRun(options: {
  run: number;
  hasStorage(): Promise<boolean>;
  reset(): { status: number | null };
}): Promise<void> {
  if (!(await options.hasStorage())) return;
  if (options.reset().status !== 0) throw new Error(`dev:reset failed for run ${options.run}`);
}

type MeasurementStatus = {
  status: string;
  logDir?: string;
  live: Record<string, boolean>;
  pids?: { launcher?: number };
};

export async function measureProfileLaunch<T extends MeasurementStatus>(options: {
  status(): T;
  reset?(): void | Promise<void>;
  launch(): { pid: number; hasExited(): boolean; cancel(): void };
  stop(status: T): Promise<void>;
  timing(logDir: string): Promise<LaunchTiming | null>;
}): Promise<LaunchTiming> {
  if (Object.values(options.status().live).some(Boolean)) {
    throw new Error("The benchmark profile already has live processes");
  }
  await options.reset?.();
  const launcher = options.launch();
  const owns = (status: T) =>
    status.live.launcher && status.pids?.launcher === launcher.pid && !launcher.hasExited();
  try {
    const ready = await waitFor("the owned profile to be ready", 15 * 60_000, async () => {
      if (launcher.hasExited()) throw new Error("The benchmark launcher exited before readiness");
      const status = options.status();
      if (Object.values(status.live).some(Boolean) && !owns(status)) {
        throw new Error("The profile manifest belongs to another launcher");
      }
      if (owns(status) && status.status === "failed")
        throw new Error("The benchmark profile failed");
      return owns(status) && status.status === "ready" && status.logDir ? status : null;
    });
    return await waitFor("the launch to complete", 60_000, async () => {
      if (!owns(options.status())) throw new Error("The benchmark launcher lost ownership");
      const timing = await options.timing(ready.logDir!);
      if (timing && !owns(options.status()))
        throw new Error("The benchmark launcher lost ownership");
      return timing;
    });
  } finally {
    try {
      const current = options.status();
      if (owns(current)) await options.stop(current);
    } finally {
      if (!launcher.hasExited()) launcher.cancel();
    }
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | null>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== null) return value;
    await sleep(500);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export async function runLaunchBenchmark(
  argv: string[],
  repoRoot: string,
  baseEnvironment: NodeJS.ProcessEnv,
): Promise<void> {
  const separator = argv.indexOf("--");
  const own = separator === -1 ? argv : argv.slice(0, separator);
  const devTestArgs = separator === -1 ? [] : argv.slice(separator + 1);
  const requestedProfile = argumentValue(own, "--profile");
  const runs = Number(argumentValue(own, "--runs") ?? "5");
  const mode = argumentValue(own, "--mode") ?? "warm";
  const label = argumentValue(own, "--label") ?? "head";
  if (
    !requestedProfile ||
    !Number.isInteger(runs) ||
    runs < 1 ||
    (mode !== "warm" && mode !== "cold")
  ) {
    console.error(
      "Usage: measure-launch.ts --profile <name> [--runs 5] [--mode warm|cold] [--label head] [-- <dev:test arguments>]",
    );
    process.exit(2);
  }

  const profile = requestedProfile;
  const args = benchmarkLauncherArgs(profile, devTestArgs);
  const environment: NodeJS.ProcessEnv = {
    ...baseEnvironment,
    ORKESTRATOR_HOST_REACHABILITY_CHECK: "off",
  };
  if (process.platform !== "darwin") {
    // Resolve relative (including empty) XDG paths as the child scripts would.
    environment.XDG_CONFIG_HOME = path.resolve(
      repoRoot,
      baseEnvironment.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"),
    );
  }
  const childOptions = { cwd: repoRoot, env: environment };
  const scripts = path.join(repoRoot, "apps/desktop/scripts");
  const { profileRoot } = resolveRuntimeProfile({
    repositoryRoot: repoRoot,
    requestedId: profile,
    flavor: "agent-test",
    roots: defaultRuntimeProfileRoots(process.platform, environment),
  });
  function runScript(script: string, scriptArgs: string[]) {
    return spawnSync(process.execPath, [path.join(scripts, script), ...scriptArgs], {
      ...childOptions,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  function profileStatus(): ProfileStatus {
    const result = runScript("dev-status.ts", ["--profile", profile, "--json"]);
    const status = JSON.parse(result.stdout) as ProfileStatus;
    if (typeof status.status !== "string" || !status.live) {
      throw new Error("The launcher returned an invalid profile status");
    }
    return status;
  }
  async function measureOnce(run: number, outputDir: string): Promise<LaunchTiming> {
    const launcherLog = path.join(outputDir, `${label}-${mode}-${run}-launcher.log`);
    let spawnError: Error | undefined;
    const measure = () =>
      measureProfileLaunch({
        status: profileStatus,
        ...(mode === "cold"
          ? {
              reset: () =>
                resetForColdRun({
                  run,
                  hasStorage: () => profileHasStorage(profileRoot),
                  reset: () => runScript("dev-reset.ts", coldResetArguments(profile)),
                }),
            }
          : {}),
        launch() {
          const output = openSync(launcherLog, "w");
          try {
            const child = spawn(process.execPath, [path.join(scripts, "dev-test.ts"), ...args], {
              ...childOptions,
              stdio: ["ignore", output, output],
            });
            child.once("error", (error) => {
              spawnError = error;
            });
            return {
              pid: child.pid ?? -1,
              hasExited: () => !!spawnError || child.exitCode !== null || child.signalCode !== null,
              cancel: () => {
                child.kill("SIGTERM");
              },
            };
          } finally {
            closeSync(output);
          }
        },
        async stop(status) {
          const survivors = await stopTrackedRuntimeProcesses(status);
          if (survivors.length > 0)
            throw new Error(`Benchmark processes survived: ${survivors.join(", ")}`);
        },
        timing: async (logDir) =>
          parseLaunchTiming(
            await readFile(path.join(logDir, "electron.log"), "utf8").catch(() => ""),
          ),
      });
    try {
      return await measure();
    } catch (error) {
      throw new Error(`Benchmark run ${run} failed. Launcher log: ${launcherLog}`, {
        cause: spawnError ?? error,
      });
    }
  }

  const outputDir = path.join(repoRoot, "output", "launch-timings");
  await mkdir(outputDir, { recursive: true });
  const timings: LaunchTiming[] = [];
  for (let run = 1; run <= runs; run += 1) {
    const timing = await measureOnce(run, outputDir);
    timings.push(timing);
    console.log(
      `run ${run}/${runs} (${mode}): first window shown at ${timing.stages["first-window-shown"]} ms, workspace mounted at ${timing.stages["workspace-mounted"]} ms`,
    );
  }
  const summary = { label, mode, ...summariseLaunchTimings(timings), launches: timings };
  const file = path.join(outputDir, `${label}-${mode}.json`);
  await writeFile(file, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(
    `total median ${summary.totalMs.median} ms (min ${summary.totalMs.min}, max ${summary.totalMs.max})`,
  );
  for (const stage of summary.stages) {
    console.log(
      `${stage.stage.padEnd(28)} at ${String(stage.atMs.median).padStart(6)} ms  step ${String(stage.stepMs.median).padStart(6)} ms`,
    );
  }
  console.log(`Wrote ${file}`);
}

if (import.meta.main) {
  installFatalRejectionGuard({ label: "[measure-launch]" });
  await runLaunchBenchmark(
    process.argv.slice(2),
    path.resolve(import.meta.dir, "../../.."),
    process.env,
  );
}
