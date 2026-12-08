import { useEffect, useState } from "react";
import { useOpenedOnce } from "@/components/LazyDialogSlot";
import {
  LazyDialogLoadingFallback,
  LazyLoadBoundary,
  LazyLoadOverlayErrorFallback,
} from "@/components/LazyLoadBoundary";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { prefersReducedDataUse, whenIdle } from "@/lib/idle-preload";
import { useBugReportStore } from "@/stores/bugReportStore";

const BugReportSheetHost = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).BugReportSheetHost,
);

/** Fetches the bug-report sheet's code (plan items 1001, 3003). */
export function preloadBugReportSheet(): Promise<unknown> {
  return BugReportSheetHost.preload();
}

/**
 * The Report a bug sheet, loaded after the shell rather than with it (plan
 * item 3003, LA-7). It mounts once the window is idle after its first paint,
 * on ordinary connections, or when the sheet is opened: mounted, it reads whether a
 * report is in progress, which the sidebar's bug button marks with a dot. A
 * sheet opened while its code is still loading shows the shared loading
 * overlay; a load failure is shown only to someone who opened the sheet.
 */
export function LazyBugReportSheetHost() {
  const sheetOpen = useBugReportStore((state) => state.sheetOpen);
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (prefersReducedDataUse()) return;
    return whenIdle(() => {
      if (!prefersReducedDataUse()) setIdle(true);
    });
  }, []);
  const mounted = useOpenedOnce(idle || sheetOpen);
  if (!mounted) return null;
  return (
    <LazyLoadBoundary
      loadingFallback={
        sheetOpen ? (
          <LazyDialogLoadingFallback
            label="Loading bug report…"
            isLoading={BugReportSheetHost.isLoading}
            onCancel={() => useBugReportStore.getState().closeSheet()}
          />
        ) : null
      }
      renderError={(details) => (sheetOpen ? <LazyLoadOverlayErrorFallback {...details} /> : null)}
    >
      <BugReportSheetHost />
    </LazyLoadBoundary>
  );
}
