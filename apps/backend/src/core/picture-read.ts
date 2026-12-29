/**
 * Turns the bytes of a file into a picture a conversation can show, or refuses
 * them (docs/architecture/coordinator.md, "Showing pictures").
 *
 * What a file is comes from its content, never its name: its signature has to
 * be a PNG, JPEG, GIF or WebP, and the decoder has to read it to the end. A
 * refusal says what was wrong with the file as a picture and nothing about
 * what it holds.
 */
import { FRONTEND_RENDER_POLICY } from "@orkestrator/protocol/rich-content-policy";
import { detectedMimeTypeForImageData } from "./prompt-attachments.js";

const MIB = 1024 * 1024;

/** The largest file that is read at all, to be reduced. */
export const MAX_PICTURE_SOURCE_BYTES = 40 * MIB;
/**
 * The largest picture that is kept as it is. A screenshot fits; the transcript
 * reader stops at 10 MiB, and one answer between machines has to hold it.
 */
export const MAX_SHOWN_PICTURE_BYTES = 5 * MIB;
/** The most pixels the conversation's previews decode. */
export const MAX_SHOWN_PICTURE_PIXELS = FRONTEND_RENDER_POLICY.imageDecodeMaxPixels;
/**
 * The most pixels decoded here to make a smaller copy. It holds a 108-megapixel
 * phone photo. The file size bounds nothing here: a few KiB can hold any number
 * of pixels, and a format that cannot be streamed is held whole. An interlaced
 * PNG of this size took the process to about 820 MiB (measured 2026-12-29).
 */
export const MAX_SOURCE_PICTURE_PIXELS = 120_000_000;
/** WebP's limit is 16,383 pixels a side. */
const MAX_REDUCED_SIDE = 16_000;
const REDUCTIONS = [
  { pixels: 8_000_000, quality: 85 },
  { pixels: 4_000_000, quality: 78 },
  { pixels: 2_000_000, quality: 70 },
] as const;

const EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
} as const;
export type PictureMediaType = keyof typeof EXTENSIONS;

export interface ShownPicture {
  bytes: Buffer;
  mediaType: PictureMediaType;
  width: number;
  height: number;
  /** Said to the coordinator when this is not the file as it was. */
  note?: string;
}

/** A refusal whose message is safe to show: it never says what a file holds. */
export class PictureRefusedError extends Error {}

export const NOT_A_PICTURE = "This is not a PNG, JPEG, GIF or WebP picture that can be read.";

export function pictureExtension(mediaType: PictureMediaType): string {
  return EXTENSIONS[mediaType];
}

export function pictureMediaType(bytes: Buffer): PictureMediaType | null {
  const mediaType = detectedMimeTypeForImageData(bytes.subarray(0, 18).toString("base64"));
  return mediaType && mediaType in EXTENSIONS ? (mediaType as PictureMediaType) : null;
}

export function formatPictureBytes(bytes: number): string {
  return bytes >= MIB
    ? `${(bytes / MIB).toFixed(1)} MiB`
    : `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}

export function pictureSourceTooLarge(): PictureRefusedError {
  return new PictureRefusedError(
    `The file is larger than ${formatPictureBytes(MAX_PICTURE_SOURCE_BYTES)}; save a smaller copy.`,
  );
}

// Reading and decoding hold a whole file and its pixels, so only a few happen
// at once on one machine and a bounded number wait.
const MAX_ACTIVE = 2;
const MAX_WAITERS = 32;
const waiting: Array<() => void> = [];
let active = 0;

/** Runs `work` (a file read and its decode) in one of the bounded slots. */
export async function withPictureSlot<T>(work: () => Promise<T>): Promise<T> {
  if (active < MAX_ACTIVE) active++;
  else if (waiting.length >= MAX_WAITERS) {
    throw new PictureRefusedError("Too many pictures are being read at once; try again shortly.");
  } else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await work();
  } finally {
    // The slot passes straight to the next waiter.
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

/** Reductions run one after another: each may hold the pixels of a very large picture. */
let reducing: Promise<unknown> = Promise.resolve();

function oneReduction<T>(work: () => Promise<T>): Promise<T> {
  const run = reducing.then(work);
  reducing = run.catch(() => undefined);
  return run;
}

/** Checks a file's bytes and makes a smaller copy when it is over the limits. */
export async function preparePicture(bytes: Buffer): Promise<ShownPicture> {
  if (bytes.byteLength > MAX_PICTURE_SOURCE_BYTES) throw pictureSourceTooLarge();
  const mediaType = pictureMediaType(bytes);
  if (!mediaType) throw new PictureRefusedError(NOT_A_PICTURE);
  const { default: sharp } = await import("sharp");
  const open = () => sharp(bytes, { limitInputPixels: MAX_SOURCE_PICTURE_PIXELS, failOn: "error" });
  try {
    const metadata = await open().metadata();
    const turned = (metadata.orientation ?? 1) >= 5;
    const width = turned ? metadata.height : metadata.width;
    const height = turned ? metadata.width : metadata.height;
    const pixels = width * height;
    if (bytes.byteLength <= MAX_SHOWN_PICTURE_BYTES && pixels <= MAX_SHOWN_PICTURE_PIXELS) {
      // The header alone proves little: decode it all, keeping almost nothing.
      await open().resize({ width: 32, height: 32, fit: "inside" }).raw().toBuffer();
      return { bytes, mediaType, width, height };
    }
    for (const step of REDUCTIONS) {
      const scale = Math.min(
        1,
        Math.sqrt(step.pixels / pixels),
        MAX_REDUCED_SIDE / Math.max(width, height),
      );
      const { data, info } = await oneReduction(() =>
        open()
          .autoOrient()
          .resize({
            width: Math.max(1, Math.floor(width * scale)),
            height: Math.max(1, Math.floor(height * scale)),
            fit: "fill",
          })
          .webp({ quality: step.quality })
          .toBuffer({ resolveWithObject: true }),
      );
      if (data.byteLength > MAX_SHOWN_PICTURE_BYTES) continue;
      return {
        bytes: data,
        mediaType: "image/webp",
        width: info.width,
        height: info.height,
        note:
          `Reduced to fit the size limit: from ${width} × ${height} (${formatPictureBytes(bytes.byteLength)}) ` +
          `to ${info.width} × ${info.height} (${formatPictureBytes(data.byteLength)}).` +
          ((metadata.pages ?? 1) > 1 ? " Only the first frame of the animation is shown." : ""),
      };
    }
  } catch (error) {
    // The decoder's own message can name details of the file.
    if (error instanceof Error && /pixel limit/i.test(error.message))
      throw new PictureRefusedError(
        `The picture has more than ${MAX_SOURCE_PICTURE_PIXELS / 1_000_000} megapixels, too many to be reduced; save a smaller copy.`,
      );
    throw new PictureRefusedError(NOT_A_PICTURE);
  }
  throw new PictureRefusedError(
    `The picture stays over ${formatPictureBytes(MAX_SHOWN_PICTURE_BYTES)} when reduced; save a smaller copy.`,
  );
}
