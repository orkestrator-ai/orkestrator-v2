import type { DatabaseUpgradeListener } from "@orkestrator/protocol/backend-startup";

/**
 * Counts the steps of one database upgrade for whoever is waiting for this
 * process to start. Called from inside the migration transaction, so it is
 * synchronous, and a listener that throws never fails the upgrade.
 */
export class DatabaseUpgradeSteps {
  private completed = 0;

  constructor(
    private readonly total: number,
    private readonly listener: DatabaseUpgradeListener,
  ) {
    this.report();
  }

  stepCompleted(): void {
    this.completed += 1;
    this.report();
  }

  /** The upgrade committed or failed: the usual startup limits apply again. */
  end(): void {
    this.notify(null);
  }

  private report(): void {
    this.notify({ completed: this.completed, total: this.total });
  }

  private notify(progress: Parameters<DatabaseUpgradeListener>[0]): void {
    try {
      this.listener(progress);
    } catch {
      // Without the report the launcher applies its normal limit.
    }
  }
}
