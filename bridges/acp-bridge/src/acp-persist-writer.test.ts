import { afterAll, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import "./testing/unit-test-env.js";
import { RuntimeHealthRecorder } from "@orkestrator/protocol/runtime-health";
import type { SessionState } from "./acp-context.js";

const directory = await fs.mkdtemp(join(tmpdir(), "acp-writer-"));
process.env.ACP_STATE_DIR = directory;
process.env.ACP_MAX_STATE_FILE_BYTES = String(5 * 1024 * 1024);
const reservation = createServer();
await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
const address = reservation.address();
if (!address || typeof address === "string") throw new Error("Missing test port");
process.env.PORT = String(address.port);
await new Promise<void>((resolve) => reservation.close(() => resolve()));
process.env.HOSTNAME = "127.0.0.1";
const { sessions, persistenceTail: initialTail } = await import("./acp-context.js");
const context = await import("./acp-context.js");
const { emptySessionConfig } = await import("./acp-persistence.js");
const writer = await import("./acp-persist-writer.js");
afterAll(async () => {
  await writer.flushStreamingPersist();
  sessions.clear();
  await fs.rm(directory, { recursive: true, force: true });
});
const read = async () => JSON.parse(await fs.readFile(join(directory, "state.json"), "utf8"));
function runningState(id: string): SessionState {
  const state: SessionState = {
    id,
    acpSessionId: `vendor-${id}`,
    status: "running",
    messages: [
      {
        id: `${id}-user`,
        role: "user",
        content: "go",
        parts: [],
        createdAt: new Date().toISOString(),
      },
    ],
    activeSubagentToolIds: new Set(),
    activeSubagentDescriptors: new Map(),
    subagentLimitExceeded: false,
    subagentToolIds: new Map(),
    cursorTodos: [],
    historyMessageIds: new Map(),
    child: null,
    revision: 0,
    structured: new Map(),
    promptJournal: new Map(),
    grokInterjectionJournal: new Map(),
    approvals: new Map(),
    interactions: new Map(),
    outputTruncated: false,
    uncheckedTranscriptBytes: 0,
    currentTurnOutput: null,
    promptSequence: 1,
    droppedMessages: 0,
    droppedParts: 0,
    transcriptTruncated: false,
    sessionConfig: emptySessionConfig(),
    dispatching: false,
    historyReplay: false,
    health: new RuntimeHealthRecorder(),
  };
  sessions.set(id, state);
  return state;
}

test("streaming bursts share a non-resetting timer and write the latest output", async () => {
  const state = runningState("batched");
  const timer = spyOn(globalThis, "setTimeout");
  try {
    writer.scheduleStreamingPersist();
    const scheduled = timer.mock.calls.find((call) => call[1] === 1000)!;
    state.messages[0]!.content = "latest output";
    writer.scheduleStreamingPersist();
    writer.scheduleStreamingPersist();
    expect(timer.mock.calls.filter((call) => call[1] === 1000)).toHaveLength(1);
    expect(context.persistenceTail).toBe(initialTail);
    // Execute the captured interval without depending on wall-clock timing.
    clearTimeout(timer.mock.results[0]!.value as ReturnType<typeof setTimeout>);
    (scheduled[0] as () => void)();
    await context.persistenceTail;
    expect((await read()).sessions[0].messages[0].content).toBe("latest output");
  } finally {
    timer.mockRestore();
    await writer.flushStreamingPersist();
  }
});

test("ordinary saves include output still waiting on the streaming timer", async () => {
  sessions.clear();
  const state = runningState("ordinary");
  writer.scheduleStreamingPersist();
  state.messages[0]!.content = "pending output";
  writer.schedulePersist();
  await context.persistenceTail;
  expect((await read()).sessions[0].messages[0].content).toBe("pending output");
  await writer.flushStreamingPersist();
});

test("a barrier writes the current state now, without waiting for the streaming timer", async () => {
  sessions.clear();
  const state = runningState("barrier");
  const timer = spyOn(globalThis, "setTimeout");
  try {
    writer.scheduleStreamingPersist();
    const streamingTimerIndex = timer.mock.calls.findIndex((call) => call[1] === 1000);
    expect(streamingTimerIndex).toBeGreaterThanOrEqual(0);
    // Hold the streaming callback indefinitely. The barrier must settle even
    // though this timer can never release it (the test timeout guards a hang).
    clearTimeout(timer.mock.results[streamingTimerIndex]!.value as ReturnType<typeof setTimeout>);
    state.promptJournal.set("request-1", {
      requestId: "request-1",
      state: "accepted",
      acceptedAt: 1,
    });
    state.messages[0]!.content = "output before the barrier";
    await writer.persistState();
    const saved = (await read()).sessions[0];
    expect(saved.messages[0].content).toBe("output before the barrier");
    expect(saved.promptJournal[0]).toMatchObject({ requestId: "request-1", state: "ambiguous" });
  } finally {
    timer.mockRestore();
    await writer.flushStreamingPersist();
  }
});

test("a state file carrying the removed Cursor fields still loads", async () => {
  sessions.clear();
  const state = runningState("legacy");
  state.status = "idle";
  state.messages[0]!.role = "assistant";
  state.messages[0]!.parts = [
    {
      type: "tool-invocation",
      toolUseId: "legacy-tool",
      toolName: "Task",
      toolState: "success",
      content: "",
    },
  ];
  await writer.persistState();
  const saved = await read();
  saved.sessions[0].settledCursorAgentIds = ["child-1"];
  saved.sessions[0].messages[0].parts[0].cursorTaskPromptReported = true;
  await fs.writeFile(join(directory, "state.json"), JSON.stringify(saved));
  sessions.clear();
  const { restorePersistedState } = await import("./acp-persistence.js");
  await restorePersistedState();
  const restored = sessions.get("legacy");
  expect(restored?.messages[0]?.parts?.[0]).toMatchObject({ toolUseId: "legacy-tool" });
  await writer.persistState();
  const rewritten = (await read()).sessions[0];
  expect(rewritten.settledCursorAgentIds).toBeUndefined();
  expect(rewritten.messages[0].parts[0].cursorTaskPromptReported).toBeUndefined();
});

test("shutdown flushes a late tool update from child teardown before the streaming timer fires", async () => {
  const { shutdown } = await import("./acp-server.js");
  sessions.clear();
  const state = runningState("shutdown");
  state.status = "idle";
  state.messages[0]!.role = "assistant";
  state.messages[0]!.parts = [
    {
      type: "tool-invocation",
      toolUseId: "late",
      toolName: "Task",
      toolState: "pending",
      content: "",
    },
  ];
  await writer.persistState();
  state.child = {
    close: async () => {
      state.messages[0]!.parts![0]!.toolState = "success";
      state.messages[0]!.parts![0]!.content = "late subagent result";
      state.revision += 1;
      writer.scheduleStreamingPersist();
    },
  } as unknown as SessionState["child"];
  const timer = spyOn(globalThis, "setTimeout");
  try {
    await shutdown();
    expect(timer.mock.calls.some((call) => call[1] === 1000)).toBe(true);
    const saved = (await read()).sessions[0];
    expect(saved.status).toBe("idle");
    expect(saved.messages[0].parts[0]).toMatchObject({
      toolState: "success",
      content: "late subagent result",
    });
    state.child = null;
    sessions.clear();
    const { restorePersistedState } = await import("./acp-persistence.js");
    await restorePersistedState();
    expect(sessions.get("shutdown")?.messages[0]?.parts?.[0]).toMatchObject({
      toolState: "success",
      content: "late subagent result",
    });
    expect(sessions.get("shutdown")?.status).toBe("idle");
  } finally {
    timer.mockRestore();
  }
});

test("a burst of usage updates shares one streaming write, not one whole-state write each", async () => {
  sessions.clear();
  const { applySessionUpdate } = await import("./acp-session.js");
  const state = runningState("usage-burst");
  const tail = context.persistenceTail;
  const timer = spyOn(globalThis, "setTimeout");
  try {
    for (let used = 1; used <= 50; used += 1) {
      applySessionUpdate(state, {
        sessionId: state.acpSessionId,
        update: { sessionUpdate: "usage_update", used, size: 1_000 },
      });
    }
    expect(state.usage?.turn.contextUsedTokens).toBe(50);
    // One one-second streaming timer, and no 25 ms whole-state write queued.
    expect(timer.mock.calls.filter((call) => call[1] === 1000)).toHaveLength(1);
    expect(context.persistenceScheduled).toBe(false);
    expect(context.persistenceTail).toBe(tail);
  } finally {
    timer.mockRestore();
    await writer.flushStreamingPersist();
  }
  expect((await read()).sessions[0].usage.turn.contextUsedTokens).toBe(50);
});

test("one save visits each of 512 messages once and reuses only this save's bytes", async () => {
  sessions.clear();
  const visits = Array<number>(512).fill(0);
  const content = "x".repeat(8192);
  for (let i = 0; i < 8; i++) {
    const state = runningState(String(i));
    state.title = '🧪 "messages":[]\n';
    const template = state.messages[0]!;
    state.messages = Array.from({ length: 64 }, (_, j) => ({
      ...template,
      id: String(i * 64 + j),
      get content() {
        visits[i * 64 + j]!++;
        return content;
      },
    }));
  }
  const snapshot = writer.persistedSnapshot();
  const expected = `${JSON.stringify(snapshot)}\n`;
  expect(visits.every((count) => count === 2)).toBe(true);
  visits.fill(0);
  const { payload, peakScratchBytes } = writer.encodePersistedSnapshot(snapshot);
  expect(visits.every((count) => count === 1)).toBe(true);
  expect(payload).toBe(expected);
  expect(peakScratchBytes).toBe(Buffer.byteLength(expected));
  expect(peakScratchBytes).toBeLessThan(context.MAX_STATE_FILE_BYTES);
  visits.fill(0);
  await writer.persistState();
  expect(visits.every((count) => count === 1)).toBe(true);
  expect(await fs.readFile(join(directory, "state.json"), "utf8")).toBe(expected);
  sessions.get("0")!.messages[0]!.id = "updated";
  await writer.persistState();
  expect((await read()).sessions[0].messages[0].id).toBe("updated");
});

test("exact reserve boundary fits, one extra byte falls back to fair windows and restores", async () => {
  sessions.clear();
  const small = runningState("small");
  small.status = "idle";
  small.structured.set("result", { nested: { messages: [] } });
  small.promptJournal.set("pending", { requestId: "pending", state: "accepted", acceptedAt: 1 });
  const large = runningState("large");
  large.status = "idle";
  large.droppedMessages = 3;
  large.droppedParts = 2;
  large.messages = Array.from({ length: 5 }, (_, i) => ({
    ...large.messages[0]!,
    id: String(i),
    content: "x".repeat(900_000),
  }));
  const snapshot = writer.persistedSnapshot();
  const limit = context.MAX_STATE_FILE_BYTES - context.PERSISTED_WINDOW_METADATA_RESERVE_BYTES;
  const first = large.messages[0]!;
  first.content += "x".repeat(limit - Buffer.byteLength(JSON.stringify(snapshot)) - 1);
  const exact = writer.encodePersistedSnapshot(snapshot);
  expect(Buffer.byteLength(exact.payload)).toBe(limit);
  expect(exact.payload).toBe(`${JSON.stringify(snapshot)}\n`);
  first.content += "x";
  const reference = writer.boundPersistedSnapshot(snapshot);
  expect(reference.sessions[1]).toMatchObject({
    droppedMessages: 4,
    droppedParts: 2,
    transcriptTruncated: true,
  });
  expect(reference.sessions[0]).toEqual(snapshot.sessions[0]!);
  await writer.persistState();
  expect(await fs.readFile(join(directory, "state.json"), "utf8")).toBe(
    `${JSON.stringify(reference)}\n`,
  );
  expect(large.messages).toHaveLength(5);
  sessions.clear();
  const { restorePersistedState } = await import("./acp-persistence.js");
  await restorePersistedState();
  expect(sessions.get("large")?.messages.map((m) => m.id)).toEqual(["1", "2", "3", "4"]);
  expect(sessions.get("large")?.droppedMessages).toBe(4);
  expect(sessions.get("small")?.structured.get("result")).toEqual({ nested: { messages: [] } });
  expect(sessions.get("small")?.promptJournal.get("pending")?.state).toBe("ambiguous");
});

test("an oversized metadata refusal preserves the prior write and the next flush excludes committing closes", async () => {
  sessions.clear();
  const state = runningState("prior");
  await writer.persistState();
  state.title = "x".repeat(context.MAX_STATE_FILE_BYTES);
  await expect(writer.persistState()).rejects.toThrow(
    "ACP persisted session metadata exceeds its byte limit",
  );
  expect((await read()).sessions[0].title).toBeUndefined();
  state.closing = "committing";
  runningState("next");
  await writer.flushStreamingPersist();
  expect((await read()).sessions.map((s: { id: string }) => s.id)).toEqual(["next"]);
});

test("overflow releases pieces and shares space across both measured and later sessions", () => {
  sessions.clear();
  for (let i = 0; i < 8; i++) runningState(String(i));
  const snapshot = writer.persistedSnapshot();
  for (const session of snapshot.sessions) {
    session.messages[0]!.parts = [
      { type: "text", content: "x".repeat(1_500_000) },
      { type: "text", content: "retained" },
    ];
  }
  const { payload, peakScratchBytes } = writer.encodePersistedSnapshot(snapshot);
  expect(peakScratchBytes).toBeGreaterThan(context.MAX_STATE_FILE_BYTES);
  expect(peakScratchBytes).toBeLessThan(context.MAX_STATE_FILE_BYTES + 1_501_000);
  const reference = writer.boundPersistedSnapshot(snapshot);
  expect(payload).toBe(`${JSON.stringify(reference)}\n`);
  for (const session of reference.sessions) {
    expect(session.droppedParts).toBe(1);
    expect(session.transcriptTruncated).toBe(true);
    expect(session.messages[0]!.parts).toEqual([{ type: "text", content: "retained" }]);
  }
});

test("escape-heavy streamed rows after a nearly full prefix hold scratch to the file plus one row", () => {
  sessions.clear();
  runningState("prefix");
  runningState("stream");
  const snapshot = writer.persistedSnapshot();
  const [prefix, stream] = snapshot.sessions;
  prefix!.messages[0]!.content = "x".repeat(4 * 1024 * 1024);
  // Each NUL counts as one byte of text but encodes as six (`\u0000`), so the
  // whole session encodes far larger than the file it must be windowed into.
  stream!.messages = Array.from({ length: 40 }, (_, i) => ({
    ...stream!.messages[0]!,
    id: `stream-${i}`,
    content: "\u0000".repeat(40 * 1024),
  }));
  const streamRecordBytes = Buffer.byteLength(JSON.stringify(stream));
  const largestRowBytes = Math.max(
    ...stream!.messages.map((message) => Buffer.byteLength(JSON.stringify(message)) + 1),
  );
  expect(streamRecordBytes).toBeGreaterThan(context.MAX_STATE_FILE_BYTES);
  const { payload, peakScratchBytes } = writer.encodePersistedSnapshot(snapshot);
  expect(peakScratchBytes).toBeLessThanOrEqual(context.MAX_STATE_FILE_BYTES + largestRowBytes);
  expect(peakScratchBytes).toBeLessThan(streamRecordBytes);
  const reference = writer.boundPersistedSnapshot(snapshot);
  expect(payload).toBe(`${JSON.stringify(reference)}\n`);
  expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(context.MAX_STATE_FILE_BYTES);
  expect(reference.sessions[1]!.transcriptTruncated).toBe(true);
  expect(reference.sessions[1]!.messages.length).toBeLessThan(40);
});

test("early overflow still counts a later session's large metadata in the peak", () => {
  sessions.clear();
  runningState("first");
  runningState("titled");
  const snapshot = writer.persistedSnapshot();
  snapshot.sessions[0]!.messages[0]!.content = "x".repeat(600 * 1024);
  snapshot.sessions[1]!.title = "t".repeat(4.5 * 1024 * 1024);
  const titledMetadataBytes = Buffer.byteLength(
    JSON.stringify({ ...snapshot.sessions[1]!, messages: [] }),
  );
  const { payload, peakScratchBytes } = writer.encodePersistedSnapshot(snapshot);
  expect(peakScratchBytes).toBeGreaterThanOrEqual(titledMetadataBytes);
  const reference = writer.boundPersistedSnapshot(snapshot);
  expect(reference.sessions[0]!.transcriptTruncated).toBe(true);
  expect(reference.sessions[1]!.title).toBe(snapshot.sessions[1]!.title);
  expect(payload).toBe(`${JSON.stringify(reference)}\n`);
  expect(Buffer.byteLength(payload)).toBeLessThanOrEqual(context.MAX_STATE_FILE_BYTES);
});

test("mandatory saves collect in queue order, including a mutation while publication waits", async () => {
  sessions.clear();
  const state = runningState("ordered");
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const rename = fs.rename;
  const publications: string[] = [];
  const gate = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    entered.resolve();
    await resume.promise;
    await rename(from, to);
    publications.push((await read()).sessions[0].messages[0].content);
  });
  try {
    const first = writer.persistState();
    await entered.promise;
    const second = writer.persistState();
    state.messages[0]!.content = "next";
    resume.resolve();
    await Promise.all([first, second]);
    expect(publications).toEqual(["go", "next"]);
  } finally {
    resume.resolve();
    gate.mockRestore();
    await context.persistenceTail;
  }
});
