import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { assertPacmanAppCanStart } from "./pacman-install.js";
import { clearRemoteRelaunchMarker, writeRemoteRelaunchMarker } from "./remote-relaunch.js";

const log = createLogger("updater");

/**
 * Restarts the app because another device or a coordinator asked.
 *
 * It only begins to quit. An app that pacman installed stays open, and this
 * throws why, when it could not come back: nobody may be there to start it.
 */
export async function restartWhenAsked(options: {
  jobId: string;
  version: string;
  dataDir: string;
  /** Set in an app that pacman installed. `relaunch` throws when it cannot be relied on. */
  pacman: { program: string; lock?: string; relaunch: () => void } | null;
  /** Installs a downloaded update instead; false when there is none. */
  restartIntoStaged(): Promise<boolean>;
  scheduleRelaunch(relaunch?: () => void): void;
  notify(): void;
  quit(): void;
}): Promise<void> {
  const { jobId, version, dataDir, pacman } = options;
  if (pacman) assertPacmanAppCanStart(pacman.program, pacman.lock);
  await writeRemoteRelaunchMarker(dataDir, { jobId, version }).catch((error: unknown) =>
    log.warn("remote.relaunch-prepare-failed", { error: formatLogError(error) }),
  );
  if (pacman) {
    try {
      options.scheduleRelaunch(pacman.relaunch);
    } catch (error) {
      // The next start is then an ordinary one, with someone there.
      clearRemoteRelaunchMarker(dataDir);
      throw error;
    }
    options.notify();
  } else {
    options.notify();
    if (await options.restartIntoStaged()) return;
    options.scheduleRelaunch();
  }
  options.quit();
}
