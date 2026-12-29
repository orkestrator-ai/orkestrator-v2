import { afterAll, describe, expect, test } from "bun:test";

import { BlockState, type RecordedBlocks } from "./block-state.js";
import { DestinationEnd } from "./destination-end.js";
import type { TransferDestination, TransferSource } from "./ends.js";
import { MIB, TransferFixture, withMethods } from "./engine-test-support.js";
import type { SourceFile } from "./files.js";
import { FolderDestination } from "./folder-files.js";
import { stopHashing } from "./hashing.js";
import { BLOCK_BYTES, blockCount, blockLength, WINDOW_BLOCKS } from "./limits.js";
import { pump } from "./pump.js";
import { SpaceBook } from "./space.js";

/** Files of a size no test can write: what is known of their blocks stays small. */

const never = new AbortController().signal;
const TIB = 1024 * 1024 * MIB;
afterAll(stopHashing);

/** A journal that has every block but these. */
function allBut(count: number, missing: readonly number[]): RecordedBlocks {
  const within = (from: number, to: number) =>
    missing.filter((block) => block >= from && block < Math.min(to, count));
  return {
    list: (from, to) => {
      const gone = new Set(within(from, to));
      return Array.from({ length: to - from }, (_, index) => from + index).filter(
        (block) => !gone.has(block),
      );
    },
    count: (from, to) => to - from - within(from, to).length,
  };
}

const none: RecordedBlocks = { list: () => [], count: () => 0 };

describe("the blocks of a very large file", () => {
  test("are told a window at a time, from the first that misses one", async () => {
    const size = 100 * TIB + 5;
    const count = blockCount(size, BLOCK_BYTES);
    const missing = [3 * WINDOW_BLOCKS + 7, count - 1];
    const state = await BlockState.read(size, allBut(count, missing));
    expect(state.next).toBe(missing[0]!);
    expect(state.bytes).toBe(size - BLOCK_BYTES - 5);

    const first = await state.windowFrom(0);
    expect(first.at).toBe(3 * WINDOW_BLOCKS);
    expect(first.have).toHaveLength(WINDOW_BLOCKS / 8);
    expect(state.has(missing[0]! - 1)).toBe(true);
    expect(state.has(missing[0]!)).toBe(false);
    state.add(missing[0]!);
    expect(state.next).toBe(count - 1);
    expect(state.complete).toBe(false);

    const last = await state.windowFrom(first.at + WINDOW_BLOCKS);
    expect(last.at + WINDOW_BLOCKS).toBeGreaterThanOrEqual(count);
    state.add(count - 1);
    expect(state.complete).toBe(true);
    expect(state.bytes).toBe(size);
    expect(await state.windowFrom(0)).toEqual({ at: count, have: new Uint8Array() });
  });

  test("of a window that became whole are not told again while an earlier one misses some", async () => {
    const count = 2 * WINDOW_BLOCKS + 3;
    const late = [WINDOW_BLOCKS + 9, count - 1];
    const state = await BlockState.read(count * BLOCK_BYTES, allBut(count, [5, ...late]));
    for (const block of late) state.add(block);
    expect(state.next).toBe(5);
    expect((await state.windowFrom(0)).at).toBe(0);
    expect(await state.windowFrom(WINDOW_BLOCKS)).toEqual({ at: count, have: new Uint8Array() });
  });

  test("fit one small answer when the file is begun", async () => {
    const fixture = new TransferFixture();
    try {
      const size = 100 * TIB;
      const { journal } = fixture;
      journal.saveEnd("t", "destination", {}, 0);
      journal.addFiles("t", "destination", [{ file: 0, path: "huge", size, executable: false }]);
      const files = new FolderDestination({ root: async () => fixture.to });
      const end = new DestinationEnd(
        "t",
        journal,
        withMethods(files, {
          space: async (paths) => paths.map(() => ({ free: 200 * TIB, volume: "v" })),
        }),
        new SpaceBook({ reserve: 0 }),
        { existing: "fail" },
      );
      await end.seal();
      const begun = await end.begin(0, { size, version: "v", executable: false });
      if (begun.state !== "open") throw new Error(begun.state);
      expect(begun.at).toBe(0);
      expect(begun.have).toHaveLength(WINDOW_BLOCKS / 8);
      const later = await end.window(0, "v", 5 * WINDOW_BLOCKS);
      expect(later.at).toBe(5 * WINDOW_BLOCKS);
      expect(later.have).toHaveLength(WINDOW_BLOCKS / 8);
      await end.discard();
    } finally {
      await fixture.dispose();
    }
  });

  test("are asked for as the pump gets there, and only the missing ones are sent", async () => {
    const count = 4 * WINDOW_BLOCKS + 100;
    const size = count * BLOCK_BYTES - 1;
    const missing = [5, WINDOW_BLOCKS - 1, 2 * WINDOW_BLOCKS + 3, count - 1];
    const state = await BlockState.read(size, allBut(count, missing));
    const info: SourceFile = { size, version: "v", executable: false };
    const source: TransferSource = {
      open: async () => info,
      block: async (_file, _version, block) => ({
        data: new Uint8Array(),
        size: blockLength(size, BLOCK_BYTES, block),
        coding: "identity",
        hash: "",
      }),
      bundle: async () => ({ entries: [], data: new Uint8Array(), size: 0, coding: "identity" }),
      digest: async () => ({ sha256: "", at: size }),
    };
    const written: number[] = [];
    let windows = 0;
    const destination: TransferDestination = {
      pending: async (after) => (after < 0 ? [{ file: 0, size }] : []),
      begin: async () => ({ state: "open", ...(await state.windowFrom(0)) }),
      window: async (_file, _version, from) => {
        windows += 1;
        return state.windowFrom(from);
      },
      write: async (_file, _version, block) => {
        written.push(block);
        state.add(block);
      },
      bundle: async () => undefined,
      commit: async () => ({ state: state.complete ? "settled" : "incomplete" }),
      gone: async () => undefined,
    };
    await pump({ source, destination, signal: never });
    expect(written.toSorted((a, b) => a - b)).toEqual(missing);
    // The complete ones in between are not even asked for.
    expect(windows).toBeLessThanOrEqual(3);
  });

  test("a new one starts with nothing", async () => {
    const state = await BlockState.read(5, none);
    expect(state).toMatchObject({ count: 1, bytes: 0, next: 0, complete: false });
    expect((await BlockState.read(0, none)).complete).toBe(true);
  });
});
