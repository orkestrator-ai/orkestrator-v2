import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";

import { Compressor, decode } from "./coding.js";
import { MIB, noise } from "./engine-test-support.js";

const SLOW_LINK = 10 * MIB;
const text = Buffer.from("the same words again and again, as text often has them\n".repeat(20_000));

afterEach(() => mock.restore());

/**
 * A clock on which the nth packing of a sample takes `takes(n)` ms. It is read
 * once before and once after each, and answers how often a sample was packed.
 */
function packingTakes(takes: (sample: number) => number): () => number {
  let now = 0;
  let reads = 0;
  spyOn(performance, "now").mockImplementation(() => {
    if (reads % 2 === 1) now += takes((reads - 1) / 2);
    reads += 1;
    return now;
  });
  return () => reads / 2;
}

describe("whether a block is compressed", () => {
  test("a busy moment during the sample does not switch it off", async () => {
    const samples = packingTakes((sample) => (sample === 0 ? 500 : 1));
    const compressor = new Compressor();
    for (let block = 0; block < 32; block += 1) {
      const coded = await compressor.encode(text, SLOW_LINK);
      expect(coded.coding).toBe("zstd");
      expect(coded.data.length).toBeLessThan(text.length / 4);
      if (block === 0) expect(Buffer.from(await decode(coded)).equals(text)).toBe(true);
    }
    expect(samples()).toBe(2);
  });

  test("a machine that always packs slower than the link carries sends it as it is", async () => {
    const samples = packingTakes(() => 500);
    const compressor = new Compressor();
    for (let block = 0; block < 32; block += 1)
      expect((await compressor.encode(text, SLOW_LINK)).coding).toBe("identity");
    // Asked once for all of these blocks.
    expect(samples()).toBe(5);
    // The same machine on a link that is slower still.
    expect((await new Compressor().encode(text, MIB / 8)).coding).toBe("zstd");
  });

  test("what does not shrink is sampled once, however busy the machine is", async () => {
    const samples = packingTakes(() => 500);
    expect((await new Compressor().encode(noise(MIB), SLOW_LINK)).coding).toBe("identity");
    expect(samples()).toBe(1);
  });

  test("without a known rate nothing is measured", async () => {
    const samples = packingTakes(() => 1);
    expect((await new Compressor().encode(text, 0)).coding).toBe("identity");
    expect(samples()).toBe(0);
  });
});
