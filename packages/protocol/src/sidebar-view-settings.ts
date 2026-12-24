/**
 * The choices of the sidebar's sort menu, stored by the backend so every
 * client that connects to it shows the same list and a client that lost its
 * own storage (a phone) gets them back.
 *
 * Only what the user chose is stored: a field that is absent takes its value
 * from `SIDEBAR_VIEW_DEFAULTS`, so a default can change without a migration.
 * Browser-safe.
 */
import { ACTIVITY_SORT_ORDERS, type ActivitySortOrder } from "./environment-activity-order.js";

export interface SidebarViewSettings {
  /** "Sort environments": under their projects, or one list by activity. */
  environmentSortMode: "project" | "activity";
  /**
   * "Order projects": `recent` puts the project most recently interacted with
   * first; `manual` keeps the order the user dragged them into.
   */
  projectSortOrder: "recent" | "manual";
  /** "Order", of the activity list. */
  activitySortOrder: ActivitySortOrder;
  /** "Order environments": each machine's together, or by hand. */
  environmentOrdering: "machine" | "manual";
  /** "Sidebar view": the full list (`repository`), or compact. */
  grouping: "repository" | "compact";
}

export const SIDEBAR_VIEW_DEFAULTS: Readonly<SidebarViewSettings> = Object.freeze({
  environmentSortMode: "project",
  projectSortOrder: "recent",
  activitySortOrder: "priority",
  environmentOrdering: "machine",
  grouping: "repository",
});

const VALUES: { readonly [K in keyof SidebarViewSettings]: readonly SidebarViewSettings[K][] } = {
  environmentSortMode: ["project", "activity"],
  projectSortOrder: ["recent", "manual"],
  activitySortOrder: ACTIVITY_SORT_ORDERS,
  environmentOrdering: ["machine", "manual"],
  grouping: ["repository", "compact"],
};

export const SIDEBAR_VIEW_FIELDS = Object.keys(VALUES) as readonly (keyof SidebarViewSettings)[];

/** The known fields of an untrusted value that hold a value this build knows. */
export function normalizeSidebarViewSettings(value: unknown): Partial<SidebarViewSettings> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const settings: Record<string, unknown> = {};
  for (const field of SIDEBAR_VIEW_FIELDS) {
    if ((VALUES[field] as readonly unknown[]).includes(record[field])) {
      settings[field] = record[field];
    }
  }
  return settings as Partial<SidebarViewSettings>;
}

/** The stored choices, with a revision that moves on every change (0: none stored). */
export interface SidebarViewSettingsSnapshot {
  revision: number;
  settings: Partial<SidebarViewSettings>;
}

export function parseSidebarViewSettingsSnapshot(
  value: unknown,
): SidebarViewSettingsSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Number.isSafeInteger(record.revision) || (record.revision as number) < 0) return null;
  return {
    revision: record.revision as number,
    settings: normalizeSidebarViewSettings(record.settings),
  };
}
