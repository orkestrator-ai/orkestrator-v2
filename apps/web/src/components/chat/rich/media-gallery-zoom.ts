// Zoom and pan arithmetic for the transcript image viewer (`MediaGallery.tsx`),
// kept free of React and the DOM so every branch can be unit tested.

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 16;
/** One toolbar or keyboard zoom step. */
export const STEP = 1.25;
/** Pixels per line for a wheel event reported in lines (`deltaMode` 1). */
export const WHEEL_LINE_HEIGHT = 16;
/**
 * The largest zoom delta one Ctrl+wheel event may apply. Trackpad pinches
 * report a few pixels per event; a mouse notch reports about 100, which would
 * otherwise zoom by e (2.7×) at once. Capping at this value makes one notch
 * at most one toolbar step.
 */
export const MAX_PINCH_DELTA = 100 * Math.log(STEP);

/** An absolute scale request (toolbar, keyboard) within the zoom limits. */
export function clamp(scale: number, fit = 1): number {
  // Very large images may already fit below the usual minimum.
  return Math.min(MAX_SCALE, Math.max(Math.min(fit, MIN_SCALE), scale));
}

/**
 * The scale after a gesture multiplies `start` by `factor`. A pan (factor 1)
 * never rescales, and a zoom never moves the opposite way to the gesture: a
 * scale the user already has outside the current limits (the window grew
 * after they zoomed out below the usual minimum) is kept rather than snapped.
 */
export function zoomedScale(start: number, factor: number, fit: number): number {
  if (factor === 1 || !Number.isFinite(factor) || factor <= 0) return start;
  const lower = Math.min(fit, MIN_SCALE, start);
  const upper = Math.max(MAX_SCALE, start);
  return Math.min(upper, Math.max(lower, start * factor));
}

/** Leave a grab area visible after inertial scrolling, even for a tiny image. */
export function panOffset(offset: number, imageSize: number, stageSize: number): number {
  const visible = Math.min(32, imageSize, stageSize);
  return Math.max(visible - imageSize, Math.min(stageSize - visible, offset));
}

export type WheelInput = Pick<
  WheelEvent,
  "deltaMode" | "deltaX" | "deltaY" | "ctrlKey" | "metaKey"
>;
export type WheelGesture =
  { kind: "zoom"; factor: number } | { kind: "pan"; dx: number; dy: number } | null;

/**
 * Chromium delivers a trackpad pinch as Ctrl+wheel and a two-finger swipe as
 * a plain wheel; deltas may be in pixels, lines or pages.
 */
export function wheelGesture(
  event: WheelInput,
  page: { width: number; height: number },
): WheelGesture {
  const unit = event.deltaMode === 1 ? WHEEL_LINE_HEIGHT : 1;
  const dx = event.deltaX * (event.deltaMode === 2 ? page.width : unit);
  const dy = event.deltaY * (event.deltaMode === 2 ? page.height : unit);
  if (event.ctrlKey || event.metaKey) {
    if (!dy) return null;
    const capped = Math.max(-MAX_PINCH_DELTA, Math.min(MAX_PINCH_DELTA, dy));
    return { kind: "zoom", factor: Math.exp(-capped / 100) };
  }
  return dx || dy ? { kind: "pan", dx, dy } : null;
}
