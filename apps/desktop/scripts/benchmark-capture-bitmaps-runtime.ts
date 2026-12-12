/** One isolated Electron main process, launched by benchmark-capture-bitmaps.ts. */
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { compareWebAnnotationRasters } from "@orkestrator/protocol/web-annotations-diff";
import { app, nativeImage } from "electron";
import {
  captureImageRepresentation,
  maskCaptureImage,
  unstableRegionsBetween,
} from "../electron/browser-preview-capture-image.js";
import type { CaptureImageLike } from "../electron/browser-preview-capture-page.js";

if (process.platform === "darwin") app.setActivationPolicy("accessory");
const scroll = { x: 3, y: 11 };
const block = { x: 32, y: 16, width: 16, height: 16 };

function pair(width: number, height: number, scaleFactor: number) {
  const viewport = { width: width / scaleFactor, height: height / scaleFactor };
  const pixels = Buffer.alloc(width * height * 4, 255);
  const first = nativeImage.createFromBitmap(pixels, { width, height, scaleFactor });
  for (let y = block.y * scaleFactor; y < (block.y + block.height) * scaleFactor; y++) {
    const start = (y * width + block.x * scaleFactor) * 4;
    pixels.fill(Buffer.from([0, 0, 0, 255]), start, start + block.width * scaleFactor * 4);
  }
  const second = nativeImage.createFromBitmap(pixels, { width, height, scaleFactor });
  for (const image of [first, second]) {
    assert.deepEqual(captureImageRepresentation(image), { width, height, scaleFactor });
  }
  return { first, second, viewport };
}

export interface Measurement {
  startBytes: number;
  priorPeakKiB: number;
  peakKiB: number;
  externalDelta: number;
  ms: number;
  regions: ReturnType<typeof unstableRegionsBetween>;
}

function measure(fixture: string): Measurement {
  const [width, height, scale] = fixture.split(/[x@]/).map(Number);
  // Exercise the common hot loop and native reads equally. Warming the
  // variants themselves leaves extra resident pages in the copied baseline.
  const warm = pair(256, 256, 1);
  for (let i = 0; i < 5; i++) {
    const layout = { ...warm.viewport, channels: 4 };
    const diff = compareWebAnnotationRasters(
      { ...layout, data: warm.first.toBitmap() },
      { ...layout, data: warm.second.toBitmap() },
      { cellPixels: 16, minCellPixels: 1, deadline: Date.now() + 1000 },
    );
    assert(!diff.timedOut && diff.regions.length === 1);
  }
  const { first, second, viewport } = pair(width!, height!, scale!);
  global.gc!();
  global.gc!();
  const priorPeakKiB = process.resourceUsage().maxRSS;
  const start = process.memoryUsage();
  let externalDelta: number | undefined;
  // The first clock read sets the deadline with both buffers live.
  function now() {
    externalDelta ??= process.memoryUsage().external - start.external;
    return Date.now();
  }
  const t = performance.now();
  const regions = unstableRegionsBetween(first, second, viewport, scroll, now);
  const ms = performance.now() - t;
  const peakKiB = process.resourceUsage().maxRSS;
  assert.equal(regions?.length, 1);
  assert(externalDelta !== undefined);
  return { startBytes: start.rss, priorPeakKiB, peakKiB, externalDelta, ms, regions };
}

// Observe both toBitmap results, including those of temporary resized images.
// Keep the buffers and snapshots only, so those images can go out of scope.
function observe(image: Electron.NativeImage) {
  const original = image.toBitmap({ scaleFactor: captureImageRepresentation(image).scaleFactor });
  const reads: { pixels: Buffer; snapshot: Buffer; scale: number }[] = [];
  function wrap(source: Electron.NativeImage): CaptureImageLike {
    return {
      getSize: (scale) => source.getSize(scale),
      getScaleFactors: () => source.getScaleFactors(),
      toPNG: (options) => source.toPNG(options),
      resize: (options) => wrap(source.resize(options)),
      toBitmap(options) {
        const pixels = source.toBitmap(options);
        reads.push({ pixels, snapshot: Buffer.from(pixels), scale: options?.scaleFactor ?? 1 });
        return pixels;
      },
    };
  }
  return { image: wrap(image), reads, original };
}

function verifyPair(width: number, height: number, scaleFactor: number, multi = false) {
  const { first, second, viewport } = pair(width, height, scaleFactor);
  if (multi) {
    // Both lower representations are blank. Only the 2x pair shows movement.
    for (const image of [first, second]) {
      image.addRepresentation({
        ...viewport,
        scaleFactor: 1,
        buffer: Buffer.alloc(viewport.width * viewport.height * 4, 255),
      });
      assert.deepEqual(image.getScaleFactors().sort(), [1, 2]);
    }
  }
  const a = observe(first);
  const b = observe(second);
  const moving = unstableRegionsBetween(a.image, b.image, viewport, scroll);
  assert.deepEqual(moving, [{ ...block, x: block.x + scroll.x, y: block.y + scroll.y }]);
  global.gc!();
  const reads = [...a.reads, ...b.reads];
  assert.deepEqual([a.reads.length, b.reads.length], [1, 1]);
  assert.notEqual(reads[0]!.pixels.buffer, reads[1]!.pixels.buffer);
  assert(!reads[0]!.snapshot.equals(reads[1]!.snapshot));
  for (const read of reads) {
    assert.equal(read.scale, width > 2000 ? 1 : scaleFactor);
    assert(read.pixels.equals(read.snapshot));
  }

  const identical = unstableRegionsBetween(first, first, viewport, scroll);
  assert.deepEqual(identical, []);
  let ticks = 0;
  const timedOut = unstableRegionsBetween(first, second, viewport, scroll, () =>
    ++ticks < 3 ? 0 : 1001,
  );
  assert.equal(ticks, 3);
  assert.equal(timedOut, null);

  const masked = [a, b].map((sample) => {
    const result = maskCaptureImage(sample.image, [block], viewport, nativeImage);
    assert(result.masked);
    const expected = Buffer.from(sample.original);
    for (let y = block.y * scaleFactor; y < (block.y + block.height) * scaleFactor; y++) {
      const offset = (y * width + block.x * scaleFactor) * 4;
      expected.fill(
        Buffer.from([0x28, 0x23, 0x1f, 0xff]),
        offset,
        offset + block.width * scaleFactor * 4,
      );
    }
    assert(result.image.toBitmap!().equals(expected));
    return result.image;
  });
  const redacted = unstableRegionsBetween(masked[0]!, masked[1]!, viewport, scroll);
  assert.deepEqual(redacted, []);
  // Mutate only the disposable results, in both directions. Neither the
  // other sample, subsequent reads for masking nor the images may alias them.
  for (const read of reads) {
    const { pixels } = read;
    assert(pixels.equals(read.snapshot));
    const value = pixels[0]!;
    pixels[0] = value ^ 255;
    for (const other of [...a.reads, ...b.reads]) {
      if (other !== read) assert(other.pixels.equals(other.snapshot));
    }
    assert(first.toBitmap({ scaleFactor }).equals(a.original));
    assert(second.toBitmap({ scaleFactor }).equals(b.original));
    pixels[0] = value;
  }
  return { moving, identical, timedOut, redacted };
}

function verify() {
  // 40 disjoint cells exceed the 32-region cap. All must contribute to bounds.
  const viewport = { width: 640, height: 64 };
  const pixels = Buffer.alloc(viewport.width * viewport.height * 4, 255);
  const first = nativeImage.createFromBitmap(pixels, viewport);
  for (let y = 0; y < 64; y += 32) {
    for (let x = 0; x < 640; x += 32) pixels[(y * 640 + x) * 4] = 0;
  }
  const second = nativeImage.createFromBitmap(pixels, viewport);
  const bounds = unstableRegionsBetween(first, second, viewport, scroll);
  assert.deepEqual(bounds, [{ ...scroll, width: 624, height: 48 }]);
  const missing = unstableRegionsBetween(
    first,
    { ...observe(second).image, toBitmap: undefined },
    viewport,
    scroll,
  );
  const mismatch = unstableRegionsBetween(first, second.resize({ width: 320 }), viewport, scroll);
  assert.equal(missing, null);
  assert.equal(mismatch, null);
  return {
    electron: process.versions.electron,
    node: process.versions.node,
    bounds,
    missing,
    mismatch,
    native: verifyPair(320, 160, 1),
    retina: verifyPair(640, 320, 2),
    multi: verifyPair(640, 320, 2, true),
    resized: verifyPair(2560, 1600, 2),
  };
}

app
  .whenReady()
  .then(() => {
    const fixture = process.argv.at(-1)!;
    writeSync(1, JSON.stringify(fixture === "verify" ? verify() : measure(fixture)) + "\n");
    app.exit(0);
  })
  .catch((error) => {
    writeSync(2, String(error.stack) + "\n");
    app.exit(1);
  });
