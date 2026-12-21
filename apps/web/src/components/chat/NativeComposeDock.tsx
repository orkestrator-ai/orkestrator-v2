import type { ReactNode, Ref } from "react";
import { cn } from "@/lib/utils";
import { CHAT_COLUMN_SHIFT_CLASS } from "./chat-column-shift";

export const COMPOSE_DOCK_GROUND_CLASS_NAME =
  "before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:bottom-0 before:-z-10 before:bg-[linear-gradient(to_bottom,transparent,var(--color-background)_2rem)]";

interface NativeComposeDockProps {
  centered: boolean;
  children: ReactNode;
  actions?: ReactNode;
  /** Hidden while centered — for affordances that only make sense in a scrolled transcript. */
  topAccessory?: ReactNode;
  /**
   * Always visible, in both centered and docked layouts: the goal pill. A goal
   * can be running before a tab has any rows, which is when the composer is
   * centered. Shares the top accessory's row, so it costs no extra height there.
   */
  statusAccessory?: ReactNode;
  /**
   * Always visible, in both centered and docked layouts.
   *
   * For a connection-level status the user has to see whatever the transcript
   * looks like. The desync banner is raised exactly when the tab received no
   * messages, which is when the composer is centered, so routing it through
   * `topAccessory` would hide it in the one state it exists for.
   */
  notice?: ReactNode;
  /**
   * Always visible, in both centered and docked layouts.
   *
   * For content the turn is blocked on: an approval can arrive before the
   * transcript has any messages, which is exactly when the composer is
   * centered, so gating it on `!centered` would hide the prompt the user has
   * to answer.
   */
  pinnedContent?: ReactNode;
  title?: string;
  /** Root element, used by the chat shell to reserve the dock's rendered height. */
  rootRef?: Ref<HTMLDivElement>;
}

export function NativeComposeDock({
  centered,
  children,
  actions,
  topAccessory,
  statusAccessory,
  notice,
  pinnedContent,
  title = "Ready to build",
  rootRef,
}: NativeComposeDockProps) {
  const visibleTopAccessory = centered ? null : topAccessory;
  return (
    <div
      ref={rootRef}
      data-testid="compose-dock"
      className={cn(
        "absolute inset-x-0 z-20 px-2 transition-[top,transform] duration-300 ease-out motion-reduce:transition-none sm:px-4",
        centered
          ? cn(
              "top-1/2 max-h-full -translate-y-1/2 overflow-y-auto overscroll-contain py-2",
              // The scrollport clips anchored menus. Give the directory the whole
              // pane while open, keeping the composer centered unless it overflows.
              "has-[[data-home-mentions]]:h-full has-[[data-home-mentions]]:[align-content:safe_center]",
            )
          : /*
             * Docked, the dock floats over a transcript that scrolls beneath
             * it. A ground that fades in over its top 2rem and is solid below
             * keeps that text out from behind the composer, the goal pill and
             * the scroll-down control, without a hard edge across the column.
             */
            cn("top-full -translate-y-full", COMPOSE_DOCK_GROUND_CLASS_NAME),
      )}
    >
      <div
        className={cn(
          "flex flex-col items-center [&>*]:shrink-0",
          CHAT_COLUMN_SHIFT_CLASS,
          centered ? "gap-4" : "gap-0",
        )}
      >
        <div
          aria-hidden={!centered}
          className={cn(
            "overflow-hidden text-center transition-[max-height,opacity,transform] duration-300 ease-out motion-reduce:transition-none",
            centered ? "max-h-16 translate-y-0 opacity-100" : "max-h-0 -translate-y-2 opacity-0",
          )}
        >
          <h2 className="text-xl font-bold text-white sm:text-2xl">{title}</h2>
        </div>

        {notice ? (
          <div
            data-testid="compose-dock-notice"
            className="pointer-events-auto mx-auto mb-1 flex w-full max-w-[56rem] flex-col sm:w-[min(calc(100%_-_2rem),56rem)]"
          >
            {notice}
          </div>
        ) : null}

        {pinnedContent ? (
          /**
           * Bounded and scrollable: the dock is an absolute overlay anchored to
           * the bottom of an `overflow-hidden` root, so an unbounded card grows
           * upward past the top and is clipped with no way to reach it — while
           * the turn stays blocked on the prompt inside it.
           */
          <div className="pointer-events-auto mx-auto mb-1 flex max-h-[60vh] w-full max-w-[56rem] flex-col gap-2 overflow-y-auto sm:w-[min(calc(100%_-_2rem),56rem)]">
            {pinnedContent}
          </div>
        ) : null}

        {statusAccessory || visibleTopAccessory ? (
          <div
            data-testid="compose-dock-top-row"
            className={cn(
              "pointer-events-auto mx-auto mb-1 flex w-full max-w-[56rem] min-w-0 items-center gap-2 sm:w-[min(calc(100%_-_2rem),56rem)]",
              statusAccessory ? "justify-between" : "justify-end",
            )}
          >
            {statusAccessory ? <div className="flex min-w-0">{statusAccessory}</div> : null}
            {visibleTopAccessory}
          </div>
        ) : null}

        {children}

        {actions ? (
          <div
            className={cn(
              "overflow-hidden transition-[max-height,opacity,transform] duration-300 ease-out motion-reduce:transition-none",
              centered ? "max-h-12 translate-y-0 opacity-100" : "max-h-0 -translate-y-2 opacity-0",
            )}
          >
            {actions}
          </div>
        ) : null}
      </div>
    </div>
  );
}
