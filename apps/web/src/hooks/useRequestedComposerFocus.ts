import { useEffect, useRef } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { isFocusHeldElsewhere } from "@/lib/background-focus";
import { composerFocusStore } from "@/lib/native-interaction-navigation";
import { useNodeScope } from "@/lib/node-scope/providers";
import { useScopedStore } from "@/lib/node-scope/scoped-store";

/**
 * Focus this tab's composer when navigation asked for it
 * (`requestComposerFocus`). Unlike `useComposerMountFocus` it also works for a
 * tab that was already on show in another pane, where nothing mounts or
 * becomes active. A phone keeps its keyboard down, and an open dialog or menu
 * keeps its focus.
 */
export function useRequestedComposerFocus({
  environmentId,
  tabId,
  isActive,
  focus,
  questionsTakeFocus = false,
}: {
  environmentId: string;
  tabId: string;
  /** Only the focused pane's visible tab answers. */
  isActive: boolean;
  focus: () => void;
  /** A question card in this tab focuses itself, so a request naming one is left to it. */
  questionsTakeFocus?: boolean;
}): void {
  const scope = useNodeScope();
  const isMobile = useMediaQuery("(max-width: 767px)");
  const focusRef = useRef(focus);
  useEffect(() => {
    focusRef.current = focus;
  }, [focus]);
  const target = useScopedStore(composerFocusStore, ({ target: current }) =>
    current?.environmentId === environmentId &&
    current.tabId === tabId &&
    !(questionsTakeFocus && current.interactionId)
      ? current
      : null,
  );
  useEffect(() => {
    if (!isActive || !target) return;
    const store = scope.store(composerFocusStore);
    const frame = requestAnimationFrame(() => {
      if (store.getState().target !== target) return;
      store.setState({ target: null });
      if (isMobile || target.expiresAt < Date.now() || isFocusHeldElsewhere()) return;
      focusRef.current();
    });
    return () => cancelAnimationFrame(frame);
  }, [isActive, isMobile, scope, target]);
}
