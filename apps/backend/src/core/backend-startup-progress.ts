/**
 * Writes the backend's startup progress lines. The line format and the phase
 * list are shared with the desktop in `@orkestrator/protocol/backend-startup`.
 */
import {
  backendStartupLine,
  backendUpgradeLine,
  type BackendStartupPhase,
  type DatabaseUpgradeListener,
} from "@orkestrator/protocol/backend-startup";

export {
  BACKEND_STARTUP_LINE_TYPE,
  BACKEND_STARTUP_PHASES,
  backendStartupLine,
  parseBackendStartupLine,
  type BackendStartupPhase,
} from "@orkestrator/protocol/backend-startup";

export type BackendStartupProgress = (phase: BackendStartupPhase) => void;

/** Reports each phase once, in the order reached; a repeat is dropped. */
export function createBackendStartupProgress(
  write: (text: string) => void,
): BackendStartupProgress {
  const reached = new Set<BackendStartupPhase>();
  return (phase) => {
    if (reached.has(phase)) return;
    reached.add(phase);
    write(backendStartupLine(phase));
  };
}

/**
 * Reports a database upgrade on stdout, for the desktop, and to `record`, for
 * the service launcher. A migration never returns to the event loop, so `write`
 * has to hand the line over before it returns: Bun's `process.stdout.write`
 * does, unless the reader has stopped draining.
 */
export function createDatabaseUpgradeReporter(
  write: (text: string) => void,
  record?: DatabaseUpgradeListener,
): DatabaseUpgradeListener {
  return (progress) => {
    write(backendUpgradeLine(progress));
    record?.(progress);
  };
}
