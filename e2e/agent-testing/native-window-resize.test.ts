import { describe, expect, test } from "bun:test";
import { fitWithinWorkArea, nativeResizeTarget } from "./native-window-resize";

// The app's main window (apps/desktop/electron/window.ts).
const MINIMUM = { width: 800, height: 600 };

describe("fitWithinWorkArea", () => {
  test("leaves a window that already fits alone", () => {
    expect(
      fitWithinWorkArea({ width: 1400, height: 900 }, { width: 1920, height: 1170 }, MINIMUM),
    ).toEqual({ width: 1400, height: 900 });
  });

  test("shrinks a window larger than a 1280x800 screen to its work area", () => {
    expect(
      fitWithinWorkArea({ width: 1400, height: 900 }, { width: 1280, height: 800 }, MINIMUM),
    ).toEqual({ width: 1280, height: 800 });
  });

  test("stops at the window's minimum when the work area is smaller", () => {
    // GDK_SCALE=2 on a 1280x800 Xvfb screen: a 640x400 work area.
    expect(
      fitWithinWorkArea({ width: 801, height: 600 }, { width: 640, height: 400 }, MINIMUM),
    ).toEqual(MINIMUM);
    expect(
      fitWithinWorkArea({ width: 1400, height: 900 }, { width: 640, height: 400 }, MINIMUM),
    ).toEqual(MINIMUM);
  });
});

describe("nativeResizeTarget", () => {
  test("shrinks a large window by the full step, as the spec always did", () => {
    expect(
      nativeResizeTarget({ width: 1400, height: 900 }, MINIMUM, { width: 1920, height: 1170 }),
    ).toEqual({ width: 1160, height: 820 });
    expect(
      nativeResizeTarget({ width: 1280, height: 800 }, MINIMUM, { width: 1280, height: 800 }),
    ).toEqual({ width: 1040, height: 720 });
  });

  test("shrinks one dimension when only that one has room above the minimum", () => {
    // GDK_SCALE=2 on a 1920x1200 screen: the window fits at 960x600.
    expect(
      nativeResizeTarget({ width: 960, height: 600 }, MINIMUM, { width: 960, height: 600 }),
    ).toEqual({ width: 800, height: 600 });
  });

  test("grows within the work area when the window is at its minimum", () => {
    expect(
      nativeResizeTarget({ width: 800, height: 600 }, MINIMUM, { width: 1920, height: 1170 }),
    ).toEqual({ width: 1040, height: 680 });
    expect(
      nativeResizeTarget({ width: 800, height: 600 }, MINIMUM, { width: 1000, height: 620 }),
    ).toEqual({ width: 1000, height: 600 });
  });

  test("never asks for a size the minimum clamps back to the current one", () => {
    // The 2026-11-28 failure: an 801x600 window asked for 561x520, which the
    // 800x600 minimum clamped to 800x600, so nothing resized.
    const target = nativeResizeTarget({ width: 801, height: 600 }, MINIMUM, {
      width: 640,
      height: 400,
    });
    expect(target).toEqual({ width: 1041, height: 680 });
    expect(target.width).toBeGreaterThanOrEqual(MINIMUM.width);
    expect(target.height).toBeGreaterThanOrEqual(MINIMUM.height);
  });

  test("uses a smaller shrink or growth when the work area is close to the minimum", () => {
    const workArea = { width: 919, height: 639 };
    expect(nativeResizeTarget(workArea, MINIMUM, workArea)).toEqual(MINIMUM);
    expect(nativeResizeTarget(MINIMUM, MINIMUM, workArea)).toEqual(workArea);
  });

  test("stays within the work area when at least one terminal-sized move fits", () => {
    for (const width of [816, 850, 919, 920, 1000, 1280]) {
      for (const height of [600, 601, 639, 640, 700, 800]) {
        const workArea = { width, height };
        for (const current of [MINIMUM, workArea]) {
          const target = nativeResizeTarget(current, MINIMUM, workArea);
          expect(target.width).toBeGreaterThanOrEqual(MINIMUM.width);
          expect(target.height).toBeGreaterThanOrEqual(MINIMUM.height);
          expect(target.width).toBeLessThanOrEqual(width);
          expect(target.height).toBeLessThanOrEqual(height);
          expect(
            Math.abs(target.width - current.width) >= 16 ||
              Math.abs(target.height - current.height) >= 24,
          ).toBe(true);
        }
      }
    }
  });

  test("moves at least half a step when the work area allows it", () => {
    for (const width of [800, 801, 850, 919, 920, 1000, 1400]) {
      for (const height of [600, 601, 639, 640, 700, 900]) {
        const current = { width, height };
        const target = nativeResizeTarget(current, MINIMUM, { width: 1280, height: 800 });
        expect(
          Math.abs(target.width - width) >= 120 || Math.abs(target.height - height) >= 40,
        ).toBe(true);
        expect(target.width).toBeGreaterThanOrEqual(MINIMUM.width);
        expect(target.height).toBeGreaterThanOrEqual(MINIMUM.height);
      }
    }
  });
});
