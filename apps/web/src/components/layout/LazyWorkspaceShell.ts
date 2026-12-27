import { useSyncExternalStore } from "react";
import { lazyWithPreload } from "@/components/lazy-with-preload";

const listeners = new Set<() => void>();
let shellLoaded = false;

async function loadWorkspaceShell() {
  const shell = await import("./workspace-shell");
  shellLoaded = true;
  for (const listener of Array.from(listeners)) listener();
  return shell;
}

export const LoadedActionBar = lazyWithPreload(async () => (await loadWorkspaceShell()).ActionBar);
export const LoadedTerminalContainer = lazyWithPreload(
  async () => (await loadWorkspaceShell()).TerminalContainer,
);

/**
 * Fetches the toolbar and workspace code. `renderer-entry.tsx` calls it before
 * the first render of a wide window, which shows the toolbar at once; a narrow
 * one fetches it while idle, or when an environment or the tools are opened.
 */
export function preloadWorkspaceShell(): Promise<unknown> {
  return Promise.all([LoadedActionBar.preload(), LoadedTerminalContainer.preload()]);
}

/** Whether the workspace code has arrived; re-renders the caller when it does. */
export function useWorkspaceShellLoaded(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => shellLoaded,
  );
}
