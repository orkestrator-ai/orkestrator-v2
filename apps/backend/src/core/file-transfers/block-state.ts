import { hasBit, setBit, type BlockWindow } from "./ends.js";
import { BLOCK_BYTES, blockCount, blockLength, WINDOW_BLOCKS } from "./limits.js";

/** The journal's side of one file's blocks. */
export interface RecordedBlocks {
  /** The recorded blocks from `from` to before `to`. */
  list(from: number, to: number): number[];
  count(from: number, to: number): number;
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Which blocks of an open file are verified. Only the windows between the
 * first missing block and the last one written are in memory, so a file of
 * any size costs a few KiB; the journal knows the rest.
 */
export class BlockState {
  readonly count: number;
  /** Verified bytes. */
  bytes = 0;
  /** The first block still missing. */
  next = 0;
  private readonly windows = new Map<number, Uint8Array>();

  private constructor(
    readonly size: number,
    private readonly recorded: RecordedBlocks,
  ) {
    this.count = blockCount(size, BLOCK_BYTES);
  }

  /** What the journal has of the file, read a window at a time. */
  static async read(size: number, recorded: RecordedBlocks): Promise<BlockState> {
    const state = new BlockState(size, recorded);
    const { count } = state;
    let blocks = 0;
    for (let from = 0; from < count; from += WINDOW_BLOCKS) {
      const to = Math.min(count, from + WINDOW_BLOCKS);
      const found = recorded.count(from, to);
      blocks += found;
      if (state.next === from && found === to - from) state.next = to;
      if (to < count) await turn();
    }
    state.bytes = blocks * BLOCK_BYTES;
    if (count > 0 && recorded.count(count - 1, count) === 1)
      state.bytes -= BLOCK_BYTES - blockLength(size, BLOCK_BYTES, count - 1);
    state.advance();
    return state;
  }

  get complete(): boolean {
    return this.next >= this.count;
  }

  has(block: number): boolean {
    return block < this.next || hasBit(this.window(block), block % WINDOW_BLOCKS);
  }

  add(block: number): void {
    if (this.has(block)) return;
    setBit(this.window(block), block % WINDOW_BLOCKS);
    this.bytes += blockLength(this.size, BLOCK_BYTES, block);
    this.advance();
  }

  private window(block: number): Uint8Array {
    const from = block - (block % WINDOW_BLOCKS);
    let bits = this.windows.get(from);
    if (!bits) {
      const to = Math.min(this.count, from + WINDOW_BLOCKS);
      bits = new Uint8Array(Math.ceil((to - from) / 8));
      for (const each of this.recorded.list(from, to)) setBit(bits, each - from);
      this.windows.set(from, bits);
    }
    return bits;
  }

  private advance(): void {
    while (this.next < this.count) {
      const at = this.next % WINDOW_BLOCKS;
      if (at === 0 && !this.windows.has(this.next)) {
        // A window that is whole in the journal is passed without reading it.
        const to = Math.min(this.count, this.next + WINDOW_BLOCKS);
        if (this.recorded.count(this.next, to) === to - this.next) {
          this.next = to;
          continue;
        }
      }
      if (!hasBit(this.window(this.next), at)) break;
      this.next += 1;
    }
    for (const from of this.windows.keys())
      if (Math.min(this.count, from + WINDOW_BLOCKS) <= this.next) this.windows.delete(from);
  }

  /** Whether a block of the window is missing; one in memory knows more than the journal. */
  private misses(from: number, to: number): boolean {
    const bits = this.windows.get(from);
    if (!bits) return this.recorded.count(from, to) < to - from;
    const whole = (to - from) >> 3;
    for (let index = 0; index < whole; index += 1) if (bits[index] !== 0xff) return true;
    for (let block = whole * 8; block < to - from; block += 1)
      if (!hasBit(bits, block)) return true;
    return false;
  }

  /** The first window from `from` on that misses a block; an empty one after the last. */
  async windowFrom(from: number): Promise<BlockWindow> {
    if (this.complete) return { at: this.count, have: new Uint8Array() };
    const first = Math.max(from, this.next);
    for (let at = first - (first % WINDOW_BLOCKS); at < this.count; at += WINDOW_BLOCKS) {
      const to = Math.min(this.count, at + WINDOW_BLOCKS);
      if (this.misses(at, to)) return { at, have: this.window(at).slice() };
      await turn();
    }
    return { at: this.count, have: new Uint8Array() };
  }
}
