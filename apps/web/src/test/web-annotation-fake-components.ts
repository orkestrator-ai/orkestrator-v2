/**
 * `web_annotation_component_groups` for the renderer's fake backend: the same
 * qualification and preselection rules as the backend (shared from the
 * protocol), over the fake's in-memory notes. Cursors are plain offsets.
 */
import {
  pickWebAnnotationComponentSelection,
  WEB_ANNOTATION_COMPONENT_LIMITS,
  webAnnotationComponentGroupQualifies,
  webAnnotationPageKey,
  type WebAnnotation,
  type WebAnnotationComponentGroup,
  type WebAnnotationComponentGroupsInput,
  type WebAnnotationComponentGroupsResult,
  type WebAnnotationListInput,
  type WebAnnotationRequest,
  type WebAnnotationSummary,
} from "@orkestrator/protocol/web-annotations";

export function fakeAnnotationMatches(
  note: WebAnnotation,
  filter: NonNullable<WebAnnotationListInput["filter"]>,
  requests: ReadonlyMap<string, WebAnnotationRequest>,
): boolean {
  const state = filter.state ?? "open";
  const active = note.activeRequestId ? requests.get(note.activeRequestId) : undefined;
  return (
    note.state !== "deleted" &&
    (state === "all" || note.state === state) &&
    (filter.includeArchived === true || !note.archivedAt) &&
    (filter.includeHidden === true || !note.hidden) &&
    (!filter.importedOnly || Boolean(note.imported)) &&
    (!filter.pageKey || webAnnotationPageKey(note.page) === filter.pageKey) &&
    (!filter.componentKey || note.component?.key === filter.componentKey) &&
    (!filter.destinationTabId ||
      note.defaultDestination?.tabId === filter.destinationTabId ||
      active?.destination.tabId === filter.destinationTabId)
  );
}

export function fakeComponentGroups(
  notes: Iterable<WebAnnotation>,
  input: WebAnnotationComponentGroupsInput,
  snapshot: { generation: string; revision: number },
  summary: (annotation: WebAnnotation) => WebAnnotationSummary,
  maxRequestAnnotations: number,
  requests: ReadonlyMap<string, WebAnnotationRequest>,
): WebAnnotationComponentGroupsResult {
  const filter = input.filter ?? {};
  const matching = Array.from(notes).filter(
    (note) => note.component && fakeAnnotationMatches(note, filter, requests),
  );
  const byKey = new Map<string, WebAnnotation[]>();
  for (const note of matching) {
    const list = byKey.get(note.component!.key) ?? [];
    list.push(note);
    byKey.set(note.component!.key, list);
  }
  const groups: WebAnnotationComponentGroup[] = [];
  for (const [key, members] of byKey) {
    const pages = new Set(members.map((note) => webAnnotationPageKey(note.page))).size;
    if (!webAnnotationComponentGroupQualifies(members.length, pages)) continue;
    const latest = members.reduce((a, b) => (a.lastActivityAt >= b.lastActivityAt ? a : b));
    groups.push({
      key,
      path: latest.component!.path,
      name: latest.component!.name,
      notes: members.length,
      pages,
      open: members.filter((note) => note.state === "open").length,
      lastActivityAt: latest.lastActivityAt,
    });
  }
  groups.sort((a, b) =>
    a.lastActivityAt !== b.lastActivityAt
      ? a.lastActivityAt < b.lastActivityAt
        ? 1
        : -1
      : a.key.localeCompare(b.key),
  );
  const base = { generation: snapshot.generation, revision: snapshot.revision };
  if (input.key) {
    const group = groups.find((candidate) => candidate.key === input.key);
    if (!group) return { ...base, groups: [], nextCursor: null, total: 0 };
    if (!input.select) return { ...base, groups: [group], nextCursor: null, total: 1, group };
    const eligible = byKey
      .get(group.key)!
      .filter((note) => !note.archivedAt && !summary(note).unavailable)
      .map((note) => ({
        note,
        id: note.id,
        lastActivityAt: note.lastActivityAt,
        pageKey: webAnnotationPageKey(note.page),
      }));
    const picked = pickWebAnnotationComponentSelection(eligible, maxRequestAnnotations);
    return {
      ...base,
      groups: [group],
      nextCursor: null,
      total: 1,
      group,
      selection: {
        items: picked.map((item) => summary(item.note)),
        eligibleNotes: eligible.length,
        eligiblePages: new Set(eligible.map((item) => item.pageKey)).size,
      },
    };
  }
  const offset = input.cursor ? Number(input.cursor.split(":")[1]) : 0;
  const limit = input.limit ?? WEB_ANNOTATION_COMPONENT_LIMITS.groupPageItems;
  return {
    ...base,
    groups: groups.slice(offset, offset + limit),
    nextCursor: offset + limit < groups.length ? `groups:${offset + limit}` : null,
    total: groups.length,
  };
}
