import { CalendarClock, Loader2 } from "lucide-react";
import { useShimmerRequiresChecks } from "@/hooks/useEnvironmentNameSignal";
import { describeMergeCheck } from "@/lib/pr-merge-readiness";
import { cn } from "@/lib/utils";
import type { Environment } from "@/types";

/**
 * Says on the screen, without a hover, that tests run before the open pull
 * request merges or why they are on hold. Otherwise a pull request with every
 * check green looks finished while nothing seems to happen.
 */
export function MergeCheckNote({
  environment,
  className,
}: {
  environment: Pick<Environment, "prUrl" | "prState" | "prPipelineResult"> | null | undefined;
  className?: string;
}) {
  // With checks required they decide, and these tests do not hold the merge.
  const requiresChecks = useShimmerRequiresChecks();
  const result = environment?.prPipelineResult;
  const notice =
    !requiresChecks && environment?.prState === "open" && result?.prUrl === environment.prUrl
      ? describeMergeCheck(result)
      : null;
  if (!notice) return null;
  const Icon = notice.held ? CalendarClock : Loader2;
  return (
    <p
      data-testid="merge-check-note"
      data-held={notice.held}
      className={cn(
        "flex items-start gap-2 text-xs",
        notice.held ? "text-amber-300" : "text-muted-foreground",
        className,
      )}
    >
      <Icon
        aria-hidden
        className={cn("mt-px size-3.5 shrink-0", !notice.held && "motion-safe:animate-spin")}
      />
      <span className="min-w-0 wrap-anywhere">{notice.message}</span>
    </p>
  );
}
