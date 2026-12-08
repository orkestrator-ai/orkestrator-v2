import { useCallback, useRef, type MouseEvent, type PointerEvent } from "react";

/**
 * Selecting on press rather than on release (ui-performance plan item 2004,
 * NV-6): a tab or sidebar row answers the mouse button going down, about a
 * click's length earlier than `onClick`.
 *
 * Only a plain press qualifies: the primary button of a mouse with no
 * modifier held. A modified press (range and multi-select, the macOS
 * Control-click menu), a touch (which may start a scroll) and a pen keep
 * acting on `click`, as does keyboard activation (a click with a `detail` of
 * 0, or one after a key the element handled, see `reset`). The `click` that
 * ends a press which already selected is swallowed, so nothing runs twice.
 */

type PressEvent = Pick<
  PointerEvent<Element>,
  "button" | "pointerType" | "isPrimary" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey"
>;

/** The primary mouse button, pressed with no modifier. */
export function isPlainPrimaryPress(event: PressEvent): boolean {
  return (
    event.button === 0 &&
    event.pointerType === "mouse" &&
    event.isPrimary !== false &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey
  );
}

export interface SelectOnPressHandlers<T extends HTMLElement> {
  onPointerDown: (event: PointerEvent<T>) => void;
  /**
   * The press that selected also keeps the element from taking focus a
   * second time: focus was given before selecting, so whatever the selection
   * focuses next (a terminal, a composer) keeps it, as after a click.
   */
  onMouseDown: (event: MouseEvent<T>) => void;
  /** True when this click ends a press that already selected: do nothing more. */
  consumeClick: (event: MouseEvent<T>) => boolean;
  /**
   * Forgets a press that never clicked (it was dragged away). Call it from the
   * element's key handler, so a click the keyboard makes is never swallowed.
   */
  reset: () => void;
}

/**
 * Handlers that run `select` on a plain press. `ignore` names presses that
 * belong to a control inside the element (a close button, a checkbox).
 */
export function useSelectOnPress<T extends HTMLElement>(
  select: (event: PointerEvent<T>) => void,
  options: { enabled?: boolean; ignore?: (target: Element) => boolean } = {},
): SelectOnPressHandlers<T> {
  const { enabled = true, ignore } = options;
  const pressedRef = useRef(false);
  const onPointerDown = useCallback(
    (event: PointerEvent<T>) => {
      pressedRef.current = false;
      if (!enabled || !isPlainPrimaryPress(event)) return;
      if (event.target instanceof Element && ignore?.(event.target)) return;
      pressedRef.current = true;
      // The order a click had: the element is focused by the press, then
      // the selection runs and may move focus on.
      event.currentTarget.focus({ preventScroll: true });
      select(event);
    },
    [enabled, ignore, select],
  );
  const onMouseDown = useCallback((event: MouseEvent<T>) => {
    if (pressedRef.current && event.button === 0) event.preventDefault();
  }, []);
  const consumeClick = useCallback((event: MouseEvent<T>) => {
    if (event.detail === 0 || !pressedRef.current) {
      pressedRef.current = false;
      return false;
    }
    pressedRef.current = false;
    return true;
  }, []);
  const reset = useCallback(() => {
    pressedRef.current = false;
  }, []);
  return { onPointerDown, onMouseDown, consumeClick, reset };
}
