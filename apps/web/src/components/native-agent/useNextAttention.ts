import { useLayoutEffect, useMemo, useRef } from "react";
import { chooseNextAttention, openNextAttention, type NextAttention } from "@/lib/next-attention";
import { useNodeScope } from "@/lib/node-scope/providers";

export interface NextAttentionNavigation {
  /** Call before sending: the reply must not change the destination. */
  choose: () => NextAttention;
  /**
   * Call once the message is accepted. Does nothing if this tab is no longer
   * on show: the user has already gone somewhere, so must not be moved again.
   */
  open: (next: NextAttention) => void;
}

/** "Send and go to next" for one agent tab. */
export function useNextAttention(
  environmentId: string,
  tabId: string,
  isActive: boolean,
): NextAttentionNavigation {
  const { nodeId } = useNodeScope();
  const shownRef = useRef(false);
  useLayoutEffect(() => {
    shownRef.current = isActive;
    return () => {
      shownRef.current = false;
    };
  }, [isActive]);
  return useMemo(
    () => ({
      choose: () => chooseNextAttention({ nodeId, environmentId, tabId }),
      open: (next) => {
        if (shownRef.current) openNextAttention(next);
      },
    }),
    [environmentId, nodeId, tabId],
  );
}
