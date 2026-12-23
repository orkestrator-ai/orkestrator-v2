import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogPortal, DialogTrigger } from "@/components/ui/dialog";
import { ToolbarTooltipsEnabledContext, ToolbarTooltipTrigger } from "./ToolbarTooltip";

/** The popover stays this far inside the viewport's edges. */
const VIEWPORT_MARGIN_PX = 8;
const TRIGGER_GAP_PX = 4;

// Some errors are recorded while auto-merge is still on and waiting, so the
// label does not say it stopped.
const LABEL = "Auto-merge has a problem";

/**
 * Reads the whole error to a screen reader when it appears or changes. It
 * stays mounted without an error, because a live region that arrives together
 * with its text is not reliably announced.
 */
export function AutoMergeErrorAnnouncement({ message }: { message: string | null | undefined }) {
  return (
    <span aria-live="polite" aria-atomic="true" data-auto-merge-announcement className="sr-only">
      {message ? `Auto-merge: ${message}` : null}
    </span>
  );
}

/**
 * The desktop toolbar's auto-merge error: a warning triangle whose click opens
 * the whole message. The message is a non-modal dialog, which brings Escape
 * (claimed, so it does not also stop a running turn), dismissal by a click
 * outside, and focus returning to the triangle. The caller unmounts it with
 * the error, which closes an open message.
 */
export function AutoMergeErrorButton({ message }: { message: string }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // A click inside an iframe never reaches this document, only its focus does.
  useEffect(() => {
    if (!open) return;
    const closeOnFrameFocus = () => {
      if (document.activeElement instanceof HTMLIFrameElement) setOpen(false);
    };
    window.addEventListener("blur", closeOnFrameFocus);
    return () => window.removeEventListener("blur", closeOnFrameFocus);
  }, [open]);

  return (
    <Dialog modal={false} open={open} onOpenChange={setOpen}>
      {/* The label would cover the open message. */}
      <ToolbarTooltipsEnabledContext.Provider value={!open}>
        <ToolbarTooltipTrigger tooltip={`${LABEL}. Click for details`}>
          <DialogTrigger asChild>
            <Button
              ref={triggerRef}
              variant="ghost"
              size="icon-sm"
              className="text-failure hover:text-failure"
              aria-label={LABEL}
            >
              <AlertTriangle aria-hidden />
            </Button>
          </DialogTrigger>
        </ToolbarTooltipTrigger>
      </ToolbarTooltipsEnabledContext.Provider>
      <DialogPortal>
        <AutoMergeErrorPopover anchorRef={triggerRef} message={message} />
      </DialogPortal>
    </Dialog>
  );
}

function AutoMergeErrorPopover({
  anchorRef,
  message,
}: {
  anchorRef: RefObject<HTMLButtonElement | null>;
  message: string;
}) {
  const contentRef = useRef<HTMLDivElement>(null);

  // Below the triangle and inside the viewport; the toolbar clips and scrolls,
  // so the popover is placed against the window. A replaced message is placed
  // again and read from its start.
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const place = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const centered = rect.left + (rect.width - content.offsetWidth) / 2;
      const rightLimit = window.innerWidth - VIEWPORT_MARGIN_PX - content.offsetWidth;
      const top = rect.bottom + TRIGGER_GAP_PX;
      content.style.left = `${Math.max(VIEWPORT_MARGIN_PX, Math.min(centered, rightLimit))}px`;
      content.style.top = `${top}px`;
      content.style.maxHeight = `min(16rem, ${window.innerHeight - top - VIEWPORT_MARGIN_PX}px)`;
    };
    content.scrollTop = 0;
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef, message]);

  return (
    <DialogPrimitive.Content
      ref={contentRef}
      className="fixed top-0 left-0 z-50 w-max max-w-[min(24rem,calc(100vw-1rem))] overflow-y-auto rounded-xl border border-zinc-700/70 bg-zinc-900/95 px-3 py-2 text-xs text-popover-foreground shadow-[0_18px_48px_rgba(0,0,0,0.42)] backdrop-blur-sm focus-hairline"
      // React bubbles a portal's events to the toolbar, whose drag-to-scroll
      // would start while the message is being selected.
      onMouseDown={(event) => event.stopPropagation()}
      // Only a click outside, Escape or the triangle closes it, not focus
      // moving on its own (a chat composer that loads late).
      onFocusOutside={(event) => event.preventDefault()}
    >
      <DialogPrimitive.Title className="sr-only">{LABEL}</DialogPrimitive.Title>
      <DialogPrimitive.Description className="wrap-anywhere whitespace-pre-wrap">
        Auto-merge: {message}
      </DialogPrimitive.Description>
    </DialogPrimitive.Content>
  );
}
