/**
 * Keeps an inline frame from resizing forever.
 *
 * A page whose height depends on its own frame (a scrollbar that appears and
 * wraps a line, a chart that redraws to the height it is given) can report a
 * taller and a shorter height in turn without end. Once the reported height
 * has turned round {@link MAX_TURNS} times within {@link WINDOW_MS}, the tallest
 * height of that spell becomes a floor: the page may still grow, never shrink.
 */
const MAX_TURNS = 4;
const WINDOW_MS = 2_000;

export interface FrameHeightStabilizer {
  /** The height to apply for a reported one. */
  next: (height: number, at?: number) => number;
}

export function createFrameHeightStabilizer(): FrameHeightStabilizer {
  let last: number | null = null;
  let direction = 0;
  let floor: number | null = null;
  let recent: Array<{ at: number; height: number }> = [];
  return {
    next(height, at = Date.now()) {
      if (floor !== null) return Math.max(floor, height);
      if (last === null || height === last) {
        last = height;
        return height;
      }
      const turned = Math.sign(height - last);
      if (direction !== 0 && turned !== direction) {
        recent = recent.filter((turn) => at - turn.at <= WINDOW_MS);
        recent.push({ at, height: last });
        if (recent.length >= MAX_TURNS) {
          floor = Math.max(height, ...recent.map((turn) => turn.height));
          return floor;
        }
      }
      direction = turned;
      last = height;
      return height;
    },
  };
}
