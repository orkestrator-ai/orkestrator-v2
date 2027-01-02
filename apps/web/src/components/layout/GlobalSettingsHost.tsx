import { useCallback, useEffect } from "react";
import { LazyDialogLoadingFallback, LazyLoadBoundary } from "@/components/LazyLoadBoundary";
import { useAccountMachineStore } from "@/components/settings/account-machine";
import { isModalDialogOpen, onAppShortcut } from "@/lib/app-shortcuts";
import { onGlobalSettingsCloseRequest, onGlobalSettingsRequest } from "@/lib/settings-navigation";
import { useGlobalSettingsStore } from "@/stores/globalSettingsStore";
import { LazySettingsPage } from "./lazy-settings-page";

/**
 * Close Settings. The next visit follows the machine on screen again, rather
 * than the one picked in the Settings header this time.
 */
function closeGlobalSettings(): void {
  useGlobalSettingsStore.getState().close();
  useAccountMachineStore.getState().choose(undefined);
}

/**
 * Renders the global Settings page wherever it was asked for: the sidebar,
 * ⌘, (the `open-settings` app shortcut, which the desktop menu's Settings…
 * also sends), and every `requestGlobalSettings` deep link. `AppShell` mounts
 * it outside both layouts, so Settings outlive the mobile drawer that opened
 * them and a window crossing the mobile breakpoint.
 */
export function GlobalSettingsHost() {
  const open = useGlobalSettingsStore((state) => state.open);
  const section = useGlobalSettingsStore((state) => state.section);
  const sectionRequest = useGlobalSettingsStore((state) => state.sectionRequest);

  useEffect(
    () =>
      onGlobalSettingsRequest((next, machine) => {
        if (machine !== undefined) useAccountMachineStore.getState().choose(machine, true);
        useGlobalSettingsStore.getState().openSection(next);
      }),
    [],
  );
  useEffect(
    () =>
      onAppShortcut("open-settings", () => {
        if (!isModalDialogOpen()) useGlobalSettingsStore.getState().show();
      }),
    [],
  );
  useEffect(() => onGlobalSettingsCloseRequest(closeGlobalSettings), []);

  const handleOpenChange = useCallback((next: boolean) => {
    if (next) useGlobalSettingsStore.getState().show();
    else closeGlobalSettings();
  }, []);

  if (!open) return null;
  return (
    <LazyLoadBoundary
      loadingFallback={
        <LazyDialogLoadingFallback
          label="Loading global settings…"
          isLoading={LazySettingsPage.isLoading}
        />
      }
    >
      <LazySettingsPage
        open
        onOpenChange={handleOpenChange}
        defaultSection={section}
        sectionRequest={sectionRequest}
      />
    </LazyLoadBoundary>
  );
}
