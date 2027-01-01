import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFile, stat, truncate } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { parseWorktreeLocationSettings } from "@orkestrator/protocol/disk-usage";

import {
  AGENT_TEST_HIDDEN_WINDOWS_ENV,
  AGENT_TEST_OMITTED_TOOLS_ENV,
  defaultRuntimeProfileRoots,
  HEADLESS_ELECTRON_SWITCHES,
  resolveRuntimeProfile,
  statusManifestPath,
  withoutDisplay,
  type RuntimeProfile,
  type RuntimeProfileRoots,
  type RuntimeProcessName,
  type RuntimeStatusManifest,
  type RuntimeToolDownload,
} from "../../electron/runtime-profile.js";
import { bundleElectron, formatBuildLogs } from "../electron-bundle.js";
import {
  chooseAgentToolsPort,
  claimAgentToolsPort,
  developmentRootOfProfile,
} from "./agent-tools-port-claims.js";
import type { DevArguments } from "./arguments.js";
import {
  assertAgentToolsPortFree,
  atomicWriteJson,
  initializeProfile,
  liveness,
  prefetchAgentToolchains,
  processIdentity,
  processMatches,
  processStartTime,
  readProfile,
  readStatus,
  reserveLoopbackPorts,
  seedAgentTestProviderCredentials,
  seedInstalledAgentToolchains,
  seedInstalledModelCatalogCaches,
} from "./profile-io.js";
import { seedFixture } from "./fixture.js";
import {
  AGENT_TEST_OWNER_ENV,
  onStopSignals,
  parseProfileOwner,
  spawnUntilRecorded,
  startProfileGuardian,
  startRecorded,
  watchProfileOwnership,
} from "./profile-ownership.js";
import { describeToolDownload, toolDownloadPublisher } from "./tool-download.js";
import {
  dockerBuildCacheWarning,
  formatPruneOutcome,
  pruneProfiles,
  removeProfile,
  type RemoveProfileOptions,
} from "./profile-cleanup.js";
import { formatAgentTestLogin, mintAgentTestLoginUrl, type AgentTestLogin } from "./login.js";
import { prepareProfileBridgeBuilds, type TurboRunner } from "./bridge-builds.js";
import { createBoundedLogWriter } from "./bounded-log.js";
import { formatProfileEnvironmentScrub, scrubProfileEnvironment } from "./profile-environment.js";
import {
  formatSeededWorkflowRecords,
  seededWorkflowCheckout,
  seedProfileWorkflowRecords,
  type WorkflowSeedRunner,
} from "./workflow-records.js";

export { createBoundedLogWriter } from "./bounded-log.js";

const packageRoot = path.resolve(import.meta.dir, "../..");
const repositoryRoot = path.resolve(packageRoot, "../..");
const webRoot = path.join(repositoryRoot, "apps", "web");
const fixtureTemplateRoot = path.join(repositoryRoot, "test-fixtures", "agent-project");
const electronExecutable = path.join(packageRoot, "node_modules", ".bin", "electron");
const RUNTIME_PROCESS_NAMES: readonly RuntimeProcessName[] = [
  "launcher",
  "vite",
  "electron",
  "backend",
];

type ElectronReady = {
  type: "orkestrator-electron-ready";
  profile: string;
  electronPid: number;
  backendPid?: number;
  authFile?: string;
  browserUrl?: string;
  invokeUrl?: string;
};

function attachLog(child: ChildProcess, filePath: string, onLine?: (line: string) => void): void {
  const writer = createBoundedLogWriter(filePath);
  let pending = "";
  const consume = (chunk: Buffer) => {
    void writer.write(chunk).catch(() => undefined);
    if (!onLine) return;
    pending += chunk.toString("utf8");
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  };
  child.stdout?.on("data", consume);
  child.stderr?.on("data", (chunk: Buffer) => void writer.write(chunk).catch(() => undefined));
}

/**
 * The last few KiB a child printed on either stream, for a startup error to
 * quote. The logs it also writes live in the profile, which the isolated
 * runner's reset deletes, so an Electron that exits before readiness would
 * otherwise leave nothing to read (review validation, 2026-10-31).
 */
export function outputTail(child: ChildProcess, maxChars = 4_000): () => string {
  let tail = "";
  const keep = (chunk: Buffer) => {
    tail = (tail + chunk.toString("utf8")).slice(-maxChars);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  return () => tail.trim();
}

/** `message` followed by each named output tail that has anything in it. */
export function withOutputTails(message: string, tails: Record<string, () => string>): string {
  const sections = Object.entries(tails)
    .map(([name, read]) => [name, read()] as const)
    .filter(([, text]) => text.length > 0)
    .map(([name, text]) => `\n${name} output tail:\n${text}`);
  return `${message}${sections.join("")}`;
}

async function waitForUrl(
  url: string,
  options: { timeoutMs?: number; signal?: AbortSignal; rendererInstance?: string } = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 45_000);
  while (Date.now() < deadline) {
    // The caller stopped waiting (the child it waits on exited).
    if (options.signal?.aborted) return;
    try {
      const response = await fetch(url, { signal: options.signal });
      if (
        response.ok &&
        (!options.rendererInstance ||
          response.headers.get("x-orkestrator-renderer-instance") === options.rendererInstance)
      )
        return;
    } catch {
      // The strict-port child is still starting.
    }
    await Bun.sleep(150);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

/** Resolves when `child` exits; attach it right after spawn so no exit is missed. */
function childExit(child: ChildProcess): Promise<ChildExit> {
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

/**
 * Waits for this attempt's unique response header while `exited` is pending.
 * Returns null when ready, or the child's exit if it ended first; polling a
 * dead child's URL would otherwise time out after the full 45 s.
 */
async function waitForUrlWhileRunning(
  url: string,
  exited: Promise<ChildExit>,
  wait: typeof waitForUrl,
  rendererInstance: string,
): Promise<ChildExit | null> {
  const stop = new AbortController();
  try {
    return await Promise.race([
      wait(url, { signal: stop.signal, rendererInstance }).then(() => null),
      exited,
    ]);
  } finally {
    stop.abort();
  }
}

/**
 * Vite starts this many times before startup fails. The renderer port is
 * reserved by binding and closing it long before Vite binds it again (after
 * the Electron compile and bridge builds), so another process can take it in
 * between; a strict-port Vite then exits at once and a fresh port is needed.
 */
const VITE_START_ATTEMPTS = 3;

/** The production app's dev worktree location setting, if one is saved. */
export async function configuredDevWorktreeRoot(
  roots: RuntimeProfileRoots = defaultRuntimeProfileRoots(),
): Promise<string | undefined> {
  try {
    const config = JSON.parse(
      await readFile(path.join(roots.productionDataDir, "config.json"), "utf8"),
    ) as { global?: { worktreeLocations?: unknown } } | null;
    return parseWorktreeLocationSettings(config?.global?.worktreeLocations).dev;
  } catch {
    return undefined;
  }
}

/**
 * A profile keeps the worktree folder it was created with: its environments
 * record worktree paths there, so the setting only places new profiles. A new
 * agent-test profile ignores the setting unless asked (`--use-dev-worktree-folder`):
 * its suites assume the profile-local layout, whatever the host has configured.
 */
export async function profileWorktreeLocation(
  existing: RuntimeProfile,
  roots: RuntimeProfileRoots | undefined,
  useDevWorktreeFolder = true,
): Promise<{ worktreeDir?: string; worktreeRoot?: string }> {
  const stored = await stat(path.join(existing.profileRoot, "profile.json")).catch(() => null);
  if (stored) return { worktreeDir: existing.worktreeDir };
  if (!useDevWorktreeFolder) return {};
  return { worktreeRoot: await configuredDevWorktreeRoot(roots) };
}

async function resolveStoredProfile(
  args: DevArguments,
  flavor: "development" | "agent-test",
  roots?: RuntimeProfileRoots,
): Promise<RuntimeProfile> {
  const provisional = resolveRuntimeProfile({
    repositoryRoot,
    requestedId: args.profile,
    flavor,
    credentialSources: args.credentialSources,
    agentPlatforms: args.agentPlatforms,
    roots,
  });
  const stored = path.join(provisional.profileRoot, "profile.json");
  return readProfile(stored).catch(() => provisional);
}

/**
 * The status fields that record `pid` as the profile's `name`. A name can be
 * recorded again (Vite after the renderer build), so an identity that cannot be
 * read also drops the earlier process's.
 */
export function recordedProcess(
  status: Pick<RuntimeStatusManifest, "pids" | "processStartTimes">,
  name: RuntimeProcessName,
  pid: number | undefined,
): Pick<RuntimeStatusManifest, "pids" | "processStartTimes"> {
  if (!pid) throw new Error("Spawned process has no PID");
  const { linuxIdentities: earlier, ...startTimes } = status.processStartTimes;
  const linuxIdentities = { ...earlier };
  delete linuxIdentities[name];
  const identity = processIdentity(pid);
  if (identity) linuxIdentities[name] = identity;
  return {
    pids: { ...status.pids, [name]: pid },
    processStartTimes: {
      ...startTimes,
      [name]: processStartTime(pid) ?? Date.now(),
      ...(Object.keys(linuxIdentities).length > 0 ? { linuxIdentities } : {}),
    },
  };
}

/**
 * Whether stopping a runtime process signals its whole process group.
 *
 * Electron's group holds Chromium's zygotes, GPU process and utility
 * processes, and the backend. A SIGTERM to all of them kills the GPU process
 * and its zygote while the browser is still running: the browser relaunches
 * the GPU process, the launch fails because the zygote is gone, and with
 * `--disable-gpu` there is no GPU mode left to fall back to, so it dies on
 * `LOG(FATAL) "GPU process isn't usable. Goodbye."` with SIGTRAP and a core
 * dump (#2080). So SIGTERM goes to Electron's top process
 * alone, which lets Chromium tear down its own children, and only SIGKILL,
 * which never dumps core, sweeps the group. Vite's group is plain processes.
 */
export function signalsProcessGroup(name: RuntimeProcessName, signal: NodeJS.Signals): boolean {
  if (name === "vite") return true;
  if (name === "electron") return signal === "SIGKILL";
  return false;
}

/** Signals one owned child, or its process group, ignoring a child that has already gone. */
export type OwnedChildSignal = (
  child: ChildProcess,
  signal: NodeJS.Signals,
  processGroup: boolean,
) => void;

const signalOwnedChild: OwnedChildSignal = (child, signal, processGroup) => {
  if (processGroup) {
    try {
      process.kill(-child.pid!, signal);
      return;
    } catch {
      // Fall through to the exact PID when the child is not a group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {}
};

function childRunning(child: ChildProcess | null): child is ChildProcess {
  return Boolean(child?.pid) && child!.exitCode === null && child!.signalCode === null;
}

function killOwnedChild(
  child: ChildProcess | null,
  name: "vite" | "electron",
  signal: NodeJS.Signals,
  send: OwnedChildSignal,
): void {
  if (!childRunning(child)) return;
  send(child, signal, signalsProcessGroup(name, signal));
}

/**
 * How long the launcher lets Electron quit on its own before it kills
 * Electron's group. Electron's quit stops the backend first, which normally
 * takes well under a second; `dev:stop` gives the whole launcher 5 s before it
 * escalates, so this stays under that.
 */
export const ELECTRON_STOP_GRACE_MS = 3_000;

/** Resolves once `child` has exited, or after `timeoutMs`. */
function childExitWithin(child: ChildProcess | null, timeoutMs: number): Promise<void> {
  if (!childRunning(child)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      clearTimeout(timer);
      child!.off("exit", done);
      resolve();
    }
    child.once("exit", done);
  });
}

/**
 * The launcher's stop: SIGTERM to Electron's top process and Vite's group,
 * a grace period for both to exit, then SIGKILL to whatever is left. See
 * `signalsProcessGroup` for why Electron's group never gets the SIGTERM.
 */
export async function stopLauncherChildren(
  children: { electron: ChildProcess | null; vite: ChildProcess | null },
  options: { graceMs?: number; send?: OwnedChildSignal } = {},
): Promise<void> {
  const { electron, vite } = children;
  const send = options.send ?? signalOwnedChild;
  const graceMs = options.graceMs ?? ELECTRON_STOP_GRACE_MS;
  killOwnedChild(electron, "electron", "SIGTERM", send);
  killOwnedChild(vite, "vite", "SIGTERM", send);
  await Promise.all([childExitWithin(electron, graceMs), childExitWithin(vite, graceMs)]);
  killOwnedChild(electron, "electron", "SIGKILL", send);
  killOwnedChild(vite, "vite", "SIGKILL", send);
}

type RuntimeProcessControl = {
  matches: typeof processMatches;
  signal: (pid: number, signal: NodeJS.Signals, processGroup: boolean) => void;
  sleep: (milliseconds: number) => Promise<void>;
  /** Injectable so the escalation deadlines can be tested without waiting them out. */
  now?: () => number;
};

const defaultRuntimeProcessControl: RuntimeProcessControl = {
  matches: processMatches,
  signal: (pid, signal, processGroup) => {
    if (processGroup) {
      try {
        process.kill(-pid, signal);
        return;
      } catch {
        // Fall through to the exact PID when the process is not a group leader.
      }
    }
    process.kill(pid, signal);
  },
  sleep: (milliseconds) => Bun.sleep(milliseconds),
};

function trackedProcessMatches(
  status: RuntimeStatusManifest,
  name: RuntimeProcessName,
  control: Pick<RuntimeProcessControl, "matches">,
): boolean {
  const { [name]: startedAt, linuxIdentities } = status.processStartTimes;
  return control.matches(status.pids[name], startedAt, linuxIdentities?.[name]);
}

function controlledLiveness(
  status: RuntimeStatusManifest,
  control: Pick<RuntimeProcessControl, "matches">,
): Record<RuntimeProcessName, boolean> {
  return Object.fromEntries(
    RUNTIME_PROCESS_NAMES.map((name) => [name, trackedProcessMatches(status, name, control)]),
  ) as Record<RuntimeProcessName, boolean>;
}

function signalTrackedRuntimeProcess(
  status: RuntimeStatusManifest,
  name: RuntimeProcessName,
  signal: NodeJS.Signals,
  control: RuntimeProcessControl,
): void {
  const pid = status.pids[name];
  if (!pid || !trackedProcessMatches(status, name, control)) return;
  try {
    control.signal(pid, signal, signalsProcessGroup(name, signal));
  } catch {
    // A process can exit between the identity check and signal delivery.
  }
}

async function waitForTrackedRuntimeExit(
  status: RuntimeStatusManifest,
  timeoutMs: number,
  control: RuntimeProcessControl,
): Promise<RuntimeProcessName[]> {
  const now = control.now ?? Date.now;
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    const live = controlledLiveness(status, control);
    const survivors = RUNTIME_PROCESS_NAMES.filter((name) => live[name]);
    if (survivors.length === 0) return [];
    await control.sleep(100);
  }
  const live = controlledLiveness(status, control);
  return RUNTIME_PROCESS_NAMES.filter((name) => live[name]);
}

export async function stopTrackedRuntimeProcesses(
  status: RuntimeStatusManifest,
  control: RuntimeProcessControl = defaultRuntimeProcessControl,
): Promise<RuntimeProcessName[]> {
  if (trackedProcessMatches(status, "launcher", control)) {
    signalTrackedRuntimeProcess(status, "launcher", "SIGTERM", control);
    const survivors = await waitForTrackedRuntimeExit(status, 5_000, control);
    if (survivors.length === 0) return [];
  }

  for (const name of RUNTIME_PROCESS_NAMES) {
    // During startup the Vite slot can hold the build pipeline. Kill that
    // group together so a shell exiting first cannot leave a build behind.
    const signal = name === "vite" && status.status !== "ready" ? "SIGKILL" : "SIGTERM";
    signalTrackedRuntimeProcess(status, name, signal, control);
  }
  let survivors = await waitForTrackedRuntimeExit(status, 5_000, control);
  if (survivors.length === 0) return [];

  for (const name of survivors) {
    signalTrackedRuntimeProcess(status, name, "SIGKILL", control);
  }
  survivors = await waitForTrackedRuntimeExit(status, 2_000, control);
  return survivors;
}

/**
 * Tracked processes still alive without their launcher. Restarting over these
 * would leave a second Vite/Electron/backend trio bound to the same profile
 * directory, with only the newer one recorded in the status manifest.
 */
export function orphanedRuntimeProcesses(
  live: Record<RuntimeProcessName, boolean> | null,
): RuntimeProcessName[] {
  if (!live || live.launcher) return [];
  return RUNTIME_PROCESS_NAMES.filter((name) => live[name]);
}

export function stoppedRuntimeStatusIfUnchanged(
  original: RuntimeStatusManifest,
  latest: RuntimeStatusManifest | null,
  updatedAt = new Date().toISOString(),
): RuntimeStatusManifest | null {
  if (
    !latest ||
    latest.profile !== original.profile ||
    RUNTIME_PROCESS_NAMES.some(
      (name) =>
        latest.pids[name] !== original.pids[name] ||
        latest.processStartTimes[name] !== original.processStartTimes[name],
    )
  )
    return null;
  return { ...latest, status: "stopped", updatedAt };
}

/**
 * The Vite dev server's environment. A launcher shell may descend from a
 * production backend or build shell that set `NODE_ENV=production`; Vite then
 * serves the source with `import.meta.env.DEV` false, which silently turns
 * off every dev-renderer gate, including the agent-test harnesses (plan item
 * 2013, to-do 7569 (retired)). The backend launcher drops it for the same reason
 * (`apps/desktop/electron/backend-process.ts`).
 */
export function rendererDevServerEnv(
  base: NodeJS.ProcessEnv,
  profile: Pick<RuntimeProfile, "rendererHost" | "rendererPort" | "id" | "flavor">,
  rendererInstance: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...base,
    VITE_DEV_HOST: profile.rendererHost,
    ORKESTRATOR_RENDERER_INSTANCE: rendererInstance,
    VITE_DEV_PORT: String(profile.rendererPort),
    VITE_ORKESTRATOR_PROFILE: profile.id,
    // Lets an agent-test renderer install its test-only harnesses (plan item 2013).
    VITE_ORKESTRATOR_PROFILE_FLAVOR: profile.flavor,
  };
  if (env.NODE_ENV === "production") delete env.NODE_ENV;
  return env;
}

/**
 * The renderer server's `bun` arguments: the Vite dev server, or with
 * `--production-renderer` `vite preview` over the bundle `vite build` wrote
 * (it reads the same port, host and instance header from `vite.config.ts`).
 */
export function rendererServerCommand(args: Pick<DevArguments, "productionRenderer">): string[] {
  return args.productionRenderer ? ["run", "preview"] : ["run", "dev"];
}

export type ProfileSeedDependencies = {
  seedModelCatalogCaches?: typeof seedInstalledModelCatalogCaches;
  seedProviderCredentials?: typeof seedAgentTestProviderCredentials;
  seedAgentToolchains?: typeof seedInstalledAgentToolchains;
  prefetchAgentToolchains?: typeof prefetchAgentToolchains;
  /**
   * `false` (`dev:test --no-host-seed`) skips the two seeders that read the
   * host installation: toolchains and model catalogues. Every selected
   * toolchain is then downloaded. Credentials follow the profile's own
   * credential sources either way.
   */
  hostSeed?: boolean;
  /**
   * The scrubbed environment the seeders read (`CODEX_HOME`,
   * `XDG_DATA_HOME`), so a parent app's agent-account directories are never
   * the host login they copy. Defaults to `process.env`.
   */
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  /** Receives how far the download is, for the status manifest. */
  onToolDownload?: (download: RuntimeToolDownload) => void;
};

/**
 * Whether this start skips the host seed. An explicit `--no-host-seed` or
 * `--host-seed` wins; otherwise the choice recorded in the stored profile
 * holds, so a restart that rebuilds its arguments from `profile.json` (or a
 * person who forgets the flag) does not start reading the host installation
 * again. Only `agent-test` profiles have the switch.
 */
export function resolveHostSeedDisabled(
  args: Pick<DevArguments, "hostSeedDisabled">,
  stored: Pick<RuntimeProfile, "hostSeedDisabled">,
  flavor: "development" | "agent-test",
): boolean {
  if (flavor !== "agent-test") return false;
  return args.hostSeedDisabled ?? stored.hostSeedDisabled === true;
}

/**
 * Pre-populate an isolated profile from the host installation, before Electron.
 *
 * Only `agent-test` seeds anything: an ordinary `dev` run uses the durable
 * per-installation state and has nothing to copy into. The copies are checked
 * and whatever the host lacks is downloaded here, before Electron and its
 * readiness limit — Cursor and Grok have no PATH fallback. An agent tool that
 * cannot be downloaded, or any download that stalls, fails the start with that
 * reason. A support tool that could not be fetched is returned in
 * `omittedTools`: Electron leaves it out, because it would otherwise repeat the
 * download inside the time it has to become ready.
 */
export async function seedAgentTestProfileState(
  profile: RuntimeProfile,
  flavor: "development" | "agent-test",
  dependencies: ProfileSeedDependencies = {},
): Promise<{ omittedTools: readonly string[] }> {
  if (flavor !== "agent-test") return { omittedTools: [] };
  const log = dependencies.log ?? ((message: string) => console.log(message));
  const warn = dependencies.warn ?? ((message: string) => console.warn(message));
  const hostSeed = dependencies.hostSeed !== false;
  const [, , toolchains] = await Promise.all([
    hostSeed
      ? (dependencies.seedModelCatalogCaches ?? seedInstalledModelCatalogCaches)(
          profile,
          dependencies.env ? { env: dependencies.env } : {},
        )
      : [],
    (dependencies.seedProviderCredentials ?? seedAgentTestProviderCredentials)(profile, {
      warn,
      ...(dependencies.env ? { env: dependencies.env } : {}),
    }),
    hostSeed
      ? (dependencies.seedAgentToolchains ?? seedInstalledAgentToolchains)(profile)
      : { seeded: [], failed: [] },
  ]);
  if (!hostSeed) {
    log(
      "Host seeding is off (--no-host-seed): toolchains are downloaded, model caches start empty.",
    );
  }
  if (toolchains.seeded.length > 0) {
    log(`Seeded toolchains from the host install: ${toolchains.seeded.join(", ")}`);
  }
  // A slow startup is otherwise the only symptom of a seeder that has stopped
  // working, and it looks exactly like a host that has nothing installed.
  if (toolchains.failed.length > 0) {
    warn(`Could not seed from the host install: ${toolchains.failed.join(", ")}`);
  }
  // A profile with no platforms gets no tools at all, `gh` included.
  if (profile.agentPlatforms.length === 0) return { omittedTools: [] };
  // Every selected tool, seeded ones too: the copy was not checked, and the
  // manager downloads only what is missing or damaged.
  const { onToolDownload } = dependencies;
  const prefetched = await (dependencies.prefetchAgentToolchains ?? prefetchAgentToolchains)(
    profile,
    profile.agentPlatforms,
    onToolDownload ? { onProgress: toolDownloadPublisher(onToolDownload) } : {},
  );
  if (prefetched.downloaded.length > 0) {
    log(`Downloaded managed toolchains before Electron: ${prefetched.downloaded.join(", ")}`);
  }
  if (prefetched.error) {
    throw new Error(`Could not download the profile's tools: ${prefetched.error}`);
  }
  if (prefetched.warning) {
    warn(`Starting without a support tool: ${prefetched.warning}`);
  }
  return { omittedTools: prefetched.omitted ?? [] };
}

const ELECTRON_READINESS_TIMEOUT_MS = 60_000;

/**
 * Electron's leading switches and environment. On Linux headless selects
 * Chromium's headless Ozone platform and drops the display variables, so the
 * profile cannot open a window in the session that started it. macOS has no
 * Ozone, so there it asks the main process to keep every window hidden and
 * the app out of the Dock instead. Headless changes nothing on Windows.
 */
export function electronLaunch(
  headless: boolean,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): { switches: string[]; env: NodeJS.ProcessEnv } {
  const result = { ...env };
  delete result.ELECTRON_RUN_AS_NODE;
  // Only this decision sets it; one inherited from a shell must not hide a
  // profile started with --no-headless.
  delete result[AGENT_TEST_HIDDEN_WINDOWS_ENV];
  if (!headless) return { switches: [], env: result };
  if (platform === "linux") {
    return { switches: [...HEADLESS_ELECTRON_SWITCHES], env: withoutDisplay(result) };
  }
  if (platform === "darwin") {
    return { switches: [], env: { ...result, [AGENT_TEST_HIDDEN_WINDOWS_ENV]: "1" } };
  }
  return { switches: [], env: result };
}

/**
 * `1` starts an agent-test profile's Electron with Chromium's remote debugging
 * on an OS-chosen loopback port, so a spec can drive the profile's real window
 * (its preload and IPC path) over CDP. Chromium prints the endpoint as
 * `DevTools listening on ws://127.0.0.1:<port>/...` on stderr, which reaches
 * the profile's `electron.log`. Off by default, and ignored for a development
 * profile: whoever can reach the port controls the window, which in an
 * agent-test profile holds only fixture state.
 */
export const AGENT_TEST_ELECTRON_DEBUG_ENV = "ORKESTRATOR_AGENT_TEST_ELECTRON_DEBUG";

/** The remote-debugging switches {@link AGENT_TEST_ELECTRON_DEBUG_ENV} asks for, if any. */
export function electronDebugSwitches(
  flavor: "development" | "agent-test",
  env: NodeJS.ProcessEnv,
): string[] {
  if (flavor !== "agent-test" || env[AGENT_TEST_ELECTRON_DEBUG_ENV] !== "1") return [];
  return ["--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0"];
}

/**
 * `1` lets an agent-test profile's Electron, and everything it starts, write
 * core dumps on Linux. Off by default: see `electronCommand`.
 */
export const AGENT_TEST_CORE_DUMPS_ENV = "ORKESTRATOR_AGENT_TEST_CORE_DUMPS";

/** Sets a core file size limit of 0, then becomes the command after it. */
const NO_CORE_DUMPS_SCRIPT = 'ulimit -c 0 && exec "$0" "$@"';

/**
 * The command that starts Electron. On Linux an agent-test profile's Electron
 * runs with a core file size limit of 0, inherited by everything it starts.
 * When the host's `kernel.core_pattern` is a relative name such as `core`, a
 * crash writes its dump (about 1 GB for Electron) into the crashing process's
 * working directory, which for a profile is the checkout: a gigabyte of disk
 * per crash (`.gitignore` keeps `core.<pid>` out of commits). The limit is
 * per process and changes nothing on the host. With systemd-coredump the
 * journal still records the crash, and Chromium's own `FATAL` line still
 * reaches `electron.log`. `ORKESTRATOR_AGENT_TEST_CORE_DUMPS=1` keeps the
 * dumps for a diagnosis. macOS writes cores to `/cores` only when asked, and
 * `mise run dev` is a person's own profile, so neither changes.
 */
export function electronCommand(
  executable: string,
  args: readonly string[],
  options: {
    flavor: "development" | "agent-test";
    platform: NodeJS.Platform;
    env: NodeJS.ProcessEnv;
  },
): { command: string; args: string[] } {
  const keepCoreDumps =
    options.flavor !== "agent-test" ||
    options.platform !== "linux" ||
    options.env[AGENT_TEST_CORE_DUMPS_ENV] === "1";
  if (keepCoreDumps) return { command: executable, args: [...args] };
  // `exec` keeps the PID, so the launcher still tracks and signals Electron.
  return { command: "/bin/sh", args: ["-c", NO_CORE_DUMPS_SCRIPT, executable, ...args] };
}

/** Platforms where an agent-test profile can keep Electron off the desktop. */
function supportsHeadless(platform: NodeJS.Platform): boolean {
  return platform === "linux" || platform === "darwin";
}

/**
 * How long the launcher waits for Electron to announce readiness before
 * killing it, or `null` to wait for as long as Electron stays alive.
 *
 * Readiness comes only after startup finishes, and a `development` profile's
 * startup can wait on a person: a fresh profile opens the first-run agent
 * platform chooser, then may download toolchains and show the macOS
 * permissions splash. Timing that out killed Electron while the chooser was
 * still on screen, so `mise run dev` never reached the app. `agent-test` runs
 * non-interactively (no chooser, no retry dialogs), so a hang there is a
 * failure worth reporting.
 */
export function electronReadinessTimeoutMs(flavor: "development" | "agent-test"): number | null {
  return flavor === "agent-test" ? ELECTRON_READINESS_TIMEOUT_MS : null;
}

/** `1` starts an agent-test profile's Electron headless (Linux and macOS), `0` keeps its window. */
export const AGENT_TEST_HEADLESS_ENV = "ORKESTRATOR_AGENT_TEST_HEADLESS";
/** The earlier opt-in; `1` still means headless, for scripts that set it. */
export const AGENT_TEST_HEADLESS_ELECTRON_ENV = "ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON";

/**
 * Whether a person is at this launcher. Both streams have to be a terminal: an
 * agent's shell often captures stdout while inheriting a terminal's stdin.
 */
export function launcherIsInteractive(
  stdin: { isTTY?: boolean } = process.stdin,
  stdout: { isTTY?: boolean } = process.stdout,
): boolean {
  return stdin.isTTY === true && stdout.isTTY === true;
}

/**
 * Whether the profile's Electron runs headless, and why.
 *
 * On a shared Linux host the inherited `DISPLAY` and `WAYLAND_DISPLAY` belong
 * to whoever is signed in, and on macOS there is only the signed-in desktop, so
 * an agent-test window would open there, take focus and receive their
 * keystrokes. The browser suites drive the gateway, not this window, so a run
 * with nobody at its terminal goes headless unless told otherwise. An explicit
 * flag wins over the variables, and they win over the terminal check. Other
 * flavors and platforms are never headless, so a variable left in a shell
 * cannot hide `mise run dev`.
 */
export function resolveElectronHeadless(options: {
  flavor: "development" | "agent-test";
  platform: NodeJS.Platform;
  requested?: boolean;
  env: NodeJS.ProcessEnv;
  interactive: boolean;
}): { headless: boolean; reason: string } {
  const { flavor, platform, requested, env, interactive } = options;
  if (flavor !== "agent-test") return { headless: false, reason: `${flavor} profile` };
  if (!supportsHeadless(platform)) {
    return { headless: false, reason: `not supported on ${platform}` };
  }
  if (requested !== undefined) {
    return { headless: requested, reason: requested ? "--headless" : "--no-headless" };
  }
  const variable = env[AGENT_TEST_HEADLESS_ENV];
  if (variable === "1" || variable === "0") {
    return { headless: variable === "1", reason: `${AGENT_TEST_HEADLESS_ENV}=${variable}` };
  }
  if (env[AGENT_TEST_HEADLESS_ELECTRON_ENV] === "1") {
    return { headless: true, reason: `${AGENT_TEST_HEADLESS_ELECTRON_ENV}=1` };
  }
  return interactive
    ? { headless: false, reason: "interactive terminal" }
    : { headless: true, reason: "no terminal" };
}

/**
 * What the launcher says about the headless decision, or `null` for an
 * ordinary window. On Windows anything that would make Linux headless (the
 * flag, a variable, no terminal) is accepted and changes nothing, so it says
 * that rather than opening a window silently.
 */
export function electronHeadlessNotice(
  options: Parameters<typeof resolveElectronHeadless>[0],
): string | null {
  const { headless, reason } = resolveElectronHeadless(options);
  const getWindow = options.requested === true ? "" : " Pass --no-headless for a real window.";
  if (headless && options.platform === "darwin") {
    return `Electron's windows are hidden (${reason}); the app is at browserUrl, with no window or Dock icon.${getWindow}`;
  }
  if (headless) {
    return `Electron is headless (${reason}); the app is at browserUrl and no window will open.${getWindow}`;
  }
  if (options.flavor !== "agent-test" || supportsHeadless(options.platform)) return null;
  const onLinux = resolveElectronHeadless({ ...options, platform: "linux" });
  if (!onLinux.headless) return null;
  const cause = onLinux.reason === "no terminal" ? "running without a terminal" : onLinux.reason;
  return `Electron opens a window: headless mode exists only on Linux and macOS, so ${cause} changes nothing on ${options.platform}.`;
}

/**
 * Check that Electron announced everything this particular run depends on.
 *
 * The backend gateway is always required: without an auth file and a backend
 * pid there is nothing to supervise or talk to.
 *
 * A reported *browser* URL is not. An ordinary `mise run dev` starts the backend
 * with `--desktop-web-client`, and that backend deliberately omits `browserUrl`
 * from its readiness message — the loopback listener is up, but its
 * authoritative public URL belongs to ManagedWebClient and may not exist until
 * after readiness has been announced. Requiring it unconditionally failed every
 * desktop dev run, with a message that blamed a gateway which was in fact
 * listening.
 *
 * `agent-test` requires the public browser URL because its browser suite drives
 * that surface. Fixture seeding can instead use the backend's authenticated
 * invoke listener, which remains available when the managed desktop web client
 * deliberately suppresses `browserUrl`.
 */
export function assertElectronReadiness(
  ready: Pick<ElectronReady, "authFile" | "backendPid" | "browserUrl" | "invokeUrl">,
  run: { flavor: "development" | "agent-test"; fixture: boolean },
): asserts ready is typeof ready & { authFile: string; backendPid: number } {
  if (!ready.authFile || !ready.backendPid) {
    throw new Error("Electron readiness did not include the backend gateway");
  }
  if (run.flavor === "agent-test" && !ready.browserUrl) {
    throw new Error("Electron readiness did not include the loopback browser gateway");
  }
  if (run.fixture && !ready.browserUrl && !ready.invokeUrl) {
    throw new Error("Electron readiness did not include a gateway for fixture seeding");
  }
}

type ElectronCompilationDependencies = {
  typecheck?: () => {
    status: number | null;
    stdout?: string | null;
    stderr?: string | null;
    error?: Error;
  };
  bundle?: typeof bundleElectron;
};

export async function compileElectronForDevelopment(
  logDir: string,
  dependencies: ElectronCompilationDependencies = {},
): Promise<void> {
  const logPath = path.join(logDir, "build.log");
  const log = createBoundedLogWriter(logPath);
  const checked = (
    dependencies.typecheck ??
    (() =>
      spawnSync("bun", ["check", "-p", "tsconfig.electron.json"], {
        cwd: packageRoot,
        encoding: "utf8",
      }))
  )();
  await log.write(
    `${checked.stdout ?? ""}${checked.stderr ?? ""}${checked.error ? `${checked.error.message}\n` : ""}`,
  );
  if (checked.status !== 0) throw new Error(`Electron compilation failed; see ${logPath}`);

  // Bundle exactly as production does. A `tsc` emit leaves workspace
  // imports bare, and Electron's Node cannot run their raw `.ts` sources.
  const build = await (dependencies.bundle ?? bundleElectron)(
    packageRoot,
    path.join(packageRoot, "dist", "electron"),
  );
  await log.write(
    build.success
      ? build.outputs.map((artifact) => `${path.relative(packageRoot, artifact.path)}\n`).join("")
      : `${formatBuildLogs(build)}\n`,
  );
  if (!build.success) throw new Error(`Electron compilation failed; see ${logPath}`);
}

/**
 * Remove profiles whose checkout is gone before starting another. Agents often
 * finish without `dev:reset`, and the worktree they ran from is deleted soon
 * after, so this is where their profiles would otherwise be stranded. Only the
 * orphan rule runs here; age-based pruning stays an explicit `dev:prune`.
 */
async function pruneOrphanedProfiles(
  startingProfileId: string,
  roots: RuntimeProfileRoots | undefined,
  prune: typeof pruneProfiles = pruneProfiles,
): Promise<void> {
  try {
    const outcomes = await prune({ roots, exclude: [startingProfileId] });
    for (const outcome of outcomes) {
      if (outcome.action === "removed") console.log(formatPruneOutcome(outcome));
      else if (outcome.action === "failed") console.warn(formatPruneOutcome(outcome));
    }
  } catch (error) {
    console.warn(
      `Could not prune orphaned development profiles: ${error instanceof Error ? error.message : error}`,
    );
  }
}

export async function startDevelopment(
  args: DevArguments,
  flavor: "development" | "agent-test",
  dependencies: ElectronCompilationDependencies & {
    platform?: NodeJS.Platform;
    interactive?: boolean;
    roots?: RuntimeProfileRoots;
    prune?: typeof pruneProfiles;
    turbo?: TurboRunner;
    spawn?: typeof spawn;
    waitForUrl?: typeof waitForUrl;
    writeStatus?: typeof atomicWriteJson;
    checkAgentToolsPort?: typeof assertAgentToolsPortFree;
    seedWorkflowRecords?: WorkflowSeedRunner;
    startGuardian?: typeof startProfileGuardian;
    ownershipPollMs?: number;
    exit?: (code: number) => void;
    /** The launcher's inherited environment; defaults to `process.env`. */
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<void> {
  const existingProfile = await resolveStoredProfile(args, flavor, dependencies.roots);
  const existingStatusPath = statusManifestPath(existingProfile);
  const existingStatus = await readStatus(existingStatusPath);
  const existingLive = existingStatus ? liveness(existingStatus) : null;
  if (existingStatus && existingLive?.launcher) {
    console.log(`Profile ${existingProfile.id} is already running.`);
    printHumanStatus(existingStatus, existingLive);
    return;
  }
  const orphaned = orphanedRuntimeProcesses(existingLive);
  if (orphaned.length > 0) {
    throw new Error(
      `Profile ${existingProfile.id} has surviving processes without its launcher: ${orphaned.join(", ")}. Run mise run dev:stop before restarting.`,
    );
  }
  // An agent-test profile never inherits the parent app's addresses and
  // directories (`profile-environment.ts`); refused knobs stop the start here,
  // before anything is written. A development profile is a person's own run.
  const inheritedEnv = dependencies.env ?? process.env;
  const scrub =
    flavor === "agent-test"
      ? scrubProfileEnvironment(inheritedEnv, {
          ...(dependencies.roots ? { roots: dependencies.roots } : {}),
          ...(dependencies.platform ? { platform: dependencies.platform } : {}),
        })
      : null;
  // The owner is this launcher's alone: nothing it starts belongs to the runner.
  const { [AGENT_TEST_OWNER_ENV]: ownerRecord, ...launchEnv } = scrub?.env ?? inheritedEnv;
  const scrubNotice = scrub ? formatProfileEnvironmentScrub(scrub) : null;
  if (scrubNotice) console.log(scrubNotice);

  await pruneOrphanedProfiles(existingProfile.id, dependencies.roots, dependencies.prune);

  const launcher = recordedProcess({ pids: {}, processStartTimes: {} }, "launcher", process.pid);
  const launcherIdentity = launcher.processStartTimes.linuxIdentities?.launcher;
  // Recorded in the profile, so a restart without the flag keeps the port the
  // host firewall admits; `dev:reset` forgets it.
  const requestedAgentToolsPort =
    flavor === "agent-test" ? (args.agentToolsPort ?? existingProfile.agentToolsPort) : undefined;
  let agentToolsPort: number | undefined;
  if (requestedAgentToolsPort !== undefined) {
    // Before the profile is written, so a busy port is never recorded. The
    // claim names this launcher, so another profile starting before this
    // one's backend binds does not take the same port.
    const claim = {
      developmentRoot: developmentRootOfProfile(existingProfile.profileRoot),
      owner: {
        profile: existingProfile.id,
        pid: process.pid,
        startTime: launcher.processStartTimes.launcher!,
        ...(launcherIdentity ? { identity: launcherIdentity } : {}),
      },
      checkFree: dependencies.checkAgentToolsPort ?? assertAgentToolsPortFree,
    };
    if (requestedAgentToolsPort === "auto") {
      agentToolsPort = await chooseAgentToolsPort({
        ...claim,
        preferred: existingProfile.agentToolsPort,
      });
      console.log(`Agent tools port: ${agentToolsPort} (--agent-tools-port auto)`);
    } else {
      agentToolsPort = await claimAgentToolsPort({ ...claim, port: requestedAgentToolsPort });
    }
  }

  const hostSeedDisabled = resolveHostSeedDisabled(args, existingProfile, flavor);
  const [rendererPort, gatewayPort] = (await reserveLoopbackPorts(2)) as [number, number];
  let profile = resolveRuntimeProfile({
    repositoryRoot,
    requestedId: args.profile,
    flavor,
    rendererPort,
    gatewayPort,
    credentialSources: args.credentialSources,
    agentPlatforms: args.agentPlatforms,
    agentToolsPort,
    hostSeedDisabled,
    roots: dependencies.roots,
    ...(await profileWorktreeLocation(
      existingProfile,
      dependencies.roots,
      // A stored opt-out with the flag on a restart reads nothing either way
      // (the stored profile keeps its folder); never consult production then.
      flavor === "development" || (args.useDevWorktreeFolder === true && !hostSeedDisabled),
    )),
  });
  const profilePath = await initializeProfile(profile);
  if (scrub) {
    // The launcher's output is not always kept; the profile's logs are. One
    // line per start, so an older start's line is never mistaken for this one's.
    await createBoundedLogWriter(path.join(profile.logDir, "environment.log"), 64 * 1024).write(
      `${new Date().toISOString()} ${scrubNotice ?? "Profile environment: nothing inherited was dropped."}\n`,
    );
  }
  const statusPath = statusManifestPath(profile);
  let rendererUrl = `http://${profile.rendererHost}:${profile.rendererPort}`;
  const startedAt = new Date().toISOString();
  let status: RuntimeStatusManifest = {
    version: 1,
    status: "starting",
    profile: profile.id,
    flavor: profile.flavor,
    dataDir: profile.dataDir,
    electronTitle: profile.electronTitle,
    rendererUrl,
    logDir: profile.logDir,
    statusPath,
    startedAt,
    updatedAt: startedAt,
    ...launcher,
  };
  // Before the tools are downloaded, so a caller waiting for this profile can
  // tell a slow download from a slow start.
  await atomicWriteJson(statusPath, status);
  let pendingStatusWrite = Promise.resolve();
  const writeStatus = (updates: Partial<RuntimeStatusManifest>) => {
    status = { ...status, ...updates, updatedAt: new Date().toISOString() };
    const snapshot = status;
    pendingStatusWrite = pendingStatusWrite
      .catch(() => undefined)
      .then(() => (dependencies.writeStatus ?? atomicWriteJson)(statusPath, snapshot));
    return pendingStatusWrite;
  };

  let omittedTools: readonly string[] = [];
  try {
    ({ omittedTools } = await seedAgentTestProfileState(profile, flavor, {
      hostSeed: !hostSeedDisabled,
      ...(scrub ? { env: scrub.env } : {}),
      // Progress only: a write that fails is superseded by the next one.
      onToolDownload: (toolDownload) => void writeStatus({ toolDownload }).catch(() => undefined),
    }));
    if (status.toolDownload) await writeStatus({ toolDownload: undefined });
    await compileElectronForDevelopment(profile.logDir, dependencies);
    if (flavor === "agent-test") {
      // The backend runs from source but launches each bridge from its
      // `dist`; build them now so a profile never tests the build before a
      // bridge change. The record lets the live suites notice a later one.
      const logPath = path.join(profile.logDir, "bridge-build.log");
      await prepareProfileBridgeBuilds({
        repositoryRoot,
        statusPath,
        logPath,
        ...(dependencies.turbo ? { run: dependencies.turbo } : {}),
      });
      if (args.seedWorkflowRecords !== undefined) {
        // Before Electron, so no backend has the store open yet.
        const seedLog = path.join(profile.logDir, "workflow-records-seed.log");
        const seeded = await seedProfileWorkflowRecords(profile, args.seedWorkflowRecords, {
          writeLog: (text) => createBoundedLogWriter(seedLog).write(text),
          ...(dependencies.seedWorkflowRecords ? { run: dependencies.seedWorkflowRecords } : {}),
        });
        console.log(formatSeededWorkflowRecords(seeded, seededWorkflowCheckout(profile)));
      }
    }

    if (args.fixtureEnvironments.includes("container")) {
      const inspected = spawnSync("docker", ["image", "inspect", profile.dockerImage], {
        encoding: "utf8",
      });
      if (inspected.status !== 0) {
        const cacheWarning = dockerBuildCacheWarning();
        if (cacheWarning) console.warn(cacheWarning);
        const imageBuild = spawnSync(
          "docker",
          [
            "build",
            "-t",
            profile.dockerImage,
            "-f",
            path.join(repositoryRoot, "docker", "Dockerfile"),
            repositoryRoot,
          ],
          { encoding: "utf8" },
        );
        await createBoundedLogWriter(path.join(profile.logDir, "docker-build.log")).write(
          `${imageBuild.stdout}${imageBuild.stderr}`,
        );
        if (imageBuild.status !== 0) {
          throw new Error(
            `Development Docker image build failed; see ${path.join(profile.logDir, "docker-build.log")}`,
          );
        }
      }
    }
  } catch (error) {
    await writeStatus({
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      toolDownload: undefined,
    });
    throw error;
  }

  let vite: ChildProcess | null = null;
  let electron: ChildProcess | null = null;
  let buildingRenderer = false;
  let shuttingDown = false;
  let stopped: Promise<void> | undefined;
  const stopEverything = async (finalStatus: "stopped" | "failed", error?: unknown) => {
    if (buildingRenderer) {
      // Stop the build shell and its descendants together.
      killOwnedChild(vite, "vite", "SIGKILL", signalOwnedChild);
    }
    await writeStatus({
      status: "stopping",
      ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}),
      // A status that cannot be written must not leave the processes running.
    }).catch((reason: unknown) => console.warn("Could not record the profile's stop:", reason));
    await stopLauncherChildren({ electron, vite });
    await writeStatus({ status: finalStatus });
  };
  /** Every caller gets the one shutdown, whichever started it. */
  const shutdown = (finalStatus: "stopped" | "failed", error?: unknown): Promise<void> => {
    shuttingDown = true;
    return (stopped ??= stopEverything(finalStatus, error));
  };
  const exit = dependencies.exit ?? ((code: number) => process.exit(code));
  const stopAndExit = (code: number, finalStatus: "stopped" | "failed", error?: Error) => {
    if (shuttingDown) return;
    void shutdown(finalStatus, error).then(
      () => exit(code),
      () => exit(code),
    );
  };
  const offStopSignals = onStopSignals((signal) =>
    stopAndExit(signal === "SIGINT" ? 130 : 143, "stopped"),
  );
  // `mise run dev` is a person's own run, so nothing ends it for them.
  const supervised = flavor === "agent-test";
  const spawnChild = dependencies.spawn ?? (supervised ? spawnUntilRecorded : spawn);
  const dismissGuardian = supervised
    ? (dependencies.startGuardian ?? startProfileGuardian)(statusPath, {
        pid: process.pid,
        startTime: launcher.processStartTimes.launcher!,
        ...(launcherIdentity ? { identity: launcherIdentity } : {}),
      })
    : () => {};
  const unwatchOwnership = supervised
    ? watchProfileOwnership({
        owner: parseProfileOwner(ownerRecord),
        checkout: repositoryRoot,
        intervalMs: dependencies.ownershipPollMs,
        onLost: (reason) => {
          console.error(`${reason}; stopping profile ${profile.id}.`);
          stopAndExit(1, "failed", new Error(reason));
        },
      })
    : () => {};

  const rendererOutDir = args.productionRenderer
    ? path.join(profile.runtimeDir, "renderer-dist")
    : undefined;
  const viteLog = path.join(profile.logDir, "vite.log");
  try {
    await Promise.all([
      truncate(viteLog, 0).catch(() => undefined),
      truncate(path.join(profile.logDir, "electron.log"), 0).catch(() => undefined),
    ]);
    let viteTail: () => string = () => "";
    let viteExited: Promise<ChildExit> | null = null;
    if (shuttingDown) return;
    if (rendererOutDir) {
      console.log("Building the production renderer (vite build)...");
      buildingRenderer = true;
      // The build and preview run in sequence and share the tracked Vite slot.
      const build = (vite = spawnChild("bun", ["run", "build"], {
        cwd: webRoot,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...rendererDevServerEnv(launchEnv, profile, "production-build"),
          NODE_ENV: "production",
          ORKESTRATOR_RENDERER_OUT_DIR: rendererOutDir,
        },
      }));
      const buildFinished = new Promise<ChildExit | Error>((resolve) => {
        build.once("error", resolve);
        // The log tail includes output still in the pipes at "exit".
        build.once("close", (code, signal) => resolve({ code, signal }));
      });
      attachLog(build, viteLog);
      const buildTail = outputTail(build);
      if (build.pid) {
        await writeStatus(recordedProcess(status, "vite", build.pid));
        startRecorded(build);
      }
      const built = await buildFinished;
      if (shuttingDown) return;
      if (built instanceof Error || built.code !== 0) {
        const reason =
          built instanceof Error
            ? built.message
            : `code ${built.code ?? "unknown"}, signal ${built.signal ?? "none"}`;
        throw new Error(withOutputTails(`Renderer build failed (${reason})`, { Build: buildTail }));
      }
      buildingRenderer = false;
      vite = null;
    }
    for (let attempt = 1; ; attempt += 1) {
      if (shuttingDown) return;
      const rendererInstance = crypto.randomUUID();
      vite = spawnChild("bun", rendererServerCommand(args), {
        cwd: webRoot,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...rendererDevServerEnv(launchEnv, profile, rendererInstance),
          ...(rendererOutDir ? { ORKESTRATOR_RENDERER_OUT_DIR: rendererOutDir } : {}),
        },
      });
      viteExited = childExit(vite);
      attachLog(vite, viteLog);
      viteTail = outputTail(vite);
      if (!vite.pid) throw new Error("Vite failed to start");
      await writeStatus(recordedProcess(status, "vite", vite.pid));
      startRecorded(vite);
      const early = await waitForUrlWhileRunning(
        rendererUrl,
        viteExited,
        dependencies.waitForUrl ?? waitForUrl,
        rendererInstance,
      );
      if (!early) break;
      const exitMessage = `Vite exited before serving ${rendererUrl} (code ${early.code ?? "unknown"}, signal ${early.signal ?? "none"})`;
      if (attempt >= VITE_START_ATTEMPTS) {
        throw new Error(withOutputTails(exitMessage, { Vite: viteTail }));
      }
      console.warn(`${exitMessage}; retrying on a new renderer port.`);
      const [nextPort] = (await reserveLoopbackPorts(1)) as [number];
      profile = { ...profile, rendererPort: nextPort };
      rendererUrl = `http://${profile.rendererHost}:${profile.rendererPort}`;
      await atomicWriteJson(profilePath, profile);
      await writeStatus({ rendererUrl });
    }

    if (shuttingDown) return;
    const platform = dependencies.platform ?? process.platform;
    const headlessInputs = {
      flavor,
      platform,
      requested: args.headless,
      env: launchEnv,
      interactive: dependencies.interactive ?? launcherIsInteractive(),
    };
    const { headless } = resolveElectronHeadless(headlessInputs);
    const notice = electronHeadlessNotice(headlessInputs);
    if (notice) console.log(notice);
    const launch = electronLaunch(headless, platform, launchEnv);
    const electronEnv = launch.env;
    // Only this start's own download decides it, never a value from the shell.
    delete electronEnv[AGENT_TEST_OMITTED_TOOLS_ENV];
    if (omittedTools.length > 0) electronEnv[AGENT_TEST_OMITTED_TOOLS_ENV] = omittedTools.join(",");
    const electronSpawn = electronCommand(
      electronExecutable,
      [
        ...launch.switches,
        ...electronDebugSwitches(flavor, launchEnv),
        "apps/desktop/dist/electron/main.js",
      ],
      { flavor, platform, env: launchEnv },
    );
    electron = spawnChild(electronSpawn.command, electronSpawn.args, {
      cwd: repositoryRoot,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...electronEnv,
        ELECTRON_DEV: "1",
        VITE_DEV_SERVER_URL: rendererUrl,
        ORKESTRATOR_RUNTIME_PROFILE_FILE: profilePath,
        // Development profiles routinely coexist with the installed app and
        // with one another. Let the OS reserve an isolated control-MCP port;
        // the backend publishes that URL in its descriptor and readiness frame.
        ORKESTRATOR_CONTROL_MCP_PORT: electronEnv.ORKESTRATOR_CONTROL_MCP_PORT ?? "0",
        // Outside the profile, so a fresh one starts with the ranges an earlier
        // one fetched instead of asking GitHub again.
        ...(flavor === "agent-test"
          ? {
              ORKESTRATOR_AGENT_TEST_GITHUB_RANGES_DIR: path.join(
                developmentRootOfProfile(profile.profileRoot),
                "github-ranges-shared",
              ),
            }
          : {}),
      },
    });
    // Listen for the exit now: Electron can exit while readiness, status
    // writes or fixture seeding are still pending, and a listener added
    // after that would wait forever with Vite still running.
    const electronExited = childExit(electron);
    if (!electron.pid) throw new Error("Electron failed to start");
    let electronTail = () => "";
    const startupFailure = (message: string) =>
      new Error(withOutputTails(message, { Electron: electronTail, Vite: viteTail }));
    // Observe the one-shot frame before status persistence can yield to stdout.
    const readiness = new Promise<ElectronReady>((resolve, reject) => {
      const timeoutMs = electronReadinessTimeoutMs(flavor);
      const timeout =
        timeoutMs === null
          ? setTimeout(
              () =>
                console.log(
                  "Still waiting for Electron to finish starting; answer any first-run prompt in its window.",
                ),
              ELECTRON_READINESS_TIMEOUT_MS,
            )
          : setTimeout(
              () => reject(startupFailure("Timed out waiting for Electron/backend readiness")),
              timeoutMs,
            );
      electron!.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      electron!.once("exit", (code, signal) => {
        clearTimeout(timeout);
        // Output still in the pipes lands after "exit"; let it reach the tail.
        setTimeout(
          () =>
            reject(
              startupFailure(
                `Electron exited before readiness (code ${code ?? "unknown"}, signal ${signal ?? "none"})`,
              ),
            ),
          250,
        );
      });
      attachLog(electron!, path.join(profile.logDir, "electron.log"), (line) => {
        try {
          const message = JSON.parse(line) as Partial<ElectronReady>;
          if (message.type !== "orkestrator-electron-ready" || message.profile !== profile.id)
            return;
          clearTimeout(timeout);
          resolve(message as ElectronReady);
        } catch {}
      });
    });
    electronTail = outputTail(electron);
    // A child may fail while the status write is pending; keep its rejection
    // handled until we await the original promise below.
    void readiness.catch(() => undefined);
    await writeStatus(recordedProcess(status, "electron", electron.pid));
    startRecorded(electron);

    const ready = await readiness;
    assertElectronReadiness(ready, { flavor, fixture: args.fixture });
    let testProject: string | undefined;
    const fixtureUrl = ready.browserUrl ?? ready.invokeUrl;
    if (args.fixture && fixtureUrl) {
      testProject = await seedFixture({
        profile,
        templateRoot: fixtureTemplateRoot,
        browserUrl: fixtureUrl,
        authFile: ready.authFile,
        environments: args.fixtureEnvironments,
        containerNetwork: args.fixtureContainerNetwork,
      });
    }
    await writeStatus({
      status: "ready",
      browserUrl: ready.browserUrl,
      authFile: ready.authFile,
      testProject,
      ...recordedProcess(status, "backend", ready.backendPid),
    });
    printHumanStatus(status, liveness(status));

    const termination = await Promise.race([
      electronExited.then((exit) => ({ child: "electron" as const, ...exit })),
      viteExited!.then((exit) => ({ child: "vite" as const, ...exit })),
    ]);
    const cleanElectronExit =
      termination.child === "electron" &&
      (termination.code === 0 || termination.signal === "SIGTERM");
    await shutdown(
      cleanElectronExit ? "stopped" : "failed",
      cleanElectronExit
        ? undefined
        : new Error(
            `${termination.child} exited unexpectedly (code ${termination.code ?? "unknown"}, signal ${termination.signal ?? "none"})`,
          ),
    );
  } catch (error) {
    if (shuttingDown) return;
    await shutdown("failed", error);
    throw error;
  } finally {
    unwatchOwnership();
    // A stop that a signal or a lost owner began may still be running.
    await stopped?.catch(() => undefined);
    offStopSignals();
    dismissGuardian();
  }
}

export function printHumanStatus(
  status: RuntimeStatusManifest,
  live: Record<string, boolean>,
): void {
  console.log(`Profile: ${status.profile} (${status.status})`);
  if (status.toolDownload)
    console.log(`Downloading tools: ${describeToolDownload(status.toolDownload)}`);
  console.log(`Electron: ${status.electronTitle}`);
  console.log(`Renderer: ${status.rendererUrl}`);
  if (status.browserUrl) console.log(`Browser: ${status.browserUrl}`);
  if (status.flavor === "agent-test") {
    console.log(`Login: mise run dev:login --profile ${status.profile}`);
  }
  if (status.testProject) console.log(`Test project: ${status.testProject}`);
  console.log(`Status: ${status.statusPath}`);
  console.log(`Logs: ${status.logDir}`);
  console.log(
    `Live: ${
      Object.entries(live)
        .filter(([, value]) => value)
        .map(([name]) => name)
        .join(", ") || "none"
    }`,
  );
}

export async function showStatus(args: DevArguments): Promise<number> {
  const profile = await resolveStoredProfile(args, "agent-test");
  const status = await readStatus(statusManifestPath(profile));
  if (!status) {
    if (args.json)
      console.log(JSON.stringify({ status: "missing", profile: profile.id, live: {} }, null, 2));
    else console.log(`Profile ${profile.id} has no runtime status.`);
    return 1;
  }
  const live = liveness(status);
  // Derived, never persisted: the manifest names the auth file, and this names
  // the command that turns it into a browser login without anyone reading,
  // echoing, or retyping the token.
  const loginCommand =
    status.flavor === "agent-test" ? `mise run dev:login --profile ${status.profile}` : undefined;
  if (args.json) console.log(JSON.stringify({ ...status, live, loginCommand }, null, 2));
  else printHumanStatus(status, live);
  return status.status === "ready" && live.launcher ? 0 : 1;
}

export type LoginProfileDependencies = {
  resolveProfile?: (args: DevArguments, flavor: "agent-test") => Promise<RuntimeProfile>;
  readStatus?: (statusPath: string) => Promise<RuntimeStatusManifest | null>;
  liveness?: (status: RuntimeStatusManifest | null) => { launcher: boolean };
  mint?: (options: { status: RuntimeStatusManifest }) => Promise<AgentTestLogin>;
  log?: (message: string) => void;
};

export async function loginProfile(
  args: DevArguments,
  deps: LoginProfileDependencies = {},
): Promise<number> {
  const profile = await (deps.resolveProfile ?? resolveStoredProfile)(args, "agent-test");
  const status = await (deps.readStatus ?? readStatus)(statusManifestPath(profile));
  if (!status)
    throw new Error(
      `Profile ${profile.id} has no runtime status. Start it with mise run dev:test.`,
    );
  if (!(deps.liveness ?? liveness)(status).launcher) {
    throw new Error(`Profile ${profile.id} is not running. Start it with mise run dev:test.`);
  }
  const login = await (deps.mint ?? mintAgentTestLoginUrl)({ status });
  (deps.log ?? console.log)(
    args.json ? JSON.stringify(login, null, 2) : formatAgentTestLogin(login),
  );
  return 0;
}

export async function stopProfile(args: DevArguments): Promise<number> {
  const profile = await resolveStoredProfile(args, "agent-test");
  const statusPath = statusManifestPath(profile);
  const status = await readStatus(statusPath);
  if (!status || !Object.values(liveness(status)).some(Boolean)) {
    console.log(`Profile ${profile.id} is not running.`);
    return 0;
  }
  const survivors = await stopTrackedRuntimeProcesses(status);
  if (survivors.length === 0) {
    const latest = await readStatus(statusPath);
    const stoppedStatus = stoppedRuntimeStatusIfUnchanged(status, latest);
    if (stoppedStatus) await atomicWriteJson(statusPath, stoppedStatus);
    console.log(`Stopped profile ${profile.id}.`);
    return 0;
  }
  console.error(
    `Profile ${profile.id} did not stop cleanly. Surviving owned processes: ${survivors.join(", ")}`,
  );
  return 1;
}

export async function resetProfile(
  args: DevArguments,
  options: Pick<RemoveProfileOptions, "run"> = {},
): Promise<number> {
  const profile = await resolveStoredProfile(args, "agent-test");
  const status = await readStatus(statusManifestPath(profile));
  if (status && Object.values(liveness(status)).some(Boolean)) {
    if (!args.stopFirst) throw new Error("Profile is running; stop it first or pass --stop-first");
    const stopped = await stopProfile(args);
    if (stopped !== 0) return stopped;
  }
  const removal = await removeProfile(profile, {
    keepToolchains: args.keepToolchains,
    force: true,
    ...options,
  });
  const kept = removal.branchesKept.length
    ? ` Kept unmerged branch(es): ${removal.branchesKept.join(", ")}.`
    : "";
  const keychain = removal.keychainItemsRemoved
    ? ` Removed ${removal.keychainItemsRemoved} login Keychain item(s).`
    : "";
  console.log(
    `Reset profile ${profile.id}: removed ${removal.containersRemoved} exact-owner Docker container(s), ${removal.volumesRemoved} volume(s), ${removal.networksRemoved} network(s) and disposable profile state.${args.keepToolchains ? " Toolchains were retained." : " It can be recreated with mise run dev:test."}${kept}${keychain}`,
  );
  if (removal.keychainWarning) console.warn(removal.keychainWarning);
  return 0;
}
