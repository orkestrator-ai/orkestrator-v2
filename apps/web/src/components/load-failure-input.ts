import { useLayoutEffect, type RefObject } from "react";

/** Every failure screen now mounted. Several boundaries can fail together. */
const screens = new Set<HTMLElement>();

/** What had, or asked for, focus under the failure screens; it gets focus back when the last one goes. */
let returnFocus: HTMLElement | null = null;

/** The screen drawn on top: the last in the document, leaving out any in a hidden view. */
function topScreen(): HTMLElement | undefined {
  let top: HTMLElement | undefined;
  for (const screen of screens) {
    if (screen.getClientRects().length === 0) continue;
    if (!top || top.compareDocumentPosition(screen) & Node.DOCUMENT_POSITION_FOLLOWING) {
      top = screen;
    }
  }
  return top;
}

/** Moves focus to the next button of `screen`, wrapping at either end. */
function focusNextButton(screen: HTMLElement, backwards: boolean): void {
  const buttons = Array.from(screen.querySelectorAll("button"));
  const index = buttons.findIndex((button) => button === document.activeElement);
  const next = backwards ? (index > 0 ? index : buttons.length) - 1 : (index + 1) % buttons.length;
  buttons[next]?.focus();
}

/**
 * Gives the full-screen load failure message all mouse and keyboard input
 * while it is shown.
 *
 * A dialog it covers stays open, and Radix would still give that dialog focus,
 * Enter and Escape, and take a click on this screen for a click outside it,
 * which cancels an SSH prompt. The dialog can also open after the screen
 * appeared, so focus is held rather than taken once.
 */
export function useLoadFailureInput(ref: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    const screen = ref.current;
    if (!screen) return;
    const contains = (target: EventTarget | null) =>
      target instanceof Node && screen.contains(target);
    const remember = (target: EventTarget | null) => {
      if (
        target instanceof HTMLElement &&
        target !== document.body &&
        !Array.from(screens).some((other) => other.contains(target))
      ) {
        returnFocus = target;
      }
    };

    // Buttons act on `click` and on the key's default action, so neither needs
    // these events to travel further.
    const onPointerDown = (event: PointerEvent) => {
      if (contains(event.target)) event.stopPropagation();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (topScreen() !== screen) return;
      event.stopPropagation();
      if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        focusNextButton(screen, event.shiftKey);
      } else if (!contains(event.target)) {
        // Never press a button the user cannot see.
        if (event.key === "Enter" || event.key === " ") event.preventDefault();
        screen.focus({ preventScroll: true });
      }
    };
    const onFocusIn = (event: FocusEvent) => {
      if (topScreen() !== screen) return;
      event.stopPropagation();
      if (contains(event.target)) return;
      remember(event.target);
      screen.focus({ preventScroll: true });
    };
    const onFocusOut = (event: FocusEvent) => {
      if (contains(event.relatedTarget)) event.stopPropagation();
    };

    // The window's capture phase runs before Radix's listeners on the document.
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    // Below the document, where a dialog's focus trap listens, and above React's
    // roots, so components still see their own focus and blur.
    const root = document.documentElement;
    root.addEventListener("focusin", onFocusIn);
    root.addEventListener("focusout", onFocusOut);
    screens.add(screen);
    remember(document.activeElement);
    if (topScreen() === screen) screen.focus({ preventScroll: true });

    return () => {
      screens.delete(screen);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      root.removeEventListener("focusin", onFocusIn);
      root.removeEventListener("focusout", onFocusOut);
      const active = document.activeElement;
      const held = contains(active) || active === null || active === document.body;
      const next = topScreen();
      if (next) {
        if (held) next.focus({ preventScroll: true });
        return;
      }
      const target = returnFocus;
      returnFocus = null;
      if (held && target?.isConnected) target.focus({ preventScroll: true });
    };
  }, [ref]);
}
