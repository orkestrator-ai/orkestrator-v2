/**
 * Per-frame deflate for the desktop preview tunnel (network-bytes ticket
 * 3010; the wire rule is in `preview-tunnel-mux.ts`, step 8). Each payload is
 * coded alone, so a lost or refused frame cannot corrupt another, and no
 * compressor state outlives a call.
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";

import { PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES } from "../preview-tunnel-mux.js";

/** Payloads below this are sent as they are. */
export const PREVIEW_TUNNEL_DEFLATE_MIN_BYTES = 512;
/** Level 4 keeps about the ratio of level 6 at half its CPU on dev-server JavaScript. */
export const PREVIEW_TUNNEL_DEFLATE_LEVEL = 4;
/** A frame is sent deflated only when that saves at least an eighth of it. */
const WORTHWHILE = 7 / 8;

/** The deflated payload, or null when sending it raw is as good or better. */
export function deflatePreviewTunnelPayload(data: Uint8Array): Buffer | null {
  if (data.length < PREVIEW_TUNNEL_DEFLATE_MIN_BYTES) return null;
  const coded = deflateRawSync(data, { level: PREVIEW_TUNNEL_DEFLATE_LEVEL });
  return coded.length <= data.length * WORTHWHILE ? coded : null;
}

/**
 * The bytes of `available` (what both credit and the current read allow) to
 * put in the next frame of a deflating stream. Cutting at the frame limit
 * alone ends every 256 KiB window in a 32-byte remnant, and every 512 KiB
 * read in a 64-byte one, too small to deflate. When the bytes left after a
 * full frame would be under `PREVIEW_TUNNEL_DEFLATE_MIN_BYTES`, this frame
 * leaves exactly that many instead, so the next one can be coded. The number
 * of frames is unchanged and no frame waits for credit.
 */
export function previewTunnelDeflateFrameBytes(available: number): number {
  const size = Math.min(PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES, available);
  const rest = available - size;
  return rest > 0 && rest < PREVIEW_TUNNEL_DEFLATE_MIN_BYTES
    ? available - PREVIEW_TUNNEL_DEFLATE_MIN_BYTES
    : size;
}

/**
 * The decoded payload. Throws when it is corrupt or would inflate past what
 * one raw frame may carry, so a hostile frame cannot make the reader allocate
 * more than a frame.
 */
export function inflatePreviewTunnelPayload(data: Uint8Array): Buffer {
  return inflateRawSync(data, { maxOutputLength: PREVIEW_TUNNEL_MUX_DATA_MAX_BYTES });
}

/**
 * Deflate for one stream's frames. After a frame deflate could not shrink
 * (already coded bytes, an image), the stream skips the next 2, 4, … 32
 * eligible frames before trying again; a frame that shrinks resets it. A
 * stream of incompressible bytes therefore costs a deflate on about one frame
 * in 32, and one that turns back to text is noticed within 32 frames.
 */
export class PreviewTunnelDeflateGate {
  private failures = 0;
  private skip = 0;
  /** Payloads this gate ran through deflate. */
  attempts = 0;

  /** The deflated payload to send, or null to send it raw. */
  code(data: Uint8Array): Buffer | null {
    if (data.length < PREVIEW_TUNNEL_DEFLATE_MIN_BYTES) return null;
    if (this.skip > 0) {
      this.skip -= 1;
      return null;
    }
    this.attempts += 1;
    const coded = deflatePreviewTunnelPayload(data);
    if (coded) {
      this.failures = 0;
      return coded;
    }
    this.failures = Math.min(this.failures + 1, 5);
    this.skip = 2 ** this.failures;
    return null;
  }
}
