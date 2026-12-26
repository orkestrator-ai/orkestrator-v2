import { useEffect } from "react";
import { preloadBugReportSheet } from "@/components/bug-report/LazyBugReportSheetHost";
import { preloadCreateEnvironmentDialog } from "@/components/environments/LazyCreateEnvironmentFlowDialog";
import { preloadProjectCopyDialog } from "@/components/federation/LazyProjectCopyDialog";
import { preloadFilesPanel } from "@/components/files-panel/LazyFilesPanel";
import { preloadGitHubCliSetup } from "@/components/github/LazyGitHubCliSetup";
import { preloadHostPathPickerDialog } from "@/components/host-path/LazyHostPathPickerDialog";
import { preloadProjectSearch } from "@/components/sidebar/LazyProjectSearchBar";
import { preloadTerminalPortalHost } from "@/components/terminal/LazyTerminalPortalHost";
import { runIdlePreloads, type IdlePreload } from "@/lib/idle-preload";
import { preloadTerminalFonts } from "@/lib/terminal-fonts";
import { ACTION_BAR_DIALOGS } from "./action-bar-dialogs";
import { preloadWorkspaceShell } from "./LazyWorkspaceShell";
import { preloadOpenFileDialog } from "./OpenFileDialog";
import { preloadGlobalSettings } from "./lazy-settings-page";

export async function startTerminalFontPreload(): Promise<void> {
  // Start the downloads here without holding up the remaining code preloads.
  void preloadTerminalFonts().catch(() => undefined);
}

/**
 * What the window fetches while idle after its first paint (plan item 1001),
 * most wanted first: ⌘K and ⌘, give no warning to preload on, and New
 * environment, the first terminal and the launch dialogs are the next things
 * a session opens. Each entry fetches bundled code or a bundled asset (the
 * terminal font); none reads from the backend. Plan item 3003 moved the files panel, the bug-report
 * sheet and the host folder, project copy and GitHub sign-in dialogs out of
 * the shell and added them at the end, so their first open does not wait,
 * and put the terminal font beside the terminal code so the first terminal
 * usually opens with its face already loaded. The toolbar and workspace come
 * first: a wide window already has them, and a narrow one needs them for the
 * first environment it opens.
 */
export const STARTUP_IDLE_PRELOADS: readonly IdlePreload[] = [
  preloadWorkspaceShell,
  preloadProjectSearch,
  preloadCreateEnvironmentDialog,
  preloadTerminalPortalHost,
  startTerminalFontPreload,
  ACTION_BAR_DIALOGS.review.preload,
  ACTION_BAR_DIALOGS.multiReview.preload,
  ACTION_BAR_DIALOGS.agent.preload,
  preloadGlobalSettings,
  preloadOpenFileDialog,
  preloadFilesPanel,
  preloadBugReportSheet,
  preloadHostPathPickerDialog,
  preloadGitHubCliSetup,
  preloadProjectCopyDialog,
];

/** Runs the idle list once the shell has painted; stops it on unmount. */
export function useStartupIdlePreloads(): void {
  useEffect(() => runIdlePreloads(STARTUP_IDLE_PRELOADS), []);
}
