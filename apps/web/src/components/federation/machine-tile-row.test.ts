import { describe, expect, test } from "bun:test";
import {
  TILE_ROW_WHEEL_LINE_PX,
  machineTileRowClassName,
  scrollTileRowByWheel,
  type TileRowWheel,
} from "./machine-tile-row";

const wheel = (overrides: Partial<TileRowWheel> = {}): TileRowWheel => ({
  deltaX: 0,
  deltaY: 3,
  deltaMode: 0,
  shiftKey: false,
  ctrlKey: false,
  metaKey: false,
  ...overrides,
});

const row = () => ({ scrollLeft: 100, clientWidth: 300 });

describe("scrollTileRowByWheel", () => {
  test.each([
    ["pixels", 0, 3],
    ["lines", 1, 3 * TILE_ROW_WHEEL_LINE_PX],
    ["pages", 2, 3 * 300],
  ] as const)("a vertical wheel in %s scrolls the row sideways", (_, deltaMode, by) => {
    const target = row();
    expect(scrollTileRowByWheel(target, wheel({ deltaMode }), false)).toBe(true);
    expect(target.scrollLeft).toBe(100 + by);
  });

  test("an upward wheel scrolls back toward the first machine", () => {
    const target = row();
    expect(scrollTileRowByWheel(target, wheel({ deltaY: -2, deltaMode: 1 }), false)).toBe(true);
    expect(target.scrollLeft).toBe(100 - 2 * TILE_ROW_WHEEL_LINE_PX);
  });

  test.each([
    ["Wrap list", wheel(), true],
    ["a horizontal gesture", wheel({ deltaX: 5 }), false],
    ["Shift+wheel", wheel({ shiftKey: true }), false],
    ["Ctrl+wheel zoom", wheel({ ctrlKey: true }), false],
    ["Meta+wheel", wheel({ metaKey: true }), false],
    ["a wheel with no vertical movement", wheel({ deltaY: 0 }), false],
  ] as const)("%s is left to the browser", (_, event, wrap) => {
    const target = row();
    expect(scrollTileRowByWheel(target, event, wrap)).toBe(false);
    expect(target.scrollLeft).toBe(100);
  });
});

describe("machineTileRowClassName", () => {
  test("Scroll keeps one row with its own sideways overflow and thin scrollbar", () => {
    const classes = machineTileRowClassName(false).split(" ");
    expect(classes).toContain("overflow-x-auto");
    expect(classes).toContain("[scrollbar-width:thin]");
    expect(classes).not.toContain("flex-wrap");
  });

  test("Wrap list wraps and has no sideways overflow", () => {
    const classes = machineTileRowClassName(true).split(" ");
    expect(classes).toContain("flex-wrap");
    expect(classes).not.toContain("overflow-x-auto");
  });
});
