import { describe, expect, test } from "bun:test";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import {
  MAX_PICTURE_SOURCE_BYTES,
  MAX_SHOWN_PICTURE_BYTES,
  MAX_SOURCE_PICTURE_PIXELS,
  NOT_A_PICTURE,
  preparePicture,
  withPictureSlot,
} from "./picture-read.js";

const plain = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "teal" } });

/** Random pixels, which no format makes small. */
function noise(width: number, height: number) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let at = 0; at < pixels.length; at += 65_536)
    crypto.getRandomValues(pixels.subarray(at, Math.min(at + 65_536, pixels.length)));
  return sharp(pixels, { raw: { width, height, channels: 3 } });
}

describe("preparePicture", () => {
  test.each(["png", "jpeg", "gif", "webp"] as const)(
    "keeps a small %s as it is",
    async (format) => {
      const bytes = await plain(40, 20).toFormat(format).toBuffer();
      const picture = await preparePicture(bytes);
      expect(picture).toMatchObject({ mediaType: `image/${format}`, width: 40, height: 20 });
      expect(picture.bytes).toBe(bytes);
      expect(picture.note).toBeUndefined();
    },
  );

  test("gives the size a turned photo is shown at", async () => {
    const bytes = await plain(40, 20).withMetadata({ orientation: 6 }).jpeg().toBuffer();
    expect(await preparePicture(bytes)).toMatchObject({ width: 20, height: 40 });
  });

  test("refuses anything else, saying nothing about what it holds", async () => {
    const png = await plain(400, 400).png().toBuffer();
    const jpeg = await noise(300, 300).jpeg().toBuffer();
    for (const bytes of [
      Buffer.from("SECRET_TOKEN=abc123"),
      Buffer.alloc(0),
      Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><text>abc123</text></svg>"),
      Buffer.from("%PDF-1.7 abc123"),
      await plain(40, 20).avif().toBuffer(),
      // A picture's first bytes in front of something else, and cut-off files.
      Buffer.concat([png.subarray(0, 8), Buffer.from("SECRET_TOKEN=abc123")]),
      png.subarray(0, png.length - 60),
      jpeg.subarray(0, Math.floor(jpeg.length / 2)),
    ]) {
      const error = await preparePicture(bytes).catch((caught: Error) => caught);
      expect((error as Error).message).toBe(NOT_A_PICTURE);
    }
  });

  test("reduces a picture that is too heavy, and says so", async () => {
    const bytes = await noise(1800, 1400).png().toBuffer();
    expect(bytes.length).toBeGreaterThan(MAX_SHOWN_PICTURE_BYTES);
    const picture = await preparePicture(bytes);
    expect(picture.mediaType).toBe("image/webp");
    expect(picture.bytes.length).toBeLessThanOrEqual(MAX_SHOWN_PICTURE_BYTES);
    expect(picture.note).toContain("Reduced to fit the size limit: from 1800 × 1400");
    expect(await sharp(picture.bytes).metadata()).toMatchObject({
      width: picture.width,
      height: picture.height,
    });
  });

  test("reduces a small file with more pixels than the conversation draws, keeping its shape", async () => {
    const picture = await preparePicture(await plain(2000, 24_000).png().toBuffer());
    expect(picture.mediaType).toBe("image/webp");
    expect(picture.width * picture.height).toBeLessThanOrEqual(8_000_000);
    expect(picture.height / picture.width).toBeCloseTo(12, 1);
  });

  test("shows the first frame of an animation that has to be reduced", async () => {
    const frames = await Promise.all(
      ["red", "blue"].map((background) =>
        sharp({ create: { width: 7000, height: 6000, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    const gif = await sharp(frames, { join: { animated: true } })
      .gif()
      .toBuffer();
    const picture = await preparePicture(gif);
    expect(picture.note).toContain("Only the first frame");
    expect((await sharp(picture.bytes).metadata()).pages ?? 1).toBe(1);
  });

  test("refuses a small file with too many pixels before it decodes them", async () => {
    // A PNG whose header claims another size; its data ends long before that.
    const claiming = async (width: number, height: number) => {
      const bytes = await plain(8, 8).png().toBuffer();
      bytes.writeUInt32BE(width, 16);
      bytes.writeUInt32BE(height, 20);
      bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
      return bytes;
    };
    const height = MAX_SOURCE_PICTURE_PIXELS / 12_000;
    await expect(preparePicture(await claiming(12_001, height))).rejects.toThrow(
      "more than 120 megapixels",
    );
    // At the limit the decoder is let in, and finds the data cut off.
    await expect(preparePicture(await claiming(12_000, height))).rejects.toThrow(NOT_A_PICTURE);
  });

  test("does not read a file past the source limit", async () => {
    await expect(preparePicture(Buffer.alloc(MAX_PICTURE_SOURCE_BYTES + 1))).rejects.toThrow(
      "larger than 40.0 MiB",
    );
  });
});

test("only a bounded number of files wait, and a finished one lets the next in", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const held = Array.from({ length: 34 }, () => withPictureSlot(() => gate));
  await expect(withPictureSlot(async () => 1)).rejects.toThrow("Too many pictures");
  release();
  await Promise.all(held);
  expect(await withPictureSlot(async () => 1)).toBe(1);
});
