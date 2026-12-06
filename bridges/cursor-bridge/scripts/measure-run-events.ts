/**
 * Efficiency item 2006, B-1: bytes read, bytes written and fsyncs per Cursor
 * stream update, for the SDK's own `runEvents.append` and for the bridge's
 * append-only writer (`src/run-event-log.ts`), at a `run_events.ndjson` of
 * about 1 MB and 10 MB. No provider and no SDK run: the store is driven
 * directly with the event shape a stream update appends.
 *
 *   bun bridges/cursor-bridge/scripts/measure-run-events.ts
 *
 * Bytes come from `/proc/self/io` (`rchar`, `wchar`: every byte this process
 * passed through read and write calls), so the script runs on Linux only.
 * fsyncs are counted by wrapping `fs.fsync` (the SDK's rewrite) and the
 * writer's own I/O seam (`fdatasync`). Writes temporary files under the OS
 * temporary directory and removes them.
 */
import fs from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Counted before the SDK loads; its file helper calls `fs.fsync` at call time.
let fsyncs = 0;
const originalFsync = fs.fsync;
(fs as { fsync: typeof fs.fsync }).fsync = ((fd: number, callback: (error: unknown) => void) => {
  fsyncs += 1;
  return originalFsync(fd, callback);
}) as typeof fs.fsync;

const { JsonlLocalAgentStore, LOCAL_RUN_STREAM_EVENT_TYPE, createSdkMessageRunStreamEvent } =
  await import("@cursor/sdk");
const { RUN_EVENTS_FILE, defaultRunEventLogIo, withAppendOnlyRunEvents } =
  await import("../src/run-event-log.js");

const UPDATES = 50;

async function io(): Promise<{ read: number; written: number }> {
  const text = await readFile("/proc/self/io", "utf8");
  const field = (name: string) => Number(new RegExp(`^${name}: (\\d+)$`, "m").exec(text)?.[1]);
  return { read: field("rchar"), written: field("wchar") };
}

function delta(runId: string, index: number) {
  return {
    runId,
    eventType: LOCAL_RUN_STREAM_EVENT_TYPE,
    payload: createSdkMessageRunStreamEvent({
      type: "assistant",
      agent_id: "agent-measure",
      run_id: runId,
      message: {
        role: "assistant",
        content: [{ type: "text", text: `token ${index} `.repeat(4) }],
      },
    }),
  };
}

/** A file of earlier runs' events, written in the SDK's record shape. */
async function seedFile(path: string, targetBytes: number): Promise<number> {
  const lines: string[] = [];
  let bytes = 0;
  for (let index = 0; bytes < targetBytes; index += 1) {
    const runId = `history-${Math.floor(index / 500)}`;
    const seq = (index % 500) + 1;
    const line = JSON.stringify({
      runId,
      seq,
      offset: String(seq),
      eventType: LOCAL_RUN_STREAM_EVENT_TYPE,
      payload: delta(runId, index).payload,
      payloadRef: null,
      idempotencyKey: null,
      createdAt: new Date(0).toISOString(),
    });
    lines.push(line);
    bytes += Buffer.byteLength(line) + 1;
  }
  await writeFile(path, `${lines.join("\n")}\n`);
  return bytes;
}

interface Result {
  writer: string;
  fileBytes: number;
  firstRead: number;
  firstWritten: number;
  firstFsyncs: number;
  newRunRead: number;
  steadyRead: number;
  steadyWritten: number;
  steadyFsyncs: number;
}

async function measure(writer: "sdk" | "append-only", targetBytes: number): Promise<Result> {
  const root = await mkdtemp(join(tmpdir(), "cursor-run-events-measure-"));
  try {
    const path = join(root, RUN_EVENTS_FILE);
    const fileBytes = await seedFile(path, targetBytes);
    let datasyncs = 0;
    const base = new JsonlLocalAgentStore(root);
    const store =
      writer === "sdk"
        ? base
        : withAppendOnlyRunEvents(base, root, {
            async appendLine(target: string, line: string) {
              datasyncs += 1;
              await defaultRunEventLogIo.appendLine(target, line);
            },
            repairTail: (target: string) => defaultRunEventLogIo.repairTail(target),
          });
    const sample = async (runId: string, index: number) => {
      const before = await io();
      const syncsBefore = fsyncs + datasyncs;
      await store.runEvents.append(delta(runId, index));
      const after = await io();
      // Includes the counter read overhead.
      return {
        read: after.read - before.read,
        written: after.written - before.written,
        syncs: fsyncs + datasyncs - syncsBefore,
      };
    };
    const first = await sample("run-live", 0);
    const newRuns = 10;
    let newRunRead = 0;
    const steady = { read: 0, written: 0, syncs: 0 };
    for (let index = 1; index <= UPDATES; index += 1) {
      if (index % (UPDATES / newRuns) === 0) {
        newRunRead += (await sample(`new-run-${index}`, 0)).read;
      }
      const one = await sample("run-live", index);
      steady.read += one.read;
      steady.written += one.written;
      steady.syncs += one.syncs;
    }
    if ((await stat(path)).size < fileBytes) throw new Error("the file shrank");
    return {
      writer,
      fileBytes,
      firstRead: first.read,
      firstWritten: first.written,
      firstFsyncs: first.syncs,
      newRunRead: Math.round(newRunRead / newRuns),
      steadyRead: Math.round(steady.read / UPDATES),
      steadyWritten: Math.round(steady.written / UPDATES),
      steadyFsyncs: steady.syncs / UPDATES,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const results: Result[] = [];
for (const target of [1_000_000, 10_000_000]) {
  for (const writer of ["sdk", "append-only"] as const) {
    results.push(await measure(writer, target));
  }
}
console.log(
  "| Writer | File | First update: read / written / fsyncs | New run after startup (mean of 10): read | Each later update (mean of 50): read / written / fsyncs |",
);
console.log("| --- | --- | --- | --- | --- |");
for (const result of results) {
  console.log(
    `| ${result.writer} | ${(result.fileBytes / 1_000_000).toFixed(1)} MB | ` +
      `${result.firstRead} B / ${result.firstWritten} B / ${result.firstFsyncs} | ${result.newRunRead} B | ` +
      `${result.steadyRead} B / ${result.steadyWritten} B / ${result.steadyFsyncs} |`,
  );
}
