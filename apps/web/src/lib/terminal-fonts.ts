/**
 * The terminal's bundled font (ui-performance plan item 3003, LA-8b).
 *
 * FiraCode Nerd Font is two ~1 MB `woff2` faces declared with
 * `font-display: swap` in `index.css`. A browser fetches a face only once
 * text asks for it, so before this module the first terminal to open started
 * the fetch, drew with a fallback font and then had to refit once the face
 * arrived. Two pieces fix that:
 *
 * - `preloadTerminalFonts` is on the startup idle list, so the faces are
 *   usually in memory before any terminal opens.
 * - `afterTerminalFontLoads` replaces a wait on `document.fonts.ready`, which
 *   settles once the loads already in flight have finished. When the face had
 *   not been requested yet, `ready` resolved before it arrived and the terminal
 *   kept the fallback font's cell size. Asking for the face with
 *   `document.fonts.load` starts the fetch and resolves when it is usable.
 */

import { DEFAULT_TERMINAL_FONT_FAMILY } from "@orkestrator/protocol/app-config-defaults";

/** The `FontFaceSet` subset this module uses. */
interface TerminalFontSet {
  load(font: string): Promise<readonly unknown[]>;
}

function fontSet(): TerminalFontSet | null {
  if (typeof document === "undefined") return null;
  const fonts = (document as Document & { fonts?: Partial<TerminalFontSet> }).fonts;
  return fonts && typeof fonts.load === "function" ? (fonts as TerminalFontSet) : null;
}

/** Both declared weights of a font, as CSS `font` shorthands. */
function faceRequests(fontFamily: string, fontSize: number): string[] {
  return [`400 ${fontSize}px ${fontFamily}`, `700 ${fontSize}px ${fontFamily}`];
}

/**
 * Starts the bundled terminal font loading. An idle preload (plan item 1001):
 * it reads nothing from the backend, and a failure is ignored because the
 * terminal asks for the face again when it opens.
 */
export function preloadTerminalFonts(): Promise<unknown> {
  const fonts = fontSet();
  if (!fonts) return Promise.resolve();
  return Promise.all(
    faceRequests(`"${DEFAULT_TERMINAL_FONT_FAMILY}"`, 16).map((font) => fonts.load(font)),
  );
}

/**
 * Calls `onLoaded` once the faces of `fontFamily` (a CSS family list, as
 * xterm's `fontFamily` option holds it) are usable, so the terminal can
 * measure its cells again. Does nothing when the list names no downloadable
 * face (a system font: the first measurement was already right) or the load
 * fails (the face never arrives, so the fallback measurement stands).
 */
export function afterTerminalFontLoads(
  fontFamily: string | undefined,
  fontSize: number | undefined,
  onLoaded: () => void,
): void {
  const fonts = fontSet();
  if (!fonts || !fontFamily) return;
  const requests = faceRequests(fontFamily, fontSize && fontSize > 0 ? fontSize : 14);
  let loads: Promise<readonly (readonly unknown[])[]>;
  try {
    loads = Promise.all(requests.map((font) => fonts.load(font)));
  } catch {
    // An unparseable font shorthand throws synchronously in some engines.
    return;
  }
  void loads.then(
    (faces) => {
      if (faces.some((loaded) => loaded.length > 0)) onLoaded();
    },
    () => undefined,
  );
}
