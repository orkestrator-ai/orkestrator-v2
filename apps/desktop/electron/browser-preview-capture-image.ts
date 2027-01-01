/**
 * Native image handling for captures: bounded PNG encoding, opaque masks
 * painted into the pixels, and region crops. Coordinates are CSS pixels of
 * the viewport unless stated otherwise.
 */
import type { BrowserPreviewCaptureMask } from "@orkestrator/protocol/browser-preview";
import type { WebAnnotationRect } from "@orkestrator/protocol/web-annotations";
import {
  compareWebAnnotationRasters,
  WEB_ANNOTATION_DIFF_LIMITS,
} from "@orkestrator/protocol/web-annotations-diff";
import {
  CaptureFailure,
  type CaptureImageLike,
  type CaptureNativeImageApi,
} from "./browser-preview-capture-page.js";

const MAX_SCREENSHOT_DIMENSION = 2_000;
const MAX_SCREENSHOT_BYTES = 8 * 1024 * 1024;

/** Captures retain their native scale; getSize() is in DIPs, not bitmap pixels. */
export function captureImageRepresentation(image: CaptureImageLike): {
  width: number;
  height: number;
  scaleFactor: number;
} {
  const scales = image.getScaleFactors?.() ?? [1];
  const validScales = scales.filter((scale) => Number.isFinite(scale) && scale > 0);
  const scaleFactor = validScales.length > 0 ? Math.max(...validScales) : 1;
  const size = image.getSize(scaleFactor);
  return {
    width: Math.round(size.width * scaleFactor),
    height: Math.round(size.height * scaleFactor),
    scaleFactor,
  };
}

/** Longest side ≤ 2000 px and ≤ 8 MiB; shrinks further only when the PNG is too large. */
export function boundedScreenshotPng(image: CaptureImageLike): Buffer {
  const originalSize = captureImageRepresentation(image);
  const longestSide = Math.max(originalSize.width, originalSize.height);
  const initialScale = Math.min(1, MAX_SCREENSHOT_DIMENSION / longestSide);
  let width = Math.max(1, Math.round(originalSize.width * initialScale));
  let height = Math.max(1, Math.round(originalSize.height * initialScale));
  let candidate = initialScale < 1 ? image.resize({ width, height, quality: "best" }) : image;
  let scaleFactor = initialScale < 1 ? 1 : originalSize.scaleFactor;

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const png = candidate.toPNG({ scaleFactor });
    if (png.length === 0) throw new Error("The browser frame did not return a PNG image");
    if (png.length <= MAX_SCREENSHOT_BYTES) return png;
    if (width === 1 && height === 1) break;
    const byteScale = Math.sqrt(MAX_SCREENSHOT_BYTES / png.length) * 0.92;
    const scale = Math.min(0.85, Math.max(0.1, byteScale));
    const nextWidth = Math.max(1, Math.floor(width * scale));
    const nextHeight = Math.max(1, Math.floor(height * scale));
    width = nextWidth === width && width > 1 ? width - 1 : nextWidth;
    height = nextHeight === height && height > 1 ? height - 1 : nextHeight;
    candidate = image.resize({ width, height, quality: "best" });
    scaleFactor = 1;
  }
  throw new CaptureFailure("too-large");
}

const MASK_PIXEL = Buffer.from([0x28, 0x23, 0x1f, 0xff]);

/** Paint opaque boxes over sensitive rectangles in the native pixels (alpha is last in BGRA and RGBA). */
export function maskCaptureImage(
  image: CaptureImageLike,
  rects: WebAnnotationRect[],
  viewport: { width: number; height: number },
  api: CaptureNativeImageApi | undefined,
): { image: CaptureImageLike; masked: boolean } {
  if (rects.length === 0 || !api || typeof image.toBitmap !== "function")
    return { image, masked: false };
  try {
    const { width, height, scaleFactor } = captureImageRepresentation(image);
    // Select the same representation for dimensions and pixels. Electron 44
    // retains the capture scale, while toBitmap defaults to the 1x representation.
    // toBitmap normalizes colours to sRGB; the rebuilt opaque mask stays sRGB.
    const bitmap = Buffer.from(image.toBitmap({ scaleFactor }));
    if (bitmap.length !== width * height * 4 || viewport.width <= 0 || viewport.height <= 0) {
      return { image, masked: false };
    }
    const scaleX = width / viewport.width;
    const scaleY = height / viewport.height;
    for (const rect of rects) {
      const x0 = Math.max(0, Math.floor(rect.x * scaleX));
      const y0 = Math.max(0, Math.floor(rect.y * scaleY));
      const x1 = Math.min(width, Math.ceil((rect.x + rect.width) * scaleX));
      const y1 = Math.min(height, Math.ceil((rect.y + rect.height) * scaleY));
      if (x1 <= x0 || y1 <= y0) continue;
      for (let y = y0; y < y1; y += 1) {
        bitmap.fill(MASK_PIXEL, (y * width + x0) * 4, (y * width + x1) * 4);
      }
    }
    return { image: api.createFromBitmap(bitmap, { width, height }), masked: true };
  } catch {
    return { image, masked: false };
  }
}

/** The inspector's 2 px border while the user is choosing, then once they have chosen. */
export const CHOOSING_BORDER_RGB = [0x26, 0x84, 0xff] as const;
export const SELECTED_BORDER_RGB = [0xf5, 0x9e, 0x0b] as const;
/** Small enough that neither colour matches the other with red and blue swapped. */
const BORDER_TOLERANCE = 12;
const BORDER_SAMPLES_PER_SIDE = 9;

/**
 * Whether the pixels are older than the selection: the target's border still has
 * the colour it had while the user was choosing, and none of it the selected one.
 * False when neither shows (no bitmap, the target is off screen, or a page dialog
 * covers it), because that says nothing about the frame's age.
 */
export function showsFrameBeforeSelection(
  image: CaptureImageLike,
  rect: WebAnnotationRect | null,
  viewport: { width: number; height: number },
): boolean {
  if (!rect || viewport.width <= 0 || viewport.height <= 0) return false;
  if (typeof image.toBitmap !== "function") return false;
  const { width, height, scaleFactor } = captureImageRepresentation(image);
  const bitmap = image.toBitmap({ scaleFactor });
  if (bitmap.length !== width * height * 4) return false;
  const scaleX = width / viewport.width;
  const scaleY = height / viewport.height;
  const left = Math.floor((rect.x + 0.5) * scaleX);
  const right = Math.floor((rect.x + rect.width - 0.5) * scaleX);
  const top = Math.floor((rect.y + 0.5) * scaleY);
  const bottom = Math.floor((rect.y + rect.height - 0.5) * scaleY);
  let sampled = 0;
  let choosing = 0;
  let selected = 0;
  /** Reads across the border, which may sit a pixel either side of where it was measured. */
  const sample = (x: number, y: number, stepX: number, stepY: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    sampled += 1;
    let sawChoosing = false;
    let sawSelected = false;
    for (const step of [-1, 0, 1]) {
      const px = x + step * stepX;
      const py = y + step * stepY;
      if (px < 0 || py < 0 || px >= width || py >= height) continue;
      const offset = (py * width + px) * 4;
      sawChoosing ||= hasColour(bitmap, offset, CHOOSING_BORDER_RGB);
      sawSelected ||= hasColour(bitmap, offset, SELECTED_BORDER_RGB);
    }
    if (sawChoosing) choosing += 1;
    if (sawSelected) selected += 1;
  };
  for (let index = 1; index <= BORDER_SAMPLES_PER_SIDE; index += 1) {
    const along = index / (BORDER_SAMPLES_PER_SIDE + 1);
    const x = Math.floor((rect.x + rect.width * along) * scaleX);
    const y = Math.floor((rect.y + rect.height * along) * scaleY);
    sample(x, top, 0, 1);
    sample(x, bottom, 0, 1);
    sample(left, y, 1, 0);
    sample(right, y, 1, 0);
  }
  // A region's border is dashed while it is drawn, so only part of it shows.
  return selected === 0 && sampled > 0 && choosing >= sampled / 4;
}

/** Whether a pixel is `rgb`, in either byte order `toBitmap` uses (BGRA or RGBA). */
function hasColour(bitmap: Buffer, offset: number, rgb: readonly [number, number, number]) {
  const near = (value: number, expected: number) => Math.abs(value - expected) <= BORDER_TOLERANCE;
  const [red, green, blue] = rgb;
  const first = bitmap[offset]!;
  const third = bitmap[offset + 2]!;
  return (
    near(bitmap[offset + 1]!, green) &&
    ((near(first, red) && near(third, blue)) || (near(first, blue) && near(third, red)))
  );
}

export function clampRect(
  rect: WebAnnotationRect,
  width: number,
  height: number,
): WebAnnotationRect {
  const x = Math.min(Math.max(0, rect.x), width);
  const y = Math.min(Math.max(0, rect.y), height);
  return {
    x,
    y,
    width: Math.max(0, Math.min(width - x, rect.width)),
    height: Math.max(0, Math.min(height - y, rect.height)),
  };
}

/** Viewport rectangle → document coordinates (CSS pixels) for a stored mask. */
export function documentMask(
  rect: WebAnnotationRect,
  scroll: { x: number; y: number },
  source: BrowserPreviewCaptureMask["source"],
): BrowserPreviewCaptureMask {
  return {
    source,
    rect: { x: rect.x + scroll.x, y: rect.y + scroll.y, width: rect.width, height: rect.height },
  };
}

/**
 * Document-space masks → viewport rectangles at the current scroll, keeping
 * only those that intersect the viewport (bounded).
 */
export function masksInViewport(
  masks: readonly BrowserPreviewCaptureMask[],
  scroll: { x: number; y: number },
  viewport: { width: number; height: number },
  limit = 64,
): Array<{ mask: BrowserPreviewCaptureMask; rect: WebAnnotationRect }> {
  const visible: Array<{ mask: BrowserPreviewCaptureMask; rect: WebAnnotationRect }> = [];
  for (const mask of masks.slice(0, limit)) {
    const rect = {
      x: mask.rect.x - scroll.x,
      y: mask.rect.y - scroll.y,
      width: mask.rect.width,
      height: mask.rect.height,
    };
    if (
      rect.width <= 0 ||
      rect.height <= 0 ||
      rect.x + rect.width <= 0 ||
      rect.y + rect.height <= 0 ||
      rect.x >= viewport.width ||
      rect.y >= viewport.height
    ) {
      continue;
    }
    visible.push({ mask, rect });
  }
  return visible;
}

/**
 * Crop a spooled PNG to `rect` (pixels of that image). Null when the native
 * image API cannot decode or crop, or the rectangle is empty.
 */
export function cropPng(
  png: Buffer,
  rect: WebAnnotationRect,
  api: CaptureNativeImageApi | undefined,
): { png: Buffer; width: number; height: number } | null {
  if (!api?.createFromBuffer) return null;
  try {
    const source = api.createFromBuffer(png);
    if (typeof source.crop !== "function") return null;
    const size = source.getSize();
    const bounded = clampRect(
      {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      size.width,
      size.height,
    );
    if (bounded.width < 1 || bounded.height < 1) return null;
    const cropped = source.crop(bounded);
    const croppedSize = cropped.getSize();
    const croppedPng = cropped.toPNG();
    if (croppedPng.length === 0) return null;
    return { png: croppedPng, width: croppedSize.width, height: croppedSize.height };
  } catch {
    return null;
  }
}

/** Longest side the unstable-region comparison runs at (the stored image ceiling). */
const UNSTABLE_COMPARE_DIMENSION = MAX_SCREENSHOT_DIMENSION;
/** The comparison runs in main; a page this large would rather go without a mask. */
const UNSTABLE_COMPARE_BUDGET_MS = 1_000;

// toBitmap returns an independent snapshot. The synchronous comparison only
// reads it, unlike maskCaptureImage which paints into its own writable copy.
function comparableBitmap(
  image: CaptureImageLike,
  size: { width: number; height: number },
): Buffer | null {
  if (typeof image.toBitmap !== "function") return null;
  const native = captureImageRepresentation(image);
  if (native.width === size.width && native.height === size.height) {
    return image.toBitmap({ scaleFactor: native.scaleFactor });
  }
  const resized = image.resize({ width: size.width, height: size.height, quality: "good" });
  if (typeof resized.toBitmap !== "function") return null;
  return resized.toBitmap({ scaleFactor: 1 });
}

/**
 * The unstable-region mask (to-do 0047 (retired) task 2): regions, in document CSS pixels,
 * that differ between two samples of the same page taken a moment apart with
 * nothing else happening. Any movement counts (one changed pixel marks its
 * cell), so the mask errs towards leaving more out of a later diff. More
 * regions than the limit collapse into their bounding box rather than drop
 * any. Null when the samples cannot be compared (no bitmap access, different
 * sizes, or too slow), which means "no mask", never "nothing moved".
 */
export function unstableRegionsBetween(
  first: CaptureImageLike,
  second: CaptureImageLike,
  viewport: { width: number; height: number },
  scroll: { x: number; y: number },
  now: () => number = Date.now,
): WebAnnotationRect[] | null {
  if (viewport.width <= 0 || viewport.height <= 0) return null;
  try {
    const a = captureImageRepresentation(first);
    const b = captureImageRepresentation(second);
    if (a.width !== b.width || a.height !== b.height || a.width < 1 || a.height < 1) return null;
    const shrink = Math.min(1, UNSTABLE_COMPARE_DIMENSION / Math.max(a.width, a.height));
    const size = {
      width: Math.max(1, Math.round(a.width * shrink)),
      height: Math.max(1, Math.round(a.height * shrink)),
    };
    const before = comparableBitmap(first, size);
    const after = comparableBitmap(second, size);
    const expected = size.width * size.height * 4;
    if (!before || !after || before.length !== expected || after.length !== expected) return null;
    const scaleX = size.width / viewport.width;
    const scaleY = size.height / viewport.height;
    const compared = compareWebAnnotationRasters(
      { width: size.width, height: size.height, channels: 4, data: before },
      { width: size.width, height: size.height, channels: 4, data: after },
      {
        cellPixels: Math.max(
          1,
          Math.round(WEB_ANNOTATION_DIFF_LIMITS.unstableCellCssPixels * scaleX),
        ),
        minCellPixels: 1,
        maxRegions: WEB_ANNOTATION_DIFF_LIMITS.unstableRegions,
        deadline: now() + UNSTABLE_COMPARE_BUDGET_MS,
        now,
      },
    );
    if (compared.timedOut) return null;
    const rects =
      compared.truncatedRegions && compared.bounds
        ? [compared.bounds]
        : compared.regions.map((region) => region.rect);
    return rects.map((rect) => {
      const x0 = Math.floor(rect.x / scaleX + scroll.x);
      const y0 = Math.floor(rect.y / scaleY + scroll.y);
      const x1 = Math.ceil((rect.x + rect.width) / scaleX + scroll.x);
      const y1 = Math.ceil((rect.y + rect.height) / scaleY + scroll.y);
      return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    });
  } catch {
    return null;
  }
}
