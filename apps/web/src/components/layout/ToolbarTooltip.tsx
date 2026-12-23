import { createContext, useContext, useRef, type ReactElement, type ReactNode } from "react";
import { HoverTooltipContent, useHoverTooltip } from "@/components/ui/hover-tooltip";

/** Off in the grid (phone) toolbar, which has no hover. */
export const ToolbarTooltipsEnabledContext = createContext(true);

export function ToolbarTooltipTrigger({
  align,
  children,
  tooltip,
}: {
  align?: "center" | "end";
  children: ReactElement;
  tooltip: ReactNode;
}) {
  const tooltipAnchorRef = useRef<HTMLSpanElement | null>(null);
  const tooltipState = useHoverTooltip();
  const tooltipsEnabled = useContext(ToolbarTooltipsEnabledContext);

  return (
    <span
      ref={tooltipAnchorRef}
      className="inline-flex"
      onBlur={tooltipState.hide}
      onFocus={tooltipsEnabled ? tooltipState.showImmediately : undefined}
      onMouseEnter={tooltipsEnabled ? tooltipState.show : undefined}
      onMouseLeave={tooltipState.hide}
    >
      {children}
      {tooltipsEnabled && (
        <HoverTooltipContent
          align={align}
          anchorRef={tooltipAnchorRef}
          open={tooltipState.open}
          onMouseEnter={tooltipState.show}
          onMouseLeave={tooltipState.hide}
        >
          {tooltip}
        </HoverTooltipContent>
      )}
    </span>
  );
}
