import path from "node:path";
import { DATABASE_UPGRADE_TIMEOUT_MS } from "@orkestrator/protocol/backend-startup";

export interface StartupLimits {
  /** To become ready, not counting time spent upgrading a database. */
  readyMs: number;
  /** All the time one start may spend upgrading databases. */
  upgradeMs: number;
}

export const STARTUP_LIMITS: Readonly<StartupLimits> = {
  readyMs: 30_000,
  upgradeMs: DATABASE_UPGRADE_TIMEOUT_MS,
};

/**
 * Limits how long a starting backend may take. While it reports a database
 * upgrade the readiness limit stands still and the upgrade limit runs instead,
 * so a stall before or after the upgrade is reported as soon as without one.
 * `onExpired` is told which limit passed.
 */
export class StartupDeadline {
  private readonly left: { ready: number; upgrade: number };
  private phase: "ready" | "upgrade" = "ready";
  private since = performance.now();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    limits: StartupLimits,
    private readonly onExpired: (limit: "ready" | "upgrade") => void,
  ) {
    this.left = { ready: limits.readyMs, upgrade: limits.upgradeMs };
    this.arm();
  }

  setUpgrading(upgrading: boolean): void {
    const next = upgrading ? "upgrade" : "ready";
    if (this.timer === undefined || next === this.phase) return;
    clearTimeout(this.timer);
    const now = performance.now();
    this.left[this.phase] -= now - this.since;
    this.phase = next;
    this.since = now;
    this.arm();
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.onExpired(this.phase);
      },
      Math.max(0, this.left[this.phase]),
    );
  }
}

export function upgradeTimeoutError(limits: StartupLimits, logs: string): Error {
  const minutes = Math.max(1, Math.round(limits.upgradeMs / 60_000));
  return new Error(
    `The database upgrade did not finish within ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so startup was stopped. The logs are in ${logs}. Reopen the app to try again.`,
  );
}

export const desktopLogDirectory = (dataDir: string) => path.join(dataDir, "logs");
