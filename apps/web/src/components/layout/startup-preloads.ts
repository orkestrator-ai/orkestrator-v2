import { useEffect } from "react";
import { preloadCreateEnvironmentDialog } from "@/components/environments/LazyCreateEnvironmentFlowDialog";
import { preloadProjectSearch } from "@/components/sidebar/LazyProjectSearchBar";
import { preloadTerminalPortalHost } from "@/components/terminal/LazyTerminalPortalHost";
import { runIdlePreloads, type IdlePreload } from "@/lib/idle-preload";
import { preloadActionBarDialogs } from "./ActionBar.view";
import { preloadGlobalSettings } from "./lazy-settings-page";

/**
 * What the window fetches while idle after its first paint (plan item 1001),
 * most wanted first: ⌘K and ⌘, give no warning to preload on, and New
 * environment, the first terminal and the launch dialogs are the next things
 * a session opens. Each entry is a dynamic import of code only; none reads
 * from the backend.
 */
export const STARTUP_IDLE_PRELOADS: readonly IdlePreload[] = [
  preloadProjectSearch,
  preloadCreateEnvironmentDialog,
  preloadTerminalPortalHost,
  preloadActionBarDialogs,
  preloadGlobalSettings,
];

/** Runs the idle list once the shell has painted; stops it on unmount. */
export function useStartupIdlePreloads(): void {
  useEffect(() => runIdlePreloads(STARTUP_IDLE_PRELOADS), []);
}
