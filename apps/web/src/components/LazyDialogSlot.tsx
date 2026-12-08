import { useLayoutEffect, useState, type ReactNode } from "react";
import { LazyDialogLoadingFallback, LazyLoadBoundary } from "@/components/LazyLoadBoundary";

/**
 * True from the first render where `open` is true, and from then on. A lazy
 * dialog mounts on its first open and then stays mounted, so later closes keep
 * their exit animation and focus return exactly as an eagerly imported dialog
 * did (plan item 2003).
 */
export function useOpenedOnce(open: boolean): boolean {
  const [opened, setOpened] = useState(open);
  // Derived from a previous render, the documented render-time update.
  if (open && !opened) setOpened(true);
  return opened || open;
}

function DialogCommitted({ onCommit }: { onCommit: () => void }) {
  useLayoutEffect(onCommit, [onCommit]);
  return null;
}

/**
 * Mounts a `React.lazy` dialog only once it has been opened, inside the lazy
 * boundary its neighbours use: the shared loading overlay while the chunk is
 * fetched, and the app-level failure surface if it cannot load. Keeps the
 * dialog's code out of the startup bundle.
 */
export function LazyDialogSlot({
  open,
  label,
  onCancel,
  getReturnFocus,
  onTypeAhead,
  nested,
  isLoading,
  children,
}: {
  open: boolean;
  /** Accessible label of the loading overlay, e.g. "Loading review options…". */
  label: string;
  onCancel: () => void;
  getReturnFocus?: () => HTMLElement | null;
  isLoading: () => boolean;
  onTypeAhead?: (value: string) => void;
  nested?: boolean;
  children: ReactNode;
}) {
  const [mounted, setMounted] = useState(false);
  // If cancelled before commit, remove the boundary too. A failed load that
  // settles after dismissal must not replace the user's current view.
  if (!open && !mounted) return null;
  return (
    <LazyLoadBoundary
      loadingFallback={
        open ? (
          <LazyDialogLoadingFallback
            label={label}
            isLoading={isLoading}
            onTypeAhead={onTypeAhead}
            nested={nested}
            onCancel={onCancel}
            getReturnFocus={getReturnFocus}
          />
        ) : null
      }
    >
      {children}
      {!mounted && <DialogCommitted onCommit={() => setMounted(true)} />}
    </LazyLoadBoundary>
  );
}
