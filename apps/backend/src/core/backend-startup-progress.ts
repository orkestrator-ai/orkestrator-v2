/**
 * Writes the backend's startup progress lines. The line format and the phase
 * list are shared with the desktop in `@orkestrator/protocol/backend-startup`.
 */
import {
  backendStartupLine,
  type BackendStartupPhase,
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
