import { LazyLoadBoundary, LazyLoadInlineErrorFallback } from "@/components/LazyLoadBoundary";
import { lazyWithPreload } from "@/components/lazy-with-preload";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * The files panel's code (its views, dialogs and `useFilesPanel`) loads on
 * demand (plan item 3003, LA-7): the shell renders it only once the panel is
 * open. The window warms it when idle (`startup-preloads.ts`) and the Show
 * files button on intent, so its first open normally does not wait. It
 * shares one dynamic chunk with the other on-demand shell features
 * (`components/layout/shell-features.ts` says why).
 */
const FilesPanelComponent = lazyWithPreload(
  async () => (await import("@/components/layout/shell-features")).FilesPanel,
);

export const preloadFilesPanel = (): Promise<unknown> => FilesPanelComponent.preload();

const ROW_WIDTHS = ["w-2/3", "w-1/2", "w-3/4", "w-2/5", "w-3/5", "w-1/2"];

/** The panel's header row and a few file rows, sized like the panel, while its code loads. */
export function FilesPanelPlaceholder() {
  return (
    <div
      role="status"
      aria-label="Loading files panel"
      data-testid="files-panel-placeholder"
      className="flex h-full flex-col bg-zinc-900"
    >
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border/80 bg-chrome px-3">
        <Skeleton className="h-6 w-20 rounded-full" />
        <Skeleton className="h-6 w-16 rounded-full" />
      </div>
      <div className="flex flex-col gap-2.5 px-3 py-3">
        {ROW_WIDTHS.map((width, index) => (
          <div key={index} className="flex items-center gap-2">
            <Skeleton className="h-3.5 w-3.5 shrink-0" />
            <Skeleton className={`h-3 ${width}`} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** The files panel behind its lazy boundary: the placeholder while cold, a scoped error if it cannot load. */
export function LazyFilesPanel() {
  return (
    <div className="relative h-full">
      <LazyLoadBoundary
        loadingFallback={<FilesPanelPlaceholder />}
        renderError={(details) => <LazyLoadInlineErrorFallback {...details} />}
      >
        <FilesPanelComponent />
      </LazyLoadBoundary>
    </div>
  );
}
