/**
 * Stops Orkestrator was asked to make: an update, a restart or a quit
 * (`docs/architecture/unread-attention.md`, "Planned stops").
 *
 * The backend writes one record as it begins to stop, before anything of its
 * own goes down. The next start takes it, and the turns that stop cut off are
 * told as interrupted. A crash writes no record, so its turns stay failures.
 */
import type { InterruptionReason } from "@orkestrator/protocol/failure-reasons";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { PlannedStop, PlannedStopsStorage } from "./storage/index.js";

const log = createLogger("backend");

/**
 * How much later than the recorded stop a turn's last activity may read: the
 * sweep in flight as the stop began, and the drain, still write.
 */
const PLANNED_STOP_TOLERANCE_MS = 60_000;

/** What the stop before this start explains. */
export interface PlannedStopExplanation {
  reason: InterruptionReason;
  /** When the stop began. */
  at: number;
  /** Latest time work it cut off can have been seen running. */
  until: number;
}

export interface BuildIdentity {
  version: string;
  commit: string | null;
}

export class PlannedStops {
  private taken = false;
  private explanation: PlannedStopExplanation | undefined;
  private recorded = false;

  constructor(
    private readonly storage: PlannedStopsStorage,
    private readonly build: BuildIdentity,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reads and removes the previous stop's record. Never fails a start. */
  take(): void {
    if (this.taken) return;
    try {
      const stop = this.storage.takePlannedStop();
      if (stop) {
        const at = Date.parse(stop.at);
        this.explanation = {
          reason: sameBuild(stop, this.build) ? "interrupted-restart" : "interrupted-update",
          at,
          until: at + PLANNED_STOP_TOLERANCE_MS,
        };
      }
    } catch (error) {
      log.warn("planned-stop.read-failed", { error: formatLogError(error) });
    }
    this.taken = true;
  }

  /**
   * This backend was asked to stop. One small write, once. Before `take` the
   * previous record still stands and says the same, so nothing is written.
   * Never fails or holds back the stop.
   */
  record(): void {
    if (this.recorded) return;
    this.recorded = true;
    if (!this.taken) return;
    try {
      this.storage.recordPlannedStop({
        at: new Date(this.now()).toISOString(),
        version: this.build.version,
        ...(this.build.commit ? { commit: this.build.commit } : {}),
      });
    } catch (error) {
      log.warn("planned-stop.write-failed", { error: formatLogError(error) });
    }
  }

  /** Whether this backend is going down on request, so its agents go with it. */
  stopping(): boolean {
    return this.recorded;
  }

  previous(): PlannedStopExplanation | undefined {
    return this.explanation;
  }
}

function sameBuild(stop: PlannedStop, build: BuildIdentity): boolean {
  return (
    stop.version === build.version &&
    (!stop.commit || !build.commit || stop.commit === build.commit)
  );
}
