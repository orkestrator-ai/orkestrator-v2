/**
 * The numbers of the file-transfer engine, in one place
 * (docs/architecture/file-transfers.md, "Limits").
 */

const MIB = 1024 * 1024;

/**
 * One block. Large enough that a request per block costs little at 1 Gbit/s
 * (17 ms of data), small enough that a lost connection repeats little and one
 * block never holds the event loop for long.
 */
export const BLOCK_BYTES = 2 * MIB;
/** Files up to this size travel together in one bundle. */
export const BUNDLE_FILE_BYTES = 256 * 1024;
export const BUNDLE_FILES = 200;
export const BUNDLE_BYTES = 4 * MIB;
/** A bundle on the wire: its files plus its table of contents. */
export const MAX_BUNDLE_WIRE_BYTES = BUNDLE_BYTES + MIB;

/** Free space a transfer never uses on the destination's file system. */
export const FREE_SPACE_RESERVE_BYTES = 512 * MIB;
/** Bytes written between two looks at the free space. */
export const SPACE_CHECK_BYTES = 64 * MIB;

/** Without one verified byte for this long, a transfer fails (it can be continued). */
export const NO_PROGRESS_LIMIT_MS = 24 * 60 * 60_000;
/** An unfinished transfer nobody continues loses its temporary files after this. */
export const KEEP_UNFINISHED_MS = 7 * 24 * 60 * 60_000;

/** A pass lives this long after it was issued or last used. */
export const PASS_TTL_MS = 10 * 60_000;
/** How long one try of a direct route may take. */
export const ROUTE_PROBE_MS = 2_500;
/** A direct route may stay broken this long before the relay takes over. */
export const DIRECT_PATIENCE_MS = 5_000;

/** One request may stay silent this long while its machine answers others. */
export const REQUEST_STALL_MS = 60_000;

/** Times a file starts again because its source changed. */
export const MAX_SOURCE_RESTARTS = 3;
/** Times one block may arrive damaged before the route counts as broken. */
export const MAX_DAMAGED_BLOCKS = 5;

/** Blocks under way at once: the start, and the most one transfer may use. */
export const START_LANES = 4;
export const MAX_LANES = 16;
/** Data requests one machine serves at once, over all transfers. */
export const MAX_SERVED_REQUESTS = 32;

/** Blocks one answer tells the state of: 8 KiB, for 128 GiB of a file. */
export const WINDOW_BLOCKS = 65_536;
/** Bytes that may arrive without one accepted block and still count as progress. */
export const ARRIVAL_CREDIT_BYTES = MAX_LANES * BUNDLE_BYTES;

/** Files in one page of a listing. */
export const PAGE_FILES = 500;
/** Left-out paths a result names; the rest are only counted. */
export const MAX_NAMED_OMISSIONS = 100;

export const UPLOAD_PREFIX = ".orkestrator-upload-";

/** A container's helper that says nothing for this long, while asked, is given up. */
export const HELPER_SILENCE_MS = 45_000;

export function blockCount(size: number, blockBytes: number): number {
  return Math.ceil(size / blockBytes);
}

export function blockLength(size: number, blockBytes: number, block: number): number {
  return Math.min(blockBytes, size - block * blockBytes);
}
