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

export interface AutomaticToolInstallerOptions {
  storage: Pick<StorageService, "loadConfig" | "addResourceChangeListener">;
  maintenance: Pick<HostMaintenanceService, "snapshot" | "subscribe">;
  /** Whether the set of tools in use has this one. */
  hasTool: (name: AgentToolchainName) => boolean;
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

/**
 * Installs the tool of an enabled provider by itself.
 *
 * One rule, however the provider came to be enabled: when the settings this
 * backend works with (`loadConfig`, so inherited ones too) need a tool the set
 * in use lacks, it starts the `toolchain-repair` task, the one behind Install
 * in Settings. Every way of changing settings announces `config`, and that is
 * what it listens to; the only timers are the short wait that joins several
 * changes and the pauses between attempts.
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

  /** The install this started, and the list it was for. */
  private running: { id: string; list: number } | null = null;
  /** An attempt was due while the task ran for somebody else, or for an earlier list. */
  private waiting = false;
  private settledTaskId: string | null = null;

  private checking: Promise<void> | null = null;
  private checkAgain = false;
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
    const earlier = this.repairTask();
    if (earlier && earlier.state !== "running") this.settledTaskId = earlier.id;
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
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
  }

  private get stopped(): boolean {
    return this.abort.signal.aborted;
  }

  private repairTask(): HostTask | null {
    return this.options.maintenance.snapshot().tasks["toolchain-repair"] ?? null;
  }

  /** Compares settings and tools; a request during a check is answered by one more. Never rejects. */
  private check(): Promise<void> {
    this.checkAgain = true;
    this.checking ??= (async () => {
      while (this.checkAgain && !this.stopped) {
        this.checkAgain = false;
        try {
          this.setMissing(await this.readMissing());
        } catch (error) {
          log.warn("toolchain.auto-check-failed", { error: formatLogError(error) });
        }
      }
      this.checking = null;
    })();
    return this.checking;
  }

  private async readMissing(): Promise<string> {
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
  }

  private attemptAfter(delayMs: number): void {
    this.clearTimer();
    this.cancelTimer = this.schedule(() => {
      this.cancelTimer = null;
      void this.attempt();
    }, delayMs);
  }

  private async attempt(): Promise<void> {
    await this.check();
    // A list that changed meanwhile waits for its own turn.
    if (this.stopped || !this.missing || this.cancelTimer) return;
    if (this.repairTask()?.state === "running") {
      this.waiting = true;
      return;
    }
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
      if (error instanceof HostMaintenanceError && error.code === "busy") {
        this.attempts -= 1;
        this.waiting = true;
        return;
      }
      this.attemptFailed(error);
    }
  }

  /** What a failed task records, so Settings can say that it is tried again. */
  private nextAttempt(list: number): Record<string, unknown> | undefined {
    if (this.stopped) return undefined;
    const delayMs = list === this.list ? this.retryDelaysMs[this.attempts - 1] : this.settleMs;
    if (delayMs === undefined) return undefined;
    return { nextAttemptAt: new Date(this.now() + delayMs).toISOString() };
  }

  /** Any repair ended: this one's, or one a person started. */
  private async taskSettled(task: HostTask): Promise<void> {
    const own = this.running?.id === task.id ? this.running : null;
    if (own) this.running = null;
    const waiting = this.waiting;
    this.waiting = false;
    await this.check();
    if (this.stopped || !this.missing || this.finished || this.cancelTimer) return;
    if (own?.list === this.list) {
      if (task.state === "failed") this.attemptFailed(new Error(task.error ?? "unknown error"));
      // Installed, yet not in use: only a restart can change that.
      else this.finish(new Error("The installed tools are not in use"));
    } else if (waiting) {
      this.attemptAfter(0);
    }
  }

  private attemptFailed(error: unknown): void {
    const delayMs = this.retryDelaysMs[this.attempts - 1];
    if (delayMs === undefined) return this.finish(error);
    log.info("toolchain.auto-retry", { attempt: this.attempts, delayMs });
    this.attemptAfter(delayMs);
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
