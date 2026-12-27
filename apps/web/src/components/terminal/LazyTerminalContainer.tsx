import type { ComponentProps } from "react";
import { LazyLoadBoundary, LazyLoadInlineErrorFallback } from "@/components/LazyLoadBoundary";
import { LoadedTerminalContainer } from "@/components/layout/LazyWorkspaceShell";
import { TAB_STRIP_CLASS } from "@/components/pane-layout/TabShell";
import { Skeleton } from "@/components/ui/skeleton";

function WorkspacePlaceholder() {
  return (
    <div role="status" aria-label="Loading workspace" className="flex h-full flex-col">
      <div className={TAB_STRIP_CLASS}>
        <Skeleton className="ml-2 h-5 w-28" />
      </div>
      <div className="flex flex-col gap-3 p-4">
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  );
}

/** An environment's tabs and panes, whose code loads with the first one opened. */
export function TerminalContainer(props: ComponentProps<typeof LoadedTerminalContainer>) {
  return (
    <LazyLoadBoundary
      loadingFallback={<WorkspacePlaceholder />}
      renderError={(details) => <LazyLoadInlineErrorFallback {...details} />}
    >
      <LoadedTerminalContainer {...props} />
    </LazyLoadBoundary>
  );
}
