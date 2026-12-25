import { lazy, Suspense } from "react";
import type { ListKeptTestResults } from "@orkestrator/protocol/kept-test-results";
import { Skeleton } from "@/components/ui/skeleton";

/** Few tickets have kept results, so what draws them loads when the tab opens. */
const TicketTestResultsTab = lazy(() => import("./TicketTestResultsTab"));

export function TicketKeptTests({ kept }: { kept: ListKeptTestResults }) {
  return (
    <Suspense
      fallback={
        <div
          role="status"
          aria-label="Loading test results"
          className="space-y-3 px-4 py-4 sm:px-6"
        >
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-24 w-full" />
        </div>
      }
    >
      <TicketTestResultsTab kept={kept} />
    </Suspense>
  );
}
