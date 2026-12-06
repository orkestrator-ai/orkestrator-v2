import { describe, expect, test } from "bun:test";
import {
  isWebAnnotationSharedComponent,
  pickWebAnnotationComponentSelection,
  webAnnotationComponentGroupQualifies,
} from "./web-annotations-components.js";
import { webAnnotationSourceHintFields } from "./web-annotations.js";
import {
  isWebAnnotationSourceHint,
  validateWebAnnotationCaptureInput,
} from "./web-annotations-validation.js";
import { fixtureCaptureInput } from "./testing/web-annotations-fixtures.js";

describe("source hint placement", () => {
  const hint = { producer: "vite", path: "src/Button.tsx", component: "Button", verified: false };

  test("validation accepts target, ancestor and absent placement only", () => {
    expect(isWebAnnotationSourceHint({ ...hint, placement: "target" })).toBe(true);
    expect(isWebAnnotationSourceHint({ ...hint, placement: "ancestor" })).toBe(true);
    expect(isWebAnnotationSourceHint(hint)).toBe(true);
    expect(isWebAnnotationSourceHint({ ...hint, placement: "self" })).toBe(false);
    expect(isWebAnnotationSourceHint({ ...hint, placement: 0 })).toBe(false);
  });

  test("the known-fields copy keeps placement and drops anything else", () => {
    const forged = { ...hint, placement: "target", extra: "x" } as never;
    expect(webAnnotationSourceHintFields(forged)).toEqual({ ...hint, placement: "target" });
    expect(webAnnotationSourceHintFields({ ...hint, placement: "bogus" } as never)).toEqual(hint);
  });

  test("a capture input with a placed hint is valid", () => {
    const input = fixtureCaptureInput("element");
    const placed = {
      ...input,
      evidence: { ...input.evidence!, sourceHints: [{ ...hint, placement: "target" }] },
    };
    expect(validateWebAnnotationCaptureInput(placed).ok).toBe(true);
  });
});

describe("shared component framing", () => {
  test("accepts the two variants and refuses extra or malformed fields", () => {
    expect(isWebAnnotationSharedComponent({ source: "user" })).toBe(true);
    expect(isWebAnnotationSharedComponent({ source: "source-hint", key: "c-abc" })).toBe(true);
    expect(isWebAnnotationSharedComponent({ source: "user", key: "c-abc" })).toBe(false);
    expect(isWebAnnotationSharedComponent({ source: "source-hint" })).toBe(false);
    expect(isWebAnnotationSharedComponent({ source: "source-hint", key: "../x" })).toBe(false);
    expect(isWebAnnotationSharedComponent({ source: "guess" })).toBe(false);
    expect(isWebAnnotationSharedComponent(null)).toBe(false);
  });
});

describe("group threshold", () => {
  test("needs two notes on at least two pages", () => {
    expect(webAnnotationComponentGroupQualifies(2, 2)).toBe(true);
    expect(webAnnotationComponentGroupQualifies(5, 1)).toBe(false);
    expect(webAnnotationComponentGroupQualifies(1, 1)).toBe(false);
  });
});

describe("request preselection", () => {
  const note = (id: string, pageKey: string, minute: number) => ({
    id,
    pageKey,
    lastActivityAt: `2026-12-06T10:${String(minute).padStart(2, "0")}:00.000Z`,
  });

  test("twenty newer notes on one page and an older note on a second cover both pages", () => {
    const newer = Array.from({ length: 20 }, (_, index) => note(`a${index}`, "page-a", 30 + index));
    const older = note("b0", "page-b", 1);
    const picked = pickWebAnnotationComponentSelection([...newer, older], 20);
    expect(picked).toHaveLength(20);
    expect(new Set(picked.map((item) => item.pageKey))).toEqual(new Set(["page-a", "page-b"]));
    expect(picked.some((item) => item.id === "b0")).toBe(true);
    // The newest note of page A is kept; the oldest of page A is the one left out.
    expect(picked.some((item) => item.id === "a19")).toBe(true);
    expect(picked.some((item) => item.id === "a0")).toBe(false);
  });

  test("more pages than slots takes the newest note of the most recent pages", () => {
    const notes = Array.from({ length: 25 }, (_, index) => note(`n${index}`, `p${index}`, index));
    const picked = pickWebAnnotationComponentSelection(notes, 20);
    expect(picked).toHaveLength(20);
    expect(picked.map((item) => item.id)).toEqual(
      Array.from({ length: 20 }, (_, index) => `n${24 - index}`),
    );
  });

  test("ties break by note id so the pick is deterministic", () => {
    const notes = [note("b", "p1", 5), note("a", "p1", 5), note("c", "p2", 5)];
    expect(pickWebAnnotationComponentSelection(notes, 2).map((item) => item.id)).toEqual([
      "a",
      "c",
    ]);
  });
});
