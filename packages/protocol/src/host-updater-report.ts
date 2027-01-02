/**
 * Reads what an update's executor reports (`HostUpdaterReport`). Only a backend
 * receives these, so the check is not in `host-maintenance.ts`, which the
 * renderer loads at start-up.
 */
import {
  HOST_MAINTENANCE_LIMITS,
  HOST_UPDATER_REPORTED_JOB_STATES,
  isHostMaintenanceId,
  isHostUpdateChannel,
  isHostVersion,
  type HostUpdaterReport,
  type HostUpdaterReportedJobState,
} from "./host-maintenance.js";
import { HOST_RESTART_REPORTED_STATES, type HostRestartReportedState } from "./host-restart.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function boundedText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Validates an executor report; null when it is malformed. */
export function parseHostUpdaterReport(value: unknown): HostUpdaterReport | null {
  if (!isRecord(value)) return null;
  if (value.type === "ready") return { type: "ready" };
  if (value.type === "restart") {
    if (!isHostMaintenanceId(value.jobId)) return null;
    if (!HOST_RESTART_REPORTED_STATES.includes(value.state as HostRestartReportedState)) {
      return null;
    }
    const error = boundedText(value.error, HOST_MAINTENANCE_LIMITS.errorMaxChars);
    return {
      type: "restart",
      jobId: value.jobId,
      state: value.state as HostRestartReportedState,
      ...(error ? { error } : {}),
    };
  }
  if (value.type === "check") {
    if (!isTimestamp(value.checkedAt)) return null;
    if (value.latestVersion !== null && !isHostVersion(value.latestVersion)) return null;
    if (value.updateAvailable !== null && typeof value.updateAvailable !== "boolean") return null;
    if (value.checkRequestId !== undefined && !isHostMaintenanceId(value.checkRequestId))
      return null;
    if (value.channel !== undefined && !isHostUpdateChannel(value.channel)) return null;
    return {
      type: "check",
      latestVersion: value.latestVersion,
      updateAvailable: value.updateAvailable,
      checkedAt: value.checkedAt,
      error: boundedText(value.error, HOST_MAINTENANCE_LIMITS.errorMaxChars),
      ...(value.checkRequestId !== undefined ? { checkRequestId: value.checkRequestId } : {}),
      ...(value.channel !== undefined ? { channel: value.channel } : {}),
    };
  }
  if (value.type === "job") {
    if (!isHostMaintenanceId(value.jobId)) return null;
    if (!HOST_UPDATER_REPORTED_JOB_STATES.includes(value.state as HostUpdaterReportedJobState)) {
      return null;
    }
    const report: Extract<HostUpdaterReport, { type: "job" }> = {
      type: "job",
      jobId: value.jobId,
      state: value.state as HostUpdaterReportedJobState,
    };
    if (value.progressPercent !== undefined) {
      if (typeof value.progressPercent !== "number" || !Number.isFinite(value.progressPercent)) {
        return null;
      }
      report.progressPercent = Math.min(100, Math.max(0, Math.round(value.progressPercent)));
    }
    if (value.targetVersion !== undefined) {
      if (!isHostVersion(value.targetVersion)) return null;
      report.targetVersion = value.targetVersion;
    }
    if (value.restartAt !== undefined) {
      if (!isTimestamp(value.restartAt)) return null;
      report.restartAt = value.restartAt;
    }
    const error = boundedText(value.error, HOST_MAINTENANCE_LIMITS.errorMaxChars);
    if (error) report.error = error;
    return report;
  }
  return null;
}
