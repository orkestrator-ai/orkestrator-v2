import { useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ChevronLeft, ChevronRight, Copy, Download, ExternalLink, X } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { openInBrowser } from "@/lib/backend";
import { artifactFilename, downloadBase64 } from "@/lib/chat/artifact-download";
import { useDialogFocusReturn } from "@/lib/dialog-focus";
import type { GalleryItem, GalleryLoad } from "@/lib/chat/rich-markdown/media-gallery-registry";
import {
  dataUrlBase64,
  dataUrlMime,
  fileExtension,
  ImageTooLargeError,
} from "@/lib/chat/rich-markdown/media-types";
import { GalleryButton, useImageViewer } from "./useImageViewer";

/** What an item resolved to: bytes (with an optional caveat), or why there are none. */
interface LoadedSource {
  src: string | null;
  notice?: string;
  tooLarge?: boolean;
}

function loadedSource(loaded: GalleryLoad): LoadedSource {
  if (loaded === null || typeof loaded === "string") return { src: loaded };
  return { src: loaded.src, notice: loaded.notice };
}

function canCopyImages(): boolean {
  if (typeof window === "undefined") return false;
  if (window.orkestrator?.clipboard?.writeImage) return true;
  return typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";
}

async function copyImage(src: string): Promise<void> {
  if (window.orkestrator?.clipboard?.writeImage) {
    await window.orkestrator.clipboard.writeImage(src);
    return;
  }
  const response = await fetch(src);
  const blob = await response.blob();
  await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
}

/**
 * The transcript image viewer: one dialog for attachments, provider images,
 * viewed-image previews and Markdown images. Keyboard: ←/→ previous/next,
 * +/− zoom, 0 fit, 1 original size, Escape closes (focus returns to the
 * thumbnail that opened it). Controls are plain buttons, never nested inside
 * another clickable element; the image itself is a drag-to-pan surface.
 */
export function MediaGalleryDialog({
  items,
  initialIndex,
  initialSource,
  open,
  onOpenChange,
}: {
  items: readonly GalleryItem[];
  initialIndex: number;
  /** Already-loaded source of the initial item, shown without another read. */
  initialSource?: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const focusReturn = useDialogFocusReturn();
  const [index, setIndex] = useState(() =>
    Math.min(Math.max(0, initialIndex), Math.max(0, items.length - 1)),
  );
  const item = items[index];
  const [sources, setSources] = useState<ReadonlyMap<GalleryItem, LoadedSource>>(() => {
    const initial = items[initialIndex];
    return initial && initialSource ? new Map([[initial, { src: initialSource }]]) : new Map();
  });
  const [failed, setFailed] = useState(false);

  const loaded = item ? sources.get(item) : undefined;
  const src = loaded?.src;
  const notice = loaded?.notice;

  // Escape closes even when the key event is delivered at the window rather
  // than through the dialog's own document listener.
  useEffect(() => {
    if (!open) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onOpenChange(false);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    return () => window.removeEventListener("keydown", onWindowKeyDown);
  }, [onOpenChange, open]);

  useEffect(() => {
    if (!item || sources.has(item)) return;
    let cancelled = false;
    void item.load().then(
      (result) => {
        if (!cancelled) setSources((current) => new Map(current).set(item, loadedSource(result)));
      },
      (error: unknown) => {
        if (cancelled) return;
        const tooLarge = error instanceof ImageTooLargeError;
        setSources((current) => new Map(current).set(item, { src: null, tooLarge }));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [item, sources]);

  const title = item?.title ?? "image";
  const viewer = useImageViewer({
    active: open,
    imageKey: index,
    src: failed ? null : src,
    title,
    onError: () => setFailed(true),
    stageClassName: "rounded-md bg-black/40",
    fallback:
      src === undefined ? (
        <span className="m-auto text-sm text-muted-foreground" role="status">
          Loading image…
        </span>
      ) : src === null && loaded?.tooLarge ? (
        <span
          className="m-auto text-sm text-muted-foreground"
          role="status"
          data-media-state="too-large"
        >
          {title}: the image is too large to preview.
        </span>
      ) : src === null ? (
        <span
          className="m-auto text-sm text-muted-foreground"
          role="status"
          data-media-state="unavailable"
        >
          {title}: the image is unavailable. It may have been moved, deleted or access was revoked.
        </span>
      ) : failed ? (
        <span
          className="m-auto text-sm text-muted-foreground"
          role="status"
          data-media-state="decode-failed"
        >
          {title}: the image could not be decoded.
        </span>
      ) : null,
  });
  const { natural, currentScale } = viewer;

  const go = (delta: number) => {
    if (items.length < 2) return;
    setIndex((current) => (current + delta + items.length) % items.length);
    viewer.reset();
    setFailed(false);
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      go(event.key === "ArrowLeft" ? -1 : 1);
      event.preventDefault();
    } else {
      viewer.onKeyDown(event);
    }
  };

  const remote = typeof src === "string" && /^https?:/i.test(src);
  const download = () => {
    if (!src) return;
    if (remote) {
      void openInBrowser(src).catch(() => toast.error("Could not open the original image"));
      return;
    }
    const base64 = dataUrlBase64(src);
    if (!base64) return;
    const mime = dataUrlMime(src) ?? "application/octet-stream";
    const extension =
      fileExtension(title) || mime.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "bin";
    const base = title.replace(/\.[^.]+$/, "");
    downloadBase64(base64, artifactFilename(base || "image", extension), mime);
  };
  const copy = () => {
    if (!src) return;
    void copyImage(src).then(
      () => toast.success("Copied image"),
      () =>
        toast.error("Could not copy the image", { description: "Download the original instead." }),
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        {...focusReturn}
        showCloseButton={false}
        aria-label={`Image preview: ${title}`}
        onKeyDown={onKeyDown}
        size="full"
        className="flex h-[90vh] w-[min(96rem,calc(100vw-2rem))] flex-col gap-2 p-3"
      >
        <DialogTitle className="sr-only">Image preview: {title}</DialogTitle>
        <DialogDescription className="sr-only">
          Use the arrow keys for previous and next, plus and minus to zoom, 0 to fit and 1 for
          original size. On a trackpad, pinch to zoom and slide two fingers to pan.
        </DialogDescription>
        <div
          className="flex min-w-0 items-center gap-1"
          role="toolbar"
          aria-label="Image viewer controls"
        >
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
            {title}
            {items.length > 1 ? ` · ${index + 1} of ${items.length}` : ""}
            {natural
              ? ` · ${natural.width} × ${natural.height} px · ${Math.round(currentScale * 100)}%${
                  Math.abs(currentScale - 1) < 0.005 ? " (original size)" : ""
                }`
              : ""}
          </span>
          {items.length > 1 ? (
            <>
              <GalleryButton label="Previous image" onClick={() => go(-1)}>
                <ChevronLeft />
              </GalleryButton>
              <GalleryButton label="Next image" onClick={() => go(1)}>
                <ChevronRight />
              </GalleryButton>
            </>
          ) : null}
          {viewer.controls}
          {src && !remote && canCopyImages() ? (
            <GalleryButton label="Copy image" onClick={copy}>
              <Copy />
            </GalleryButton>
          ) : null}
          {src ? (
            <GalleryButton
              label={
                remote
                  ? "Open original in browser"
                  : notice
                    ? "Download current file"
                    : "Download original"
              }
              onClick={download}
            >
              {remote ? <ExternalLink /> : <Download />}
            </GalleryButton>
          ) : null}
          <GalleryButton label="Close image preview" onClick={() => onOpenChange(false)}>
            <X />
          </GalleryButton>
        </div>
        {notice && src ? (
          <p
            className="rounded-md border border-border bg-muted/50 px-2 py-1 text-xs text-muted-foreground"
            role="note"
            data-media-state="replaced"
          >
            {notice}
          </p>
        ) : null}
        {viewer.stage}
      </DialogContent>
    </Dialog>
  );
}
