/**
 * Shared-component grouping of web annotation notes (to-do 8339, retired).
 *
 * A note joins a component group only through its own capture: the nearest
 * development source hint must have been stamped directly on the selected
 * element (`placement: "target"`), carry a component name, and have a path
 * the backend found in the workspace. The backend stores the result on the
 * annotation row (`WebAnnotation.component`) when the capture is committed
 * and serves groups through `web_annotation_component_groups`. A group is two
 * or more notes with one key on at least two pages.
 *
 * The path and name come from the page. They stay untrusted evidence
 * everywhere: a verified path proves only that the path existed in the
 * workspace at capture, not that the element came from it. Only the user's
 * choice to treat notes as one component (`WebAnnotationSharedComponent`) is
 * stated to the agent as an instruction.
 *
 * Browser-safe.
 */
import type { WebAnnotationSummary } from "./web-annotations.js";

/** Where the capture traversal found a source hint, relative to the selected element. */
export type WebAnnotationSourceHintPlacement = "target" | "ancestor";

export const WEB_ANNOTATION_SOURCE_HINT_PLACEMENTS: readonly WebAnnotationSourceHintPlacement[] =
  Object.freeze(["target", "ancestor"]);

export const WEB_ANNOTATION_COMPONENT_LIMITS = Object.freeze({
  /** Group rows in one `web_annotation_component_groups` list page. */
  groupPageItems: 200,
  /** Minimum notes, and minimum distinct pages, for a key to form a group. */
  groupNotes: 2,
  groupPages: 2,
});

/**
 * The component a note's current capture names, set by the backend on create
 * and capture replace. `key` is a digest of the `[path, name]` pair; the line
 * is the note's own and is not part of the key.
 */
export interface WebAnnotationComponent {
  key: string;
  path: string;
  name: string;
  producer: string;
  line?: number;
}

/** One group row: counts under the filters it was read with. */
export interface WebAnnotationComponentGroup {
  key: string;
  path: string;
  name: string;
  /** Matching notes with this key. */
  notes: number;
  /** Distinct page keys among them. */
  pages: number;
  /** Open notes among them. */
  open: number;
  lastActivityAt: string;
}

/** The cross-page filters a groups read shares with `web_annotations_list`. */
export interface WebAnnotationComponentGroupFilter {
  state?: "open" | "resolved" | "all";
  destinationTabId?: string;
  includeHidden?: boolean;
  importedOnly?: boolean;
  includeArchived?: boolean;
}

/**
 * `web_annotation_component_groups`: a list page (`cursor`, `limit`) or a
 * keyed lookup (`key`, optionally with the request preselection `select`).
 * `key` and `cursor` cannot be combined.
 */
export interface WebAnnotationComponentGroupsInput {
  environmentId: string;
  filter?: WebAnnotationComponentGroupFilter;
  key?: string;
  /** Lookup only: also return the eligible request preselection. */
  select?: boolean;
  cursor?: string;
  limit?: number;
}

/**
 * The eligible picks for one request from a group, at most
 * `maxRequestAnnotations`: one note per distinct page first (latest activity,
 * then note id), then the highest-ranked remaining notes.
 */
export interface WebAnnotationComponentGroupSelection {
  items: WebAnnotationSummary[];
  /** Eligible notes in the whole filtered group. */
  eligibleNotes: number;
  /** Distinct pages among the eligible notes. */
  eligiblePages: number;
}

export interface WebAnnotationComponentGroupsResult {
  generation: string;
  revision: number;
  /** List: one page of groups, latest activity first. Lookup: the group, or empty. */
  groups: WebAnnotationComponentGroup[];
  /** Opaque; bound to the filter, environment, generation and revision. */
  nextCursor: string | null;
  /** Qualifying groups under the filter (list), or 0/1 (lookup). */
  total: number;
  /** Lookup only: null when the key no longer forms a group under the filter. */
  group?: WebAnnotationComponentGroup | null;
  /** Lookup with `select` only. */
  selection?: WebAnnotationComponentGroupSelection | null;
}

/**
 * A request's framing as one shared component. `source-hint` comes from a
 * group and is revalidated at prepare against every selected note's current
 * capture; `user` is the user's own choice for a manual batch.
 */
export type WebAnnotationSharedComponent =
  { source: "source-hint"; key: string } | { source: "user" };

export function isWebAnnotationSharedComponent(
  value: unknown,
): value is WebAnnotationSharedComponent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.source === "user") return Object.keys(record).every((key) => key === "source");
  return (
    record.source === "source-hint" &&
    typeof record.key === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u.test(record.key) &&
    Object.keys(record).every((key) => key === "source" || key === "key")
  );
}

/** Whether a set of notes meets the group threshold. */
export function webAnnotationComponentGroupQualifies(notes: number, pages: number): boolean {
  return (
    notes >= WEB_ANNOTATION_COMPONENT_LIMITS.groupNotes &&
    pages >= WEB_ANNOTATION_COMPONENT_LIMITS.groupPages
  );
}

/**
 * The request preselection rule shared by the backend and tests: rank by
 * latest activity (newest first, then id), take the first note of each
 * distinct page in that order up to `limit`, then fill the remaining slots
 * with the highest-ranked notes not yet taken. Returns ranked picks.
 */
export function pickWebAnnotationComponentSelection<
  T extends { id: string; lastActivityAt: string; pageKey: string },
>(eligible: readonly T[], limit: number): T[] {
  const ranked = [...eligible].sort((a, b) =>
    a.lastActivityAt !== b.lastActivityAt
      ? a.lastActivityAt < b.lastActivityAt
        ? 1
        : -1
      : a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0,
  );
  const picked = new Set<string>();
  const pages = new Set<string>();
  for (const item of ranked) {
    if (picked.size >= limit) break;
    if (pages.has(item.pageKey)) continue;
    pages.add(item.pageKey);
    picked.add(item.id);
  }
  for (const item of ranked) {
    if (picked.size >= limit) break;
    picked.add(item.id);
  }
  return ranked.filter((item) => picked.has(item.id));
}
