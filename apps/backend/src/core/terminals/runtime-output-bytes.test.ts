import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_TERMINAL_OUTPUT_DELTA_BYTES } from "../commands/terminal.js";
import { TerminalHistory } from "./history.js";
import { TerminalRuntime } from "./runtime.js";

/**
 * A PTY chunk is decoded and measured once on its way through the runtime
 * (efficiency finding G-10). The numbers every bound uses must stay the UTF-8
 * length of the decoded text, as before: a chunk that ends inside a character
 * decodes to a replacement character, which is three bytes, not the one or
 * two raw bytes the chunk carried.
 */
const runtimes: TerminalRuntime[] = [];
const histories: TerminalHistory[] = [];
const directories: string[] = [];
afterEach(async () => {
  const finished = [
    ...runtimes.splice(0).map((runtime) => {
      runtime.shutdown();
      return runtime.history;
    }),
    ...histories.splice(0).map((history) => {
      history.shutdown();
      return history;
    }),
  ];
  // History writes land after the calls that queue them return.
  await Promise.all(finished.map((history) => history.settled()));
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

/** Multi-byte output cut at arbitrary byte offsets, as a PTY delivers it. */
function multiByteChunks(): Buffer[] {
  const source = Buffer.from("héllo → wörld 😀 ✓ ünïcode\r\n".repeat(40), "utf8");
  const chunks: Buffer[] = [];
  for (let offset = 0, size = 1; offset < source.length; size = (size % 7) + 1) {
    chunks.push(source.subarray(offset, offset + size));
    offset += size;
  }
  return chunks;
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "ork-terminal-bytes-"));
  directories.push(directory);
  return directory;
}

describe("terminal output byte accounting", () => {
  test("retains each delta at its decoded text's UTF-8 length", () => {
    const runtime = new TerminalRuntime();
    runtimes.push(runtime);
    const emitted: string[] = [];
    for (const chunk of multiByteChunks()) {
      runtime.emitOutput("session", chunk, (_event, payload) => {
        emitted.push((payload as { text: string }).text);
      });
    }
    const deltas = runtime.retainedOutputDeltas("session");
    expect(deltas.length).toBe(emitted.length);
    for (const [index, delta] of deltas.entries()) {
      expect(delta.text).toBe(emitted[index]!);
      expect(delta.bytes).toBe(Buffer.byteLength(delta.text, "utf8"));
    }
    // Split characters decode to replacement characters, counted as three bytes.
    expect(deltas.some((delta) => delta.text.includes("�"))).toBe(true);
  });

  test("evicts deltas at the same byte bound as measuring each text", () => {
    const runtime = new TerminalRuntime();
    runtimes.push(runtime);
    // Three-byte characters, enough to pass the bound several times over.
    const chunk = "→".repeat(10_000);
    const chunkBytes = Buffer.byteLength(chunk, "utf8");
    const total = Math.ceil((MAX_TERMINAL_OUTPUT_DELTA_BYTES * 2) / chunkBytes);
    for (let index = 0; index < total; index += 1) {
      runtime.emitOutput("session", chunk, () => undefined);
    }
    const deltas = runtime.retainedOutputDeltas("session");
    const retainedBytes = deltas.reduce(
      (sum, delta) => sum + Buffer.byteLength(delta.text, "utf8"),
      0,
    );
    expect(retainedBytes).toBeLessThanOrEqual(MAX_TERMINAL_OUTPUT_DELTA_BYTES);
    // The retained window is the longest suffix that fits: one more would not.
    expect(retainedBytes + chunkBytes).toBeGreaterThan(MAX_TERMINAL_OUTPUT_DELTA_BYTES);
    expect(deltas.at(-1)!.revision).toBe(total);
  });

  test("charges history admission the same as a history that measures for itself", async () => {
    const runtime = new TerminalRuntime();
    runtimes.push(runtime);
    const reference = new TerminalHistory();
    histories.push(reference);
    const configuration = {
      sessionId: "session",
      cols: 80,
      rows: 24,
      stableIdentity: "local\0environment\0tab",
    };
    runtime.history.configure({ ...configuration, dataDir: await temporaryDirectory() });
    reference.configure({ ...configuration, dataDir: await temporaryDirectory() });
    let revision = 0;
    for (const chunk of multiByteChunks()) {
      runtime.emitOutput("session", chunk, () => undefined);
      revision += 1;
      // The old path: the history measured the decoded text itself.
      reference.append("session", chunk.toString("utf8"), revision, 1);
      expect(runtime.history.stats().queuedBytes).toBe(reference.stats().queuedBytes);
      expect(runtime.history.stats().queuedChunks).toBe(reference.stats().queuedChunks);
    }
  });
});
