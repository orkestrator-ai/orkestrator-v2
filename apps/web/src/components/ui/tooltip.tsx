"use client";

import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";

import { AfterParentPortal } from "@/components/ui/after-parent-portal";
import { cn } from "@/lib/utils";

/**
 * How long a pointer rests on a trigger before its tooltip opens. Moving to a
 * neighbouring trigger within Radix's `skipDelayDuration` (300 ms) opens the
 * next one at once, which needs every tooltip under one shared provider.
 */
export const TOOLTIP_DELAY_MS = 300;

/** True below a `TooltipProvider`, so a `Tooltip` joins it instead of making its own. */
const SharedTooltipProviderContext = React.createContext(false);

/**
 * One provider is mounted at the application root (`App.tsx`); every tooltip
 * below it shares its delay and the skip-delay between neighbouring triggers.
 */
function TooltipProvider({
  delayDuration = TOOLTIP_DELAY_MS,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Provider>) {
  return (
    <SharedTooltipProviderContext.Provider value={true}>
      <TooltipPrimitive.Provider
        data-slot="tooltip-provider"
        delayDuration={delayDuration}
        {...props}
      />
    </SharedTooltipProviderContext.Provider>
  );
}

function Tooltip({ ...props }: React.ComponentProps<typeof TooltipPrimitive.Root>) {
  const shared = React.useContext(SharedTooltipProviderContext);
  const root = <TooltipPrimitive.Root data-slot="tooltip" {...props} />;
  // Radix requires a provider. A tree rendered outside the application root
  // (an isolated test render, a detached root) gets its own as a fallback.
  return shared ? root : <TooltipProvider>{root}</TooltipProvider>;
}

const TooltipTrigger = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Trigger>
>(({ ...props }, ref) => (
  <TooltipPrimitive.Trigger ref={ref} data-slot="tooltip-trigger" {...props} />
));
TooltipTrigger.displayName = TooltipPrimitive.Trigger.displayName;

function TooltipContent({
  className,
  sideOffset = 0,
  children,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Content>) {
  return (
    <AfterParentPortal>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          data-slot="tooltip-content"
          sideOffset={sideOffset}
          className={cn(
            "border border-zinc-700/70 bg-zinc-900/95 text-popover-foreground shadow-[0_18px_48px_rgba(0,0,0,0.42)] backdrop-blur-sm animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-fit origin-(--radix-tooltip-content-transform-origin) rounded-md px-3 py-1.5 text-xs text-balance",
            className,
          )}
          {...props}
        >
          {children}
          {/* Radix rotates the arrow wrapper for each placement. These two edges
            therefore remain the outward outline without drawing a body seam. */}
          <TooltipPrimitive.Arrow
            data-slot="tooltip-arrow"
            className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px] border-r border-b border-zinc-700/70 bg-zinc-900 fill-zinc-900"
          />
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </AfterParentPortal>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
