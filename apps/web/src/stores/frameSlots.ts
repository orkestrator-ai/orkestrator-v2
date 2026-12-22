import { useEffect, useLayoutEffect, useSyncExternalStore } from "react";

/**
 * A bounded, window-wide allocation of document frames.
 *
 * Ranks, highest first: an expanded document, one the reader is focused in or
 * has selected text in, a visible one, and one that scrolled out of view but
 * is still mounted. Within a rank, a frame the reader asked for by name comes
 * first, the latest request before earlier ones; then a frame that already holds
 * a slot keeps it, so scrolling does not churn reloads. A held frame is released only
 * when another block needs its slot. Nothing claims a slot before it has been
 * visible, so a long history preloads nothing.
 */
export type FrameRank = "expanded" | "interacting" | "visible" | "held";

const RANK_ORDER: Record<FrameRank, number> = {
  expanded: 3,
  interacting: 2,
  visible: 1,
  held: 0,
};

interface Claim {
  rank: FrameRank;
  /** From `nextRequest`; 0 when the reader never asked for this frame. */
  request: number;
  order: number;
  granted: boolean;
}

export interface FrameSlots {
  setClaim: (id: string, rank: FrameRank | null, request?: number) => void;
  granted: (id: string) => boolean;
  /**
   * Hold a claim while mounted. `rank` is the claim's current rank; `"held"`
   * keeps a slot this block already has and never asks for a new one.
   */
  useSlot: (id: string, rank: FrameRank | null, request?: number) => boolean;
  /** A number above every earlier one, for a frame the reader just asked for. */
  nextRequest: () => number;
  stats: () => { claims: number; granted: number };
  reset: () => void;
}

export function createFrameSlots(maxGranted: number): FrameSlots {
  const claims = new Map<string, Claim>();
  const listeners = new Set<() => void>();
  let nextOrder = 0;
  let lastRequest = 0;
  let version = 0;

  const publish = () => {
    version++;
    for (const listener of Array.from(listeners)) listener();
  };

  const allocate = () => {
    const ordered = Array.from(claims.values()).sort(
      (a, b) =>
        RANK_ORDER[b.rank] - RANK_ORDER[a.rank] ||
        b.request - a.request ||
        Number(b.granted) - Number(a.granted) ||
        a.order - b.order,
    );
    let changed = false;
    ordered.forEach((claim, index) => {
      const granted = index < maxGranted;
      if (claim.granted !== granted) {
        claim.granted = granted;
        changed = true;
      }
    });
    // A held claim can retain its current slot, but cannot queue for a new one.
    for (const [id, claim] of Array.from(claims)) {
      if (claim.rank === "held" && !claim.granted) claims.delete(id);
    }
    if (changed) publish();
  };

  const setClaim = (id: string, rank: FrameRank | null, request = 0) => {
    const existing = claims.get(id);
    if (rank === null) {
      if (!existing) return;
      claims.delete(id);
    } else if (existing) {
      if (existing.rank === rank && existing.request === request) return;
      existing.rank = rank;
      existing.request = request;
    } else {
      if (rank === "held") return;
      claims.set(id, { rank, request, order: nextOrder++, granted: false });
    }
    allocate();
  };

  const granted = (id: string) => claims.get(id)?.granted === true;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const readVersion = () => version;

  return {
    setClaim,
    granted,
    nextRequest: () => ++lastRequest,
    useSlot(id, rank, request = 0) {
      useSyncExternalStore(subscribe, readVersion, readVersion);
      const claim = rank === "held" && !claims.has(id) ? null : rank;
      useLayoutEffect(() => {
        setClaim(id, claim, request);
      }, [id, claim, request]);
      useEffect(
        () => () => {
          setClaim(id, null);
        },
        [id],
      );
      return granted(id);
    },
    stats: () => {
      let count = 0;
      for (const claim of claims.values()) if (claim.granted) count++;
      return { claims: claims.size, granted: count };
    },
    reset: () => {
      claims.clear();
      nextOrder = 0;
      lastRequest = 0;
      publish();
    },
  };
}
