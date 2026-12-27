/**
 * What a longer compression memory would buy and cost on a streamed turn
 * (ork-1176; results in docs/development/remote-bandwidth.md, "A longer
 * compression memory"):
 *
 *   mise exec -- bun apps/backend/scripts/stream-window-cost.ts \
 *     --guides docs/architecture [--seconds 240] [--streams 96] [--out result.json]
 *
 * The event-stream blocks are the real ones: text streamed through the push
 * acceptance fixture to a viewer that takes each change in its push frame. What
 * a long memory finds depends on the text, so there are three: `docs` is the
 * Markdown files in `--guides` (the recorded figures used this repository's
 * architecture guides), never repeated; `pseudo` is the
 * fixture's random words, which repeat no phrase; and `looped` is the first
 * 48 KiB of `docs` over and over, the most a long memory could ever find.
 * Each setting compresses the same blocks, flushed one by one as the gateway
 * does, and a decoder checks that every block can be read whole as soon as its
 * bytes arrive. Bytes per update leave out the blocks before `WARM_BYTES` have
 * passed, while a long memory is still filling.
 *
 * Memory is measured in one process per setting and side (this script starts
 * itself), as growth of resident memory per stream after each stream carried
 * every block, so its whole window has been touched. Encoders and decoders are
 * apart, because a longer memory between nodes is decoded by the command node.
 *
 * In-process fakes only: no provider, no data directory outside a temporary
 * one, and aggregates only in the output.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { parseArgs } from "node:util";
import {
  constants,
  createBrotliCompress,
  createBrotliDecompress,
  createGunzip,
  createGzip,
  createZstdCompress,
  createZstdDecompress,
} from "node:zlib";
import { SSE_COMPRESSION_CHUNK_BYTES, createStreamingGzip } from "../src/gateway-support-core.js";
import { runStreamingWire, type TextSource } from "../tests/push-acceptance-fixture.js";

type Setting = { encode: () => Duplex; decode: () => Duplex };

const chunkSize = SSE_COMPRESSION_CHUNK_BYTES;
const zstd = (level: number, params: Record<number, number> = {}): Setting => ({
  encode: () =>
    createZstdCompress({
      chunkSize,
      flush: constants.ZSTD_e_flush,
      params: {
        [constants.ZSTD_c_compressionLevel]: level,
        [constants.ZSTD_c_windowLog]: 18,
        ...params,
      },
    }),
  decode: () => createZstdDecompress({ chunkSize }),
});
const brotli = (quality: number): Setting => ({
  encode: () =>
    createBrotliCompress({
      chunkSize,
      flush: constants.BROTLI_OPERATION_FLUSH,
      params: {
        [constants.BROTLI_PARAM_QUALITY]: quality,
        [constants.BROTLI_PARAM_LGWIN]: 18,
      },
    }),
  decode: () => createBrotliDecompress({ chunkSize }),
});
const SETTINGS: Record<string, Setting> = {
  "gzip 8 KiB (shipped)": {
    encode: () => createStreamingGzip({ syncFinishFlush: true }),
    decode: () => createGunzip({ chunkSize }),
  },
  "gzip 32 KiB": {
    encode: () =>
      createGzip({
        level: 6,
        windowBits: 15,
        memLevel: 8,
        flush: constants.Z_SYNC_FLUSH,
        chunkSize,
      }),
    decode: () => createGunzip({ chunkSize }),
  },
  "zstd 256 KiB, level 1": zstd(1),
  "zstd 256 KiB, level 3": zstd(3),
  "zstd 256 KiB, level 3, small tables": zstd(3, {
    [constants.ZSTD_c_hashLog]: 14,
    [constants.ZSTD_c_chainLog]: 14,
  }),
  "zstd 256 KiB, level 6": zstd(6),
  "brotli 256 KiB, quality 4": brotli(4),
  "brotli 256 KiB, quality 5": brotli(5),
};
/**
 * Past the 256 KiB memory, and past the first round of `looped`: at 739 bytes a
 * block for some 165 characters, 48 KiB of text are about 220 KB of blocks.
 */
const WARM_BYTES = 320 * 1024;
/** Enough blocks to fill a 256 KiB memory more than once. */
const MEMORY_BLOCKS = 800;
/** Child processes measured at once: resident memory is each one's own. */
const PROBES = 6;
const TEXTS = ["docs", "pseudo", "looped"] as const;

const { values: args } = parseArgs({
  options: {
    // Given by the caller, not fixed here: no test runs this script, so a changed
    // guide is no reason for CI to run the backend's tests (`SHARD_IGNORED_PATHS`).
    guides: { type: "string" },
    seconds: { type: "string", default: "240" },
    streams: { type: "string", default: "96" },
    out: { type: "string" },
    // Set only by this script for its own child processes.
    memory: { type: "string" },
    side: { type: "string" },
    blocks: { type: "string" },
  },
});

/** Writes one block and resolves with what came out before the next is written. */
function through(stream: Duplex, output: Buffer[], input: string | Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    stream.write(input, (error) => {
      if (error) return reject(error);
      // A transform reports a write done before its last chunk is read.
      setImmediate(() => resolve(Buffer.concat(output.splice(0))));
    });
  });
}

function collecting(stream: Duplex): { stream: Duplex; output: Buffer[] } {
  const output: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => output.push(chunk));
  return { stream, output };
}

/** How many of `blocks` pass before every memory measured here is full. */
function warmBlocks(blocks: readonly string[]): number {
  let bytes = 0;
  const warm = blocks.findIndex((block) => (bytes += Buffer.byteLength(block)) >= WARM_BYTES) + 1;
  if (warm === 0 || warm === blocks.length) {
    throw new Error("The stream ends before its memory is full; raise --seconds");
  }
  return warm;
}

async function measureBytes(setting: Setting, blocks: readonly string[]) {
  const encoder = collecting(setting.encode());
  const decoder = collecting(setting.decode());
  const sizes: number[] = [];
  let heldBlocks = 0;
  let encodeMs = 0;
  for (const block of blocks) {
    const startedAt = performance.now();
    const coded = await through(encoder.stream, encoder.output, block);
    encodeMs += performance.now() - startedAt;
    sizes.push(coded.byteLength);
    const decoded = await through(decoder.stream, decoder.output, coded);
    if (decoded.toString("utf8") !== block) heldBlocks += 1;
  }
  encoder.stream.destroy();
  decoder.stream.destroy();
  const steady = sizes.slice(warmBlocks(blocks));
  return {
    bytesPerUpdate: Math.round(steady.reduce((sum, size) => sum + size, 0) / steady.length),
    // Includes the event loop turns around each write, so compare, do not quote.
    encodeUsPerUpdate: Math.round((encodeMs * 1_000) / blocks.length),
    heldBlocks,
  };
}

async function measureMemory(setting: Setting, side: string, blocks: readonly string[]) {
  const coded: Buffer[] = [];
  if (side === "decode") {
    const encoder = collecting(setting.encode());
    for (const block of blocks) coded.push(await through(encoder.stream, encoder.output, block));
    encoder.stream.destroy();
  }
  const inputs = side === "decode" ? coded : blocks;
  const open = side === "decode" ? setting.decode : setting.encode;
  const streams: Duplex[] = [];
  const grow = async (count: number) => {
    for (let index = 0; index < count; index += 1) {
      const next = collecting(open());
      streams.push(next.stream);
      for (const input of inputs) await through(next.stream, next.output, input);
    }
    for (let pass = 0; pass < 3; pass += 1) Bun.gc(true);
    return process.memoryUsage().rss;
  };
  // The first streams map the codec's own pages and grow the runtime's heap; with
  // fewer than this the same setting read anywhere from 320 to 580 KiB.
  const before = await grow(32);
  const count = Number(args.streams);
  const after = await grow(count);
  for (const stream of streams) stream.destroy();
  return Math.round((after - before) / count / 1024);
}

/** The Markdown files of a directory as one text; ASCII, so a character is a byte. */
async function guides(directory: string): Promise<string> {
  const names = (await readdir(directory)).filter((name) => name.endsWith(".md")).sort();
  if (names.length === 0) throw new Error(`No Markdown files in ${directory}`);
  const texts = await Promise.all(
    names.map((name) => readFile(path.join(directory, name), "utf8")),
  );
  return texts.join("\n").replaceAll(/[^\n\x20-\x7e]/g, "");
}

function reading(text: string): TextSource {
  let at = 0;
  return {
    take(length) {
      let taken = "";
      while (taken.length < length) {
        const part = text.slice(at, at + length - taken.length);
        taken += part;
        at = (at + part.length) % text.length;
      }
      return taken;
    },
  };
}

async function streamed(prose: true | TextSource): Promise<string[]> {
  const blocks: string[] = [];
  await runStreamingWire({
    seconds: Number(args.seconds),
    viewer: { inline: true },
    stack: { prose },
    onStreamBlock: (block) => blocks.push(`${block}\n\n`),
  });
  return blocks;
}

async function memoryOf(name: string, side: string, file: string): Promise<number> {
  const flags = ["--memory", name, "--side", side, "--blocks", file, "--streams", args.streams];
  const child = Bun.spawn([process.execPath, import.meta.path, ...flags], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const text = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) throw new Error(`Measuring ${name} (${side}) failed`);
  return Number(text.trim());
}

if (args.memory && args.side && args.blocks) {
  const blocks = JSON.parse(await readFile(args.blocks, "utf8")) as string[];
  const kib = await measureMemory(SETTINGS[args.memory]!, args.side, blocks);
  process.stdout.write(`${kib}\n`);
} else {
  if (!args.guides) throw new Error("Pass --guides <directory of Markdown files>");
  const text = await guides(args.guides);
  const sources = {
    docs: reading(text),
    pseudo: true as const,
    looped: reading(text.slice(0, 48 * 1024)),
  };
  const directory = await mkdtemp(path.join(os.tmpdir(), "stream-window-"));
  try {
    const results: Record<string, Record<string, unknown>> = {};
    const updates: Record<string, unknown> = {};
    for (const name of TEXTS) {
      const blocks = await streamed(sources[name]);
      const source = blocks.reduce((sum, block) => sum + Buffer.byteLength(block), 0);
      updates[name] = {
        count: blocks.length,
        bytes: Math.round(source / blocks.length),
        leftOut: warmBlocks(blocks),
      };
      for (const [setting, codec] of Object.entries(SETTINGS)) {
        (results[setting] ??= {})[name] = await measureBytes(codec, blocks);
      }
      if (name === "docs") {
        const kept = JSON.stringify(blocks.slice(0, MEMORY_BLOCKS));
        await writeFile(path.join(directory, "blocks.json"), kept);
      }
    }
    const probes = Object.keys(SETTINGS).flatMap((name) => [
      { name, side: "encode", field: "encoderKiB" },
      { name, side: "decode", field: "decoderKiB" },
    ]);
    const probe = async () => {
      for (let next = probes.shift(); next; next = probes.shift()) {
        const file = path.join(directory, "blocks.json");
        results[next.name]![next.field] = await memoryOf(next.name, next.side, file);
      }
    };
    await Promise.all(Array.from({ length: PROBES }, probe));
    const report = { runtime: `bun ${Bun.version}`, uncompressed: updates, results };
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (args.out) await writeFile(args.out, json);
    process.stdout.write(json);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
