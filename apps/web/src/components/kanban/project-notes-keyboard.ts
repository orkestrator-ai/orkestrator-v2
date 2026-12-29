import { detectShortcutPlatform, type ShortcutPlatform } from "@/lib/keyboard-shortcuts";

const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

/** Whether the page is on screen; another machine's workspace stays mounted while hidden. */
function onScreen(root: HTMLElement): boolean {
  return typeof root.checkVisibility !== "function" || root.checkVisibility();
}

/** Whether an open dialog covers the page: Radix hides everything outside it. */
function covered(root: HTMLElement): boolean {
  return root.closest("[aria-hidden='true'], [inert]") !== null;
}

/**
 * What a key press means for the notes page: null when it is not the page's save
 * shortcut, "save", or "keep" when only the browser's own save dialog is to be
 * stopped, because a dialog or another field on screen has the keyboard.
 */
export function notesSaveShortcut(
  event: KeyboardEvent,
  root: HTMLElement | null,
  platform: ShortcutPlatform = detectShortcutPlatform(),
): "save" | "keep" | null {
  if (!root || event.defaultPrevented || event.altKey || event.shiftKey) return null;
  const [held, other] =
    platform === "mac" ? [event.metaKey, event.ctrlKey] : [event.ctrlKey, event.metaKey];
  if (!held || other) return null;
  // A layout that types no Latin letter there (Cyrillic, Greek…) goes by the key's place.
  const isS = /^[\x21-\x7e]$/.test(event.key)
    ? event.key.toLowerCase() === "s"
    : event.code === "KeyS";
  if (!isS || !onScreen(root)) return null;
  const target = event.target instanceof Element ? event.target : null;
  const elsewhere = target !== null && !root.contains(target) && target.closest(EDITABLE) !== null;
  return covered(root) || elsewhere ? "keep" : "save";
}

/**
 * Whether the empty page may take the cursor as it opens: not from another field
 * or a dialog, nor from a user walking the project's tabs with the arrow keys.
 */
export function takesNotesFocus(root: HTMLElement | null): boolean {
  if (!root || !onScreen(root) || covered(root)) return false;
  const active = root.ownerDocument.activeElement;
  if (!active || root.contains(active)) return true;
  return !active.matches(EDITABLE) && !active.matches("[role='tab']:focus-visible");
}
