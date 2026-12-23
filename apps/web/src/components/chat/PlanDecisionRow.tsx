import { memo } from "react";
import { CircleCheck, CircleHelp, Undo2 } from "lucide-react";
import type { PlanDecision } from "@orkestrator/protocol/worker-plans";
import { cn } from "@/lib/utils";

/** One line in the transcript: the coordinator answered this plan, and when. */
export const PlanDecisionRow = memo(function PlanDecisionRow({
  decision,
  text,
  timestampLabel,
}: {
  decision: PlanDecision;
  text: string;
  timestampLabel?: string;
}) {
  const accepted = decision.decision === "accepted";
  const Icon = decision.unconfirmed ? CircleHelp : accepted ? CircleCheck : Undo2;
  return (
    <div className="px-2 py-1 @sm:px-4" data-plan-decision={decision.decision}>
      <div
        data-transcript-item="plan-decision"
        className="mx-auto min-w-0 max-w-3xl rounded-md text-xs text-muted-foreground"
      >
        <div className="mx-auto flex w-fit max-w-full min-w-0 items-start gap-1.5 px-1">
          <Icon
            className={cn(
              "mt-0.5 size-3.5 shrink-0",
              accepted && !decision.unconfirmed ? "text-success" : "text-muted-foreground",
            )}
            aria-hidden="true"
          />
          <span data-agent-chat-search-content="true" className="min-w-0 break-words">
            {text}
          </span>
          {timestampLabel ? (
            <time dateTime={decision.at} className="mt-px shrink-0 text-[11px] tabular-nums">
              {timestampLabel}
            </time>
          ) : null}
        </div>
      </div>
    </div>
  );
});
