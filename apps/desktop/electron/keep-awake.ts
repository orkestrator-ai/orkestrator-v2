/**
 * The keep-awake switch: one per computer, shared by every window
 * (docs/architecture/keep-awake.md).
 *
 * Main owns it, because only main can hold Electron's `powerSaveBlocker` and
 * because the choice must outlive any window. The blocker lives exactly as
 * long as the switch is on and the app is running; the choice is kept in the
 * desktop's own data directory and restored at the next start.
 */
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  KEEP_AWAKE_CHANNELS,
  type KeepAwakeFailure,
  type KeepAwakeState,
} from "@orkestrator/protocol/keep-awake";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("desktop");

export const KEEP_AWAKE_FILE = "keep-awake.json";

type PowerSaveBlocker = Pick<Electron.PowerSaveBlocker, "start" | "stop" | "isStarted">;

export interface KeepAwakeOptions {
  dataDir: string;
  powerSaveBlocker: PowerSaveBlocker;
  /** Tells every open window. */
  broadcast(enabled: boolean): void;
  /**
   * Whether anything on this computer would take the request; null when that
   * is unknown. Given only where Electron's own answer cannot be trusted, so
   * unknown is a refusal too.
   */
  hasSleepService?(): Promise<boolean | null>;
}

export class KeepAwake {
  private readonly file: string;
  /** The held blocker. Electron's first id is 0, so only null means none. */
  private blocker: number | null = null;
  private restoreFailure: KeepAwakeFailure | undefined;
  /** Requests run one at a time, so two windows cannot start two blockers. */
  private queue: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: KeepAwakeOptions) {
    this.file = path.join(options.dataDir, KEEP_AWAKE_FILE);
  }

  /** Turns it on again when it was on as the app last ran. */
  restore(): Promise<void> {
    return this.enqueue(async () => {
      if (!this.readChoice()) return;
      // The choice stays saved on a failure: the next start tries again.
      this.restoreFailure = await this.start();
      if (this.blocker !== null) this.options.broadcast(true);
    });
  }

  /** The switch now, with a failed restore reported to the first window that asks. */
  get(): Promise<KeepAwakeState> {
    return this.enqueue(async () => {
      const failure = this.restoreFailure;
      this.restoreFailure = undefined;
      return this.state(failure);
    });
  }

  set(enabled: unknown): Promise<KeepAwakeState> {
    if (typeof enabled !== "boolean")
      return Promise.reject(new Error("Expected keep-awake on or off"));
    return this.enqueue(async () => {
      const before = this.blocker !== null;
      const failure = enabled ? await this.start() : this.stop();
      const now = this.blocker !== null;
      this.restoreFailure = undefined;
      const saved = this.disposed || this.saveChoice(now);
      if (now !== before) {
        log.info("keep-awake.changed", { enabled: now });
        this.options.broadcast(now);
      }
      return { ...this.state(failure), ...(saved ? {} : { unsaved: true }) };
    });
  }

  /** The app is quitting: the computer may sleep, and the saved choice stays. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private state(failure?: KeepAwakeFailure): KeepAwakeState {
    return { enabled: this.blocker !== null, ...(failure ? { failure } : {}) };
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async start(): Promise<KeepAwakeFailure | undefined> {
    if (this.blocker !== null) return undefined;
    if (this.options.hasSleepService) {
      const available = await this.options.hasSleepService();
      if (available !== true)
        return this.failed(available === false ? "no-service" : "unknown-service");
    }
    // The app may have begun to quit during the check; nothing would stop a blocker now.
    if (this.disposed) return "refused";
    const { powerSaveBlocker } = this.options;
    try {
      // The system stays awake; the screen may still turn off.
      const id = powerSaveBlocker.start("prevent-app-suspension");
      if (!powerSaveBlocker.isStarted(id)) return this.failed("refused");
      this.blocker = id;
      return undefined;
    } catch (error) {
      return this.failed("refused", error);
    }
  }

  private failed(reason: KeepAwakeFailure, error?: unknown): KeepAwakeFailure {
    log.warn("keep-awake.refused", {
      reason,
      ...(error === undefined ? {} : { error: formatLogError(error) }),
    });
    return reason;
  }

  private stop(): undefined {
    if (this.blocker === null) return;
    this.options.powerSaveBlocker.stop(this.blocker);
    this.blocker = null;
  }

  private readChoice(): boolean {
    try {
      const saved: unknown = JSON.parse(readFileSync(this.file, "utf8"));
      return (saved as { enabled?: unknown } | null)?.enabled === true;
    } catch {
      // Never saved, or unreadable: the computer sleeps as normal.
      return false;
    }
  }

  /**
   * Written at once, so a quit or an update right after the click keeps it.
   * Returns whether the next start will find this choice.
   */
  private saveChoice(enabled: boolean): boolean {
    if (this.readChoice() === enabled) return true;
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(temporary, `${JSON.stringify({ version: 1, enabled })}\n`, { mode: 0o600 });
      renameSync(temporary, this.file);
      return true;
    } catch (error) {
      log.warn("keep-awake.save-failed", { error: formatLogError(error) });
      return false;
    }
  }
}

/**
 * The only services Chromium asks on Linux not to suspend, and only while they
 * are running: it does not start one. With neither, Electron asks nobody and
 * still reports the blocker as started, so the flame would light for nothing.
 */
const LINUX_SLEEP_SERVICES = ["org.gnome.SessionManager", "org.freedesktop.PowerManagement"];
const SERVICE_CHECK_TIMEOUT_MS = 2_000;

type RunCommand = (command: string, args: string[]) => Promise<string>;

const runCommand: RunCommand = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: SERVICE_CHECK_TIMEOUT_MS }, (error, stdout) =>
      error ? reject(error) : resolve(stdout),
    );
  });

const BUS = "org.freedesktop.DBus";
const BUS_PATH = "/org/freedesktop/DBus";

/**
 * Ways to ask the session bus whether a service runs, tried in order: systemd's
 * tool, then the one that comes with D-Bus, for a system without systemd.
 */
const SERVICE_CHECKS: ((service: string) => [command: string, args: string[]])[] = [
  (service) => ["busctl", ["--user", "call", BUS, BUS_PATH, BUS, "NameHasOwner", "s", service]],
  (service) => [
    "dbus-send",
    [
      "--session",
      "--print-reply=literal",
      `--dest=${BUS}`,
      BUS_PATH,
      `${BUS}.NameHasOwner`,
      `string:${service}`,
    ],
  ],
];

/** Null when no tool gave an answer. */
async function serviceRuns(service: string, run: RunCommand): Promise<boolean | null> {
  for (const check of SERVICE_CHECKS) {
    const output = await run(...check(service)).catch(() => "");
    // `b true` from busctl, `boolean true` from dbus-send.
    const answer = /^\s*b(?:oolean)? (true|false)\s*$/.exec(output)?.[1];
    if (answer) return answer === "true";
  }
  return null;
}

/** Null when the session bus could not be asked about every service. */
export async function linuxHasSleepService(run: RunCommand = runCommand): Promise<boolean | null> {
  const running = await Promise.all(
    LINUX_SLEEP_SERVICES.map((service) => serviceRuns(service, run)),
  );
  if (running.includes(true)) return true;
  return running.includes(null) ? null : false;
}

/** The app's one switch, released when the app quits. */
export function createDesktopKeepAwake(options: {
  app: Pick<Electron.App, "getPath" | "on">;
  powerSaveBlocker: PowerSaveBlocker;
  windows(): Electron.BrowserWindow[];
  platform?: NodeJS.Platform;
  run?: RunCommand;
}): KeepAwake {
  const keepAwake = new KeepAwake({
    dataDir: options.app.getPath("userData"),
    powerSaveBlocker: options.powerSaveBlocker,
    broadcast: (enabled) => {
      for (const window of options.windows())
        if (!window.isDestroyed()) window.webContents.send(KEEP_AWAKE_CHANNELS.changed, enabled);
    },
    ...((options.platform ?? process.platform) === "linux"
      ? { hasSleepService: () => linuxHasSleepService(options.run) }
      : {}),
  });
  options.app.on("will-quit", () => keepAwake.dispose());
  return keepAwake;
}
