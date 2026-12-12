import { describe, expect, spyOn, test } from "bun:test";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { InteractionUpdateSchema } from "@cursor/sdk";
import { todoListSnapshotFromToolCall } from "@orkestrator/protocol/task-list";
import { newSessionState } from "./agent-session.js";
import { MAX_TOOL_ARGUMENT_BYTES, MAX_TOOL_TITLE_BYTES, workingDirectory } from "./config.js";
import { publicContextUsage } from "./public.js";
import { beginAssistantTurn } from "./transcript.js";
import compactionOrder from "../test-fixtures/compaction-order-1.2.0.json";
import type { BridgeToolPart, SessionState } from "./state.js";
import {
  ABANDONED_COMPACTION_NOTE,
  ABANDONED_TOOL_NOTE,
  FAILED_COMPACTION_NOTE,
  FALLBACK_COMPACTION_NOTE,
  applyInteractionUpdate,
  applyStreamUsage,
  completeStreamedProse,
  settleAbandonedToolParts,
  settleBackgroundChildren,
} from "./translate.js";

function running(): SessionState {
  const state = newSessionState();
  state.status = "running";
  return state;
}

function toolParts(state: SessionState): BridgeToolPart[] {
  return state.messages.flatMap((message) =>
    message.parts.filter((part): part is BridgeToolPart => part.type === "tool-invocation"),
  );
}

describe("text and thinking deltas", () => {
  test("coalesces consecutive text deltas into one part and the message body", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "text-delta", text: "Hello" });
    applyInteractionUpdate(state, { type: "text-delta", text: " world" });

    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]!.role).toBe("assistant");
    expect(state.messages[0]!.parts).toHaveLength(1);
    expect(state.messages[0]!.parts[0]).toMatchObject({ type: "text", content: "Hello world" });
    expect(state.messages[0]!.content).toBe("Hello world");
  });

  test("keeps thinking in its own part and out of the message body", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "thinking-delta", text: "hmm" });
    applyInteractionUpdate(state, { type: "text-delta", text: "answer" });

    expect(state.messages[0]!.parts.map((part) => part.type)).toEqual(["thinking", "text"]);
    expect(state.messages[0]!.content).toBe("answer");
  });

  test("accumulates structured-output text only when a schema turn asked for it", () => {
    const plain = running();
    applyInteractionUpdate(plain, { type: "text-delta", text: "{}" });
    expect(plain.currentTurnOutput).toBeNull();

    const structured = running();
    structured.currentTurnOutput = "";
    applyInteractionUpdate(structured, { type: "text-delta", text: '{"a":1}' });
    expect(structured.currentTurnOutput).toBe('{"a":1}');
  });

  test("keeps structured-output length memos across deltas and prose completion in two rows", () => {
    const state = running();
    state.currentTurnOutput = "";
    // Distinct row and turn buffers are essential: in the first row they
    // happen to have equal values, which masks a shared memo.
    applyInteractionUpdate(state, { type: "text-delta", text: "a".repeat(4096) });
    applyInteractionUpdate(state, { type: "step-started" });
    applyInteractionUpdate(state, { type: "text-delta", text: "b".repeat(2048) });
    applyInteractionUpdate(state, { type: "text-delta", text: "warm" });

    const row = state.messages[1]!;
    const measure = spyOn(Buffer, "byteLength");
    try {
      for (let index = 0; index < 20; index += 1) {
        applyInteractionUpdate(state, { type: "text-delta", text: "é" });
        completeStreamedProse(state, row, "!");
      }
      // Only new suffixes and small metadata should be measured; neither
      // accumulated buffer should be re-encoded on each append.
      expect(
        measure.mock.calls.filter(([value]) => typeof value === "string" && value.length >= 2048),
      ).toEqual([]);
    } finally {
      measure.mockRestore();
    }
    expect(state.messages).toHaveLength(2);
    expect(row.content).toBe("b".repeat(2048) + "warm" + "é!".repeat(20));
    expect(state.currentTurnOutput).toBe("a".repeat(4096) + row.content);
  });

  test("keeps prose in one block when reasoning is interleaved with it", () => {
    // The shape that produced a transcript chopped mid-sentence into dozens of
    // alternating fragments: Cursor emits reasoning between prose chunks, so
    // "the trailing part" is the wrong block to continue.
    const state = running();
    applyInteractionUpdate(state, { type: "text-delta", text: "Should " });
    applyInteractionUpdate(state, { type: "thinking-delta", text: "The bot still loads" });
    applyInteractionUpdate(state, { type: "text-delta", text: "a process " });
    applyInteractionUpdate(state, { type: "thinking-delta", text: " rules.txt" });
    applyInteractionUpdate(state, { type: "text-delta", text: "manager?" });

    const parts = state.messages[0]!.parts;
    expect(parts.map((part) => part.type)).toEqual(["text", "thinking"]);
    expect(parts[0]!.content).toBe("Should a process manager?");
    expect(parts[1]!.content).toBe("The bot still loads rules.txt");
    expect(state.messages[0]!.content).toBe("Should a process manager?");
  });

  test("a completed reasoning block does not absorb the next one", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "thinking-delta", text: "first" });
    applyInteractionUpdate(state, { type: "thinking-completed", thinkingDurationMs: 10 });
    applyInteractionUpdate(state, { type: "thinking-delta", text: "second" });

    const thinking = state.messages[0]!.parts.filter((part) => part.type === "thinking");
    expect(thinking.map((part) => part.content)).toEqual(["first", "second"]);
  });

  test("a tool call separates the prose before it from the prose after", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "text-delta", text: "Reading the file." });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "c1",
      modelCallId: "m1",
      toolCall: { type: "read", args: { path: "a.ts" } },
    });
    applyInteractionUpdate(state, { type: "text-delta", text: "It defines two exports." });

    // Folding the later prose back into the first block would render it above
    // the card that produced it.
    expect(state.messages[0]!.parts.map((part) => part.type)).toEqual([
      "text",
      "tool-invocation",
      "text",
    ]);
  });

  test("a sub-agent's prose never continues the parent's block", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "text-delta", text: "Delegating." });
    applyInteractionUpdate(state, {
      type: "tool-call-delta",
      callId: "launch",
      modelCallId: "m1",
      taskUpdate: { type: "text-delta", text: "child output" },
    });
    applyInteractionUpdate(state, { type: "text-delta", text: " Done." });

    const texts = state.messages[0]!.parts.filter((part) => part.type === "text");
    expect(texts.map((part) => [part.parentTaskUseId, part.content])).toEqual([
      [undefined, "Delegating. Done."],
      ["launch", "child output"],
    ]);
  });

  test("an unknown update type is ignored rather than fatal", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "some-future-frame", payload: 1 });
    applyInteractionUpdate(state, null);
    applyInteractionUpdate(state, { noType: true });
    expect(state.messages).toHaveLength(0);
  });
});

describe("tool call lifecycle", () => {
  test("patches one card from partial through completed", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "partial-tool-call",
      callId: "c1",
      modelCallId: "m1",
      toolCall: { type: "shell", args: { command: "bun te" } },
    });
    expect(toolParts(state)).toHaveLength(1);
    expect(toolParts(state)[0]!.toolState).toBe("pending");

    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "c1",
      modelCallId: "m1",
      toolCall: { type: "shell", args: { command: "bun test" } },
    });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "c1",
      modelCallId: "m1",
      toolCall: {
        type: "shell",
        args: { command: "bun test" },
        result: {
          status: "success",
          value: { exitCode: 0, signal: "", stdout: "pass", stderr: "", executionTime: 1 },
        },
      },
    });

    const parts = toolParts(state);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      toolUseId: "c1",
      toolName: "shell",
      toolState: "success",
      toolOutput: "pass",
    });
  });

  test("plan mode stamps planReview on the assistant message", () => {
    const state = running();
    state.composer.selectedModeId = "plan";
    applyInteractionUpdate(state, { type: "text-delta", text: "Here is the plan." });
    expect(state.messages[0]).toMatchObject({
      role: "assistant",
      planReview: true,
      content: "Here is the plan.",
    });
  });

  test("a read-only plan-mode turn marks its rows as offering no plan", () => {
    const state = running();
    state.composer.selectedModeId = "plan";
    state.readOnly = true;
    applyInteractionUpdate(state, { type: "text-delta", text: "Review findings." });
    expect(state.messages[0]).toMatchObject({ role: "assistant", planReview: false });
  });

  test("build mode does not stamp planReview", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "text-delta", text: "Implementing." });
    expect(state.messages[0]!.planReview).toBeUndefined();
  });

  test("keeps live createPlan metadata inside the configured byte bounds", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "plan-1",
      modelCallId: "model-1",
      toolCall: {
        type: "createPlan",
        args: { name: "n".repeat(MAX_TOOL_TITLE_BYTES * 2), plan: "# Plan" },
        result: { status: "success", value: {} },
      },
    });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "plan-2",
      modelCallId: "model-1",
      toolCall: {
        type: "createPlan",
        args: { plan: `# ${"h".repeat(MAX_TOOL_TITLE_BYTES * 2)}` },
        result: { status: "success", value: {} },
      },
    });

    const plans = toolParts(state);
    expect(plans).toHaveLength(2);
    expect(
      plans.every((plan) => Buffer.byteLength(plan.toolTitle ?? "") <= MAX_TOOL_TITLE_BYTES),
    ).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(plans[0]!.toolArgs))).toBeLessThanOrEqual(
      MAX_TOOL_ARGUMENT_BYTES,
    );
    expect(plans[1]!.toolArgs).toBeUndefined();
  });

  test("a failed call settles as a failure", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "c1",
      modelCallId: "m1",
      toolCall: {
        type: "read",
        args: { path: "gone.ts" },
        result: { status: "error", error: { message: "ENOENT" } },
      },
    });
    expect(toolParts(state)[0]).toMatchObject({ toolState: "failure", toolError: "ENOENT" });
  });

  test("a call without an id is dropped rather than creating an unpatchable card", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      modelCallId: "m1",
      toolCall: { type: "shell", args: { command: "x" } },
    });
    expect(toolParts(state)).toHaveLength(0);
  });

  test("charges only the delta of a patched card against the transcript budget", () => {
    const state = running();
    const start = { type: "tool-call-started", callId: "c1", modelCallId: "m1" };
    applyInteractionUpdate(state, {
      ...start,
      toolCall: { type: "read", args: { path: "a.ts" } },
    });
    const afterFirst = state.uncheckedTranscriptBytes;
    applyInteractionUpdate(state, {
      ...start,
      toolCall: { type: "read", args: { path: "a.ts" } },
    });
    // Re-applying an identical frame adds no bytes: the card was already
    // charged, so a streaming turn cannot re-bill the same payload per frame.
    expect(state.uncheckedTranscriptBytes).toBe(afterFirst);
  });
});

describe("shell output deltas", () => {
  test("streams into the newest pending shell card", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "c1",
      modelCallId: "m1",
      toolCall: { type: "shell", args: { command: "tail -f log" } },
    });
    applyInteractionUpdate(state, { type: "shell-output-delta", event: { text: "line 1\n" } });
    applyInteractionUpdate(state, { type: "shell-output-delta", event: { chunk: "line 2\n" } });

    expect(toolParts(state)[0]!.toolOutput).toBe("line 1\nline 2\n");
  });

  test("a settled call supersedes its streamed buffer", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "c1",
      modelCallId: "m1",
      toolCall: { type: "shell", args: { command: "echo hi" } },
    });
    applyInteractionUpdate(state, { type: "shell-output-delta", event: { text: "partial" } });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "c1",
      modelCallId: "m1",
      toolCall: {
        type: "shell",
        args: { command: "echo hi" },
        result: {
          status: "success",
          value: { exitCode: 0, signal: "", stdout: "hi\n", stderr: "", executionTime: 1 },
        },
      },
    });
    expect(toolParts(state)[0]!.toolOutput).toBe("hi\n");
  });

  test("a delta with no pending shell card is dropped, not misfiled", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "c1",
      modelCallId: "m1",
      toolCall: { type: "read", args: { path: "a.ts" } },
    });
    applyInteractionUpdate(state, { type: "shell-output-delta", event: { text: "stray" } });
    expect(toolParts(state)[0]!.toolOutput).toBeUndefined();
  });

  // SDK 1.5.3 relays a running shell call's output as `shell-tool-call-delta`,
  // addressed by call id.
  test("a call-addressed delta streams into its own card, not the newest one", () => {
    const state = running();
    for (const callId of ["c1", "c2"]) {
      applyInteractionUpdate(state, {
        type: "tool-call-started",
        callId,
        modelCallId: "m1",
        toolCall: { type: "shell", args: { command: `run ${callId}` } },
      });
    }
    const delta = (callId: string, stream: "stdout" | "stderr", content: string) =>
      InteractionUpdateSchema.parse({
        type: "shell-tool-call-delta",
        callId,
        modelCallId: "m1",
        stream,
        content,
      });
    applyInteractionUpdate(state, delta("c1", "stdout", "line 1\n"));
    applyInteractionUpdate(state, delta("c1", "stderr", "warn\n"));

    const [first, second] = toolParts(state);
    expect(first!.toolOutput).toBe("line 1\nwarn\n");
    expect(second!.toolOutput).toBeUndefined();
    const progress = state.messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "progress");
    expect(progress).toMatchObject({ toolUseId: "c1", content: "warn" });
    expect(state.health.drift()).toBeUndefined();
  });

  test("a call-addressed delta after the result is dropped", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "c1",
      modelCallId: "m1",
      toolCall: {
        type: "shell",
        args: { command: "echo hi" },
        result: {
          status: "success",
          value: { exitCode: 0, signal: "", stdout: "hi\n", stderr: "", executionTime: 1 },
        },
      },
    });
    applyInteractionUpdate(state, {
      type: "shell-tool-call-delta",
      callId: "c1",
      modelCallId: "m1",
      stream: "stdout",
      content: "late",
    });
    expect(toolParts(state)[0]!.toolOutput).toBe("hi\n");
  });

  test("one card never takes the same output from both shell channels", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "c1",
      modelCallId: "m1",
      toolCall: { type: "shell", args: { command: "echo hi" } },
    });
    applyInteractionUpdate(state, {
      type: "shell-tool-call-delta",
      callId: "c1",
      modelCallId: "m1",
      stream: "stdout",
      content: "hi\n",
    });
    applyInteractionUpdate(state, { type: "shell-output-delta", event: { data: "hi\n" } });
    expect(toolParts(state)[0]!.toolOutput).toBe("hi\n");
  });
});

describe("nested sub-agent updates", () => {
  test("attributes a nested tool call to its launch card", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "launch",
      modelCallId: "m1",
      toolCall: { type: "task", args: { description: "Review", prompt: "look" } },
    });
    applyInteractionUpdate(state, {
      type: "tool-call-delta",
      callId: "launch",
      modelCallId: "m1",
      taskUpdate: {
        type: "tool-call-started",
        callId: "child",
        modelCallId: "m2",
        toolCall: { type: "read", args: { path: "b.ts" } },
      },
    });
    applyInteractionUpdate(state, {
      type: "tool-call-delta",
      callId: "launch",
      modelCallId: "m1",
      taskUpdate: { type: "text-delta", text: "child says hi" },
    });

    const parts = toolParts(state);
    expect(parts.find((part) => part.toolUseId === "child")?.parentTaskUseId).toBe("launch");
    const nestedText = state.messages[0]!.parts.find(
      (part) => part.type === "text" && part.parentTaskUseId === "launch",
    );
    expect(nestedText).toMatchObject({ content: "child says hi" });
    // Nested prose belongs in its own card, not in the parent message body.
    expect(state.messages[0]!.content).toBe("");
  });

  test("a foreground sub-agent settles when its launch completes", () => {
    const state = running();
    const launch = { type: "task", args: { description: "Inline", prompt: "p" } };
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "l1",
      modelCallId: "m1",
      toolCall: launch,
    });
    expect(state.activeSubagentDescriptors.size).toBe(1);

    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "l1",
      modelCallId: "m1",
      toolCall: {
        ...launch,
        result: {
          status: "success",
          value: { isBackground: false, backgroundReason: "unspecified" },
        },
      },
    });
    expect(state.activeSubagentDescriptors.size).toBe(0);
    expect(toolParts(state)[0]!.agentState).toBe("finished");
  });

  test("a background sub-agent holds the session busy past its launch", () => {
    const state = running();
    const launch = { type: "task", args: { description: "Background", prompt: "p" } };
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "l1",
      modelCallId: "m1",
      toolCall: launch,
    });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "l1",
      modelCallId: "m1",
      toolCall: {
        ...launch,
        result: {
          status: "success",
          value: { isBackground: true, backgroundReason: "agentRequest", agentId: "a1" },
        },
      },
    });
    expect(state.activeSubagentDescriptors.size).toBe(1);
    expect(toolParts(state)[0]!.agentState).toBe("active");

    settleBackgroundChildren(state);
    expect(state.activeSubagentDescriptors.size).toBe(0);
    expect(toolParts(state)[0]!.agentState).toBe("finished");
    expect(toolParts(state)[0]!.toolOutput).toContain("still running in the background");
  });

  test("a failed background launch settles immediately", () => {
    const state = running();
    const launch = { type: "task", args: { description: "Bad", prompt: "p" } };
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "l1",
      modelCallId: "m1",
      toolCall: launch,
    });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "l1",
      modelCallId: "m1",
      toolCall: { ...launch, result: { status: "error", error: { message: "no capacity" } } },
    });
    expect(state.activeSubagentDescriptors.size).toBe(0);
    expect(toolParts(state)[0]!.agentState).toBe("failed");
  });
});

describe("abandoned tool cards", () => {
  test("pending tool cards settle when the parent run ends", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "mcp-1",
      modelCallId: "m1",
      toolCall: {
        type: "mcp",
        args: {
          providerIdentifier: "orkestrator",
          toolName: "update_ticket",
          args: { status: "done" },
        },
      },
    });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "todos-1",
      modelCallId: "m1",
      toolCall: {
        type: "updateTodos",
        args: { todos: [{ content: "Ship it", status: "completed" }] },
        result: {
          status: "success",
          value: { todos: [{ content: "Ship it", status: "completed" }] },
        },
      },
    });

    const before = toolParts(state);
    expect(before[0]).toMatchObject({ toolUseId: "mcp-1", toolState: "pending" });
    expect(before[1]).toMatchObject({ toolUseId: "todos-1", toolState: "success" });

    state.messages[0]!.parts.push({
      type: "progress",
      content: "calling",
      sourcePartId: "progress-1",
      sourceMessageId: state.messages[0]!.id,
      toolUseId: "mcp-1",
    });

    settleAbandonedToolParts(state);
    const after = toolParts(state);
    expect(after[0]).toMatchObject({
      toolUseId: "mcp-1",
      toolState: "failure",
      toolError: ABANDONED_TOOL_NOTE,
    });
    expect(after[1]).toMatchObject({ toolUseId: "todos-1", toolState: "success" });
    expect(state.messages[0]!.parts.some((part) => part.type === "progress")).toBe(false);
  });

  test("keeps an error the card already had", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "c1",
      modelCallId: "m1",
      toolCall: { type: "read", args: { path: "a.ts" } },
    });
    toolParts(state)[0]!.toolError = "already noted";

    settleAbandonedToolParts(state);
    expect(toolParts(state)[0]).toMatchObject({
      toolState: "failure",
      toolError: "already noted",
    });
  });

  test("fails a compaction left pending by an interrupted summary", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "summary-started" });
    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "compaction",
      toolState: "pending",
    });

    settleAbandonedToolParts(state);
    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "compaction",
      toolState: "failure",
      content: ABANDONED_COMPACTION_NOTE,
    });
  });

  test("keeps a compaction summary that already arrived", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "summary-started" });
    applyInteractionUpdate(state, { type: "summary-completed", summary: "kept the plan" });

    settleAbandonedToolParts(state);
    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "compaction",
      toolState: "success",
      content: "kept the plan",
    });
  });
});

describe("session-wide state", () => {
  test("holds the newest todo list for restart recovery", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "c1",
      modelCallId: "m1",
      toolCall: {
        type: "updateTodos",
        args: { todos: [] },
        result: {
          status: "success",
          value: { todos: [{ content: "ship it", status: "inProgress" }], totalCount: 1 },
        },
      },
    });
    expect(state.todos).toEqual([{ content: "ship it", status: "in_progress" }]);
  });

  test("records turn usage from turn-ended", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "turn-ended",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 5,
        cacheWriteTokens: 0,
        reasoningTokens: 7,
      },
    });
    expect(state.currentTurnUsage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
      reasoningTokens: 7,
    });
    expect(state.currentRunUsage).toEqual(state.currentTurnUsage);
  });

  test("publishes token-delta progress before the first exact usage frame", () => {
    const state = running();
    state.composer.selectedModelId = "grok-4.6";
    state.currentRunModelId = "grok-4.6";

    applyInteractionUpdate(state, { type: "token-delta", tokens: 12 });
    applyInteractionUpdate(state, { type: "token-delta", tokens: 8.9 });

    expect(state.currentRunUsage).toBeUndefined();
    expect(state.currentTurnOutputTokenEstimate).toBe(20);
    expect(publicContextUsage(state)).toMatchObject({
      modelId: "grok-4.6",
      usedTokens: 20,
      lastTurnTokens: 20,
      sessionTokens: 20,
      estimated: true,
    });
  });

  test("keeps persisted context occupancy while only output is estimated", () => {
    const state = running();
    state.composer.selectedModelId = "grok-4.6";
    state.currentRunModelId = "grok-4.6";
    state.usage = {
      turn: { inputTokens: 150_000, outputTokens: 2_000 },
      context: { inputTokens: 150_000, outputTokens: 2_000 },
      sessionTokenFloor: 152_000,
      modelId: "grok-4.6",
      updatedAt: new Date(1).toISOString(),
    };
    // This is the prompt-start state before the first exact frame of the new
    // turn. An output delta must advance the gauge from its prior occupancy,
    // not replace that occupancy with a tiny output-only number.
    state.currentTurnUsage = {};

    applyInteractionUpdate(state, { type: "token-delta", tokens: 17 });

    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 152_017,
      lastTurnTokens: 17,
      sessionTokens: 152_017,
      estimated: true,
    });
  });

  test("accepts token deltas parsed by the pinned Cursor SDK contract", () => {
    const state = running();
    const updates = [
      InteractionUpdateSchema.parse({ type: "token-delta", tokens: 3 }),
      InteractionUpdateSchema.parse({ type: "token-delta", tokens: 4 }),
    ];

    for (const update of updates) applyInteractionUpdate(state, update);

    expect(state.currentTurnOutputTokenEstimate).toBe(7);
  });

  test("ignores unusable token deltas without changing observable state", () => {
    const state = running();
    const revision = state.revision;
    const values: unknown[] = ["5", Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 0.9];

    for (const tokens of values) applyInteractionUpdate(state, { type: "token-delta", tokens });

    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(state.currentRunUsageUpdatedAt).toBeUndefined();
    expect(state.revision).toBe(revision);
  });

  test("reconciles token-delta progress to exact usage at each turn boundary", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "token-delta", tokens: 10 });
    applyInteractionUpdate(state, {
      type: "turn-ended",
      usage: { inputTokens: 100, outputTokens: 8, cacheReadTokens: 20, cacheWriteTokens: 0 },
    });

    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(publicContextUsage(state)).toMatchObject({
      lastTurnTokens: 128,
      sessionTokens: 128,
    });
    expect(publicContextUsage(state)).not.toHaveProperty("estimated");

    applyInteractionUpdate(state, { type: "token-delta", tokens: 5 });
    expect(publicContextUsage(state)).toMatchObject({
      lastTurnTokens: 133,
      sessionTokens: 133,
      estimated: true,
    });
  });

  test("does not charge a nested sub-agent token estimate to the parent run", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-delta",
      callId: "child-launch",
      taskUpdate: { type: "token-delta", tokens: 500 },
    });

    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(publicContextUsage(state)).toBeUndefined();
  });

  test("accumulates completed model-call usage while retaining the latest context", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "turn-ended",
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0 },
    });
    applyInteractionUpdate(state, {
      type: "turn-ended",
      usage: { inputTokens: 140, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 1 },
    });

    expect(state.currentTurnUsage).toEqual({
      inputTokens: 140,
      outputTokens: 30,
      cacheReadTokens: 10,
      cacheWriteTokens: 1,
    });
    expect(state.currentRunUsage).toEqual({
      inputTokens: 240,
      outputTokens: 50,
      cacheReadTokens: 15,
      cacheWriteTokens: 1,
    });
    expect(state.currentRunUsageUpdatedAt).toBeDefined();
    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 181,
      lastTurnTokens: 306,
      sessionTokens: 306,
    });
  });

  test("model-call-completed is the live occupancy reading and survives a turn total", () => {
    const state = running();
    state.composer.selectedModelId = "grok-4.6";
    state.currentRunModelId = "grok-4.6";
    const first = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0 };
    const second = { inputTokens: 140, outputTokens: 30, cacheReadTokens: 10, cacheWriteTokens: 1 };

    applyInteractionUpdate(state, { type: "token-delta", tokens: 9 });
    applyInteractionUpdate(
      state,
      InteractionUpdateSchema.parse({
        type: "model-call-completed",
        modelCallId: "m1",
        usage: first,
      }),
    );
    // Exact usage supersedes the call's estimate.
    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(state.currentTurnUsage).toEqual(first);
    expect(publicContextUsage(state)).toMatchObject({ usedTokens: 125, lastTurnTokens: 125 });

    applyInteractionUpdate(state, {
      type: "model-call-completed",
      modelCallId: "m2",
      usage: second,
    });
    expect(publicContextUsage(state)).toMatchObject({ usedTokens: 181, lastTurnTokens: 306 });

    // `turn-ended` reports the turn's total. It neither replaces the last
    // call as the occupancy reading nor counts the calls a second time.
    applyInteractionUpdate(state, {
      type: "turn-ended",
      usage: { inputTokens: 240, outputTokens: 50, cacheReadTokens: 15, cacheWriteTokens: 1 },
    });
    expect(state.currentTurnUsage).toEqual(second);
    expect(state.currentRunUsage).toEqual({
      inputTokens: 240,
      outputTokens: 50,
      cacheReadTokens: 15,
      cacheWriteTokens: 1,
    });
    expect(publicContextUsage(state)).toMatchObject({ usedTokens: 181, lastTurnTokens: 306 });
    expect(state.health.drift()).toBeUndefined();
  });

  test("a per-call turn-ended beside model-call-completed counts each call once", () => {
    const state = running();
    const call = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0 };
    for (const modelCallId of ["m1", "m2"]) {
      applyInteractionUpdate(state, { type: "model-call-completed", modelCallId, usage: call });
      applyInteractionUpdate(state, { type: "turn-ended", usage: call });
    }
    expect(state.currentRunUsage).toEqual({
      inputTokens: 200,
      outputTokens: 40,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
    });
  });

  test("a model-call-completed without usable usage changes nothing", () => {
    const state = running();
    const revision = state.revision;
    applyInteractionUpdate(state, { type: "model-call-completed", modelCallId: "m1" });
    applyInteractionUpdate(state, { type: "model-call-completed", modelCallId: "m1", usage: {} });
    expect(state.currentRunModelCalls).toBeUndefined();
    expect(state.revision).toBe(revision);
    expect(state.health.drift()).toBeUndefined();
  });

  test("retains omitted latest-call categories and ignores empty usage updates", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "turn-ended",
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5 },
    });
    const revision = state.revision;

    applyInteractionUpdate(state, { type: "turn-ended", usage: {} });
    expect(state.revision).toBe(revision);
    applyInteractionUpdate(state, { type: "turn-ended", usage: { outputTokens: 7 } });

    expect(state.currentTurnUsage).toEqual({
      inputTokens: 100,
      outputTokens: 7,
      cacheReadTokens: 5,
    });
    expect(state.currentRunUsage).toEqual({
      inputTokens: 100,
      outputTokens: 27,
      cacheReadTokens: 5,
    });
  });

  test("takes the larger independent usage source without double-counting it", () => {
    const state = running();
    const first = { inputTokens: 100, outputTokens: 20 };
    applyInteractionUpdate(state, { type: "turn-ended", usage: first });
    applyStreamUsage(state, { ...first, totalTokens: 120 }, first);

    expect(state.currentRunUsage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
    });

    const second = { inputTokens: 40, outputTokens: 10 };
    applyInteractionUpdate(state, { type: "turn-ended", usage: second });
    applyStreamUsage(state, { inputTokens: 140, outputTokens: 30, totalTokens: 170 }, second);
    expect(state.currentRunUsage).toEqual({
      inputTokens: 140,
      outputTokens: 30,
      totalTokens: 170,
    });
  });

  test("does not charge a nested sub-agent turn to the parent run", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-delta",
      callId: "child-launch",
      taskUpdate: {
        type: "turn-ended",
        usage: { inputTokens: 500, outputTokens: 50 },
      },
    });

    expect(state.currentTurnUsage).toBeUndefined();
    expect(state.currentRunUsage).toBeUndefined();
  });

  test("uses the active run model instead of durable usage from a previous model", () => {
    const state = running();
    state.composer.models = [
      {
        platform: "cursor",
        id: "old-model",
        label: "Old",
        providerLabel: "Cursor",
        contextWindow: 1_000,
      },
      {
        platform: "cursor",
        id: "new-model",
        label: "New",
        providerLabel: "Cursor",
        contextWindow: 2_000,
      },
    ];
    state.composer.selectedModelId = "new-model";
    state.usage = {
      turn: { inputTokens: 100, outputTokens: 10 },
      modelId: "old-model",
      sessionTokenFloor: 110,
      updatedAt: new Date(0).toISOString(),
    };
    state.currentRunModelId = "new-model";
    state.currentRunUsage = { inputTokens: 20, outputTokens: 5 };
    state.currentTurnUsage = { inputTokens: 20, outputTokens: 5 };
    state.currentRunUsageUpdatedAt = new Date(1).toISOString();

    expect(publicContextUsage(state)).toMatchObject({
      modelId: "new-model",
      maximumTokens: 2_000,
      usedTokens: 25,
      lastTurnTokens: 25,
      sessionTokens: 135,
    });
  });

  test("renders a context compaction as a boundary, not a tool card", () => {
    // The synthetic card this replaces read as something the agent chose to
    // run. A compaction is a boundary in the conversation.
    const state = running();
    applyInteractionUpdate(state, { type: "summary", summary: "we did three things" });
    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "compaction",
      toolState: "success",
      content: "we did three things",
    });
  });

  test("opens the boundary while the summary is still being produced", () => {
    // Compaction can take a while; a session that appears to stall with nothing
    // to explain it is what the pending state fixes.
    const state = running();
    applyInteractionUpdate(state, { type: "summary-started" });
    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "compaction",
      toolState: "pending",
      content: "",
    });

    applyInteractionUpdate(state, { type: "summary-completed", summary: "kept the plan" });
    const parts = state.messages.at(-1)!.parts.filter((part) => part.type === "compaction");
    // One boundary, settled — not a pending row plus a settled one.
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ toolState: "success", content: "kept the plan" });
  });

  test("a `summary` that arrives after `summary-started` settles the open boundary", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "summary-started" });
    applyInteractionUpdate(state, { type: "summary", summary: "we did three things" });

    const parts = state.messages.at(-1)!.parts.filter((part) => part.type === "compaction");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ toolState: "success", content: "we did three things" });
  });

  test("a completion with no open boundary still records one", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "summary-completed", summary: "late" });
    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "compaction",
      toolState: "success",
      content: "late",
    });
  });

  test("a failed compaction settles its boundary as a failure", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "summary-started" });
    // Parsed by the SDK's own schema, so a release that drops the field fails here.
    applyInteractionUpdate(
      state,
      InteractionUpdateSchema.parse({ type: "summary-completed", failed: true }),
    );

    const parts = state.messages.at(-1)!.parts.filter((part) => part.type === "compaction");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ toolState: "failure", content: FAILED_COMPACTION_NOTE });
  });

  test("a fallback compaction says the transcript was trimmed", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "summary-started" });
    applyInteractionUpdate(state, { type: "summary-completed", fallback: true });

    expect(state.messages.at(-1)!.parts.at(-1)).toMatchObject({
      type: "compaction",
      toolState: "success",
      content: FALLBACK_COMPACTION_NOTE,
    });
  });

  test("replays the signed-in SDK 1.2.0 compaction ordering as one boundary", () => {
    const state = running();
    for (const update of compactionOrder.updates) {
      applyInteractionUpdate(
        state,
        InteractionUpdateSchema.parse(
          update.type === "summary" ? { ...update, summary: "Synthetic summary" } : update,
        ),
      );
    }
    expect(state.messages.flatMap((row) => row.parts)).toEqual([
      expect.objectContaining({
        type: "compaction",
        toolState: "success",
        content: "Synthetic summary",
      }),
    ]);
  });

  test("a completion after the summary settles that boundary instead of adding one", () => {
    const state = running();
    applyInteractionUpdate(state, { type: "summary-started" });
    applyInteractionUpdate(state, { type: "summary", summary: "trimmed copy" });
    applyInteractionUpdate(state, { type: "summary-completed", fallback: true });

    const parts = state.messages.at(-1)!.parts.filter((part) => part.type === "compaction");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      toolState: "success",
      content: `${FALLBACK_COMPACTION_NOTE}.\n\ntrimmed copy`,
    });
  });

  test.each([
    [{}, "success", "kept the plan"],
    [{ fallback: true }, "success", `${FALLBACK_COMPACTION_NOTE}.\n\nkept the plan`],
    [{ failed: true }, "failure", `${FAILED_COMPACTION_NOTE}.\n\nkept the plan`],
  ] as const)(
    "keeps one boundary when completion %j precedes the summary",
    (outcome, toolState, content) => {
      const state = running();
      applyInteractionUpdate(state, InteractionUpdateSchema.parse({ type: "summary-started" }));
      applyInteractionUpdate(
        state,
        InteractionUpdateSchema.parse({ type: "summary-completed", ...outcome }),
      );
      const boundary = state.messages[0]!.parts[0]!;
      // A late summary must revise its owner even after another model step opens.
      applyInteractionUpdate(state, { type: "step-started", modelCallId: "next" });
      applyInteractionUpdate(state, { type: "text-delta", text: "Continuing." });
      const revision = state.revision;
      applyInteractionUpdate(
        state,
        InteractionUpdateSchema.parse({ type: "summary", summary: "kept the plan" }),
      );

      const parts = state.messages.flatMap((row) =>
        row.parts.filter((part) => part.type === "compaction"),
      );
      expect(parts).toHaveLength(1);
      expect(parts[0]).toBe(boundary);
      expect(parts[0]).toMatchObject({ toolState, content });
      expect(state.revision).toBeGreaterThan(revision);
    },
  );

  test("a late failed completion preserves the summary with an explicit failure note", () => {
    const state = running();
    for (const update of [
      { type: "summary-started" },
      { type: "summary", summary: "kept the plan" },
      { type: "summary-completed", failed: true },
      { type: "summary-completed", failed: true },
    ])
      applyInteractionUpdate(state, InteractionUpdateSchema.parse(update));

    expect(state.messages.flatMap((row) => row.parts)).toEqual([
      expect.objectContaining({
        type: "compaction",
        toolState: "failure",
        content: `${FAILED_COMPACTION_NOTE}.\n\nkept the plan`,
      }),
    ]);
  });

  test("pairs successive compactions separately and leaves summary-only events distinct", () => {
    const state = running();
    for (const summary of ["first", "second"]) {
      applyInteractionUpdate(state, { type: "summary-started" });
      applyInteractionUpdate(state, { type: "summary-completed", fallback: true });
      applyInteractionUpdate(state, { type: "summary", summary });
    }
    applyInteractionUpdate(state, { type: "summary", summary: "standalone" });
    expect(state.messages.flatMap((row) => row.parts.map((part) => part.content))).toEqual([
      `${FALLBACK_COMPACTION_NOTE}.\n\nfirst`,
      `${FALLBACK_COMPACTION_NOTE}.\n\nsecond`,
      "standalone",
    ]);
  });

  test("does not attach a new turn's summary to an earlier completion", () => {
    const state = running();
    beginAssistantTurn(state);
    applyInteractionUpdate(state, { type: "summary-started" });
    applyInteractionUpdate(state, { type: "summary-completed", failed: true });
    beginAssistantTurn(state);
    applyInteractionUpdate(state, { type: "summary", summary: "new turn" });
    expect(state.messages.flatMap((row) => row.parts.map((part) => part.content))).toEqual([
      FAILED_COMPACTION_NOTE,
      "new turn",
    ]);
  });

  test("an appended user message becomes a user row", () => {
    // This is where a steered prompt lands. Without a row the steer vanished
    // and the user was left with an answer to a question they could not see.
    const state = running();
    applyInteractionUpdate(state, {
      type: "user-message-appended",
      userMessage: {
        type: "user_message",
        session_id: "session-1",
        text: "actually, use tabs",
        images: [{ type: "base64", data: "iVBORw0KGgo=" }],
      },
    });

    const message = state.messages.at(-1)!;
    expect(message.role).toBe("user");
    expect(message.content).toBe("actually, use tabs");
  });

  test("an appended user message with no text is not a row", () => {
    const state = running();
    const before = state.messages.length;
    applyInteractionUpdate(state, {
      type: "user-message-appended",
      userMessage: { type: "user_message", session_id: "session-1", text: "" },
    });
    expect(state.messages).toHaveLength(before);
  });
});

describe("shell progress", () => {
  function startShell(state: ReturnType<typeof running>) {
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "call-1",
      toolCall: { type: "shell", args: { command: "bun test" } },
    });
  }

  test("keeps one live progress line beside the accumulating output", () => {
    const state = running();
    startShell(state);
    applyInteractionUpdate(state, {
      type: "shell-output-delta",
      event: { output: "compiling\nlinking\n" },
    });
    applyInteractionUpdate(state, {
      type: "shell-output-delta",
      event: { output: "running tests\n" },
    });

    const progress = state.messages.at(-1)!.parts.filter((part) => part.type === "progress");
    // The newest line only: progress is a hint over the tool state, so a
    // backlog of superseded lines is noise.
    expect(progress).toHaveLength(1);
    expect(progress[0]).toMatchObject({ toolUseId: "call-1", content: "running tests" });
  });

  test("drops the progress line when the call settles", () => {
    const state = running();
    startShell(state);
    applyInteractionUpdate(state, {
      type: "shell-output-delta",
      event: { output: "running tests\n" },
    });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "call-1",
      toolCall: {
        type: "shell",
        args: { command: "bun test" },
        result: { status: "success", value: {} },
      },
    });

    // A settled row still showing a progress line reports work that has
    // already stopped.
    expect(state.messages.at(-1)!.parts.some((part) => part.type === "progress")).toBe(false);
  });
});

describe("generated images", () => {
  test("becomes an image row pointing at the file, never at the bytes", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "call-img",
      toolCall: {
        type: "generateImage",
        args: { description: "a cat in a hard hat" },
        result: { status: "success", value: { filePath: "/workspace/cat.png" } },
      },
    });

    expect(state.messages.at(-1)!.parts.find((part) => part.type === "image")).toMatchObject({
      type: "image",
      imageSource: "generated",
      content: "a cat in a hard hat",
      fileUrl: "file:///workspace/cat.png",
    });
  });

  test("a re-rendered settled call does not append a second copy", () => {
    const state = running();
    const update = {
      type: "tool-call-completed",
      callId: "call-img",
      toolCall: {
        type: "generateImage",
        args: {},
        result: { status: "success", value: { filePath: "/workspace/cat.png" } },
      },
    };
    applyInteractionUpdate(state, update);
    applyInteractionUpdate(state, update);

    expect(state.messages.at(-1)!.parts.filter((part) => part.type === "image")).toHaveLength(1);
  });
});

describe("screen recordings", () => {
  const save = (path: string | undefined) => ({
    type: "tool-call-completed",
    callId: "call-rec",
    toolCall: {
      type: "recordScreen",
      args: { mode: "SAVE_RECORDING" },
      result: { status: "success", value: { ...(path ? { path } : {}), recordingDurationMs: 900 } },
    },
  });

  test("a saved recording becomes a file row the renderer can open", () => {
    const state = running();
    applyInteractionUpdate(state, save("/workspace/my recording.mp4"));

    const parts = state.messages.at(-1)!.parts;
    expect(parts.find((part) => part.type === "tool-invocation")).toMatchObject({
      toolTitle: "Save screen recording",
      toolOutput: "Recording saved (0.9 s) to /workspace/my recording.mp4",
      toolState: "success",
    });
    expect(parts.find((part) => part.type === "file")).toMatchObject({
      type: "file",
      content: "/workspace/my recording.mp4",
      // Percent-encoded, so the renderer's URL parser recovers the exact path.
      fileUrl: "file:///workspace/my%20recording.mp4",
      sourcePartId: "file:call-rec",
    });
  });

  test("a re-rendered settled call does not append a second row", () => {
    const state = running();
    applyInteractionUpdate(state, save("/workspace/rec.mp4"));
    applyInteractionUpdate(state, save("/workspace/rec.mp4"));

    expect(state.messages.at(-1)!.parts.filter((part) => part.type === "file")).toHaveLength(1);
  });

  test("preserves the leading space of a reported relative recording path", () => {
    const state = running();
    const reported = " recordings/clip.mp4";
    applyInteractionUpdate(state, save(reported));
    const file = state.messages.at(-1)!.parts.find((part) => part.type === "file");
    expect(file?.content).toBe(resolve(workingDirectory, reported));
    expect(fileURLToPath(file!.fileUrl!)).toBe(resolve(workingDirectory, reported));
  });

  test("an inherited property name still renders the generic recording title", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "unknown-mode",
      toolCall: { type: "recordScreen", args: { mode: "constructor" } },
    });
    expect(toolParts(state)[0]?.toolTitle).toBe("Screen recording");
  });

  test("appends a nested save to the row holding the sub-agent's call", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "launch",
      modelCallId: "parent",
      toolCall: { type: "task", args: { description: "Record", prompt: "Record the screen" } },
    });
    const taskUpdate = save("/workspace/sub-agent.mp4");
    const nested = { type: "tool-call-delta", callId: "launch", modelCallId: "parent" };
    applyInteractionUpdate(state, {
      ...nested,
      taskUpdate: { ...taskUpdate, type: "tool-call-started", modelCallId: "child" },
    });
    const row = state.messages.find((message) =>
      message.parts.some(
        (part) => part.type === "tool-invocation" && part.toolUseId === taskUpdate.callId,
      ),
    )!;
    applyInteractionUpdate(state, {
      ...nested,
      taskUpdate: { ...taskUpdate, modelCallId: "child" },
    });
    expect(row.parts).toContainEqual(
      expect.objectContaining({
        type: "tool-invocation",
        toolUseId: taskUpdate.callId,
        parentTaskUseId: "launch",
        toolState: "success",
      }),
    );
    expect(row.parts).toContainEqual(
      expect.objectContaining({
        type: "file",
        sourcePartId: "file:call-rec",
        content: "/workspace/sub-agent.mp4",
      }),
    );
  });

  test("a running call, a save with no path and a discard offer nothing to open", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "call-pending",
      toolCall: { type: "recordScreen", args: { mode: "SAVE_RECORDING" } },
    });
    applyInteractionUpdate(state, save(undefined));
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "call-discard",
      toolCall: {
        type: "recordScreen",
        args: { mode: "DISCARD_RECORDING" },
        result: { status: "success", value: { path: "/workspace/gone.mp4" } },
      },
    });

    expect(state.messages.at(-1)!.parts.some((part) => part.type === "file")).toBe(false);
  });
});

/**
 * What this bridge does with a `@cursor/sdk` variant it has no branch for.
 *
 * The SDK is a fast-moving dependency. Before drift recording, a new update
 * type was indistinguishable from a turn that produced nothing at all.
 */
describe("update drift", () => {
  test("an unrecognised update type is counted and named, never thrown", () => {
    const state = newSessionState();

    expect(() =>
      applyInteractionUpdate(state, { type: "conversation-forked", detail: {} }),
    ).not.toThrow();

    expect(state.health.drift()).toEqual({
      unknownEvents: 1,
      unknownKinds: ["conversation-forked"],
    });
  });

  test("known lifecycle boundaries are accepted without hiding an SDK addition", () => {
    const state = newSessionState();
    applyInteractionUpdate(state, { type: "step-started" });
    applyInteractionUpdate(state, { type: "step-completed" });
    applyInteractionUpdate(state, { type: "tool-requests-listed", callCount: 2 });
    applyInteractionUpdate(state, {
      type: "tool-call-delta",
      callId: "launch",
      modelCallId: "m1",
      taskUpdate: { type: "tool-requests-listed", callCount: 1 },
    });
    applyInteractionUpdate(state, { type: "invented-by-the-sdk" });

    expect(state.health.drift()).toEqual({
      unknownEvents: 1,
      unknownKinds: ["invented-by-the-sdk"],
    });
  });

  test("the payload is never recorded, only the type name", () => {
    const state = newSessionState();
    applyInteractionUpdate(state, {
      type: "secret-update",
      text: "the user's private prompt",
      apiKey: "sk-not-a-real-key",
    });

    const serialized = JSON.stringify(state.health.snapshot());
    expect(serialized).toContain("secret-update");
    expect(serialized).not.toContain("private prompt");
    expect(serialized).not.toContain("sk-not-a-real-key");
  });

  test("types the switch handles do not count as drift", () => {
    const state = newSessionState();
    applyInteractionUpdate(state, { type: "text-delta", text: "hello" });
    applyInteractionUpdate(state, { type: "thinking-completed" });
    applyInteractionUpdate(state, { type: "turn-ended", usage: {} });

    expect(state.health.drift()).toBeUndefined();
  });
});

describe("the run's own system message", () => {
  test("an untyped tool name still reaches the generic card and is counted", () => {
    // `webSearch` and friends are not in the SDK's `ToolCall` union at all, so
    // the exhaustive table cannot see them; they must still render.
    const state = newSessionState();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "call-1",
      toolCall: { type: "webSearch", args: { query: "orkestrator" } },
    });

    const parts = state.messages.at(-1)?.parts ?? [];
    expect(parts.some((part) => part.type === "tool-invocation")).toBe(true);
    expect(state.health.drift()?.unknownKinds).toEqual(["tool:webSearch"]);
  });

  test("a screen recording has its own card and is not drift", () => {
    const state = newSessionState();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "call-2",
      toolCall: { type: "recordScreen", args: {} },
    });

    expect(state.health.drift()).toBeUndefined();
  });

  test("a tool with its own card is not drift", () => {
    const state = newSessionState();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "call-3",
      toolCall: { type: "shell", args: { command: "ls" } },
    });

    expect(state.health.drift()).toBeUndefined();
  });
});

describe("computer use", () => {
  const args = {
    actions: [
      { type: "click", button: "left", count: 1, coordinate: { x: 1, y: 2 } },
      { type: "screenshot" },
    ],
  };

  test("renders through the neutral card with duration and a viewed screenshot", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "cu-1",
      toolCall: { type: "computerUse", args },
    });
    expect(toolParts(state)[0]).toMatchObject({
      toolName: "computerUse",
      toolTitle: "Computer use · 2 actions (click, screenshot)",
      toolState: "pending",
    });
    // Never on a running tool.
    expect(toolParts(state)[0]!.toolDurationMs).toBeUndefined();

    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "cu-1",
      toolCall: {
        type: "computerUse",
        args,
        result: {
          status: "success",
          value: {
            actionCount: 2,
            durationMs: 512,
            screenshotPath: "/tmp/cu/after.png",
            log: "ok",
          },
        },
      },
    });

    expect(toolParts(state)).toHaveLength(1);
    expect(toolParts(state)[0]).toMatchObject({
      toolState: "success",
      toolOutput: "ok",
      toolDurationMs: 512,
    });
    expect(state.messages.at(-1)!.parts.find((part) => part.type === "image")).toMatchObject({
      type: "image",
      imageSource: "viewed",
      fileUrl: "file:///tmp/cu/after.png",
    });
    expect(state.health.drift()).toBeUndefined();
  });

  test("a failed batch settles as a failure and still reports what ran", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "cu-2",
      toolCall: {
        type: "computerUse",
        args,
        result: {
          status: "error",
          error: { message: "display locked", actionCount: 1, durationMs: 40, log: "clicked" },
        },
      },
    });

    expect(toolParts(state)[0]).toMatchObject({
      toolState: "failure",
      toolError: "display locked",
      toolOutput: "clicked",
      toolDurationMs: 40,
    });
    expect(state.messages.at(-1)!.parts.some((part) => part.type === "image")).toBe(false);
  });

  test("a malformed computer-use frame degrades instead of throwing", () => {
    const state = running();
    expect(() =>
      applyInteractionUpdate(state, {
        type: "tool-call-completed",
        callId: "cu-3",
        toolCall: { type: "computerUse", args: { actions: 5 }, result: { status: "error" } },
      }),
    ).not.toThrow();
    expect(toolParts(state)[0]).toMatchObject({ toolName: "computerUse", toolState: "failure" });
  });
});

describe("provider-reported tool metadata", () => {
  test("a settled shell card carries its execution time", () => {
    const state = running();
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "sh-1",
      toolCall: {
        type: "shell",
        args: { command: "bun test" },
        result: {
          status: "success",
          value: { exitCode: 0, signal: "", stdout: "", stderr: "", executionTime: 2500 },
        },
      },
    });
    expect(toolParts(state)[0]!.toolDurationMs).toBe(2500);
  });

  test("a sub-agent card names the model its launch asked for", () => {
    const state = running();
    const launch = { type: "task", args: { description: "Inline", prompt: "p", model: "m-1" } };
    applyInteractionUpdate(state, { type: "tool-call-started", callId: "l1", toolCall: launch });
    expect(toolParts(state)[0]).toMatchObject({ subagentModelId: "m-1" });
    expect(toolParts(state)[0]!.toolDurationMs).toBeUndefined();

    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "l1",
      toolCall: {
        ...launch,
        result: {
          status: "success",
          value: { isBackground: false, backgroundReason: "unspecified", durationMs: 777 },
        },
      },
    });
    expect(toolParts(state)[0]).toMatchObject({
      subagentModelId: "m-1",
      toolDurationMs: 777,
      agentState: "finished",
    });
  });
});

/**
 * The backend projection stamps `todoSnapshot` on a todo card with
 * `todoListSnapshotFromToolCall(part.toolName, part.toolArgs, part.toolOutput)`
 * ("Provider-neutral turn shapes" in docs/architecture/agent-engines.md). The
 * SDK writes statuses as `inProgress`; the card carries them normalised, so
 * the shared parser reads every item.
 */
describe("updateTodos card shape", () => {
  test("names the tool and carries normalised items the shared parser reads", () => {
    const state = running();
    const todos = [
      { content: "Read the code", status: "completed" },
      { content: "Write the fix", status: "inProgress" },
      { content: "Ship it", status: "pending" },
      { content: "Old idea", status: "cancelled" },
    ];
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "todos-1",
      modelCallId: "m1",
      toolCall: {
        type: "updateTodos",
        args: { todos },
        result: { status: "success", value: { todos, totalCount: 4 } },
      },
    });

    const part = toolParts(state)[0]!;
    expect(part).toMatchObject({ toolName: "updateTodos", toolTitle: "Todos" });
    expect(part.toolArgs).toEqual({
      todos: [
        { content: "Read the code", status: "completed" },
        { content: "Write the fix", status: "in_progress" },
        { content: "Ship it", status: "pending" },
        { content: "Old idea", status: "cancelled" },
      ],
    });
    expect(todoListSnapshotFromToolCall(part.toolName, part.toolArgs, part.toolOutput)).toEqual({
      items: [
        { content: "Read the code", status: "completed" },
        { content: "Write the fix", status: "in_progress" },
        { content: "Ship it", status: "pending" },
        { content: "Old idea", status: "cancelled" },
      ],
    });
  });
});
