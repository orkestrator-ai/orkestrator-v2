import { DEFAULT_TERMINAL_SCROLLBACK } from "@/constants/terminal";

export const LEGACY_TERMINAL_BUFFER_MAX_BYTES = 500 * 1024;

const encoder = new TextEncoder();

/**
 * Whether `text` is at most `maxBytes` of UTF-8. A UTF-16 code unit is at
 * most three UTF-8 bytes, so text whose length times three is already within
 * the bound needs no encoding to tell (U-11); only text near or over it is
 * encoded and counted.
 */
export function utf8FitsWithin(text: string, maxBytes: number): boolean {
  if (text.length * 3 <= maxBytes) return true;
  if (text.length > maxBytes) return false;
  return encoder.encode(text).byteLength <= maxBytes;
}

/**
 * The legacy terminal buffer: the screen and as much scrollback as fits
 * {@link LEGACY_TERMINAL_BUFFER_MAX_BYTES}, halving the depth until it does.
 * Throws when the screen alone does not fit.
 */
export function serializeLegacyTerminalBuffer(
  serialize: (options?: { scrollback?: number }) => string,
  configuredScrollback: unknown,
): string {
  let scrollback =
    typeof configuredScrollback === "number" && Number.isFinite(configuredScrollback)
      ? Math.max(0, Math.floor(configuredScrollback))
      : DEFAULT_TERMINAL_SCROLLBACK;
  let output = serialize();
  while (!utf8FitsWithin(output, LEGACY_TERMINAL_BUFFER_MAX_BYTES)) {
    if (scrollback === 0) {
      throw new Error("Current terminal screen exceeds the legacy buffer limit");
    }
    scrollback = Math.floor(scrollback / 2);
    output = serialize({ scrollback });
  }
  return output;
}
