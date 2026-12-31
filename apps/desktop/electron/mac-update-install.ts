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
import {
  MAC_INSTALL_FAILURE_REASONS,
  type MacInstallFailureReason,
} from "@orkestrator/protocol/mac-install-failure";
import { lastMadeAttempt, parseMacInstallLog, type MacInstallAttempt } from "./mac-install-log.js";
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
 * So a launch that finds ShipIt installing, or about to, says so and leaves at
 * once (`yieldToInstall`). ShipIt must be a live process that wrote to its log
 * recently; an installer that crashed, stopped or hangs never holds the app
 * back. A launch that ShipIt noticed first, and cancelled for, leaves as well:
 * the notice outside the app then starts ShipIt again.
 */

/** Remembers the update about to be installed, so the next start can tell what became of it. */
export const MAC_INSTALL_RECORD_FILE = "mac-update-install.json";
/** An installer that has logged nothing for this long is hung. The longest silence seen was 13 minutes, on a badly overloaded Mac. */
export const MAC_INSTALL_STALE_MS = 30 * 60 * 1000;
/** How long after a quit an installer may take to begin. Later, it is taken to be stuck and the app starts. */
export const MAC_INSTALL_BEGIN_LIMIT_MS = 5 * 60 * 1000;
/** How long a launch waits for a ShipIt that may be just noticing the app has quit, when no quit was recorded. */
const BEGIN_WAIT_MS = 1_500;
const BEGIN_POLL_MS = 100;
const LOG_TAIL_BYTES = 256 * 1024;
/** The most failed attempts logged at one start; launchd restarts a failing installer only a few times. */
const MAX_LOGGED_FAILURES = 10;
const LOG_FILE = /^ShipIt_stderr\.log(?:\.\d{1,3})?$/;

export type MacInstallFailure = {
  fromVersion: string;
  toVersion: string;
  reason: MacInstallFailureReason;
};

type InstallRecord = {
  fromVersion: string;
  toVersion: string;
  /** How much of each installer log is dealt with: what was there when the update was downloaded, then what has been reported. */
  logSizes: Record<string, number>;
  /** When the app last quit with the installer waiting for that; removed once a launch stays. */
  quitAt?: number;
  /** The last failure, until the user has answered the message about it. */
  failure?: MacInstallFailureReason;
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
  /** Call when an update has been downloaded. It is not the installer's yet. */
  recordDownloaded(version: string): void;
  /** Call when Squirrel.Mac has handed the downloaded update to the installer. */
  recordStaged(): void;
  /**
   * Call whenever the app is about to quit: says once that an update installs
   * now. A quit can be held and repeated, and the installer appear meanwhile.
   */
  announceQuit(): void;
  /** The user is logging out or shutting down: `announceQuit` then says nothing. */
  stayQuiet(): void;
  /**
   * What became of the last recorded update, if it failed. Logs each failed
   * attempt once, and returns the last until `settleFailure` or a newer update.
   */
  findFailure(): MacInstallFailure | null;
  /** The user has answered the message about the failure. */
  settleFailure(): void;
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
  /** When this process was created. An installer that cancelled since did so because of it. */
  launchedAt: number;
  now?: () => number;
  /** When the Mac last woke from sleep, or 0. */
  lastWake?: () => number;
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

function lastWake(): number {
  try {
    const output = execFileSync("/usr/sbin/sysctl", ["-n", "kern.waketime"], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return Number(/\bsec = (\d+)/.exec(output)?.[1] ?? 0) * 1000;
  } catch {
    return 0;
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

/** An attempt with no outcome belongs to an installer that is gone. */
function failureReason(attempt: MacInstallAttempt): MacInstallFailureReason {
  return attempt.phase === "installing" ? "stopped" : (attempt.reason ?? "unknown");
}

export function createMacUpdateInstall(options: MacUpdateInstallOptions): MacUpdateInstall {
  const { productName, currentVersion } = options;
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const describe = options.describeProcess ?? describeProcess;
  const readLastWake = options.lastWake ?? lastWake;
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

  /** The end of a log, from byte `known` on when the log still reaches that far. */
  function readLog(name: string, known = 0): { text: string; end: number } | null {
    try {
      const descriptor = openSync(path.join(cacheDir, name), "r");
      try {
        const { size } = fstatSync(descriptor);
        // A shorter file is a new one.
        const from = Math.max(known <= size ? known : 0, size - LOG_TAIL_BYTES);
        const buffer = Buffer.alloc(size - from);
        const length = readSync(descriptor, buffer, 0, buffer.length, from);
        return { text: buffer.toString("utf8", 0, length), end: from + length };
      } finally {
        closeSync(descriptor);
      }
    } catch {
      return null;
    }
  }

  /** What every log says beyond `logSizes`, oldest first, and how far that reaches. */
  function readSince(logSizes: Record<string, number>) {
    const attempts: MacInstallAttempt[] = [];
    const sizes = { ...logSizes };
    for (const { name } of logFiles().reverse()) {
      const read = readLog(name, logSizes[name]);
      if (!read) continue;
      attempts.push(...parseMacInstallLog(read.text));
      sizes[name] = read.end;
    }
    return { attempts, logSizes: sizes };
  }

  /** Whether `pid` is still this app's installer, and not stopped or a zombie. */
  function isInstallerAlive(pid: number): boolean {
    const process = describe(pid);
    return /^[^TZ\s]\S*\s/.test(process) && process.includes(`/ShipIt ${label} `);
  }

  /**
   * Whether `at` is less than `limitMs` ago. Time asleep is no sign of a hang,
   * so the limit starts again when the Mac wakes.
   */
  function isRecent(at: number, limitMs: number): boolean {
    const within = (time: number) => Math.abs(now() - time) < limitMs;
    return within(at) || within(readLastWake());
  }

  /** `cancelled`: the installer gave up because it noticed this very launch. */
  function installerPhase(): "none" | "waiting" | "installing" | "cancelled" {
    const file = logFiles()[0];
    if (!file) return "none";
    const attempt = parseMacInstallLog(readLog(file.name)?.text ?? "").at(-1);
    if (!attempt) return "none";
    if (attempt.reason === "app-reopened" && (attempt.failedAt ?? 0) >= options.launchedAt)
      return "cancelled";
    if (attempt.phase !== "waiting" && attempt.phase !== "installing") return "none";
    if (!isInstallerAlive(attempt.pid)) return "none";
    if (attempt.phase === "waiting") return "waiting";
    return isRecent(file.modifiedAt, MAC_INSTALL_STALE_MS) ? "installing" : "none";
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
      const { fromVersion, toVersion, logSizes, quitAt, failure } = value;
      return {
        fromVersion,
        toVersion,
        logSizes,
        ...(typeof quitAt === "number" ? { quitAt } : {}),
        ...(failure && MAC_INSTALL_FAILURE_REASONS.includes(failure) ? { failure } : {}),
      };
    } catch {
      return null;
    }
  }

  function writeRecord(record: InstallRecord): void {
    try {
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
          beginLimitMs: MAC_INSTALL_BEGIN_LIMIT_MS,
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

  function logFailure(attempt: MacInstallAttempt, record: InstallRecord): void {
    log.error("install.failed", {
      errorDomain: attempt.error?.domain ?? "none",
      errorCode: attempt.error?.code,
      reason: failureReason(attempt),
      fromVersion: record.fromVersion,
      toVersion: record.toVersion,
    });
  }

  /** Downloaded, and with Squirrel.Mac, which may still refuse it. */
  let downloaded: InstallRecord | null = null;
  let announced = false;
  let quiet = false;
  return {
    isInstalling: () => installerPhase() === "installing",
    yieldToInstall(): boolean {
      const record = readRecord();
      // The app quit moments ago and ShipIt is about to begin. Without that it
      // can also be waiting for this very process, and then never begins.
      const quitting =
        record?.quitAt !== undefined && isRecent(record.quitAt, MAC_INSTALL_BEGIN_LIMIT_MS);
      let phase = installerPhase();
      if (!quitting) {
        for (
          let waited = 0;
          phase === "waiting" && waited < BEGIN_WAIT_MS;
          waited += BEGIN_POLL_MS
        ) {
          sleep(BEGIN_POLL_MS);
          phase = installerPhase();
        }
      }
      if (phase === "none" || (phase === "waiting" && !quitting)) {
        // This launch stays, so ShipIt waits for it from now on.
        if (record?.quitAt !== undefined) writeRecord({ ...record, quitAt: undefined });
        return false;
      }
      notify(
        `${productName} is still installing an update. This can take several minutes.\n\n` +
          "It opens by itself when the update has finished. You do not need to open it again.",
        true,
      );
      return true;
    },
    recordDownloaded(version): void {
      const logSizes = Object.fromEntries(logFiles().map(({ name, size }) => [name, size]));
      downloaded = { fromVersion: currentVersion, toVersion: version, logSizes };
    },
    recordStaged(): void {
      if (downloaded) writeRecord(downloaded);
      downloaded = null;
    },
    announceQuit(): void {
      if (announced || quiet) return;
      const phase = installerPhase();
      if (phase !== "waiting" && phase !== "installing") return;
      announced = true;
      const stored = readRecord();
      const record = stored?.fromVersion === currentVersion ? stored : null;
      if (record) writeRecord({ ...record, quitAt: now() });
      const update = record ? `${productName} ${record.toVersion}` : `An update to ${productName}`;
      notify(
        `${update} will install after the app closes. This can take several minutes.\n\n` +
          (launchesAfterInstall()
            ? `${productName} opens by itself when the update has finished. Please do not open it before then.`
            : `Please do not open ${productName} until this message closes.`),
        false,
      );
    },
    stayQuiet(): void {
      quiet = true;
    },
    findFailure(): MacInstallFailure | null {
      const record = readRecord();
      if (!record) return null;
      const { fromVersion, toVersion } = record;
      const { attempts, logSizes } = readSince(record.logSizes);
      const last = lastMadeAttempt(attempts);
      const working = last?.phase === "installing" && isInstallerAlive(last.pid) ? last : null;
      const isUpdated = fromVersion !== currentVersion;
      // Not over yet: a later start reports all of it.
      if (working && !isUpdated) return null;
      for (const attempt of attempts
        .filter(({ phase }) => phase === "failed" || phase === "installing")
        .filter((candidate) => candidate !== working)
        .slice(-MAX_LOGGED_FAILURES))
        logFailure(attempt, record);
      if (isUpdated) {
        try {
          rmSync(recordPath, { force: true });
        } catch (error) {
          log.warn("install.record-failed", { error: formatLogError(error) });
        }
        if (toVersion === currentVersion) log.info("install.completed", { fromVersion, toVersion });
        return null;
      }
      let reason = record.failure;
      if (last) {
        reason = last.phase === "installed" ? undefined : failureReason(last);
        // Logged: only what the installer writes from here on counts.
        writeRecord({ ...record, logSizes, failure: reason });
      }
      return reason ? { fromVersion, toVersion, reason } : null;
    },
    settleFailure(): void {
      const record = readRecord();
      if (record?.failure) writeRecord({ ...record, failure: undefined });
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
    launchedAt: process.getCreationTime() ?? performance.timeOrigin,
  });
}

/** What to expect of an install, for the messages that offer to restart. */
export function macInstallAdvice(productName: string): string {
  return `Installing can take several minutes. Please do not reopen ${productName} until it has finished.`;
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
