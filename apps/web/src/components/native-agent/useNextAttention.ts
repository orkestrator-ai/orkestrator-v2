import { useLayoutEffect, useMemo, useRef } from "react";
import { chooseNextAttention, openNextAttention, type NextAttention } from "@/lib/next-attention";
import { useNodeScope } from "@/lib/node-scope/providers";

export interface NextAttentionNavigation {
  /** Call before sending: the reply must not change the destination. */
  choose: () => NextAttention;
  /**
   * Call once the message is accepted, with what `choose` returned. Does
   * nothing if the user has left this tab since, for another tab or another
   * pane: they have already gone somewhere, so must not be moved again.
   */
  open: (next: NextAttention) => void;
}

/** "Send and go to next" for one agent tab. */
export function useNextAttention({
  environmentId,
  tabId,
  isActive,
  ownsGlobalShortcuts,
}: {
  environmentId: string;
  tabId: string;
  /** The tab is on show. In a split layout that is true of every pane's front tab. */
  isActive: boolean;
  /** Its pane is the focused one; where absent, being on show is enough. */
  ownsGlobalShortcuts: boolean | undefined;
}): NextAttentionNavigation {
  const { nodeId } = useNodeScope();
  const isFocused = isActive && (ownsGlobalShortcuts ?? true);
  // The choices made since the user last left. Leaving drops them all.
  const pendingRef = useRef(new WeakSet<NextAttention>());
  const presenceRef = useRef({ isActive: false, isFocused: false });
  useLayoutEffect(() => {
    const before = presenceRef.current;
    presenceRef.current = { isActive, isFocused };
    // Losing the pane is leaving. Never having had it is not: a composer
    // reached with the keyboard sends without its pane becoming the focused one.
    if ((before.isActive && !isActive) || (before.isFocused && !isFocused))
      pendingRef.current = new WeakSet();
  }, [isActive, isFocused]);
  useLayoutEffect(
    () => () => {
      pendingRef.current = new WeakSet();
    },
    [],
  );
  return useMemo(
    () => ({
      choose: () => {
        const next = chooseNextAttention({ nodeId, environmentId, tabId });
        pendingRef.current.add(next);
        return next;
      },
      open: (next) => {
        if (pendingRef.current.delete(next)) openNextAttention(next);
      },
    }),
    [environmentId, nodeId, tabId],
  );
}
