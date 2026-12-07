import { lazyWithPreload } from "@/components/lazy-with-preload";

/**
 * The global Settings page, loaded on first use (plan item 2003). A module of
 * its own so the Settings triggers can start the fetch on intent (plan item
 * 1001) without importing the host and its stores.
 */
export const LazySettingsPage = lazyWithPreload(
  async () => (await import("@/components/settings/SettingsPage")).SettingsPage,
);

/** Fetches the Settings page's code without rendering it. */
export function preloadGlobalSettings(): Promise<unknown> {
  return LazySettingsPage.preload();
}
