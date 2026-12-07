import { describe, expect, test } from "bun:test";
import { preloadCreateEnvironmentDialog } from "@/components/environments/LazyCreateEnvironmentFlowDialog";
import { preloadProjectSearch } from "@/components/sidebar/LazyProjectSearchBar";
import { preloadTerminalPortalHost } from "@/components/terminal/LazyTerminalPortalHost";
import { preloadActionBarDialogs } from "./ActionBar.view";
import { preloadGlobalSettings } from "./lazy-settings-page";
import { STARTUP_IDLE_PRELOADS } from "./startup-preloads";

describe("STARTUP_IDLE_PRELOADS", () => {
  // Plan item 1001: the order the idle list fetches in, most wanted first.
  test("lists the palette, New environment, the terminal host, the launch dialogs, then Settings", () => {
    expect(STARTUP_IDLE_PRELOADS).toEqual([
      preloadProjectSearch,
      preloadCreateEnvironmentDialog,
      preloadTerminalPortalHost,
      preloadActionBarDialogs,
      preloadGlobalSettings,
    ]);
  });
});
