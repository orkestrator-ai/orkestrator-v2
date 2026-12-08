import type { ConnectionList } from "@orkestrator/protocol/connections";
import type { MacOsPermissionsStatus } from "@orkestrator/protocol/macos-permissions";

/**
 * What the desktop already knows before the first render (UI-performance item
 * 2002, LA-1): the window's connection list and, when main's launch probe
 * found every macOS permission granted, that result. `App` seeds its state
 * from them, so its first frame neither waits on the connection behind a
 * full-window state nor repeats a file-access walk main has just done.
 *
 * Both are read before the render, inside the render's existing budget
 * (`startApp`'s `ready`). Neither is authoritative: `App` still subscribes to
 * the connection list, and "Check again" still walks.
 */
interface StartupHandoff {
  connections: ConnectionList | null;
  macOsPermissions: MacOsPermissionsStatus | null;
}

let handoff: StartupHandoff = { connections: null, macOsPermissions: null };

type HandoffSource = Pick<Window, "orkestrator">;

/** Reads both; resolves when both have settled. Never rejects. */
export async function primeStartupHandoff(target: HandoffSource = window): Promise<void> {
  const launch: StartupHandoff = { connections: null, macOsPermissions: null };
  handoff = launch;
  const api = target.orkestrator;
  const connections = api?.connections;
  const permissions = api?.permissions;
  await Promise.all([
    typeof connections?.list === "function"
      ? connections.list().then(
          (list) => {
            launch.connections = list;
          },
          () => undefined,
        )
      : undefined,
    typeof permissions?.getMacOsHandoff === "function"
      ? permissions.getMacOsHandoff().then(
          (status) => {
            if (status && !status.error && status.missing.length === 0) {
              launch.macOsPermissions = status;
            }
          },
          // An older main has no such route: the renderer walks, as before.
          () => undefined,
        )
      : undefined,
  ]);
}

/** The connection list read before the first render, if it answered in time. */
export function startupConnectionList(): ConnectionList | null {
  return handoff.connections;
}

/** Main's launch result when it found every permission granted, else `null`. */
export function startupMacOsPermissions(): MacOsPermissionsStatus | null {
  return handoff.macOsPermissions;
}

/**
 * Forget both once the first mount has used them: a later remount reads the
 * live sources instead of a launch-time answer.
 */
export function clearStartupHandoff(): void {
  handoff = { connections: null, macOsPermissions: null };
}
