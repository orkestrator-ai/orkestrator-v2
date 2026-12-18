import { Image as ImageIcon } from "lucide-react";
import { useImageViewer, type ImageViewState } from "@/components/chat/rich/useImageViewer";
import { TruncatedPath } from "@/components/ui/truncated-path";
import { cn } from "@/lib/utils";

/**
 * An image file tab: path header, zoom controls and the gallery's shared
 * zoom-and-pan stage. Inactive tabs stay mounted but hidden and inert.
 */
export function ImageFilePreview({
  filePath,
  src,
  isActive,
  backgroundColor,
  onError,
  restoreView,
  onViewChange,
}: {
  filePath: string;
  src: string;
  isActive: boolean;
  backgroundColor: string;
  onError: () => void;
  restoreView?: () => ImageViewState | null;
  onViewChange?: (view: ImageViewState) => void;
}) {
  const viewer = useImageViewer({
    active: isActive,
    src,
    title: filePath,
    onError,
    stageClassName: "m-4",
    restoreView,
    onViewChange,
  });
  const separator = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));

  return (
    <div
      className={cn("@container absolute inset-0 flex flex-col", !isActive && "invisible")}
      style={{ backgroundColor }}
      role="region"
      aria-label={`Image preview: ${filePath}`}
      tabIndex={-1}
      inert={!isActive}
      onKeyDown={(event) => {
        if (!event.ctrlKey && !event.metaKey && !event.altKey) viewer.onKeyDown(event);
      }}
    >
      {/* A narrow pane wraps the controls onto their own row rather than
          pushing them past the pane's clipped edge, and a very narrow one
          tightens the padding so the four controls still share that row. */}
      <div className="flex flex-wrap items-center gap-x-2 border-b border-border bg-background px-3 py-1 text-xs text-muted-foreground @max-[12rem]:px-1.5">
        <ImageIcon className="size-3 shrink-0" />
        <TruncatedPath
          className="min-w-0 flex-1 basis-24 font-mono"
          title={filePath}
          directory={separator > 0 ? filePath.slice(0, separator) : undefined}
          separator={filePath[separator]}
          filename={separator > 0 ? filePath.slice(separator + 1) : filePath}
        />
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2">
          {viewer.natural && (
            <span className="tabular-nums">{Math.round(viewer.currentScale * 100)}%</span>
          )}
          <div
            role="toolbar"
            aria-label="Image viewer controls"
            className="flex flex-wrap items-center gap-1 @max-[12rem]:gap-0"
          >
            {viewer.controls}
          </div>
        </div>
      </div>
      {viewer.stage}
    </div>
  );
}
