import { FRONTEND_RENDER_POLICY } from "@orkestrator/protocol/rich-content-policy";
import { sniffServedMediaMime } from "./media-stream-sniff.js";

// Two decodes at once across environments. Bound both retained input and
// waiters when a transcript full of screenshots mounts in several windows.
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_WAITERS = 32;
const waiting: Array<() => void> = [];
let pendingBytes = 0;
let active = 0;

/** First frame, at twice the transcript tile's 288 × 384 CSS pixel box. */
export async function imageThumbnail(bytes: Uint8Array): Promise<Buffer> {
  // Never hand a path, vector document or an arbitrary file to the decoder.
  if (!sniffServedMediaMime(bytes)?.startsWith("image/")) {
    throw new Error("Unsupported thumbnail source");
  }
  if (waiting.length >= MAX_WAITERS || pendingBytes + bytes.byteLength > MAX_PENDING_BYTES) {
    throw new Error("Image thumbnail capacity exceeded");
  }
  pendingBytes += bytes.byteLength;
  if (active < 2) active++;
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
  } catch {
    throw new Error("Image thumbnail unavailable");
  } finally {
    pendingBytes -= bytes.byteLength;
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
