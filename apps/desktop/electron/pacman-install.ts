import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** electron-builder's record, in a pacman package's resources, of the package it built. */
const PACKAGE_TYPE_FILE = "package-type";
/** Held while pacman changes packages. */
const PACMAN_LOCK = "/var/lib/pacman/db.lck";

/**
 * How long a restart with nobody there waits for pacman before it starts the app.
 * It is shorter than the time the asking side gives the machine to come back.
 */
export const PACMAN_LOCK_WAIT = { path: PACMAN_LOCK, seconds: 5 * 60 };

/**
 * The program to start again in an app that pacman installed; null in any other.
 *
 * Such an app restarts itself when asked, which needs no administrator rights,
 * and leaves its updates to pacman. Read it once at startup: pacman may replace
 * the files while the app runs, and the new version is then what starts here.
 */
export function pacmanExecutable(app: {
  isPackaged: boolean;
  runtimeFlavor: string;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  resourcesPath: string;
  execPath: string;
}): string | null {
  if (app.platform !== "linux" || !app.isPackaged || app.runtimeFlavor !== "production")
    return null;
  // An AppImage is packed from the same folder. Another program's APPDIR says nothing.
  const { APPDIR } = app.env;
  if (APPDIR && app.resourcesPath.startsWith(`${path.resolve(APPDIR)}/`)) return null;
  try {
    const type = readFileSync(path.join(app.resourcesPath, PACKAGE_TYPE_FILE), "utf8");
    return type.trim() === "pacman" ? app.execPath : null;
  } catch {
    return null;
  }
}

/** Throws when the app, once closed, could not be started again now. */
export function assertPacmanAppCanStart(executable: string, lock = PACMAN_LOCK): void {
  if (existsSync(lock)) {
    throw new Error(
      `pacman is changing packages on this machine, or an interrupted run left its lock behind, so the app was not closed. Ask again when pacman has finished. If pacman is not running there, remove ${lock} on the machine first.`,
    );
  }
  try {
    accessSync(executable, constants.X_OK);
  } catch {
    throw new Error(
      "The app's program is no longer where pacman installed it, so the app was not closed. Install the package again first.",
    );
  }
}
