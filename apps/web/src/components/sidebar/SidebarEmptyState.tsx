import { FolderGit2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

/** Title widths of the placeholder rows, so they do not read as one block. */
const SKELETON_TITLE_WIDTHS = ["w-32", "w-24", "w-36", "w-28"] as const;

/**
 * Rows shaped like the project list, shown until its first load answers.
 * Shaped like a project header with two environment rows under it, so the
 * real list replaces them without a jump.
 */
export function SidebarSkeletonRows({
  label = "Loading projects",
  groups = 2,
}: {
  label?: string;
  groups?: number;
}) {
  return (
    <div
      role="status"
      aria-label={label}
      data-testid="sidebar-skeleton"
      className="flex flex-col gap-3 px-3 py-1"
    >
      {Array.from({ length: groups }, (_, group) => (
        <div key={group} className="flex flex-col gap-2">
          <div className="flex h-6 items-center gap-2">
            <Skeleton className="size-4 shrink-0 rounded" />
            <Skeleton
              className={`h-3 ${SKELETON_TITLE_WIDTHS[group % SKELETON_TITLE_WIDTHS.length]}`}
            />
          </div>
          {[0, 1].map((row) => (
            <div key={row} className="flex h-9 items-center gap-2 pl-6">
              <Skeleton className="size-2 shrink-0 rounded-full" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton
                  className={`h-2.5 ${SKELETON_TITLE_WIDTHS[(group + row + 1) % SKELETON_TITLE_WIDTHS.length]}`}
                />
                <Skeleton className="h-2 w-16" />
              </div>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/**
 * Shared loading and empty states for the project lists. Offer creation or
 * clearing a filter according to the machines shown. While loading it shows
 * skeleton rows, never "No projects yet": that is only true once a load has
 * answered with nothing.
 */
export function SidebarEmptyState({
  loading = false,
  message = "No projects yet",
  onAdd,
  onClearFilter,
}: {
  loading?: boolean;
  message?: string;
  onAdd?: () => void;
  onClearFilter?: () => void;
}) {
  if (loading) return <SidebarSkeletonRows />;
  return (
    <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
      <FolderGit2 className="h-8 w-8 mb-2 opacity-50" />
      <p className="text-sm">{message}</p>
      {onAdd ? (
        <Button variant="link" size="sm" onClick={onAdd}>
          Add your first project
        </Button>
      ) : null}
      {onClearFilter ? (
        <Button variant="link" size="sm" onClick={onClearFilter}>
          Clear machine filter
        </Button>
      ) : null}
    </div>
  );
}

export function SidebarReadError({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="space-y-2 px-4 py-3 text-sm text-muted-foreground">
      <p>{message}</p>
      {onRetry && (
        <Button size="sm" variant="outline" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
