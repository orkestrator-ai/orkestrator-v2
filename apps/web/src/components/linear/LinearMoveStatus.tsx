import { AlertCircle, ArrowRightLeft } from "lucide-react";
import type { MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import { Button } from "@/components/ui/button";
import type { LinearIssueListItem } from "@/types/linear";

export function LinearMoveStatus({
  move,
  issues,
  onRetry,
}: {
  move: MoveSnapshot;
  issues: readonly LinearIssueListItem[];
  onRetry: () => void;
}) {
  if (move.state === "succeeded") return null;
  const running = move.actions.includes("refresh");
  const count = move.issues.filter((i) => i.outcome === "moved").length;
  const labels = new Map(issues.map((issue) => [issue.id, issue.identifier]));
  const groups = [
    ["unknown", "Unconfirmed"],
    ["failed", "Failed"],
    ["changed", "Changed in Linear"],
  ];
  return (
    <div
      role="status"
      className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/40 px-4 py-2 text-xs"
    >
      {running ? (
        <ArrowRightLeft className="size-4 text-muted-foreground" />
      ) : (
        <AlertCircle className="size-4 text-amber-500" />
      )}
      <div className="min-w-0 flex-1 basis-48">
        <span className="font-medium">
          {running ? "Moving issues" : "Move incomplete"} · {count} of {move.issues.length} moved
        </span>
        {!running && (
          <div className="max-h-20 overflow-y-auto break-words text-muted-foreground">
            {groups.map(([outcome, label]) => {
              const ids = move.issues
                .filter((i) => i.outcome === outcome)
                .map((i) => labels.get(i.issueId) ?? i.issueId);
              return ids.length ? (
                <div key={outcome}>
                  {label} · {ids.join(", ")}
                </div>
              ) : null;
            })}
          </div>
        )}
      </div>
      {move.actions.includes("retry") && (
        <Button variant="outline" size="sm" onClick={onRetry}>
          Check and retry
        </Button>
      )}
    </div>
  );
}
