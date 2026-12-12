/**
 * The terminal's bundled font (ui-performance plan item 3003, LA-8b).
 *
 * FiraCode Nerd Font is declared with `font-display: swap` in `index.css` as
 * a ~90 KB text face per weight and one ~1 MB icon face shared by both weights
 * (network-bytes ticket 2020). The faces carry `unicode-range`s, so the icon
 * face is fetched only when a Nerd Font glyph is first drawn; the requests
 * below name no text and so ask only for the text faces. A browser fetches a
 * face only once text asks for it, so before this module the first terminal to open started
 * the fetch, drew with a fallback font and then had to refit once the face
 * arrived. Two pieces fix that:
 *
 * - The startup idle list calls `preloadTerminalFonts`, so the faces are
 *   usually in memory before any terminal opens.
 * - `afterTerminalFontLoads` replaces a wait on `document.fonts.ready`, which
 *   settles once the loads already in flight have finished. When the face had
 *   not been requested yet, `ready` resolved before it arrived and the terminal
 *   kept the fallback font's cell size. Asking for the face with
 *   `document.fonts.load` starts the fetch and resolves when it is usable.
 */

import { DEFAULT_TERMINAL_FONT_FAMILY } from "@orkestrator/protocol/app-config-defaults";
import type { Terminal } from "@xterm/xterm";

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
export async function preloadTerminalFonts(): Promise<void> {
  const fonts = fontSet();
  if (!fonts) return;
  await Promise.all(
    faceRequests(`"${DEFAULT_TERMINAL_FONT_FAMILY}"`, 16).map(async (font) => fonts.load(font)),
  );
}

/**
 * Calls `onLoaded` as each downloadable weight becomes usable. A slow or
 * failed weight does not hold up the other one.
 */
export function afterTerminalFontLoads(
  fontFamily: string | undefined,
  fontSize: number | undefined,
  onLoaded: () => void,
): void {
  const fonts = fontSet();
  if (!fonts || !fontFamily) return;
  const requests = faceRequests(fontFamily, fontSize && fontSize > 0 ? fontSize : 14);
  for (const font of requests) {
    let load: Promise<readonly unknown[]>;
    try {
      load = fonts.load(font);
    } catch {
      // An unparseable font shorthand throws synchronously in some engines.
      continue;
    }
    void load.then(
      (faces) => {
        if (faces.length > 0) onLoaded();
      },
      () => undefined,
    );
  }
}

/** Triggers xterm's character measurement while keeping the CSS font list equivalent. */
export function remeasureTerminalFont(terminal: Pick<Terminal, "options">): void {
  const { fontFamily } = terminal.options;
  if (!fontFamily) return;
  // xterm ignores a same-value write. Whitespace changes the option string
  // without changing how CSS resolves the family list.
  terminal.options.fontFamily = `${fontFamily} `;
  terminal.options.fontFamily = fontFamily;
}
