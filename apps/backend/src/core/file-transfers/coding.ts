import { promisify } from "node:util";
import { constants, zstdCompress, zstdCompressSync, zstdDecompress } from "node:zlib";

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
const FASTEST = { params: { [constants.ZSTD_c_compressionLevel]: 1 } };
const compress = (data: Uint8Array): Promise<Buffer> => compressAsync(data, FASTEST);

const SAMPLE_BYTES = 256 * 1024;
/** How often a sample that shrinks but took too long is timed before that counts. */
const SAMPLE_TRIES = 5;
/** Samples taken again after this many blocks of one kind. */
const RESAMPLE_BLOCKS = 32;

/**
 * Whether packing this sample takes less time than the link needs for the bytes
 * it saves. Being busy can only make a measured time longer, never shorter, so
 * a time that is too long is taken again and the shortest one counts. The
 * sample is packed on this thread, for about a millisecond: a wait for a free
 * pool thread, or for this one to notice the answer, says nothing about packing.
 */
function savesTime(sample: Uint8Array, rate: number): boolean {
  for (let tries = 0; tries < SAMPLE_TRIES; tries += 1) {
    const started = performance.now();
    const packed = zstdCompressSync(sample, FASTEST);
    // Unpacking costs less than packing; both together stay under twice it.
    const cost = (2 * (performance.now() - started)) / 1000;
    const saved = sample.length - packed.length;
    // The size is the same every time, so only the time is worth a second look.
    if (saved <= 0) return false;
    if (saved / rate > cost) return true;
  }
  return false;
}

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
      this.worthwhile = savesTime(data.subarray(0, SAMPLE_BYTES), rate);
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
