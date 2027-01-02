/**
 * Restarting Orkestrator on a host without updating it.
 *
 * The backend owns a durable record of each request, apart from the update job
 * so that a reader of updates never mistakes one for the other. The host's
 * executor carries it out: the desktop app, or a supervised standalone
 * backend itself. The process that starts afterwards settles the record. See
 * `docs/architecture/host-updates.md`.
 */
import type { HostUpdateDrain } from "./host-maintenance.js";

/** How long a restart waits before it happens, so its answer gets out and it can be cancelled. */
export const HOST_RESTART_DELAY_MS = 5_000;
/** How often a restart that waits for idle looks again. */
export const HOST_RESTART_IDLE_POLL_MS = 15_000;
/** A process that is still there this long after it was told to restart did not. */
export const HOST_RESTART_STUCK_MS = 3 * 60_000;
/** How long a machine gets to come back before the user is told that it did not. */
export const HOST_RESTART_RETURN_MS = 10 * 60_000;
/** Requests whose job is kept to answer one sent again. An older one is refused. */
export const MAX_HOST_RESTART_JOBS = 50;

export const HOST_RESTART_JOB_STATES = [
  "requested",
  "waiting-for-idle",
  "restarting",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type HostRestartJobState = (typeof HOST_RESTART_JOB_STATES)[number];

const ACTIVE_STATES: ReadonlySet<HostRestartJobState> = new Set([
  "requested",
  "waiting-for-idle",
  "restarting",
]);

export interface HostRestartJob {
  id: string;
  /** The requester's key: the same key again answers with this job. */
  requestId: string;
  state: HostRestartJobState;
  drain: HostUpdateDrain;
  /** With `when-idle`: give up, without restarting, at this time. */
  idleDeadline: string | null;
  /** The process and version that were running when the restart was requested. */
  fromStartedAt: string;
  fromVersion: string;
  /** After `succeeded`: the process and version that came back. */
  startedAt: string | null;
  version: string | null;
  /** Bounded, content-free reason for `failed`. */
  error: string | null;
  /** Bounded, content-free remark on a `succeeded` restart. */
  note?: string;
  requestedAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/** What a host says about restarting Orkestrator on it. */
export interface HostRestartStatus {
  available: boolean;
  /** Why not, when unavailable. */
  reason: string | null;
  /** How someone at the host restarts it by hand; null when the backend does not know. */
  byHand: string | null;
  /** When the running backend started. */
  startedAt: string;
  /** The current request, or the most recent finished one. */
  job: HostRestartJob | null;
}

export const HOST_RESTART_REPORTED_STATES = ["waiting-for-idle", "restarting", "failed"] as const;
export type HostRestartReportedState = (typeof HOST_RESTART_REPORTED_STATES)[number];

/** What the executor reports about a restart. */
export interface HostRestartReport {
  type: "restart";
  jobId: string;
  state: HostRestartReportedState;
  error?: string;
}

/** A reason as a sentence of its own: a system error ends without a full stop. */
export function asSentence(reason: string): string {
  const text = reason.trim();
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}

export function isActiveHostRestart(job: Pick<HostRestartJob, "state"> | null | undefined) {
  return !!job && ACTIVE_STATES.has(job.state);
}

/** Cancellable until the process is told to restart. */
export function isCancellableHostRestart(job: Pick<HostRestartJob, "state"> | null | undefined) {
  return isActiveHostRestart(job) && job!.state !== "restarting";
}

/**
 * Carries out one restart job: waits for idle when asked, leaves the short
 * window in which it can be cancelled, records the restart and restarts. A
 * `when-idle` restart never interrupts work: when the host does not become
 * idle in time, nothing is restarted.
 */
export async function runHostRestart(input: {
  job: HostRestartJob;
  signal: AbortSignal;
  /** False also when it cannot be read. */
  isIdle(): Promise<boolean>;
  /** Resolves to the state then on record, or null when it could not be recorded. */
  report(report: HostRestartReport): Promise<HostRestartJobState | null>;
  restart(): Promise<void>;
  sleep(ms: number, signal: AbortSignal): Promise<unknown>;
  now?: () => number;
  delayMs?: number;
  idlePollMs?: number;
  stuckMs?: number;
}): Promise<void> {
  const { job, signal } = input;
  const now = input.now ?? Date.now;
  const delayMs = input.delayMs ?? HOST_RESTART_DELAY_MS;
  const idlePollMs = input.idlePollMs ?? HOST_RESTART_IDLE_POLL_MS;
  const report = (state: HostRestartReportedState, error?: string) =>
    input.report({ type: "restart", jobId: job.id, state, ...(error ? { error } : {}) });
  try {
    if (job.drain === "when-idle") {
      const deadline = job.idleDeadline ? Date.parse(job.idleDeadline) : now();
      await report("waiting-for-idle");
      // Looking takes time as well, so idle counts only if it is known before the deadline.
      const idleInTime = async () => (await input.isIdle()) && now() < deadline;
      while (!signal.aborted) {
        if (await idleInTime()) {
          await input.sleep(delayMs, signal);
          // Work may have started in the meantime.
          if (signal.aborted || (await idleInTime())) break;
        }
        if (now() >= deadline) {
          await report(
            "failed",
            "It did not become idle in the time given, so nothing was restarted.",
          );
          return;
        }
        await input.sleep(Math.min(idlePollMs, Math.max(0, deadline - now())), signal);
      }
    } else {
      await input.sleep(delayMs, signal);
    }
    if (signal.aborted) return;
    const recorded = await report("restarting");
    if (recorded !== "restarting") {
      if (!signal.aborted && recorded === null)
        await report("failed", "The restart could not be recorded, so nothing was restarted.");
      return;
    }
    await input.restart();
    await input.sleep(input.stuckMs ?? HOST_RESTART_STUCK_MS, signal);
    if (!signal.aborted)
      await report("failed", "Orkestrator was told to restart but is still running.");
  } catch (error) {
    if (!signal.aborted)
      await report("failed", error instanceof Error ? error.message : String(error));
  }
}
