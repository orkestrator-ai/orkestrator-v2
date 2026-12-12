import { describe, expect, test } from "bun:test";
import type { ReviewValidationOutput } from "@orkestrator/protocol/review-workflow";
import { knownValidationOutput, mergeValidationOutput } from "./validation-output-merge";

const anchor = (seed: string) => seed.padEnd(32, "0");

function output(
  stdout: Partial<NonNullable<ReviewValidationOutput["stdout"]>> | null,
  status: ReviewValidationOutput["status"] = "running",
): ReviewValidationOutput {
  return {
    resultId: "check",
    status,
    stdout: stdout
      ? { contentBase64: "", totalBytes: 0, startOffset: 0, anchor: anchor("a"), ...stdout }
      : null,
    stderr: null,
  };
}

describe("mergeValidationOutput", () => {
  test("rejects inconsistent lengths, invalid anchors and changed anchors on empty appends", () => {
    const held = mergeValidationOutput(
      null,
      output({ contentBase64: btoa("abcd"), totalBytes: 4 }),
    ).output;
    for (const fields of [{ totalBytes: 5 }, { anchor: "invalid" }, { anchor: anchor("b") }]) {
      const next = output({ mode: "append", startOffset: 4, totalBytes: 4, ...fields });
      expect(mergeValidationOutput(held, next).resync).toBe(true);
    }
  });

  test("resyncs an authoritative tail whose decoded bytes do not end at totalBytes", () => {
    const content = btoa("short");
    // Short read: five bytes cannot reach totalBytes 9 from offset 0.
    const short = output({ contentBase64: content, totalBytes: 9 });
    expect(mergeValidationOutput(null, short)).toEqual({ output: null, resync: true });
    // Overlong: five bytes from offset 2 run past totalBytes 5.
    const overlong = output({ contentBase64: content, totalBytes: 5, startOffset: 2 });
    expect(mergeValidationOutput(null, overlong).resync).toBe(true);
    // A short read also discards a valid held tail rather than keeping it.
    const held = mergeValidationOutput(
      null,
      output({ contentBase64: content, totalBytes: 5 }),
    ).output;
    expect(held).not.toBeNull();
    expect(mergeValidationOutput(held, short)).toEqual({ output: null, resync: true });
    // A short append cannot be placed either.
    const shortAppend = output({
      mode: "append",
      contentBase64: btoa("xy"),
      startOffset: 5,
      totalBytes: 9,
    });
    expect(mergeValidationOutput(held, shortAppend).resync).toBe(true);
  });

  test("resyncs a claimed length or a base64 payload larger than the bound", () => {
    const maxBytes = 8;
    // The claimed window exceeds the bound even though the payload is small.
    const oversizeClaim = output({ contentBase64: btoa("abcd"), totalBytes: 12, startOffset: 3 });
    expect(mergeValidationOutput(null, oversizeClaim, maxBytes).resync).toBe(true);
    // The payload alone is longer than any encoding of maxBytes bytes.
    const overlongPayload = output({
      contentBase64: btoa("a".repeat(maxBytes + 3)),
      totalBytes: maxBytes,
    });
    expect(mergeValidationOutput(null, overlongPayload, maxBytes).resync).toBe(true);
    // Exactly at the bound is accepted.
    const atBound = output({ contentBase64: btoa("a".repeat(maxBytes)), totalBytes: maxBytes });
    const merged = mergeValidationOutput(null, atBound, maxBytes);
    expect(merged.resync).toBe(false);
    expect(merged.output?.stdout?.bytes.length).toBe(maxBytes);
  });

  test("resyncs an invalid anchor on a non-empty tail or append", () => {
    const content = btoa("abcd");
    const tail = output({ contentBase64: content, totalBytes: 4, anchor: "not-an-anchor" });
    expect(mergeValidationOutput(null, tail).resync).toBe(true);
    const held = mergeValidationOutput(
      null,
      output({ contentBase64: content, totalBytes: 4 }),
    ).output;
    expect(mergeValidationOutput(held, tail).resync).toBe(true);
    const append = output({
      mode: "append",
      contentBase64: btoa("ef"),
      startOffset: 4,
      totalBytes: 6,
      anchor: "z".repeat(32),
    });
    expect(mergeValidationOutput(held, append).resync).toBe(true);
    // The same append with a valid anchor is placed after the held bytes.
    const placed = mergeValidationOutput(held, {
      ...append,
      stdout: { ...append.stdout!, anchor: anchor("c") },
    });
    expect(placed.resync).toBe(false);
    expect(new TextDecoder().decode(placed.output!.stdout!.bytes)).toBe("abcdef");
  });

  test("ten capped appends convert only new wire bytes and retain exactly one tail per stream", () => {
    const cap = 512 * 1024;
    const initial = output({ contentBase64: btoa("a".repeat(cap)), totalBytes: cap });
    let held = mergeValidationOutput(null, { ...initial, stderr: initial.stdout }).output!;
    const stderr = held.stderr;
    const chunk = btoa("b".repeat(1024));
    const decode = globalThis.atob;
    const encode = globalThis.btoa;
    let decoded = 0;
    let encoded = 0;
    try {
      globalThis.atob = (value) => {
        const binary = decode(value);
        decoded += binary.length;
        return binary;
      };
      globalThis.btoa = (value) => {
        encoded += value.length;
        return encode(value);
      };
      for (let i = 0; i < 10; i++) {
        const startOffset = cap + i * 1024;
        const next = output({
          mode: "append",
          contentBase64: chunk,
          startOffset,
          totalBytes: startOffset + 1024,
        });
        next.stderr = output({ mode: "append", startOffset: cap, totalBytes: cap }).stdout;
        held = mergeValidationOutput(held, next).output!;
        expect(held.stderr).toBe(stderr);
      }
    } finally {
      globalThis.atob = decode;
      globalThis.btoa = encode;
    }
    expect(decoded).toBe(10240);
    expect(encoded).toBe(0);
    expect(held.stdout!.bytes.buffer.byteLength).toBe(cap);
    expect(held.stdout!.startOffset).toBe(10240);
    expect(held.stdout).not.toHaveProperty("contentBase64");
    expect(new TextDecoder().decode(held.stdout!.bytes)).toBe(
      "a".repeat(cap - 10240) + "b".repeat(10240),
    );
  });

  test("appends bytes and keeps only the bounded tail", () => {
    const held = mergeValidationOutput(
      null,
      output({ contentBase64: btoa("abcd"), totalBytes: 4 }),
    ).output!;
    const merged = mergeValidationOutput(
      held,
      output({ contentBase64: btoa("efgh"), totalBytes: 8, startOffset: 4, mode: "append" }),
      6,
    );
    expect(merged.resync).toBe(false);
    expect(new TextDecoder().decode(merged.output!.stdout!.bytes)).toBe("cdefgh");
    expect(merged.output!.stdout).toMatchObject({ totalBytes: 8, startOffset: 2 });
  });

  test("merges a stderr append alongside an authoritative stdout tail", () => {
    const held = mergeValidationOutput(null, {
      ...output({ contentBase64: btoa("old"), totalBytes: 3 }),
      stderr: {
        contentBase64: btoa("err"),
        totalBytes: 3,
        startOffset: 0,
        anchor: anchor("e"),
        mode: "tail" as const,
      },
    }).output!;
    const next = {
      ...output({ contentBase64: btoa("new"), totalBytes: 3, anchor: anchor("b") }),
      stderr: {
        contentBase64: btoa("!"),
        totalBytes: 4,
        startOffset: 3,
        anchor: anchor("f"),
        mode: "append" as const,
      },
    };
    const merged = mergeValidationOutput(held, next);
    expect(merged.resync).toBe(false);
    expect(new TextDecoder().decode(merged.output!.stdout!.bytes)).toBe("new");
    expect(new TextDecoder().decode(merged.output!.stderr!.bytes)).toBe("err!");
    expect(merged.output!.stderr).toMatchObject({ totalBytes: 4, startOffset: 0 });
  });

  test("an append this client cannot place is a resync, never a guess", () => {
    const held = mergeValidationOutput(
      null,
      output({ contentBase64: btoa("abcd"), totalBytes: 4 }),
    ).output!;
    const merged = mergeValidationOutput(
      held,
      output({ contentBase64: btoa("zz"), totalBytes: 12, startOffset: 10, mode: "append" }),
    );
    expect(merged).toEqual({ output: null, resync: true });
    expect(
      mergeValidationOutput(null, output({ contentBase64: "", startOffset: 4, mode: "append" }))
        .resync,
    ).toBe(true);
  });

  test("identical answers keep the held object; a status change does not", () => {
    const held = mergeValidationOutput(
      null,
      output({ contentBase64: btoa("abcd"), totalBytes: 4 }),
    ).output!;
    const empty = output({ contentBase64: "", totalBytes: 4, startOffset: 4, mode: "append" });
    expect(mergeValidationOutput(held, empty).output).toBe(held);
    const sameTail = output({ contentBase64: btoa("abcd"), totalBytes: 4 });
    expect(mergeValidationOutput(held, sameTail).output).toBe(held);
    const settled = mergeValidationOutput(held, { ...empty, status: "passed" }).output!;
    expect(settled).not.toBe(held);
    expect(settled.stdout).toBe(held.stdout);
  });

  test("a tail replaces what is held and positions are echoed only with an anchor", () => {
    const held = mergeValidationOutput(
      null,
      output({ contentBase64: btoa("abcd"), totalBytes: 4 }),
    ).output!;
    const rotated = output({ contentBase64: btoa("new"), totalBytes: 3, anchor: anchor("b") });
    expect(
      new TextDecoder().decode(mergeValidationOutput(held, rotated).output!.stdout!.bytes),
    ).toBe("new");
    expect(knownValidationOutput(held)).toEqual({ stdout: { totalBytes: 4, anchor: anchor("a") } });
    expect(
      knownValidationOutput(mergeValidationOutput(null, output({ anchor: undefined })).output),
    ).toBeUndefined();
    expect(knownValidationOutput(null)).toBeUndefined();
  });
});
