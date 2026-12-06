import type { StateSnapshot } from "react-virtuoso";
import type { SemanticAnchor } from "@/lib/transcript-scroll/transcript-scroll-controller";

// The scroll states `useVirtuosoScrollState` keeps for views that unmount,
// apart from the hook so the pane container can clear one without loading
// the transcript scroll controller with the shell (plan item 2003).

/** Maximum persisted scroll states to retain (LRU eviction) */
const MAX_PERSISTED_STATES = 200;

/**
 * Bumped when the meaning of a persisted entry changes, so an entry written by
 * another build is dropped rather than misread.
 */
export const PERSISTED_LAYOUT_VERSION = 3;

export interface PersistedEntry {
  version: number;
  snapshot: StateSnapshot;
  wantsStick: boolean;
  /**
   * The reader's semantic place. Pixel snapshots are presentation state that
   * a reflow (another width, font or projection) invalidates; this identity
   * is what a detached reader is returned to.
   */
  anchor: SemanticAnchor | null;
  /** Scroller width the snapshot was measured at. */
  widthPx: number;
  /**
   * Window width and root font size at capture. Pixel sizes measured under
   * another layout are stale after a reflow; the semantic anchor restores the
   * place instead.
   */
  layout: string;
}

export const persistedStates = new Map<string, PersistedEntry>();

export function setPersistedState(key: string, entry: PersistedEntry) {
  persistedStates.delete(key);
  persistedStates.set(key, entry);

  if (persistedStates.size > MAX_PERSISTED_STATES) {
    const oldestKey = persistedStates.keys().next().value;
    if (oldestKey) {
      persistedStates.delete(oldestKey);
    }
  }
}

export function clearPersistedVirtuosoState(persistKey: string) {
  persistedStates.delete(persistKey);
}
