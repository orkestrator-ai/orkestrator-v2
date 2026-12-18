/**
 * The transcript tile resizer: what it decodes, how each failure is reported,
 * and the process-wide limiter that bounds decodes and retained input.
 */
import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import { IMAGE_THUMBNAIL_FAILURES } from "@orkestrator/protocol/transcript-media-pins";
import { imageThumbnail, imageThumbnailLoad, isThumbnailSource } from "./image-thumbnail.js";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const solid = (width: number, height: number, background = "teal") =>
  sharp({ create: { width, height, channels: 3, background } });

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** A small valid PNG whose header claims `width` × `height`, with a correct IHDR CRC. */
async function pngClaiming(width: number, height: number): Promise<Buffer> {
  const bytes = Buffer.from(await solid(1, 1).png().toBuffer());
  // IHDR data starts after the signature (8), length (4) and type (4).
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
  return bytes;
}

/** A PNG signature over garbage: sniffed as a raster, refused by the decoder. */
const corruptPng = (size = 64) =>
  Buffer.concat([Buffer.from(PNG_SIGNATURE), Buffer.alloc(size - PNG_SIGNATURE.length, 7)]);

const metadata = async (bytes: Buffer) => sharp(bytes).metadata();

describe("imageThumbnail formats", () => {
  test("keeps only the first frame of an animated GIF and WebP", async () => {
    const frames = await Promise.all(
      ["red", "blue", "green"].map((colour) => solid(40, 20, colour).png().toBuffer()),
    );
    for (const format of ["gif", "webp"] as const) {
      const animated = await sharp(frames, { join: { animated: true } })
        [format]()
        .toBuffer();
      expect((await metadata(animated)).pages).toBe(3);
      const tile = await imageThumbnail(animated);
      const result = await metadata(tile);
      expect(result).toMatchObject({ format: "webp", width: 40, height: 20 });
      expect(result.pages ?? 1).toBe(1);
    }
  });

  test("applies EXIF orientation", async () => {
    const rotated = await solid(40, 10).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    expect(await metadata(await imageThumbnail(rotated))).toMatchObject({
      format: "webp",
      width: 10,
      height: 40,
    });
  });

  test("resizes AVIF", async () => {
    const avif = await solid(1200, 600).avif().toBuffer();
    expect(isThumbnailSource(avif)).toBe(true);
    expect(await metadata(await imageThumbnail(avif))).toMatchObject({
      format: "webp",
      width: 576,
      height: 288,
    });
  });

  test("reports BMP, which sniffs as an image the decoder cannot read, as unavailable", async () => {
    const bmp = Buffer.alloc(70);
    bmp.write("BM", 0);
    bmp.writeUInt32LE(70, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(2, 18);
    bmp.writeInt32LE(2, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    expect(isThumbnailSource(bmp)).toBe(false);
    await expect(imageThumbnail(bmp)).rejects.toThrow(IMAGE_THUMBNAIL_FAILURES.unavailable);
  });

  test("reports a corrupt raster as unavailable and a non-raster as unsupported", async () => {
    await expect(imageThumbnail(corruptPng())).rejects.toThrow(
      IMAGE_THUMBNAIL_FAILURES.unavailable,
    );
    await expect(imageThumbnail(Buffer.from("<svg></svg>"))).rejects.toThrow(
      IMAGE_THUMBNAIL_FAILURES.unsupported,
    );
    expect(isThumbnailSource(Buffer.from("<svg></svg>"))).toBe(false);
  });

  test("reports an image above the decode ceiling as too large", async () => {
    // 64 million pixels in a header, a few bytes on disk.
    await expect(imageThumbnail(await pngClaiming(8000, 8000))).rejects.toThrow(
      IMAGE_THUMBNAIL_FAILURES.tooLarge,
    );
    expect(imageThumbnailLoad()).toEqual({ active: 0, waiting: 0, pendingBytes: 0 });
  });
});

describe("imageThumbnail limiter", () => {
  test("hands slots over under contention and refuses past the waiter cap as busy", async () => {
    const input = await solid(64, 64).png().toBuffer();
    const calls = Array.from({ length: 40 }, () => imageThumbnail(input));
    // Two decode, thirty-two wait, the rest are refused at once.
    expect(imageThumbnailLoad()).toMatchObject({ active: 2, waiting: 32 });
    const results = await Promise.allSettled(calls);
    const refused = results.filter((result) => result.status === "rejected");
    expect(refused).toHaveLength(6);
    for (const result of refused) {
      expect((result as PromiseRejectedResult).reason.message).toBe(IMAGE_THUMBNAIL_FAILURES.busy);
    }
    expect(imageThumbnailLoad()).toEqual({ active: 0, waiting: 0, pendingBytes: 0 });
  });

  test("bounds retained input bytes, and refuses one input above the whole budget outright", async () => {
    const large = corruptPng(40 * 1024 * 1024);
    const first = imageThumbnail(large);
    // The second does not fit beside the first: a retryable refusal.
    await expect(imageThumbnail(corruptPng(30 * 1024 * 1024))).rejects.toThrow(
      IMAGE_THUMBNAIL_FAILURES.busy,
    );
    await expect(first).rejects.toThrow(IMAGE_THUMBNAIL_FAILURES.unavailable);
    // Never fits, so retrying would not help.
    await expect(imageThumbnail(corruptPng(65 * 1024 * 1024))).rejects.toThrow(
      IMAGE_THUMBNAIL_FAILURES.unavailable,
    );
    expect(imageThumbnailLoad()).toEqual({ active: 0, waiting: 0, pendingBytes: 0 });
  });

  test("releases the slot after a decode failure", async () => {
    const failures = await Promise.allSettled(
      Array.from({ length: 4 }, () => imageThumbnail(corruptPng())),
    );
    for (const failure of failures) {
      expect(failure.status).toBe("rejected");
      expect((failure as PromiseRejectedResult).reason.message).toBe(
        IMAGE_THUMBNAIL_FAILURES.unavailable,
      );
    }
    expect(imageThumbnailLoad()).toEqual({ active: 0, waiting: 0, pendingBytes: 0 });
    const tile = await imageThumbnail(await solid(20, 20).png().toBuffer());
    expect((await metadata(tile)).format).toBe("webp");
  });
});
