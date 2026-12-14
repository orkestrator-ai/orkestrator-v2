import type { ReactNode } from "react";
import { ListChecks } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { TicketStatus, type TicketState } from "./TicketStatus";

export function TicketListError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-failure/5 px-4 py-2 text-sm">
      <p role="alert" className="min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]">
        {message}
      </p>
      <Button size="sm" variant="outline" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

export function TicketListSkeleton({
  label,
  count = 3,
  cards = false,
}: {
  label?: string;
  count?: number;
  cards?: boolean;
}) {
  return (
    <div
      role={label ? "status" : undefined}
      aria-label={label}
      aria-busy={label ? true : undefined}
      className="space-y-2"
    >
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className={cn("py-4", cards && "rounded-lg border border-border/60 bg-card p-3 pl-4")}
        >
          <Skeleton className={cn("h-3.5 bg-foreground/10", index % 2 === 0 ? "w-3/4" : "w-1/2")} />
          <Skeleton className="mt-2.5 h-2.5 w-full bg-foreground/10" />
          <Skeleton className="mt-1.5 h-2.5 w-2/3 bg-foreground/10" />
          <Skeleton className="mt-4 h-2.5 w-16 bg-foreground/10" />
        </div>
      ))}
    </div>
  );
}

/** Keep existing rows visible through refreshes. Only pass empty content after a successful read. */
export function TicketList<T extends { id: string }>({
  label,
  items,
  renderItem,
  empty,
  loading,
  skeletonCount,
  cards = false,
}: {
  label: string;
  items: readonly T[];
  renderItem: (item: T) => ReactNode;
  empty?: ReactNode;
  /** true when the enclosing region already announces loading, otherwise its accessible label. */
  loading?: boolean | string;
  skeletonCount?: number;
  cards?: boolean;
}) {
  if (!items.length) {
    if (loading)
      return (
        <TicketListSkeleton
          label={typeof loading === "string" ? loading : undefined}
          count={skeletonCount}
          cards={cards}
        />
      );
    return empty ? (
      <div className="py-5 text-center text-xs text-muted-foreground">{empty}</div>
    ) : null;
  }
  return (
    <ul aria-label={label} className={cards ? "space-y-2" : "divide-y divide-border/70"}>
      {items.map((item) => (
        <li key={item.id} className="min-w-0">
          {renderItem(item)}
        </li>
      ))}
    </ul>
  );
}

export function TicketRow({
  title,
  description,
  status,
  criteria,
  onOpen,
  actions,
  metadata,
}: {
  title: string;
  description?: string;
  status: TicketState;
  criteria?: number;
  onOpen: () => void;
  actions?: ReactNode;
  metadata?: ReactNode;
}) {
  return (
    <article className="@container flex min-w-0 items-center gap-3 py-4">
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={onOpen}
          title={title}
          className="focus-hairline block w-full rounded-md text-left [overflow-wrap:anywhere] hover:underline decoration-muted-foreground underline-offset-4"
        >
          <span className="line-clamp-2 text-sm font-medium leading-5 text-foreground">
            {title}
          </span>
          {description && (
            <span className="mt-1 line-clamp-2 text-xs leading-[18px] text-muted-foreground @lg:text-[13px]">
              {description}
            </span>
          )}
          {criteria !== undefined && (
            <span className="sr-only">{criteria} acceptance criteria</span>
          )}
        </button>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <TicketStatus status={status} />
          {criteria !== undefined && (
            <span aria-hidden className="inline-flex items-center gap-1">
              <ListChecks className="size-3.5" />
              {criteria} {criteria === 1 ? "criterion" : "criteria"}
            </span>
          )}
          {metadata}
        </div>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </article>
  );
}
