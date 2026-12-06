import { useState } from "react";
import { ChevronLeft, ChevronRight, Loader2, Puzzle } from "lucide-react";
import {
  WEB_ANNOTATION_COMPONENT_LIMITS,
  webAnnotationPageKey,
  type WebAnnotationComponentGroup,
  type WebAnnotationSummary,
} from "@orkestrator/protocol/web-annotations";
import { Button } from "@/components/ui/button";
import {
  useWebAnnotationCache,
  useWebAnnotationList,
  useWebAnnotationScope,
} from "@/hooks/useWebAnnotations";
import { useWebAnnotationComponentGroups } from "@/hooks/useWebAnnotationComponentGroups";
import {
  componentGroupFilter,
  distinctPages,
  type GroupSelectionOrigin,
} from "@/lib/web-annotations/component-groups";
import { refreshWebAnnotations } from "@/lib/web-annotations/sync";
import type { BrowserAnnotationPanelFilter } from "@/types/paneLayout";
import { annotationStateLabel, annotationTitle, lastActivity, pageLabel } from "./format";
import { useAnnotationPanel } from "./panel-context";

const MEMBER_PAGE_SIZE = 20;

/** What the page declared, and the one thing the backend checked. */
export const COMPONENT_PROVENANCE =
  "Reported by the page; path found in workspace at capture. Not proof the element came from it.";

function countLabel(notes: number, pages: number): string {
  return `${notes} note${notes === 1 ? "" : "s"} on ${pages} page${pages === 1 ? "" : "s"}`;
}

/**
 * "Button · also on 2 other pages" on a grouped note (its accessible name
 * says "Shared component: Button, also noted on 2 other pages").
 * Reads the note's group under the panel's filters; renders nothing until the
 * note is known to be in a group that qualifies under them.
 */
export function ComponentChip({
  summary,
  listed = false,
}: {
  summary: Pick<WebAnnotationSummary, "component" | "page">;
  /** A row already matched the same cross-page filters. */
  listed?: boolean;
}) {
  const { environmentId, features, componentFilter, openComponentGroup } = useAnnotationPanel();
  const key = features.componentGroups ? (summary.component?.key ?? null) : null;
  const view = useWebAnnotationComponentGroups(
    environmentId,
    key ? { key, filter: componentFilter } : null,
  );
  const group = view.data?.group ?? null;
  const ownPage = useWebAnnotationList(
    environmentId,
    key && group && !listed
      ? {
          filter: {
            ...componentFilter,
            componentKey: key,
            pageKey: webAnnotationPageKey(summary.page),
          },
          cursor: null,
          limit: 1,
        }
      : null,
  );
  if (!key || !group || (!listed && ownPage.state?.status !== "ready")) return null;
  const others = group.pages - (listed || ownPage.items.length > 0 ? 1 : 0);
  const otherPages = `${others} other page${others === 1 ? "" : "s"}`;
  return (
    <button
      type="button"
      className="inline-flex max-w-full items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[11px] text-foreground/90 outline-none hover:bg-muted focus-hairline"
      data-component-chip={key}
      aria-label={`Shared component: ${group.name}${others > 0 ? `, also noted on ${otherPages}` : ""}. Open the group.`}
      title={`${group.path} · ${COMPONENT_PROVENANCE}`}
      onClick={() => openComponentGroup(key)}
    >
      <Puzzle className="h-3 w-3 shrink-0" aria-hidden />
      <span className="truncate">
        {group.name}
        {others > 0 ? ` · also on ${otherPages}` : ""}
      </span>
    </button>
  );
}

function GroupRow({
  group,
  onOpen,
}: {
  group: WebAnnotationComponentGroup;
  onOpen: (key: string) => void;
}) {
  return (
    <li data-component-group={group.key}>
      <button
        type="button"
        className="w-full px-3 py-2 text-left outline-none hover:bg-muted/40 focus-hairline"
        aria-label={`Open component ${group.name}: ${countLabel(group.notes, group.pages)}`}
        onClick={() => onOpen(group.key)}
      >
        <div className="truncate text-xs font-medium text-foreground">{group.name}</div>
        <div className="truncate font-mono text-[11px] text-muted-foreground">{group.path}</div>
        <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
          <span className="text-foreground/80">{countLabel(group.notes, group.pages)}</span>
          {group.open !== group.notes && <span>{group.open} open</span>}
          <span>{lastActivity(group.lastActivityAt)}</span>
        </div>
      </button>
    </li>
  );
}

function GroupOverview({
  filter,
  onOpenGroup,
}: {
  filter: BrowserAnnotationPanelFilter;
  onOpenGroup: (key: string) => void;
}) {
  const { environmentId } = useAnnotationPanel();
  const [cursors, setCursors] = useState<string[]>([]);
  const groupFilter = componentGroupFilter(filter);
  const resetKey = JSON.stringify(groupFilter);
  const [cursorsFor, setCursorsFor] = useState(resetKey);
  if (cursorsFor !== resetKey) {
    setCursorsFor(resetKey);
    setCursors([]);
  }
  const cursor = cursors.at(-1);
  const view = useWebAnnotationComponentGroups(environmentId, {
    filter: groupFilter,
    ...(cursor ? { cursor } : {}),
  });
  // A cursor from an older snapshot is refused: start again at page one.
  if (view.staleCursor && cursors.length > 0) setCursors([]);
  const groups = view.data?.groups ?? [];
  const total = view.data?.total ?? 0;
  const firstIndex = cursors.length * WEB_ANNOTATION_COMPONENT_LIMITS.groupPageItems;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-14 flex-1 overflow-y-auto">
        {view.status === "loading" || view.status === "idle" ? (
          <p className="flex items-center gap-1.5 p-3 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" aria-hidden /> Loading
            components…
          </p>
        ) : view.status === "error" ? (
          <GroupReadError message={view.error} retry={view.retry} />
        ) : groups.length === 0 ? (
          <p className="p-3 text-xs text-muted-foreground" data-component-groups-empty>
            No shared components under these filters. A group forms when notes on two or more pages
            were captured on the same component, named by the page's development source hints.
          </p>
        ) : (
          <>
            <p className="border-b border-border/60 px-3 py-1.5 text-[11px] text-muted-foreground">
              {COMPONENT_PROVENANCE}
            </p>
            <ul aria-label="Shared components" className="divide-y divide-border/60">
              {groups.map((group) => (
                <GroupRow key={group.key} group={group} onOpen={onOpenGroup} />
              ))}
            </ul>
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between border-t border-border/70 px-3 py-1 text-[11px] text-muted-foreground">
        <span>
          {total > 0
            ? `${firstIndex + 1}–${firstIndex + groups.length} of ${total} components`
            : view.status === "error"
              ? `Page ${cursors.length + 1}`
              : "0 components"}
        </span>
        <div className="flex gap-1">
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-6 w-6"
            aria-label="Previous page of components"
            disabled={cursors.length === 0}
            onClick={() => setCursors((current) => current.slice(0, -1))}
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </Button>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            className="h-6 w-6"
            aria-label="Next page of components"
            disabled={!view.data?.nextCursor}
            onClick={() => {
              const next = view.data?.nextCursor;
              if (next) setCursors((current) => [...current, next]);
            }}
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}

function GroupReadError({ message, retry }: { message: string | null; retry: () => void }) {
  return (
    <div className="space-y-1 px-3 py-2 text-xs">
      <p role="alert" className="text-failure">
        {message}
      </p>
      <Button type="button" size="sm" variant="outline" onClick={retry}>
        Retry
      </Button>
    </div>
  );
}

function GroupDetail({
  groupKey,
  filter,
  selection,
  excluded,
  canSelect,
  groupOrigin,
  onBack,
  onSelectGroup,
  onOpen,
}: {
  groupKey: string;
  filter: BrowserAnnotationPanelFilter;
  selection: ReadonlyMap<string, WebAnnotationSummary>;
  excluded: ReadonlySet<string>;
  canSelect: boolean;
  groupOrigin: GroupSelectionOrigin | null;
  onBack: () => void;
  onSelectGroup: (items: WebAnnotationSummary[], origin: GroupSelectionOrigin) => void;
  onOpen: (annotationId: string) => void;
}) {
  const { environmentId } = useAnnotationPanel();
  const groupFilter = componentGroupFilter(filter);
  const cache = useWebAnnotationCache(environmentId);
  const scope = useWebAnnotationScope();
  const lookup = useWebAnnotationComponentGroups(environmentId, {
    key: groupKey,
    select: true,
    filter: groupFilter,
  });
  const [memberCursors, setMemberCursors] = useState<Array<string | null>>([null]);
  const resetKey = JSON.stringify([groupKey, groupFilter]);
  const [cursorsFor, setCursorsFor] = useState(resetKey);
  if (cursorsFor !== resetKey) {
    setCursorsFor(resetKey);
    setMemberCursors([null]);
  }
  const memberCursor = memberCursors.at(-1) ?? null;
  const members = useWebAnnotationList(environmentId, {
    filter: { ...groupFilter, componentKey: groupKey },
    cursor: memberCursor,
    limit: MEMBER_PAGE_SIZE,
  });
  if (members.state?.error === "stale-cursor" && memberCursors.length > 1) setMemberCursors([null]);

  const group = lookup.data?.group ?? null;
  const picks = lookup.data?.selection?.items ?? [];
  const eligibleNotes = lookup.data?.selection?.eligibleNotes ?? 0;
  const eligiblePages = lookup.data?.selection?.eligiblePages ?? 0;
  // The pages the request covers: the tray's, once it holds this group; else the picks'.
  const fromThisGroup = groupOrigin?.key === groupKey && selection.size > 0;
  const requestItems = fromThisGroup
    ? Array.from(selection.values())
        .filter((item) => !excluded.has(item.id))
        .map((item) => cache.summaries.get(item.id) ?? item)
    : picks;
  const requestPages = new Set(requestItems.map((item) => webAnnotationPageKey(item.page)));
  const replaces = selection.size > 0;
  const memberFirst = (memberCursors.length - 1) * MEMBER_PAGE_SIZE;

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-component-detail={groupKey}>
      <div className="shrink-0 space-y-1 border-b border-border/70 px-3 py-2 text-[11px]">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="-ml-2 h-6 gap-1 px-2 text-[11px]"
          onClick={onBack}
        >
          <ChevronLeft className="h-3 w-3" aria-hidden /> All components
        </Button>
        {lookup.status === "loading" || lookup.status === "idle" ? (
          <p className="flex items-center gap-1.5 text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 motion-safe:animate-spin" aria-hidden /> Loading
            component…
          </p>
        ) : lookup.status === "error" ? (
          <GroupReadError message={lookup.error} retry={lookup.retry} />
        ) : !group ? (
          <p role="status" className="text-amber-200" data-component-unavailable>
            This component group is no longer available under these filters. Its notes may have been
            resolved, reselected or filtered out.
          </p>
        ) : (
          <>
            <div className="text-xs font-medium text-foreground">{group.name}</div>
            <div className="break-all font-mono text-muted-foreground">{group.path}</div>
            <div className="text-muted-foreground" data-component-totals>
              {countLabel(group.notes, group.pages)} · {lastActivity(group.lastActivityAt)}
            </div>
            <p className="text-muted-foreground">{COMPONENT_PROVENANCE}</p>
            {canSelect && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-[11px]"
                  disabled={picks.length === 0}
                  onClick={() =>
                    onSelectGroup(picks, {
                      key: group.key,
                      name: group.name,
                      path: group.path,
                      notes: group.notes,
                      pages: group.pages,
                      eligibleNotes,
                      eligiblePages,
                    })
                  }
                >
                  {replaces ? "Replace selection with group" : "Select group"}
                </Button>
                <span className="text-muted-foreground" data-component-selection-counts>
                  {picks.length === 0
                    ? "No note in this group can be sent (archived or unavailable)."
                    : `A request takes ${countLabel(requestItems.length, distinctPages(requestItems))} of ${eligiblePages} eligible page${eligiblePages === 1 ? "" : "s"}`}
                </span>
              </div>
            )}
          </>
        )}
      </div>
      <div className="min-h-14 flex-1 overflow-y-auto">
        {members.state?.status === "error" ? (
          <GroupReadError
            message={members.state.error}
            retry={() =>
              refreshWebAnnotations(environmentId, { allLists: false, lists: [members.key] }, scope)
            }
          />
        ) : (
          group && (
            <ul aria-label="Notes on this component" className="divide-y divide-border/60">
              {members.items.map((item) => {
                const outside = !requestPages.has(webAnnotationPageKey(item.page));
                const line = item.component?.line;
                return (
                  <li key={item.id} data-component-member={item.id}>
                    <button
                      type="button"
                      className="w-full px-3 py-1.5 text-left outline-none hover:bg-muted/40 focus-hairline"
                      aria-label={`Open note: ${annotationTitle(item)}`}
                      onClick={() => onOpen(item.id)}
                    >
                      <div className="truncate text-xs text-foreground">
                        {annotationTitle(item)}
                      </div>
                      <div className="flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
                        <span className="truncate">{pageLabel(item.page)}</span>
                        {line ? <span className="font-mono">line {line}</span> : null}
                        <span>{annotationStateLabel(item)}</span>
                        {item.archivedAt && <span>Archived</span>}
                        {outside && (
                          <span className="text-amber-200" data-outside-request>
                            Page outside this request
                          </span>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )
        )}
      </div>
      {group && (
        <div className="flex shrink-0 items-center justify-between border-t border-border/70 px-3 py-1 text-[11px] text-muted-foreground">
          <span>
            {members.state?.total
              ? `${memberFirst + 1}–${memberFirst + members.items.length} of ${members.state.total} notes`
              : members.state?.status === "error"
                ? `Page ${memberCursors.length}`
                : "0 notes"}
          </span>
          <div className="flex gap-1">
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-6 w-6"
              aria-label="Previous page of component notes"
              disabled={memberCursors.length <= 1}
              onClick={() => setMemberCursors((current) => current.slice(0, -1))}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              className="h-6 w-6"
              aria-label="Next page of component notes"
              disabled={!members.state?.nextCursor}
              onClick={() => {
                const next = members.state?.nextCursor;
                if (next) setMemberCursors((current) => [...current, next]);
              }}
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/** The Components scope: groups under the panel's filters, or one group's notes. */
export function ComponentGroupsScope({
  filter,
  onFilterChange,
  selection,
  excluded,
  canSelect,
  groupOrigin,
  onSelectGroup,
  onOpen,
}: {
  filter: BrowserAnnotationPanelFilter;
  onFilterChange: (filter: BrowserAnnotationPanelFilter) => void;
  selection: ReadonlyMap<string, WebAnnotationSummary>;
  excluded: ReadonlySet<string>;
  canSelect: boolean;
  groupOrigin: GroupSelectionOrigin | null;
  onSelectGroup: (items: WebAnnotationSummary[], origin: GroupSelectionOrigin) => void;
  onOpen: (annotationId: string) => void;
}) {
  if (filter.componentKey) {
    return (
      <GroupDetail
        groupKey={filter.componentKey}
        filter={filter}
        selection={selection}
        excluded={excluded}
        canSelect={canSelect}
        groupOrigin={groupOrigin}
        onBack={() => onFilterChange({ ...filter, componentKey: undefined })}
        onSelectGroup={onSelectGroup}
        onOpen={onOpen}
      />
    );
  }
  return (
    <GroupOverview
      filter={filter}
      onOpenGroup={(key) => onFilterChange({ ...filter, componentKey: key })}
    />
  );
}
