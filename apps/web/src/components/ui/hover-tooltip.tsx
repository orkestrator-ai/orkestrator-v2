import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

type TooltipSide = "bottom" | "right";
type TooltipAlign = "center" | "start" | "end";

type TooltipPosition = {
  left?: number;
  right?: number;
  top: number;
  transform?: string;
};

function getTooltipPosition(
  rect: DOMRect,
  side: TooltipSide,
  align: TooltipAlign,
  sideOffset: number,
): TooltipPosition {
  if (side === "right") {
    if (align === "end") {
      return { left: rect.right + sideOffset, top: rect.bottom, transform: "translateY(-100%)" };
    }
    return {
      left: rect.right + sideOffset,
      top: align === "center" ? rect.top + rect.height / 2 : rect.top,
      transform: align === "center" ? "translateY(-50%)" : undefined,
    };
  }

  // Size from the right edge so fit-content can use the space to the left.
  // A centered tooltip near the viewport edge wraps down over the controls below.
  if (align === "end") {
    return { right: Math.max(4, window.innerWidth - rect.right), top: rect.bottom + sideOffset };
  }

  return {
    left: align === "center" ? rect.left + rect.width / 2 : rect.left,
    top: rect.bottom + sideOffset,
    transform: align === "center" ? "translateX(-50%)" : undefined,
  };
}

/** How long a hover rests on a target before its tooltip opens. */
export const HOVER_TOOLTIP_OPEN_DELAY_MS = 500;

export function useHoverTooltip(openDelay = HOVER_TOOLTIP_OPEN_DELAY_MS, closeDelay = 100) {
  const [open, setOpen] = useState(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const show = useCallback(() => {
    clearCloseTimer();
    // Keep the tooltip visible if it's already open (e.g. moving onto its content),
    // but otherwise wait for the open delay so a new tooltip doesn't appear instantly
    // when dragging the cursor between adjacent hover targets.
    if (open || openTimerRef.current) return;
    openTimerRef.current = window.setTimeout(() => {
      setOpen(true);
      openTimerRef.current = null;
    }, openDelay);
  }, [clearCloseTimer, open, openDelay]);

  const showImmediately = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    setOpen(true);
  }, [clearCloseTimer, clearOpenTimer]);

  const hide = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false);
      closeTimerRef.current = null;
    }, closeDelay);
  }, [clearOpenTimer, clearCloseTimer, closeDelay]);

  useEffect(() => {
    return () => {
      clearOpenTimer();
      clearCloseTimer();
    };
  }, [clearOpenTimer, clearCloseTimer]);

  return { open, show, showImmediately, hide };
}

export function HoverTooltipContent({
  anchorRef,
  open,
  side = "bottom",
  align = "center",
  sideOffset = 4,
  className,
  children,
  onMouseEnter,
  onMouseLeave,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  open: boolean;
  side?: TooltipSide;
  align?: TooltipAlign;
  sideOffset?: number;
  className?: string;
  children: ReactNode;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}) {
  const [position, setPosition] = useState<TooltipPosition | null>(null);
  // A closed tooltip forgets where it was, so reopening measures afresh.
  if (!open && position !== null) setPosition(null);

  useLayoutEffect(() => {
    if (!open) return;

    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      setPosition(getTooltipPosition(anchor.getBoundingClientRect(), side, align, sideOffset));
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [align, anchorRef, open, side, sideOffset]);

  if (!open || !position) return null;

  return createPortal(
    <div
      className={cn(
        "fixed z-50 w-fit rounded-md border border-zinc-700/70 bg-zinc-900/95 px-3 py-1.5 text-xs text-popover-foreground text-balance shadow-[0_18px_48px_rgba(0,0,0,0.42)] backdrop-blur-sm",
        className,
      )}
      style={{
        left: position.left,
        right: position.right,
        top: position.top,
        transform: position.transform,
      }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
    >
      {children}
      <div
        data-slot="hover-tooltip-arrow"
        aria-hidden="true"
        className={cn(
          // The border is only drawn on the two edges that form the arrow's outward
          // point, so the other two don't cut a visible seam across the tooltip body.
          "absolute size-2.5 rotate-45 rounded-[2px] border-zinc-700/70 bg-zinc-900",
          side === "right" && "border-b border-l",
          side === "bottom" && "border-l border-t",
          side === "right" &&
            align === "center" &&
            "left-0 top-1/2 -translate-x-1/2 -translate-y-1/2",
          side === "right" && align === "start" && "left-0 top-4 -translate-x-1/2 -translate-y-1/2",
          side === "bottom" &&
            align === "center" &&
            "left-1/2 top-0 -translate-x-1/2 -translate-y-1/2",
          side === "right" && align === "end" && "left-0 bottom-4 -translate-x-1/2 translate-y-1/2",
          side === "bottom" && align === "end" && "right-4 top-0 translate-x-1/2 -translate-y-1/2",
          side === "bottom" && align === "start" && "left-4 top-0 -translate-y-1/2",
        )}
      />
    </div>,
    document.body,
  );
}
