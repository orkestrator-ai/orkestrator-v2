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
type Width = (typeof widths)[number];
const rounds = 40;

/** The all-installations path used by run receipts. Width one is the shipped implementation. */
export async function listReceipts(
  root: string,
  width: Width,
  limit = 50,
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

async function seed(root: string, count: number) {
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

async function sample(root: string, width: Width) {
  let active = 0;
  let peak = 0;
  let reads = 0;
  const read = fs.readFile;
  // Only in the isolated sample process. Count pending content reads, excluding lstat.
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
    const peakMiB = process.resourceUsage().maxRSS / 1024;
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

type Sample = Awaited<ReturnType<typeof sample>>;

function percentile(values: number[], fraction: number) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(2);
}

async function compare(count: number) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-receipt-bench-"));
  try {
    await seed(root, count);
    const baseline = await new LocalReceiptStore(root).list();
    assert.equal(baseline.length, 50);
    const expected = createHash("sha256").update(JSON.stringify(baseline)).digest("hex");
    const samples = widths.map(() => [] as Sample[]);
    for (let round = 0; round < rounds; round++) {
      // Balance each variant's position on a shared host.
      for (let offset = 0; offset < widths.length; offset++) {
        const index = (round + offset) % widths.length;
        const width = widths[index];
        const child = Bun.spawnSync(
          [process.execPath, import.meta.path, "--sample", root, String(width)],
          { stderr: "inherit" },
        );
        assert.equal(child.exitCode, 0);
        const result: Sample = JSON.parse(child.stdout.toString());
        assert.equal(result.reads, count);
        assert.ok(result.peak > 0 && result.peak <= width);
        assert.equal(result.returned, 50);
        assert.equal(result.digest, expected);
        samples[index].push(result);
      }
    }
    for (const [index, group] of samples.entries()) {
      const times = group.map((s) => s.ms);
      const memory = group.map((s) => s.peakMiB);
      console.log(
        [
          count,
          widths[index],
          percentile(times, 0.5),
          percentile(times, 0.95),
          Math.max(...group.map((s) => s.peak)),
          percentile(memory, 0.5),
          percentile(memory, 1),
        ].join("\t"),
      );
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (process.argv[2] === "--sample") {
    const width = widths.find((w) => String(w) === process.argv[4]);
    assert.ok(width);
    console.log(JSON.stringify(await sample(process.argv[3], width)));
  } else {
    console.log(
      `Bun ${Bun.version} ${os.platform()} ${os.release()} ${os.arch()}, ${rounds} rounds`,
    );
    console.log("files\twidth\tp50_ms\tp95_ms\tpeak_reads\tp50_peak_MiB\tmax_peak_MiB");
    for (const count of [50, 1000]) await compare(count);
  }
}
