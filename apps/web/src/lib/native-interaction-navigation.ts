import type { NodeScope } from "@/lib/node-scope/node-scope";
import { defineScopedStore } from "@/lib/node-scope/scoped-store";

interface TabTarget {
  environmentId: string;
  tabId: string;
}

interface InteractionTarget extends TabTarget {
  interactionId: string;
}

/** `interactionId`: what the tab waits on, when a question's own card may take focus instead. */
interface ComposerTarget extends TabTarget {
  interactionId?: string;
}

/** How long a tab may take to show before the intent is stale. */
const FOCUS_INTENT_MS = 30_000;

/** One outstanding focus intent per node, including while its panes hydrate. */
export const interactionFocusStore = defineScopedStore<{
  target: (InteractionTarget & { expiresAt: number }) | null;
}>("native-interaction-focus", () => () => ({ target: null }));

export function requestInteractionFocus(scope: NodeScope, target: InteractionTarget | null): void {
  scope.store(interactionFocusStore).setState({
    target: target ? { ...target, expiresAt: Date.now() + FOCUS_INTENT_MS } : null,
  });
}

/** The failed tab whose newest message, its error, is brought into view (`useRequestedErrorView`). */
export const errorViewStore = defineScopedStore<{
  target: (TabTarget & { expiresAt: number }) | null;
}>("error-view", () => () => ({ target: null }));

export function requestErrorView(scope: NodeScope, target: TabTarget): void {
  scope.store(errorViewStore).setState({
    target: { ...target, expiresAt: Date.now() + FOCUS_INTENT_MS },
  });
}

/** The tab whose composer takes the keyboard once it is on show (`useRequestedComposerFocus`). */
export const composerFocusStore = defineScopedStore<{
  target: (ComposerTarget & { expiresAt: number }) | null;
}>("composer-focus", () => () => ({ target: null }));

export function requestComposerFocus(scope: NodeScope, target: ComposerTarget | null): void {
  scope.store(composerFocusStore).setState({
    target: target ? { ...target, expiresAt: Date.now() + FOCUS_INTENT_MS } : null,
  });
}
