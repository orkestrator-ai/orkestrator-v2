import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { deflateRawSync, gzipSync } from "node:zlib";

import {
  decodePreviewTunnelMuxData,
  encodePreviewTunnelMuxData,
  parsePreviewTunnelMuxClientFrame,
  parsePreviewTunnelMuxServerFrame,
  PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES,
  PREVIEW_TUNNEL_MUX,
  PREVIEW_TUNNEL_MUX_DEFLATED,
} from "../preview-tunnel-mux.js";
import {
  deflatePreviewTunnelPayload,
  inflatePreviewTunnelPayload,
  PREVIEW_TUNNEL_DEFLATE_MIN_BYTES,
  PreviewTunnelDeflateGate,
  previewTunnelDeflateFrameBytes,
} from "./preview-tunnel-deflate.js";

const TEXT = Buffer.from(
  Array.from(
    { length: 600 },
    (_, index) => `export const value${index} = ${JSON.stringify(`row ${index}`)};\n`,
  ).join(""),
).subarray(0, PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES);

describe("tunnel deflate negotiation frames", () => {
  test("READY may advertise deflate, and an older READY still parses", () => {
    const base = {
      type: "ready",
      serviceId: "svc",
      endpointGeneration: 1,
      expiresAt: "2026-12-12T00:00:00.000Z",
    };
    expect(parsePreviewTunnelMuxServerFrame(JSON.stringify({ ...base, deflate: true }))).toEqual({
      ...base,
      type: "ready",
      deflate: true,
    });
    expect(parsePreviewTunnelMuxServerFrame(JSON.stringify(base))).toEqual({
      ...base,
      type: "ready",
    });
    // Anything but `true` is not an offer.
    expect(
      parsePreviewTunnelMuxServerFrame(JSON.stringify({ ...base, deflate: "yes" })),
    ).not.toHaveProperty("deflate");
  });

  test("the client's DEFLATE frame is strict", () => {
    expect(parsePreviewTunnelMuxClientFrame('{"type":"deflate"}')).toEqual({ type: "deflate" });
    expect(parsePreviewTunnelMuxClientFrame('{"type":"deflate","level":9}')).toBeNull();
  });
});

describe("tunnel data framing with the deflated flag", () => {
  test("the flag is the stream id's top bit, read only once deflate is agreed", () => {
    const message = encodePreviewTunnelMuxData(7, Buffer.from("abc"), true);
    expect(message.readUInt32BE(0)).toBe((7 | PREVIEW_TUNNEL_MUX_DEFLATED) >>> 0);
    expect(decodePreviewTunnelMuxData(message, true)).toMatchObject({ stream: 7, deflated: true });
    // A peer that never agreed reads the same word as an id it never opened.
    expect(decodePreviewTunnelMuxData(message)).toMatchObject({
      stream: (7 | PREVIEW_TUNNEL_MUX_DEFLATED) >>> 0,
      deflated: false,
    });
    expect(
      decodePreviewTunnelMuxData(encodePreviewTunnelMuxData(7, Buffer.from("abc")), true),
    ).toMatchObject({ stream: 7, deflated: false });
    // Stream 0 with the flag is still no stream.
    expect(
      decodePreviewTunnelMuxData(encodePreviewTunnelMuxData(0, Buffer.from("x"), true), true),
    ).toBeNull();
  });
});

describe("per-frame deflate", () => {
  test("text crosses deflated and inflates byte-identical", () => {
    const coded = deflatePreviewTunnelPayload(TEXT);
    expect(coded).not.toBeNull();
    expect(coded!.length * 3).toBeLessThan(TEXT.length);
    expect(inflatePreviewTunnelPayload(coded!).equals(TEXT)).toBe(true);
  });

  test("small, already coded and random payloads are sent raw", () => {
    expect(
      deflatePreviewTunnelPayload(TEXT.subarray(0, PREVIEW_TUNNEL_DEFLATE_MIN_BYTES - 1)),
    ).toBeNull();
    // Already coded bytes: a gzip body of base64 text, as an image or font would be.
    expect(
      deflatePreviewTunnelPayload(gzipSync(randomBytes(24 * 1024).toString("base64"))),
    ).toBeNull();
    expect(deflatePreviewTunnelPayload(randomBytes(16 * 1024))).toBeNull();
  });

  test("a payload inflating past one frame, or a corrupt one, is refused", () => {
    const bomb = deflateRawSync(Buffer.alloc(PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES + 1));
    expect(bomb.length).toBeLessThan(1024);
    expect(() => inflatePreviewTunnelPayload(bomb)).toThrow();
    expect(
      inflatePreviewTunnelPayload(deflateRawSync(Buffer.alloc(PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES)))
        .length,
    ).toBe(PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES);
    expect(() => inflatePreviewTunnelPayload(Buffer.from([0xff, 0xff, 0xff, 0xff]))).toThrow();
  });

  test("a stream of incompressible frames is tried less and less, and text resets it", () => {
    const gate = new PreviewTunnelDeflateGate();
    const noise = randomBytes(8 * 1024);
    // A miss skips the next 2, 4, 8, 16, then 32 frames.
    for (let frame = 0; frame < 100; frame += 1) expect(gate.code(noise)).toBeNull();
    expect(gate.attempts).toBe(6);
    // Text after the misses may be skipped, but within 33 frames it is coded.
    let coded: Buffer | null = null;
    let frames = 0;
    while (!coded && frames < 40) {
      coded = gate.code(TEXT);
      frames += 1;
    }
    expect(coded).not.toBeNull();
    expect(frames).toBeLessThanOrEqual(33);
    // After a frame that shrank, the next text frame is coded at once.
    expect(gate.code(TEXT)).not.toBeNull();
  });
});

describe("tunnel deflate frame sizes", () => {
  /** Frame sizes `previewTunnelDeflateFrameBytes` cuts `available` into. */
  function frames(available: number): number[] {
    const sizes: number[] = [];
    for (let left = available; left > 0;) {
      const size = previewTunnelDeflateFrameBytes(left);
      sizes.push(size);
      left -= size;
    }
    return sizes;
  }

  test("a full window ends in a frame large enough to deflate", () => {
    const sizes = frames(PREVIEW_TUNNEL_MUX.windowBytes);
    // 256 KiB is eight full frames and 32 bytes: the last two share them.
    expect(PREVIEW_TUNNEL_MUX.windowBytes % PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES).toBe(32);
    expect(sizes).toHaveLength(9);
    expect(sizes.slice(0, 7)).toEqual(Array(7).fill(PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES));
    expect(sizes.at(-1)).toBe(PREVIEW_TUNNEL_DEFLATE_MIN_BYTES);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(PREVIEW_TUNNEL_MUX.windowBytes);
  });

  test.each([
    PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES + 1,
    PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES + PREVIEW_TUNNEL_DEFLATE_MIN_BYTES - 1,
    512 * 1024,
    3 * PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES + 100,
  ])("%i bytes leave no frame under the deflate minimum", (available) => {
    const sizes = frames(available);
    expect(sizes.every((size) => size <= PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES)).toBe(true);
    expect(sizes.every((size) => size >= PREVIEW_TUNNEL_DEFLATE_MIN_BYTES)).toBe(true);
    expect(sizes).toHaveLength(Math.ceil(available / PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES));
  });

  test.each([
    [1, 1],
    [PREVIEW_TUNNEL_DEFLATE_MIN_BYTES - 1, PREVIEW_TUNNEL_DEFLATE_MIN_BYTES - 1],
    [PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES, PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES],
    [
      PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES + PREVIEW_TUNNEL_DEFLATE_MIN_BYTES,
      PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES,
    ],
  ])("%i bytes open with a %i-byte frame", (available, first) => {
    expect(previewTunnelDeflateFrameBytes(available)).toBe(first);
  });
});
