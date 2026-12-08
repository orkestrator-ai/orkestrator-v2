/**
 * The startup half of the sealed list cache (item 2005, PL-1); `list-cache.ts`
 * loads on demand. Here: the opening a hydrated scope registers at once, so
 * boot reads wait for it before that module loads; its undo; and the
 * protected-content clear (a whole-window clear is recorded first).
 */
import { registerProtectedRichCache } from "@/lib/chat/rich-content-reset";
import { forgetListParts, invalidateListCache, listCacheClearEpoch } from "@/lib/list-revisions";
import type { NodeScope } from "@/lib/node-scope/node-scope";

/** How long the boot reads wait for a scope's list cache to open. */
export const LIST_CACHE_OPEN_BUDGET_MS = 2_000;

/** Set until a whole-window clear finishes. */
export const LIST_CACHE_PENDING_CLEAR_KEY = "orkestrator-list-cache-clear-pending";

export interface ListCacheOpening {
  readonly settled: Promise<void>;
  readonly clearEpoch: number;
  /** Once true, a late open installs nothing. */
  readonly expired: boolean;
  /** Ends the opening; idempotent. */
  readonly done: () => void;
  /** Takes back what the open installed; set by the open when it installs. */
  undoInstalled: (() => void) | null;
}

const openings = new WeakMap<NodeScope, ListCacheOpening>();

const loadListCache = () => import("./list-cache");

/** While `scope`'s cache is opening, its settling promise; `null` adds no wait. */
export function listCacheOpening(scope: NodeScope): Promise<void> | null {
  const opening = openings.get(scope);
  return opening && !opening.expired ? opening.settled : null;
}

/** Registers `scope`'s opening (ended by `done`, `budgetMs` or disposal); `null` if it had one. */
export function beginListCacheOpening(
  scope: NodeScope,
  budgetMs: number = LIST_CACHE_OPEN_BUDGET_MS,
  nodeId: string = scope.nodeId,
): ListCacheOpening | null {
  if (openings.has(scope) || scope.disposed || listCacheClearPending(nodeId)) return null;
  let finish!: () => void;
  let expired = false;
  const settled = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const done = (): void => {
    clearTimeout(timer);
    expired = true;
    finish();
  };
  const opening: ListCacheOpening = {
    settled,
    clearEpoch: listCacheClearEpoch(nodeId),
    get expired() {
      return expired;
    },
    done,
    undoInstalled: null,
  };
  const timer = setTimeout(done, budgetMs);
  openings.set(scope, opening);
  scope.onDispose("list-cache-open", done);
  return opening;
}

/** Opens `nodeId`'s cache into `scope`, just hydrated from its snapshot. */
export function requestListCacheOpen(scope: NodeScope, nodeId: string): void {
  const opening = beginListCacheOpening(scope, LIST_CACHE_OPEN_BUDGET_MS, nodeId);
  if (!opening) return;
  void loadListCache().then(
    (cache) => cache.runListCacheOpen(scope, nodeId, opening),
    () => opening.done(),
  );
}

/** Takes back what the open installed, with `undoSnapshotHydration`. */
export function undoListCache(scope: NodeScope): void {
  const opening = openings.get(scope);
  if (!opening) return;
  opening.done();
  forgetListParts(scope, "environment");
  forgetListParts(scope, "pipeline");
  const undo = opening.undoInstalled;
  opening.undoInstalled = null;
  if (!scope.disposed) undo?.();
}

/** Starts `scope`'s list cache writer once the module has loaded; returns the stop. */
export function startListCacheWriterOnDemand(scope: NodeScope): () => void {
  let stopped = false;
  let stop: (() => void) | null = null;
  void loadListCache().then(
    (cache) => {
      if (!stopped) stop = cache.startListCacheWriter(scope);
    },
    () => undefined,
  );
  return () => {
    stopped = true;
    stop?.();
    stop = null;
  };
}

/** Drops the entries of nodes not in `known` (the command node's registry). */
export function pruneListCachesOnDemand(known: ReadonlySet<string>): void {
  void loadListCache().then(
    (cache) => cache.pruneListCaches(known),
    () => undefined,
  );
}

function markPendingClear(): void {
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(LIST_CACHE_PENDING_CLEAR_KEY, "1");
  } catch {
    // Quota or a locked-down storage: the clear itself still runs.
  }
}

const pendingClears = new Map<string, object>();

export function listCacheClearPending(nodeId: string): boolean {
  return pendingClears.has(nodeId) || pendingClears.has("");
}

function clearProtectedListCache(nodeId = ""): void {
  invalidateListCache(nodeId || undefined);
  if (!nodeId) markPendingClear();
  const token = {};
  pendingClears.set(nodeId, token);
  void loadListCache()
    .then((cache) => (nodeId ? cache.clearListCache(nodeId) : cache.clearAllListCaches()))
    .then(
      () => {
        if (pendingClears.get(nodeId) === token) pendingClears.delete(nodeId);
      },
      () => undefined,
    );
}

// Content from a node under a credential clears with it, as the snapshots do.
registerProtectedRichCache("list-cache", {
  clearAll: () => clearProtectedListCache(),
  clearBackend: (nodeId) => clearProtectedListCache(nodeId),
});
