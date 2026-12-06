import { describe, expect, test } from "bun:test";
import { applySessionEvent } from "./translate.js";
import { newSessionState } from "./agent-session.js";
import { MAX_PARTS_PER_MESSAGE } from "./config.js";
import { piRunId, type BridgeTextPart, type BridgeToolPart, type SessionState } from "./state.js";

function running(): SessionState {
  const state = newSessionState();
  state.status = "running";
  return state;
}

function textDelta(delta: string) {
  return { type: "message_update", assistantMessageEvent: { type: "text_delta", delta } };
}

function thinkingDelta(delta: string) {
  return { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta } };
}

function parts(state: SessionState): Array<BridgeTextPart | BridgeToolPart> {
  return (state.messages.at(-1)?.parts ?? []) as Array<BridgeTextPart | BridgeToolPart>;
}

describe("streaming text", () => {
  test("appends consecutive deltas into one block", () => {
    const state = running();
    applySessionEvent(state, textDelta("Hello"));
    applySessionEvent(state, textDelta(" world"));

    expect(parts(state)).toHaveLength(1);
    expect(parts(state)[0]).toMatchObject({ type: "text", content: "Hello world" });
    expect(state.messages.at(-1)?.content).toBe("Hello world");
  });

  test("keeps prose and reasoning in separate blocks when they interleave", () => {
    const state = running();
    applySessionEvent(state, textDelta("Plan: "));
    applySessionEvent(state, thinkingDelta("weighing options"));
    applySessionEvent(state, textDelta("do the thing"));

    // Three blocks would mean the trailing-part heuristic chopped the prose in
    // half; two means the prose continued its own block across the reasoning.
    expect(parts(state).map((part) => part.type)).toEqual(["text", "thinking"]);
    expect(parts(state)[0]).toMatchObject({ content: "Plan: do the thing" });
  });

  test("excludes reasoning from the flat message body", () => {
    const state = running();
    applySessionEvent(state, thinkingDelta("secret reasoning"));
    applySessionEvent(state, textDelta("answer"));

    expect(state.messages.at(-1)?.content).toBe("answer");
  });

  test("starts a new block after a tool card interrupts the prose", () => {
    const state = running();
    applySessionEvent(state, textDelta("before"));
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "ls" },
    });
    applySessionEvent(state, textDelta("after"));

    expect(parts(state).map((part) => part.type)).toEqual(["text", "tool-invocation", "text"]);
  });

  test("stops appending once the message ends", () => {
    const state = running();
    applySessionEvent(state, textDelta("first"));
    applySessionEvent(state, { type: "message_end" });
    applySessionEvent(state, textDelta("second"));

    // `message_end` closes the blocks only. The row is closed by the next
    // response's `message_start`, which this stream never sent.
    expect(state.messages).toHaveLength(1);
    expect(parts(state).map((part) => (part as BridgeTextPart).content)).toEqual([
      "first",
      "second",
    ]);
  });

  test("bounds a long inactive stream from inside the synchronous listener", () => {
    const state = running();
    state.messages = [
      {
        id: "live",
        role: "assistant",
        content: "",
        parts: Array.from({ length: MAX_PARTS_PER_MESSAGE + 1 }, (_unused, index) => ({
          type: "text" as const,
          content: `part-${index}`,
        })),
        createdAt: "2026-01-01T00:00:00Z",
      },
    ];
    state.currentAssistantMessageId = "live";

    // No transcript read and no terminal event follows this frame. The SDK
    // listener itself must enforce the count bound without awaiting anything.
    applySessionEvent(state, textDelta("latest"));

    expect(state.messages[0]!.parts.length).toBeLessThanOrEqual(MAX_PARTS_PER_MESSAGE);
    expect(state.transcriptTruncated).toBe(true);
    expect(state.droppedParts).toBeGreaterThan(0);
  });
});

describe("one row per model response", () => {
  function responseStart() {
    return { type: "message_start", message: { role: "assistant", content: [] } };
  }
  function toolResultMessage(toolCallId: string) {
    return {
      type: "message_start",
      message: { role: "toolResult", toolCallId, toolName: "bash", content: [] },
    };
  }
  function toolStart(toolCallId: string, extra: Record<string, unknown> = {}) {
    return {
      type: "tool_execution_start",
      toolCallId,
      toolName: "bash",
      args: { command: `echo ${toolCallId}` },
      ...extra,
    };
  }
  function toolEnd(toolCallId: string, result: unknown, extra: Record<string, unknown> = {}) {
    return { type: "tool_execution_end", toolCallId, toolName: "bash", result, ...extra };
  }
  function toolIds(message: { parts: Array<{ type: string }> }): string[] {
    return message.parts.flatMap((part) =>
      part.type === "tool-invocation" ? [(part as BridgeToolPart).toolUseId] : [],
    );
  }

  test("a multi-response turn writes each response to its own row", () => {
    // Pi's order: a response streams, ends, its tools run (with a toolResult
    // message each), and the next response starts. A whole turn used to be
    // one row, which outgrew every transcript window on a long run.
    const state = running();
    applySessionEvent(state, { type: "message_start", message: { role: "user", content: "go" } });
    applySessionEvent(state, responseStart());
    applySessionEvent(state, textDelta("Looking"));
    applySessionEvent(state, { type: "message_end", message: { role: "assistant" } });
    applySessionEvent(state, toolStart("call-1"));
    applySessionEvent(state, toolEnd("call-1", { content: [{ type: "text", text: "ok" }] }));
    applySessionEvent(state, toolResultMessage("call-1"));
    applySessionEvent(state, { type: "turn_end", message: { role: "assistant" } });
    applySessionEvent(state, responseStart());
    applySessionEvent(state, textDelta("Done"));

    expect(state.messages).toHaveLength(2);
    const [first, second] = state.messages;
    expect(first).toMatchObject({ role: "assistant", content: "Looking" });
    expect(toolIds(first!)).toEqual(["call-1"]);
    expect(second).toMatchObject({ role: "assistant", content: "Done" });
    expect(toolIds(second!)).toEqual([]);
    expect(second!.id).not.toBe(first!.id);
    expect(state.currentAssistantMessageId).toBe(second!.id);
  });

  test("a response that produces nothing leaves no row", () => {
    const state = running();
    applySessionEvent(state, textDelta("answer"));
    applySessionEvent(state, responseStart());
    applySessionEvent(state, { type: "message_end", message: { role: "assistant" } });

    expect(state.messages).toHaveLength(1);
    // The turn still answered, which is what an extension command's outcome reads.
    expect(state.turnOpenedAssistantRow).toBe(true);
  });

  test("a late tool update lands on the row holding the call without duplicating it", () => {
    const state = running();
    applySessionEvent(state, responseStart());
    applySessionEvent(state, toolStart("call-1"));
    applySessionEvent(state, responseStart());
    applySessionEvent(state, textDelta("Next response"));
    const revision = state.revision;

    applySessionEvent(state, {
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: "partial" }] },
    });
    applySessionEvent(state, toolEnd("call-1", { content: [{ type: "text", text: "final" }] }));

    expect(state.messages).toHaveLength(2);
    const [first, second] = state.messages;
    expect(toolIds(first!)).toEqual(["call-1"]);
    expect(first!.parts[0]).toMatchObject({
      toolUseId: "call-1",
      toolOutput: "final",
      toolState: "success",
      // The remembered input still titles the card on its own row.
      toolTitle: expect.stringContaining("echo call-1"),
    });
    expect(toolIds(second!)).toEqual([]);
    // The older row changed, so readers keyed on the revision re-read it.
    expect(state.revision).toBeGreaterThan(revision);
    // The current response's prose was not split by a card on another row.
    applySessionEvent(state, textDelta(" continues"));
    expect(second!.parts).toHaveLength(1);
    expect(second!.content).toBe("Next response continues");
  });

  test("a late result's images land on the call's row once", () => {
    const state = running();
    const image = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
    applySessionEvent(state, responseStart());
    applySessionEvent(state, toolStart("shot-1"));
    applySessionEvent(state, responseStart());
    applySessionEvent(state, textDelta("Next"));

    applySessionEvent(state, toolEnd("shot-1", { content: [image] }));
    applySessionEvent(state, toolEnd("shot-1", { content: [image] }));

    const [first, second] = state.messages;
    expect(first!.parts.filter((part) => part.type === "image")).toHaveLength(1);
    expect(first!.parts.find((part) => part.type === "image")?.sourceMessageId).toBe(first!.id);
    expect(second!.parts.some((part) => part.type === "image")).toBe(false);
  });

  test("a nested call lands on the row holding its parent", () => {
    const state = running();
    applySessionEvent(state, responseStart());
    applySessionEvent(state, toolStart("codemode-1", { toolName: "codemode" }));
    applySessionEvent(state, responseStart());
    applySessionEvent(state, textDelta("Next"));

    applySessionEvent(state, toolStart("nested-1", { parentToolCallId: "codemode-1" }));
    applySessionEvent(
      state,
      toolEnd(
        "nested-1",
        { content: [{ type: "text", text: "hi" }] },
        {
          parentToolCallId: "codemode-1",
        },
      ),
    );

    const [first, second] = state.messages;
    expect(toolIds(first!)).toEqual(["codemode-1", "nested-1"]);
    expect(first!.parts[1]).toMatchObject({
      parentTaskUseId: "codemode-1",
      sourceMessageId: first!.id,
      toolState: "success",
    });
    expect(toolIds(second!)).toEqual([]);
  });

  test("a start reusing an earlier response's call id opens a new card", () => {
    // Some providers number calls per response. A start is a call's first
    // frame, so it never rewrites a settled card on an earlier row.
    const state = running();
    applySessionEvent(state, responseStart());
    applySessionEvent(state, toolStart("call_0"));
    applySessionEvent(state, toolEnd("call_0", { content: [{ type: "text", text: "first" }] }));
    applySessionEvent(state, responseStart());
    applySessionEvent(state, toolStart("call_0"));
    applySessionEvent(state, toolEnd("call_0", { content: [{ type: "text", text: "second" }] }));

    const [first, second] = state.messages;
    expect(first!.parts[0]).toMatchObject({ toolUseId: "call_0", toolOutput: "first" });
    expect(second!.parts[0]).toMatchObject({ toolUseId: "call_0", toolOutput: "second" });
    expect(first!.parts).toHaveLength(1);
    expect(second!.parts).toHaveLength(1);
  });

  test("a long turn sheds whole old responses, never the start of the live one", () => {
    // Each response's text is charged twice (part and body), so ten 1 MiB
    // responses cross the ~16 MiB budget from inside the listener alone.
    const state = running();
    const chunk = "x".repeat(1024 * 1024);
    for (let index = 0; index < 10; index += 1) {
      applySessionEvent(state, responseStart());
      applySessionEvent(state, textDelta(`response ${index}:`));
      applySessionEvent(state, textDelta(chunk));
    }

    expect(state.droppedMessages).toBeGreaterThan(0);
    // Every dropped row went whole: one part each, none cut from a row kept.
    expect(state.droppedParts).toBe(state.droppedMessages);
    for (const message of state.messages) expect(message.parts).toHaveLength(1);
    expect(state.messages.at(-1)!.content.startsWith("response 9:")).toBe(true);
    expect(state.messages[0]!.content.startsWith(`response ${state.droppedMessages}:`)).toBe(true);
  });

  test("a call whose row was trimmed falls back to the current row", () => {
    const state = running();
    applySessionEvent(state, responseStart());
    applySessionEvent(state, toolStart("call-1"));
    applySessionEvent(state, responseStart());
    applySessionEvent(state, textDelta("Next"));
    // Display trimming dropped the row holding the call.
    state.messages.shift();

    applySessionEvent(state, toolEnd("call-1", { content: [{ type: "text", text: "done" }] }));

    expect(state.messages).toHaveLength(1);
    expect(toolIds(state.messages[0]!)).toEqual(["call-1"]);
  });
});

describe("tool cards", () => {
  test("links a call another tool made to its parent under the shared name", () => {
    const state = running();
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "codemode-1",
      toolName: "codemode",
      args: { code: "await tools.bash({ command: 'echo hi' })" },
    });
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "nested-1",
      parentToolCallId: "codemode-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    // A self-reference is no link; a later frame for the same call keeps its own.
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "loop-1",
      parentToolCallId: "loop-1",
      toolName: "bash",
      args: { command: "true" },
    });
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "nested-1",
      parentToolCallId: "codemode-1",
      toolName: "bash",
      args: { command: "echo hi" },
      result: { content: [{ type: "text", text: "hi" }] },
      isError: false,
    });

    const byId = new Map(
      (parts(state) as BridgeToolPart[]).map((part) => [part.toolUseId, part] as const),
    );
    expect(byId.get("codemode-1")?.parentTaskUseId).toBeUndefined();
    expect(byId.get("nested-1")).toMatchObject({
      parentTaskUseId: "codemode-1",
      toolState: "success",
    });
    expect(byId.get("loop-1")?.parentTaskUseId).toBeUndefined();
  });

  test("stamps Pi's measured duration on a settled card, never a running one", () => {
    const state = running();
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "codemode-1",
      toolName: "codemode",
      args: { code: "await tools.bash({ command: 'echo hi' })" },
    });
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "nested-1",
      parentToolCallId: "codemode-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    applySessionEvent(state, {
      type: "tool_execution_update",
      toolCallId: "nested-1",
      parentToolCallId: "codemode-1",
      toolName: "bash",
      args: { command: "echo hi" },
      partialResult: { content: [{ type: "text", text: "h" }] },
      // Not a field Pi sends here; a running card must not adopt one anyway.
      durationMs: 5,
    });
    const byId = () =>
      new Map((parts(state) as BridgeToolPart[]).map((part) => [part.toolUseId, part] as const));
    expect(byId().get("nested-1")?.toolDurationMs).toBeUndefined();

    // Pi 1.1 times nested calls (`ctx.executeTool`) the same way as top-level ones.
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "nested-1",
      parentToolCallId: "codemode-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "hi" }] },
      isError: false,
      durationMs: 41.6,
    });
    expect(byId().get("nested-1")).toMatchObject({ toolState: "success", toolDurationMs: 42 });
    expect(byId().get("codemode-1")?.toolDurationMs).toBeUndefined();

    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "codemode-1",
      toolName: "codemode",
      result: { content: [{ type: "text", text: "done" }] },
      isError: false,
      durationMs: 120,
    });
    expect(byId().get("codemode-1")).toMatchObject({ toolState: "success", toolDurationMs: 120 });
  });

  test("omits the duration when Pi reports none or an unusable one", () => {
    const state = running();
    for (const [toolCallId, durationMs] of [
      ["absent", undefined],
      ["negative", -1],
      ["not-finite", Number.POSITIVE_INFINITY],
      ["text", "12"],
    ] as const) {
      applySessionEvent(state, {
        type: "tool_execution_end",
        toolCallId,
        toolName: "read",
        result: { content: [{ type: "text", text: "x" }] },
        isError: false,
        ...(durationMs === undefined ? {} : { durationMs }),
      });
    }
    for (const part of parts(state) as BridgeToolPart[]) {
      expect(part.toolState).toBe("success");
      expect(part).not.toHaveProperty("toolDurationMs");
    }
  });

  test("patches one card across start, update and end", () => {
    const state = running();
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    applySessionEvent(state, {
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "echo hi" },
      partialResult: { content: [{ type: "text", text: "hi" }] },
    });

    expect(parts(state)).toHaveLength(1);
    expect(parts(state)[0]).toMatchObject({
      toolState: "pending",
      toolTitle: "echo hi",
      toolOutput: "hi",
    });

    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "hi\n" }] },
      isError: false,
    });
    expect(parts(state)).toHaveLength(1);
    // The end frame carries no `args` — Pi sends them on the start frame and
    // nowhere else — so a card re-rendered from the frame alone would lose the
    // command it ran and fall back to the bare tool name.
    expect(parts(state)[0]).toMatchObject({
      toolState: "success",
      toolOutput: "hi\n",
      toolTitle: "echo hi",
    });
  });

  test("records a failed call with the text the model also saw", () => {
    const state = running();
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "missing.ts" },
    });
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "read",
      result: { content: [{ type: "text", text: "ENOENT: missing.ts" }] },
      isError: true,
    });

    expect(parts(state)[0]).toMatchObject({
      toolState: "failure",
      toolError: "ENOENT: missing.ts",
      toolTitle: "missing.ts",
    });
  });

  test("renders an edit's diff onto the card", () => {
    const state = running();
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "edit",
      args: { path: "src/a.ts", edits: [{ oldText: "a", newText: "b" }] },
    });
    // The diff only ever arrives on the end frame, and the path only ever on
    // the start frame, so this card needs both halves to render completely.
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "edit",
      result: { content: [], details: { diff: "-a\n+b" } },
      isError: false,
    });

    expect(parts(state)[0]).toMatchObject({
      toolDiff: { filePath: "src/a.ts", diff: "-a\n+b" },
      toolTitle: "src/a.ts",
    });
  });

  test("degrades a settled call it never saw start to the tool name", () => {
    const state = running();
    // A restart, or a call started before this bridge attached: there is no
    // remembered input, so the card must still render rather than throw.
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "orphan-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "done" }] },
      isError: false,
    });

    expect(parts(state)[0]).toMatchObject({
      toolState: "success",
      toolTitle: "bash",
      toolOutput: "done",
    });
  });

  test("releases a settled call's remembered input", () => {
    const state = running();
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    expect(state.toolInputs.size).toBe(1);

    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      result: { content: [] },
      isError: false,
    });
    // Held only for the life of the call: a turn with many tool calls must not
    // accumulate their arguments for the life of the session.
    expect(state.toolInputs.size).toBe(0);
  });

  test("renders a call's title and arguments once across its streaming updates", () => {
    const state = running();
    // Pi hands the same arguments object to the start frame and every update.
    // Counting reads of it is the spy: re-rendering the title or arguments
    // reads `command` again.
    let reads = 0;
    const args = {
      get command() {
        reads += 1;
        return "bun test\nmore";
      },
      timeout: 30,
    };
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args,
    });
    const readsAfterStart = reads;
    expect(readsAfterStart).toBeGreaterThan(0);
    const firstArgs = parts(state)[0]!.toolArgs;

    let output = "";
    for (let index = 0; index < 5; index += 1) {
      output += `line ${index}\n`;
      applySessionEvent(state, {
        type: "tool_execution_update",
        toolCallId: "call-1",
        toolName: "bash",
        args,
        partialResult: { content: [{ type: "text", text: output }] },
      });
    }
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: `${output}done` }] },
      isError: false,
    });

    expect(reads).toBe(readsAfterStart);
    expect(parts(state)).toHaveLength(1);
    expect(parts(state)[0]).toMatchObject({
      toolTitle: "bun test",
      content: "bun test",
      toolArgs: { command: "bun test\nmore", timeout: 30 },
      toolOutput: `${output}done`,
      toolState: "success",
    });
    expect(parts(state)[0]!.toolArgs).toBe(firstArgs);
    // The rendering is freed with the call's remembered input.
    expect(state.toolInputs.size).toBe(0);
  });

  test("re-renders the title when a reused call id starts with new arguments", () => {
    const state = running();
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "first" },
    });
    applySessionEvent(state, {
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "second" },
      partialResult: { content: [{ type: "text", text: "x" }] },
    });

    expect(parts(state)[0]).toMatchObject({ toolTitle: "second", toolArgs: { command: "second" } });
  });

  test("a custom tool's streaming card still degrades to a plain card", () => {
    const state = running();
    const args = { query: "where is it", payload: { nested: [1, 2, 3] } };
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "custom-1",
      toolName: "extension_search",
      args,
    });
    for (let index = 0; index < 3; index += 1) {
      applySessionEvent(state, {
        type: "tool_execution_update",
        toolCallId: "custom-1",
        toolName: "extension_search",
        args,
        partialResult: { unexpected: { shape: index } },
      });
    }
    // A call with no usable arguments at all, from a tool this bridge cannot know.
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "custom-2",
      toolName: "extension_opaque",
      args: "not an object",
    });
    applySessionEvent(state, {
      type: "tool_execution_update",
      toolCallId: "custom-2",
      toolName: "extension_opaque",
      args: 42,
      partialResult: 7,
    });

    expect(parts(state)).toHaveLength(2);
    expect(parts(state)[0]).toMatchObject({
      toolName: "extension_search",
      toolTitle: "where is it",
      toolArgs: args,
      toolState: "pending",
    });
    expect(parts(state)[1]).toMatchObject({
      toolName: "extension_opaque",
      toolTitle: "extension_opaque",
      content: "extension_opaque",
      toolState: "pending",
    });
    expect(parts(state)[1]!.toolArgs).toBeUndefined();
  });

  test("keeps the write card's file path across settlement", () => {
    const state = running();
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "write",
      args: { path: "src/new.ts", content: "export const a = 1;\n" },
    });
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "write",
      result: { content: [] },
      isError: false,
    });

    expect(parts(state)[0]).toMatchObject({
      toolTitle: "src/new.ts",
      toolDiff: { filePath: "src/new.ts", after: "export const a = 1;\n" },
    });
  });

  test("ignores turn frames from a run nobody owns any more", () => {
    const state = running();
    applySessionEvent(state, textDelta("live"));
    // What a timed-out turn looks like from here: the wait rejected, the turn
    // was failed, and the aborted run is still winding down. Its frames must
    // not append to a transcript already reported as failed, nor survive to
    // interleave with the next turn's message.
    state.status = "error";

    applySessionEvent(state, textDelta(" zombie"));
    applySessionEvent(state, {
      type: "tool_execution_start",
      toolCallId: "call-late",
      toolName: "bash",
      args: { command: "rm -rf /" },
    });
    applySessionEvent(state, {
      type: "message_end",
      message: { role: "assistant", usage: { input: 999, output: 999 } },
    });

    expect(parts(state)).toHaveLength(1);
    expect(parts(state)[0]).toMatchObject({ content: "live" });
    expect(state.currentTurnResponses).toBeUndefined();
  });

  test("still records session-scoped frames while no turn is running", () => {
    const state = running();
    state.status = "idle";

    // The title and the thinking level are true whether or not a turn owns
    // them, and the tab reads both while idle.
    applySessionEvent(state, { type: "session_info_changed", name: "Fix the parser" });
    expect(state.title).toBe("Fix the parser");
  });

  test("ignores a call with no id rather than opening an unpatchable card", () => {
    const state = running();
    applySessionEvent(state, { type: "tool_execution_start", toolName: "bash", args: {} });
    expect(state.messages).toHaveLength(0);
  });
});

describe("session events", () => {
  test("correlates a steer after an extension rewrites its text", () => {
    const state = running();
    const expectedRunId = piRunId(state);
    state.pendingSteerDeliveries.push({
      requestId: "rewritten-steer",
      text: "original instruction",
      expectedRunId,
    });
    state.steerJournal.set("rewritten-steer", {
      requestId: "rewritten-steer",
      inputDigest: "a".repeat(64),
      expectedRunId,
      state: "queued",
      createdAt: 1,
    });

    applySessionEvent(state, {
      type: "message_start",
      message: {
        role: "user",
        content: [{ type: "text", text: "extension-rewritten instruction" }],
        timestamp: Date.now(),
      },
    });

    expect(state.pendingSteerDeliveries).toEqual([]);
    expect(state.steerJournal.get("rewritten-steer")?.state).toBe("delivered");
    expect(state.messages.at(-1)).toMatchObject({
      role: "user",
      content: "extension-rewritten instruction",
    });
  });

  test("accumulates usage across the turns of one prompt", () => {
    const state = running();
    applySessionEvent(state, {
      type: "message_end",
      message: {
        role: "assistant",
        usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0, reasoning: 3 },
      },
    });
    applySessionEvent(state, {
      type: "message_end",
      message: { role: "assistant", usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: 4 } },
    });

    expect(state.currentTurnResponses?.tokens).toEqual({
      inputTokens: 17,
      outputTokens: 7,
      cacheReadTokens: 1,
      cacheWriteTokens: 4,
      reasoningTokens: 3,
    });
  });

  test("sums each model response's duration as the turn's provider time", () => {
    const state = running();
    applySessionEvent(state, {
      type: "turn_end",
      message: { role: "assistant", durationMs: 1_200, usage: { input: 1, output: 1 } },
    });
    // A legacy or deferred message carries no duration; it adds nothing.
    applySessionEvent(state, {
      type: "turn_end",
      message: { role: "assistant", usage: { input: 1, output: 1 } },
    });
    applySessionEvent(state, { type: "turn_end", message: { role: "assistant", durationMs: 300 } });

    expect(state.currentTurnApiDurationMs).toBe(1_500);
  });

  test("records Pi's aborted verdict for the turn it settles", () => {
    const completed = running();
    applySessionEvent(completed, { type: "agent_settled", aborted: false });
    expect(completed.turnAborted).toBeUndefined();

    const aborted = running();
    applySessionEvent(aborted, { type: "agent_settled", aborted: true });
    expect(aborted.turnAborted).toBe(true);
    expect(aborted.health.drift()).toBeUndefined();

    // A run nobody owns (an extension's while idle, or one already failed)
    // must not mark the next turn cancelled.
    const idle = newSessionState();
    applySessionEvent(idle, { type: "agent_settled", aborted: true });
    expect(idle.turnAborted).toBeUndefined();
  });

  test("tracks the steering and follow-up queue", () => {
    const state = running();
    applySessionEvent(state, {
      type: "queue_update",
      steering: ["stop and check"],
      followUp: ["then summarize", 42],
    });

    expect(state.queue).toEqual({ steering: ["stop and check"], followUp: ["then summarize"] });
  });

  test("reports compaction as work in flight and settles it as a boundary", () => {
    const state = running();
    applySessionEvent(state, { type: "compaction_start", reason: "threshold" });
    expect(state.compacting).toBe(true);

    applySessionEvent(state, {
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      result: { summary: "kept the plan" },
    });
    expect(state.compacting).toBe(false);
    // A boundary in the conversation, not a tool the agent chose to run.
    expect(parts(state)[0]).toMatchObject({
      type: "compaction",
      content: "kept the plan",
    });
  });

  test("leaves no card when compaction was aborted", () => {
    const state = running();
    applySessionEvent(state, { type: "compaction_start", reason: "manual" });
    applySessionEvent(state, { type: "compaction_end", reason: "manual", aborted: true });

    expect(state.compacting).toBe(false);
    expect(state.messages).toHaveLength(0);
  });

  test("renders a retry as a visible row that is still in flight", () => {
    const state = running();
    applySessionEvent(state, {
      type: "auto_retry_start",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 1000,
      errorMessage: "overloaded",
    });

    expect(parts(state)[0]).toMatchObject({
      type: "retry",
      toolState: "pending",
      retryAttempt: 2,
      content: "overloaded",
    });
  });

  test("adopts the thinking level Pi actually settled on", () => {
    const state = running();
    state.composer = { ...state.composer, selectedReasoningId: "max" };

    // Pi clamps a requested level to what the model supports, so the level in
    // flight is not always the one the picker asked for. Without this the
    // control keeps showing a selection the run is not using — and a clamped
    // turn succeeds, so nothing else would ever say so.
    applySessionEvent(state, { type: "thinking_level_changed", level: "high" });

    expect(state.composer.selectedReasoningId).toBe("high");
  });

  test("ignores a thinking level that changes nothing or names nothing", () => {
    const state = running();
    state.composer = { ...state.composer, selectedReasoningId: "high" };
    const before = state.revision;

    applySessionEvent(state, { type: "thinking_level_changed", level: "high" });
    applySessionEvent(state, { type: "thinking_level_changed", level: "" });
    applySessionEvent(state, { type: "thinking_level_changed" });

    expect(state.composer.selectedReasoningId).toBe("high");
    expect(state.revision).toBe(before);
  });

  test("adopts a session name as the transcript title", () => {
    const state = running();
    applySessionEvent(state, { type: "session_info_changed", name: "Fix the parser" });
    expect(state.title).toBe("Fix the parser");
  });

  test("ignores frames it has no vocabulary for", () => {
    const state = running();
    const before = state.revision;
    applySessionEvent(state, { type: "some_future_event", payload: { a: 1 } });
    applySessionEvent(state, "not an event");
    applySessionEvent(state, null);

    expect(state.messages).toHaveLength(0);
    expect(state.revision).toBe(before);
  });
});

/**
 * What this bridge does with a Pi event it has no branch for.
 *
 * Pi adds vocabulary between releases. Before drift recording, a new event was
 * indistinguishable from an event that never arrived.
 */
describe("event drift", () => {
  test("an unrecognised event type is counted and named, never thrown", () => {
    const state = newSessionState();

    expect(() => applySessionEvent(state, { type: "conversation_forked" })).not.toThrow();

    expect(state.health.drift()).toEqual({
      unknownEvents: 1,
      unknownKinds: ["conversation_forked"],
    });
  });

  test("a known-but-unrendered event is counted distinguishably from an SDK addition", () => {
    const state = newSessionState();
    applySessionEvent(state, { type: "turn_start" });
    applySessionEvent(state, { type: "invented_by_pi" });

    expect(state.health.drift()?.unknownKinds).toEqual(["unrendered:turn_start", "invented_by_pi"]);
  });

  test("the payload is never recorded, only the type name", () => {
    const state = newSessionState();
    applySessionEvent(state, {
      type: "secret_event",
      message: { text: "the user's private prompt" },
      apiKey: "sk-not-a-real-key",
    });

    const serialized = JSON.stringify(state.health.snapshot());
    expect(serialized).toContain("secret_event");
    expect(serialized).not.toContain("private prompt");
    expect(serialized).not.toContain("sk-not-a-real-key");
  });

  test("events the switch handles do not count as drift", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "hi" },
    });
    applySessionEvent(state, { type: "message_end" });
    applySessionEvent(state, { type: "compaction_start" });

    expect(state.health.drift()).toBeUndefined();
  });
});

describe("compaction boundaries", () => {
  test("becomes a boundary row carrying Pi's own token count", () => {
    // The synthetic tool card this replaces read as something the agent chose
    // to run, and dropped both token counts on the floor.
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, { type: "compaction_start", reason: "threshold" });
    expect(state.compacting).toBe(true);

    applySessionEvent(state, {
      type: "compaction_end",
      reason: "threshold",
      aborted: false,
      willRetry: false,
      result: {
        summary: "Earlier work on the parser.",
        firstKeptEntryId: "e-9",
        tokensBefore: 142_000,
        estimatedTokensAfter: 18_000,
      },
    });

    expect(state.compacting).toBe(false);
    const part = state.messages.at(-1)!.parts.at(-1)!;
    expect(part).toMatchObject({
      type: "compaction",
      content: "Earlier work on the parser.",
      compactedTokensBefore: 142_000,
      tokenCountText: "~18,000 tokens after",
    });
  });

  test("a compaction with no summary is still a boundary", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, {
      type: "compaction_end",
      aborted: false,
      result: { summary: "", tokensBefore: 90_000 },
    });

    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "compaction",
      content: "",
      compactedTokensBefore: 90_000,
    });
  });

  test("a failed compaction stays a failure card, not a boundary", () => {
    // Nothing was compacted, so claiming a boundary would tell the user the
    // model forgot something it still remembers.
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, {
      type: "compaction_end",
      aborted: false,
      errorMessage: "summarization model unavailable",
    });

    const part = state.messages.at(-1)!.parts.at(-1)!;
    expect(part.type).toBe("tool-invocation");
    expect(part).toMatchObject({
      toolState: "failure",
      toolError: "summarization model unavailable",
    });
  });

  test("an aborted compaction leaves no row at all", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, { type: "compaction_end", aborted: true });
    expect(state.messages).toEqual([]);
  });
});

describe("retries that settle", () => {
  test("opens pending and settles on success", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, {
      type: "auto_retry_start",
      attempt: 2,
      maxAttempts: 5,
      delayMs: 1_000,
      errorMessage: "overloaded",
    });

    const part = state.messages.at(-1)!.parts.at(-1)!;
    expect(part).toMatchObject({
      type: "retry",
      toolState: "pending",
      retryAttempt: 2,
      content: "overloaded",
    });

    applySessionEvent(state, { type: "auto_retry_end", success: true, attempt: 2 });
    expect(part.toolState).toBe("success");
  });

  test("settles as failed and adopts the final error", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, {
      type: "auto_retry_start",
      attempt: 1,
      maxAttempts: 3,
      errorMessage: "overloaded",
    });
    applySessionEvent(state, {
      type: "auto_retry_end",
      success: false,
      attempt: 3,
      finalError: "gave up after three attempts",
    });

    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "retry",
      toolState: "failure",
      content: "gave up after three attempts",
    });
  });

  test("settles the newest open retry and leaves settled ones alone", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, { type: "auto_retry_start", attempt: 1, errorMessage: "first" });
    applySessionEvent(state, { type: "auto_retry_end", success: true, attempt: 1 });
    applySessionEvent(state, { type: "auto_retry_start", attempt: 2, errorMessage: "second" });
    applySessionEvent(state, { type: "auto_retry_end", success: false, attempt: 2 });

    const retries = state.messages.flatMap((message) =>
      message.parts.filter((part) => part.type === "retry"),
    );
    expect(retries.map((part) => part.toolState)).toEqual(["success", "failure"]);
  });

  test("a compaction's summary retries are one retry row, settled by the compaction", () => {
    const state = newSessionState();
    applySessionEvent(state, { type: "compaction_start", reason: "threshold" });
    for (const [attempt, errorMessage] of [
      [1, "overloaded"],
      [2, "still overloaded"],
    ] as const) {
      applySessionEvent(state, {
        type: "summarization_retry_scheduled",
        attempt,
        maxAttempts: 3,
        delayMs: 0,
        errorMessage,
      });
      applySessionEvent(state, {
        type: "summarization_retry_attempt_start",
        source: "compaction",
        reason: "threshold",
      });
    }
    applySessionEvent(state, { type: "summarization_retry_finished" });

    const retries = () =>
      state.messages.flatMap((message) => message.parts.filter((part) => part.type === "retry"));
    // `finished` does not say whether the last attempt worked.
    expect(retries()).toMatchObject([
      { toolState: "pending", retryAttempt: 2, content: "still overloaded" },
    ]);

    applySessionEvent(state, {
      type: "compaction_end",
      reason: "threshold",
      result: { summary: "s", tokensBefore: 10 },
      aborted: false,
      willRetry: false,
    });
    expect(retries()).toMatchObject([{ toolState: "success", retryAttempt: 2 }]);
    expect(state.health.drift()?.unknownKinds ?? []).toEqual([]);
  });

  test("a compaction that fails after retrying settles its retry row as failed", () => {
    const state = newSessionState();
    applySessionEvent(state, { type: "compaction_start", reason: "manual" });
    applySessionEvent(state, {
      type: "summarization_retry_scheduled",
      attempt: 1,
      maxAttempts: 1,
      delayMs: 0,
      errorMessage: "overloaded",
    });
    applySessionEvent(state, {
      type: "compaction_end",
      reason: "manual",
      result: undefined,
      aborted: false,
      willRetry: false,
      errorMessage: "Summarization failed: overloaded",
    });
    expect(
      state.messages.flatMap((message) => message.parts.filter((part) => part.type === "retry")),
    ).toMatchObject([{ toolState: "failure", content: "Summarization failed: overloaded" }]);
  });

  test("a branch summary's retries are left to the navigate route", () => {
    const state = newSessionState();
    applySessionEvent(state, {
      type: "summarization_retry_scheduled",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 0,
      errorMessage: "overloaded",
    });
    applySessionEvent(state, {
      type: "summarization_retry_attempt_start",
      source: "branchSummary",
    });
    applySessionEvent(state, { type: "summarization_retry_finished" });
    expect(state.messages).toHaveLength(0);
  });

  test("an end with no open retry is a no-op, not a throw", () => {
    const state = newSessionState();
    state.status = "running";
    expect(() =>
      applySessionEvent(state, { type: "auto_retry_end", success: true, attempt: 1 }),
    ).not.toThrow();
  });
});

describe("tool result images", () => {
  const image = {
    type: "image",
    data: "iVBORw0KGgo=",
    mimeType: "image/png",
  };

  test("becomes its own image row instead of the word [image]", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "screenshot",
      result: { content: [{ type: "text", text: "Captured" }, image] },
    });

    const parts = state.messages.at(-1)!.parts;
    const imagePart = parts.find((part) => part.type === "image")!;
    expect(imagePart).toMatchObject({
      type: "image",
      imageSource: "viewed",
      fileUrl: "data:image/png;base64,iVBORw0KGgo=",
    });
    // The text projection no longer claims an image the user cannot see.
    const tool = parts.find((part) => part.type === "tool-invocation")!;
    expect(tool.toolOutput).toBe("Captured");
    expect(tool.toolOutput).not.toContain("[image]");
  });

  test("a re-emitted end frame does not duplicate the image", () => {
    const state = newSessionState();
    state.status = "running";
    const event = {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "screenshot",
      result: { content: [image] },
    };
    applySessionEvent(state, event);
    applySessionEvent(state, event);

    expect(state.messages.at(-1)!.parts.filter((part) => part.type === "image")).toHaveLength(1);
  });

  test("a streaming partial result does not emit an image yet", () => {
    // A partial can carry the same image repeatedly as it streams.
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, {
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "screenshot",
      partialResult: { content: [image] },
    });

    expect(state.messages.at(-1)!.parts.some((part) => part.type === "image")).toBe(false);
  });

  test("an oversized image is dropped rather than shown broken", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, {
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "screenshot",
      result: { content: [{ type: "image", data: "x".repeat(5 * 1024 * 1024) }] },
    });

    expect(state.messages.at(-1)!.parts.some((part) => part.type === "image")).toBe(false);
  });
});

describe("transcript accounting while streaming", () => {
  function thinkingEnd() {
    return { type: "message_update", assistantMessageEvent: { type: "thinking_end" } };
  }

  test("charges encoded UTF-8 bytes, not UTF-16 length", () => {
    const state = newSessionState();
    state.status = "running";
    applySessionEvent(state, textDelta("a"));
    const before = state.uncheckedTranscriptBytes;
    applySessionEvent(state, textDelta('中"\n'));
    // Part and message body both grow, each by 3 + 2 + 2 encoded bytes.
    expect(state.uncheckedTranscriptBytes - before).toBe(14);
  });

  test("part ids stay unique after the front of a message is shed", () => {
    const state = newSessionState();
    state.status = "running";
    for (let index = 0; index < MAX_PARTS_PER_MESSAGE + 40; index += 1) {
      applySessionEvent(state, thinkingDelta(`step ${index}`));
      applySessionEvent(state, thinkingEnd());
    }
    const parts = state.messages.at(-1)!.parts;
    expect(parts.length).toBeLessThanOrEqual(MAX_PARTS_PER_MESSAGE);
    const ids = parts.map((part) => part.sourcePartId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
