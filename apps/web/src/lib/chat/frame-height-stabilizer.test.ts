import { describe, expect, test } from "bun:test";
import { createFrameHeightStabilizer } from "./frame-height-stabilizer";

describe("frame height stabilizer", () => {
  test("ordinary growth and shrinking pass through", () => {
    const heights = createFrameHeightStabilizer();
    expect([200, 400, 300, 900].map((height, at) => heights.next(height, at * 100))).toEqual([
      200, 400, 300, 900,
    ]);
  });

  test("a page that keeps turning round settles on its tallest height, and may still grow", () => {
    const heights = createFrameHeightStabilizer();
    const applied = Array.from({ length: 12 }, (_, index) =>
      heights.next(index % 2 === 0 ? 400 : 417, index * 50),
    );
    expect(applied.slice(6)).toEqual(Array(6).fill(417));
    expect(heights.next(600, 700)).toBe(600);
    expect(heights.next(300, 800)).toBe(417);
  });

  test("turns spread over time, such as a reader opening and closing a section, never settle", () => {
    const heights = createFrameHeightStabilizer();
    for (let index = 0; index < 20; index++) {
      const height = index % 2 === 0 ? 400 : 800;
      expect(heights.next(height, index * 1_000)).toBe(height);
    }
  });
});
