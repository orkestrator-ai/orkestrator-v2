import { execFileSync } from "node:child_process";
import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  createLogger,
  formatLogError,
  type Logger,
  type LogEventOf,
} from "@orkestrator/protocol/logger";
import type { MacInstallFailureReason } from "@orkestrator/protocol/mac-install-failure";
import { lastMadeAttempt, parseMacInstallLog } from "./mac-install-log.js";
import { showMacInstallNotice, type MacInstallNotice } from "./mac-install-notice.js";

/**
 * Keeps this app out of the way of its own installer on macOS.
 *
 * Squirrel.Mac stages an update and hands it to ShipIt, which waits for the app
 * to quit, copies the staged app (seconds to many minutes) and swaps it in. An
 * app opened meanwhile breaks that twice: ShipIt refuses to replace a running
 * app, and the new process's first native update check deletes every staged
 * copy, the one ShipIt is reading included, and replaces the ShipIt job.
 *
 * So a launch that finds ShipIt installing says so and leaves at once
 * (`yieldToInstall`). ShipIt must be a live process that wrote to its log
 * recently; an installer that crashed, stopped or hangs never holds the app back.
 */

/** Remembers the update about to be installed, so the next start can tell what became of it. */
export const MAC_INSTALL_RECORD_FILE = "mac-update-install.json";
/** An installer that has logged nothing for this long is hung. The longest silence seen was 13 minutes, on a badly overloaded Mac. */
export const MAC_INSTALL_STALE_MS = 30 * 60 * 1000;
/** How long a launch waits for a ShipIt that is just noticing the app has quit. */
const BEGIN_WAIT_MS = 1_500;
const BEGIN_POLL_MS = 100;
const LOG_TAIL_BYTES = 256 * 1024;
const LOG_FILE = /^ShipIt_stderr\.log(?:\.\d{1,3})?$/;

export type MacInstallFailure = {
  fromVersion: string;
  toVersion: string;
  reason: MacInstallFailureReason;
};

type InstallRecord = {
  fromVersion: string;
  toVersion: string;
  /** Size of each installer log when the update was staged; what follows is about it. */
  logSizes: Record<string, number>;
};

export type MacUpdateInstall = {
  /** True when an installer is replacing the app right now. */
  isInstalling(): boolean;
  /**
   * For the very start of a launch. When an install is under way, tells the
   * user, arranges for the app to open afterwards and returns true: the caller
   * must exit at once.
   */
  yieldToInstall(): boolean;
  /** Call for each update handed to the installer. */
  recordStaged(version: string): void;
  /** Call once the app is certain to quit: says so if an update installs now. */
  announceQuit(): void;
  /** The user is logging out or shutting down: `announceQuit` then says nothing. */
  stayQuiet(): void;
  /** What became of the last recorded update, if it failed. Reports each failure once. */
  takeFailure(): MacInstallFailure | null;
};

export type MacUpdateInstallOptions = {
  bundleIdentifier: string;
  productName: string;
  currentVersion: string;
  dataDir: string;
  /** `~/Library/Caches`, where Squirrel.Mac keeps its files. */
  cachesDir: string;
  tempDir: string;
  appPath: string;
  executablePath: string;
  now?: () => number;
  sleep?: (ms: number) => void;
  /** `ps` output for one process: its state and command line, or "" when it is gone. */
  describeProcess?: (pid: number) => string;
  showNotice?: (notice: MacInstallNotice, onError: (error: Error) => void) => void;
  log?: Pick<Logger<LogEventOf<"updater">>, "info" | "warn" | "error">;
};

function describeProcess(pid: number): string {
  try {
    return execFileSync("/bin/ps", ["-ww", "-o", "stat=,command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/** The app bundle's identifier, which names Squirrel.Mac's files and job. */
export function readBundleIdentifier(resourcesPath: string): string | null {
  try {
    const plist = readFileSync(path.join(resourcesPath, "..", "Info.plist"), "utf8");
    return (
      /<key>CFBundleIdentifier<\/key>\s*<string>([A-Za-z0-9.-]{1,200})<\/string>/.exec(
        plist,
      )?.[1] ?? null
    );
  } catch {
    return null;
  }
}

export function createMacUpdateInstall(options: MacUpdateInstallOptions): MacUpdateInstall {
  const { productName, currentVersion } = options;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const describe = options.describeProcess ?? describeProcess;
  const showNotice = options.showNotice ?? showMacInstallNotice;
  const log = options.log ?? createLogger("updater");
  const label = `${options.bundleIdentifier}.ShipIt`;
  const cacheDir = path.join(options.cachesDir, label);
  const recordPath = path.join(options.dataDir, MAC_INSTALL_RECORD_FILE);

  /** Every installer log; Squirrel.Mac numbers a new one when it cannot write the old. */
  function logFiles(): { name: string; size: number; modifiedAt: number }[] {
    try {
      return readdirSync(cacheDir)
        .filter((name) => LOG_FILE.test(name))
        .map((name) => {
          const { size, mtimeMs } = statSync(path.join(cacheDir, name));
          return { name, size, modifiedAt: mtimeMs };
        })
        .sort((left, right) => right.modifiedAt - left.modifiedAt);
    } catch {
      return [];
    }
  }

  /** The newest log's attempts, from `sizes` on when given. */
  function readAttempts(sizes?: Record<string, number>) {
    const file = logFiles()[0];
    if (!file) return null;
    let text = "";
    try {
      const descriptor = openSync(path.join(cacheDir, file.name), "r");
      try {
        const { size } = fstatSync(descriptor);
        const known = sizes?.[file.name] ?? 0;
        // A shorter file is a new one.
        const from = Math.max(known <= size ? known : 0, size - LOG_TAIL_BYTES);
        const buffer = Buffer.alloc(size - from);
        text = buffer.toString("utf8", 0, readSync(descriptor, buffer, 0, buffer.length, from));
      } finally {
        closeSync(descriptor);
      }
    } catch {
      return null;
    }
    return { attempts: parseMacInstallLog(text), modifiedAt: file.modifiedAt };
  }

  /** Whether `pid` is still this app's installer, and not stopped or a zombie. */
  function isInstallerAlive(pid: number): boolean {
    const process = describe(pid);
    return /^[^TZ\s]\S*\s/.test(process) && process.includes(`/ShipIt ${label} `);
  }

  function installerPhase(): "none" | "waiting" | "installing" {
    const read = readAttempts();
    const attempt = read?.attempts.at(-1);
    if (!read || !attempt) return "none";
    if (attempt.phase !== "waiting" && attempt.phase !== "installing") return "none";
    if (!isInstallerAlive(attempt.pid)) return "none";
    if (attempt.phase === "waiting") return "waiting";
    return Math.abs(now() - read.modifiedAt) < MAC_INSTALL_STALE_MS ? "installing" : "none";
  }

  function readRecord(): InstallRecord | null {
    try {
      const value = JSON.parse(readFileSync(recordPath, "utf8")) as Partial<InstallRecord> | null;
      if (
        typeof value?.fromVersion !== "string" ||
        typeof value.toVersion !== "string" ||
        typeof value.logSizes !== "object" ||
        value.logSizes === null
      )
        return null;
      return value as InstallRecord;
    } catch {
      return null;
    }
  }

  function writeRecord(fromVersion: string, toVersion: string): void {
    const logSizes = Object.fromEntries(logFiles().map(({ name, size }) => [name, size]));
    try {
      const record: InstallRecord = { fromVersion, toVersion, logSizes };
      writeFileSync(recordPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch (error) {
      log.warn("install.record-failed", { error: formatLogError(error) });
    }
  }

  function notify(message: string, reopen: boolean): void {
    const onError = (error: Error) =>
      log.warn("install.notice-failed", { error: formatLogError(error) });
    try {
      showNotice(
        {
          label,
          logPath: path.join(cacheDir, logFiles()[0]?.name ?? "ShipIt_stderr.log"),
          appPath: options.appPath,
          executablePath: options.executablePath,
          slotPath: path.join(options.tempDir, `${label}.notice`),
          title: productName,
          message,
          reopen,
          limitMs: MAC_INSTALL_STALE_MS,
        },
        onError,
      );
    } catch (error) {
      onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** Whether ShipIt was asked to start the app itself (Restart Now and remote updates). */
  function launchesAfterInstall(): boolean {
    try {
      const request = JSON.parse(
        readFileSync(path.join(cacheDir, "ShipItState.plist"), "utf8"),
      ) as {
        launchAfterInstallation?: unknown;
      } | null;
      return request?.launchAfterInstallation === true;
    } catch {
      return false;
    }
  }

  let announced = false;
  return {
    isInstalling: () => installerPhase() === "installing",
    yieldToInstall(): boolean {
      let phase = installerPhase();
      // The app was opened as it quit: ShipIt is about to begin. It can also be
      // waiting for this very process, and then never begins.
      for (let waited = 0; phase === "waiting" && waited < BEGIN_WAIT_MS; waited += BEGIN_POLL_MS) {
        sleep(BEGIN_POLL_MS);
        phase = installerPhase();
      }
      if (phase !== "installing") return false;
      notify(
        `${productName} is still installing an update. This can take several minutes.\n\n` +
          "It opens by itself when the update has finished. You do not need to open it again.",
        true,
      );
      return true;
    },
    recordStaged: (version) => writeRecord(currentVersion, version),
    announceQuit(): void {
      if (announced) return;
      announced = true;
      if (installerPhase() === "none") return;
      const record = readRecord();
      const update =
        record?.fromVersion === currentVersion
          ? `${productName} ${record.toVersion}`
          : `An update to ${productName}`;
      notify(
        `${update} will install after the app closes. This can take several minutes.\n\n` +
          (launchesAfterInstall()
            ? `${productName} opens by itself when the update has finished. Please do not open it before then.`
            : `Please do not open ${productName} until this message closes.`),
        false,
      );
    },
    stayQuiet(): void {
      announced = true;
    },
    takeFailure(): MacInstallFailure | null {
      const record = readRecord();
      if (!record) return null;
      const { fromVersion, toVersion } = record;
      if (fromVersion !== currentVersion) {
        try {
          rmSync(recordPath, { force: true });
        } catch (error) {
          log.warn("install.record-failed", { error: formatLogError(error) });
        }
        if (toVersion === currentVersion) log.info("install.completed", { fromVersion, toVersion });
        return null;
      }
      const attempt = lastMadeAttempt(readAttempts(record.logSizes)?.attempts ?? []);
      if (!attempt || attempt.phase === "installed") return null;
      if (attempt.phase === "installing" && isInstallerAlive(attempt.pid)) return null;
      const reason = attempt.phase === "installing" ? "stopped" : (attempt.reason ?? "unknown");
      log.error("install.failed", {
        errorDomain: attempt.error?.domain ?? "none",
        errorCode: attempt.error?.code,
        reason,
        fromVersion,
        toVersion,
      });
      // Reported: only what the installer logs from here on counts.
      writeRecord(fromVersion, toVersion);
      return { fromVersion, toVersion, reason };
    },
  };
}

/** For the running app; null anywhere but in a macOS app bundle. */
export function createDesktopMacInstall(
  app: Pick<Electron.App, "getPath" | "getVersion">,
  productName: string,
): MacUpdateInstall | null {
  if (process.platform !== "darwin") return null;
  const bundleIdentifier = readBundleIdentifier(process.resourcesPath);
  if (!bundleIdentifier) return null;
  return createMacUpdateInstall({
    bundleIdentifier,
    productName,
    currentVersion: app.getVersion(),
    dataDir: app.getPath("userData"),
    cachesDir: path.join(app.getPath("home"), "Library", "Caches"),
    tempDir: app.getPath("temp"),
    appPath: path.resolve(process.resourcesPath, "..", ".."),
    executablePath: process.execPath,
  });
}

const FAILURE_TEXT: Record<MacInstallFailureReason, string> = {
  "app-reopened": "The app was opened while the update was being installed.",
  "update-missing": "Part of the downloaded update was missing when it was installed.",
  "disk-full": "There was not enough free disk space.",
  "not-permitted": "macOS did not allow the installer to replace the app.",
  "not-verified": "The downloaded update could not be verified.",
  stopped: "The installer stopped before it had finished.",
  unknown: "The installer reported an error.",
};

/** What the user is told about a failed install. */
export function macInstallFailureMessage(
  failure: MacInstallFailure,
  productName: string,
): { message: string; detail: string } {
  return {
    message: `${productName} ${failure.toVersion} was not installed`,
    detail:
      `${FAILURE_TEXT[failure.reason]} You are still using version ${failure.fromVersion}.\n\n` +
      "Try Again prepares the update again and then asks you to restart.",
  };
}
