import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogPortal, DialogTrigger } from "@/components/ui/dialog";
import { rootCssZoom } from "@/lib/root-zoom";
import { ToolbarTooltipsEnabledContext, ToolbarTooltipTrigger } from "./ToolbarTooltip";

/** The popover stays this far inside the viewport's edges. */
const VIEWPORT_MARGIN_PX = 8;
const TRIGGER_GAP_PX = 4;
/** How long a live region that mounts with an error stays empty first. */
const ANNOUNCEMENT_DELAY_MS = 100;

// Some errors are recorded while auto-merge is still on and waiting, so the
// label does not say it stopped.
const LABEL = "Auto-merge has a problem";

/**
 * Reads the whole error to a screen reader when it appears or changes. It
 * stays mounted without an error, because a live region that arrives together
 * with its text is not reliably announced. For the same reason an error that is
 * already there when it mounts is filled in a moment later: by a timer, since
 * an effect can run in the frame that adds the region.
 */
export function AutoMergeErrorAnnouncement({ message }: { message: string | null | undefined }) {
  const [ready, setReady] = useState(!message);
  useEffect(() => {
    if (ready) return;
    const timer = window.setTimeout(() => setReady(true), ANNOUNCEMENT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [ready]);

  return (
    <span aria-live="polite" aria-atomic="true" data-auto-merge-announcement className="sr-only">
      {ready && message ? `Auto-merge: ${message}` : null}
    </span>
  );
}

/** The open pull request's auto-merge error as the action bar shows it in either presentation. */
export function AutoMergeErrorStatus({
  environmentId,
  message,
  isGrid,
}: {
  environmentId: string;
  message: string | null | undefined;
  isGrid: boolean;
}) {
  // The grid has no tooltips and a phone has no hover, so the whole message
  // shows on its own row.
  if (isGrid)
    return message ? (
      <span
        role="status"
        className="order-last col-span-2 px-3 py-1 text-xs wrap-anywhere text-failure"
      >
        Auto-merge: {message}
      </span>
    ) : null;
  return (
    <>
      <AutoMergeErrorAnnouncement message={message} />
      {/* Keyed so an open message never carries over to another environment's error. */}
      {message && <AutoMergeErrorButton key={environmentId} message={message} />}
    </>
  );
}

/**
 * The desktop toolbar's auto-merge error: a warning triangle whose click opens
 * the whole message. The message is a non-modal dialog, which brings Escape
 * (claimed, so it does not also stop a running turn), dismissal by a click
 * outside, and focus returning to the triangle. Tab closes it too, and moves
 * on from the triangle. The caller unmounts it with the error, which closes an
 * open message.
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
        <AutoMergeErrorPopover
          anchorRef={triggerRef}
          message={message}
          onTabAway={() => setOpen(false)}
        />
      </DialogPortal>
    </Dialog>
  );
}

function AutoMergeErrorPopover({
  anchorRef,
  message,
  onTabAway,
}: {
  anchorRef: RefObject<HTMLButtonElement | null>;
  message: string;
  onTabAway: () => void;
}) {
  const contentRef = useRef<HTMLDivElement>(null);

  // Nothing in the message takes focus, so Radix's focus loop would hold Tab
  // here. The popover also sits at the end of the document, far from the
  // triangle: focus goes back there first, and the browser's own Tab then
  // moves on to the next toolbar button. Shift+Tab stops at the triangle.
  const leaveOnTab = (event: KeyboardEvent) => {
    if (event.key !== "Tab") return;
    anchorRef.current?.focus();
    if (event.shiftKey) event.preventDefault();
    onTabAway();
  };

  // Below the triangle and inside the viewport; the toolbar clips and scrolls,
  // so the popover is placed against the window. A replaced message is placed
  // again and read from its start.
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const place = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const zoom = rootCssZoom();
      const rect = anchor.getBoundingClientRect();
      const centered = (rect.left + rect.width / 2) / zoom - content.offsetWidth / 2;
      const rightLimit = window.innerWidth / zoom - VIEWPORT_MARGIN_PX - content.offsetWidth;
      const top = rect.bottom / zoom + TRIGGER_GAP_PX;
      const available = window.innerHeight / zoom - top - VIEWPORT_MARGIN_PX;
      content.style.left = `${Math.max(VIEWPORT_MARGIN_PX, Math.min(centered, rightLimit))}px`;
      content.style.top = `${top}px`;
      content.style.maxHeight = `min(16rem, ${available}px)`;
    };
    content.scrollTop = 0;
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    // The triangle also moves when another control appears or changes width (a
    // pull request's checks arriving) or the sidebar is resized. Each changes
    // the size of an element around the triangle, or of one beside those.
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    for (let el = anchorRef.current?.parentElement; el; el = el.parentElement) {
      observer?.observe(el);
      for (const child of el.children) if (child !== content) observer?.observe(child);
    }
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      observer?.disconnect();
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
      onKeyDown={leaveOnTab}
      // Closing takes focus from the message to the page's body, and Radix then
      // hands it to the triangle. Focus that is already somewhere else stays:
      // an iframe that was clicked, or the button Tab moved to.
      onCloseAutoFocus={(event) => {
        const focused = document.activeElement;
        if (focused && focused !== document.body) event.preventDefault();
      }}
    >
      <DialogPrimitive.Title className="sr-only">{LABEL}</DialogPrimitive.Title>
      <DialogPrimitive.Description className="wrap-anywhere whitespace-pre-wrap">
        Auto-merge: {message}
      </DialogPrimitive.Description>
    </DialogPrimitive.Content>
  );
}
