import type { ApplicationMenuWindow } from "./application-menu.js";

export type MenuSourceWindow = {
  isDestroyed(): boolean;
  isFocused(): boolean;
  getTitle(): string;
};

/** A context whose only menu-relevant member is the window it wraps. */
export type MenuSourceContext = {
  window: MenuSourceWindow;
};

/**
 * Resolve the context that owns desktop commands. Native focus is authoritative
 * when Electron reports it; the most recently recorded focus is only a fallback
 * for window managers that temporarily report no focused BrowserWindow.
 *
 * While focus moves between two windows, both can report it: on Linux the new
 * window's `focus` event comes before the old one's `blur`, and
 * getFocusedWindow may still answer with the old one. The recorded window is
 * the later of the two, so it wins while it reports focus itself.
 */
export function resolveFocusedWindowContext<Context extends MenuSourceContext>(
  contexts: ReadonlyMap<number, Context>,
  focusedWindow: MenuSourceWindow | null | undefined,
  lastFocusedWindowId: number | null,
): Context | null {
  const recorded =
    lastFocusedWindowId === null ? null : (contexts.get(lastFocusedWindowId) ?? null);
  if (recorded && !recorded.window.isDestroyed() && recorded.window.isFocused()) return recorded;
  // getFocusedWindow can return the window whose DevTools has focus even
  // when the host window is not key (notably on a shared macOS desktop).
  // Do not let that stale candidate override an explicit Window-menu choice.
  if (focusedWindow?.isFocused()) {
    for (const context of contexts.values()) {
      if (context.window === focusedWindow) return context;
    }
  }
  return recorded;
}

/**
 * Project the live desktop windows into the plain data the menu template
 * renders. Destroyed windows are skipped before their title is read so a
 * window that is mid-teardown can neither appear in the list nor throw.
 */
export function projectMenuWindows<Context extends MenuSourceContext>(
  contexts: Iterable<[number, Context]>,
  focusedWindow: MenuSourceWindow | null | undefined,
): ApplicationMenuWindow[] {
  const windows: ApplicationMenuWindow[] = [];
  for (const [id, context] of contexts) {
    if (context.window.isDestroyed()) continue;
    windows.push({
      id,
      title: context.window.getTitle(),
      focused: context.window === focusedWindow,
    });
  }
  return windows;
}

export type FocusableWindow = {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
};

export type FocusableContext = {
  window: FocusableWindow;
};

/**
 * Restore, show and focus the window registered under `id`. A missing or
 * destroyed id is a no-op, so a click on a stale menu entry cannot throw.
 */
export function focusWindowById<Context extends FocusableContext>(
  contexts: ReadonlyMap<number, Context>,
  id: number,
): void {
  const context = contexts.get(id);
  if (!context || context.window.isDestroyed()) return;
  if (context.window.isMinimized()) context.window.restore();
  context.window.show();
  context.window.focus();
}

export type TitledWindow = {
  setTitle(title: string): void;
};

/**
 * Apply the connection-derived window title and refresh the application menu,
 * which is what keeps the Window list in step with a retitled window.
 */
export function applyWindowTitle(
  window: TitledWindow,
  productName: string,
  activeName: string | undefined,
  refreshMenu: () => void,
): void {
  window.setTitle(`${productName} — ${activeName ?? "Local"}`);
  refreshMenu();
}
