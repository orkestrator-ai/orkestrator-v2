import type { CodedData } from "./coding.js";
import type { SourceFile } from "./files.js";

/**
 * The two ends of a transfer as the pump sees them. Each has two forms: the
 * end on this machine (`source-end.ts`, `destination-end.ts`) and one on
 * another machine, over the data route (`remote-ends.ts`). A file is named by
 * its number in the transfer's list, never by its path.
 */

export interface Block extends CodedData {
  /** SHA-256 of the decoded bytes. */
  hash: string;
}

export interface BundleEntry {
  file: number;
  size: number;
  sha256: string;
  executable: boolean;
}

/** Several small whole files, their bytes one after another. */
export interface Bundle extends CodedData {
  entries: BundleEntry[];
}

/** A found file that is gone by now is left out rather than an error. */
export type OpenedSource = SourceFile | { gone: true };

export interface DigestAnswer {
  /** Present once the whole file is hashed. */
  sha256?: string;
  /** Bytes hashed so far. */
  at: number;
}

export interface TransferSource {
  open(file: number, signal: AbortSignal): Promise<OpenedSource>;
  /** `rate` is what the link carries now, to decide about compressing. */
  block(
    file: number,
    version: string,
    block: number,
    rate: number,
    signal: AbortSignal,
  ): Promise<Block>;
  /** The given small files; one that cannot be bundled is left out. */
  bundle(files: readonly number[], rate: number, signal: AbortSignal): Promise<Bundle>;
  /** Answers within about 20 s, finished or not. */
  digest(file: number, version: string, signal: AbortSignal): Promise<DigestAnswer>;
}

export interface PendingFile {
  file: number;
  size: number;
}

/**
 * The state of up to `WINDOW_BLOCKS` blocks from `at` on, a multiple of that:
 * one bit each, set for those verified already.
 */
export interface BlockWindow {
  at: number;
  have: Uint8Array;
}

export type Begun =
  | { state: "settled" }
  /** Not ready within the time an answer may take: ask again. */
  | { state: "working" }
  /** With the first window that misses a block, as `window` answers. */
  | ({ state: "open" } & BlockWindow);

export type Committed = { state: "settled" | "incomplete" | "hashing"; at?: number };

export interface TransferDestination {
  /** Files after `after` that are not settled, in order. */
  pending(after: number, signal: AbortSignal): Promise<PendingFile[]>;
  begin(file: number, info: SourceFile, signal: AbortSignal): Promise<Begun>;
  /**
   * The first window of an open file from block `from` on that misses a
   * block; an empty one, after the last block, when none does.
   */
  window(file: number, version: string, from: number, signal: AbortSignal): Promise<BlockWindow>;
  write(
    file: number,
    version: string,
    block: number,
    data: Block,
    rate: number,
    signal: AbortSignal,
  ): Promise<void>;
  /** Checks every file of the bundle and puts each in place. */
  bundle(bundle: Bundle, rate: number, signal: AbortSignal): Promise<void>;
  commit(file: number, version: string, sha256: string, signal: AbortSignal): Promise<Committed>;
  /** The source no longer has a file it found when listing. */
  gone(file: number, signal: AbortSignal): Promise<void>;
}

export function hasBit(bits: Uint8Array, index: number): boolean {
  return ((bits[index >> 3] ?? 0) & (1 << (index & 7))) !== 0;
}

export function setBit(bits: Uint8Array, index: number): void {
  bits[index >> 3]! |= 1 << (index & 7);
}

/** Waits for a promise, at most `ms`; undefined when it is not settled then. */
export async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One answer to a question that may take longer than a request should. */
export const LONG_ANSWER_MS = 20_000;
