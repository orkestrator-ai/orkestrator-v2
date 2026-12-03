import { useMemo, useState } from "react";
import { FileDiff } from "lucide-react";
import type { AgentInteractionFileChange } from "@orkestrator/protocol/agent-interactions";
import { ChangeHunksView } from "@/components/changes/ChangeHunksView";
import { Button } from "@/components/ui/button";
import { fileChangeBody, replacementHunks, unifiedDiffHunks } from "@/lib/chat/unified-diff-hunks";

/** Changes shown before the rest wait behind "Show N more". */
export const FILE_CHANGES_SHOWN_FIRST = 3;

function FileChangeDiff({ change, index }: { change: AgentInteractionFileChange; index: number }) {
  const body = useMemo(
    () =>
      fileChangeBody(
        change.path,
        change.diff !== undefined
          ? unifiedDiffHunks(change.diff)
          : replacementHunks(change.oldText, change.newText ?? ""),
      ),
    [change],
  );
  return (
    <div
      className="overflow-hidden rounded-md border border-border/60 bg-background/40"
      data-file-change-index={index}
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-border/40 px-3 py-1.5 text-xs">
        <FileDiff className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span
          className="min-w-0 flex-1 truncate font-mono text-muted-foreground"
          title={change.path}
        >
          {change.path}
        </span>
        {change.additions !== undefined ? (
          <span className="shrink-0 font-mono text-success">+{change.additions}</span>
        ) : null}
        {change.deletions !== undefined ? (
          <span className="shrink-0 font-mono text-failure">-{change.deletions}</span>
        ) : null}
      </div>
      <ChangeHunksView file={body} maxHeightClass="max-h-48" />
    </div>
  );
}

/**
 * What a file approval would change, one compact diff per change the provider
 * sent (an agent that edits several hunks sends one each). The first few show
 * at once; the rest wait behind a button, and changes the bridge or backend
 * left out to stay bounded are counted rather than silently missing.
 */
export function InteractionFileChanges({
  changes,
  omitted = 0,
}: {
  changes: readonly AgentInteractionFileChange[];
  omitted?: number;
}) {
  const [showAll, setShowAll] = useState(false);
  const shown = showAll ? changes : changes.slice(0, FILE_CHANGES_SHOWN_FIRST);
  const hidden = changes.length - shown.length;
  return (
    <section className="mt-3 space-y-2" aria-label="Proposed changes">
      {shown.map((change, index) => (
        <FileChangeDiff key={index} change={change} index={index} />
      ))}
      {hidden > 0 ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs"
          onClick={() => setShowAll(true)}
        >
          Show {hidden} more change{hidden === 1 ? "" : "s"}
        </Button>
      ) : null}
      {omitted > 0 ? (
        <p className="text-xs text-muted-foreground">
          {omitted} more change{omitted === 1 ? "" : "s"} not shown.
        </p>
      ) : null}
    </section>
  );
}
