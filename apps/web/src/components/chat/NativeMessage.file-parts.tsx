import { createLogger, formatLogError } from "@/lib/logger";
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Image as ImageIcon, Quote } from "lucide-react";
import { FRONTEND_RENDER_POLICY } from "@orkestrator/protocol/rich-content-policy";
import { cn } from "@/lib/utils";
import { MessageMarkdown } from "@/components/chat/MessageMarkdown";
import { richMarkdownComponents } from "@/components/chat/rich/RichMarkdownBlocks";
import { MediaScopeContext } from "@/components/chat/rich/MediaBlock";
import { useStreamingDisplayText } from "@/lib/chat/rich-markdown/streaming-text";
import { JsonPayloadPart } from "@/components/chat/JsonPayloadPart";
import {
  transcriptReferenceDisplayText,
  userPromptCopyText,
  userPromptPresentation,
} from "@/lib/chat/user-prompt-display";
import type { UserPromptPresentationKind } from "@orkestrator/protocol/review-evidence-frames";
import { MessageCopyButton } from "@/components/chat/MessageCopyButton";
import { parseJsonPayload } from "@/lib/chat/json-payload";
import { parseLocalFilePathFromUrl } from "@/lib/chat/file-url";
import { useMessagePartExpansion } from "@/lib/chat/message-part-expansion";
import {
  isImagePreviewUnavailable,
  markImagePreviewUnavailable,
  readImagePreviewCache,
  readImagePreviewDimensions,
  readImagePreviewSnapshot,
  writeImagePreviewDimensions,
} from "@/lib/chat/image-preview-cache";
import { useMediaSnapshotNote } from "@/lib/chat/media-snapshot";
import { useRichMessageIdentity, useRichTranscriptScope } from "@/lib/chat/rich-identity";
import { useTranscriptArtifactCapabilities } from "@/hooks/useTranscriptArtifactCapabilities";
import {
  galleryItems,
  useGalleryItem,
  type GalleryItem,
  type GalleryLoad,
} from "@/lib/chat/rich-markdown/media-gallery-registry";
import {
  getSafeContainerRelativePath,
  isAbsoluteHostPath,
  isRemoteMediaUrl,
  mediaCacheKey,
  resolveMedia,
  type MediaPinScope,
} from "@/lib/chat/rich-markdown/media-resolver";
import {
  base64Prefix,
  dataUrlBase64,
  declaredMime,
  imageDimensionsFromBytes,
  ImageTooLargeError,
} from "@/lib/chat/rich-markdown/media-types";
import {
  imageThumbnailFailure,
  type TranscriptMediaSnapshot,
} from "@orkestrator/protocol/transcript-media-pins";
import { MediaGalleryDialog } from "@/components/chat/rich/MediaGallery";
import { FilePreview } from "@/components/chat/rich/FilePreview";
import { MediaSnapshotBadge } from "@/components/chat/rich/MediaSnapshotBadge";
import {
  cacheToolDetails,
  cachedToolDetails,
  markdownComponents,
  ToolDetailLoaderContext,
  USER_PROMPT_COLLAPSED_LINE_COUNT,
  UserPromptEvidenceContext,
} from "./NativeMessage.shared";
import type { NativeMessagePart } from "@/lib/chat/native-message-types";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";

const log = createLogger("web.chat");

const IMAGE_NAME_MARKERS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".avif",
  ".svg",
  ".bmp",
  ".ico",
  ".tif",
  ".tiff",
];

function namesAnImage(reference?: string): boolean {
  if (!reference || reference.startsWith("data:")) return false;
  let pathname = reference.split(/[?#]/, 1)[0] ?? "";
  if (isRemoteMediaUrl(reference) || reference.startsWith("file://")) {
    try {
      pathname = new URL(reference).pathname;
    } catch {
      return false;
    }
  }
  const filename = pathname.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return IMAGE_NAME_MARKERS.some((marker) => filename.includes(marker));
}

/** Image formats that keep the browser's own decoder and are never resized. */
const BROWSER_ONLY_IMAGE_NAME = /\.(svg|ico|bmp|tiff?)(?:[?#]|$)/i;

const REPLACED_ORIGINAL_NOTICE =
  "The copy saved with this message is no longer available. This is the file as it is now, which may differ from the preview.";

type LoadErrorKind = "unavailable" | "too-large";

/** Bytes a part shows, tied to the node and media key they were read for. */
interface TilePreview {
  key: string;
  src: string;
  /** The full image (not a resized tile), so the viewer may use it as is. */
  original: boolean;
  snapshot: TranscriptMediaSnapshot | null;
}

/** Refuse to decode an image whose header declares more pixels than the ceiling. */
function assertDecodableImage(url: string): void {
  const base64 = dataUrlBase64(url);
  if (!base64) return;
  let dimensions: { width: number; height: number } | null = null;
  try {
    dimensions = imageDimensionsFromBytes(base64Prefix(base64, 64 * 1024));
  } catch {
    // Undecodable here; the <img> reports its own decode failure.
    return;
  }
  if (
    dimensions &&
    dimensions.width * dimensions.height > FRONTEND_RENDER_POLICY.imageDecodeMaxPixels
  ) {
    throw new ImageTooLargeError(dimensions.width, dimensions.height);
  }
}

/** A filename hint needs a successful browser decode before opening the gallery. */
async function decodeImageHint(source: string): Promise<void> {
  const image = new Image();
  image.referrerPolicy = "no-referrer";
  image.src = source;
  await image.decode();
}

/**
 * Whether a reference is worth mounting a synthesized preview for at all.
 *
 * A cheap pre-filter, not a guarantee. Inside a container it is exact, because
 * it runs the same containment the loader will. On the host it can only see
 * that the path is absolute: the renderer does not know the worktree root, and
 * the backend confines `read_file_base64` to workspace storage. A normalized
 * agent event can additionally carry a session-scoped exact-image reference;
 * either path can still turn out to be unreadable if it disappears or becomes
 * a symbolic link. The authoritative answer arrives with the load, which is
 * why the caller also passes `onLoadUnavailable` and drops the preview when it
 * fires.
 */
export function canLoadImagePreview(
  path: string,
  fileUrl: string | undefined,
  containerId: string | undefined,
): boolean {
  if (fileUrl?.startsWith("data:image/") || isRemoteMediaUrl(fileUrl)) return true;

  const localFilePath = fileUrl?.startsWith("file://") ? parseLocalFilePathFromUrl(fileUrl) : null;

  if (containerId) {
    return getSafeContainerRelativePath(localFilePath ?? path) !== null;
  }

  return Boolean(localFilePath ?? (isAbsoluteHostPath(path) ? path : null));
}

export function FilePart({
  path,
  fileUrl,
  filename,
  containerId,
  eagerPreview = false,
  detailRef,
  pipelineImageRow,
  alwaysImage = false,
  hideThumbnailCaption = false,
  onLoadUnavailable,
}: {
  path: string;
  fileUrl?: string;
  filename?: string;
  containerId?: string;
  eagerPreview?: boolean;
  /**
   * Backend reference for an inline image with no readable path.
   *
   * OpenCode persists a pasted attachment as a data URL and a bare filename, so
   * `projectionPart` moves the bytes behind this reference; the image itself is
   * fetched on demand and never inflates the live transcript.
   */
  detailRef?: string;
  /**
   * The caller already knows this is an image (a first-class image part), so
   * the filename-extension heuristic must not decide for it.
   */
  alwaysImage?: boolean;
  pipelineImageRow?: Extract<NativeMessagePart, { type: "image" }>["pipelineImageRow"];
  /**
   * Show a thumbnail tile as the image alone. A user's own attachment needs no
   * filename caption; the name stays available to assistive technology.
   */
  hideThumbnailCaption?: boolean;
  /**
   * The bytes could not be resolved, so the owner should stop showing this row.
   *
   * Supplied only by a preview the renderer synthesized rather than one the
   * transcript reported. A first-class file row still names a real reference
   * when its bytes are out of reach and keeps its "preview unavailable" badge;
   * a recovered one has nothing left to say, so the badge is suppressed and the
   * owner unmounts the row instead.
   */
  onLoadUnavailable?: () => void;
}) {
  const loadToolDetails = useContext(ToolDetailLoaderContext);
  const messageId = useRichMessageIdentity()?.messageId;
  const scope = useRichTranscriptScope();
  // The message this image belongs to: its local file is pinned to the
  // version this message first showed.
  // The pipeline row hint is a fresh object on every transcript projection,
  // so the pin depends on its primitive fields: a new identity would rebuild
  // `loadImage` and retry a failed read on every refresh.
  const rowMessageId = pipelineImageRow?.messageId;
  const rowMessageIndex = pipelineImageRow?.messageIndex;
  const rowPartIndex = pipelineImageRow?.partIndex;
  const rowPath = pipelineImageRow?.path;
  const pin = useMemo<MediaPinScope | undefined>(
    () =>
      scope && messageId
        ? {
            environmentId: scope.environmentId,
            logicalSessionKey: scope.logicalSessionKey,
            // The display message keeps its workspace pins; the stored row
            // only addresses the temporary-image fallback.
            messageId,
            ...(rowMessageId !== undefined &&
            rowMessageIndex !== undefined &&
            rowPartIndex !== undefined &&
            rowPath !== undefined
              ? {
                  pipelineImage: {
                    messageId: rowMessageId,
                    messageIndex: rowMessageIndex,
                    partIndex: rowPartIndex,
                    path: rowPath,
                  },
                }
              : {}),
          }
        : undefined,
    [messageId, scope, rowMessageId, rowMessageIndex, rowPartIndex, rowPath],
  );
  const reference = useMemo(
    () => ({ path, fileUrl, detailRef, containerId }),
    [path, fileUrl, detailRef, containerId],
  );
  // Inline and public URL images are already available to the browser.
  // Vector and icon formats keep their browser-only decoder, whichever of the
  // caption, URL or path names them.
  const thumbnail =
    eagerPreview &&
    Boolean(pin || (detailRef && loadToolDetails)) &&
    !fileUrl?.startsWith("data:") &&
    !isRemoteMediaUrl(fileUrl) &&
    ![filename, fileUrl, path].some((name) => name && BROWSER_ONLY_IMAGE_NAME.test(name));
  const cacheKey = mediaCacheKey(reference, pin, thumbnail);
  // The transcript's node: its files are read and cached for it (plan item 4007).
  const mediaScope = useScopesWithCommandFallback().scope;
  const mediaNodeId = mediaScope.nodeId;
  // Everything stored about the shown bytes is tied to this identity, so a
  // reused part that now names other bytes (or a tile that became an inline
  // original) never shows, opens or downloads the previous ones.
  const previewKey = JSON.stringify([mediaNodeId, cacheKey]);
  const [gallery, setGallery] = useState<{ items: GalleryItem[]; index: number } | null>(null);
  const mime = declaredMime(path, fileUrl);
  const heuristicImage =
    !alwaysImage &&
    mime === "application/octet-stream" &&
    (namesAnImage(fileUrl) || namesAnImage(path));
  const [failedImageHint, setFailedImageHint] = useState<string | null>(null);
  const [preview, setPreview] = useState<TilePreview | null>(() => {
    const src = heuristicImage ? null : readImagePreviewCache(cacheKey, mediaNodeId);
    if (!src) return null;
    // The thumbnail key only ever holds thumbnails; a legacy original is
    // cached under the original key instead.
    return {
      key: previewKey,
      src,
      original: !thumbnail,
      snapshot: readImagePreviewSnapshot(cacheKey, src, mediaNodeId),
    };
  });
  const current = preview?.key === previewKey ? preview : null;
  const imageSrc = current?.src ?? null;
  const snapshot = current?.snapshot ?? null;
  const snapshotNote = useMediaSnapshotNote(snapshot);
  const [loading, setLoading] = useState(false);
  const [decodedImage, setDecodedImage] = useState(() => {
    const dimensions = imageSrc
      ? readImagePreviewDimensions(cacheKey, imageSrc, mediaNodeId)
      : null;
    return dimensions && imageSrc ? { source: imageSrc, ...dimensions } : null;
  });
  const loadedImageSrc = decodedImage?.source ?? null;
  const imageDimensions = decodedImage?.source === imageSrc ? decodedImage : null;
  const [loadFailure, setLoadFailure] = useState<{ key: string; kind: LoadErrorKind } | null>(null);
  const loadError = loadFailure?.key === previewKey ? loadFailure.kind : null;
  const imageLoadRef = useRef<{ key: string; request: Promise<TilePreview | null> } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // Read from asynchronous callbacks, which must not apply a result for an
  // identity the part no longer shows.
  const previewKeyRef = useRef(previewKey);
  useEffect(() => {
    previewKeyRef.current = previewKey;
  }, [previewKey]);
  // The original the viewer loaded for this identity. A tile that fails
  // afterwards shows it rather than dropping a row whose bytes are readable.
  const originalRef = useRef<{ key: string; preview: TilePreview } | null>(null);
  // While the viewer is open, a failed tile must not unmount the dialog's
  // owner. The drop is deferred to the viewer closing.
  const galleryOpenRef = useRef(false);
  // The latest failed tile read, for callbacks that outlive the render.
  const lastFailureRef = useRef<{ key: string; kind: LoadErrorKind; busy: boolean } | null>(null);
  const deferredDropRef = useRef(false);
  const galleryGroup = messageId ?? "detached";
  // Held in a ref rather than closed over: putting the callback in `loadImage`'s
  // dependencies would rebuild it whenever the owner re-rendered, and the eager
  // effect keyed on that identity would then retry a read that has already
  // failed, on every render.
  const onLoadUnavailableRef = useRef(onLoadUnavailable);
  useEffect(() => {
    onLoadUnavailableRef.current = onLoadUnavailable;
  }, [onLoadUnavailable]);
  // A primitive so the eager effect's dependencies stay stable even when the
  // owner hands over a fresh callback.
  const ownerDropsUnreadable = Boolean(onLoadUnavailable);

  const displayName = filename || path.split(/[\\/]/).pop() || path || "file";
  const isImage =
    alwaysImage || mime.startsWith("image/") || (heuristicImage && failedImageHint !== cacheKey);
  // Only the thumbnail-bearing surface gets the tile chrome. A part that is
  // never eagerly loaded would otherwise sit as an empty card until clicked.
  const showThumbnailTile = isImage && eagerPreview;

  const resolveImage = useCallback(
    (tile: boolean) =>
      resolveMedia(reference, {
        loadToolDetails,
        detailCache: { read: cachedToolDetails, write: cacheToolDetails },
        cacheImage: true,
        thumbnail: tile,
        pin,
        scope: mediaScope,
      }),
    [reference, loadToolDetails, pin, mediaScope],
  );

  // Remembered only for an owner that drops the row. A first-class file row
  // keeps its badge and stays retryable, which is the behaviour a user
  // clicking it again expects.
  const dropUnreadable = useCallback(() => {
    markImagePreviewUnavailable(cacheKey, mediaNodeId);
    onLoadUnavailableRef.current?.();
  }, [cacheKey, mediaNodeId]);

  /** Show `next` only if the part still names the bytes it was read for. */
  const applyPreview = useCallback(
    (loaded: TilePreview | null) => {
      if (loaded && loaded.key === previewKeyRef.current) setPreview(loaded);
    },
    [setPreview],
  );

  const loadImage = useCallback((): Promise<TilePreview | null> => {
    if (!isImage) return Promise.resolve(null);
    const key = previewKey;
    if (imageLoadRef.current?.key === key) return imageLoadRef.current.request;

    const cached = readImagePreviewCache(cacheKey, mediaNodeId);
    if (cached && !heuristicImage) {
      return Promise.resolve({
        key,
        src: cached,
        original: !thumbnail,
        snapshot: readImagePreviewSnapshot(cacheKey, cached, mediaNodeId),
      });
    }

    setLoading(true);
    setLoadFailure((failure) => (failure?.key === key ? null : failure));
    const request = (async (): Promise<TilePreview | null> => {
      try {
        // The shared, environment-scoped resolver: deferred detail, inline
        // data, remote URL, or a backend-confined workspace/host read.
        const resolved = await resolveImage(thumbnail);
        assertDecodableImage(resolved.url);
        if (heuristicImage) await decodeImageHint(resolved.url);
        return {
          key,
          src: resolved.url,
          original: !thumbnail || !resolved.thumbnail,
          snapshot: resolved.snapshot ?? null,
        };
      } catch (err) {
        log.error("image-preview.load-failed", {
          hasPath: Boolean(path),
          hasFileUrl: Boolean(fileUrl),
          error: formatLogError(err),
        });
        const failure = imageThumbnailFailure(err);
        const tooLarge = err instanceof ImageTooLargeError || failure === "tooLarge";
        // The viewer already holds this identity's original: show it.
        const original = originalRef.current?.key === key ? originalRef.current.preview : null;
        if (original && !tooLarge) return original;
        const kind: LoadErrorKind = tooLarge ? "too-large" : "unavailable";
        lastFailureRef.current = { key, kind, busy: failure === "busy" };
        setLoadFailure({ key, kind });
        if (heuristicImage && !tooLarge) setFailedImageHint(cacheKey);
        // A busy node is transient: nothing is remembered, and a click or a
        // remount asks again.
        if (onLoadUnavailableRef.current && failure !== "busy") {
          // Dropping the row would unmount an open viewer with it.
          if (galleryOpenRef.current) deferredDropRef.current = true;
          else dropUnreadable();
        }
        return null;
      }
    })();
    const entry = { key, request };
    imageLoadRef.current = entry;
    void request.finally(() => {
      if (imageLoadRef.current === entry) {
        imageLoadRef.current = null;
        setLoading(false);
      }
    });
    return request;
  }, [
    cacheKey,
    previewKey,
    heuristicImage,
    isImage,
    path,
    fileUrl,
    thumbnail,
    resolveImage,
    mediaNodeId,
    dropUnreadable,
    setLoading,
    setLoadFailure,
    setFailedImageHint,
  ]);

  useEffect(() => {
    if (!eagerPreview || !isImage || imageSrc || isRemoteMediaUrl(fileUrl)) return;
    // This exact reference already failed while the transcript was scrolled
    // past. Report it straight back rather than re-issuing the read.
    if (ownerDropsUnreadable && isImagePreviewUnavailable(cacheKey, mediaNodeId)) {
      onLoadUnavailableRef.current?.();
      return;
    }
    let cancelled = false;

    // Start the asynchronous read after effect setup, and skip it if the row
    // unmounts before then. Loading state belongs to the read, not setup.
    void Promise.resolve()
      .then(() => (cancelled ? null : loadImage()))
      .then((loaded) => {
        if (!cancelled) applyPreview(loaded);
      });

    return () => {
      cancelled = true;
    };
  }, [
    applyPreview,
    cacheKey,
    eagerPreview,
    fileUrl,
    imageSrc,
    isImage,
    loadImage,
    ownerDropsUnreadable,
    mediaNodeId,
  ]);

  // The dialog opens immediately and requests just its selected original.
  // A tile must never seed zoom, copy or download, even on gallery navigation.
  const loadOriginal = useCallback(async (): Promise<GalleryLoad> => {
    const key = previewKey;
    const failed = () => (lastFailureRef.current?.key === key ? lastFailureRef.current.kind : null);
    if (!thumbnail) {
      const loaded = await loadImage();
      if (!loaded && failed() === "too-large") throw new ImageTooLargeError();
      return loaded?.src ?? null;
    }
    if (current?.original) return current.src;
    // The node already said the image is above the ceiling: do not transfer it.
    if (failed() === "too-large") throw new ImageTooLargeError();
    const resolved = await resolveImage(false);
    assertDecodableImage(resolved.url);
    const original: TilePreview = {
      key,
      src: resolved.url,
      original: true,
      snapshot: resolved.snapshot ?? null,
    };
    originalRef.current = { key, preview: original };
    // The tile failed (before or while this loaded): show the original instead.
    if (failed()) {
      lastFailureRef.current = null;
      setLoadFailure((failure) => (failure?.key === key ? null : failure));
      applyPreview(original);
    }
    // The tile showed the copy saved with this message. Bytes from anywhere
    // else (a lost saved copy, a direct read) may differ, so say so.
    const tile = current?.snapshot;
    const replaced =
      tile?.status === "pinned" &&
      (resolved.snapshot?.status !== "pinned" || resolved.snapshot.capturedAt !== tile.capturedAt);
    return replaced ? { src: resolved.url, notice: REPLACED_ORIGINAL_NOTICE } : resolved.url;
  }, [previewKey, thumbnail, loadImage, current, resolveImage, applyPreview, setLoadFailure]);

  // Every image of the message shares one gallery, in document order.
  useGalleryItem(galleryGroup, isImage, {
    title: displayName,
    element: () => buttonRef.current,
    load: loadOriginal,
  });

  const handleClick = useCallback(async () => {
    if (!isImage) return;
    let source = imageSrc;
    if (!thumbnail && !source) {
      const loaded = await loadImage();
      if (!loaded) return;
      applyPreview(loaded);
      source = loaded.src;
    } else if (
      thumbnail &&
      !source &&
      !loading &&
      lastFailureRef.current?.key === previewKey &&
      lastFailureRef.current.busy
    ) {
      // A tile the node was too busy to make gets another try; the viewer
      // does not wait for it. After any other failure the viewer's original
      // read is the retry, and the tile adopts it when it succeeds.
      void loadImage().then(applyPreview);
    }
    const items = galleryItems(galleryGroup);
    const index = items.findIndex((item) => item.element() === buttonRef.current);
    const self: GalleryItem = {
      title: displayName,
      element: () => buttonRef.current,
      load: loadOriginal,
    };
    galleryOpenRef.current = true;
    setGallery(index >= 0 ? { items, index } : { items: [self], index: 0 });
  }, [
    applyPreview,
    displayName,
    galleryGroup,
    imageSrc,
    isImage,
    loadImage,
    loadOriginal,
    loading,
    previewKey,
    thumbnail,
  ]);

  const closeGallery = useCallback(
    (open: boolean) => {
      if (open) return;
      setGallery(null);
      galleryOpenRef.current = false;
      if (!deferredDropRef.current) return;
      deferredDropRef.current = false;
      // The viewer loaded the original after the tile failed: keep the row.
      const original = originalRef.current?.key === previewKey ? originalRef.current : null;
      if (original) applyPreview(original.preview);
      else dropUnreadable();
    },
    [applyPreview, dropUnreadable, previewKey],
  );

  if (!isImage) {
    // Not an image: a MIME-aware preview that reads nothing until opened.
    return <FilePreview reference={{ path, fileUrl, detailRef, containerId }} name={displayName} />;
  }

  return (
    <>
      <button
        ref={buttonRef}
        onClick={handleClick}
        aria-label={`Open full image: ${displayName}${snapshotNote ? `. ${snapshotNote.description}` : ""}`}
        aria-busy={loading}
        data-image-presentation={showThumbnailTile ? "thumbnail" : "chip"}
        className={cn(
          "text-xs my-0 rounded-md border transition-colors",
          showThumbnailTile
            ? // Two tiles plus the flow's gap must fit the widest user bubble
              // (82% of max-w-3xl, less its padding), so attachments pair up.
              "group relative block w-72 max-w-full shrink-0 overflow-hidden bg-muted/50 border-border hover:border-foreground/25 cursor-zoom-in"
            : "inline-flex items-center gap-1.5 py-1.5 px-2.5 bg-muted/50 border-border hover:bg-muted hover:border-border/80 cursor-zoom-in",
          "focus-hairline focus-hairline-outset",
          loading && "opacity-50",
        )}
      >
        {showThumbnailTile && imageSrc && !loadError ? (
          <img
            src={imageSrc}
            alt={`Thumbnail: ${displayName}`}
            referrerPolicy="no-referrer"
            width={imageDimensions?.width}
            height={imageDimensions?.height}
            onLoad={(event) => {
              const { naturalWidth: width, naturalHeight: height } = event.currentTarget;
              writeImagePreviewDimensions(cacheKey, imageSrc, { width, height }, mediaNodeId);
              setDecodedImage({ source: imageSrc, width, height });
              setLoadFailure((failure) => (failure?.key === previewKey ? null : failure));
            }}
            onError={() => {
              setDecodedImage(null);
              setLoadFailure({ key: previewKey, kind: "unavailable" });
              if (heuristicImage) setFailedImageHint(cacheKey);
            }}
            // Reserve the placeholder height until decode. Cached dimensions
            // reserve the final aspect ratio immediately on transcript remounts.
            className={cn(
              "block max-h-96 w-full bg-black/10 object-contain",
              imageDimensions ? "h-auto" : "h-48",
            )}
          />
        ) : showThumbnailTile ? (
          <span className="flex h-48 w-full items-center justify-center bg-muted/40">
            <ImageIcon className="size-5 text-muted-foreground" />
          </span>
        ) : (
          <ImageIcon className="w-3.5 h-3.5 text-muted-foreground" />
        )}
        {showThumbnailTile && imageSrc && !loadError && snapshotNote ? (
          <MediaSnapshotBadge note={snapshotNote} />
        ) : null}
        {showThumbnailTile &&
        hideThumbnailCaption &&
        loadedImageSrc === imageSrc &&
        imageSrc &&
        !loadError ? null : (
          <span
            className={cn(
              "font-mono truncate text-muted-foreground",
              showThumbnailTile
                ? "block border-t border-border/60 px-2 py-1.5 text-left"
                : "max-w-[240px]",
            )}
          >
            {displayName}
          </span>
        )}
        {loadError && !onLoadUnavailable && (
          <span
            className={cn(
              "text-failure text-[11px]",
              showThumbnailTile &&
                "absolute right-1.5 top-1.5 rounded bg-background/90 px-1.5 py-0.5",
            )}
          >
            {loadError === "too-large" ? "image too large to preview" : "preview unavailable"}
          </span>
        )}
      </button>

      {gallery && (
        <MediaGalleryDialog
          open
          items={gallery.items}
          initialIndex={gallery.index}
          initialSource={current?.original ? current.src : null}
          onOpenChange={closeGallery}
        />
      )}
    </>
  );
}

/** A quoted transcript excerpt attached to a user prompt. */
export function TranscriptReferencePart({
  part,
}: {
  part: Extract<NativeMessagePart, { type: "transcript-reference" }>;
}) {
  return (
    <div
      data-testid="transcript-reference-part"
      className="my-2 overflow-hidden rounded-md border border-border/70 bg-muted/30"
    >
      <div className="flex items-center gap-1.5 border-b border-border/60 px-3 py-2 text-xs font-medium text-muted-foreground">
        <Quote className="size-3.5" aria-hidden="true" />
        <span>Reference {part.reference}</span>
      </div>
      <blockquote
        data-agent-chat-search-content="true"
        className="max-h-56 overflow-y-auto border-l border-border px-3 py-2 text-sm text-foreground/90"
      >
        <MessageMarkdown
          content={transcriptReferenceDisplayText(part.content)}
          components={markdownComponents}
        />
      </blockquote>
      {part.comment ? (
        <div className="border-t border-border/60 px-3 py-2 text-sm">
          <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Your comment
          </div>
          <div data-agent-chat-search-content="true">
            <MessageMarkdown
              content={transcriptReferenceDisplayText(part.comment)}
              components={markdownComponents}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Whether `text` has more than `limit` lines, counting `\r\n`, `\r` and `\n`
 * as one break each, and stopping as soon as the answer is known.
 */
export function exceedsLineCount(text: string, limit: number): boolean {
  if (limit < 1) return true;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      if (text.charCodeAt(index + 1) === 10) index += 1;
    } else if (code !== 10) {
      continue;
    }
    lines += 1;
    if (lines > limit) return true;
  }
  return false;
}

/**
 * Render a text content part with markdown support. Memoised (plan item 1004,
 * U-4): its props are primitives, so a settled text part skips the render the
 * live row's every update would otherwise give it.
 */
export const TextPart = memo(function TextPart({
  content,
  summarized = false,
  showCopy = true,
  truncateUserPrompt = false,
  promptPresentation,
  promptContinuation = false,
  renderJsonPayload = true,
  expansionKey,
  richPartId,
  containerId,
}: {
  content: string;
  /** The provider returned its own summary of this text, not the agent's words. */
  summarized?: boolean;
  showCopy?: boolean;
  truncateUserPrompt?: boolean;
  promptPresentation?: UserPromptPresentationKind;
  /**
   * The part follows earlier visible prose in the same user message, so a
   * delegation frame it starts with is quoted text and stays visible.
   */
  promptContinuation?: boolean;
  /**
   * Fold a block that is nothing but JSON into a structured view. Off for the
   * user's own messages, which are shown back as written.
   */
  renderJsonPayload?: boolean;
  /** Stable identity used to persist the folded payload's and prompt's expansion state. */
  expansionKey: string;
  /**
   * Stable source-part identity for rich block view state (code wrap,
   * disclosure, diagram viewport). Defaults to `expansionKey`.
   */
  richPartId?: string;
  /** Environment that Markdown images with local paths resolve against. */
  containerId?: string;
}) {
  // Expanding a long prompt grows its virtualized row, which can remount it;
  // local state would reset and snap the prompt shut again.
  const [isExpanded, setIsExpanded] = useMessagePartExpansion(`${expansionKey}/prompt-truncation`);
  const promptEvidence = useContext(UserPromptEvidenceContext);
  // Display-only coalescing: at most one parse per frame and 20 per second
  // while streaming; copy actions below still use the canonical `content`.
  const streaming = useStreamingDisplayText(content);
  // Rollout switch: off renders the plain Markdown path (find follows it).
  const richEnabled = useTranscriptArtifactCapabilities()?.rolloutFlags?.richMarkdown !== false;
  const displaySource = streaming.text;
  const presentedPrompt = useMemo(
    () =>
      truncateUserPrompt
        ? userPromptPresentation(displaySource, promptPresentation, {
            continuation: promptContinuation,
          })
        : { displayText: displaySource, evidencePayload: null },
    [displaySource, promptContinuation, promptPresentation, truncateUserPrompt],
  );
  const mediaScope = useMemo(() => ({ containerId }), [containerId]);
  const evidencePayload = promptEvidence ? null : presentedPrompt.evidencePayload;
  const displayContent = presentedPrompt.displayText;
  // A user prompt copies with its mentions folded, as it reads; the rest of
  // the source is copied exactly.
  const copyContent = useMemo(
    () => (truncateUserPrompt ? userPromptCopyText(content) : content),
    [content, truncateUserPrompt],
  );
  // Only a user prompt can be folded, and only its first lines matter: count
  // up to the fold rather than splitting the whole text on every update (U-4).
  const shouldTruncate = useMemo(
    () => truncateUserPrompt && exceedsLineCount(displayContent, USER_PROMPT_COLLAPSED_LINE_COUNT),
    [displayContent, truncateUserPrompt],
  );
  const jsonPayload = useMemo(
    () => (renderJsonPayload ? parseJsonPayload(displayContent) : null),
    [displayContent, renderJsonPayload],
  );

  const summaryNotice = summarized ? (
    <p
      className="mt-1 text-xs text-muted-foreground"
      title="The agent wrote this between tool calls. The provider returned only a summary, so its full wording is not available."
    >
      Note shortened by the provider
    </p>
  ) : null;

  if (jsonPayload) {
    return (
      <div className="group py-1.5">
        {/*
          Find draws its highlights from mounted DOM text, and a closed
          disclosure has unmounted everything below its trigger. So the find
          index is fed `jsonPayloadSearchText` — the collapsed row's own text —
          rather than the raw document, which would count matches that could
          never be highlighted and shift every sibling part's occurrence
          numbering. See `getNativeMessageSearchText`.
        */}
        <div>
          <JsonPayloadPart payload={jsonPayload} expansionKey={expansionKey} />
        </div>
        {summaryNotice}
        {showCopy ? (
          <MessageCopyButton
            content={copyContent}
            wrapperClassName="opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className={cn("group", !truncateUserPrompt && "py-1.5")}>
      {evidencePayload ? (
        <div className="pb-2">
          <JsonPayloadPart
            payload={evidencePayload}
            expansionKey={`${expansionKey}/prompt-evidence`}
          />
        </div>
      ) : null}
      <div
        data-agent-chat-search-content="true"
        className={cn(
          "[&_.prose>:first-child]:mt-0 [&_.prose>:last-child]:mb-0",
          shouldTruncate && !isExpanded && "overflow-hidden",
        )}
        style={
          shouldTruncate && !isExpanded
            ? {
                maxHeight: `calc(${USER_PROMPT_COLLAPSED_LINE_COUNT} * 1.625rem)`,
              }
            : undefined
        }
      >
        <MediaScopeContext value={mediaScope}>
          <MessageMarkdown
            content={displayContent}
            components={richEnabled ? richMarkdownComponents : markdownComponents}
            richPartId={richEnabled ? (richPartId ?? expansionKey) : undefined}
            live={streaming.live}
          />
        </MediaScopeContext>
      </div>
      {shouldTruncate ? (
        <button
          type="button"
          className="mt-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          aria-expanded={isExpanded}
          onClick={() => setIsExpanded(!isExpanded)}
        >
          {isExpanded ? "show less" : "show more"}
        </button>
      ) : null}
      {summaryNotice}
      {showCopy ? (
        <MessageCopyButton
          content={copyContent}
          wrapperClassName="opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
        />
      ) : null}
    </div>
  );
});
