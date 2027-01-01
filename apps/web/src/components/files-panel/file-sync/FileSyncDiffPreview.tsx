import { TextComparisonEditor } from "@/components/terminal/TextComparisonEditor";

/**
 * Read-only side-by-side preview of a sync: another machine's copy on the
 * left, the file that would replace it on the right. Neither side is
 * editable, and the texts live only as long as this component shows them.
 */
export function FileSyncDiffPreview({
  targetLabel,
  sourceLabel,
  target,
  source,
}: {
  targetLabel: string;
  sourceLabel: string;
  target: string;
  source: string;
}) {
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="file-sync-diff-preview">
      <div className="grid grid-cols-2 border-b border-border bg-background text-xs text-muted-foreground">
        <span className="truncate px-4 py-1.5">{targetLabel}</span>
        <span className="truncate border-l border-border px-4 py-1.5">{sourceLabel}</span>
      </div>
      <div className="min-h-0 flex-1">
        <TextComparisonEditor original={target} modified={source} readOnly />
      </div>
    </div>
  );
}
