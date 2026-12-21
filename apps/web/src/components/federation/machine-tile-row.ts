import { cn } from "@/lib/utils";

/**
 * The machine tile row's own layout, shared by the live row and the
 * placeholder the sidebar shows while the tiles' code loads. Scroll keeps
 * every tile in one row that scrolls sideways, with a thin scrollbar on fine
 * pointers; that scrollbar takes height on desktops with classic scrollbars,
 * so the placeholder has to keep it too or the list below moves on load.
 */
export function machineTileRowClassName(wrap: boolean): string {
  return cn(
    "flex shrink-0 gap-1.5 border-b border-border/50 px-2.5 py-2 select-none",
    wrap
      ? "flex-wrap"
      : "overflow-x-auto overflow-y-hidden overscroll-x-contain scroll-px-2.5 [scrollbar-width:thin] pointer-coarse:[scrollbar-width:none]",
  );
}

/** One tile's size, shared by the live tile and its placeholder. */
export const MACHINE_TILE_SIZE_CLASS = "size-10 shrink-0 rounded-lg";

/** The parts of a wheel event the row reads. */
export interface TileRowWheel {
  deltaX: number;
  deltaY: number;
  /** `WheelEvent.deltaMode`: 0 pixels, 1 lines, 2 pages. */
  deltaMode: number;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}

/** How many pixels one wheel "line" scrolls the row. */
export const TILE_ROW_WHEEL_LINE_PX = 16;

/**
 * Turns a vertical mouse wheel over the Scroll row into horizontal
 * scrolling, so a mouse can reach the offscreen machines. Wrap list,
 * horizontal gestures (trackpads, tilt wheels), Shift+wheel and zoom stay
 * with the browser. Returns whether it scrolled the row.
 */
export function scrollTileRowByWheel(
  row: { scrollLeft: number; clientWidth: number },
  wheel: TileRowWheel,
  wrap: boolean,
): boolean {
  if (wrap || wheel.deltaX || wheel.shiftKey || wheel.ctrlKey || wheel.metaKey) return false;
  if (!wheel.deltaY) return false;
  const unit =
    wheel.deltaMode === 2 ? row.clientWidth : wheel.deltaMode === 1 ? TILE_ROW_WHEEL_LINE_PX : 1;
  row.scrollLeft += wheel.deltaY * unit;
  return true;
}
