import {
  HOST_MAINTENANCE_LIMITS,
  HOST_UPDATE_IDLE_WAIT,
  isHostMaintenanceId,
  type HostUpdateDrain,
  type HostUpdaterKind,
} from "@orkestrator/protocol/host-maintenance";
import {
  HOST_RESTART_JOB_STATES,
  HOST_RESTART_RETURN_MS,
  isActiveHostRestart,
  isCancellableHostRestart,
  MAX_HOST_RESTART_JOBS,
  type HostRestartJob,
  type HostRestartJobState,
  type HostRestartReport,
  type HostRestartStatus,
} from "@orkestrator/protocol/host-restart";

/**
 * The restart records `HostMaintenanceService` keeps, as functions over them:
 * what a request becomes, which reports it accepts and how it is settled. The
 * service owns the transaction and the rule that one restart or update runs at
 * a time. See `docs/architecture/host-updates.md`.
 */

/** How this backend runs, as far as a restart depends on it. */
export interface HostRestartFacts {
  /** What started it, as `NodeRunKind`. */
  runsAs: "desktop" | "service" | "portable" | "manual";
  /** How someone at the host restarts it by hand. */
  byHand: string;
}

const MANUAL_REASON =
  "Orkestrator was started by hand on this machine and nothing would start it again, so it keeps running.";
const DESKTOP_REASON =
  "This Orkestrator app cannot restart itself, so it keeps running. Only an installed release can: the macOS app or the Linux AppImage with updates switched on, or the pacman package.";
const SERVICE_REASON =
  "Nothing on this machine is known to start Orkestrator again, so it keeps running.";
const PENDING_REASON =
  "The Orkestrator app on the machine has not finished starting; try again shortly.";

function unavailableReason(
  facts: HostRestartFacts,
  restarter: HostUpdaterKind,
  executorReady: boolean,
): string | null {
  // The app, or the service's launcher.
  if (restarter !== "none") return executorReady ? null : PENDING_REASON;
  if (facts.runsAs === "manual") return MANUAL_REASON;
  return facts.runsAs === "desktop" ? DESKTOP_REASON : SERVICE_REASON;
}

export function restartStatus(input: {
  facts: HostRestartFacts;
  /** What carries out a restart here. */
  restarter: HostUpdaterKind;
  executorReady: boolean;
  startedAt: string;
  job: HostRestartJob | null;
}): HostRestartStatus {
  const reason = unavailableReason(input.facts, input.restarter, input.executorReady);
  return {
    available: reason === null,
    reason,
    byHand: input.facts.byHand,
    startedAt: input.startedAt,
    job: input.job,
  };
}

function bounded(text: string): string {
  const max = HOST_MAINTENANCE_LIMITS.errorMaxChars;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function newRestartJob(
  input: { requestId: string; drain?: HostUpdateDrain; maxWaitSeconds?: number },
  from: { id: string; nowMs: number; startedAt: string; version: string },
): { job: HostRestartJob } | { refusal: string } {
  if (!isHostMaintenanceId(input.requestId)) return { refusal: "requestId is not valid" };
  const { minSeconds, maxSeconds } = HOST_UPDATE_IDLE_WAIT;
  const maxWait = input.maxWaitSeconds ?? maxSeconds;
  if (!Number.isInteger(maxWait) || maxWait < minSeconds || maxWait > maxSeconds) {
    return { refusal: `maxWaitSeconds must be between ${minSeconds} and ${maxSeconds}` };
  }
  const drain = input.drain ?? "when-idle";
  const at = new Date(from.nowMs).toISOString();
  return {
    job: {
      id: from.id,
      requestId: input.requestId,
      state: "requested",
      drain,
      idleDeadline:
        drain === "when-idle" ? new Date(from.nowMs + maxWait * 1000).toISOString() : null,
      fromStartedAt: from.startedAt,
      fromVersion: from.version,
      startedAt: null,
      version: null,
      error: null,
      requestedAt: at,
      updatedAt: at,
      completedAt: null,
    },
  };
}

/** A request whose job is no longer kept. Sent again, it is refused. */
export interface PastRestart {
  requestId: string;
  requestedAt: string;
}

const MAX_PAST_RESTARTS = 1_000;
const PAST_RESTART_MS = 30 * 24 * 60 * 60_000;

export const PAST_RESTART_REFUSAL =
  "This restart was already asked for before, and its outcome is no longer kept. Nothing was restarted again.";

/**
 * Adds a job, newest first. The jobs beyond the bound leave their request
 * behind, which is forgotten only past a bound of its own and after 30 days:
 * null when there is no room for one more until then.
 */
export function keepRestartJob(
  kept: { jobs: readonly HostRestartJob[]; past: readonly PastRestart[] },
  job: HostRestartJob,
  nowMs: number,
): { jobs: HostRestartJob[]; past: PastRestart[] } | null {
  const jobs = [job, ...kept.jobs];
  const past = [
    ...jobs
      .splice(MAX_HOST_RESTART_JOBS)
      .map(({ requestId, requestedAt }) => ({ requestId, requestedAt })),
    ...kept.past,
  ];
  const forgotten = past.splice(MAX_PAST_RESTARTS);
  const recent = forgotten.some(
    ({ requestedAt }) => nowMs - Date.parse(requestedAt) < PAST_RESTART_MS,
  );
  return recent ? null : { jobs, past };
}

export function cancelRestartJob(
  job: HostRestartJob | undefined,
  jobId: string,
  at: string,
): { job: HostRestartJob } | { code: "busy" | "not-found"; refusal: string } {
  if (!job || job.id !== jobId || !isActiveHostRestart(job)) {
    return { code: "not-found", refusal: "That restart is not in progress" };
  }
  if (!isCancellableHostRestart(job)) {
    return { code: "busy", refusal: "Orkestrator is already restarting" };
  }
  return { job: { ...job, state: "cancelled", updatedAt: at, completedAt: at } };
}

/** The job after a report, or null when the report is stale or out of order. */
export function reportedRestartJob(
  job: HostRestartJob | undefined,
  report: HostRestartReport,
  at: string,
): HostRestartJob | null {
  if (!job || job.id !== report.jobId || !isActiveHostRestart(job)) return null;
  if (job.state === "restarting" && report.state !== "failed") return null;
  if (job.state === report.state) return null;
  const failed = report.state === "failed";
  return {
    ...job,
    state: report.state,
    error: failed ? bounded(report.error ?? "The restart failed") : null,
    updatedAt: at,
    completedAt: failed ? at : null,
  };
}

/**
 * What to know about a restart beside that it happened: another reason for
 * it, a return so late that it was already given up on, or another version,
 * such as an app that installed an update as it quit.
 */
function settlementNote(
  job: HostRestartJob,
  { startedAt, version }: { startedAt: string; version: string },
): string | null {
  const awayMs = Date.parse(startedAt) - Date.parse(job.updatedAt);
  const notes = [
    job.state === "restarting"
      ? null
      : "Orkestrator restarted for another reason before this restart began.",
    job.state === "restarting" && awayMs > HOST_RESTART_RETURN_MS
      ? `It came back only after ${Math.round(awayMs / 60_000)} minutes, so someone may have started it by hand.`
      : null,
    version === job.fromVersion
      ? null
      : `The version changed from ${job.fromVersion} to ${version}.`,
  ].filter((note) => note !== null);
  return notes.length > 0 ? notes.join(" ") : null;
}

/** A request an earlier process left: this process running is its outcome. */
export function settledRestartJob(
  job: HostRestartJob,
  now: { at: string; startedAt: string; version: string },
): HostRestartJob {
  const note = settlementNote(job, now);
  return {
    ...job,
    state: "succeeded",
    startedAt: now.startedAt,
    version: now.version,
    error: null,
    ...(note ? { note } : {}),
    updatedAt: now.at,
    completedAt: now.at,
  };
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function normalizeRestartJob(value: unknown): HostRestartJob | null {
  if (value === null || typeof value !== "object") return null;
  const job = value as Record<string, unknown>;
  const { id, requestId, requestedAt, fromStartedAt, fromVersion } = job;
  if (!isHostMaintenanceId(id) || !isHostMaintenanceId(requestId)) return null;
  if (!HOST_RESTART_JOB_STATES.includes(job.state as HostRestartJobState)) return null;
  if (
    typeof requestedAt !== "string" ||
    typeof fromStartedAt !== "string" ||
    typeof fromVersion !== "string"
  )
    return null;
  return {
    id,
    requestId,
    state: job.state as HostRestartJobState,
    drain: job.drain === "now" ? "now" : "when-idle",
    idleDeadline: text(job.idleDeadline),
    fromStartedAt,
    fromVersion,
    startedAt: text(job.startedAt),
    version: text(job.version),
    error: text(job.error),
    ...(typeof job.note === "string" ? { note: job.note } : {}),
    requestedAt,
    updatedAt: text(job.updatedAt) ?? requestedAt,
    completedAt: text(job.completedAt),
  };
}

export function normalizeRestartJobs(value: unknown): HostRestartJob[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_HOST_RESTART_JOBS).flatMap((entry) => normalizeRestartJob(entry) ?? []);
}

export function normalizePastRestarts(value: unknown): PastRestart[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, MAX_PAST_RESTARTS).flatMap((entry: unknown) => {
    const { requestId, requestedAt } = (entry ?? {}) as Record<string, unknown>;
    return isHostMaintenanceId(requestId) && typeof requestedAt === "string"
      ? [{ requestId, requestedAt }]
      : [];
  });
}
