import { describe, expect, test } from "bun:test";
import {
  clamp,
  MAX_PINCH_DELTA,
  MAX_SCALE,
  MIN_SCALE,
  panOffset,
  STEP,
  WHEEL_LINE_HEIGHT,
  wheelGesture,
  zoomedScale,
} from "./media-gallery-zoom";

const page = { width: 800, height: 600 };
const wheel = (init: Partial<Parameters<typeof wheelGesture>[0]>) =>
  wheelGesture(
    { deltaMode: 0, deltaX: 0, deltaY: 0, ctrlKey: false, metaKey: false, ...init },
    page,
  );

describe("gallery zoom arithmetic", () => {
  test("clamp keeps absolute requests inside the limits and below them only for a tiny fit", () => {
    expect(clamp(100)).toBe(MAX_SCALE);
    expect(clamp(0.001)).toBe(MIN_SCALE);
    expect(clamp(0.001, 0.02)).toBe(0.02);
    expect(clamp(0.5, 0.02)).toBe(0.5);
  });

  test("a pan never rescales, even below the current minimum after a resize", () => {
    // Fit at 2.5% on load; the window then doubled, so the fit is now 5%.
    expect(zoomedScale(0.025, 1, 0.05)).toBe(0.025);
    expect(zoomedScale(0.025, 1, 0.1)).toBe(0.025);
  });

  test("a zoom never moves against the gesture's direction", () => {
    // Zooming out from below the floor keeps the scale rather than snapping up.
    expect(zoomedScale(0.025, 0.8, 0.1)).toBe(0.025);
    // Zooming in from below the floor grows smoothly instead of jumping.
    expect(zoomedScale(0.025, 1.1, 0.1)).toBeCloseTo(0.0275, 10);
    // Zooming out above the floor stops at the floor.
    expect(zoomedScale(0.06, 0.5, 1)).toBe(MIN_SCALE);
    expect(zoomedScale(0.06, 0.5, 0.04)).toBe(0.04);
    // Zooming in stops at the maximum.
    expect(zoomedScale(10, 4, 1)).toBe(MAX_SCALE);
    expect(zoomedScale(MAX_SCALE, 0.5, 1)).toBe(MAX_SCALE / 2);
  });

  test("an invalid factor leaves the scale alone", () => {
    expect(zoomedScale(2, Number.NaN, 1)).toBe(2);
    expect(zoomedScale(2, 0, 1)).toBe(2);
    expect(zoomedScale(2, -1, 1)).toBe(2);
  });

  test("panOffset keeps a grab area of the image inside the stage", () => {
    expect(panOffset(-5000, 1000, 500)).toBe(32 - 1000);
    expect(panOffset(5000, 1000, 500)).toBe(500 - 32);
    expect(panOffset(10, 1000, 500)).toBe(10);
    // A tiny image keeps itself whole on screen.
    expect(panOffset(-50, 10, 500)).toBe(0);
  });
});

describe("wheel gestures", () => {
  test("a plain wheel pans by pixel, line and page deltas", () => {
    expect(wheel({ deltaX: 4, deltaY: -6 })).toEqual({ kind: "pan", dx: 4, dy: -6 });
    expect(wheel({ deltaMode: 1, deltaX: 1, deltaY: 3 })).toEqual({
      kind: "pan",
      dx: WHEEL_LINE_HEIGHT,
      dy: 3 * WHEEL_LINE_HEIGHT,
    });
    expect(wheel({ deltaMode: 2, deltaX: 0.5, deltaY: 1 })).toEqual({
      kind: "pan",
      dx: page.width / 2,
      dy: page.height,
    });
    expect(wheel({})).toBeNull();
  });

  test("Ctrl and Meta wheels zoom, smoothly for trackpad deltas", () => {
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const gesture = wheel({ ...modifier, deltaY: -10 });
      expect(gesture?.kind).toBe("zoom");
      expect(gesture?.kind === "zoom" && gesture.factor).toBeCloseTo(Math.exp(0.1), 10);
      // Horizontal-only movement with a modifier is neither a zoom nor a pan.
      expect(wheel({ ...modifier, deltaX: 10 })).toBeNull();
    }
  });

  test("a mouse notch with Ctrl zooms by at most one toolbar step", () => {
    const factor = (init: Partial<Parameters<typeof wheelGesture>[0]>) => {
      const gesture = wheel({ ctrlKey: true, ...init });
      if (gesture?.kind !== "zoom") throw new Error("expected a zoom");
      return gesture.factor;
    };
    expect(factor({ deltaY: -100 })).toBeCloseTo(STEP, 10);
    expect(factor({ deltaY: 120 })).toBeCloseTo(1 / STEP, 10);
    // Line and page wheels are capped the same way.
    expect(factor({ deltaMode: 1, deltaY: -3 })).toBeCloseTo(STEP, 10);
    expect(factor({ deltaMode: 2, deltaY: 1 })).toBeCloseTo(1 / STEP, 10);
    // Deltas within the cap are applied as reported.
    expect(factor({ deltaY: -MAX_PINCH_DELTA / 2 })).toBeCloseTo(Math.sqrt(STEP), 10);
  });
});
