/**
 * The CSS zoom on the root element, 1 when there is none. Browser clients apply
 * the app's zoom level this way (`App.tsx`). Viewport measurements
 * (`getBoundingClientRect`, `innerWidth`) include it and style lengths are
 * scaled by it, so divide the first by it before writing them as the second.
 */
export function rootCssZoom(): number {
  const value = getComputedStyle(document.documentElement).zoom ?? "";
  const parsed = Number.parseFloat(value) / (value.endsWith("%") ? 100 : 1);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}
