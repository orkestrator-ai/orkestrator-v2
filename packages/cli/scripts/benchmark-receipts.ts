/**
 * Run from the repository root with Bun. Only the parent seeds and removes files.
 * Each sample gets a fresh process so a preceding scan cannot set its peak RSS.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatPublicNamespace } from "@orkestrator/protocol/public-api";
import { LocalReceiptStore, type LocalReceipt } from "../src/client/receipts.js";

export const widths = [1, 2, 4, 8] as const;
export type Width = (typeof widths)[number];
const rounds = 40;
const defaultLimit = 50;

/** The all-installations path used by run receipts. Width one is the shipped implementation. */
export async function listReceipts(
  root: string,
  width: Width,
  limit = defaultLimit,
): Promise<LocalReceipt[]> {
  const store = new LocalReceiptStore(root);
  if (width === 1) return store.list(undefined, limit);

  const receipts: LocalReceipt[] = [];
  for (const installation of await fs.readdir(root).catch(() => [])) {
    const directory = path.join(root, installation);
    const names = (await fs.readdir(directory).catch(() => [] as string[])).filter((name) =>
      name.endsWith(".json"),
    );
    // Retain enumeration order for stable ties, even when a later read finishes first.
    const slots: (LocalReceipt | null)[] = names.map(() => null);
    let next = 0;
    async function worker() {
      while (next < names.length) {
        const index = next++;
        // Exercise the exact private validator without adding a shipping benchmark API.
        slots[index] = await store["readFile"](path.join(directory, names[index]));
      }
    }
    await Promise.all(Array.from({ length: Math.min(width, names.length) }, worker));
    for (const item of slots) if (item) receipts.push(item);
  }
  return receipts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit);
}

export async function seed(root: string, count: number) {
  const base = 1_790_000_000_000;
  for (const installation of ["a", "b"]) {
    await fs.mkdir(path.join(root, installation));
  }
  for (let index = 0; index < count; index++) {
    const installationId = index % 2 ? "b" : "a";
    const requestId = `request-${index}`;
    const receipt: LocalReceipt = {
      version: 1,
      installationId,
      connection: "local",
      action: "project.add",
      requestId,
      namespace: formatPublicNamespace(base, "0a1b2c3d"),
      intentDigest: createHash("sha256").update(requestId).digest("hex"),
      createdAt: new Date(base).toISOString(),
      // Four-way ties span installations and straddle the 50th result at 1,000.
      updatedAt: new Date(base + Math.floor(index / 4) * 1000).toISOString(),
    };
    const file = path.join(root, installationId, `${receipt.intentDigest}.json`);
    await fs.writeFile(file, JSON.stringify(receipt) + "\n");
    const mtime = base / 1000 - index;
    await fs.utimes(file, mtime, mtime);
  }
}

/**
 * This process's high-water resident size in MiB. `process.resourceUsage().maxRSS`
 * follows Node's `getrusage` contract and is in KiB on every platform (Bun 1.4.4
 * on macOS arm64 reported 4,560 KiB for a 4.67 MB resident set). A child's
 * `Subprocess.resourceUsage().maxRSS`, as in `container-exec-cost.ts`, is bytes.
 */
export function peakResidentMiB(): number {
  return process.resourceUsage().maxRSS / 1024;
}

export async function sample(root: string, width: Width) {
  let active = 0;
  let peak = 0;
  let reads = 0;
  const read = fs.readFile;
  // The benchmark samples in an isolated child; tests call it in process. Restored below.
  // Counts pending content reads, excluding lstat.
  fs.readFile = (async (...args: Parameters<typeof read>) => {
    reads++;
    peak = Math.max(peak, ++active);
    try {
      return await read(...args);
    } finally {
      active--;
    }
  }) as typeof read;
  try {
    const start = performance.now();
    const items = await listReceipts(root, width);
    const ms = performance.now() - start;
    const peakMiB = peakResidentMiB();
    return {
      ms,
      peakMiB,
      reads,
      peak,
      returned: items.length,
      digest: createHash("sha256").update(JSON.stringify(items)).digest("hex"),
    };
  } finally {
    fs.readFile = read;
  }
}

export type Sample = Awaited<ReturnType<typeof sample>>;
export type SampleRunner = (root: string, width: Width) => Promise<Sample>;

/** Nearest-rank percentile, formatted to two decimals. */
export function percentile(values: number[], fraction: number) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2);
}

/** Runs one sample in a fresh process so a preceding scan cannot set its peak RSS. */
export const spawnSample: SampleRunner = async (root, width) => {
  const child = Bun.spawnSync(
    [process.execPath, import.meta.path, "--sample", root, String(width)],
    {
      stderr: "inherit",
    },
  );
  assert.equal(child.exitCode, 0);
  return JSON.parse(child.stdout.toString()) as Sample;
};

/**
 * Seeds `count` receipts, times every width `rounds` times and checks each sample
 * against the serial reference. Returns one tab-separated row per width.
 */
export async function compare(
  count: number,
  options: { rounds?: number; runSample?: SampleRunner } = {},
): Promise<string[]> {
  const { rounds: roundCount = rounds, runSample = spawnSample } = options;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-receipt-bench-"));
  try {
    await seed(root, count);
    const baseline = await new LocalReceiptStore(root).list();
    const returned = Math.min(count, defaultLimit);
    assert.equal(baseline.length, returned);
    const expected = createHash("sha256").update(JSON.stringify(baseline)).digest("hex");
    const samples = widths.map(() => [] as Sample[]);
    for (let round = 0; round < roundCount; round++) {
      // Balance each variant's position on a shared host.
      for (let offset = 0; offset < widths.length; offset++) {
        const index = (round + offset) % widths.length;
        const width = widths[index];
        const result = await runSample(root, width);
        assert.equal(result.reads, count);
        assert.ok(result.peak > 0 && result.peak <= width);
        assert.equal(result.returned, returned);
        assert.equal(result.digest, expected);
        samples[index].push(result);
      }
    }
    return samples.map((group, index) => {
      const times = group.map((s) => s.ms);
      const memory = group.map((s) => s.peakMiB);
      return [
        count,
        widths[index],
        percentile(times, 0.5),
        percentile(times, 0.95),
        Math.max(...group.map((s) => s.peak)),
        percentile(memory, 0.5),
        percentile(memory, 1),
      ].join("\t");
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

/** The `--sample <root> <width>` child entry point. Prints one JSON sample. */
export async function sampleCommand(args: readonly string[]): Promise<string> {
  const width = widths.find((w) => String(w) === args[1]);
  assert.ok(args[0] && width, "usage: --sample <root> <width>");
  return JSON.stringify(await sample(args[0], width));
}

if (import.meta.main) {
  if (process.argv[2] === "--sample") {
    console.log(await sampleCommand(process.argv.slice(3)));
  } else {
    console.log(
      `Bun ${Bun.version} ${os.platform()} ${os.release()} ${os.arch()}, ${rounds} rounds`,
    );
    console.log("files\twidth\tp50_ms\tp95_ms\tpeak_reads\tp50_peak_MiB\tmax_peak_MiB");
    for (const count of [50, 1000]) for (const row of await compare(count)) console.log(row);
  }
}
