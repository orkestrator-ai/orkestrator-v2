import { createContext, useContext } from "react";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { useOptionalNodeScope } from "@/lib/node-scope/providers";
import { toast } from "sonner";

/**
 * The window's startup check in progress, if any: the connection still
 * resolving, the file access walk, Docker's first answer, CLI tools, or a remote window still
 * connecting (UI-performance item 2002, LA-1). The title bar shows it instead
 * of a full-window overlay. `null` once nothing is being checked. A check that
 * needs a decision (a missing permission, Docker or a CLI missing) still opens
 * its own panel or dialog; this never says a check passed.
 */
export const StartupStatusContext = createContext<string | null>(null);

export function useStartupStatus(): string | null {
  return useContext(StartupStatusContext);
}

/** The command scope that is still waiting for its host permission decision. */
export const StartupBlockedScopeContext = createContext<NodeScope | null>(null);

export function useStartupActionsAllowed(): boolean {
  const blockedScope = useContext(StartupBlockedScopeContext);
  const scope = useOptionalNodeScope();
  return !blockedScope || (scope !== null && scope !== blockedScope);
}

export function warnStartupActionsBlocked(): void {
  toast.warning("Startup checks are still required", {
    description: "Wait for the connection and file access checks before starting a worktree.",
  });
}
