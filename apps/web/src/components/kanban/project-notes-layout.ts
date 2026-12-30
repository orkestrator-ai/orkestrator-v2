/**
 * The notes' text column, about 80 to 90 characters in both views. `ch` is the
 * width of a zero, so the code font needs 88 of them, and the interface font,
 * whose letters are narrower than its digits, fewer. How much narrower depends
 * on the font: 66ch holds about 90 characters in macOS's San Francisco, whose
 * digits are wide, and about 83 in Arial or Verdana.
 */
export const NOTES_TEXT_COLUMN_CLASS = "max-w-[66ch]";
export const NOTES_CODE_COLUMN_CLASS = "max-w-[88ch]";

/** The app's quiet scrollbar all but vanishes on a pane this wide, so the notes' own is brighter. */
export const NOTES_SCROLLBAR_CLASS =
  "[scrollbar-color:color-mix(in_srgb,var(--color-muted-foreground)_65%,transparent)_transparent]";

/**
 * The same column as side padding, for the editor: the textarea spans the pane,
 * so its scrollbar is at the pane's edge and the wheel works beside the text.
 */
export const NOTES_CODE_COLUMN_PADDING_CLASS =
  "px-[max(1rem,calc((100%-88ch)/2))] sm:px-[max(1.5rem,calc((100%-88ch)/2))]";
