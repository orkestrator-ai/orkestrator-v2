/**
 * Shared-component grouping of notes (to-do 8339, retired).
 *
 * - `deriveWebAnnotationComponent`: the component a capture names. Only the
 *   nearest hint can qualify, and only when it was stamped on the selected
 *   element itself (`placement: "target"`), names a component, and has a path
 *   the backend verified in the workspace. Anything else (no provenance, an
 *   ancestor, unnamed, unverified, a text/region/page capture) leaves the
 *   note ungrouped, even if a later hint would qualify.
 * - `webAnnotationListMatcher`: the one cross-page filter used by the list,
 *   group counts, keyed lookups, expansion and preselection, so they agree.
 * - `readWebAnnotationComponentGroups`: a bounded page of groups or a keyed
 *   lookup with the request preselection.
 * - `assertSharedComponentSelection`: the prepare-time check of a
 *   `source-hint` framing against the final selection.
 *
 * The key lives on the annotation row (`WebAnnotation.component`), written in
 * the same commit as the capture it came from, so reads never load capture
 * records. No path or component name is logged or counted.
 */
import { createHash } from "node:crypto";
import {
  WEB_ANNOTATION_COMPONENT_LIMITS,
  pickWebAnnotationComponentSelection,
  webAnnotationComponentGroupQualifies,
  webAnnotationPageKey,
  type WebAnnotation,
  type WebAnnotationCapture,
  type WebAnnotationCaptureInput,
  type WebAnnotationComponent,
  type WebAnnotationComponentGroup,
  type WebAnnotationComponentGroupFilter,
  type WebAnnotationComponentGroupsInput,
  type WebAnnotationComponentGroupsResult,
  type WebAnnotationSharedComponent,
  type WebAnnotationSummary,
} from "@orkestrator/protocol/web-annotations";
import { WebAnnotationServiceError, conflictError, stableStringify } from "./context.js";
import type { WebAnnotationManifest } from "./storage.js";

/** Stable key of a component: a digest of the normalised `[path, name]` pair. */
export function webAnnotationComponentKey(path: string, name: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([path, name.normalize("NFC")]), "utf8")
    .digest("hex");
  return `component-${digest.slice(0, 32)}`;
}

/**
 * The component the capture's nearest source hint names, or null. Runs on
 * the capture after the backend's workspace check (`verifySourceHints`).
 */
export function deriveWebAnnotationComponent(
  capture: Pick<WebAnnotationCaptureInput | WebAnnotationCapture, "target" | "evidence">,
): WebAnnotationComponent | null {
  if (capture.target.kind !== "element") return null;
  const nearest = capture.evidence?.sourceHints?.[0];
  if (!nearest || nearest.placement !== "target" || nearest.verified !== true) return null;
  const name = (nearest.component ?? "").normalize("NFC").trim();
  if (!name || !nearest.path) return null;
  return {
    key: webAnnotationComponentKey(nearest.path, name),
    path: nearest.path,
    name,
    producer: nearest.producer,
    ...(nearest.line !== undefined && nearest.line > 0 ? { line: nearest.line } : {}),
  };
}

/** Set or clear `component` on an editable annotation row from its new capture. */
export function applyWebAnnotationComponent(
  annotation: WebAnnotation,
  capture: Pick<WebAnnotationCaptureInput | WebAnnotationCapture, "target" | "evidence">,
): void {
  const component = deriveWebAnnotationComponent(capture);
  if (component) annotation.component = component;
  else delete annotation.component;
}

// ---------------------------------------------------------------------------
// The shared cross-page filter

export interface NormalizedCrossPageFilter {
  state: "open" | "resolved" | "all";
  destinationTabId: string | null;
  includeHidden: boolean;
  importedOnly: boolean;
  includeArchived?: true;
}

export function normalizeCrossPageFilter(
  filter: WebAnnotationComponentGroupFilter | undefined,
): NormalizedCrossPageFilter {
  return {
    state: filter?.state ?? "open",
    destinationTabId: filter?.destinationTabId ?? null,
    includeHidden: filter?.includeHidden ?? false,
    importedOnly: filter?.importedOnly ?? false,
    ...(filter?.includeArchived ? { includeArchived: true as const } : {}),
  };
}

/**
 * The list's matcher. Deleted notes never match; `pageKey` and
 * `componentKey` narrow it further when given.
 */
export function webAnnotationListMatcher(
  manifest: WebAnnotationManifest,
  filter: NormalizedCrossPageFilter & { pageKey?: string | null; componentKey?: string | null },
): (annotation: WebAnnotation) => boolean {
  return (annotation) => {
    if (annotation.state === "deleted") return false;
    if (annotation.archivedAt && !filter.includeArchived) return false;
    if (filter.state !== "all" && annotation.state !== filter.state) return false;
    if (!filter.includeHidden && annotation.hidden) return false;
    if (filter.importedOnly && !annotation.imported) return false;
    if (
      filter.pageKey !== undefined &&
      filter.pageKey !== null &&
      webAnnotationPageKey(annotation.page) !== filter.pageKey
    ) {
      return false;
    }
    if (
      filter.componentKey !== undefined &&
      filter.componentKey !== null &&
      annotation.component?.key !== filter.componentKey
    ) {
      return false;
    }
    if (filter.destinationTabId !== null) {
      const active = annotation.activeRequestId
        ? manifest.requests[annotation.activeRequestId]
        : undefined;
      if (
        annotation.defaultDestination?.tabId !== filter.destinationTabId &&
        active?.destination.tabId !== filter.destinationTabId
      ) {
        return false;
      }
    }
    return true;
  };
}

// ---------------------------------------------------------------------------
// Group reads

interface GroupCursor {
  v: 1;
  e: string;
  g: string;
  r: number;
  f: string;
  a: string;
  k: string;
}

function encodeGroupCursor(cursor: GroupCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeGroupCursor(value: string): GroupCursor {
  try {
    if (value.length > 2_000) throw new Error("cursor too long");
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as GroupCursor;
    if (
      parsed?.v !== 1 ||
      typeof parsed.e !== "string" ||
      typeof parsed.g !== "string" ||
      !Number.isSafeInteger(parsed.r) ||
      typeof parsed.f !== "string" ||
      typeof parsed.a !== "string" ||
      typeof parsed.k !== "string"
    ) {
      throw new Error("cursor shape");
    }
    return parsed;
  } catch {
    throw new WebAnnotationServiceError(
      "Web annotation component group cursor is invalid; refresh the list",
    );
  }
}

/** Latest activity first, then key: both stable for one snapshot. */
function compareGroups(
  a: Pick<WebAnnotationComponentGroup, "lastActivityAt" | "key">,
  b: Pick<WebAnnotationComponentGroup, "lastActivityAt" | "key">,
): number {
  if (a.lastActivityAt !== b.lastActivityAt) return a.lastActivityAt < b.lastActivityAt ? 1 : -1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

interface GroupAccumulator {
  group: WebAnnotationComponentGroup;
  pageKeys: Set<string>;
  members: WebAnnotation[];
}

function accumulate(
  annotations: Iterable<WebAnnotation>,
  matches: (annotation: WebAnnotation) => boolean,
  onlyKey: string | null,
): Map<string, GroupAccumulator> {
  const groups = new Map<string, GroupAccumulator>();
  for (const annotation of annotations) {
    const component = annotation.component;
    if (!component || (onlyKey !== null && component.key !== onlyKey)) continue;
    if (!matches(annotation)) continue;
    let entry = groups.get(component.key);
    if (!entry) {
      entry = {
        group: {
          key: component.key,
          path: component.path,
          name: component.name,
          notes: 0,
          pages: 0,
          open: 0,
          lastActivityAt: annotation.lastActivityAt,
        },
        pageKeys: new Set(),
        members: [],
      };
      groups.set(component.key, entry);
    }
    entry.members.push(annotation);
    entry.group.notes++;
    if (annotation.state === "open") entry.group.open++;
    entry.pageKeys.add(webAnnotationPageKey(annotation.page));
    entry.group.pages = entry.pageKeys.size;
    if (annotation.lastActivityAt > entry.group.lastActivityAt) {
      entry.group.lastActivityAt = annotation.lastActivityAt;
      entry.group.path = component.path;
      entry.group.name = component.name;
    }
  }
  return groups;
}

export interface ComponentGroupReadContext {
  environmentId: string;
  generation: string;
  manifest: WebAnnotationManifest;
  /** Request size limit for the preselection. */
  maxRequestAnnotations: number;
  /** Whether a note's stored records are unavailable (prepare blocks those). */
  unavailable: (annotationId: string) => boolean;
  summary: (annotation: WebAnnotation) => WebAnnotationSummary;
}

/**
 * A note request selection can take whatever the operation and destination:
 * not archived (even when the filter shows archived notes) and with readable
 * records. Destination-, operation- and revision-dependent checks run at
 * prepare.
 */
export function isComponentSelectionEligible(
  ctx: Pick<ComponentGroupReadContext, "unavailable">,
  annotation: WebAnnotation,
): boolean {
  return (
    annotation.state !== "deleted" && !annotation.archivedAt && !ctx.unavailable(annotation.id)
  );
}

export function readWebAnnotationComponentGroups(
  ctx: ComponentGroupReadContext,
  input: WebAnnotationComponentGroupsInput,
): WebAnnotationComponentGroupsResult {
  const { manifest } = ctx;
  if (input.key !== undefined && input.cursor !== undefined) {
    throw new WebAnnotationServiceError("A component group lookup takes no cursor");
  }
  if (input.select && input.key === undefined) {
    throw new WebAnnotationServiceError("A request preselection needs a component key");
  }
  const filter = normalizeCrossPageFilter(input.filter);
  const matches = webAnnotationListMatcher(manifest, filter);
  const base = { generation: ctx.generation, revision: manifest.revision };

  if (input.key !== undefined) {
    const entry = accumulate(Object.values(manifest.annotations), matches, input.key).get(
      input.key,
    );
    const group =
      entry && webAnnotationComponentGroupQualifies(entry.group.notes, entry.group.pages)
        ? entry.group
        : null;
    let selection: WebAnnotationComponentGroupsResult["selection"];
    if (input.select) {
      const eligible = (group ? entry!.members : [])
        .filter((annotation) => isComponentSelectionEligible(ctx, annotation))
        .map((annotation) => ({
          id: annotation.id,
          lastActivityAt: annotation.lastActivityAt,
          pageKey: webAnnotationPageKey(annotation.page),
          annotation,
        }));
      const picks = pickWebAnnotationComponentSelection(eligible, ctx.maxRequestAnnotations);
      selection = group
        ? {
            items: picks.map((pick) => ctx.summary(pick.annotation)),
            eligibleNotes: eligible.length,
            eligiblePages: new Set(eligible.map((item) => item.pageKey)).size,
          }
        : null;
    }
    return {
      ...base,
      groups: group ? [group] : [],
      nextCursor: null,
      total: group ? 1 : 0,
      group,
      ...(input.select ? { selection: selection ?? null } : {}),
    };
  }

  const limit = Math.max(
    1,
    Math.min(
      input.limit ?? WEB_ANNOTATION_COMPONENT_LIMITS.groupPageItems,
      WEB_ANNOTATION_COMPONENT_LIMITS.groupPageItems,
    ),
  );
  const filterKey = stableStringify(filter);
  const all = Array.from(accumulate(Object.values(manifest.annotations), matches, null).values())
    .map((entry) => entry.group)
    .filter((group) => webAnnotationComponentGroupQualifies(group.notes, group.pages))
    .sort(compareGroups);
  let start = 0;
  if (input.cursor !== undefined) {
    const cursor = decodeGroupCursor(input.cursor);
    if (cursor.e !== ctx.environmentId || cursor.f !== filterKey) {
      throw new WebAnnotationServiceError(
        "Web annotation component group cursor belongs to another filter; refresh the list",
      );
    }
    if (cursor.g !== ctx.generation || cursor.r !== manifest.revision) {
      throw conflictError(
        "the component groups changed during pagination; refresh from the first page",
      );
    }
    const position = { lastActivityAt: cursor.a, key: cursor.k };
    start = all.findIndex((group) => compareGroups(group, position) > 0);
    if (start < 0) start = all.length;
  }
  const groups = all.slice(start, start + limit);
  const last = groups.at(-1);
  return {
    ...base,
    groups,
    nextCursor:
      last && start + groups.length < all.length
        ? encodeGroupCursor({
            v: 1,
            e: ctx.environmentId,
            g: ctx.generation,
            r: manifest.revision,
            f: filterKey,
            a: last.lastActivityAt,
            k: last.key,
          })
        : null,
    total: all.length,
  };
}

// ---------------------------------------------------------------------------
// Request framing

export interface SharedComponentSelectionItem {
  annotationId: string;
  expectedContentRevision: number;
  expectedCaptureId: string;
}

/** What the brief states about a shared-component request. */
export interface SharedComponentFraming {
  source: WebAnnotationSharedComponent["source"];
  /** Set for `source-hint` only. Page-declared; quoted as evidence. */
  component: WebAnnotationComponent | null;
  /** Distinct page keys in the final selection. */
  pages: number;
}

/**
 * Check a shared-component framing against the final selection (after any
 * follow-up or retarget defaults). `source-hint` requires every note's
 * current capture, at the expected revision and capture id, to carry the
 * requested key, across at least two pages. Throws an actionable error
 * before any brief is compiled.
 */
export function assertSharedComponentSelection(
  manifest: WebAnnotationManifest,
  framing: WebAnnotationSharedComponent,
  selection: readonly SharedComponentSelectionItem[],
): SharedComponentFraming {
  if (selection.length < 2) {
    throw new WebAnnotationServiceError(
      "A shared-component request needs at least two notes; send this note as an ordinary request",
    );
  }
  const pageKeys = new Set<string>();
  let component: WebAnnotationComponent | null = null;
  for (const item of selection) {
    const annotation = manifest.annotations[item.annotationId];
    if (!annotation || annotation.state === "deleted") {
      throw new WebAnnotationServiceError("A selected note no longer exists; refresh the group");
    }
    pageKeys.add(webAnnotationPageKey(annotation.page));
    if (framing.source !== "source-hint") continue;
    if (
      annotation.contentRevision !== item.expectedContentRevision ||
      annotation.currentCaptureId !== item.expectedCaptureId
    ) {
      throw conflictError(
        "a note in this component group changed; refresh the group and select it again",
      );
    }
    if (annotation.component?.key !== framing.key) {
      throw new WebAnnotationServiceError(
        "Not every selected note is on this shared component; remove the other notes, or untick “one shared component” and send an ordinary batch",
      );
    }
    component ??= annotation.component;
  }
  if (framing.source === "source-hint" && pageKeys.size < 2) {
    throw new WebAnnotationServiceError(
      "A component group request needs notes on at least two pages; send an ordinary request instead",
    );
  }
  return { source: framing.source, component, pages: pageKeys.size };
}
