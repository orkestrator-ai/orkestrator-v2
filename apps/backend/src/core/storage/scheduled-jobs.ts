import { EventLedger } from "../automation-events/index.js";
import { ScheduledJobStore } from "../scheduled-jobs/index.js";
import type { StorageContext } from "./context.js";

/** Adapts the scheduled-job engine to the shared database and change journal. */
export class ScheduledJobsRepository {
  private storeInstance: ScheduledJobStore | null = null;
  private ledgerInstance: EventLedger | null = null;

  constructor(private readonly context: StorageContext) {}

  store(): ScheduledJobStore {
    this.storeInstance ??= new ScheduledJobStore({
      database: () => this.context.database,
      announce: (scheduleId) => this.context.changes.announce("scheduled-job", scheduleId),
    });
    return this.storeInstance;
  }

  /** Saved automation events and the last known state behind them. */
  eventLedger(): EventLedger {
    this.ledgerInstance ??= new EventLedger(() => this.context.database);
    return this.ledgerInstance;
  }
}
