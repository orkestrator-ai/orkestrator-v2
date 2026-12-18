import { FRONTEND_RENDER_POLICY } from "@orkestrator/protocol/rich-content-policy";
import { IMAGE_THUMBNAIL_FAILURES } from "@orkestrator/protocol/transcript-media-pins";
import { sniffServedMediaMime } from "./media-stream-sniff.js";

// Two decodes at once across environments. Bound both retained input and
// waiters when a transcript full of screenshots mounts in several windows.
// Overflow is refused with the retryable `busy` failure rather than queued
// without bound; the renderer backs off and asks again.
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_WAITERS = 32;
const MAX_ACTIVE = 2;
const waiting: Array<() => void> = [];
let pendingBytes = 0;
let active = 0;

/** Raster formats the bundled decoder reads. BMP sniffs as an image but libvips cannot load it. */
const THUMBNAIL_FORMATS = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

/**
 * Whether these bytes are a raster image the resizer reads. A vector document,
 * an icon or anything else is returned as its original by callers that may do
 * so, and refused by those that may not.
 */
export function isThumbnailSource(bytes: Uint8Array): boolean {
  const mime = sniffServedMediaMime(bytes);
  return mime !== null && THUMBNAIL_FORMATS.has(mime);
}

/** Limiter occupancy, for tests and diagnostics. */
export function imageThumbnailLoad(): { active: number; waiting: number; pendingBytes: number } {
  return { active, waiting: waiting.length, pendingBytes };
}

/**
 * First frame, at twice the transcript tile's 288 × 384 CSS pixel box.
 *
 * Failures carry one of {@link IMAGE_THUMBNAIL_FAILURES}: `busy` (retry),
 * `tooLarge` (above the decode ceiling), `unsupported` (never decoded) or
 * `unavailable` (the decoder refused it; the original may still display).
 */
export async function imageThumbnail(bytes: Uint8Array): Promise<Buffer> {
  // Never hand a path, vector document or an arbitrary file to the decoder.
  if (!sniffServedMediaMime(bytes)?.startsWith("image/")) {
    throw new Error(IMAGE_THUMBNAIL_FAILURES.unsupported);
  }
  // A single input above the whole budget would never fit: not retryable.
  if (bytes.byteLength > MAX_PENDING_BYTES) throw new Error(IMAGE_THUMBNAIL_FAILURES.unavailable);
  if (waiting.length >= MAX_WAITERS || pendingBytes + bytes.byteLength > MAX_PENDING_BYTES) {
    throw new Error(IMAGE_THUMBNAIL_FAILURES.busy);
  }
  pendingBytes += bytes.byteLength;
  if (active < MAX_ACTIVE) active++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    const { default: sharp } = await import("sharp");
    return await sharp(bytes, {
      limitInputPixels: FRONTEND_RENDER_POLICY.imageDecodeMaxPixels,
      failOn: "error",
    })
      .autoOrient()
      .resize({ width: 576, height: 768, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    throw new Error(
      /pixel limit/i.test(message)
        ? IMAGE_THUMBNAIL_FAILURES.tooLarge
        : IMAGE_THUMBNAIL_FAILURES.unavailable,
    );
  } finally {
    pendingBytes -= bytes.byteLength;
    // Hand the slot straight to the next waiter, so `active` never dips
    // while someone is queued.
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
