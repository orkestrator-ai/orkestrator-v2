import type { HostMaintenanceSnapshot, HostUpdateJob } from "../host-maintenance.js";
import type { HostRestartJob, HostRestartStatus } from "../host-restart.js";

/** A host update job for tests; override what the test is about. */
export function hostUpdateJobFixture(overrides: Partial<HostUpdateJob> = {}): HostUpdateJob {
  return {
    id: "job-1",
    state: "requested",
    fromVersion: "2.21.1",
    requestedVersion: null,
    targetVersion: null,
    drain: "now",
    idleDeadline: null,
    progressPercent: null,
    restartAt: null,
    error: null,
    requestedAt: "2026-10-16T12:00:00.000Z",
    updatedAt: "2026-10-16T12:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

/** A host maintenance snapshot with an available desktop updater and nothing in progress. */
export function hostMaintenanceSnapshotFixture(
  overrides: Partial<HostMaintenanceSnapshot> = {},
): HostMaintenanceSnapshot {
  return {
    revision: 1,
    version: "2.21.1",
    updater: {
      kind: "desktop",
      available: true,
      reason: null,
      latestVersion: null,
      updateAvailable: null,
      checkedAt: null,
      checkError: null,
    },
    checkRequest: null,
    job: null,
    tasks: {},
    nextRelease: null,
    ghChannel: "pinned",
    updateChannel: "stable",
    ...overrides,
  };
}

/** A restart job for tests; override what the test is about. */
export function hostRestartJobFixture(overrides: Partial<HostRestartJob> = {}): HostRestartJob {
  return {
    id: "restart-1",
    requestId: "request-1",
    state: "requested",
    drain: "now",
    idleDeadline: null,
    fromStartedAt: "2026-10-16T08:00:00.000Z",
    fromVersion: "2.21.1",
    startedAt: null,
    version: null,
    error: null,
    requestedAt: "2026-10-16T12:00:00.000Z",
    updatedAt: "2026-10-16T12:00:00.000Z",
    completedAt: null,
    ...overrides,
  };
}

/** A host that can restart Orkestrator, with no request yet. */
export function hostRestartStatusFixture(
  overrides: Partial<HostRestartStatus> = {},
): HostRestartStatus {
  return {
    available: true,
    reason: null,
    byHand: "Quit the Orkestrator app on that machine and open it again.",
    startedAt: "2026-10-16T08:00:00.000Z",
    job: null,
    ...overrides,
  };
}
