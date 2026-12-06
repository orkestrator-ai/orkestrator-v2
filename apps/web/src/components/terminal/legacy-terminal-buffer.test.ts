import { describe, expect, test } from "bun:test";
import {
  LEGACY_TERMINAL_BUFFER_MAX_BYTES,
  serializeLegacyTerminalBuffer,
  utf8FitsWithin,
} from "./legacy-terminal-buffer";

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

describe("legacy terminal buffer", () => {
  test("answers the same as encoding, without encoding text far under the bound", () => {
    const max = 30;
    for (const text of [
      "",
      "a".repeat(10),
      "a".repeat(30),
      "a".repeat(31),
      "é".repeat(15),
      "é".repeat(16),
      "→".repeat(10),
      "→".repeat(11),
      "😀".repeat(7),
      "😀".repeat(8),
      "\uD800".repeat(10),
      "\uD800".repeat(11),
    ]) {
      expect(utf8FitsWithin(text, max)).toBe(utf8Bytes(text) <= max);
    }
  });

  test("halves the scrollback until the multi-byte buffer fits", () => {
    const depths: Array<number | undefined> = [];
    const line = "→".repeat(100);
    const output = serializeLegacyTerminalBuffer((options) => {
      depths.push(options?.scrollback);
      return `${line}\n`.repeat(options?.scrollback ?? 4_000);
    }, 4_000);
    expect(utf8Bytes(output)).toBeLessThanOrEqual(LEGACY_TERMINAL_BUFFER_MAX_BYTES);
    expect(depths).toEqual([undefined, 2_000, 1_000]);
  });

  test("refuses a screen that cannot fit at all", () => {
    expect(() =>
      serializeLegacyTerminalBuffer(() => "x".repeat(LEGACY_TERMINAL_BUFFER_MAX_BYTES + 1), 0),
    ).toThrow("Current terminal screen exceeds the legacy buffer limit");
  });
});
