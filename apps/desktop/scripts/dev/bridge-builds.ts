import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createProcessOwnerLock } from "@orkestrator/protocol/node/process-owner-lock";
import {
  defaultRuntimeProfileRoots,
  runtimeProfileStatusPath,
} from "@orkestrator/protocol/node/runtime-profile-status";
import { createBoundedLogWriter } from "./bounded-log.js";

/**
 * Bridge builds an agent-test profile runs. The backend launches every local
 * bridge from `bridges/<bridge>/dist/index.js` (`getBridgePath`), while it runs
 * from source itself, so a profile started after a bridge change would test
 * the previous build. `dev:test` therefore builds the bridges through Turbo
 * before it starts the backend, and records what it launched with; the live
 * suites compare that record with the checkout and refuse to spend tokens on a
 * build that no longer matches it.
 *
 * Node-compatible: Playwright's global setup imports it.
 */

export const LOCAL_BRIDGES = [
  "acp-bridge",
  "claude-bridge",
  "codex-bridge",
  "cursor-bridge",
  "pi-bridge",
] as const;

export type LocalBridge = (typeof LOCAL_BRIDGES)[number];

/** Written beside the profile's `status.json`; not part of that manifest's contract. */
export const BRIDGE_BUILDS_FILE = "bridge-builds.json";

/** Set to `1` to allow known mismatches; Turbo planning failures still stop the suite. */
export const ALLOW_STALE_BRIDGES_ENV = "ORKESTRATOR_AGENT_TEST_ALLOW_STALE_BRIDGES";

export type BridgeBuildState = {
  /** Turbo's `build` task hash: the bridge's sources, lockfile and workspace dependencies. */
  inputs: string | null;
  /** SHA-256 of `dist/index.js`, or null when it is missing. */
  bundle: string | null;
};

export type BridgeBuildRecord = {
  version: 1;
  repositoryRoot: string;
  recordedAt: string;
  bridges: Record<LocalBridge, BridgeBuildState>;
};

export type CommandResult = {
  status: number | null;
  stdout?: string | null;
  stderr?: string | null;
  error?: Error;
};

/** Runs `bunx turbo <args>` in the repository; injected by tests. */
export type TurboRunner = (args: string[], cwd: string) => CommandResult;

export const runTurbo: TurboRunner = (args, cwd) =>
  spawnSync("bunx", ["turbo", "--cwd", cwd, ...args], {
    cwd,
    encoding: "utf8",
    // The dry-run plan of five bridges is a few hundred kilobytes.
    maxBuffer: 64 * 1024 * 1024,
  });

function bridgeFilters(): string[] {
  return LOCAL_BRIDGES.map((bridge) => `--filter=${bridge}`);
}

function commandOutput(result: CommandResult): string {
  return `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? `${result.error.message}\n` : ""}`;
}

/**
 * Builds every local bridge. Turbo restores an unchanged bridge from its cache
 * (writing the cached `dist` back over whatever is on disk), so this costs a
 * few seconds unless a bridge or a package it bundles changed. Returns the
 * combined output for the caller's log.
 */
export function buildLocalBridges(
  repositoryRoot: string,
  run: TurboRunner = runTurbo,
): { ok: boolean; output: string } {
  const result = run(
    ["run", "build", ...bridgeFilters(), "--output-logs=errors-only"],
    repositoryRoot,
  );
  return { ok: result.status === 0, output: commandOutput(result) };
}

/** Each bridge's current `build` task hash, from a Turbo dry run (about 0.1 s). */
export function bridgeInputHashes(
  repositoryRoot: string,
  run: TurboRunner = runTurbo,
): Record<LocalBridge, string> {
  const result = run(["run", "build", ...bridgeFilters(), "--dry=json"], repositoryRoot);
  if (result.status !== 0) {
    throw new Error(`Turbo could not plan the bridge builds: ${commandOutput(result).trim()}`);
  }
  try {
    return parseBridgeInputHashes(result.stdout ?? "");
  } catch (error) {
    throw new Error(
      `Turbo could not plan the bridge builds: ${error instanceof Error ? error.message : error}\n${commandOutput(result).trim()}`,
    );
  }
}

export function parseBridgeInputHashes(stdout: string): Record<LocalBridge, string> {
  const start = stdout.indexOf("{");
  if (start < 0) throw new Error("Turbo's dry run printed no plan");
  const plan = JSON.parse(stdout.slice(start)) as { tasks?: unknown };
  if (!Array.isArray(plan.tasks)) throw new Error("Turbo's dry run plan has no tasks");
  const hashes: Partial<Record<LocalBridge, string>> = {};
  for (const task of plan.tasks as Array<{ taskId?: unknown; hash?: unknown }>) {
    const bridge = LOCAL_BRIDGES.find((name) => task.taskId === `${name}#build`);
    if (bridge && typeof task.hash === "string" && task.hash.length > 0) hashes[bridge] = task.hash;
  }
  const missing = LOCAL_BRIDGES.filter((bridge) => !hashes[bridge]);
  if (missing.length > 0) {
    throw new Error(`Turbo's dry run is missing build input hashes for ${missing.join(", ")}`);
  }
  return hashes as Record<LocalBridge, string>;
}

export function bridgeBundleHash(repositoryRoot: string, bridge: LocalBridge): string | null {
  try {
    const bundle = readFileSync(path.join(repositoryRoot, "bridges", bridge, "dist", "index.js"));
    return createHash("sha256").update(bundle).digest("hex");
  } catch {
    return null;
  }
}

export function snapshotBridgeBuilds(
  repositoryRoot: string,
  options: { run?: TurboRunner; now?: () => Date } = {},
): BridgeBuildRecord {
  const inputs = bridgeInputHashes(repositoryRoot, options.run);
  const bridges = Object.fromEntries(
    LOCAL_BRIDGES.map((bridge) => [
      bridge,
      { inputs: inputs[bridge], bundle: bridgeBundleHash(repositoryRoot, bridge) },
    ]),
  ) as Record<LocalBridge, BridgeBuildState>;
  return {
    version: 1,
    repositoryRoot,
    recordedAt: (options.now ?? (() => new Date()))().toISOString(),
    bridges,
  };
}

/**
 * Why the bridges a profile started with differ from the checkout now, one
 * line per bridge; empty when they match. A changed input means the source
 * moved on without a rebuild; a changed bundle means `dist` was rebuilt or
 * replaced under the running profile, whose bridge processes may still run
 * the old one.
 */
export function compareBridgeBuilds(
  recorded: BridgeBuildRecord,
  current: BridgeBuildRecord,
): string[] {
  const problems: string[] = [];
  for (const bridge of LOCAL_BRIDGES) {
    const before = recorded.bridges[bridge];
    const now = current.bridges[bridge];
    if (!before?.bundle) {
      problems.push(`${bridge}: the profile started without a build`);
    } else if (!now.bundle) {
      problems.push(`${bridge}: dist/index.js is missing`);
    } else if (!before.inputs || !now.inputs) {
      problems.push(`${bridge}: its build input hash is missing`);
    } else if (before.inputs !== now.inputs) {
      problems.push(`${bridge}: its sources changed since the profile started`);
    } else if (before.bundle !== now.bundle) {
      problems.push(`${bridge}: dist/index.js changed since the profile started`);
    }
  }
  return problems;
}

export function bridgeBuildRecordPath(statusPath: string): string {
  return path.join(path.dirname(statusPath), BRIDGE_BUILDS_FILE);
}

export async function writeBridgeBuildRecord(
  statusPath: string,
  record: BridgeBuildRecord,
): Promise<void> {
  const target = bridgeBuildRecordPath(statusPath);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, target);
}

export function parseBridgeBuildRecord(value: unknown): BridgeBuildRecord | null {
  if (!value || typeof value !== "object") return null;
  const candidate = value as Partial<BridgeBuildRecord>;
  if (
    candidate.version !== 1 ||
    typeof candidate.repositoryRoot !== "string" ||
    !candidate.bridges ||
    typeof candidate.bridges !== "object"
  ) {
    return null;
  }
  return candidate as BridgeBuildRecord;
}

export async function readBridgeBuildRecord(statusPath: string): Promise<BridgeBuildRecord | null> {
  try {
    return parseBridgeBuildRecord(
      JSON.parse(await readFile(bridgeBuildRecordPath(statusPath), "utf8")) as unknown,
    );
  } catch {
    return null;
  }
}

/** How long a starting profile waits for another launcher's bridge build in the same checkout. */
export const BRIDGE_BUILD_LOCK_TIMEOUT_MS = 15 * 60_000;
const BRIDGE_BUILD_LOCK_POLL_MS = 250;
const BRIDGE_BUILD_LOCK_NAME = "bridge-build";

export type BridgeBuildLockOptions = {
  /** Holds the lock; defaults to {@link bridgeBuildLockDirectory}. */
  directory?: string;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
  /** Told once when the lock is busy, before waiting. */
  onWait?: (message: string) => void;
};

/**
 * Where a checkout's bridge build lock lives: inside the checkout, because the
 * builds that race share its `bridges/<bridge>/dist` directories, and under the
 * ignored `node_modules/.cache` so it never shows in `git status`.
 */
export function bridgeBuildLockDirectory(repositoryRoot: string): string {
  return path.join(repositoryRoot, "node_modules", ".cache", "orkestrator-dev-test");
}

/**
 * Runs `work` while holding this checkout's bridge build lock, waiting for
 * another holder first. Two profiles started at once from one worktree would
 * otherwise run the Turbo bridge build concurrently, and the vendor steps of
 * both runs delete and copy into the same `dist/node_modules`, so one fails
 * with ENOENT. The dev:test launcher runs this in a detached build supervisor
 * that holds the lock while its build processes can still write.
 */
export async function withBridgeBuildLock<T>(
  repositoryRoot: string,
  work: () => Promise<T>,
  options: BridgeBuildLockOptions = {},
): Promise<T> {
  const directory = options.directory ?? bridgeBuildLockDirectory(repositoryRoot);
  const acquire = createProcessOwnerLock(directory, BRIDGE_BUILD_LOCK_NAME);
  const now = options.now ?? (() => performance.now());
  const timeoutMs = options.timeoutMs ?? BRIDGE_BUILD_LOCK_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  const timeout = () =>
    new Error(
      [
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for the bridge build lock ${path.join(directory, `.${BRIDGE_BUILD_LOCK_NAME}-lock`)}.`,
        "A bridge build supervisor may still be running. Retry once its build processes have exited.",
      ].join("\n"),
    );
  options.signal?.throwIfAborted();
  let release = acquire();
  if (!release) {
    (options.onWait ?? console.log)(
      `Waiting for another dev:test launcher to finish building the bridges in ${repositoryRoot}...`,
    );
  }
  while (!release) {
    const remaining = deadline - now();
    if (remaining <= 0) throw timeout();
    await (options.sleep ?? delay)(
      Math.min(remaining, options.pollMs ?? BRIDGE_BUILD_LOCK_POLL_MS),
    );
    options.signal?.throwIfAborted();
    if (now() >= deadline) throw timeout();
    release = acquire();
    if (release && now() >= deadline) {
      release();
      throw timeout();
    }
  }
  try {
    return await work();
  } finally {
    release();
  }
}

async function superviseBridgeBuild(repositoryRoot: string, statusPath: string, logPath: string) {
  const script = fileURLToPath(new URL("./bridge-build-worker.ts", import.meta.url));
  const child = spawn(process.execPath, [script, repositoryRoot, statusPath, logPath], {
    detached: true,
    stdio: ["ignore", "inherit", "pipe", "ipc"],
  });
  let error = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    error = (error + chunk.toString("utf8")).slice(-8192);
  });
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(new Error(error.trim() || `Bridge build supervisor exited with ${signal ?? code}`));
    });
  });
  const record = await readBridgeBuildRecord(statusPath);
  if (!record) throw new Error("Bridge build supervisor did not record its build");
  return record;
}

/**
 * Builds the bridges for a starting profile and records the result. Throws
 * with the log path when a build fails: a profile must not start on a bridge
 * that no longer compiles, or on the build before it. Inputs must stay stable
 * from the pre-build plan through the post-build snapshot.
 *
 * The plan, build and snapshot run under the checkout's bridge build lock, so
 * a second profile starting meanwhile waits and then reuses the first build
 * through Turbo's cache instead of racing it, and never hashes a `dist` the
 * other build is still writing.
 */
export async function prepareProfileBridgeBuilds(options: {
  repositoryRoot: string;
  statusPath: string;
  writeLog?: (text: string) => Promise<void>;
  logPath: string;
  run?: TurboRunner;
  lock?: BridgeBuildLockOptions;
}): Promise<BridgeBuildRecord> {
  if (!options.run) {
    return superviseBridgeBuild(options.repositoryRoot, options.statusPath, options.logPath);
  }
  return withBridgeBuildLock(
    options.repositoryRoot,
    () => buildAndRecordBridges(options),
    options.lock,
  );
}

async function buildAndRecordBridges(options: {
  repositoryRoot: string;
  statusPath: string;
  writeLog?: (text: string) => Promise<void>;
  logPath: string;
  run?: TurboRunner;
}): Promise<BridgeBuildRecord> {
  // Check both sides of the build, including the awaited log write. Otherwise
  // newer source hashes could be recorded alongside bundles built from older inputs.
  const inputs = bridgeInputHashes(options.repositoryRoot, options.run);
  const built = buildLocalBridges(options.repositoryRoot, options.run);
  await (options.writeLog ?? createBoundedLogWriter(options.logPath).write)(built.output);
  if (!built.ok) throw new Error(`Bridge build failed; see ${options.logPath}`);
  const record = snapshotBridgeBuilds(options.repositoryRoot, { run: options.run });
  const changed = LOCAL_BRIDGES.filter(
    (bridge) => inputs[bridge] !== record.bridges[bridge].inputs,
  );
  if (changed.length > 0) {
    throw new Error(
      `Bridge inputs changed during the build for ${changed.join(", ")}; restart dev:test to rebuild them.`,
    );
  }
  const missing = LOCAL_BRIDGES.filter((bridge) => !record.bridges[bridge].bundle);
  if (missing.length > 0) {
    throw new Error(`Bridge build left no dist/index.js for ${missing.join(", ")}`);
  }
  await writeBridgeBuildRecord(options.statusPath, record);
  return record;
}

export type ProfileBridgeCheck =
  | { state: "current" }
  | { state: "allowed"; problems: string[] }
  | { state: "no-profile" }
  | { state: "unrecorded" };

/**
 * The live-suite guard: throws when the bridges the named profile started with
 * no longer match its checkout, so a run fails before its first billed turn.
 * A profile with no status yet is left to the suite (it fails on its own); one
 * started before records existed is reported, not failed.
 */
export async function checkProfileBridgeBuilds(options: {
  profile: string;
  env?: NodeJS.ProcessEnv;
  developmentRoot?: string;
  run?: TurboRunner;
}): Promise<ProfileBridgeCheck> {
  const env = options.env ?? process.env;
  const developmentRoot =
    options.developmentRoot ?? defaultRuntimeProfileRoots(process.platform, env).developmentRoot;
  const { id, statusPath } = runtimeProfileStatusPath(developmentRoot, options.profile);
  const statusExists = await readFile(statusPath, "utf8").then(
    () => true,
    () => false,
  );
  if (!statusExists) return { state: "no-profile" };
  const recorded = await readBridgeBuildRecord(statusPath);
  if (!recorded) return { state: "unrecorded" };
  const problems = compareBridgeBuilds(
    recorded,
    snapshotBridgeBuilds(recorded.repositoryRoot, { run: options.run }),
  );
  if (problems.length === 0) return { state: "current" };
  if (env[ALLOW_STALE_BRIDGES_ENV] === "1") return { state: "allowed", problems };
  throw new Error(
    [
      `Profile ${id} is running bridge builds that no longer match ${recorded.repositoryRoot}:`,
      ...problems.map((problem) => `  - ${problem}`),
      `Restart it so dev:test rebuilds them: mise run dev:stop --profile ${id}, then mise run dev:test --profile ${id} with its original flags.`,
      `Set ${ALLOW_STALE_BRIDGES_ENV}=1 to run against these builds anyway.`,
    ].join("\n"),
  );
}
