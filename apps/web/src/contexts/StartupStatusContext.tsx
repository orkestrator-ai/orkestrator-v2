import { createContext, useContext } from "react";

/**
 * The window's startup check in progress, if any: the connection still
 * resolving, Docker's first answer, the CLI tools, or a remote window still
 * connecting (UI-performance item 2002, LA-1). The title bar shows it instead
 * of a full-window overlay. `null` once nothing is being checked. A check that
 * needs a decision (a missing permission, Docker or a CLI missing) still opens
 * its own panel or dialog; this never says a check passed.
 */
export const StartupStatusContext = createContext<string | null>(null);

export function useStartupStatus(): string | null {
  return useContext(StartupStatusContext);
}
