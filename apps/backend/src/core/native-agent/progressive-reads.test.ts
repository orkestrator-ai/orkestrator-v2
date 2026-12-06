import { describe, expect, spyOn, test } from "bun:test";
import { observedSettledBytes } from "./progressive-reads.js";
import { encodedValue } from "./projection-encoding.js";

function row(id: string, content: string) {
  return {
    id,
    role: "assistant",
    content,
    parts: [{ type: "text", content }],
    createdAt: "2026-12-06T00:00:00.000Z",
  };
}

function projection(rows: unknown[], revised?: unknown[]) {
  return {
    value: {
      identity: { environmentId: "env-1", platform: "codex", logicalSessionKey: "tab" },
      freshness: "current",
      messages: rows,
      ...(revised ? { revisedMessages: revised } : {}),
      historyEpoch: "g:1",
    },
    historyStartIndex: 0,
    ledgerRevision: 2,
  };
}

/** The charge before efficiency 2005 T-6: UTF-16 units of the whole value and the key. */
const wholeValueCharge = (key: string, value: unknown) =>
  2 * (key.length + JSON.stringify(value).length);

describe("observedSettledBytes", () => {
  const key = "env\0codex\0tab\0progressive-v1\0transcript";

  test("charges an ASCII projection what the whole-value serialization charged, within framing", () => {
    const value = projection(
      Array.from({ length: 40 }, (_, index) => row(`m${index}`, `row ${index} `.repeat(50))),
      [row("old", "revised")],
    );
    const charged = observedSettledBytes(key, value);
    const before = wholeValueCharge(key, value);
    expect(charged).toBeGreaterThanOrEqual(before);
    // Framing allowance: a comma per measured array and the wrapper key.
    expect(charged - before).toBeLessThanOrEqual(2 * 16);
  });

  test("never charges less than before for multibyte rows", () => {
    const value = projection([
      row("m1", "日本語のテキスト".repeat(200)),
      row("m2", "🙂".repeat(300)),
    ]);
    expect(observedSettledBytes(key, value)).toBeGreaterThanOrEqual(wholeValueCharge(key, value));
  });

  test("measures rows through the per-row memo instead of serializing them again", () => {
    const rows = Array.from({ length: 20 }, (_, index) => row(`m${index}`, "x".repeat(2_000)));
    // The transcript cache commit encodes each row once (`encodedBytesWithMessages`).
    for (const message of rows) encodedValue(message);
    const stringify = spyOn(JSON, "stringify");
    try {
      observedSettledBytes(key, projection(rows));
      const rowSerializations = stringify.mock.calls.filter(([argument]) =>
        rows.includes(argument as (typeof rows)[number]),
      );
      expect(rowSerializations).toHaveLength(0);
      // Only the small non-row fields are serialized: no call sees the rows.
      for (const [argument] of stringify.mock.calls) {
        expect((argument as { messages?: unknown })?.messages).toBeUndefined();
      }
    } finally {
      stringify.mockRestore();
    }
  });

  test("still serializes a value without rows, as before", () => {
    const view = { identity: { environmentId: "env-1" }, turn: { phase: "idle" } };
    expect(observedSettledBytes(key, view)).toBe(wholeValueCharge(key, view));
    expect(observedSettledBytes(key, null)).toBe(2 * (key.length + 4));
  });
});
