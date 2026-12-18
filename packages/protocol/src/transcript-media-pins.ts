/**
 * Transcript media pins: the bytes of a local image as it was when a
 * transcript message first showed it.
 *
 * A transcript names local images by path, and agents overwrite files. Without
 * a pin, an earlier message would show whatever the file holds now, and a
 * renderer cache keyed by path would keep showing whatever it read first. A
 * pin belongs to one message's reference to one file, so two messages that
 * name the same file keep their own versions. The first read wins; later reads
 * of the same pin return the saved bytes and never touch the file again.
 *
 * Pins are created on first display, not when the agent wrote the file. A
 * workspace image first displayed after an overwrite is pinned to the
 * newer bytes. A temporary pipeline image changed after the recorded view
 * is refused instead. `fileModifiedAt` lets the renderer show provenance.
 */

export const TRANSCRIPT_MEDIA_PIN_COMMAND = "transcript_media_pin";

/**
 * Where a pipeline stage's stored provider row reported viewing an image:
 * the row's own id and index in the stage transcript, and the image part's
 * index in that row, all before display splitting.
 */
export interface TranscriptMediaPipelineImage {
  messageId: string;
  messageIndex: number;
  partIndex: number;
}

/** One message's reference to one image file. */
export interface TranscriptMediaPinRequest {
  environmentId: string;
  logicalSessionKey: string;
  /** The source message that names the file (not a coalesced display row). */
  messageId: string;
  /** Absolute host path, or with `containerId` a `/workspace` path. */
  path: string;
  /**
   * Untrusted lookup hint for a local pipeline image read under `/tmp/`. The
   * backend verifies the stored row and part and uses it only when the normal
   * reader refuses the path as outside its roots.
   */
  pipelineImage?: TranscriptMediaPipelineImage;
  /** Return a WebP thumbnail of the same pin. Omit to fetch the original. */
  thumbnail?: boolean;
  /** Must name the environment's own container when given. */
  containerId?: string;
}

/**
 * Why the bytes returned are the file as it is now rather than a saved copy:
 * the environment's pin storage is full, or a saved copy is missing.
 */
export type TranscriptMediaLiveReason = "quota" | "missing";

/** Provenance of image bytes a transcript shows. */
export interface TranscriptMediaSnapshot {
  /**
   * `pinned`: the bytes saved when this message first showed the file.
   * `live`: the file as it is now; no copy could be kept.
   */
  status: "pinned" | "live";
  /** When the bytes were read (first display for a pin). */
  capturedAt: string;
  /** The file's modification time when it was read, when the reader knows it. */
  fileModifiedAt?: string;
  reason?: TranscriptMediaLiveReason;
}

export interface TranscriptMediaPinResponse extends TranscriptMediaSnapshot {
  /** Present only for a resized response. Older servers return the original. */
  thumbnail?: boolean;
  /** SHA-256 of the bytes returned. */
  sha256: string;
  byteLength: number;
  dataBase64: string;
}

/**
 * Why a node could not make a thumbnail. The text crosses the command
 * boundary inside an error message, so the renderer matches on it.
 */
export const IMAGE_THUMBNAIL_FAILURES = {
  /** The node's resize queue is full. Retry shortly; nothing is wrong with the image. */
  busy: "Image thumbnail capacity exceeded",
  /** The image declares more pixels than the decode ceiling. */
  tooLarge: "Image exceeds the preview decode limit",
  /** The bytes are not a raster image the decoder may read. Fail closed. */
  unsupported: "Unsupported thumbnail source",
  /** The decoder could not resize it. The browser may still display the original. */
  unavailable: "Image thumbnail unavailable",
} as const;

export type ImageThumbnailFailure = keyof typeof IMAGE_THUMBNAIL_FAILURES;

/** Which thumbnail failure an error reports, or null when it is another error. */
export function imageThumbnailFailure(error: unknown): ImageThumbnailFailure | null {
  const message =
    typeof error === "string"
      ? error
      : error && typeof error === "object" && "message" in error
        ? String((error as { message: unknown }).message)
        : "";
  for (const kind of Object.keys(IMAGE_THUMBNAIL_FAILURES) as ImageThumbnailFailure[]) {
    if (message.includes(IMAGE_THUMBNAIL_FAILURES[kind])) return kind;
  }
  return null;
}
