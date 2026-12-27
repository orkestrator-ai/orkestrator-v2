import { describe, expect, test } from "bun:test";
import { preloadBugReportSheet } from "@/components/bug-report/LazyBugReportSheetHost";
import { preloadCreateEnvironmentDialog } from "@/components/environments/LazyCreateEnvironmentFlowDialog";
import { preloadProjectCopyDialog } from "@/components/federation/LazyProjectCopyDialog";
import { preloadFilesPanel } from "@/components/files-panel/LazyFilesPanel";
import { preloadGitHubCliSetup } from "@/components/github/LazyGitHubCliSetup";
import { preloadHostPathPickerDialog } from "@/components/host-path/LazyHostPathPickerDialog";
import { preloadProjectSearch } from "@/components/sidebar/LazyProjectSearchBar";
import { preloadTerminalPortalHost } from "@/components/terminal/LazyTerminalPortalHost";
import { ACTION_BAR_DIALOGS } from "./action-bar-dialogs";
import { preloadWorkspaceShell } from "./LazyWorkspaceShell";
import { preloadOpenFileDialog } from "./OpenFileDialog";
import { preloadGlobalSettings } from "./lazy-settings-page";
import { STARTUP_IDLE_PRELOADS, startTerminalFontPreload } from "./startup-preloads";

describe("STARTUP_IDLE_PRELOADS", () => {
  // Plan item 1001: the order the idle list fetches in, most wanted first.
  // Plan item 3003: what left the shell follows, so its first open does not wait.
  test("lists the workspace, the palette, New environment, the terminal host, the launch dialogs, Settings, Open file, then what 3003 moved out of the shell", () => {
    expect(STARTUP_IDLE_PRELOADS).toEqual([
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
    ]);
  });

  test("the font step completes while both font downloads are still pending", async () => {
    const descriptor = Object.getOwnPropertyDescriptor(document, "fonts");
    const fonts = Promise.withResolvers<unknown[]>();
    const requests: string[] = [];
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        load(font: string) {
          requests.push(font);
          return fonts.promise;
        },
      },
    });
    try {
      let nextCodePreload = false;
      void startTerminalFontPreload().then(() => {
        nextCodePreload = true;
      });
      await Promise.resolve();
      expect(requests).toHaveLength(2);
      expect(nextCodePreload).toBe(true);
    } finally {
      fonts.resolve([]);
      if (descriptor) Object.defineProperty(document, "fonts", descriptor);
      else Reflect.deleteProperty(document, "fonts");
    }
  });
});
