import { normalizeAgentPlatforms } from "@orkestrator/protocol/agent-platforms";
import type { HostTask } from "@orkestrator/protocol/host-maintenance";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  agentToolchainsForPlatform,
  type AgentToolchainName,
} from "@orkestrator/toolchain/manifest";
import { HostMaintenanceError, type HostMaintenanceService } from "./host-maintenance.js";
import type { ToolchainRepairOptions } from "./host-maintenance-tasks.js";
import type { StorageService } from "./storage/index.js";

const log = createLogger("host");

/** How long the list of missing tools must stay the same before an install starts. */
const SETTLE_MS = 3_000;

/** Pauses after a failed attempt. One more attempt than there are pauses is made. */
const RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 30 * 60_000];

/** Turns the automatic install off when it is `off` in the backend's environment. */
export const AUTOMATIC_TOOL_INSTALL_ENV = "ORKESTRATOR_AUTOMATIC_TOOL_INSTALL";

/** Off where a download must not start by itself: under tests, and where the switch says so. */
export function automaticToolInstallAllowed(env: Readonly<NodeJS.ProcessEnv>): boolean {
  return env.NODE_ENV !== "test" && env[AUTOMATIC_TOOL_INSTALL_ENV] !== "off";
}

export interface AutomaticToolInstallerOptions {
  storage: Pick<StorageService, "loadConfig" | "addResourceChangeListener">;
  maintenance: Pick<HostMaintenanceService, "snapshot" | "subscribe">;
  /** Whether the set of tools in use has this one. */
  hasTool: (name: AgentToolchainName) => boolean;
  /**
   * Whether the set in use is one of Orkestrator's own. An install moves the
   * backend to another set, so while it runs on a directory somebody supplied
   * nothing is installed without being asked for.
   */
  usesOwnSet: () => boolean;
  /** Starts the host's toolchain repair task. */
  install: (options: ToolchainRepairOptions) => HostTask;
  settleMs?: number;
  retryDelaysMs?: readonly number[];
  /** Runs `run` once after `delayMs`; returns its cancel. */
  schedule?: (run: () => void, delayMs: number) => () => void;
  now?: () => number;
}

function scheduleTimeout(run: () => void, delayMs: number): () => void {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** The part of a failed task's `result` that `nextToolInstallAttempt` reads. */
function retryResult(at: number): Record<string, unknown> {
  return { nextAttemptAt: new Date(at).toISOString() };
}

/**
 * Installs the tool of an enabled provider by itself.
 *
 * One rule, however the provider came to be enabled: when the settings this
 * backend works with (`loadConfig`) need a tool the set in use lacks, it starts
 * the `toolchain-repair` task, the one behind Install in Settings. Every way of
 * changing settings announces `config`, and that is what it listens to; the
 * only timers are the short wait that joins several changes, the pauses between
 * attempts, and those before settings that could not be read are read again.
 *
 * Attempts belong to one list of missing tools. They are limited, so a machine
 * without a connection stops trying; a list that changed starts afresh, and so
 * does a restart.
 */
export class AutomaticToolInstaller {
  private readonly settleMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly schedule: NonNullable<AutomaticToolInstallerOptions["schedule"]>;
  private readonly now: () => number;

  /** The missing tools the state below is about; empty when none is. */
  private missing = "";
  /** Counts the changes of `missing`: A, none, A again is a new list. */
  private list = 0;
  private attempts = 0;
  /** No more attempts for this list. */
  private finished = false;
  private cancelTimer: (() => void) | null = null;
  /** When the armed timer tries a failed install again; null for any other timer. */
  private retryAt: number | null = null;

  /** The install this started, and the list it was for. */
  private running: { id: string; list: number } | null = null;
  /** An attempt was due while the task ran for somebody else, or for an earlier list. */
  private waiting = false;
  private settledTaskId: string | null = null;

  private checking: Promise<boolean> | null = null;
  private checkAgain = false;
  /** Failed checks since something last asked for one. */
  private failedChecks = 0;
  private cancelRecheck: (() => void) | null = null;
  private unsubscribe: (() => void)[] = [];
  private started = false;
  private readonly abort = new AbortController();

  constructor(private readonly options: AutomaticToolInstallerOptions) {
    this.settleMs = options.settleMs ?? SETTLE_MS;
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.schedule = options.schedule ?? scheduleTimeout;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    try {
      const earlier = this.options.maintenance.snapshot().tasks["toolchain-repair"];
      if (earlier && earlier.state !== "running") this.settledTaskId = earlier.id;
    } catch (error) {
      // Only spares a check after the next maintenance event; starting goes on.
      log.warn("toolchain.auto-check-failed", { error: formatLogError(error) });
    }
    this.unsubscribe = [
      this.options.storage.addResourceChangeListener((change) => {
        if (change.resource === "config") void this.check();
      }),
      this.options.maintenance.subscribe((snapshot) => {
        const task = snapshot.tasks["toolchain-repair"];
        if (!task || task.state === "running" || task.id === this.settledTaskId) return;
        this.settledTaskId = task.id;
        void this.taskSettled(task);
      }),
    ];
    void this.check();
  }

  /** Starts nothing more and cancels an install this started. Partial downloads are kept. */
  stop(): void {
    if (this.stopped) return;
    this.abort.abort(new Error("Orkestrator stopped before this finished"));
    this.clearTimer();
    this.clearRecheck();
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
  }

  /**
   * What an install that a person started records if it fails: the attempt that
   * is still due, so that Settings goes on saying when it is.
   */
  pendingRetry(): Record<string, unknown> | undefined {
    return this.retryAt === null ? undefined : retryResult(this.retryAt);
  }

  private get stopped(): boolean {
    return this.abort.signal.aborted;
  }

  /** Compares settings and tools. Resolves to whether they could be read; never rejects. */
  private check(): Promise<boolean> {
    this.failedChecks = 0;
    return this.runCheck();
  }

  /** A request during a check is answered by one more. */
  private runCheck(): Promise<boolean> {
    this.checkAgain = true;
    this.checking ??= (async () => {
      let read = false;
      while (this.checkAgain && !this.stopped) {
        this.checkAgain = false;
        try {
          const missing = await this.readMissing();
          read = true;
          this.clearRecheck();
          this.setMissing(missing);
        } catch (error) {
          read = false;
          this.checkFailed(error);
        }
      }
      this.checking = null;
      return read;
    })();
    return this.checking;
  }

  /** A change is announced once, so settings that could not be read are read again. */
  private checkFailed(error: unknown): void {
    this.clearRecheck();
    const delayMs = this.stopped ? undefined : this.retryDelaysMs[this.failedChecks];
    log.warn("toolchain.auto-check-failed", {
      ...(delayMs === undefined ? {} : { delayMs }),
      error: formatLogError(error),
    });
    if (delayMs === undefined) return;
    this.failedChecks += 1;
    this.cancelRecheck = this.schedule(() => {
      this.cancelRecheck = null;
      void this.runCheck();
    }, delayMs);
  }

  private clearRecheck(): void {
    this.cancelRecheck?.();
    this.cancelRecheck = null;
  }

  private async readMissing(): Promise<string> {
    if (!this.options.usesOwnSet()) return "";
    const { global } = await this.options.storage.loadConfig();
    return normalizeAgentPlatforms(global.enabledAgentPlatforms, [])
      .flatMap(agentToolchainsForPlatform)
      .filter((name) => !this.options.hasTool(name))
      .sort()
      .join(",");
  }

  private setMissing(missing: string): void {
    if (this.stopped || missing === this.missing) return;
    this.missing = missing;
    this.list += 1;
    this.attempts = 0;
    this.finished = false;
    this.clearTimer();
    if (missing) this.attemptAfter(this.settleMs);
  }

  private clearTimer(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.retryAt = null;
  }

  private attemptAfter(delayMs: number): void {
    this.clearTimer();
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = null;
      this.retryAt = null;
      void this.attempt();
    }, delayMs);
  }

  /** Never rejects: whatever stops an attempt, also a record that cannot be read, is a failed one. */
  private async attempt(): Promise<void> {
    await this.check();
    // A list that changed meanwhile waits for its own turn.
    if (this.stopped || !this.missing || this.cancelTimer) return;
    const list = this.list;
    this.attempts += 1;
    try {
      const { id } = this.options.install({
        fullVerification: false,
        signal: this.abort.signal,
        failureResult: () => this.nextAttempt(list),
      });
      this.running = { id, list };
      log.info("toolchain.auto-started", { tools: this.missing, attempt: this.attempts });
    } catch (error) {
      // The task runs already; this is looked at again when it ends.
      if (error instanceof HostMaintenanceError && error.code === "busy") {
        this.attempts -= 1;
        this.waiting = true;
        return;
      }
      this.attemptFailed(error);
    }
  }

  /**
   * What a failed task records, so Settings can say that it is tried again. Not
   * for a list that changed meanwhile: its install follows within seconds.
   */
  private nextAttempt(list: number): Record<string, unknown> | undefined {
    if (this.stopped || list !== this.list) return undefined;
    const delayMs = this.retryDelaysMs[this.attempts - 1];
    return delayMs === undefined ? undefined : retryResult(this.now() + delayMs);
  }

  /** Any repair ended: this one's, or one a person started. */
  private async taskSettled(task: HostTask): Promise<void> {
    const own = this.running?.id === task.id ? this.running : null;
    if (own) this.running = null;
    const waiting = this.waiting;
    this.waiting = false;
    const read = await this.check();
    if (this.stopped || !this.missing || this.finished || this.cancelTimer) return;
    if (own?.list === this.list) {
      if (task.state === "failed") this.attemptFailed(new Error(task.error ?? "unknown error"));
      // Installed, yet not in use: only a restart can change that. Settings that
      // could not be read say nothing about it; they are read again.
      else if (read) this.finish(new Error("The installed tools are not in use"));
    } else if (waiting) {
      this.attemptAfter(0);
    }
  }

  private attemptFailed(error: unknown): void {
    const delayMs = this.retryDelaysMs[this.attempts - 1];
    if (delayMs === undefined) return this.finish(error);
    log.info("toolchain.auto-retry", { attempt: this.attempts, delayMs });
    this.attemptAfter(delayMs);
    this.retryAt = this.now() + delayMs;
  }

  private finish(error: unknown): void {
    this.finished = true;
    log.warn("toolchain.auto-stopped", {
      tools: this.missing,
      attempts: this.attempts,
      error: formatLogError(error, { stack: false }),
    });
  }
}
