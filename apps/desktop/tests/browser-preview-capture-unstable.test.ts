/**
 * The unstable-region mask of a result capture (to-do 0047 (retired) task 2): a second
 * sample taken right after the screenshot, compared with it in main, only
 * when the start asks for it (a backend advertising `operations.resultDiffs`).
 */
import { describe, expect, test } from "bun:test";
import type { CaptureImageLike } from "../electron/browser-preview-capture-page";
import {
  maskCaptureImage,
  unstableRegionsBetween,
} from "../electron/browser-preview-capture-image";
import { createHarness, fakeImage, type Json } from "./browser-preview-capture-harness";

const NATIVE = { width: 1_600, height: 1_000 };

/** A white BGRA bitmap with `block` (native pixels) painted black. */
function bitmapWith(block?: { x: number; y: number; width: number; height: number }): Buffer {
  const bitmap = Buffer.alloc(NATIVE.width * NATIVE.height * 4, 0xff);
  if (!block) return bitmap;
  for (let y = block.y; y < block.y + block.height; y += 1) {
    for (let x = block.x; x < block.x + block.width; x += 1) {
      bitmap.fill(0, (y * NATIVE.width + x) * 4, (y * NATIVE.width + x) * 4 + 3);
    }
  }
  return bitmap;
}

const startResult = (harness: ReturnType<typeof createHarness>, result: Json = {}) =>
  harness.manager.startCapture({
    tabId: "browser-1",
    mode: "page",
    environmentId: "env-fixture",
    purpose: "result",
    result: { requestId: "request-1", ...result },
  });

async function pendingResult(harness: ReturnType<typeof createHarness>, status: unknown) {
  expect((status as Json).status).toBe("captured");
  return (await harness.manager.readPendingCaptureWire((status as Json).captureId))!.result!;
}

describe("unstable-region sampling", () => {
  test("is not taken unless the start asks for it", async () => {
    const harness = createHarness();
    const contents = await harness.attach();
    const result = await pendingResult(harness, await startResult(harness));
    expect(result).not.toHaveProperty("unstableRegions");
    expect(contents.capturePage).toHaveBeenCalledTimes(1);
  });

  test("records what moved between two samples, in document CSS pixels", async () => {
    const harness = createHarness();
    const contents = await harness.attach();
    // Native 100..139 × 60..79 at 2× is CSS 50..69 × 30..39; cells are 16 CSS px.
    contents.captureBitmaps = [bitmapWith(), bitmapWith({ x: 100, y: 60, width: 40, height: 20 })];
    const result = await pendingResult(
      harness,
      await startResult(harness, { sampleUnstable: true }),
    );
    expect(contents.capturePage).toHaveBeenCalledTimes(2);
    // Scrolled to y = 120 when captured.
    expect(result.unstableRegions).toEqual([{ x: 48, y: 136, width: 32, height: 32 }]);
    expect(result.stability).toBe("stable");
  });

  test("an unchanged page gives an empty mask, which still counts as sampled", async () => {
    const harness = createHarness();
    await harness.attach();
    const result = await pendingResult(
      harness,
      await startResult(harness, { sampleUnstable: true }),
    );
    expect(result.unstableRegions).toEqual([]);
  });

  test("a page that scrolls between samples gives no mask rather than a wrong one", async () => {
    const harness = createHarness();
    const contents = await harness.attach();
    const scrolled = { ...contents.probe, scroll: { x: 0, y: 400 } };
    contents.probes = [contents.probe, contents.probe];
    contents.probe = scrolled;
    const result = await pendingResult(
      harness,
      await startResult(harness, { sampleUnstable: true }),
    );
    expect(result).not.toHaveProperty("unstableRegions");
  });

  test("changing only pixels in a sensitive field produces an empty mask", async () => {
    const harness = createHarness();
    const contents = await harness.attach();
    contents.probe = {
      ...contents.probe,
      sensitive: [{ x: 50, y: 30, width: 20, height: 10 }],
    };
    contents.captureBitmaps = [bitmapWith(), bitmapWith({ x: 100, y: 60, width: 40, height: 20 })];
    const result = await pendingResult(
      harness,
      await startResult(harness, { sampleUnstable: true }),
    );
    expect(result.unstableRegions).toEqual([]);
  });

  test("an incomplete privacy scan leaves no derived motion metadata", async () => {
    const harness = createHarness();
    const contents = await harness.attach();
    const incomplete = { ...contents.probe, sensitiveComplete: false };
    contents.probes = [contents.probe, contents.probe, incomplete, incomplete];
    const first = await pendingResult(
      harness,
      await startResult(harness, { sampleUnstable: true }),
    );
    expect(first).not.toHaveProperty("unstableRegions");
    contents.probe = incomplete;
    const status = await startResult(harness, { sampleUnstable: true });
    const pending = await harness.manager.readPendingCaptureWire((status as Json).captureId);
    expect(pending?.imageBytes).toBeNull();
    expect(pending?.result).not.toHaveProperty("unstableRegions");
    expect(contents.capturePage).toHaveBeenCalledTimes(3);
  });

  test("recapture samples again, and dropping its image clears the motion metadata", async () => {
    const harness = createHarness();
    const contents = await harness.attach();
    const original = await startResult(harness, { sampleUnstable: true });
    const replacement = await harness.manager.startCapture({
      tabId: "browser-1",
      environmentId: "env-fixture",
      mode: "page",
      recaptureCaptureId: (original as Json).captureId,
    });
    expect((await pendingResult(harness, replacement)).unstableRegions).toEqual([]);
    expect(contents.capturePage).toHaveBeenCalledTimes(4);
    const id = (replacement as Json).captureId;
    await harness.manager.replacePendingCaptureImage(id, { imageDataUrl: null, manualRegions: 0 });
    const pending = await harness.manager.readPendingCaptureWire(id);
    expect(pending?.imageBytes).toBeNull();
    expect(pending?.result).not.toHaveProperty("unstableRegions");
    expect(pending?.result).not.toHaveProperty("originalMasks");
  });

  test("samples whose pixels cannot be read give no mask", async () => {
    const harness = createHarness();
    const contents = await harness.attach();
    contents.bitmapUnavailable = true;
    const result = await pendingResult(
      harness,
      await startResult(harness, { sampleUnstable: true }),
    );
    expect(result).not.toHaveProperty("unstableRegions");
  });

  test("the start flag must be a boolean", async () => {
    const harness = createHarness();
    await harness.attach();
    await expect(startResult(harness, { sampleUnstable: "yes" })).rejects.toThrow("boolean");
  });

  test("is advertised in the desktop capabilities", () => {
    const harness = createHarness();
    expect(harness.manager.getCaptureCapabilities().features.resultCapture).toMatchObject({
      unstableRegions: true,
    });
  });
});

describe("comparison bitmap ownership", () => {
  const size = { width: 2_000, height: 2 };
  const bytes = size.width * size.height * 4;
  const scroll = { x: 3, y: 11 };

  function sample(pixels: Buffer, resize = false): CaptureImageLike {
    const image: CaptureImageLike = {
      getSize: () => size,
      resize: () => {
        throw new Error("unexpected resize");
      },
      toPNG: () => {
        throw new Error("unexpected encoding");
      },
      toBitmap: () => pixels,
    };
    if (!resize) return image;
    return {
      ...image,
      getScaleFactors: () => [2],
      toBitmap: () => {
        throw new Error("expected resize before extraction");
      },
      resize: () => image,
    };
  }

  for (const resized of [false, true]) {
    test(`reads both ${resized ? "resized" : "native"} snapshots directly and returns independent geometry`, () => {
      const before = Buffer.alloc(bytes, 0xff);
      const after = Buffer.alloc(bytes, 0xff);
      // The first clock read falls between extraction and comparison. Mark
      // one cell per input here so a copy of either would miss a change.
      let started = false;
      const regions = unstableRegionsBetween(
        sample(before, resized),
        sample(after, resized),
        size,
        scroll,
        () => {
          if (!started) {
            before[0] = 0;
            after[32 * 4] = 0;
            started = true;
          }
          return 0;
        },
      );
      const expected = Buffer.alloc(bytes, 0xff);
      expected[0] = 0;
      expect(before.equals(expected)).toBe(true);
      expected[0] = 0xff;
      expected[32 * 4] = 0;
      expect(after.equals(expected)).toBe(true);
      before.fill(0);
      after.fill(0);
      // Check every own property, including hidden ones. The result must
      // contain only plain coordinates, with no buffers or lazy getters.
      const expectedRegions = [
        { x: 3, y: 11, width: 16, height: 2 },
        { x: 35, y: 11, width: 16, height: 2 },
      ];
      expect(regions).toEqual(expectedRegions);
      expect(Reflect.ownKeys(regions!)).toEqual(Reflect.ownKeys(expectedRegions));
      for (const [index, region] of regions!.entries()) {
        expect(Object.getPrototypeOf(region)).toBe(Object.prototype);
        expect(Object.getOwnPropertyDescriptors(region)).toEqual(
          Object.getOwnPropertyDescriptors(expectedRegions[index]!),
        );
      }
    });
  }

  test("rejects short and oversized snapshots and preserves inputs on timeout", () => {
    const pixels = Buffer.alloc(bytes, 0xff);
    const image = sample(pixels);
    expect(unstableRegionsBetween(sample(pixels.subarray(1)), image, size, scroll)).toBeNull();
    expect(
      unstableRegionsBetween(
        sample(pixels, true),
        sample(Buffer.alloc(bytes + 1), true),
        size,
        scroll,
      ),
    ).toBeNull();
    const other = Buffer.alloc(bytes);
    let time = 0;
    expect(
      unstableRegionsBetween(image, sample(other), size, scroll, () => (time += 1_001)),
    ).toBeNull();
    expect(pixels.equals(Buffer.alloc(bytes, 0xff))).toBe(true);
    expect(other.equals(Buffer.alloc(bytes))).toBe(true);
  });

  test("redaction paints a private copy", () => {
    const pixels = Buffer.alloc(bytes, 0xff);
    const result = maskCaptureImage(sample(pixels), [{ x: 0, y: 0, width: 1, height: 1 }], size, {
      createFromBitmap: (bitmap) => sample(bitmap),
    });
    expect(result.masked).toBe(true);
    expect(result.image.toBitmap!().subarray(0, 4)).toEqual(Buffer.from([0x28, 0x23, 0x1f, 0xff]));
    expect(pixels.equals(Buffer.alloc(bytes, 0xff))).toBe(true);
  });
});

describe("unstableRegionsBetween", () => {
  const viewport = { width: 800, height: 500 };

  test("collapses more regions than the limit into their bounding box", () => {
    const first = Buffer.alloc(NATIVE.width * NATIVE.height * 4, 0xff);
    const second = Buffer.from(first);
    // 40 separate one-pixel changes, every other 32-px cell along two rows.
    for (let index = 0; index < 40; index += 1) {
      const x = (index % 20) * 64;
      const y = Math.floor(index / 20) * 64;
      second[(y * NATIVE.width + x) * 4] = 0;
    }
    const regions = unstableRegionsBetween(
      fakeImage(NATIVE.width, NATIVE.height, first) as never,
      fakeImage(NATIVE.width, NATIVE.height, second) as never,
      viewport,
      { x: 0, y: 0 },
    );
    expect(regions).toEqual([{ x: 0, y: 0, width: 624, height: 48 }]);
  });

  test("refuses samples of different sizes", () => {
    expect(
      unstableRegionsBetween(
        fakeImage(1_600, 1_000) as never,
        fakeImage(1_600, 998) as never,
        viewport,
        { x: 0, y: 0 },
      ),
    ).toBeNull();
  });
});
