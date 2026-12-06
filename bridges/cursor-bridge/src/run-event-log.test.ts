/**
 * The append-only run-event writer (efficiency item 2006, B-1) against the
 * SDK's own JSONL store: same records, same sequence and idempotency rules,
 * one appended line per event, and the SDK's readers find what it wrote.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JsonlLocalAgentStore,
  LOCAL_RUN_STREAM_EVENT_TYPE,
  createSdkMessageRunStreamEvent,
  decodeLocalRunStreamEvent,
  type LocalAgentRunEventDocument,
  type LocalAgentStore,
  type SDKMessage,
} from "@cursor/sdk";
import {
  MAX_TRACKED_RUNS,
  RUN_EVENTS_FILE,
  RunEventAppendLog,
  defaultRunEventLogIo,
  withAppendOnlyRunEvents,
  writeRunEventLine,
  type RunEventLogIo,
} from "./run-event-log.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cursor-run-events-"));
  roots.push(root);
  return root;
}

function countingIo(): RunEventLogIo & { appends: number; repairs: number } {
  const io = {
    appends: 0,
    repairs: 0,
    async appendLine(path: string, line: string) {
      io.appends += 1;
      await defaultRunEventLogIo.appendLine(path, line);
    },
    async repairTail(path: string) {
      io.repairs += 1;
      return defaultRunEventLogIo.repairTail(path);
    },
  };
  return io;
}

function message(runId: string, index: number): SDKMessage {
  switch (index % 4) {
    case 0:
      return {
        type: "assistant",
        agent_id: "agent-1",
        run_id: runId,
        message: { role: "assistant", content: [{ type: "text", text: `delta ${index} "q" é` }] },
      };
    case 1:
      return { type: "thinking", agent_id: "agent-1", run_id: runId, text: `thinking ${index}` };
    case 2:
      return {
        type: "tool_call",
        agent_id: "agent-1",
        run_id: runId,
        call_id: `call-${index}`,
        name: "shell",
        status: "running",
        args: { command: `echo ${index}\nnext` },
      };
    default:
      return { type: "status", agent_id: "agent-1", run_id: runId, status: "RUNNING" };
  }
}

function event(runId: string, index: number, idempotencyKey?: string) {
  return {
    runId,
    eventType: LOCAL_RUN_STREAM_EVENT_TYPE,
    payload: createSdkMessageRunStreamEvent(message(runId, index)),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

/** Everything a reader sees except the wall-clock timestamp. */
function comparable(document: LocalAgentRunEventDocument) {
  const { createdAt, ...rest } = document;
  expect(typeof createdAt).toBe("number");
  return rest;
}

/** Read a run the way the SDK's stream drain and recovery do: paged `list`. */
async function replay(store: LocalAgentStore, runId: string, limit = 3) {
  const documents: LocalAgentRunEventDocument[] = [];
  let afterOffset: string | undefined;
  do {
    const page = await store.runEvents.list({
      runId,
      limit,
      ...(afterOffset ? { afterOffset } : {}),
    });
    documents.push(...page.items);
    afterOffset = page.nextOffset;
  } while (afterOffset);
  return documents;
}

async function lines(root: string): Promise<string[]> {
  const content = await readFile(join(root, RUN_EVENTS_FILE), "utf8");
  return content.split("\n").filter((line) => line.length > 0);
}

describe("append-only run events", () => {
  test("N stream updates append N lines and never rewrite the file", async () => {
    const root = await tempRoot();
    const io = countingIo();
    const store = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root, io);
    const path = join(root, RUN_EVENTS_FILE);
    await store.runEvents.append(event("run-1", 0));
    const inode = (await stat(path)).ino;
    let previous = await readFile(path, "utf8");
    for (let index = 1; index < 25; index += 1) {
      await store.runEvents.append(event(index % 2 ? "run-1" : "run-2", index));
      const current = await readFile(path, "utf8");
      // Only ever appended to: what was there is a prefix of what is there.
      expect(current.startsWith(previous)).toBe(true);
      expect(current.split("\n").filter(Boolean)).toHaveLength(index + 1);
      previous = current;
    }
    expect(io.appends).toBe(25);
    // Same inode: no temp-file-and-rename rewrite happened.
    expect((await stat(path)).ino).toBe(inode);
    // The tail is checked once per process, not per append.
    expect(io.repairs).toBe(1);
  });

  test("writes the record shape the SDK writes, and continues its sequence", async () => {
    const sdkRoot = await tempRoot();
    const ourRoot = await tempRoot();
    const sdk = new JsonlLocalAgentStore(sdkRoot);
    // Start the second file with events the SDK wrote itself.
    const seededBySdk = new JsonlLocalAgentStore(ourRoot);
    const ours = withAppendOnlyRunEvents(new JsonlLocalAgentStore(ourRoot), ourRoot);
    for (let index = 0; index < 4; index += 1) {
      await sdk.runEvents.append(event("run-1", index));
      await seededBySdk.runEvents.append(event("run-1", index));
    }
    for (let index = 4; index < 12; index += 1) {
      const fromSdk = await sdk.runEvents.append(
        event("run-1", index, index === 7 ? "k-7" : undefined),
      );
      const fromOurs = await ours.runEvents.append(
        event("run-1", index, index === 7 ? "k-7" : undefined),
      );
      expect(comparable(fromOurs)).toEqual(comparable(fromSdk));
    }
    const sdkLines = (await lines(sdkRoot)).map((line) => JSON.parse(line));
    const ourLines = (await lines(ourRoot)).map((line) => JSON.parse(line));
    expect(ourLines.map((record) => Object.keys(record))).toEqual(
      sdkLines.map((record) => Object.keys(record)),
    );
    for (const [index, record] of ourLines.entries()) {
      expect(typeof record.createdAt).toBe("string");
      expect(new Date(record.createdAt).toISOString()).toBe(record.createdAt);
      const { createdAt: _ours, ...rest } = record;
      const { createdAt: _sdk, ...expected } = sdkLines[index];
      expect(rest).toEqual(expected);
    }
  });

  test("the stream drain and recovery replay the same events from either writer", async () => {
    const sdkRoot = await tempRoot();
    const ourRoot = await tempRoot();
    const sdk = new JsonlLocalAgentStore(sdkRoot);
    const ours = withAppendOnlyRunEvents(new JsonlLocalAgentStore(ourRoot), ourRoot);
    for (let index = 0; index < 10; index += 1) {
      for (const runId of ["run-a", "run-b"]) {
        await sdk.runEvents.append(event(runId, index, index === 9 ? "terminal" : undefined));
        await ours.runEvents.append(event(runId, index, index === 9 ? "terminal" : undefined));
      }
    }
    // A fresh store reading the file, as after a bridge restart.
    const restartedSdk = new JsonlLocalAgentStore(sdkRoot);
    const restartedOurs = new JsonlLocalAgentStore(ourRoot);
    for (const runId of ["run-a", "run-b"]) {
      for (const limit of [1, 3, 100]) {
        const fromSdk = await replay(restartedSdk, runId, limit);
        const fromOurs = await replay(restartedOurs, runId, limit);
        expect(fromOurs.map(comparable)).toEqual(fromSdk.map(comparable));
        expect(fromOurs.map((document) => decodeLocalRunStreamEvent(document.payload))).toEqual(
          fromSdk.map((document) => decodeLocalRunStreamEvent(document.payload)),
        );
      }
      // Resuming from an offset part-way through, as a reconnecting drain does.
      const tail = await restartedOurs.runEvents.list({ runId, afterOffset: "6" });
      expect(tail.items.map((document) => document.seq)).toEqual([7, 8, 9, 10]);
    }
  });

  test("an idempotency key seen before is not appended twice, across a restart", async () => {
    const root = await tempRoot();
    const store = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
    await store.runEvents.append(event("run-1", 0));
    const first = await store.runEvents.append(event("run-1", 1, "result"));
    const again = await store.runEvents.append(event("run-1", 2, "result"));
    expect(again).toEqual(first);
    expect(await lines(root)).toHaveLength(2);

    // A new process: nothing remembered, seeded from the file.
    const restarted = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
    const afterRestart = await restarted.runEvents.append(event("run-1", 3, "result"));
    expect(afterRestart).toEqual(first);
    const next = await restarted.runEvents.append(event("run-1", 4));
    expect(next.seq).toBe(3);
    expect(await lines(root)).toHaveLength(3);

    // A key the SDK itself wrote is honoured too.
    await new JsonlLocalAgentStore(root).runEvents.append(event("run-2", 0, "sdk-key"));
    const third = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
    const duplicate = await third.runEvents.append(event("run-2", 1, "sdk-key"));
    expect(duplicate.seq).toBe(1);
    expect(await lines(root)).toHaveLength(4);
  });

  test("concurrent appends get consecutive sequences", async () => {
    const root = await tempRoot();
    const store = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
    const documents = await Promise.all(
      Array.from({ length: 20 }, (_, index) => store.runEvents.append(event("run-1", index))),
    );
    expect(documents.map((document) => document.seq)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
    expect((await replay(new JsonlLocalAgentStore(root), "run-1", 100)).map((d) => d.seq)).toEqual(
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
  });

  test("a rewind still removes the events it removed before", async () => {
    const sdkRoot = await tempRoot();
    const ourRoot = await tempRoot();
    const sdk = new JsonlLocalAgentStore(sdkRoot);
    const ours = withAppendOnlyRunEvents(new JsonlLocalAgentStore(ourRoot), ourRoot);
    for (const store of [sdk, ours]) {
      for (const runId of ["run-1", "run-2", "run-3"]) {
        await store.runs.create({
          run: {
            runId,
            agentId: "agent-1",
            turnNumber: Number(runId.at(-1)),
            status: "finished",
            createdAt: 1,
            updatedAt: 1,
          },
        });
        for (let index = 0; index < 3; index += 1) {
          await store.runEvents.append(
            event(runId, index, index === 2 ? `${runId}-done` : undefined),
          );
        }
      }
      // What `rewindOwned` does: delete the discarded runs' events, then the runs.
      await store.runEvents.delete({ filter: { runIds: ["run-2", "run-3"] } });
      await store.runs.delete({ filter: { agentIds: ["agent-1"], runIds: ["run-2", "run-3"] } });
    }
    for (const runId of ["run-1", "run-2", "run-3"]) {
      expect((await replay(ours, runId)).map(comparable)).toEqual(
        (await replay(sdk, runId)).map(comparable),
      );
    }
    expect(await replay(ours, "run-2")).toEqual([]);
    // A deleted run's remembered sequence and keys went with it: the same key
    // appends again, from sequence 1, exactly as the SDK does.
    const fromSdk = await sdk.runEvents.append(event("run-2", 9, "run-2-done"));
    const fromOurs = await ours.runEvents.append(event("run-2", 9, "run-2-done"));
    expect(comparable(fromOurs)).toEqual(comparable(fromSdk));
    expect(fromOurs.seq).toBe(1);
  });

  test("a run delete alone forgets what it removed", async () => {
    const root = await tempRoot();
    const store = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
    await store.runs.create({
      run: {
        runId: "run-1",
        agentId: "agent-1",
        turnNumber: 1,
        status: "finished",
        createdAt: 1,
        updatedAt: 1,
      },
    });
    await store.runEvents.append(event("run-1", 0, "key"));
    await store.runEvents.append(event("run-1", 1));
    // The SDK deletes the run's events itself, outside the run-events proxy.
    await store.runs.delete({ filter: { runIds: ["run-1"] } });
    expect(await lines(root)).toHaveLength(0);
    const after = await store.runEvents.append(event("run-1", 2, "key"));
    expect(after.seq).toBe(1);
    expect(await lines(root)).toHaveLength(1);
  });

  test("repairs a torn last line before appending, and keeps a whole one", async () => {
    const root = await tempRoot();
    const sdk = new JsonlLocalAgentStore(root);
    await sdk.runEvents.append(event("run-1", 0));
    await sdk.runEvents.append(event("run-1", 1));
    const path = join(root, RUN_EVENTS_FILE);
    const intact = await readFile(path, "utf8");
    // A crash mid-append: half a record, no newline.
    await writeFile(path, `${intact}{"runId":"run-1","seq":3,"off`);
    const store = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
    const document = await store.runEvents.append(event("run-1", 2));
    expect(document.seq).toBe(3);
    expect((await replay(new JsonlLocalAgentStore(root), "run-1", 100)).map((d) => d.seq)).toEqual([
      1, 2, 3,
    ]);

    // A whole record whose newline never made it: the SDK reads it, so it stays.
    const whole = (await readFile(path, "utf8")).trimEnd();
    await writeFile(path, whole);
    const restarted = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
    expect((await restarted.runEvents.append(event("run-1", 3))).seq).toBe(4);
    expect((await replay(new JsonlLocalAgentStore(root), "run-1", 100)).map((d) => d.seq)).toEqual([
      1, 2, 3, 4,
    ]);
  });

  test.each(['{"runId":"run-1","seq":2}', "not json\n\r\n  \n", '{"runId":"run-1","seq":2}\n'])(
    "repairs the SDK-invalid final record %j",
    async (tail) => {
      const root = await tempRoot();
      const sdk = new JsonlLocalAgentStore(root);
      await sdk.runEvents.append(event("run-1", 0));
      await sdk.runEvents.append(event("other-run", 0));
      const path = join(root, RUN_EVENTS_FILE);
      const intact = await readFile(path, "utf8");
      await writeFile(path, intact + tail);
      expect(await replay(sdk, "run-1")).toHaveLength(1);
      const store = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root);
      expect((await store.runEvents.append(event("run-1", 1))).seq).toBe(2);
      expect((await replay(sdk, "run-1")).map((d) => d.seq)).toEqual([1, 2]);
      expect(await replay(sdk, "other-run")).toHaveLength(1);
    },
  );

  test("continues a short UTF-8 write and repairs the tail after zero progress", async () => {
    const root = await tempRoot();
    let stopAfterFirstWrite = false;
    const io: RunEventLogIo = {
      ...defaultRunEventLogIo,
      async appendLine(path, line) {
        const handle = await open(path, "a");
        try {
          await writeRunEventLine(
            {
              write: (async (buffer: Buffer, offset: number, length: number) => {
                if (offset > 0 && stopAfterFirstWrite) return { bytesWritten: 0, buffer };
                // Split the two-byte é across writes.
                const count = offset === 0 ? buffer.indexOf(Buffer.from("é")) + 1 : length;
                return handle.write(buffer, offset, count);
              }) as typeof handle.write,
              datasync: () => handle.datasync(),
            },
            line,
          );
        } finally {
          await handle.close();
        }
      },
    };
    const sdk = new JsonlLocalAgentStore(root);
    const store = withAppendOnlyRunEvents(sdk, root, io);
    const first = await store.runEvents.append(event("run-1", 0));
    stopAfterFirstWrite = true;
    await expect(store.runEvents.append(event("run-1", 4))).rejects.toThrow("no write progress");
    stopAfterFirstWrite = false;
    const next = await store.runEvents.append(event("run-1", 8));
    expect(next.seq).toBe(2);
    expect(await replay(sdk, "run-1")).toEqual([first, next]);
  });

  test("seeds from a large single SDK page without spreading arguments", async () => {
    const root = await tempRoot();
    const sdk = new JsonlLocalAgentStore(root);
    const stored = await sdk.runEvents.append(event("long-run", 0));
    const largePage = Array<LocalAgentRunEventDocument>(1_000_000).fill(stored);
    largePage[largePage.length - 1] = { ...stored, seq: largePage.length };
    const log = new RunEventAppendLog(root, {
      append: async () => stored,
      delete: async () => undefined,
      list: async () => ({ items: largePage }),
    });
    expect((await log.append(event("long-run", 4))).seq).toBe(1_000_001);
  });

  test("a failed append re-checks the tail and re-seeds the run", async () => {
    const root = await tempRoot();
    const path = join(root, RUN_EVENTS_FILE);
    let fail = false;
    const io: RunEventLogIo = {
      async appendLine(target, line) {
        if (fail) {
          // A partial write, then the error.
          await defaultRunEventLogIo.appendLine(target, line.slice(0, 10));
          throw new Error("disk full");
        }
        await defaultRunEventLogIo.appendLine(target, line);
      },
      repairTail: (target) => defaultRunEventLogIo.repairTail(target),
    };
    const store = withAppendOnlyRunEvents(new JsonlLocalAgentStore(root), root, io);
    await store.runEvents.append(event("run-1", 0));
    fail = true;
    await expect(store.runEvents.append(event("run-1", 1))).rejects.toThrow("disk full");
    fail = false;
    expect((await store.runEvents.append(event("run-1", 2))).seq).toBe(2);
    expect((await readFile(path, "utf8")).split("\n").filter(Boolean)).toHaveLength(2);
    expect((await replay(new JsonlLocalAgentStore(root), "run-1")).map((d) => d.seq)).toEqual([
      1, 2,
    ]);
  });

  test("remembers at most MAX_TRACKED_RUNS runs and re-seeds the rest", async () => {
    const root = await tempRoot();
    const log = new RunEventAppendLog(root, new JsonlLocalAgentStore(root).runEvents);
    for (let run = 0; run < MAX_TRACKED_RUNS + 5; run += 1) {
      await log.append(event(`run-${run}`, 0));
      expect(log.trackedRunCount()).toBeLessThanOrEqual(MAX_TRACKED_RUNS);
    }
    // The evicted first run continues its own sequence from the file.
    expect((await log.append(event("run-0", 1))).seq).toBe(2);
  });

  test("passes every other store member through, and wraps once", async () => {
    const root = await tempRoot();
    const base = new JsonlLocalAgentStore(root);
    const store = withAppendOnlyRunEvents(base, root);
    expect(withAppendOnlyRunEvents(store, root)).toBe(store);
    expect(store.agents).toBe(base.agents);
    expect(store.persistRunEvents).toBe(base.persistRunEvents);
  });
});
