import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * A placeholder block shaped like the content it stands in for (shadcn/ui's
 * skeleton). Give it the size of what will replace it, so nothing moves when
 * the content arrives. It is decorative: label the region that holds the
 * skeletons (`role="status"` with an `aria-label`), not each block.
 *
 * The loading rule is in apps/web/AGENTS.md ("Loading states"): last known content
 * first; otherwise a skeleton like this; a spinner only for an action in
 * progress, and only after a delay (`useDelayedFlag`).
 */
export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      aria-hidden="true"
      className={cn("animate-pulse rounded-md bg-muted motion-reduce:animate-none", className)}
      {...props}
    />
  );
}
