import { defineScopedStore } from "@/lib/node-scope/scoped-store";
import { scopedStoreHook } from "@/lib/node-scope/scoped-store";
import type {
  CanonicalToolPresentation,
  ChangeProjection,
} from "@orkestrator/protocol/change-resources";
import { shareEqual } from "@/lib/chat/row-identity";

/**
 * Whether `next` repeats what is held: same owner generation and revision
 * and equal content. A reply decodes fresh objects, and replacing an entry
 * with an equal one re-renders everything that reads it (plan item 2004, R-3).
 */
function repeats<T extends { revision: number }>(existing: T | null | undefined, next: T): boolean {
  return (
    existing != null &&
    existing.revision === next.revision &&
    shareEqual(existing, next) === existing
  );
}

/**
 * Mirror of backend change projections the UI currently shows.
 *
 * Values are server-prepared; this store only orders deliveries: within one
 * owner generation a lower revision never replaces a higher one, and a new
 * generation replaces whatever was held (the backend restarted or reset).
 * Per node (plan item 3012): resource keys name environment ids, which are
 * only unique on their node, and `lib/changes/subscriptions.ts` fills each
 * scope's instance from that scope's node.
 */
export interface ChangeProjectionState {
  projections: Map<string, ChangeProjection>;
  transportRevision: number;
  resync: () => void;
  retiredOwners: Map<string, string[]>;
  deleted: Set<string>;
  /** Content generation per resource; live bodies refetch when it moves. */
  contentGenerations: Map<
    string,
    { generation: number; pathIds: string[] | null; ownerGeneration?: string }
  >;
  /** Tool presentations by `${environmentId}\0${provider}\0${conversationId}\0${callId}`. */
  toolPresentations: Map<string, CanonicalToolPresentation | null>;
  applyProjection: (projection: ChangeProjection) => void;
  markDeleted: (resourceKey: string) => void;
  applyContentInvalidation: (
    resourceKey: string,
    generation: number,
    pathIds: string[] | null,
    ownerGeneration?: string,
  ) => void;
  applyToolPresentations: (
    entries: ReadonlyArray<[string, CanonicalToolPresentation | null]>,
  ) => void;
}

export function toolPresentationKey(
  environmentId: string,
  provider: string,
  conversationId: string,
  callId: string,
) {
  return `${environmentId}\0${provider}\0${conversationId}\0${callId}`;
}

export const changeProjectionStore = defineScopedStore<ChangeProjectionState>(
  "change-projection",
  () => (set) => ({
    projections: new Map(),
    transportRevision: 0,
    resync: () =>
      set((state) => ({
        transportRevision: state.transportRevision + 1,
        toolPresentations: new Map(),
      })),
    retiredOwners: new Map(),
    deleted: new Set(),
    contentGenerations: new Map(),
    toolPresentations: new Map(),
    applyProjection: (projection) =>
      set((state) => {
        if (state.retiredOwners.get(projection.resourceKey)?.includes(projection.ownerGeneration))
          return state;
        const existing = state.projections.get(projection.resourceKey);
        if (
          existing &&
          existing.ownerGeneration === projection.ownerGeneration &&
          existing.revision > projection.revision
        ) {
          return state;
        }
        if (existing === projection) return state;
        // Keep the file page of an equal measurement when an event omits it.
        const next =
          projection.filePage === null &&
          existing?.filePage &&
          existing.measurementId === projection.measurementId &&
          existing.ownerGeneration === projection.ownerGeneration
            ? { ...projection, filePage: existing.filePage }
            : projection;
        if (existing?.ownerGeneration === next.ownerGeneration && repeats(existing, next))
          return state;
        const projections = new Map(state.projections);
        projections.set(projection.resourceKey, next);
        const deleted = state.deleted.has(projection.resourceKey)
          ? new Set(state.deleted)
          : state.deleted;
        if (deleted !== state.deleted) deleted.delete(projection.resourceKey);
        const contentGenerations = new Map(state.contentGenerations);
        const retiredOwners = new Map(state.retiredOwners);
        const priorOwner =
          contentGenerations.get(projection.resourceKey)?.ownerGeneration ??
          existing?.ownerGeneration;
        if (priorOwner && priorOwner !== projection.ownerGeneration) {
          retiredOwners.set(
            projection.resourceKey,
            [...(retiredOwners.get(projection.resourceKey) ?? []), priorOwner].slice(-32),
          );
          contentGenerations.set(projection.resourceKey, {
            generation: 0,
            pathIds: null,
            ownerGeneration: projection.ownerGeneration,
          });
        }
        return { projections, deleted, contentGenerations, retiredOwners };
      }),
    markDeleted: (resourceKey) =>
      set((state) => {
        if (state.deleted.has(resourceKey) && !state.projections.has(resourceKey)) return state;
        const projections = new Map(state.projections);
        projections.delete(resourceKey);
        const deleted = new Set(state.deleted);
        deleted.add(resourceKey);
        return { projections, deleted };
      }),
    applyContentInvalidation: (resourceKey, generation, pathIds, ownerGeneration) =>
      set((state) => {
        const existing = state.contentGenerations.get(resourceKey);
        if (ownerGeneration && state.retiredOwners.get(resourceKey)?.includes(ownerGeneration))
          return state;
        const priorOwner =
          existing?.ownerGeneration ?? state.projections.get(resourceKey)?.ownerGeneration;
        const replaced = !!ownerGeneration && !!priorOwner && priorOwner !== ownerGeneration;
        if (!replaced && existing && existing.generation >= generation) return state;
        const contentGenerations = new Map(state.contentGenerations);
        const retiredOwners = new Map(state.retiredOwners);
        if (replaced)
          retiredOwners.set(
            resourceKey,
            [...(retiredOwners.get(resourceKey) ?? []), priorOwner!].slice(-32),
          );
        contentGenerations.set(resourceKey, {
          generation,
          pathIds,
          ...(ownerGeneration ? { ownerGeneration } : {}),
        });
        return { contentGenerations, retiredOwners };
      }),
    applyToolPresentations: (entries) =>
      set((state) => {
        if (entries.length === 0) return state;
        let toolPresentations: Map<string, CanonicalToolPresentation | null> | null = null;
        for (const [key, value] of entries) {
          const held = toolPresentations ?? state.toolPresentations;
          const existing = held.get(key);
          if (existing && (!value || existing.revision > value.revision)) continue;
          // An equal reply keeps the held entry, so its row does not render.
          if (held.has(key) && (existing === value || (value && repeats(existing, value))))
            continue;
          toolPresentations ??= new Map(state.toolPresentations);
          toolPresentations.set(key, value);
        }
        return toolPresentations ? { toolPresentations } : state;
      }),
  }),
);

/**
 * Reads the nearest node scope's projections; other code uses
 * `scope.store(changeProjectionStore)`.
 */
export const useChangeProjectionStore = scopedStoreHook(changeProjectionStore);
