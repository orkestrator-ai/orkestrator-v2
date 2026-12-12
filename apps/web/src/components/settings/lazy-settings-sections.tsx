import { LazyLoadBoundary, LazyLoadInlineErrorFallback } from "@/components/LazyLoadBoundary";
import { lazyWithPreload, type PreloadableLazy } from "@/components/lazy-with-preload";
import { Skeleton } from "@/components/ui/skeleton";
import type { GlobalSettingsSection } from "@/lib/settings-navigation";
import { cn } from "@/lib/utils";
import type { ComponentProps, ComponentType } from "react";
import { SETTINGS_PAGE_DEFAULT_WIDTH_CLASS } from "./SettingsPageLayout";

/**
 * The Settings sections with a component of their own, each loaded on demand
 * (network-bytes ticket 2021). The Settings shell, its search catalogue and
 * the general settings form (the default section, which also draws most of
 * the other menu entries) stay in the page's chunk, so the idle preload of
 * Settings fetches those and nothing a section alone needs. Search covers
 * every section from the catalogue, whether or not its code has loaded;
 * opening a result loads the section, and `waitForSettingField` keeps waiting
 * while the section's skeleton is on screen.
 */
export const LAZY_SETTINGS_SECTIONS = {
  machines: lazyWithPreload(
    async () => (await import("./machines/MachinesSettings")).MachinesSettings,
  ),
  "disk-usage": lazyWithPreload(
    async () => (await import("./DiskUsageSettings")).DiskUsageSettings,
  ),
  usage: lazyWithPreload(async () => (await import("./usage/UsageSettings")).UsageSettings),
  capabilities: lazyWithPreload(
    async () => (await import("./capabilities/CapabilitiesSettings")).CapabilitiesSettings,
  ),
  mcp: lazyWithPreload(async () => (await import("./McpSettings")).McpSettings),
  "mcp-servers": lazyWithPreload(
    async () => (await import("./mcp-servers/ProviderMcpSettings")).ProviderMcpSettings,
  ),
  messaging: lazyWithPreload(async () => (await import("./MessagingSettings")).MessagingSettings),
  schedules: lazyWithPreload(async () => (await import("./SchedulesSettings")).SchedulesSettings),
  "self-improvement": lazyWithPreload(
    async () => (await import("./SelfImprovementSettings")).SelfImprovementSettings,
  ),
  permissions: lazyWithPreload(
    async () => (await import("./PermissionsSettings")).PermissionsSettings,
  ),
  credentials: lazyWithPreload(
    async () => (await import("./CredentialsSettings")).CredentialsSettings,
  ),
  docker: lazyWithPreload(
    async () => (await import("@/components/docker/DockerSettings")).DockerSettings,
  ),
  sounds: lazyWithPreload(async () => (await import("./SoundsSettings")).SoundsSettings),
} satisfies Partial<Record<GlobalSettingsSection, PreloadableLazy<any>>>;

export type LazySettingsSection = keyof typeof LAZY_SETTINGS_SECTIONS;

export function isLazySettingsSection(section: string): section is LazySettingsSection {
  return Object.hasOwn(LAZY_SETTINGS_SECTIONS, section);
}

/** Fetches a section's code without rendering it; a failure is retried on render. */
export function preloadSettingsSection(section: string): Promise<unknown> {
  if (!isLazySettingsSection(section)) return Promise.resolve();
  return LAZY_SETTINGS_SECTIONS[section].preload().catch(() => undefined);
}

/**
 * Marks a section whose code is still loading; field navigation waits while it
 * is shown (`SECTION_LOADING_SELECTOR` in `search/field-navigation.ts`).
 */
export const SETTINGS_SECTION_LOADING_ATTRIBUTE = "data-settings-section-loading";

const FIELD_ROWS = ["w-2/5", "w-1/3", "w-1/2", "w-2/5"];

/** A section's heading, description and a few field rows, sized like a section page. */
export function SettingsSectionSkeleton({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-label={`Loading ${label}`}
      {...{ [SETTINGS_SECTION_LOADING_ATTRIBUTE]: "" }}
      className={cn("space-y-6 py-1", SETTINGS_PAGE_DEFAULT_WIDTH_CLASS)}
    >
      <div className="space-y-2">
        <Skeleton className="h-6 w-48" />
        <Skeleton className="h-4 w-3/4" />
      </div>
      {FIELD_ROWS.map((width, index) => (
        <div key={index} className="space-y-2 rounded-md border border-zinc-800/80 p-4">
          <Skeleton className={cn("h-4", width)} />
          <Skeleton className="h-3 w-2/3" />
          <Skeleton className="h-8 w-full" />
        </div>
      ))}
    </div>
  );
}

/** One lazy section behind its skeleton, with a scoped error and retry if its code cannot load. */
export function LazySettingsSectionView<S extends LazySettingsSection>({
  section,
  label,
  props,
}: {
  section: S;
  label: string;
  props?: ComponentProps<(typeof LAZY_SETTINGS_SECTIONS)[S]>;
}) {
  const Section = LAZY_SETTINGS_SECTIONS[section] as ComponentType<Record<string, unknown>>;
  return (
    <div className="relative min-h-64">
      <LazyLoadBoundary
        loadingFallback={<SettingsSectionSkeleton label={label} />}
        renderError={(details) => <LazyLoadInlineErrorFallback {...details} />}
        resetKeys={[section]}
      >
        <Section {...(props as Record<string, unknown> | undefined)} />
      </LazyLoadBoundary>
    </div>
  );
}
