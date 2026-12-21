import { describe, expect, test } from "bun:test";
import { revealedScrollLeft } from "./reveal-in-strip";

const strip = { left: 100, right: 400 };

describe("revealedScrollLeft", () => {
  test("leaves a fully visible item where it is", () => {
    expect(revealedScrollLeft(50, strip, { left: 120, right: 200 })).toBe(50);
  });

  test("scrolls forward just far enough to show an item past the end", () => {
    expect(revealedScrollLeft(50, strip, { left: 450, right: 520 })).toBe(170);
  });

  test("scrolls back to show an item before the start", () => {
    expect(revealedScrollLeft(200, strip, { left: 40, right: 90 })).toBe(140);
  });

  test("aligns an item wider than the strip with its start", () => {
    expect(revealedScrollLeft(0, strip, { left: 300, right: 800 })).toBe(200);
  });
});
