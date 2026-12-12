import { afterEach, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compare,
  peakResidentMiB,
  percentile,
  sample,
  sampleCommand,
  seed,
  widths,
  type SampleRunner,
} from "../scripts/benchmark-receipts.js";
import { LocalReceiptStore } from "../src/client/receipts.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

async function seeded(count: number) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-receipt-bench-test-"));
  roots.push(root);
  await seed(root, count);
  return root;
}

test("percentile uses the nearest rank and two decimals", () => {
  const values = [5, 1, 4, 2, 3];
  expect(percentile(values, 0.5)).toBe("3.00");
  expect(percentile(values, 0.95)).toBe("5.00");
  expect(percentile(values, 1)).toBe("5.00");
  expect(percentile([1.234], 0.5)).toBe("1.23");
});

test("peak resident size is reported in MiB, not KiB or bytes", () => {
  // maxRSS is a high-water mark, so it cannot be below the current resident set. A
  // bytes-or-KiB mistake would put it 1,024 times too high or too low.
  const residentMiB = process.memoryUsage().rss / 1024 / 1024;
  const peak = peakResidentMiB();
  expect(peak).toBeGreaterThanOrEqual(residentMiB * 0.9);
  expect(peak).toBeLessThan(residentMiB * 64);
});

test("a sample counts every content read, bounds them by width and restores fs.readFile", async () => {
  const root = await seeded(60);
  const reference = await new LocalReceiptStore(root).list();
  const read = fs.readFile;
  const digests = new Set<string>();
  for (const width of widths) {
    const result = await sample(root, width);
    expect(fs.readFile).toBe(read);
    expect(result.reads).toBe(60);
    expect(result.peak).toBeGreaterThan(0);
    expect(result.peak).toBeLessThanOrEqual(width);
    expect(result.returned).toBe(reference.length);
    expect(result.ms).toBeGreaterThanOrEqual(0);
    expect(result.peakMiB).toBeGreaterThan(0);
    digests.add(result.digest);
  }
  expect(digests.size).toBe(1);
});

test("the --sample entry point prints one JSON sample and rejects an unknown width", async () => {
  const root = await seeded(10);
  const result = JSON.parse(await sampleCommand([root, "4"]));
  expect(result).toMatchObject({ reads: 10, returned: 10 });
  expect(result.peak).toBeLessThanOrEqual(4);
  await expect(sampleCommand([root, "3"])).rejects.toThrow("usage: --sample <root> <width>");
  await expect(sampleCommand([])).rejects.toThrow("usage: --sample <root> <width>");
});

test("compare rotates every width through each round and returns one row per width", async () => {
  const order: number[] = [];
  const runSample: SampleRunner = async (root, width) => {
    order.push(width);
    return sample(root, width);
  };
  const rows = await compare(60, { rounds: 2, runSample });
  expect(order).toEqual([1, 2, 4, 8, 2, 4, 8, 1]);
  expect(rows.map((row) => row.split("\t").slice(0, 2))).toEqual(
    widths.map((width) => ["60", String(width)]),
  );
  for (const [index, row] of rows.entries()) {
    const peakReads = Number(row.split("\t")[4]);
    expect(peakReads).toBeGreaterThan(0);
    expect(peakReads).toBeLessThanOrEqual(widths[index]);
  }
});

test("compare rejects a sample that differs from the serial reference", async () => {
  const wrongDigest: SampleRunner = async (root, width) => ({
    ...(await sample(root, width)),
    digest: "different",
  });
  await expect(compare(10, { rounds: 1, runSample: wrongDigest })).rejects.toThrow();
  const overBound: SampleRunner = async (root, width) => ({
    ...(await sample(root, width)),
    peak: width + 1,
  });
  await expect(compare(10, { rounds: 1, runSample: overBound })).rejects.toThrow();
});
