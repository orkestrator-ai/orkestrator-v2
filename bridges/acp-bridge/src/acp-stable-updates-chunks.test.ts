/**
 * The two stable-ACP chunk kinds that append to a buffer,
 * `session_message_chunk` and `compaction_summary_chunk`, in process
 * (efficiency 1003, B-8): each chunk costs its own bytes, never a re-encode of
 * everything before it, and the cap still holds with its notice.
 * No state directory is configured, so persistence is a no-op here.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
// Must precede every bridge import below: `acp-context.js` resolves
// `ACP_PROVIDER` at module scope and throws without it.
import "./testing/unit-test-env.js";
import { Buffer } from "node:buffer";
import { RuntimeHealthRecorder } from "@orkestrator/protocol/runtime-health";
import { BoundedTextAppender } from "@orkestrator/protocol/node/bridge-transcript-text";
import {
  MAX_TOOL_OUTPUT_BYTES,
  type BridgeCompactionPart,
  type SessionState,
} from "./acp-context.js";
import { emptySessionConfig } from "./acp-persistence.js";
import { boundTranscriptForRead } from "./acp-public.js";
import {
  applyAcpCompactionUpdate,
  applyAcpSessionMessage,
  applyAcpSubagentUpdate,
} from "./acp-stable-updates.js";
import { ACP_TRUNCATION_NOTICE } from "./acp-transcript.js";

let nextId = 0;

function runningState(): SessionState {
  nextId += 1;
  const id = `chunks-${nextId}`;
  return {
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
}

function compactionPart(state: SessionState, compactionId: string): BridgeCompactionPart {
  const part = state.messages
    .flatMap((message) => message.parts)
    .find(
      (candidate): candidate is BridgeCompactionPart =>
        candidate.type === "compaction" && candidate.compactionId === compactionId,
    );
  if (!part) throw new Error(`no compaction part ${compactionId}`);
  return part;
}

/** Counts the string bytes handed to `Buffer.byteLength` and `Buffer.from`. */
function encodedBytes() {
  const byteLength = spyOn(Buffer, "byteLength");
  const from = spyOn(Buffer, "from");
  const appends = spyOn(BoundedTextAppender.prototype, "append");
  return {
    appends,
    total(): number {
      let total = 0;
      for (const call of [...byteLength.mock.calls, ...from.mock.calls]) {
        if (typeof call[0] === "string") total += call[0].length;
      }
      return total;
    },
    restore(): void {
      byteLength.mockRestore();
      from.mockRestore();
      appends.mockRestore();
    },
  };
}

let spies: ReturnType<typeof encodedBytes> | undefined;
afterEach(() => {
  spies?.restore();
  spies = undefined;
});

const CHUNK = "x".repeat(100);
const CHUNKS = 1_000;

describe("stable ACP chunk appends", () => {
  test("compaction_summary_chunk encodes O(N) bytes over N chunks", () => {
    const state = runningState();
    applyAcpCompactionUpdate(state, { compactionId: "c1", status: "in_progress" }, false);
    spies = encodedBytes();
    for (let index = 0; index < CHUNKS; index += 1) {
      applyAcpCompactionUpdate(
        state,
        { compactionId: "c1", content: { type: "text", text: CHUNK } },
        true,
      );
    }
    const appended = CHUNK.length * CHUNKS;
    expect(spies.appends).toHaveBeenCalledTimes(CHUNKS);
    // Linear: a small constant per appended byte. The quadratic path this
    // replaced encoded about CHUNKS / 2 times the final text (~50 MB here).
    expect(spies.total()).toBeLessThanOrEqual(appended * 4);
    expect(compactionPart(state, "c1").content).toBe(CHUNK.repeat(CHUNKS));
  });

  test("session_message_chunk encodes O(N) bytes over N chunks", () => {
    const state = runningState();
    spies = encodedBytes();
    // No card holds the message yet, so it accumulates as the view's pending text.
    const chunks = 600; // under the 64 KiB pending cap
    for (let index = 0; index < chunks; index += 1) {
      applyAcpSessionMessage(
        state,
        { messageId: "m1", content: { type: "text", text: CHUNK } },
        true,
      );
    }
    expect(spies.appends).toHaveBeenCalledTimes(chunks);
    expect(spies.total()).toBeLessThanOrEqual(CHUNK.length * chunks * 4);
    expect(state.acpSessionMessages?.get("m1")?.pending).toBe(CHUNK.repeat(chunks));
  });

  test("a pending message retains a split emoji that exactly fills its cap", () => {
    const state = runningState();
    const prefix = "x".repeat(64 * 1024 - 4);
    for (const text of [prefix + "\uD83D", "\uDE00"]) {
      applyAcpSessionMessage(state, { messageId: "m1", content: { type: "text", text } }, true);
    }
    expect(state.acpSessionMessages?.get("m1")?.pending).toBe(prefix + "😀");
  });

  test.each(["summary", "linked message"] as const)(
    "discarded %s chunks leave the row and read-side measurement alone",
    (kind) => {
      const state = runningState();
      if (kind === "linked message") {
        applyAcpSubagentUpdate(state, { sessionId: "child" });
        applyAcpSessionMessage(state, { messageId: "m1", senderSessionId: "child" }, false);
      }
      const append = (text: string) => {
        const content = { type: "text", text };
        if (kind === "summary") {
          applyAcpCompactionUpdate(state, { compactionId: "c1", content }, true);
        } else {
          applyAcpSessionMessage(state, { messageId: "m1", content }, true);
        }
      };
      append("x".repeat(MAX_TOOL_OUTPUT_BYTES + 1));
      const parts = () => state.messages.flatMap((message) => message.parts);
      const content = () =>
        parts().find((part) => part.content.endsWith(ACP_TRUNCATION_NOTICE))?.content;
      const retained = content();
      expect(retained).toBeDefined();
      boundTranscriptForRead(state);
      const revision = state.revision;

      append("discarded");
      expect(state.uncheckedTranscriptBytes).toBe(0);
      spies = encodedBytes();
      boundTranscriptForRead(state);
      expect(spies.total()).toBe(0);
      expect(state.revision).toBe(revision);
      expect(content()).toBe(retained);
    },
  );

  test("a summary over its cap ends with the notice, and a summary patch starts it again", () => {
    const state = runningState();
    const big = "y".repeat(64 * 1024);
    for (let index = 0; index < MAX_TOOL_OUTPUT_BYTES / big.length + 2; index += 1) {
      applyAcpCompactionUpdate(
        state,
        { compactionId: "c2", content: { type: "text", text: big } },
        true,
      );
    }
    const capped = compactionPart(state, "c2").content;
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
    expect(capped.endsWith(ACP_TRUNCATION_NOTICE)).toBe(true);

    applyAcpCompactionUpdate(
      state,
      { compactionId: "c2", summary: [{ type: "text", text: "short" }] },
      false,
    );
    applyAcpCompactionUpdate(
      state,
      { compactionId: "c2", content: { type: "text", text: " and more" } },
      true,
    );
    expect(compactionPart(state, "c2").content).toBe("short and more");
  });
});
