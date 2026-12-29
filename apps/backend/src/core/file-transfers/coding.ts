import { promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";

import { TransferError } from "./errors.js";

/** How a block's bytes travel. */
export type Coding = "identity" | "zstd";

export interface CodedData {
  data: Uint8Array;
  coding: Coding;
  /** Bytes once decoded. */
  size: number;
}

const compressAsync = promisify(zstdCompress);
const decompressAsync = promisify(zstdDecompress);
const compress = (data: Uint8Array): Promise<Buffer> =>
  compressAsync(data, { params: { [constants.ZSTD_c_compressionLevel]: 1 } });

const SAMPLE_BYTES = 256 * 1024;
/** Samples taken again after this many blocks of one kind. */
const RESAMPLE_BLOCKS = 32;

/**
 * Compresses only while that saves time on this link: a sample must compress
 * faster than the link would carry the bytes it saves. Data that is already
 * compressed fails the first sample and is sent as it is; a later sample
 * notices when the data changes.
 */
export class Compressor {
  private worthwhile = false;
  private untilSample = 0;

  /** `rate`: what the link carries, in bytes per second; 0 when not known yet. */
  async encode(data: Uint8Array, rate: number): Promise<CodedData> {
    const plain: CodedData = { data, coding: "identity", size: data.length };
    if (rate <= 0 || data.length < 1024) return plain;
    if (this.untilSample <= 0) {
      this.untilSample = RESAMPLE_BLOCKS;
      const sample = data.subarray(0, SAMPLE_BYTES);
      const started = performance.now();
      const packed = await compress(sample);
      // Unpacking costs less than packing; both together stay under twice it.
      const cost = (2 * (performance.now() - started)) / 1000;
      this.worthwhile = (sample.length - packed.length) / rate > cost;
    }
    this.untilSample -= 1;
    if (!this.worthwhile) return plain;
    const packed = await compress(data);
    if (packed.length >= data.length * 0.97) {
      this.worthwhile = false;
      return plain;
    }
    return { data: packed, coding: "zstd", size: data.length };
  }
}

/** The bytes, or a `damaged` error; never more than announced. */
export async function decode(coded: CodedData): Promise<Uint8Array> {
  if (coded.coding === "identity") {
    if (coded.data.length !== coded.size) throw damaged();
    return coded.data;
  }
  let data: Uint8Array;
  try {
    data = await decompressAsync(coded.data, { maxOutputLength: Math.max(1, coded.size) });
  } catch {
    throw damaged();
  }
  if (data.length !== coded.size) throw damaged();
  return data;
}

export function damaged(): TransferError {
  return new TransferError("damaged", "damaged-block", "A block arrived damaged.");
}
