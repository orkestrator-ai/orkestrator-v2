import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createFilesSessionsApi } from "@/lib/backend/files-sessions";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedSlot } from "@/lib/node-scope-slots";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import type { PersistedPaneLayout } from "@/types";

/**
 * Pane layouts read ahead of an environment's first open (ui-performance plan
 * item 2004, NV-3): on pointer intent over a sidebar row and, once after boot,
 * for a few recently used environments.
 *
 * A prefetch only warms this cache. It never touches the pane store, so an
 * environment the user never opens shows nothing different, and the layout's
 * compare-and-swap revision, reconciliation and `finishHydration` all run in
 * hydration exactly as they do for a fresh read. `get_pane_layout` is a
 * backend store read: no bridge, no session liveness.
 *
 * An entry answers one hydration and only while it is young. A layout change
 * announced for the environment, or a resync, drops it: an environment that
 * is not hydrated ignores those announcements, so a held read could otherwise
 * miss one.
 */

/** How long a prefetched layout may answer hydration. */
export const PANE_LAYOUT_PREFETCH_TTL_MS = 20_000;
/** Upper bound on held prefetches per node; the oldest is dropped first. */
export const MAX_PANE_LAYOUT_PREFETCHES = 16;

interface PrefetchEntry {
  read: Promise<PersistedPaneLayout | null>;
  startedAt: number;
}

interface PrefetchState {
  readonly entries: Map<string, PrefetchEntry>;
  /** Test seam and clock. */
  now: () => number;
}

const prefetchState = defineScopedSlot<PrefetchState>("pane-layout-prefetch", () => ({
  entries: new Map(),
  now: () => Date.now(),
}));

/** `scope`'s layout read: the suites' mocked named export on the app's command scope. */
export function paneLayoutReader(
  scope: NodeScope,
): (environmentId: string) => Promise<PersistedPaneLayout | null> {
  return backendApiForScope(scope, createFilesSessionsApi, {
    getPaneLayout: backend.getPaneLayout,
  }).getPaneLayout;
}

function fresh(state: PrefetchState, entry: PrefetchEntry | undefined): entry is PrefetchEntry {
  return entry !== undefined && state.now() - entry.startedAt < PANE_LAYOUT_PREFETCH_TTL_MS;
}

/**
 * Starts reading `environmentId`'s layout unless the pane store already
 * hydrated it (or is hydrating it) or a young read is held. Returns whether a
 * read was started.
 */
export function prefetchPaneLayout(environmentId: string, scope: NodeScope): boolean {
  if (scope.store(paneLayoutStore).getState().hydration.has(environmentId)) return false;
  const state = prefetchState(scope);
  if (fresh(state, state.entries.get(environmentId))) return false;
  const read = paneLayoutReader(scope)(environmentId);
  const entry: PrefetchEntry = { read, startedAt: state.now() };
  state.entries.delete(environmentId);
  state.entries.set(environmentId, entry);
  while (state.entries.size > MAX_PANE_LAYOUT_PREFETCHES) {
    const oldest = state.entries.keys().next().value;
    if (oldest === undefined) break;
    state.entries.delete(oldest);
  }
  // A failed prefetch is never used: hydration reads for itself.
  read.catch(() => {
    if (state.entries.get(environmentId) === entry) state.entries.delete(environmentId);
  });
  return true;
}

/**
 * The layout read hydration should use for `environmentId`: a held prefetch
 * (taken, so it answers once), or `undefined` when hydration has to read.
 * A prefetch that fails is replaced by a fresh read.
 */
export function takePrefetchedPaneLayout(
  environmentId: string,
  scope: NodeScope,
): Promise<PersistedPaneLayout | null> | undefined {
  const state = prefetchState(scope);
  const entry = state.entries.get(environmentId);
  state.entries.delete(environmentId);
  if (!fresh(state, entry)) return undefined;
  return entry.read.catch(() => paneLayoutReader(scope)(environmentId));
}

/** Drops a held read of `environmentId`'s layout: the layout changed after it began. */
export function invalidatePrefetchedPaneLayout(environmentId: string, scope: NodeScope): void {
  prefetchState(scope).entries.delete(environmentId);
}

/** Drops every held read on `scope`'s node: a resync may have missed announcements. */
export function clearPrefetchedPaneLayouts(scope: NodeScope): void {
  prefetchState(scope).entries.clear();
}

/** Test seam: replace the clock of `scope`'s prefetches. */
export function setPaneLayoutPrefetchClockForTests(scope: NodeScope, now: () => number): void {
  prefetchState(scope).now = now;
}
