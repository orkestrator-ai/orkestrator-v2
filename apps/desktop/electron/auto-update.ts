import { existsSync } from "node:fs";
import path from "node:path";
import {
  HOST_UPDATE_CHANNEL_TAGS,
  hostUpdateChannelOfVersion,
  type HostUpdateChannel,
} from "@orkestrator/protocol/host-maintenance";
import {
  macInstallAdvice,
  macInstallFailureMessage,
  type MacUpdateInstall,
} from "./mac-update-install.js";
import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from "electron";
import {
  createLogger,
  formatLogError,
  type Logger,
  type LogEventOf,
} from "@orkestrator/protocol/logger";

/** First check shortly after launch, so it never competes with startup work. */
const INITIAL_CHECK_DELAY_MS = 30_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Opt-out for managed installs and for debugging the updater itself. */
export const DISABLE_AUTO_UPDATE_ENV = "ORKESTRATOR_DISABLE_AUTO_UPDATE";

export type UpdateCheckResult = {
  isUpdateAvailable?: boolean;
  updateInfo?: { version: string };
  downloadPromise?: Promise<string[]> | null;
};

/** What one check found, reported whether or not anyone asked for it. */
export type UpdateCheckReport = {
  channel?: HostUpdateChannel;
  latestVersion: string | null;
  updateAvailable: boolean | null;
  checkedAt: string;
  error: string | null;
};

/** Outcome of staging an update for a remote request. */
export type StagedUpdate = { status: "staged"; version: string } | { status: "up-to-date" };

class UpdateDownloadError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** The slice of `electron-updater`'s `AppUpdater` this module drives. */
export type UpdaterLike = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  channel: string | null;
  on(event: "update-downloaded", listener: (info: { version: string }) => void): unknown;
  on(event: "download-progress", listener: (info: { percent: number }) => void): unknown;
  on(event: "error", listener: (error: Error, detail?: string) => void): unknown;
  checkForUpdates(): Promise<UpdateCheckResult | null>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
};

export type AutoUpdateEnvironment = {
  isPackaged: boolean;
  runtimeFlavor: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  /** Directory holding the `app-update.yml` that electron-builder embeds. */
  resourcesPath: string;
  fileExists?: (filePath: string) => boolean;
  /** Installed by a package manager, which then also updates it. */
  packageManaged?: boolean;
};

/**
 * Whether this process is an installation that can update itself.
 *
 * `app-update.yml` is only embedded by release builds (the `publish` target
 * lives in `electron-builder.release.config.ts`), so its presence excludes dev
 * runs, agent-test profiles and the ad-hoc signed `package:mac` install, whose
 * signature could never satisfy an update signed with the Developer ID.
 * On Linux only the AppImage can replace itself without elevation; a pacman
 * install is updated by the package manager, also when another program's
 * `APPIMAGE` reached its environment. It can still restart itself
 * (`pacman-install.ts`).
 */
export function isAutoUpdateSupported(environment: AutoUpdateEnvironment): boolean {
  if (environment.env[DISABLE_AUTO_UPDATE_ENV] === "1") return false;
  if (!environment.isPackaged || environment.runtimeFlavor !== "production") return false;
  if (environment.packageManaged) return false;
  if (environment.platform === "linux" && !environment.env.APPIMAGE) return false;
  const fileExists = environment.fileExists ?? existsSync;
  return fileExists(path.join(environment.resourcesPath, "app-update.yml"));
}

export type AutoUpdateController = {
  /** Begin the launch check and the periodic checks. */
  start(): void;
  /** Menu-driven check that reports its outcome to the user. */
  checkNow(): Promise<void>;
  /** A check nobody watches: no dialogs, and failures are only reported. */
  checkSilently(): Promise<void>;
  /**
   * Checks, downloads and stages an update for a remote request, without the
   * Restart Now / Later prompt: the remote flow shows its own countdown.
   */
  stageForRemote(onProgress?: (percent: number) => void): Promise<StagedUpdate>;
  /** Quits and installs `version` if it is the staged update; false otherwise. */
  installStaged(version: string): Promise<boolean>;
  /**
   * Quits into the update that is already downloaded, for a restart that did
   * not ask for one: quitting installs it anyway, and only the installer knows
   * when the new app may open. False when there is none.
   */
  restartIntoStaged(): Promise<boolean>;
  /** Release the staged version after a remote job ends. */
  releaseRemoteStage(): void;
  /** Tells the user when the last macOS install failed, and offers to try again. */
  reportFailedInstall(): Promise<void>;
  /**
   * Follows `channel` from the next check. An update already downloaded from
   * the previous channel still installs on quit.
   */
  setChannel(channel: HostUpdateChannel): void;
  stop(): void;
};

export type AutoUpdateOptions = {
  updater: UpdaterLike;
  productName: string;
  currentVersion: string;
  getWindow(): BrowserWindow | null;
  showMessageBox(
    window: BrowserWindow | null,
    options: MessageBoxOptions,
  ): Promise<MessageBoxReturnValue>;
  log?: Pick<Logger<LogEventOf<"updater">>, "info" | "warn" | "error">;
  /** Called after every check, background ones included. */
  onCheckResult?(report: UpdateCheckReport): void;
  /** Linux installs the image first and restarts it through the desktop quit lifecycle. */
  installAppImage?(): boolean;
  /** macOS: the separate installer that works after the app has quit. */
  macInstall?: Pick<
    MacUpdateInstall,
    "isInstalling" | "recordDownloaded" | "findFailure" | "settleFailure"
  >;
};

function isTransientCheckFailure(error: Error, detail?: string): boolean {
  // AppUpdater adds this context in checkForUpdates. Other error events can
  // arrive during a check too, including late native staging errors.
  if (!detail?.startsWith("Cannot check for updates: ")) return false;
  const { code, statusCode } = error as Error & { code?: unknown; statusCode?: unknown };
  return (
    (typeof statusCode === "number" && statusCode >= 500 && statusCode < 600) ||
    (typeof code === "string" &&
      /^(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT)$/.test(code)) ||
    /^net::ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|NAME_NOT_RESOLVED|TIMED_OUT|CONNECTION_(?:CLOSED|RESET|REFUSED|TIMED_OUT))$/.test(
      error.message,
    )
  );
}

/**
 * Drives electron-updater with a restart prompt in place of a forced restart.
 *
 * Windows may be running agent sessions, so a downloaded update is never
 * applied behind the user's back: they pick "Restart" or "Later", and "Later"
 * installs on the next quit (`autoInstallOnAppQuit`).
 */
export function createAutoUpdateController(options: AutoUpdateOptions): AutoUpdateController {
  const { updater, productName, currentVersion, getWindow, showMessageBox } = options;
  const log = options.log ?? createLogger("updater");
  let downloadedVersion: string | null = null;
  let promptedVersion: string | null = null;
  let manualCheck = false;
  let checkInFlight: Promise<UpdateCheckResult | null> | null = null;
  let readinessRevision = 0;
  let channelGeneration = 0;
  let inFlightGeneration = 0;
  let initialTimer: NodeJS.Timeout | null = null;
  let intervalTimer: NodeJS.Timeout | null = null;
  // While a remote request stages an update, its countdown replaces the prompt.
  let remoteStaging = 0;
  let remoteReserved = false;
  let progressListener: ((percent: number) => void) | null = null;
  let failureNotice: AbortController | null = null;

  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  let channel: HostUpdateChannel | null = null;

  /**
   * electron-updater's GitHub provider reads `/releases/latest` unless
   * prereleases are allowed; with them, the `beta` channel takes the newest
   * stable or beta release and `alpha` the newest of any. Stable names
   * `latest` because a channel, once set, cannot be cleared.
   */
  function applyChannel(next: HostUpdateChannel): void {
    if (channel === next) return;
    channel = next;
    channelGeneration += 1;
    // Do not mutate a provider while its previous check/download is using it.
    if (!checkInFlight) configureChannel(next);
  }

  function configureChannel(next: HostUpdateChannel): void {
    updater.channel = HOST_UPDATE_CHANNEL_TAGS[next];
    updater.allowPrerelease = next !== "stable";
    // Setting a channel allows downgrades. Moving to a more stable channel
    // must wait for that channel to overtake this version instead.
    updater.allowDowngrade = false;
  }
  // The Local backend's record replaces this once its executor reads it.
  applyChannel(hostUpdateChannelOfVersion(currentVersion) ?? "stable");

  async function promptToRestart(version: string): Promise<void> {
    if (promptedVersion === version) return;
    promptedVersion = version;
    const revision = readinessRevision;
    const result = await showMessageBox(getWindow(), {
      type: "info",
      buttons: ["Restart Now", "Later"],
      defaultId: 0,
      cancelId: 1,
      message: `${productName} ${version} is ready to install`,
      detail:
        "Restart to finish updating. Choose Later to install it the next time you quit — " +
        "running agent sessions are not interrupted until then." +
        (options.macInstall
          ? `\n\n${macInstallAdvice(productName)} After Restart Now it opens by itself.`
          : ""),
    });
    if (result.response === 0 && downloadedVersion === version && revision === readinessRevision) {
      if (options.installAppImage) {
        if (!options.installAppImage()) throw new Error("Could not install the AppImage update");
      } else {
        updater.quitAndInstall();
      }
    }
  }

  updater.on("download-progress", (info) => {
    progressListener?.(info.percent);
  });

  updater.on("update-downloaded", (info) => {
    downloadedVersion = info.version;
    log.info("downloaded", { version: info.version });
    options.macInstall?.recordDownloaded(info.version);
    if (!checkInFlight) offerRestart(info.version);
  });
  function offerRestart(version: string): void {
    if (remoteStaging > 0) return;
    void promptToRestart(version).catch((error: unknown) =>
      log.warn("restart-prompt.failed", { error: formatLogError(error) }),
    );
  }

  function invalidateReadiness(): void {
    downloadedVersion = null;
    promptedVersion = null;
    readinessRevision += 1;
  }

  updater.on("error", (error, detail) => {
    // MacUpdater emits update-downloaded for its ZIP before native staging.
    // A later native error must also invalidate an already-open restart dialog.
    invalidateReadiness();
    const fields = { error: formatLogError(error) };
    if (isTransientCheckFailure(error, detail)) log.warn("update.failed", fields);
    else log.error("update.failed", fields);
  });

  function reportCheck(report: Omit<UpdateCheckReport, "checkedAt">): void {
    try {
      options.onCheckResult?.({
        ...report,
        channel: channel!,
        checkedAt: new Date().toISOString(),
      });
    } catch (error) {
      log.warn("check-report.failed", { error: formatLogError(error) });
    }
  }

  async function performCheck(generation: number): Promise<UpdateCheckResult | null> {
    let result: UpdateCheckResult | null;
    try {
      // Preparing an update deletes the copy a running installer is reading.
      if (options.macInstall?.isInstalling())
        throw new Error("An update is still being installed. Try again in a few minutes.");
      result = await updater.checkForUpdates();
    } catch (error) {
      log.warn("check.failed", { error: formatLogError(error) });
      if (generation === channelGeneration)
        reportCheck({
          latestVersion: null,
          updateAvailable: null,
          error: error instanceof Error ? error.message : String(error),
        });
      throw error;
    }
    if (generation === channelGeneration)
      reportCheck({
        latestVersion: result?.updateInfo?.version ?? null,
        updateAvailable: result?.isUpdateAvailable ?? false,
        error: null,
      });
    // Observe the separate promise immediately, even for background checks.
    // The error event alone does not consume a rejected download promise.
    try {
      await result?.downloadPromise;
    } catch (error) {
      invalidateReadiness();
      log.warn("download.failed", { error: formatLogError(error) });
      throw new UpdateDownloadError(error);
    }
    if (generation === channelGeneration && downloadedVersion) offerRestart(downloadedVersion);
    return result;
  }

  async function check(): Promise<UpdateCheckResult | null> {
    // Serialize downloads, but never answer a channel switch with an old check.
    // Even old failures must finish before configuring and querying the new feed.
    while (true) {
      if (remoteReserved && !checkInFlight) return null;
      if (!checkInFlight) {
        configureChannel(channel!);
        inFlightGeneration = channelGeneration;
        checkInFlight = performCheck(inFlightGeneration).finally(() => {
          checkInFlight = null;
        });
      }
      const generation = inFlightGeneration;
      try {
        const result = await checkInFlight;
        if (generation === channelGeneration) return result;
      } catch (error) {
        if (generation === channelGeneration) throw error;
      }
    }
  }

  async function checkNow(): Promise<void> {
    if (manualCheck || remoteReserved) return;
    manualCheck = true;
    try {
      if (downloadedVersion && !checkInFlight) {
        promptedVersion = null;
        await promptToRestart(downloadedVersion);
        return;
      }
      const result = await check();
      if (!result?.isUpdateAvailable) {
        await showMessageBox(getWindow(), {
          type: "info",
          message: `${productName} is up to date`,
          detail: `Version ${currentVersion} is the latest version.`,
        });
      }
    } catch (error) {
      await showMessageBox(getWindow(), {
        type: "error",
        message:
          error instanceof UpdateDownloadError
            ? "Could not download or prepare the update"
            : "Could not check for updates",
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      manualCheck = false;
    }
  }

  async function installStaged(version: string): Promise<boolean> {
    if (downloadedVersion !== version || checkInFlight) return false;
    if (options.installAppImage) return options.installAppImage();
    // Nobody may be at this computer: relaunch after installing.
    updater.quitAndInstall(true, true);
    return true;
  }

  return {
    start(): void {
      if (initialTimer || intervalTimer) return;
      const backgroundCheck = (): void => {
        void check().catch(() => undefined);
      };
      initialTimer = setTimeout(backgroundCheck, INITIAL_CHECK_DELAY_MS);
      intervalTimer = setInterval(backgroundCheck, CHECK_INTERVAL_MS);
      // Neither timer may keep the process alive after the last window closes.
      initialTimer.unref();
      intervalTimer.unref();
    },
    async checkSilently(): Promise<void> {
      await check().catch(() => undefined);
    },
    async stageForRemote(onProgress?: (percent: number) => void): Promise<StagedUpdate> {
      remoteStaging += 1;
      // Nobody may be here to close it, and the restart countdown needs its place.
      failureNotice?.abort();
      if (onProgress) progressListener = onProgress;
      try {
        const result = !downloadedVersion || checkInFlight ? await check() : null;
        if (downloadedVersion) {
          // The remote countdown is this version's prompt; do not ask again.
          promptedVersion = downloadedVersion;
          remoteReserved = true;
          return { status: "staged", version: downloadedVersion };
        }
        if (result?.isUpdateAvailable) {
          throw new Error("The update downloaded but was not staged for installation");
        }
        return { status: "up-to-date" };
      } finally {
        remoteStaging -= 1;
        if (progressListener === onProgress) progressListener = null;
      }
    },
    releaseRemoteStage(): void {
      remoteReserved = false;
    },
    setChannel(next: HostUpdateChannel): void {
      if (channel !== next) log.info("channel.following", { channel: next });
      applyChannel(next);
    },
    installStaged,
    restartIntoStaged: async () =>
      downloadedVersion !== null && (await installStaged(downloadedVersion)),
    stop(): void {
      if (initialTimer) clearTimeout(initialTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      initialTimer = null;
      intervalTimer = null;
    },
    checkNow,
    async reportFailedInstall(): Promise<void> {
      try {
        const failure = options.macInstall?.findFailure();
        if (!failure || remoteStaging > 0) return;
        const notice = (failureNotice = new AbortController());
        const { response } = await showMessageBox(getWindow(), {
          type: "warning",
          buttons: ["Try Again", "Later"],
          defaultId: 0,
          cancelId: 1,
          ...macInstallFailureMessage(failure, productName),
          signal: notice.signal,
        });
        // Closed for a remote update, not answered: the next start says it again
        // unless a newer update has been prepared by then.
        if (notice.signal.aborted) return;
        options.macInstall?.settleFailure();
        if (response !== 0) return;
      } catch (error) {
        log.warn("install.prompt-failed", { error: formatLogError(error) });
        return;
      } finally {
        failureNotice = null;
      }
      // The periodic check may have prepared it already and be asking to restart.
      if (downloadedVersion && promptedVersion === downloadedVersion) return;
      // Nobody awaits this call, and the check's own error message can fail too.
      await checkNow().catch((error: unknown) =>
        log.warn("install.prompt-failed", { error: formatLogError(error) }),
      );
    },
  };
}
