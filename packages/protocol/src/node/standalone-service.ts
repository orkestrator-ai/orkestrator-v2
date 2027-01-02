/**
 * The on-disk layout of a supervised standalone backend, shared by
 * `orkestrator service install` (the CLI), the backend's self-updater and the
 * launcher the service manager runs (`bin/orkestrator-launcher.js`, which
 * repeats the few paths it needs because it must run without this package).
 *
 *   <dataDir>/backend/
 *     releases/<version>/            one install of `orkestrator@<version>`
 *       node_modules/orkestrator/    the package, with its dependencies
 *     current  -> releases/<version>  what the launcher starts
 *     previous -> releases/<version>  what it falls back to
 *     bun/<version>/bun              verified runtime for a raised Bun floor, or from the
 *                                    website's install.sh when the host's Bun was too old
 *     service.json                   active and rollback runtimes and arguments
 *     desktop-service                explicit Electron opt-in, removed on uninstall
 *     launcher-state.json            boot attempts, boot failures, rollback evidence
 *     database-recovery.json         launcher only: what a rollback needs to restore the
 *                                    databases, until a release is ready
 *     backend-served.json            the last backend that became ready here, written before
 *                                    it says so; tells the launcher that the databases may
 *                                    hold work even when it did not see the readiness
 *     database-upgrade.json          the backend is upgrading a database: its pid and how many
 *                                    steps are done; the launcher waits longer meanwhile
 *     restart-requested              the backend exited to be restarted
 *     .activation-lock/              held while an install or update activates
 *     launcher.js                    the launcher, copied from the release
 */
import { createHash } from "node:crypto";
import {
  lstatSync,
  existsSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { parseDatabaseUpgradeProgress, type DatabaseUpgradeProgress } from "../backend-startup.js";
import { runCommand } from "./command-capture.js";
import { clearAbandonedProcessOwnerLock, createProcessOwnerLock } from "./process-owner-lock.js";

export * from "./instance-process.js";

// Keep the opt-in separate from service.json. Uninstall retains that file and
// older launchers can replace it on reinstall. Only absence means desktop.
const desktopMarker = (dataDir: string) =>
  path.join(standaloneLayout(dataDir).root, "desktop-service");

export function desktopUsesService(dataDir: string): boolean {
  return lstatSync(desktopMarker(dataDir), { throwIfNoEntry: false }) !== undefined;
}

export async function setDesktopService(dataDir: string, enabled: boolean): Promise<void> {
  if (enabled) await writeAtomically(desktopMarker(dataDir), "1\n");
  else await rm(desktopMarker(dataDir), { force: true });
}

export const STANDALONE_DIRECTORY = "backend";
export const STANDALONE_PACKAGE = "orkestrator";
/**
 * Where a release publishes the `package.json` and `bun.lock` of its
 * dependencies, relative to its package root.
 */
export const RELEASE_RUNTIME_PATH = "resources/release-runtime";
/** The first published release with {@link RELEASE_RUNTIME_PATH}; older ones are refused. */
export const FIRST_LOCKED_RELEASE = "2.36.4-beta";
/** Boots of a newly activated release before the launcher rolls back. */
export const STANDALONE_MAX_BOOT_ATTEMPTS = 2;

export interface StandaloneLayout {
  root: string;
  releases: string;
  current: string;
  previous: string;
  serviceFile: string;
  stateFile: string;
  restartMarker: string;
  servedMarker: string;
  upgradeMarker: string;
  launcher: string;
  logs: string;
}

export function standaloneLayout(dataDir: string): StandaloneLayout {
  const root = path.join(dataDir, STANDALONE_DIRECTORY);
  return {
    root,
    releases: path.join(root, "releases"),
    current: path.join(root, "current"),
    previous: path.join(root, "previous"),
    serviceFile: path.join(root, "service.json"),
    stateFile: path.join(root, "launcher-state.json"),
    restartMarker: path.join(root, "restart-requested"),
    servedMarker: path.join(root, "backend-served.json"),
    upgradeMarker: path.join(root, "database-upgrade.json"),
    launcher: path.join(root, "launcher.js"),
    logs: path.join(root, "logs"),
  };
}

/**
 * The launchd label or systemd unit `orkestrator service install` gives the
 * service of `dataDir`. A second data directory gets its own, named by a
 * digest of its path.
 */
export function serviceUnitName(
  platform: NodeJS.Platform,
  dataDir: string,
  defaultDataDir: string,
): string {
  const tag =
    path.resolve(dataDir) === path.resolve(defaultDataDir)
      ? ""
      : `-${createHash("sha256").update(path.resolve(dataDir)).digest("hex").slice(0, 8)}`;
  return platform === "darwin"
    ? `ai.orkestrator.backend${tag}`
    : `orkestrator-backend${tag}.service`;
}

export interface ServiceBun {
  bun: string;
  bunVersion: string;
}

export interface StandaloneServiceConfig extends ServiceBun {
  version: 1;
  dataDir: string;
  /** `orkestrator serve` arguments, without `--data-dir`. */
  args: string[];
  /**
   * What the release this install replaced was running with. Rolling back must
   * not hand it arguments only the newer release understands.
   */
  rollbackTarget?: { version: string; args: string[] } & Partial<ServiceBun>;
  /** Identifies this install, including reinstalls of the same version. */
  installGeneration?: string;
  installedAt: string;
}

/**
 * What a rollback did to a database whose schema the failed release changed.
 * A database it left untouched is not listed.
 */
export interface RollbackDatabase {
  file: string;
  /**
   * `restored` from its pre-migration snapshot (without a `failedCopy` when
   * the database had gone missing), `removed` because it did not exist before
   * the update, `unchanged` when it was already replaced by hand, or left for
   * `manual` recovery.
   */
  outcome: "restored" | "removed" | "unchanged" | "manual";
  /** Where the failed database is kept, when it was replaced. */
  failedCopy?: string;
  /** Why it needs manual recovery. */
  reason?: string;
  /** False when the launcher could not tell whether the restored release needs it. */
  needed?: boolean;
}

export interface LauncherState {
  version: 1;
  /** Install whose boot attempts are recorded. */
  installGeneration?: string;
  /** The last release that reached readiness. */
  lastReadyVersion: string | null;
  /** Boots of each release that has not reached readiness yet. */
  bootAttempts: Record<string, number>;
  /** The most recent rollback, which the restored backend reports. */
  rollback: {
    failedVersion: string;
    restoredVersion: string;
    at: string;
    installGeneration?: string;
    databases?: RollbackDatabase[];
    /** Set when the release was stopped because its database upgrade took too long. */
    reason?: "database-upgrade";
  } | null;
  /** Boots of one release that exited before readiness, in a row, across launcher restarts. */
  bootFailure: {
    version: string;
    exits: number;
    at: string;
    installGeneration?: string;
    /** As in `rollback`: the last of these boots was stopped during its database upgrade. */
    reason?: "database-upgrade";
  } | null;
}

/** A release that `service install` activated and that is not going to start. */
export interface StandaloneStartupFailure {
  /** The release now current in its place, after a rollback. */
  restoredVersion: string | null;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function readServiceConfig(layout: StandaloneLayout): StandaloneServiceConfig | null {
  const value = readJson(layout.serviceFile) as Partial<StandaloneServiceConfig> | null;
  if (
    !value ||
    value.version !== 1 ||
    typeof value.bun !== "string" ||
    typeof value.dataDir !== "string" ||
    !Array.isArray(value.args)
  ) {
    return null;
  }
  return {
    version: 1,
    dataDir: value.dataDir,
    bun: value.bun,
    bunVersion: typeof value.bunVersion === "string" ? value.bunVersion : "",
    args: value.args.filter((arg): arg is string => typeof arg === "string"),
    ...(typeof value.rollbackTarget?.version === "string" &&
    Array.isArray(value.rollbackTarget.args)
      ? {
          rollbackTarget: {
            version: value.rollbackTarget.version,
            ...(typeof value.rollbackTarget.bun === "string" &&
            typeof value.rollbackTarget.bunVersion === "string"
              ? { bun: value.rollbackTarget.bun, bunVersion: value.rollbackTarget.bunVersion }
              : {}),
            args: value.rollbackTarget.args.filter((arg): arg is string => typeof arg === "string"),
          },
        }
      : {}),
    ...(typeof value.installGeneration === "string"
      ? { installGeneration: value.installGeneration }
      : {}),
    installedAt: typeof value.installedAt === "string" ? value.installedAt : "",
  };
}

/**
 * The `rollbackTarget` for an install of `version` over a service whose current
 * release is `before`, read before the links move. A reinstall of the running
 * version keeps `previous`, so it keeps that release's arguments too, unless
 * they were this version's own, which the new arguments now replace.
 */
export function nextRollbackTarget(
  layout: StandaloneLayout,
  config: StandaloneServiceConfig | null,
  before: string | null,
  version: string,
): StandaloneServiceConfig["rollbackTarget"] {
  if (!config || !before) return undefined;
  const target = config.rollbackTarget;
  if (before === version) return target?.version === version ? undefined : target;
  return {
    version: before,
    bun: config.bun,
    bunVersion: config.bunVersion,
    args: effectiveServiceArguments(config, before, linkedVersion(layout.previous)),
  };
}

/** Keep in sync with the standalone launcher's readService rule. */
export function effectiveServiceArguments(
  config: StandaloneServiceConfig | null,
  current: string | null,
  previous: string | null,
): string[] {
  const target = config?.rollbackTarget;
  return target && target.version === current && previous === current
    ? target.args
    : (config?.args ?? []);
}

export async function writeServiceConfig(
  layout: StandaloneLayout,
  config: StandaloneServiceConfig,
): Promise<void> {
  await mkdir(layout.root, { recursive: true });
  await writeAtomically(layout.serviceFile, `${JSON.stringify(config, null, 2)}\n`);
}

export function readLauncherState(layout: StandaloneLayout): LauncherState {
  const value = readJson(layout.stateFile) as Partial<LauncherState> | null;
  const rollback = value?.rollback;
  const bootFailure = value?.bootFailure;
  return {
    version: 1,
    ...(typeof value?.installGeneration === "string"
      ? { installGeneration: value.installGeneration }
      : {}),
    lastReadyVersion: typeof value?.lastReadyVersion === "string" ? value.lastReadyVersion : null,
    bootAttempts:
      value?.bootAttempts && typeof value.bootAttempts === "object" ? value.bootAttempts : {},
    rollback:
      rollback &&
      typeof rollback.failedVersion === "string" &&
      typeof rollback.restoredVersion === "string" &&
      typeof rollback.at === "string"
        ? rollback
        : null,
    bootFailure:
      bootFailure &&
      typeof bootFailure.version === "string" &&
      typeof bootFailure.exits === "number" &&
      typeof bootFailure.at === "string"
        ? bootFailure
        : null,
  };
}

/**
 * Whether the launcher has given up on `version` since `sinceMs`. It has when
 * it rolled that release back, or when the release has used up its boots and
 * no rollback is coming: the launcher only rolls back a release that never
 * reached readiness, to a different one. Otherwise, with its boots used up, the
 * rollback record is a retry delay away and says more, so this waits for it.
 */
export function readStartupFailure(
  layout: StandaloneLayout,
  version: string,
  sinceMs: number,
  installGeneration?: string,
): StandaloneStartupFailure | null {
  const state = readLauncherState(layout);
  const rollback = state.rollback;
  if (
    rollback?.failedVersion === version &&
    (installGeneration === undefined || rollback.installGeneration === installGeneration) &&
    Date.parse(rollback.at) >= sinceMs
  ) {
    return { restoredVersion: rollback.restoredVersion };
  }
  const failure = state.bootFailure;
  if (
    failure?.version !== version ||
    (installGeneration !== undefined && failure.installGeneration !== installGeneration) ||
    failure.exits < STANDALONE_MAX_BOOT_ATTEMPTS ||
    Date.parse(failure.at) < sinceMs
  ) {
    return null;
  }
  const previous = linkedVersion(layout.previous);
  const rollbackComing = previous && previous !== version && state.lastReadyVersion !== version;
  return rollbackComing ? null : { restoredVersion: null };
}

async function writeAtomically(file: string, contents: string): Promise<void> {
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, file);
}

async function syncPath(target: string): Promise<void> {
  const handle = await open(target, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Records, on disk before this returns, that a backend is about to publish
 * readiness for `dataDir`. The instance descriptor cannot say so afterwards,
 * because a backend removes it when it stops. The launcher never replaces the
 * databases once this is newer than its baseline. Whoever started the backend
 * does not matter, so every backend calls it; without a service directory
 * there is no launcher to tell.
 */
export async function recordBackendServed(dataDir: string, version: string): Promise<void> {
  const layout = standaloneLayout(dataDir);
  if (!existsSync(layout.root)) return;
  const temporary = `${layout.servedMarker}.${process.pid}.tmp`;
  await writeFile(
    temporary,
    `${JSON.stringify({ version, pid: process.pid, at: new Date().toISOString() })}\n`,
    { mode: 0o600 },
  );
  await syncPath(temporary);
  await rename(temporary, layout.servedMarker);
  await syncPath(layout.root);
}

/**
 * Tells the service launcher that this process is upgrading a database, or with
 * null that it has finished. A file, because the launcher does not read the
 * backend's output, and synchronous, because a migration holds the event loop.
 */
export function recordDatabaseUpgrade(
  layout: StandaloneLayout,
  progress: DatabaseUpgradeProgress | null,
): void {
  if (!progress) {
    rmSync(layout.upgradeMarker, { force: true });
    return;
  }
  const { completed, total } = progress;
  const temporary = `${layout.upgradeMarker}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ pid: process.pid, completed, total })}\n`, {
    mode: 0o600,
  });
  renameSync(temporary, layout.upgradeMarker);
}

/** The database upgrade the service's backend is running, or null. */
export function readDatabaseUpgrade(layout: StandaloneLayout): DatabaseUpgradeProgress | null {
  const value = readJson(layout.upgradeMarker);
  const progress = parseDatabaseUpgradeProgress(value);
  const pid = (value as { pid?: unknown } | null)?.pid;
  if (!progress || !Number.isSafeInteger(pid) || (pid as number) <= 0) return null;
  try {
    // Left behind by a backend that was killed.
    process.kill(pid as number, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return null;
  }
  return progress;
}

/** The version a release link points at, or null. */
export function linkedVersion(link: string): string | null {
  try {
    return path.basename(readlinkSync(link));
  } catch {
    return null;
  }
}

export function releaseDirectory(layout: StandaloneLayout, version: string): string {
  return path.join(layout.releases, version);
}

export function releasePackageRoot(releaseDir: string): string {
  return path.join(releaseDir, "node_modules", STANDALONE_PACKAGE);
}

export function releaseEntry(releaseDir: string): string {
  return path.join(releasePackageRoot(releaseDir), "bin", "orkestrator.js");
}

export function releaseLauncher(releaseDir: string): string {
  return path.join(releasePackageRoot(releaseDir), "bin", "orkestrator-launcher.js");
}

/** `package.json` of an installed release, or null when it is incomplete. */
export function readReleaseManifest(
  releaseDir: string,
): { version: string; engines?: { bun?: string } } | null {
  const manifest = readJson(path.join(releasePackageRoot(releaseDir), "package.json")) as {
    version?: unknown;
    engines?: { bun?: unknown };
  } | null;
  if (!manifest || typeof manifest.version !== "string") return null;
  if (!existsSync(releaseEntry(releaseDir))) return null;
  return {
    version: manifest.version,
    ...(typeof manifest.engines?.bun === "string"
      ? { engines: { bun: manifest.engines.bun } }
      : {}),
  };
}

export type CommandRunner = (
  file: string,
  args: string[],
  options: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export const runFile: CommandRunner = (file, args, options) =>
  runCommand(file, args, {
    cwd: options.cwd,
    signal: options.signal,
    timeoutMs: options.timeoutMs,
    env: options.env ?? process.env,
    maxOutputBytes: 16 * 1024 * 1024,
  });

function installArguments(registry: string | undefined, ...flags: string[]): string[] {
  return ["install", ...flags, "--no-progress", ...(registry ? ["--registry", registry] : [])];
}

async function writeReleaseManifest(directory: string, version: string): Promise<void> {
  await writeFile(
    path.join(directory, "package.json"),
    `${JSON.stringify(
      {
        name: "orkestrator-release",
        private: true,
        dependencies: { [STANDALONE_PACKAGE]: version },
      },
      null,
      2,
    )}\n`,
  );
}

/** Largest `bun.lock` read to compare integrity hashes; a larger one is not reused. */
const MAX_COMPARED_LOCKFILE_BYTES = 32 * 1024 * 1024;

/**
 * Each package's resolution (`name@version`) and integrity hash in a text
 * `bun.lock`, or null when the file cannot be read or holds an entry this
 * comparison does not understand (a workspace, git or tarball dependency).
 */
async function lockfileIntegrities(file: string): Promise<Map<string, string> | null> {
  try {
    const text = await readFile(file, "utf8");
    if (text.length > MAX_COMPARED_LOCKFILE_BYTES) return null;
    const lock = Bun.JSONC.parse(text) as { packages?: Record<string, unknown> };
    if (typeof lock.packages !== "object" || lock.packages === null) return null;
    const integrities = new Map<string, string>();
    for (const entry of Object.values(lock.packages)) {
      if (!Array.isArray(entry) || entry.length !== 4) return null;
      const [resolution, , , integrity] = entry as unknown[];
      if (typeof resolution !== "string" || typeof integrity !== "string") return null;
      if (!integrity.startsWith("sha")) return null;
      const known = integrities.get(resolution);
      if (known !== undefined && known !== integrity) return null;
      integrities.set(resolution, integrity);
    }
    return integrities;
  } catch {
    return null;
  }
}

/**
 * Whether the fetch install's cache may serve the frozen install: both
 * lockfiles are readable and every resolution they share has one integrity
 * hash. A cached tarball was checked against the hash in the fetch's lockfile
 * when it was downloaded, so it is then the tarball the published lockfile
 * names. Anything else answers false, and the frozen install downloads (and
 * checks) everything itself.
 */
export async function lockfileCacheReusable(
  fetchedLockfile: string,
  publishedLockfile: string,
): Promise<boolean> {
  const [fetched, locked] = await Promise.all([
    lockfileIntegrities(fetchedLockfile),
    lockfileIntegrities(publishedLockfile),
  ]);
  if (!fetched || !locked) return false;
  for (const [resolution, integrity] of fetched) {
    const named = locked.get(resolution);
    if (named !== undefined && named !== integrity) return false;
  }
  return true;
}

/**
 * Installs `orkestrator@<version>` with the dependencies it was published with
 * into its own release directory. Bun checks each tarball against an integrity
 * hash: the registry's for the package, the release's lockfile for the rest.
 *
 * The lockfile travels inside the package, so it cannot be read, or name the
 * package's own hash, before the package is fetched. The first install exists
 * only to fetch it. It resolves dependencies afresh, so it runs no scripts and
 * everything but the package is discarded; a frozen install of the published
 * lockfile then supplies the dependencies.
 *
 * The first install starts from a fresh cache, so no host cache entry can
 * bypass an integrity check. Bun does not re-check a cached tarball against a
 * lockfile, so the frozen install reuses the first install's cache only when
 * every package both lockfiles resolve to the same version carries the same
 * integrity hash in each (`lockfileCacheReusable`): then every cached tarball
 * is one the published lockfile names, and the frozen install downloads only
 * what the first did not (network-bytes 1009). Otherwise it starts from a
 * fresh cache of its own, as before. A release published without that
 * lockfile (before {@link FIRST_LOCKED_RELEASE}) is refused.
 *
 * The directory appears only once the install verified, by one rename, and an
 * existing complete release is reused.
 */
export async function installRelease(
  layout: StandaloneLayout,
  version: string,
  options: {
    bun: string;
    run?: CommandRunner;
    registry?: string;
    signal?: AbortSignal;
    /** Select from the verified package before the frozen install, also on cache hits. */
    selectBun?: (releaseDir: string, range: string | undefined) => Promise<string>;
  },
): Promise<string> {
  options.signal?.throwIfAborted();
  const target = releaseDirectory(layout, version);
  const existing = readReleaseManifest(target);
  if (existing?.version === version) {
    await options.selectBun?.(target, existing.engines?.bun);
    return target;
  }
  const run = options.run ?? runFile;
  const timeoutMs = 20 * 60 * 1000;
  await mkdir(layout.releases, { recursive: true });
  // Unique per call: a cancelled install of this version can still be
  // unwinding (a Bun download has no abort point inside extraction) while a
  // retry starts, and its cleanup must not remove the retry's files.
  const staging = await mkdtemp(path.join(layout.releases, `.staging-${version}-`));
  let fetching: string | null = null;
  try {
    fetching = await mkdtemp(path.join(layout.releases, `.fetch-${version}-`));
    await writeReleaseManifest(fetching, version);
    await run(
      options.bun,
      installArguments(
        options.registry,
        // No `--production`: this root has no devDependencies, so it would
        // change nothing installed, but it stops bun writing the lockfile the
        // frozen install compares hashes against (`lockfileCacheReusable`).
        "--linker=hoisted",
        "--ignore-scripts",
        "--cache-dir",
        path.join(fetching, ".cache"),
      ),
      {
        cwd: fetching,
        timeoutMs,
        signal: options.signal,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: path.join(fetching, ".cache") },
      },
    );
    options.signal?.throwIfAborted();
    const published = readReleaseManifest(fetching);
    if (published?.version !== version) {
      throw new Error(`Installing ${STANDALONE_PACKAGE}@${version} produced no usable release`);
    }
    const fetched = releasePackageRoot(fetching);
    const runtime = path.join(fetched, RELEASE_RUNTIME_PATH);
    if (!existsSync(runtime)) {
      // Installing it would resolve its dependencies afresh, not as shipped.
      throw new Error(
        `${STANDALONE_PACKAGE}@${version} was published without its dependency lockfile (${RELEASE_RUNTIME_PATH}), so it cannot be installed with the dependencies it shipped. Install ${FIRST_LOCKED_RELEASE} or later.`,
      );
    }
    const bun = (await options.selectBun?.(fetching, published.engines?.bun)) ?? options.bun;
    options.signal?.throwIfAborted();
    // A runtime with no lockfile fails here: `--frozen-lockfile` only freezes
    // a lockfile that exists, and without one bun would resolve afresh.
    await copyFile(path.join(runtime, "package.json"), path.join(staging, "package.json"));
    await copyFile(path.join(runtime, "bun.lock"), path.join(staging, "bun.lock"));
    const cache = (await lockfileCacheReusable(
      path.join(fetching, "bun.lock"),
      path.join(staging, "bun.lock"),
    ))
      ? path.join(fetching, ".cache")
      : path.join(staging, ".cache");
    await run(
      bun,
      installArguments(
        options.registry,
        "--frozen-lockfile",
        "--cache-dir",
        cache,
        "--production",
        // Resolution from `node_modules/orkestrator` walks up to a flat tree.
        "--linker=hoisted",
        "--ignore-scripts",
      ),
      {
        cwd: staging,
        timeoutMs,
        signal: options.signal,
        env: { ...process.env, BUN_INSTALL_CACHE_DIR: cache },
      },
    );
    await rm(path.join(fetched, "node_modules"), { recursive: true, force: true });
    await mkdir(path.join(staging, "node_modules"), { recursive: true });
    await rename(fetched, path.join(staging, "node_modules", STANDALONE_PACKAGE));
    options.signal?.throwIfAborted();
    await rm(path.join(staging, ".cache"), { recursive: true, force: true });
    const manifest = readReleaseManifest(staging);
    if (manifest?.version !== version) {
      throw new Error(`Installing ${STANDALONE_PACKAGE}@${version} produced no usable release`);
    }
    await rm(target, { recursive: true, force: true });
    options.signal?.throwIfAborted();
    await rename(staging, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
    if (fetching) await rm(fetching, { recursive: true, force: true });
  }
  return target;
}

/** Points `link` at `target` by one rename. */
export async function pointLink(link: string, target: string): Promise<void> {
  const temporary = `${link}.${process.pid}.${Date.now()}.tmp`;
  await rm(temporary, { force: true });
  await symlink(target, temporary);
  await rename(temporary, link);
}

/**
 * Makes `version` current and remembers what was current as `previous`, so
 * the launcher can fall back. Each link moves by one rename.
 *
 * With `config`, the new service configuration is published after the
 * fallback link and before the current link. A crash in between leaves
 * current === previous, the launcher's rollback case. An error that returns
 * here instead undoes what was published, so the backend that keeps serving,
 * and an ordinary reboot, still see the release that is current with the
 * runtime it ran with.
 */
export async function activateRelease(
  layout: StandaloneLayout,
  version: string,
  config?: StandaloneServiceConfig,
): Promise<void> {
  const target = releaseDirectory(layout, version);
  const before = linkedVersion(layout.current);
  const priorPrevious = await readlink(layout.previous).catch(() => null);
  const priorConfig = config ? await readText(layout.serviceFile) : null;
  let movedPrevious = false;
  let wroteConfig = false;
  try {
    if (before && before !== version) {
      await pointLink(layout.previous, releaseDirectory(layout, before));
      movedPrevious = true;
    }
    if (config) {
      await writeServiceConfig(layout, config);
      wroteConfig = true;
    }
    await pointLink(layout.current, target);
  } catch (error) {
    // Configuration first: restoring it alone already keeps the running
    // release on its own runtime if the link cannot be restored.
    if (wroteConfig) {
      await (
        priorConfig === null
          ? rm(layout.serviceFile, { force: true })
          : writeAtomically(layout.serviceFile, priorConfig)
      ).catch(() => undefined);
    }
    if (movedPrevious) {
      await (
        priorPrevious === null
          ? rm(layout.previous, { force: true })
          : pointLink(layout.previous, priorPrevious)
      ).catch(() => undefined);
    }
    throw error;
  }
}

/** Removes the restart marker of an activation that did not happen. */
export async function withdrawRestart(layout: StandaloneLayout): Promise<void> {
  await rm(layout.restartMarker, { force: true });
}

const ACTIVATION_LOCK_WAIT_MS = 30_000;

/**
 * Drops an activation lock whose holder died in another container. The caller
 * must be the only process that can use this data directory.
 */
export function clearAbandonedActivationLock(layout: StandaloneLayout): void {
  clearAbandonedProcessOwnerLock(layout.root, "activation");
}

/**
 * Runs `activate` while holding the data directory's activation lock, which
 * `service install` and the self-updater both take around reading the service
 * configuration and publishing the launcher, links and configuration. Without
 * it, an update prepared before an operator's reinstall could publish its
 * stale configuration over the newer install. The lock belongs to a live
 * process only: a crashed holder's lock is reclaimed, never expired by age.
 */
export async function withActivationLock<T>(
  layout: StandaloneLayout,
  activate: () => Promise<T>,
  options: { waitMs?: number; pollMs?: number } = {},
): Promise<T> {
  await mkdir(layout.root, { recursive: true });
  const acquire = createProcessOwnerLock(layout.root, "activation");
  const deadline = Date.now() + (options.waitMs ?? ACTIVATION_LOCK_WAIT_MS);
  let release = acquire();
  while (!release) {
    if (Date.now() >= deadline) {
      throw new Error(
        "Another service install or update is activating a release in this data directory. Try again when it finishes.",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 50));
    release = acquire();
  }
  try {
    return await activate();
  } finally {
    release();
  }
}

/** Copies the release's launcher into place; the service runs that stable copy. */
export async function installLauncher(layout: StandaloneLayout, releaseDir: string): Promise<void> {
  await mkdir(layout.root, { recursive: true });
  const temporary = `${layout.launcher}.${process.pid}.tmp`;
  await copyFile(releaseLauncher(releaseDir), temporary);
  await rename(temporary, layout.launcher);
}

export async function requestRestart(layout: StandaloneLayout): Promise<void> {
  await writeFile(layout.restartMarker, `${new Date().toISOString()}\n`);
}

/**
 * Whether `version` satisfies an `engines` range. Only the forms this package
 * publishes are understood (`>=x.y.z`, `x.y.z`); anything else is accepted.
 */
export function satisfiesBunRange(range: string | undefined, version: string): boolean {
  if (!range) return true;
  const parse = (text: string) => text.split(".").map((part) => Number.parseInt(part, 10));
  const compare = (left: number[], right: number[]) => {
    for (let index = 0; index < 3; index += 1) {
      const difference = (left[index] ?? 0) - (right[index] ?? 0);
      if (difference !== 0) return difference;
    }
    return 0;
  };
  const trimmed = range.trim();
  const minimum = /^>=\s*(\d+\.\d+\.\d+)$/.exec(trimmed);
  if (minimum) return compare(parse(version), parse(minimum[1]!)) >= 0;
  if (/^\d+\.\d+\.\d+$/.test(trimmed)) return compare(parse(version), parse(trimmed)) === 0;
  return true;
}

/** `a` is a newer release than `b` (numeric `x.y.z`, prereleases older). */
export function isNewerVersion(a: string, b: string): boolean {
  const split = (text: string) => {
    const [core = "", pre] = text.split("-", 2);
    return { core: core.split(".").map((part) => Number.parseInt(part, 10) || 0), pre };
  };
  const left = split(a);
  const right = split(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  if (left.pre === right.pre) return false;
  if (!left.pre) return true;
  if (!right.pre) return false;
  return left.pre.localeCompare(right.pre, undefined, { numeric: true }) > 0;
}

export async function readText(file: string): Promise<string | null> {
  return readFile(file, "utf8").catch(() => null);
}
