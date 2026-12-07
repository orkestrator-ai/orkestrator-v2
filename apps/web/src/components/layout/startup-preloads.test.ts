import { describe, expect, test } from "bun:test";
import { preloadCreateEnvironmentDialog } from "@/components/environments/LazyCreateEnvironmentFlowDialog";
import { preloadProjectSearch } from "@/components/sidebar/LazyProjectSearchBar";
import { preloadTerminalPortalHost } from "@/components/terminal/LazyTerminalPortalHost";
import { ACTION_BAR_DIALOGS } from "./ActionBar.view";
import { preloadOpenFileDialog } from "./OpenFileDialog";
import { preloadGlobalSettings } from "./lazy-settings-page";
import { STARTUP_IDLE_PRELOADS } from "./startup-preloads";

describe("STARTUP_IDLE_PRELOADS", () => {
  // Plan item 1001: the order the idle list fetches in, most wanted first.
  test("lists the palette, New environment, the terminal host, the launch dialogs, Settings, then Open file", () => {
    expect(STARTUP_IDLE_PRELOADS).toEqual([
      preloadProjectSearch,
      preloadCreateEnvironmentDialog,
      preloadTerminalPortalHost,
      ACTION_BAR_DIALOGS.review.preload,
      ACTION_BAR_DIALOGS.multiReview.preload,
      ACTION_BAR_DIALOGS.agent.preload,
      preloadGlobalSettings,
      preloadOpenFileDialog,
    ]);
  });
});
