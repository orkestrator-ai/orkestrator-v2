/**
 * The shared, environment-scoped media resolver used by attachment and
 * provider image parts, viewed-image tool previews, Markdown images and file
 * previews.
 *
 * Resolution order matches what the attachment row always did: a deferred
 * `detailRef` is fetched through the transcript's tool-detail loader; an
 * inline `data:` URL is used as is; a remote `http(s)` URL is handed to the
 * browser (no application credentials are attached); a local path is read
 * through the backend, which owns confinement and authorization —
 * `read_container_file_base64` with a workspace-relative path inside a
 * container, `read_file_base64` for an absolute host path. A `file://` URL is
 * only ever decoded to such a path; it is never navigated to.
 *
 * Inside a transcript message (`pin`), a local file is read through
 * `transcript_media_pin` instead: the backend saves the bytes the first time
 * the message shows them and returns that copy from then on, so overwriting
 * the file does not change what an earlier message shows.
 *
 * Concurrent requests for the same reference on the same node share one
 * read. Decoded bytes that cannot change (inline, remote, pinned) go into the
 * bounded image-preview cache, keyed by node; a live read of a file never
 * does. Every read goes through the command node today (`@/lib/backend`), so
 * the node is the command scope's.
 */
import { bugReportIdFromRuntimeId } from "@orkestrator/protocol/bug-report";
import { coordinatorIdFromRuntimeId } from "@orkestrator/protocol/coordinator";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import {
  imageThumbnailFailure,
  TRANSCRIPT_MEDIA_PIN_COMMAND,
} from "@orkestrator/protocol/transcript-media-pins";
import { backendForScope, type ScopeBackend } from "@/lib/backend/scope-backend";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { appCommandScope } from "@/lib/node-scope-slots";
import { parseLocalFilePathFromUrl } from "@/lib/chat/file-url";
import {
  clearImagePreviewCache,
  clearImagePreviewCacheForNode,
  imagePreviewCacheKey,
  readImagePreviewCache,
  readImagePreviewSnapshot,
  writeImagePreviewCache,
} from "@/lib/chat/image-preview-cache";
import { registerProtectedRichCache } from "@/lib/chat/rich-content-reset";
import type { NativeAgentToolDetails } from "@orkestrator/protocol/native-agent";
import type {
  TranscriptMediaPinRequest,
  TranscriptMediaPinResponse,
  TranscriptMediaPipelineImage,
  TranscriptMediaSnapshot,
} from "@orkestrator/protocol/transcript-media-pins";
import { declaredMime } from "./media-types";

export interface MediaReference {
  path: string;
  fileUrl?: string;
  detailRef?: string;
  containerId?: string;
}

export type ToolDetailLoader = (
  detailRef: string,
  thumbnail?: boolean,
) => Promise<NativeAgentToolDetails>;

export interface ToolDetailCache {
  read: (detailRef: string) => NativeAgentToolDetails | undefined;
  write: (details: NativeAgentToolDetails) => void;
}

export function isRemoteMediaUrl(fileUrl?: string): boolean {
  return typeof fileUrl === "string" && /^https?:\/\//i.test(fileUrl);
}

export function isAbsoluteHostPath(path: string): boolean {
  return path.startsWith("/") || /^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\");
}

/** Workspace-relative path for a container read, or null when it would escape. */
export function getSafeContainerRelativePath(path: string): string | null {
  if (!path || path.includes("\0") || path.includes("\n") || path.includes("\r")) {
    return null;
  }
  if (path.split(/[\\/]+/).some((segment) => segment === "..")) {
    return null;
  }
  if (path.startsWith("~")) {
    return null;
  }
  if (/^[a-z]:[\\/]/i.test(path) || path.startsWith("\\")) {
    return null;
  }
  if (path.startsWith("/workspace/")) {
    const relativePath = path.slice("/workspace/".length);
    if (
      !relativePath ||
      relativePath.startsWith("/") ||
      relativePath.startsWith("\\") ||
      /^[a-z]:[\\/]/i.test(relativePath)
    ) {
      return null;
    }
    return relativePath;
  }
  if (path.startsWith("/")) {
    return null;
  }
  return path;
}

/** Cheap pre-check: whether a reference has any route the resolver could take. */
export function canResolveMedia(reference: MediaReference): boolean {
  const { path, fileUrl, containerId, detailRef } = reference;
  if (fileUrl?.startsWith("data:") || isRemoteMediaUrl(fileUrl)) return true;
  const localFilePath = fileUrl?.startsWith("file://") ? parseLocalFilePathFromUrl(fileUrl) : null;
  if (containerId) return getSafeContainerRelativePath(localFilePath ?? path) !== null;
  return Boolean(detailRef) || Boolean(localFilePath ?? (isAbsoluteHostPath(path) ? path : null));
}

/**
 * The environment file a range-capable media stream would read
 * (`transcript_media_open_stream`), or null when the bytes are inline, remote
 * or only behind a deferred detail reference. Mirrors the resolver's own
 * routes: where it would read the detail reference first, so does this (no
 * stream); a container reference needs a safe workspace-relative path, a host
 * reference an absolute path (a bare display name never names a live file).
 */
export function mediaStreamTarget(
  reference: MediaReference,
): { path: string; containerId?: string } | null {
  const { path, fileUrl, containerId, detailRef } = reference;
  if (fileUrl?.startsWith("data:") || isRemoteMediaUrl(fileUrl)) return null;
  if (detailRef && (!fileUrl || !containerId)) return null;
  const localFilePath = fileUrl?.startsWith("file://") ? parseLocalFilePathFromUrl(fileUrl) : null;
  // Some other scheme, or a file URL that does not decode to a local path.
  if (fileUrl && !localFilePath) return null;
  if (containerId) {
    const relativePath = getSafeContainerRelativePath(localFilePath ?? path);
    return relativePath ? { path: relativePath, containerId } : null;
  }
  const filePath = localFilePath ?? (isAbsoluteHostPath(path) ? path : null);
  return filePath ? { path: filePath } : null;
}

/**
 * The message a transcript image is shown in. With it, a local file is read
 * through `transcript_media_pin`, which saves the bytes on first use so the
 * message keeps showing that version after the file is overwritten.
 */
export interface MediaPinScope {
  environmentId: string;
  logicalSessionKey: string;
  messageId: string;
  /**
   * A pipeline stage's viewed `/tmp/` image (`NativeBasePart.pipelineImageRow`).
   * `path` is the provider's literal file name, used in place of the parsed
   * `file://` URL when the URL is exactly its raw form; the rest is a lookup
   * hint the backend verifies.
   */
  pipelineImage?: TranscriptMediaPipelineImage & { path: string };
}

/** Resolved bytes and, for a local file, where they came from. */
export interface ResolvedMedia {
  url: string;
  /** Absent for originals, including a response from a pre-thumbnail backend. */
  thumbnail?: boolean;
  /** Provenance of a pinned file's bytes. Absent for inline and remote bytes and direct reads. */
  snapshot?: TranscriptMediaSnapshot;
}

/** A resolution plus whether it may be served again without a read. */
interface Resolution extends ResolvedMedia {
  /**
   * Inline and remote bytes, and saved pins. A live read of a file is never
   * cached, or a later look would show the file as it was then rather than as
   * it is now.
   */
  cacheable: boolean;
}

/**
 * Cache identity. Only bytes that cannot change are ever cached (see
 * `Resolution.cacheable`), so a key never has to say which version it holds: a pinned
 * reference names its message, and a deferred detail is pinned by the backend.
 */
export function mediaCacheKey(
  reference: MediaReference,
  pin?: MediaPinScope,
  thumbnail = false,
): string {
  // Separate both in-flight and settled entries, even if the viewer opens
  // while its tile is still being fetched.
  if (thumbnail) return JSON.stringify(["thumbnail", mediaCacheKey(reference, pin)]);
  const key = imagePreviewCacheKey(
    reference.containerId,
    reference.path,
    reference.fileUrl,
    reference.detailRef,
  );
  if (!pin) return key;
  const { pipelineImage } = pin;
  return JSON.stringify(
    pipelineImage
      ? [
          "pipeline-image",
          pin.environmentId,
          pin.logicalSessionKey,
          pin.messageId,
          // Two views of one scratch path in a row are separate pins.
          pipelineImage.messageId,
          pipelineImage.messageIndex,
          pipelineImage.partIndex,
          key,
        ]
      : ["pinned", pin.environmentId, pin.logicalSessionKey, pin.messageId, key],
  );
}

/**
 * Both shapes of one read, so either caller joining it gets the same promise,
 * keyed by `(node, key)`. `current` turns false when a clear supersedes the
 * read: its bytes are then never cached nor returned.
 */
interface InflightRead {
  readonly nodeId: string;
  readonly resolved: Promise<ResolvedMedia>;
  readonly url: Promise<string>;
  current: boolean;
}
const inflight = new Map<string, InflightRead>();
const inflightId = (nodeId: string, key: string) => `${nodeId}\u0000${key}`;

interface ResolveOptions {
  /**
   * The node the media is read from and cached for (the transcript's:
   * `useScopesWithCommandFallback().scope`, plan item 4007). The app's
   * command scope when omitted.
   */
  scope?: NodeScope;
  loadToolDetails?: ToolDetailLoader;
  detailCache?: ToolDetailCache;
  cacheImage?: boolean;
  /** Request only a WebP tile from a pin or image detail. */
  thumbnail?: boolean;
  pin?: MediaPinScope;
}

function cachedMedia(
  nodeId: string,
  key: string,
  reference: MediaReference,
  options: ResolveOptions,
): ResolvedMedia | undefined {
  if (!options.cacheImage) return;
  let url = readImagePreviewCache(key, nodeId);
  const thumbnail = options.thumbnail && Boolean(url);
  if (!url && options.thumbnail) {
    // Legacy servers can send the full image even on a thumbnail request.
    key = mediaCacheKey(reference, options.pin);
    url = readImagePreviewCache(key, nodeId);
  }
  if (!url) return;
  const snapshot = readImagePreviewSnapshot(key, url, nodeId);
  return { url, ...(thumbnail ? { thumbnail } : {}), ...(snapshot ? { snapshot } : {}) };
}

/**
 * Resolve a reference to a URL an <img>/<video> can load: a `data:` URL for
 * local and deferred bytes, or the remote `http(s)` URL itself.
 */
export function resolveMediaUrl(
  reference: MediaReference,
  options: ResolveOptions = {},
): Promise<string> {
  const key = mediaCacheKey(reference, options.pin, options.thumbnail);
  const nodeId = (options.scope ?? appCommandScope()).nodeId;
  const cached = cachedMedia(nodeId, key, reference, options);
  if (cached) return Promise.resolve(cached.url);
  return startRead(nodeId, key, reference, options).url;
}

/** {@link resolveMediaUrl} with the provenance of a local file's bytes. */
export function resolveMedia(
  reference: MediaReference,
  options: ResolveOptions = {},
): Promise<ResolvedMedia> {
  const key = mediaCacheKey(reference, options.pin, options.thumbnail);
  const nodeId = (options.scope ?? appCommandScope()).nodeId;
  const cached = cachedMedia(nodeId, key, reference, options);
  if (cached) return Promise.resolve(cached);
  return startRead(nodeId, key, reference, options).resolved;
}

function startRead(
  nodeId: string,
  key: string,
  reference: MediaReference,
  options: ResolveOptions,
): InflightRead {
  const id = inflightId(nodeId, key);
  const existing = inflight.get(id);
  if (existing) return existing;
  // Assigned below, before the read can settle.
  let read!: InflightRead;
  const request = resolveUncached(reference, {
    ...options,
    asImage: options.cacheImage,
    isCurrent: () => read.current,
  }).then(({ cacheable, ...resolved }): ResolvedMedia => {
    if (!read.current) throw new DOMException("Superseded media read", "AbortError");
    if (options.cacheImage && cacheable && resolved.url.startsWith("data:")) {
      // An older backend can ignore the hint and send the original. Keep
      // that usable by the viewer without another transfer.
      const destination =
        options.thumbnail && !resolved.thumbnail ? mediaCacheKey(reference, options.pin) : key;
      writeImagePreviewCache(destination, resolved.url, resolved.snapshot, nodeId);
    }
    return resolved;
  });
  read = {
    nodeId,
    resolved: request,
    url: request.then((resolved) => resolved.url),
    current: true,
  };
  inflight.set(id, read);
  const cleanup = () => {
    if (inflight.get(id) === read) inflight.delete(id);
  };
  void request.then(cleanup, cleanup);
  // Callers hold one of the two; neither rejection may go unhandled.
  void read.url.catch(() => undefined);
  return read;
}

type UncachedOptions = Omit<ResolveOptions, "cacheImage"> & {
  asImage?: boolean;
  isCurrent: () => boolean;
};

/** Backoff before each retry of a thumbnail the node was too busy to make. */
let thumbnailBusyRetryDelaysMs: readonly number[] = [250, 1_000, 3_000];

/** Shorten the busy-node backoff (tests). Returns the previous delays. */
export function setThumbnailBusyRetryDelaysForTesting(
  delays: readonly number[],
): readonly number[] {
  const previous = thumbnailBusyRetryDelaysMs;
  thumbnailBusyRetryDelaysMs = delays;
  return previous;
}

/**
 * A thumbnail read, with the node's failure kinds handled: a busy node is
 * asked again after a backoff, a raster the resizer could not convert is read
 * as its original (the browser may still decode it), and a size-limit,
 * unsupported or read failure is reported unchanged.
 */
async function resolveUncached(
  reference: MediaReference,
  options: UncachedOptions,
): Promise<Resolution> {
  if (!options.thumbnail) return resolveOnce(reference, options);
  for (let attempt = 0; ; attempt++) {
    try {
      return await resolveOnce(reference, options);
    } catch (error) {
      const failure = imageThumbnailFailure(error);
      const delay = thumbnailBusyRetryDelaysMs[attempt];
      if (failure === "busy" && delay !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (!options.isCurrent()) throw new DOMException("Superseded media read", "AbortError");
        continue;
      }
      if (failure === "unavailable")
        return resolveOnce(reference, { ...options, thumbnail: false });
      throw error;
    }
  }
}

async function resolveOnce(
  { path, fileUrl, detailRef, containerId }: MediaReference,
  options: UncachedOptions,
): Promise<Resolution> {
  const node = backendForScope(options.scope ?? appCommandScope());
  // No path and no inline copy on the part: the bytes live behind the
  // deferred detail reference. Fetch them before choosing a source.
  let resolvedFileUrl = fileUrl;
  let snapshot: TranscriptMediaSnapshot | undefined;
  if (
    detailRef &&
    options.loadToolDetails &&
    (!resolvedFileUrl ||
      (!containerId && !resolvedFileUrl.startsWith("data:") && !isRemoteMediaUrl(resolvedFileUrl)))
  ) {
    let details = options.detailCache?.read(detailRef);
    if (!details) {
      details = options.thumbnail
        ? await options.loadToolDetails(detailRef, true)
        : await options.loadToolDetails(detailRef);
      if (!options.isCurrent()) throw new DOMException("Superseded media read", "AbortError");
      // A live copy of a file must be read again next time.
      if (!details.thumbnail && details.fileSnapshot?.status !== "live")
        options.detailCache?.write(details);
    }
    if (details.thumbnail) {
      if (!options.thumbnail || !details.fileDataUrl?.startsWith("data:image/webp;base64,"))
        throw new Error("Invalid thumbnail response");
      return {
        url: details.fileDataUrl,
        thumbnail: true,
        snapshot: details.fileSnapshot,
        cacheable: details.fileSnapshot?.status !== "live",
      };
    }
    resolvedFileUrl = details.fileDataUrl;
    snapshot = details.fileSnapshot;
  }

  if (resolvedFileUrl?.startsWith("data:")) {
    const cacheable = snapshot?.status !== "live";
    return snapshot
      ? { url: resolvedFileUrl, snapshot, cacheable }
      : { url: resolvedFileUrl, cacheable };
  }
  if (isRemoteMediaUrl(resolvedFileUrl)) return { url: resolvedFileUrl!, cacheable: true };

  const localFilePath = resolvedFileUrl?.startsWith("file://")
    ? parseLocalFilePathFromUrl(resolvedFileUrl)
    : null;

  if (containerId) {
    const containerPath = localFilePath ?? path;
    const relativePath = getSafeContainerRelativePath(containerPath);
    if (!relativePath) throw new Error("Unsafe container media path");
    const mime = mimeFor(containerPath, options.asImage);
    const pinned = await readPinned(
      node,
      options.pin,
      { path: relativePath, containerId },
      mime,
      options.thumbnail,
    );
    if (pinned) return pinned;
    const base64 = await node.readContainerFileBase64(containerId, relativePath);
    return directMediaResolution(mime, base64);
  }

  // A provider interpolates its raw path into `file://`, so a literal `#`,
  // `?` or `%` in a scratch file name does not survive URL parsing. The
  // backend compares the literal name with the stored row exactly.
  const literalPipelinePath =
    options.pin?.pipelineImage && resolvedFileUrl === `file://${options.pin.pipelineImage.path}`
      ? options.pin.pipelineImage.path
      : null;
  const filePath = literalPipelinePath ?? localFilePath ?? (isAbsoluteHostPath(path) ? path : null);
  if (!filePath) throw new Error("No readable local media path available");
  const mime = mimeFor(filePath, options.asImage);
  const pinned = await readPinned(node, options.pin, { path: filePath }, mime, options.thumbnail);
  if (pinned) return pinned;
  const base64 = await node.readFileBase64(filePath);
  return directMediaResolution(mime, base64);
}

function directMediaResolution(mime: string, base64: unknown): Resolution {
  if (typeof base64 !== "string") throw new Error("Invalid file media response");
  return { url: `data:${mime};base64,${base64}`, cacheable: false };
}

/**
 * The message's saved copy of a file (saving it now on first use), or null
 * when there is no message to pin to or the pin cannot be read. A failed pin
 * falls back to a direct read, which reports the reader's own error (outside
 * the workspace, denied, too large) exactly as before, and keeps working
 * against a backend that predates pins.
 */
async function readPinned(
  node: Pick<ScopeBackend, "pinTranscriptMedia">,
  pin: MediaPinScope | undefined,
  file: { path: string; containerId?: string },
  mime: string,
  thumbnail?: boolean,
): Promise<Resolution | null> {
  if (!pin) return null;
  let response: TranscriptMediaPinResponse;
  try {
    const request: TranscriptMediaPinRequest = {
      environmentId: pin.environmentId,
      logicalSessionKey: pin.logicalSessionKey,
      messageId: pin.messageId,
      ...file,
      ...(thumbnail ? { thumbnail } : {}),
      // Only a host read can use the pipeline fallback; the literal path
      // already went into `file`.
      ...(pin.pipelineImage && !file.containerId
        ? {
            pipelineImage: {
              messageId: pin.pipelineImage.messageId,
              messageIndex: pin.pipelineImage.messageIndex,
              partIndex: pin.pipelineImage.partIndex,
            },
          }
        : {}),
    };
    response = await node.pinTranscriptMedia(request);
  } catch (error) {
    // A failed pin is not a reason to read the file directly: report it, and
    // let `resolveUncached` decide what a thumbnail failure allows. Detached
    // bug reports have no environment row, and older nodes may lack pins.
    // A coordinator conversation has no environment row either: the node
    // pins only its staged attachments (a node predating that pins none), so
    // any other refusal falls back to the confined direct read. A resize
    // failure still goes to `resolveUncached`, so a busy or oversized tile is
    // never answered with the full file.
    if (
      thumbnail &&
      !bugReportIdFromRuntimeId(pin.environmentId) &&
      !(coordinatorIdFromRuntimeId(pin.environmentId) && !imageThumbnailFailure(error)) &&
      incompatibility(error, TRANSCRIPT_MEDIA_PIN_COMMAND)?.code !== "unknown-command"
    )
      throw error;
    return null;
  }
  if (response.thumbnail && !thumbnail) throw new Error("Expected the original image");
  const snapshot: TranscriptMediaSnapshot = {
    status: response.status,
    capturedAt: response.capturedAt,
    ...(response.fileModifiedAt ? { fileModifiedAt: response.fileModifiedAt } : {}),
    ...(response.reason ? { reason: response.reason } : {}),
  };
  return {
    url: `data:${response.thumbnail ? "image/webp" : mime};base64,${response.dataBase64}`,
    ...(response.thumbnail ? { thumbnail: true } : {}),
    snapshot,
    cacheable: response.status === "pinned",
  };
}

/**
 * An image part with an unrecognised extension is still served as an image.
 * `declaredMime` reads a local path literally, so `photo.webp?v=2` has no
 * known extension; for an image part, the name before a query or fragment
 * is the better guess before falling back to PNG.
 */
function mimeFor(path: string, asImage: boolean | undefined): string {
  const mime = declaredMime(path);
  if (!asImage || mime.startsWith("image/")) return mime;
  const unsuffixed = declaredMime(path.split(/[?#]/, 1)[0] ?? "");
  return unsuffixed.startsWith("image/") ? unsuffixed : "image/png";
}

/** Supersede the in-flight reads `matches` selects (all of them by default). */
function supersedeReads(matches: (read: InflightRead) => boolean = () => true): void {
  for (const [id, read] of Array.from(inflight)) {
    if (!matches(read)) continue;
    read.current = false;
    inflight.delete(id);
  }
}

/** Drop in-flight bookkeeping (tests). */
export function clearMediaResolverInflight(): void {
  supersedeReads();
}

// Resolved media (data: URLs of environment files) is protected content.
registerProtectedRichCache("media", {
  clearAll: () => {
    supersedeReads();
    clearImagePreviewCache();
  },
  clearBackend: (nodeId) => {
    supersedeReads((read) => read.nodeId === nodeId);
    clearImagePreviewCacheForNode(nodeId);
  },
});
