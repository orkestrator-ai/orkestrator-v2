import { memo } from "react";
import { rowPropsEqual } from "@/lib/row-props-equal";
import { cn } from "@/lib/utils";
import { TruncatedPath } from "@/components/ui/truncated-path";
import { FileIcon } from "./FileIcon";
import type { GitFileChange } from "@/lib/backend";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Copy, FolderOpen, RotateCcw, Trash2 } from "lucide-react";
import { copyFilePath } from "./copy-file-path";

interface ChangedFileItemProps {
  change: GitFileChange;
  /** Called with the path and its git status, so a list can pass one stable handler. */
  onClick?: (path: string, status: string) => void;
  onReveal?: (path: string) => void;
  onRevert?: (path: string) => void;
  onDelete?: (path: string) => void;
}

/**
 * Memoised (ui-performance 3002, IN-6d): a status poll delivers every change
 * as a fresh object, so the change is compared structurally and only a row
 * whose file changed re-renders.
 */
export const ChangedFileItem = memo(function ChangedFileItem({
  change,
  onClick,
  onReveal,
  onRevert,
  onDelete,
}: ChangedFileItemProps) {
  const reveal = change.status.startsWith("D") ? undefined : onReveal;
  const item = (
    <button
      onClick={() => onClick?.(change.path, change.status)}
      title={change.path}
      className={cn(
        "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors",
        "hover:bg-accent/50",
      )}
    >
      <FileIcon filename={change.filename} className="h-4 w-4 shrink-0" />

      <TruncatedPath
        className="items-baseline text-left text-xs"
        directory={change.directory}
        filename={change.filename}
        directoryClassName="text-muted-foreground"
        filenameClassName="text-foreground"
      />

      <div className="ml-2 flex shrink-0 items-center justify-end gap-1.5 font-mono text-xs tabular-nums">
        {change.additions > 0 && <span className="text-success">+{change.additions}</span>}
        {change.deletions > 0 && <span className="text-failure">-{change.deletions}</span>}
      </div>
    </button>
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{item}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => void copyFilePath(change.path)}>
          <Copy />
          Copy path
        </ContextMenuItem>
        {reveal && (
          <ContextMenuItem onSelect={() => reveal(change.path)}>
            <FolderOpen />
            Reveal in file manager
          </ContextMenuItem>
        )}
        {onRevert && (
          <ContextMenuItem onSelect={() => onRevert(change.path)}>
            <RotateCcw />
            Revert
          </ContextMenuItem>
        )}
        {onDelete && (
          <ContextMenuItem variant="destructive" onSelect={() => onDelete(change.path)}>
            <Trash2 />
            Delete file
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}, rowPropsEqual<ChangedFileItemProps>("change"));
