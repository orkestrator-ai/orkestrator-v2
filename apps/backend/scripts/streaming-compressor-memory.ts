/**
 * Retained memory and ratio of one streaming gzip compressor, for the
 * gateway's streaming pool (network-bytes ticket 3003):
 *
 *   mise exec -- bun apps/backend/scripts/streaming-compressor-memory.ts \
 *     [--counts 32,288] [--settings 15:8,13:7,12:6] [--chunk-bytes 16384] [--out result.json]
 *
 * Each setting is `windowBits:memLevel`. For every setting the probe opens
 * sync-flushed gzip streams at the gateway's level, cumulatively up to each
 * count, pushes a synthetic build-log burst through each (so every window
 * and hash table has been touched), forces a collection and reports the growth
 * of resident memory and of the JavaScript heap per compressor between counts.
 * Run one setting per process: allocator pages reused across settings skew it. It also reports
 * the ratio each setting gets on the same build log, written in the 2 KiB writes
 * a terminal stream makes, and on an agent-event payload.
 *
 * zlib's own tables live outside the JavaScript heap, so resident memory is the
 * figure that bounds the pool. Nothing here touches a data directory, a port or
 * a provider; output is aggregates only.
 */
import { writeFile } from "node:fs/promises";
import { constants as zlibConstants, createGzip, type Gzip } from "node:zlib";

const LEVEL = 6;
let chunkBytes = 64 * 1024;

type Setting = { windowBits: number; memLevel: number };

function parseArgs(argv: readonly string[]) {
  let counts = [32, 288];
  let settings: Setting[] = [
    { windowBits: 15, memLevel: 8 },
    { windowBits: 14, memLevel: 7 },
    { windowBits: 13, memLevel: 7 },
    { windowBits: 12, memLevel: 6 },
  ];
  let out: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === "--counts" && value) {
      counts = value.split(",").map((item) => Number.parseInt(item, 10));
      index += 1;
    } else if (flag === "--settings" && value) {
      settings = value.split(",").map((item) => {
        const [windowBits = Number.NaN, memLevel = Number.NaN] = item
          .split(":")
          .map((part) => Number.parseInt(part, 10));
        return { windowBits, memLevel };
      });
      index += 1;
    } else if (flag === "--chunk-bytes" && value) {
      chunkBytes = Number.parseInt(value, 10);
      index += 1;
    } else if (flag === "--out" && value) {
      out = value;
      index += 1;
    }
  }
  return { counts, settings, out };
}

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const random = seeded(3003);
const buildLine = (index: number) =>
  `[${String(index).padStart(5, " ")}/99999] Compiling packages/module-${Math.floor(
    random() * 40,
  )}/src/component-${Math.floor(random() * 200)}.ts ... ok (${Math.floor(random() * 90)} ms)\r\n`;

/** 4,000 build lines in 2 KiB-ish writes, as a terminal stream sees them. */
const BUILD_WRITES = Array.from({ length: 182 }, (_, write) =>
  Array.from({ length: 22 }, (_, line) => buildLine(write * 22 + line)).join(""),
);
const AGENT_WRITES = Array.from(
  { length: 200 },
  (_, index) =>
    `event: agent-state\ndata: ${JSON.stringify({
      environment_id: "probe-environment",
      logical_session_key: "env-probe:tab-1",
      agent: "claude",
      state: index % 7 === 0 ? "waiting" : "working",
      revision: index,
      summary: Array.from({ length: 6 }, () => buildLine(index)).join(""),
    })}\n\n`,
);

function open(setting: Setting): Gzip {
  return createGzip({
    level: LEVEL,
    windowBits: setting.windowBits,
    memLevel: setting.memLevel,
    flush: zlibConstants.Z_SYNC_FLUSH,
    chunkSize: chunkBytes,
  });
}

async function pushThrough(compressor: Gzip, writes: readonly string[]): Promise<number> {
  let encoded = 0;
  compressor.on("data", (chunk: Buffer) => {
    encoded += chunk.byteLength;
  });
  for (const write of writes) {
    await new Promise<void>((resolve, reject) =>
      compressor.write(write, (error) => (error ? reject(error) : resolve())),
    );
  }
  return encoded;
}

function collect() {
  for (let pass = 0; pass < 3; pass += 1) Bun.gc(true);
}

/**
 * Opens compressors cumulatively up to each count and reports the growth per
 * compressor between consecutive counts, so the runtime's fixed start-up cost
 * (the first zlib stream maps its own pages) is not charged to the pool.
 */
async function measureMemory(setting: Setting, counts: readonly number[]) {
  const compressors: Gzip[] = [];
  const warmup = open(setting);
  await pushThrough(warmup, BUILD_WRITES.slice(0, 4));
  collect();
  let previous = { count: 1, usage: process.memoryUsage() };
  const steps = [];
  for (const count of counts) {
    const added = Array.from({ length: count - compressors.length }, () => open(setting));
    compressors.push(...added);
    await Promise.all(added.map((compressor) => pushThrough(compressor, BUILD_WRITES)));
    collect();
    const usage = process.memoryUsage();
    const delta = Math.max(1, count - (previous.count === 1 ? 0 : previous.count));
    steps.push({
      count,
      rssPerCompressorKiB: Math.round((usage.rss - previous.usage.rss) / delta / 1024),
      heapPerCompressorKiB: Math.round((usage.heapUsed - previous.usage.heapUsed) / delta / 1024),
    });
    previous = { count, usage };
  }
  for (const compressor of [warmup, ...compressors]) compressor.destroy();
  return steps;
}

async function measureRatio(setting: Setting, writes: readonly string[]) {
  const source = writes.reduce((sum, write) => sum + Buffer.byteLength(write), 0);
  const compressor = open(setting);
  const encoded = await pushThrough(compressor, writes);
  compressor.destroy();
  return { sourceBytes: source, encodedBytes: encoded, ratio: +(source / encoded).toFixed(2) };
}

async function main() {
  const { counts, settings, out } = parseArgs(process.argv.slice(2));
  const results = [];
  for (const setting of settings) {
    const memory = await measureMemory(setting, counts);
    results.push({
      windowBits: setting.windowBits,
      memLevel: setting.memLevel,
      zlibDeflateStateKiB: ((1 << (setting.windowBits + 2)) + (1 << (setting.memLevel + 9))) / 1024,
      memory,
      build: await measureRatio(setting, BUILD_WRITES),
      agent: await measureRatio(setting, AGENT_WRITES),
    });
  }
  const report = { runtime: `bun ${Bun.version}`, level: LEVEL, chunkBytes, results };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (out) await writeFile(out, text);
  else process.stdout.write(text);
}

await main();
