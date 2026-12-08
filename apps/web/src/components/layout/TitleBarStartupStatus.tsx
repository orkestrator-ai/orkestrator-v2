import { Loader2 } from "lucide-react";
import { useStartupStatus } from "@/contexts/StartupStatusContext";
import { cn } from "@/lib/utils";

/**
 * The startup check in progress, beside the title bar's meters
 * (UI-performance item 2002, Decision 2). Renders nothing once no check is
 * running. It is a live region, so a screen reader hears each step.
 */
export function TitleBarStartupStatus({ compact = false }: { compact?: boolean }) {
  const status = useStartupStatus();
  if (!status) return null;
  return (
    <span
      role="status"
      aria-live="polite"
      data-testid="title-bar-startup-status"
      title={status}
      className={cn(
        "flex min-w-0 shrink items-center gap-1.5 text-xs text-muted-foreground",
        compact ? "max-w-[9rem]" : "mr-2 max-w-[16rem]",
      )}
    >
      <Loader2 aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin" />
      <span className="truncate">{status}</span>
    </span>
  );
}
