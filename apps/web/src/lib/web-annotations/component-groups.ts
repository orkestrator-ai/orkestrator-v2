/**
 * Renderer side of shared-component groups (to-do 8339, retired).
 *
 * Groups are a view of notes read from the backend
 * (`web_annotation_component_groups`); the renderer never counts them
 * itself. Reads are keyed by the environment's sync revision, so a change
 * anywhere refetches them, and concurrent identical reads share one call.
 */
import {
  WEB_ANNOTATION_COMMANDS,
  webAnnotationPageKey,
  type WebAnnotationComponentGroupFilter,
  type WebAnnotationComponentGroupsResult,
  type WebAnnotationSharedComponent,
  type WebAnnotationSummary,
} from "@orkestrator/protocol/web-annotations";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import type { BrowserAnnotationPanelFilter } from "@/types/paneLayout";
import { webAnnotationCommand } from "./client";

/** The panel filter's cross-page part: what the Components scope and chips read with. */
export function componentGroupFilter(
  filter: BrowserAnnotationPanelFilter,
): WebAnnotationComponentGroupFilter {
  return {
    state: filter.state,
    ...(filter.destinationTabId ? { destinationTabId: filter.destinationTabId } : {}),
    ...(filter.importedOnly ? { importedOnly: true } : {}),
    ...(filter.includeArchived ? { includeArchived: true } : {}),
  };
}

export interface ComponentGroupQuery {
  key?: string;
  select?: boolean;
  cursor?: string;
  filter: WebAnnotationComponentGroupFilter;
}

export function componentGroupQueryKey(query: ComponentGroupQuery): string {
  const filter = query.filter;
  return JSON.stringify([
    query.key ?? null,
    query.select === true,
    query.cursor ?? null,
    filter.state ?? "open",
    filter.destinationTabId ?? null,
    filter.importedOnly ?? false,
    filter.includeArchived ?? false,
    filter.includeHidden ?? false,
  ]);
}

const MAX_CACHED = 200;
let caches = new WeakMap<
  NodeScope | object,
  Map<string, Promise<WebAnnotationComponentGroupsResult>>
>();
const NO_SCOPE = {};

/**
 * One read per environment, query and revision; identical concurrent reads
 * (several chips for one component) share it. A failed read is not kept.
 */
export function readComponentGroups(
  environmentId: string,
  query: ComponentGroupQuery,
  snapshot: { generation: string | null; revision: number; connection: number },
  scope?: NodeScope,
): Promise<WebAnnotationComponentGroupsResult> {
  let cache = caches.get(scope ?? NO_SCOPE);
  if (!cache) {
    cache = new Map();
    caches.set(scope ?? NO_SCOPE, cache);
  }
  const key = `${environmentId}\0${snapshot.generation ?? ""}\0${snapshot.revision}\0${snapshot.connection}\0${componentGroupQueryKey(query)}`;
  const cached = cache.get(key);
  if (cached) return cached;
  if (cache.size >= MAX_CACHED) cache.clear();
  const promise = webAnnotationCommand(
    WEB_ANNOTATION_COMMANDS.componentGroups,
    {
      environmentId,
      filter: query.filter,
      ...(query.key ? { key: query.key } : {}),
      ...(query.select ? { select: true } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
    },
    undefined,
    scope,
  );
  cache.set(key, promise);
  promise.catch(() => {
    if (cache.get(key) === promise) cache.delete(key);
  });
  return promise;
}

/** Test seam: forget every scope's reads. */
export function resetComponentGroupReadsForTests() {
  caches = new WeakMap();
}

/** The group a tray selection came from, for its automatic framing. */
export interface GroupSelectionOrigin {
  key: string;
  name: string;
  path: string;
  /** Filtered group totals when it was selected. */
  notes: number;
  pages: number;
  eligibleNotes: number;
  eligiblePages: number;
}

export function distinctPages(items: readonly Pick<WebAnnotationSummary, "page">[]): number {
  return new Set(items.map((item) => webAnnotationPageKey(item.page))).size;
}

/**
 * Automatic source-hint framing holds only while the included notes all
 * carry the group's key and span at least two pages. Adding a note with
 * another or no key, or dropping to one page, clears it.
 */
export function automaticSharedComponent(
  origin: GroupSelectionOrigin | null,
  included: readonly Pick<WebAnnotationSummary, "page" | "component">[],
): Extract<WebAnnotationSharedComponent, { source: "source-hint" }> | null {
  if (!origin || included.length < 2) return null;
  if (!included.every((item) => item.component?.key === origin.key)) return null;
  if (distinctPages(included) < 2) return null;
  return { source: "source-hint", key: origin.key };
}
