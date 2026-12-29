import { useEffect, useRef } from "react";
import { errorViewStore } from "@/lib/native-interaction-navigation";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useScopedStore } from "@/lib/node-scope/scoped-store";

/**
 * Scroll this tab to its latest message when navigation opened it for its
 * failure (`requestErrorView`): a failed turn's error is the last thing in the
 * transcript, and a reader who had scrolled away would otherwise come back to
 * the place they left.
 */
export function useRequestedErrorView({
  environmentId,
  tabId,
  ready,
  showLatest,
}: {
  environmentId: string;
  tabId: string;
  /** The tab is on show and its transcript has rows. */
  ready: boolean;
  showLatest: () => void;
}): void {
  const scope = useNodeScope();
  const showLatestRef = useRef(showLatest);
  useEffect(() => {
    showLatestRef.current = showLatest;
  }, [showLatest]);
  const target = useScopedStore(errorViewStore, ({ target: current }) =>
    current?.environmentId === environmentId && current.tabId === tabId ? current : null,
  );
  useEffect(() => {
    if (!ready || !target) return;
    const store = scope.store(errorViewStore);
    // After the frame that restores a returning reader's place.
    const frame = requestAnimationFrame(() => {
      if (store.getState().target !== target) return;
      store.setState({ target: null });
      if (target.expiresAt >= Date.now()) showLatestRef.current();
    });
    return () => cancelAnimationFrame(frame);
  }, [ready, scope, target]);
}
