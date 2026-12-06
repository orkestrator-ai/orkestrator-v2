import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Loader2 } from "lucide-react";
import {
  WEB_ANNOTATION_COMMANDS,
  WEB_ANNOTATION_REQUEST_STATE_LABELS,
  type WebAnnotationDestinationOption,
  type WebAnnotationSummary,
} from "@orkestrator/protocol/web-annotations";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  useWebAnnotationCache,
  useWebAnnotationList,
  useWebAnnotationScope,
} from "@/hooks/useWebAnnotations";
import { loadWebAnnotationCapture } from "@/lib/web-annotations/assets";
import type { GroupSelectionOrigin } from "@/lib/web-annotations/component-groups";
import { webAnnotationCommand } from "@/lib/web-annotations/client";
import { cn } from "@/lib/utils";
import type { ListQuery } from "@/stores/webAnnotationStore";
import type { BrowserAnnotationPanelFilter } from "@/types/paneLayout";
import {
  anchorStateLabel,
  annotationStateLabel,
  annotationTitle,
  lastActivity,
  pageLabel,
  TARGET_KIND_LABELS,
  viewportLabel,
  type CurrentAnnotationPage,
} from "./format";
import { ComponentChip, ComponentGroupsScope } from "./ComponentGroups";
import { useAnnotationPanel } from "./panel-context";

export const ANNOTATION_PAGE_SIZE = 20;

export const DEFAULT_ANNOTATION_FILTER: BrowserAnnotationPanelFilter = Object.freeze({
  scope: "page",
  state: "open",
});

/** Selection persists across pagination and filters by id. */
export type AnnotationSelection = ReadonlyMap<string, WebAnnotationSummary>;

/**
 * The scope the panel can show: a stored Components scope falls back to This
 * page where the backend does not offer groups (an older backend, or a
 * filter saved by a newer renderer).
 */
export function effectiveAnnotationFilter(
  filter: BrowserAnnotationPanelFilter,
  componentGroups: boolean,
): BrowserAnnotationPanelFilter {
  if (filter.scope === "component" && !componentGroups) {
    const { componentKey: _ignored, ...rest } = filter;
    return { ...rest, scope: "page" };
  }
  return filter;
}

export function listQueryFor(
  filter: BrowserAnnotationPanelFilter,
  currentPage: CurrentAnnotationPage | null,
  cursor: string | null,
): ListQuery | null {
  // The Components scope reads groups, and each group's notes, instead.
  if (filter.scope === "component") return null;
  if (filter.scope === "page" && !currentPage) return null;
  return {
    filter: {
      ...(filter.scope === "page" && currentPage ? { pageKey: currentPage.pageKey } : {}),
      state: filter.state,
      ...(filter.destinationTabId ? { destinationTabId: filter.destinationTabId } : {}),
      ...(filter.importedOnly ? { importedOnly: true } : {}),
      ...(filter.includeArchived ? { includeArchived: true } : {}),
    },
    cursor,
    limit: ANNOTATION_PAGE_SIZE,
  };
}

function destinationLabel(summary: WebAnnotationSummary): string | null {
  const destination = summary.activeRequest?.destination ?? summary.defaultDestination;
  if (!destination) return null;
  return destination.label ?? destination.agent;
}

export function AnnotationList({
  environmentId,
  currentPage,
  filter,
  onFilterChange,
  selection,
  excluded,
  onToggleSelection,
  selectionLimit,
  onOpen,
  canSelect,
  groupOrigin = null,
  onSelectGroup,
}: {
  environmentId: string;
  currentPage: CurrentAnnotationPage | null;
  filter: BrowserAnnotationPanelFilter;
  onFilterChange: (filter: BrowserAnnotationPanelFilter) => void;
  selection: AnnotationSelection;
  excluded: ReadonlySet<string>;
  onToggleSelection: (summary: WebAnnotationSummary, selected: boolean) => void;
  selectionLimit: number;
  onOpen: (annotationId: string) => void;
  canSelect: boolean;
  groupOrigin?: GroupSelectionOrigin | null;
  onSelectGroup?: (items: WebAnnotationSummary[], origin: GroupSelectionOrigin) => void;
}) {
  const { pinResults, features } = useAnnotationPanel();
  const effective = effectiveAnnotationFilter(filter, features.componentGroups);
  return (
    <AnnotationListBody
      environmentId={environmentId}
      currentPage={currentPage}
      filter={effective}
      onFilterChange={onFilterChange}
      selection={selection}
      excluded={excluded}
      onToggleSelection={onToggleSelection}
      selectionLimit={selectionLimit}
      onOpen={onOpen}
      canSelect={canSelect}
      groupOrigin={groupOrigin}
      onSelectGroup={onSelectGroup}
      componentGroups={features.componentGroups}
      pinResults={pinResults}
    />
  );
}

function AnnotationListBody({
  environmentId,
  currentPage,
  filter,
  onFilterChange,
  selection,
  excluded,
  onToggleSelection,
  selectionLimit,
  onOpen,
  canSelect,
  groupOrigin,
  onSelectGroup,
  componentGroups,
  pinResults,
}: {
  environmentId: string;
  currentPage: CurrentAnnotationPage | null;
  filter: BrowserAnnotationPanelFilter;
  onFilterChange: (filter: BrowserAnnotationPanelFilter) => void;
  selection: AnnotationSelection;
  excluded: ReadonlySet<string>;
  onToggleSelection: (summary: WebAnnotationSummary, selected: boolean) => void;
  selectionLimit: number;
  onOpen: (annotationId: string) => void;
  canSelect: boolean;
  groupOrigin: GroupSelectionOrigin | null;
  onSelectGroup?: (items: WebAnnotationSummary[], origin: GroupSelectionOrigin) => void;
  componentGroups: boolean;
  pinResults: ReturnType<typeof useAnnotationPanel>["pinResults"];
}) {
  // Cursor stack: index 0 is the first page.
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  // A new filter or page starts again at page one.
  const resetKey = JSON.stringify([filter, currentPage?.pageKey ?? null]);
  const [cursorsFor, setCursorsFor] = useState(resetKey);
  if (resetKey !== cursorsFor) {
    setCursorsFor(resetKey);
    setCursors([null]);
  }
  const cursor = cursors[cursors.length - 1] ?? null;
  // Registration is keyed by the query's value, so a new object per render is fine.
  const query = listQueryFor(filter, currentPage, cursor);
  const { state, items } = useWebAnnotationList(environmentId, query);
  const cache = useWebAnnotationCache(environmentId);
  const annotationScope = useWebAnnotationScope();
  const componentScope = filter.scope === "component";

  // A cursor from an older snapshot can be rejected: sync has already
  // refetched page one, so restart there.
  if (state?.status === "error" && state.error === "stale-cursor" && cursors.length > 1) {
    setCursors([null]);
  }

  // Viewport labels come from the small capture records (never images),
  // loaded for the visible page only; rows render without waiting for them.
  const captureKey = items.map((item) => item.currentCaptureId).join("|");
  const itemsRef = useRef(items);
  useLayoutEffect(() => {
    itemsRef.current = items;
  });
  useEffect(() => {
    // Keyed by the visible capture ids, not the (per-render) item array.
    for (const item of itemsRef.current) {
      void loadWebAnnotationCapture(environmentId, item.currentCaptureId, annotationScope);
    }
  }, [annotationScope, captureKey, environmentId]);

  const [sessionOptions, setSessionOptions] = useState<WebAnnotationDestinationOption[]>([]);
  const connection = cache.connection;
  useEffect(() => {
    if (!componentScope) return;
    let cancelled = false;
    void webAnnotationCommand(
      WEB_ANNOTATION_COMMANDS.destinations,
      { environmentId },
      undefined,
      annotationScope,
    ).then(
      ({ options }) => {
        if (!cancelled) setSessionOptions(options);
      },
      () => {
        if (!cancelled) setSessionOptions([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [annotationScope, componentScope, connection, environmentId]);

  const summaries = cache.summaries;
  const destinations = useMemo(() => {
    const map = new Map<string, string>();
    if (componentScope) {
      for (const option of sessionOptions) map.set(option.destination.tabId, option.title);
    }
    for (const item of componentScope ? summaries.values() : items) {
      const destination = item.activeRequest?.destination ?? item.defaultDestination;
      if (destination) map.set(destination.tabId, destination.label ?? destination.agent);
    }
    if (filter.destinationTabId && !map.has(filter.destinationTabId)) {
      map.set(filter.destinationTabId, "Selected session");
    }
    return Array.from(map);
  }, [componentScope, filter.destinationTabId, items, sessionOptions, summaries]);

  const visibleIds = new Set(items.map((item) => item.id));
  // The Components scope lists notes per group rather than in this list, so
  // its selection is not "hidden" by the filter.
  const hiddenSelected = componentScope
    ? 0
    : Array.from(selection.keys()).filter((id) => !visibleIds.has(id)).length;
  const pageNumber = cursors.length;
  const total = state?.total ?? 0;
  const firstIndex = (pageNumber - 1) * ANNOTATION_PAGE_SIZE;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/70 px-3 py-2 text-[11px]">
        <label className="flex items-center gap-1">
          <span className="sr-only">Pages</span>
          <select
            aria-label="Pages"
            className="h-6 rounded border border-border/70 bg-input-surface px-1"
            value={filter.scope}
            onChange={(event) => {
              const value = event.target.value;
              const scope = value === "all" || value === "component" ? value : "page";
              const { componentKey: _closed, ...rest } = filter;
              onFilterChange({ ...rest, scope });
            }}
          >
            <option value="page">This page</option>
            <option value="all">All pages</option>
            {componentGroups && <option value="component">Components</option>}
          </select>
        </label>
        <select
          aria-label="Status"
          className="h-6 rounded border border-border/70 bg-input-surface px-1"
          value={filter.state}
          onChange={(event) =>
            onFilterChange({
              ...filter,
              state: event.target.value as BrowserAnnotationPanelFilter["state"],
            })
          }
        >
          <option value="open">Open</option>
          <option value="resolved">Resolved</option>
          <option value="all">All states</option>
        </select>
        <select
          aria-label="Destination"
          className="h-6 max-w-32 rounded border border-border/70 bg-input-surface px-1"
          value={filter.destinationTabId ?? ""}
          onChange={(event) =>
            onFilterChange({
              ...filter,
              ...(event.target.value
                ? { destinationTabId: event.target.value }
                : { destinationTabId: undefined }),
            })
          }
        >
          <option value="">Any session</option>
          {destinations.map(([tabId, label]) => (
            <option key={tabId} value={tabId}>
              {label}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-muted-foreground">
          <input
            type="checkbox"
            checked={Boolean(filter.importedOnly)}
            onChange={(event) =>
              onFilterChange({ ...filter, importedOnly: event.target.checked || undefined })
            }
          />
          Imported browser notes
        </label>
        <label className="flex items-center gap-1 text-muted-foreground">
          <input
            type="checkbox"
            checked={Boolean(filter.includeArchived)}
            onChange={(event) =>
              onFilterChange({ ...filter, includeArchived: event.target.checked || undefined })
            }
          />
          Include archived
        </label>
      </div>

      {selection.size > 0 && (
        <div
          className="shrink-0 border-b border-border/70 bg-primary/5 px-3 py-1 text-[11px]"
          data-selection-summary
        >
          {selection.size} selected
          {hiddenSelected > 0 ? ` (${hiddenSelected} not shown by the current filter or page)` : ""}
          {selection.size >= selectionLimit ? ` · limit of ${selectionLimit} reached` : ""}
        </div>
      )}

      {componentScope ? (
        <ComponentGroupsScope
          filter={filter}
          onFilterChange={onFilterChange}
          selection={selection}
          excluded={excluded}
          canSelect={canSelect && Boolean(onSelectGroup)}
          groupOrigin={groupOrigin}
          onSelectGroup={(items, origin) => onSelectGroup?.(items, origin)}
          onOpen={onOpen}
        />
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {filter.scope === "page" && !currentPage ? (
              <p className="p-3 text-xs text-muted-foreground">
                Open a page in this preview, or choose “All pages”.
              </p>
            ) : !state || state.status === "loading" ? (
              <p className="flex items-center gap-1.5 p-3 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" aria-hidden /> Loading
                notes…
              </p>
            ) : items.length === 0 ? (
              <p className="p-3 text-xs text-muted-foreground">
                {filter.state === "open" && filter.scope === "page"
                  ? "No open notes on this page."
                  : "No notes match these filters."}
              </p>
            ) : (
              <ul aria-label="Annotations" className="divide-y divide-border/60">
                {items.map((item, index) => {
                  const selected = selection.has(item.id);
                  const title = annotationTitle(item);
                  const destination = destinationLabel(item);
                  const atLimit = !selected && selection.size >= selectionLimit;
                  const viewport = viewportLabel(
                    cache.captures.get(item.currentCaptureId)?.geometry?.viewport,
                  );
                  const pin = pinResults.get(item.id);
                  const archived = Boolean(item.archivedAt);
                  return (
                    <li
                      key={item.id}
                      className="flex items-start gap-2 px-3 py-2"
                      data-annotation-row={item.id}
                    >
                      {canSelect && !archived && (
                        <Checkbox
                          className="mt-0.5"
                          checked={selected}
                          aria-disabled={atLimit || undefined}
                          aria-label={`Select note ${firstIndex + index + 1}: ${title}`}
                          onCheckedChange={(checked) => onToggleSelection(item, checked === true)}
                        />
                      )}
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <button
                          type="button"
                          className="w-full min-w-0 rounded text-left outline-none focus-hairline"
                          onClick={() => onOpen(item.id)}
                          aria-label={`Open note: ${title}`}
                        >
                          <div className="truncate text-xs font-medium text-foreground">
                            {title}
                          </div>
                          <div className="truncate text-[11px] text-muted-foreground">
                            {TARGET_KIND_LABELS[item.targetKind]} · {pageLabel(item.page)}
                            {viewport ? ` · ${viewport}` : ""}
                          </div>
                          <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
                            <span
                              className={cn(
                                item.state === "resolved" && "text-success",
                                item.state === "open" && "text-foreground/80",
                              )}
                            >
                              {item.activeRequest
                                ? WEB_ANNOTATION_REQUEST_STATE_LABELS[item.activeRequest.state]
                                : annotationStateLabel(item)}
                            </span>
                            <span>{lastActivity(item.lastActivityAt)}</span>
                            {destination && <span>→ {destination}</span>}
                            {item.imported && <span>Imported</span>}
                            {archived && <span>Archived</span>}
                            {pin && (pin.state !== "matched" || pin.historical) && (
                              <span className="text-amber-200" data-pin-state={pin.state}>
                                {anchorStateLabel(pin)}
                              </span>
                            )}
                            {item.unavailable && (
                              <span className="text-amber-200">Partly unavailable</span>
                            )}
                          </div>
                        </button>
                        {componentGroups && item.component && (
                          <ComponentChip summary={item} listed />
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-between border-t border-border/70 px-3 py-1 text-[11px] text-muted-foreground">
            <span>
              {total > 0 ? `${firstIndex + 1}–${firstIndex + items.length} of ${total}` : "0 notes"}
            </span>
            <div className="flex gap-1">
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-6 w-6"
                aria-label="Previous page of notes"
                disabled={cursors.length <= 1}
                onClick={() => setCursors((current) => current.slice(0, -1))}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </Button>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                className="h-6 w-6"
                aria-label="Next page of notes"
                disabled={!state?.nextCursor}
                onClick={() => {
                  const next = state?.nextCursor;
                  if (next) setCursors((current) => [...current, next]);
                }}
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
