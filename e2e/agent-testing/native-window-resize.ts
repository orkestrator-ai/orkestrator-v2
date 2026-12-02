/**
 * Sizes for an Electron spec that resizes its native window and expects the
 * renderer to notice (terminal-input-resume-electron.spec.ts).
 *
 * The app opens its window at 1400x900 with an 800x600 minimum
 * (`apps/desktop/electron/window.ts`). On a screen smaller than that the
 * window manager, or Electron itself, has already shrunk the window, often to
 * its minimum, and a fixed "shrink by N" request is then clamped back to the
 * size the window already has: no resize happens and the renderer sends no
 * terminal resize. Sizes are in DIPs, so a scaled display counts too: under
 * `GDK_SCALE=2` a 1280x800 Xvfb screen is a 640x400 work area, below the
 * window's minimum.
 */

export interface WindowSize {
  width: number;
  height: number;
}

/** How far the spec's resize moves each dimension. */
export const NATIVE_RESIZE_STEP: WindowSize = { width: 240, height: 80 };

// Leave room for a terminal column or row to change at the fixture's default
// font and line height. The spec checks the resulting grid dimensions.
const MINIMUM_GRID_RESIZE: WindowSize = { width: 16, height: 24 };

/**
 * The size at which `current` fits inside `workArea`, never below `minimum`.
 * A window that already fits keeps its size, so the step is a no-op on a
 * screen larger than the window. When the minimum itself exceeds the work
 * area nothing fits, and the minimum is the closest the window can get.
 */
export function fitWithinWorkArea(
  current: WindowSize,
  workArea: WindowSize,
  minimum: WindowSize,
): WindowSize {
  return {
    width: Math.max(minimum.width, Math.min(current.width, workArea.width)),
    height: Math.max(minimum.height, Math.min(current.height, workArea.height)),
  };
}

/**
 * The size the spec resizes the window to from `current`, respecting the
 * window's minimum. Prefer a half-step or more, starting with a shrink.
 *
 * Try smaller moves within the work area before asking for growth past it.
 * A work area at or below the window minimum may have no room for a
 * change large enough to affect the terminal grid.
 */
export function nativeResizeTarget(
  current: WindowSize,
  minimum: WindowSize,
  workArea: WindowSize,
  step: WindowSize = NATIVE_RESIZE_STEP,
): WindowSize {
  const moves = (from: number, to: number, size: number) => Math.abs(to - from) >= size / 2;
  const shrunk = {
    width: Math.max(minimum.width, current.width - step.width),
    height: Math.max(minimum.height, current.height - step.height),
  };
  if (
    moves(current.width, shrunk.width, step.width) ||
    moves(current.height, shrunk.height, step.height)
  ) {
    return shrunk;
  }
  const grown = {
    width: Math.max(current.width, Math.min(workArea.width, current.width + step.width)),
    height: Math.max(current.height, Math.min(workArea.height, current.height + step.height)),
  };
  const widthMoves = moves(current.width, grown.width, step.width);
  const heightMoves = moves(current.height, grown.height, step.height);
  if (widthMoves || heightMoves) {
    return {
      width: widthMoves ? grown.width : current.width,
      height: heightMoves ? grown.height : current.height,
    };
  }
  for (const target of [shrunk, grown]) {
    if (
      target.width <= workArea.width &&
      target.height <= workArea.height &&
      (Math.abs(target.width - current.width) >= MINIMUM_GRID_RESIZE.width ||
        Math.abs(target.height - current.height) >= MINIMUM_GRID_RESIZE.height)
    ) {
      return target;
    }
  }
  return { width: current.width + step.width, height: current.height + step.height };
}
