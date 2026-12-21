/**
 * What happens to a turn that does not end on its own.
 *
 * `followRun` is driven directly here rather than through the prompt route.
 * The turn budget has a deliberate one-minute floor (`parseBoundedInteger` in
 * `config.ts`), so the environment cannot lower it, and the branch that matters
 * most — giving up on a run that is still executing — would otherwise be
 * untestable at any sane wall-clock cost.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { resetPlanAccountWindowsForTests } from "./plan-usage.js";
import type { SDKAgent } from "@cursor/sdk";
import {
  dispatchPrompt,
  followRun,
  refreshAgentUsage,
  scheduleAgentUsageRefresh,
  type FollowableRun,
} from "./prompt.js";
import { newSessionState } from "./agent-session.js";
import {
  answerApproval,
  approvalOptions,
  approvalsBody,
  denyApprovals,
  hasApprovals,
  holdApproval,
} from "./approvals.js";
import { PROMPT_TIMEOUT_MS } from "./config.js";
import { publicActivity, publicContextUsage, publicRuntime } from "./public.js";
import { IDLE_DETACH_MS, idleDetachDue } from "./idle-detach.js";
import { CURSOR_RECONNECTING_NOTICE_ID } from "./runtime-notices.js";
import { sessionIsWorking, type SessionState } from "./state.js";
import {
  ABANDONED_COMPACTION_NOTE,
  ABANDONED_TOOL_NOTE,
  DETACHED_SUBAGENT_NOTE,
  applyInteractionUpdate,
} from "./translate.js";

beforeEach(() => {
  resetPlanAccountWindowsForTests();
});

afterEach(() => {
  resetPlanAccountWindowsForTests();
});

function runningSession(): SessionState {
  const state = newSessionState();
  state.status = "running";
  state.promptSequence = 1;
  state.currentTurnOutput = null;
  return state;
}

interface FakeRunResult {
  status: string;
  result?: string;
}

interface FakeRun extends FollowableRun {
  readonly cancels: () => number;
  readonly finish: (result?: FakeRunResult) => void;
  readonly finishTerminal: (result?: FakeRunResult) => void;
  readonly closeStream: () => void;
}

/** A run whose terminal acknowledgement is controlled by the test. */
function controlledRun(onCancel?: () => void): FakeRun {
  let cancels = 0;
  let finishRun!: (result: FakeRunResult) => void;
  let finishStream!: () => void;
  const terminal = new Promise<FakeRunResult>((resolve) => {
    finishRun = resolve;
  });
  const streamClosed = new Promise<void>((resolve) => {
    finishStream = resolve;
  });
  return {
    // eslint-disable-next-line require-yield
    async *stream() {
      await streamClosed;
    },
    wait: () => terminal,
    cancel: async () => {
      cancels += 1;
      onCancel?.();
    },
    cancels: () => cancels,
    finish: (result = { status: "cancelled" }) => {
      finishRun(result);
      finishStream();
    },
    finishTerminal: (result = { status: "cancelled" }) => {
      finishRun(result);
    },
    closeStream: () => {
      finishStream();
    },
  };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the test condition");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("a turn that outlives its budget", () => {
  test("cancels the run it is about to abandon", async () => {
    const state = runningSession();
    const run = controlledRun();
    const logs = captureLogs();

    try {
      const completion = followRun(
        state,
        run,
        state.promptSequence,
        { prompt: "forever", images: [] },
        5,
      );
      await waitFor(() => run.cancels() === 1);

      expect(run.cancels()).toBe(1);
      expect(state.status).toBe("running");
      expect(state.error).toContain("time budget");
      expect(logs.records()).toMatchObject([
        { level: "warn", event: "turn.timed-out", fields: { sessionId: state.id } },
      ]);

      run.finish();
      await completion;
      expect(state.status).toBe("idle");
    } finally {
      logs.restore();
    }
  });

  test("reports the session as working until cancellation is acknowledged", async () => {
    const state = runningSession();
    state.activeSubagentDescriptors.set("tool-1", { description: "child" });
    const run = controlledRun();

    const completion = followRun(state, run, state.promptSequence, { prompt: "x", images: [] }, 5);
    await waitFor(() => run.cancels() === 1);

    expect(sessionIsWorking(state)).toBe(true);
    run.finish();
    await completion;
    expect(sessionIsWorking(state)).toBe(false);
  });

  test("recovers with an explicit error when cancellation is never acknowledged", async () => {
    const state = runningSession();
    const run: FollowableRun = {
      // eslint-disable-next-line require-yield
      async *stream() {
        await new Promise<void>(() => undefined);
      },
      wait: () => new Promise(() => undefined),
      // A cancel that never settles: the SDK never produces a terminal result.
      cancel: () => new Promise(() => undefined),
    };

    const completion = followRun(
      state,
      run,
      state.promptSequence,
      { prompt: "x", images: [] },
      5,
      50,
    );

    // Still running while the cancellation acknowledgement is outstanding.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(state.status).toBe("running");
    expect(state.error).toContain("time budget");
    expect(sessionIsWorking(state)).toBe(true);

    // Once the grace period elapses with no terminal, it fails explicitly
    // rather than holding the environment busy forever.
    await completion;
    expect(state.status).toBe("error");
    expect(state.error).toContain("did not stop");
    expect(sessionIsWorking(state)).toBe(false);
    // The backend's turn-end bell reads the failure from the no-touch route.
    expect(publicActivity(state)).toEqual({ activity: "idle", turnFailed: true });
  });

  test("waits for the stream to drain before settling a timed-out turn", async () => {
    const state = runningSession();
    const run = controlledRun();

    const completion = followRun(state, run, state.promptSequence, { prompt: "x", images: [] }, 5);
    await waitFor(() => run.cancels() === 1);

    // The run reports terminal, but its stream is still open. The turn must not
    // settle until the stream drains — a run that never closes its stream has
    // not actually finished.
    run.finishTerminal();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(state.status).toBe("running");

    run.closeStream();
    await completion;
    expect(state.status).toBe("idle");
  });

  test("leaves a turn that was already superseded alone", async () => {
    const state = runningSession();
    const run = controlledRun();

    // A cancelled or superseded turn keeps emitting for a while; writing its
    // outcome onto the session would overwrite the live turn's.
    const completion = followRun(
      state,
      run,
      state.promptSequence - 1,
      { prompt: "x", images: [] },
      5,
    );
    await waitFor(() => run.cancels() === 1);

    expect(state.status).toBe("running");
    expect(state.error).toBeUndefined();
    run.finish();
    await completion;
  });

  test("does not settle the journal until the run itself is terminal", async () => {
    const state = runningSession();
    const run = controlledRun();

    const completion = followRun(
      state,
      run,
      state.promptSequence,
      { prompt: "x", images: [], requestId: "r1" },
      5,
    );
    await waitFor(() => run.cancels() === 1);

    expect(state.promptJournal.get("r1")).toBeUndefined();
    run.finish();
    await completion;
    expect(state.promptJournal.get("r1")?.state).toBe("completed");
  });
});

describe("a turn that ends with pending tools", () => {
  function completeFollow(state: SessionState, run: FakeRun, result: FakeRunResult) {
    const completion = followRun(
      state,
      run,
      state.promptSequence,
      { prompt: "x", images: [] },
      5_000,
    );
    run.finish(result);
    return completion;
  }

  test("fails leftover pending cards instead of leaving them running", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "mcp-1",
      modelCallId: "m1",
      toolCall: {
        type: "mcp",
        args: { providerIdentifier: "orkestrator", toolName: "add_ticket_comment" },
      },
    });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "todos-1",
      modelCallId: "m1",
      toolCall: {
        type: "updateTodos",
        args: { todos: [{ content: "Done", status: "completed" }] },
        result: { status: "success", value: { todos: [{ content: "Done", status: "completed" }] } },
      },
    });

    await completeFollow(state, controlledRun(), { status: "finished" });

    expect(state.status).toBe("idle");
    const tools = state.messages.flatMap((message) =>
      message.parts.filter((part) => part.type === "tool-invocation"),
    );
    expect(tools).toEqual([
      expect.objectContaining({
        toolUseId: "mcp-1",
        toolState: "failure",
        toolError: ABANDONED_TOOL_NOTE,
      }),
      expect.objectContaining({
        toolUseId: "todos-1",
        toolState: "success",
      }),
    ]);
  });

  test("publishes the terminal result when no text-delta arrived", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "mcp-1",
      modelCallId: "m1",
      toolCall: {
        type: "mcp",
        args: { providerIdentifier: "orkestrator", toolName: "update_ticket" },
      },
    });

    await completeFollow(state, controlledRun(), {
      status: "finished",
      result: "The ticket is done.",
    });

    expect(state.status).toBe("idle");
    // The answer came after the call, from a later model step: its own row.
    expect(state.messages.map((message) => message.content)).toEqual(["", "The ticket is done."]);
    expect(state.messages[1]!.parts.map((part) => part.type)).toEqual(["text"]);
  });

  test("does not duplicate assistant text the stream already delivered", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "Already streamed." });

    await completeFollow(state, controlledRun(), {
      status: "finished",
      result: "Already streamed.",
    });

    expect(state.messages.find((message) => message.role === "assistant")?.content).toBe(
      "Already streamed.",
    );
  });

  test("keeps streamed prose and a different terminal result", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "I'll update the ticket." });
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "mcp-1",
      modelCallId: "m1",
      toolCall: {
        type: "mcp",
        args: { providerIdentifier: "orkestrator", toolName: "update_ticket" },
      },
    });

    await completeFollow(state, controlledRun(), {
      status: "finished",
      result: "Done - ticket 123 is now closed.",
    });

    // Each once, and the answer on the later step's row: the row being
    // written ended in a tool call, so the model was called again after it.
    // Whether a step frame reported that boundary does not change the split.
    expect(state.messages.map((message) => message.content)).toEqual([
      "I'll update the ticket.",
      "Done - ticket 123 is now closed.",
    ]);
  });

  test("completes a streamed prefix of the terminal result", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "Hello" });

    await completeFollow(state, controlledRun(), {
      status: "finished",
      result: "Hello world",
    });

    expect(state.messages.find((message) => message.role === "assistant")?.content).toBe(
      "Hello world",
    );
  });

  test("compares the terminal result against the turn's prose across its step rows", async () => {
    const state = runningSession();
    // Two text-only steps: the SDK folds both into one final text.
    applyInteractionUpdate(state, { type: "text-delta", text: "Hello " });
    applyInteractionUpdate(state, { type: "step-started", stepId: 2 });
    applyInteractionUpdate(state, { type: "text-delta", text: "world" });
    expect(state.messages).toHaveLength(2);

    await completeFollow(state, controlledRun(), { status: "finished", result: "Hello world" });

    expect(state.messages.map((message) => message.content)).toEqual(["Hello ", "world"]);
  });

  test("does not repeat a final step's text that the stream delivered", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "Checking." });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "read-1",
      modelCallId: "m1",
      toolCall: { type: "read", args: { path: "a.ts" } },
    });
    applyInteractionUpdate(state, { type: "step-started", stepId: 2 });
    applyInteractionUpdate(state, { type: "text-delta", text: "All good." });
    applyInteractionUpdate(state, { type: "turn-ended", usage: {} });

    await completeFollow(state, controlledRun(), { status: "finished", result: "All good." });

    expect(state.messages.map((message) => message.content)).toEqual(["Checking.", "All good."]);
  });

  test("completes a streamed prefix on its own row after a step boundary", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "Hello" });
    applyInteractionUpdate(state, { type: "turn-ended", usage: {} });

    await completeFollow(state, controlledRun(), { status: "finished", result: "Hello world" });

    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]!.content).toBe("Hello world");
    expect(state.messages[0]!.parts).toEqual([
      expect.objectContaining({ type: "text", content: "Hello world" }),
    ]);
  });

  test("completes a streamed prefix on the row holding it, past a tool-only step", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "Hel" });
    applyInteractionUpdate(state, { type: "step-started", stepId: 2 });
    applyInteractionUpdate(state, {
      type: "tool-call-completed",
      callId: "read-1",
      modelCallId: "m2",
      toolCall: { type: "read", args: { path: "a.ts" } },
    });
    expect(state.messages).toHaveLength(2);

    await completeFollow(state, controlledRun(), { status: "finished", result: "Hello" });

    // One sentence in one bubble; the tool-only step gains no prose.
    expect(state.messages.map((message) => message.content)).toEqual(["Hello", ""]);
    expect(state.messages[0]!.parts).toEqual([
      expect.objectContaining({ type: "text", content: "Hello" }),
    ]);
    expect(state.messages[1]!.parts.map((part) => part.type)).toEqual(["tool-invocation"]);
  });

  test("completes a streamed prefix above a steer rather than below it", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "Hel" });
    applyInteractionUpdate(state, {
      type: "user-message-appended",
      userMessage: { text: "also check b.ts" },
    });

    await completeFollow(state, controlledRun(), { status: "finished", result: "Hello" });

    expect(state.messages.map((message) => [message.role, message.content])).toEqual([
      ["assistant", "Hello"],
      ["user", "also check b.ts"],
    ]);
  });

  test("a different final text after prose with no step boundary stays on that step's row", async () => {
    // Nothing ended the step and its row ends in prose, so the missing text
    // can be the same model call's.
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "Checking." });

    await completeFollow(state, controlledRun(), { status: "finished", result: "All good." });

    expect(state.messages.map((message) => message.content)).toEqual(["Checking.All good."]);
  });

  test("a final text the stream missed after a tool step is still published once", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "I'll update the ticket." });
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "mcp-1",
      modelCallId: "m1",
      toolCall: {
        type: "mcp",
        args: { providerIdentifier: "orkestrator", toolName: "update_ticket" },
      },
    });
    applyInteractionUpdate(state, { type: "step-started", stepId: 2 });

    await completeFollow(state, controlledRun(), {
      status: "finished",
      result: "Done - ticket 123 is now closed.",
    });

    const prose = state.messages.map((message) => message.content).join("");
    expect(prose).toBe("I'll update the ticket.Done - ticket 123 is now closed.");
    expect(state.messages.at(-1)!.content).toBe("Done - ticket 123 is now closed.");
  });

  test("detaches a still-pending sub-agent before failing leftover cards", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "task-1",
      modelCallId: "m1",
      toolCall: {
        type: "task",
        args: { description: "Background", prompt: "keep going" },
      },
    });

    await completeFollow(state, controlledRun(), { status: "finished" });

    const tool = state.messages[0]!.parts.find((part) => part.type === "tool-invocation");
    expect(tool).toMatchObject({
      toolUseId: "task-1",
      toolState: "success",
      agentState: "finished",
      toolOutput: DETACHED_SUBAGENT_NOTE,
    });
    expect(tool).not.toMatchObject({ toolError: ABANDONED_TOOL_NOTE });
  });

  test("fails a compaction left pending when the run ends", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, { type: "summary-started" });

    await completeFollow(state, controlledRun(), { status: "finished" });

    const compaction = state.messages[0]!.parts.find((part) => part.type === "compaction");
    expect(compaction).toMatchObject({
      toolState: "failure",
      content: ABANDONED_COMPACTION_NOTE,
    });
  });

  test("fails leftover pending cards when the run itself errors", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, {
      type: "tool-call-started",
      callId: "mcp-1",
      modelCallId: "m1",
      toolCall: {
        type: "mcp",
        args: { providerIdentifier: "orkestrator", toolName: "update_ticket" },
      },
    });

    await completeFollow(state, controlledRun(), { status: "error" });

    expect(state.status).toBe("error");
    const tool = state.messages[0]!.parts.find((part) => part.type === "tool-invocation");
    expect(tool).toMatchObject({
      toolUseId: "mcp-1",
      toolState: "failure",
      toolError: ABANDONED_TOOL_NOTE,
    });
  });
});

describe("structured output after terminal backfill", () => {
  function schemaSession(): SessionState {
    const state = runningSession();
    state.currentTurnOutput = "";
    return state;
  }

  function completeStructured(
    state: SessionState,
    run: FakeRun,
    result: FakeRunResult,
  ): Promise<void> {
    const completion = followRun(
      state,
      run,
      state.promptSequence,
      {
        prompt: "x",
        images: [],
        requestId: "r1",
        schema: { type: "object" },
      },
      5_000,
    );
    run.finish(result);
    return completion;
  }

  test("recovers JSON that arrived only as the terminal result after prose", async () => {
    const state = schemaSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "Working on it." });

    await completeStructured(state, controlledRun(), {
      status: "finished",
      result: '{"answer":1}',
    });

    expect(state.structured.get("r1")).toMatchObject({
      ok: true,
      requestId: "r1",
      value: { answer: 1 },
    });
    const text = state.messages.find((message) => message.role === "assistant")?.content ?? "";
    expect(text).toContain("Working on it.");
    expect(text).toContain('{"answer":1}');
  });

  test("does not concatenate a terminal result that already streamed", async () => {
    const state = schemaSession();
    applyInteractionUpdate(state, { type: "text-delta", text: '{"answer":1}' });

    await completeStructured(state, controlledRun(), {
      status: "finished",
      result: '{"answer":1}',
    });

    expect(state.messages.find((message) => message.role === "assistant")?.content).toBe(
      '{"answer":1}',
    );
    expect(state.structured.get("r1")).toMatchObject({
      ok: true,
      value: { answer: 1 },
    });
  });

  test("completes a truncated JSON prefix from the terminal result", async () => {
    const state = schemaSession();
    applyInteractionUpdate(state, { type: "text-delta", text: '{"answer":' });

    await completeStructured(state, controlledRun(), {
      status: "finished",
      result: '{"answer":1}',
    });

    expect(state.messages.find((message) => message.role === "assistant")?.content).toBe(
      '{"answer":1}',
    );
    expect(state.structured.get("r1")).toMatchObject({
      ok: true,
      value: { answer: 1 },
    });
  });

  test("uses the terminal result when the stream only produced thinking", async () => {
    const state = schemaSession();
    applyInteractionUpdate(state, { type: "thinking-delta", text: "weighing options" });

    await completeStructured(state, controlledRun(), {
      status: "finished",
      result: '{"answer":1}',
    });

    const assistant = state.messages.find((message) => message.role === "assistant");
    expect(assistant?.content).toBe('{"answer":1}');
    expect(assistant?.parts.map((part) => part.type)).toEqual(["thinking", "text"]);
    expect(state.structured.get("r1")).toMatchObject({
      ok: true,
      value: { answer: 1 },
    });
  });
});

test("dispatch records the SDK run identity on its exact user message", async () => {
  const state = runningSession();
  state.messages.push({
    id: "user-message",
    role: "user",
    content: "Build it",
    parts: [],
    createdAt: "2026-09-07T10:00:00.000Z",
  });
  const controlled = controlledRun();
  const run = Object.assign(controlled, {
    id: "run-exact",
    status: "running" as const,
    onDidChangeStatus: () => () => undefined,
  });
  const agent = { send: async () => run } as unknown as SDKAgent;

  const handle = await dispatchPrompt(state, agent, {
    prompt: "Build it",
    images: [],
    userMessageId: "user-message",
  });
  expect(state.messages[0]?.runId).toBe("run-exact");
  controlled.finish({ status: "completed" });
  await handle.completion;
});

test("dispatch repeats hosted workflow tools on the SDK run", async () => {
  const state = runningSession();
  // Only read-only workers host these tools in-process. They never prompt.
  state.readOnly = true;
  const submit = {
    description: "Submit the review report",
    execute: async () => "accepted",
  };
  state.hostedMcpTools = { submit_consolidated_review: submit };
  state.agentLocalOptions = {
    cwd: "/workspace",
    sandboxOptions: { enabled: true },
    customTools: { stale_tool: submit },
  };
  const controlled = controlledRun();
  const run = Object.assign(controlled, {
    id: "run-tools",
    status: "running" as const,
    onDidChangeStatus: () => () => undefined,
  });
  let sendOptions: Parameters<SDKAgent["send"]>[1];
  const agent = {
    send: async (_message: unknown, options: Parameters<SDKAgent["send"]>[1]) => {
      sendOptions = options;
      return run;
    },
  } as unknown as SDKAgent;

  const handle = await dispatchPrompt(state, agent, { prompt: "Report", images: [] });

  expect(sendOptions?.local).toEqual({
    cwd: "/workspace",
    sandboxOptions: { enabled: true },
    customTools: { submit_consolidated_review: submit },
    onConnectionStateChange: expect.any(Function),
  });
  controlled.finish({ status: "completed" });
  await handle.completion;
});

/**
 * SDK 1.5.3's `onConnectionStateChange`: the run goes quiet while the SDK
 * retries its transport. The session shows why, and is not released as idle
 * while the retry is in flight.
 */
test("a run whose connection drops and recovers shows a notice and is not idle-detached", async () => {
  const state = runningSession();
  const controlled = controlledRun();
  const run = Object.assign(controlled, {
    id: "run-reconnect",
    status: "running" as const,
    onDidChangeStatus: () => () => undefined,
  });
  let sendOptions: Parameters<SDKAgent["send"]>[1];
  const agent = {
    send: async (_message: unknown, options: Parameters<SDKAgent["send"]>[1]) => {
      sendOptions = options;
      return run;
    },
  } as unknown as SDKAgent;
  state.agent = agent;
  const handle = await dispatchPrompt(state, agent, { prompt: "Work", images: [] });
  const report = sendOptions?.local?.onConnectionStateChange;
  expect(report).toBeFunction();

  // Long untouched, and the run's own status already reads idle: only the
  // retry stands between this session and an idle detach.
  state.lastAccessed = Date.now() - 2 * IDLE_DETACH_MS;
  state.status = "idle";
  report!({
    state: "reconnecting",
    attempt: 2,
    trigger: { errorClass: "RetriableError", stallAborted: true },
  });
  expect(state.connection).toMatchObject({ attempt: 2 });
  expect(publicRuntime(state).notices).toContainEqual(
    expect.objectContaining({
      id: CURSOR_RECONNECTING_NOTICE_ID,
      code: "reconnecting",
      severity: "warning",
      source: "provider",
      message: "Reconnecting to Cursor (attempt 2)",
    }),
  );
  expect(idleDetachDue(state, Date.now())).toBe(false);

  report!({ state: "connected" });
  expect(state.connection).toBeUndefined();
  expect(publicRuntime(state).notices ?? []).not.toContainEqual(
    expect.objectContaining({ id: CURSOR_RECONNECTING_NOTICE_ID }),
  );
  // The idle clock restarts from the recovery, not from before the outage.
  expect(idleDetachDue(state, Date.now())).toBe(false);
  expect(idleDetachDue(state, Date.now() + IDLE_DETACH_MS)).toBe(true);

  // A retry still open when the run ends goes with it.
  state.status = "running";
  report!({ state: "reconnecting", attempt: 1 });
  controlled.finish({ status: "finished" });
  await handle.completion;
  expect(state.connection).toBeUndefined();
  expect(publicRuntime(state).notices ?? []).toEqual([]);
});

describe("usage of a run that did not finish", () => {
  test("a turn cancelled after some model calls records those calls as a lower bound", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, {
      type: "model-call-completed",
      modelCallId: "m1",
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    applyInteractionUpdate(state, {
      type: "model-call-completed",
      modelCallId: "m2",
      usage: { inputTokens: 150, outputTokens: 30 },
    });
    const run = controlledRun();
    const completion = followRun(state, run, state.promptSequence, { prompt: "x", images: [] });
    // An older report, or one that missed a call: the run's figure is the
    // smaller in output tokens, the calls watched complete the smaller in input.
    run.finish({
      status: "cancelled",
      usage: { inputTokens: 200, outputTokens: 40, cacheReadTokens: 5 },
    } as FakeRunResult);
    await completion;
    expect(state.usage?.turn).toEqual({
      inputTokens: 250,
      outputTokens: 50,
      cacheReadTokens: 5,
    });
    expect(state.usage?.turns?.at(-1)).toMatchObject({ inputTokens: 250, outputTokens: 50 });
  });

  test("a failed run with no usage report still records the calls that completed", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, {
      type: "model-call-completed",
      modelCallId: "m1",
      usage: { inputTokens: 80, outputTokens: 8 },
    });
    const run = controlledRun();
    const completion = followRun(state, run, state.promptSequence, { prompt: "x", images: [] });
    run.finish({ status: "error", error: { message: "boom" } } as FakeRunResult);
    await completion;
    expect(state.status).toBe("error");
    expect(state.usage?.turn).toMatchObject({ inputTokens: 80, outputTokens: 8 });
  });

  test("a finished run's own report stays authoritative", async () => {
    const state = runningSession();
    applyInteractionUpdate(state, {
      type: "model-call-completed",
      modelCallId: "m1",
      usage: { inputTokens: 500, outputTokens: 50 },
    });
    const run = controlledRun();
    const completion = followRun(state, run, state.promptSequence, { prompt: "x", images: [] });
    run.finish({
      status: "finished",
      usage: { inputTokens: 400, outputTokens: 40 },
    } as FakeRunResult);
    await completion;
    expect(state.usage?.turn).toEqual({ inputTokens: 400, outputTokens: 40 });
  });
});

describe("terminal run usage", () => {
  test("publishes stream-only usage before the run finishes", async () => {
    const state = runningSession();
    state.composer.selectedModelId = "stream-model";
    state.currentRunModelId = "stream-model";
    let finish!: (result: { status: string }) => void;
    let closeStream!: () => void;
    const terminal = new Promise<{ status: string }>((resolve) => {
      finish = resolve;
    });
    const streamClosed = new Promise<void>((resolve) => {
      closeStream = resolve;
    });
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 },
        };
        await streamClosed;
      },
      cancel: async () => undefined,
      wait: () => terminal,
    };

    const completion = followRun(state, run, state.promptSequence, {
      prompt: "x",
      images: [],
    });
    await waitFor(() => state.currentRunUsage !== undefined);
    expect(publicContextUsage(state)).toMatchObject({
      modelId: "stream-model",
      usedTokens: 50,
      lastTurnTokens: 50,
      sessionTokens: 50,
    });

    finish({ status: "finished" });
    closeStream();
    await completion;
  });

  test("prefers RunResult usage over streamed and turn-ended usage", async () => {
    const state = runningSession();
    state.composer.selectedModelId = "requested-model";
    state.currentTurnUsage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    state.currentTurnOutputTokenEstimate = 7;
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          agent_id: "agent-1",
          run_id: "run-1",
          usage: {
            inputTokens: 40,
            outputTokens: 10,
            cacheReadTokens: 5,
            cacheWriteTokens: 0,
            totalTokens: 55,
          },
        };
      },
      cancel: async () => undefined,
      wait: async () => ({
        status: "finished",
        durationMs: 123,
        model: { id: "resolved-model" },
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 5,
          cacheWriteTokens: 10,
          reasoningTokens: 7,
          totalTokens: 135,
        },
      }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.usage).toMatchObject({
      modelId: "resolved-model",
      durationMs: 123,
      turn: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 5,
        cacheWriteTokens: 10,
        reasoningTokens: 7,
        totalTokens: 135,
      },
    });
    expect(publicContextUsage(state)).toMatchObject({
      // Occupancy comes from the final model call, spend from the run total.
      usedTokens: 55,
      lastTurnTokens: 135,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5,
      cacheWriteTokens: 10,
      reasoningTokens: 7,
      modelId: "resolved-model",
      durationMs: 123,
      source: "cursor",
    });
    expect(state.currentRunUsage).toBeUndefined();
    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(state.currentRunUsageUpdatedAt).toBeUndefined();
    expect(state.currentRunModelId).toBeUndefined();
    expect(publicContextUsage(state)).not.toHaveProperty("estimated");
  });

  test("records the pricing tier the SDK says the run actually billed at", async () => {
    const tierFor = async (model: { id: string; maxMode?: boolean } | undefined) => {
      const state = runningSession();
      const run: FollowableRun = {
        async *stream() {},
        cancel: async () => undefined,
        wait: async () => ({
          id: "run-tier",
          status: "finished",
          ...(model ? { model } : {}),
          usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
        }),
      };
      await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });
      return publicContextUsage(state)?.turns?.at(-1);
    };

    // 1.0.40 sets `maxMode` on the resolved selection when the catalogue
    // forces Max mode; a selection without it was sent at the standard rate.
    expect(await tierFor({ id: "gpt-5", maxMode: true })).toMatchObject({
      turnId: "run-tier",
      pricingTier: "premium",
    });
    expect(await tierFor({ id: "gpt-5" })).toMatchObject({ pricingTier: "standard" });
    // No resolved model is no evidence, so nothing is claimed.
    expect(await tierFor(undefined)).not.toHaveProperty("pricingTier");
  });

  test("publishes Cursor Grok tokens before account usage catches up", async () => {
    const state = runningSession();
    state.composer.selectedModelId = "grok-4.6";

    await followRun(
      state,
      finishedRun({
        inputTokens: 80,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 100,
      }),
      state.promptSequence,
      { prompt: "review", images: [] },
    );

    // The slower account endpoint has not supplied a billed total, but the
    // completed run's exact cumulative floor is already usable by Multi Review.
    expect(state.usage?.sessionTokens).toBeUndefined();
    expect(state.usage?.sessionTokenFloor).toBe(100);
    expect(publicContextUsage(state)).toMatchObject({
      modelId: "grok-4.6",
      lastTurnTokens: 100,
      sessionTokens: 100,
    });
  });

  test("sums multiple streamed SDK usage messages when the terminal result omits usage", async () => {
    const state = runningSession();
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          agent_id: "agent-1",
          run_id: "run-1",
          usage: {
            inputTokens: 40,
            outputTokens: 10,
            cacheReadTokens: 5,
            cacheWriteTokens: 0,
            totalTokens: 55,
          },
        };
        yield {
          type: "usage",
          agent_id: "agent-1",
          run_id: "run-1",
          usage: {
            inputTokens: 6,
            outputTokens: 4,
            cacheReadTokens: 0,
            cacheWriteTokens: 1,
            reasoningTokens: 2,
            totalTokens: 11,
          },
        };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(publicContextUsage(state)).toMatchObject({
      // 6 + 4 + 0 + 1: what the window held on the last call, not the run total.
      usedTokens: 11,
      lastTurnTokens: 66,
      inputTokens: 46,
      outputTokens: 14,
      cacheReadTokens: 5,
      cacheWriteTokens: 1,
      reasoningTokens: 2,
      source: "cursor",
    });
  });

  test("uses the provider total instead of reconstructing it from token categories", () => {
    const state = runningSession();
    state.usage = {
      turn: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 5,
        cacheWriteTokens: 10,
        totalTokens: 121,
      },
      updatedAt: new Date(1).toISOString(),
    };

    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 121,
      lastTurnTokens: 121,
    });
  });

  test("records terminal usage when a run ends in error", async () => {
    const state = runningSession();
    state.currentTurnOutputTokenEstimate = 7;
    const run: FollowableRun = {
      async *stream() {},
      cancel: async () => undefined,
      wait: async () => ({
        status: "error",
        error: { message: "provider failed" },
        durationMs: 234,
        model: { id: "resolved-model" },
        usage: {
          inputTokens: 30,
          outputTokens: 5,
          cacheReadTokens: 2,
          cacheWriteTokens: 0,
          totalTokens: 37,
        },
      }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.status).toBe("error");
    expect(state.error).toBe("provider failed");
    expect(state.usage).toMatchObject({
      modelId: "resolved-model",
      durationMs: 234,
      turn: { inputTokens: 30, outputTokens: 5, totalTokens: 37 },
    });
    expect(state.currentRunUsage).toBeUndefined();
    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(state.currentRunUsageUpdatedAt).toBeUndefined();
    expect(state.currentRunModelId).toBeUndefined();
    expect(publicContextUsage(state)).not.toHaveProperty("estimated");
  });

  describe("failure logging", () => {
    const SENTINEL = "SENTINEL-PROVIDER-TEXT";
    let logs: LogCapture;
    const turnLines = () =>
      logs.records().filter((record) => record.event?.startsWith("turn.") === true);

    beforeEach(() => {
      logs = captureLogs();
    });

    afterEach(() => {
      logs.restore();
    });

    const runWith = (wait: () => Promise<{ status: string; error?: { message: string } }>) =>
      ({ async *stream() {}, cancel: async () => undefined, wait }) as unknown as FollowableRun;

    test("a run that ends in error warns without its message", async () => {
      const state = runningSession();
      await followRun(
        state,
        runWith(async () => ({ status: "error", error: { message: `failed ${SENTINEL}` } })),
        state.promptSequence,
        { prompt: "x", images: [] },
      );

      expect(state.error).toBe(`failed ${SENTINEL}`);
      expect(turnLines()).toMatchObject([
        {
          level: "warn",
          area: "bridge.cursor",
          event: "turn.failed",
          fields: { sessionId: state.id, error: { name: "Error" } },
        },
      ]);
      expect(JSON.stringify(logs.records())).not.toContain(SENTINEL);
    });

    test("a run whose wait rejects warns without its message", async () => {
      const state = runningSession();
      await followRun(
        state,
        runWith(async () => {
          throw new Error(`lost ${SENTINEL}`);
        }),
        state.promptSequence,
        { prompt: "x", images: [] },
      );

      expect(state.status).toBe("error");
      expect(turnLines()).toMatchObject([{ level: "warn", event: "turn.failed" }]);
      expect(JSON.stringify(logs.records())).not.toContain(SENTINEL);
    });

    test("a cancelled run logs nothing", async () => {
      const state = runningSession();
      await followRun(
        state,
        runWith(async () => ({ status: "cancelled" })),
        state.promptSequence,
        { prompt: "x", images: [] },
      );

      expect(state.status).toBe("idle");
      expect(turnLines()).toEqual([]);
    });

    test("installed cancellation suppresses its rejected wait but not the next dispatch", async () => {
      const state = runningSession();
      state.loadsProjectRules = true;
      let rejectWait!: (error: unknown) => void;
      const waiting = new Promise<{ status: string }>((_resolve, reject) => {
        rejectWait = reject;
      });
      const firstRun = {
        ...runWith(() => waiting),
        id: "cancelled-run",
        onDidChangeStatus: () => () => undefined,
        cancel: async () => {
          rejectWait(new Error("the run was aborted"));
        },
      };
      const firstAgent = { send: async () => firstRun } as unknown as SDKAgent;
      const first = await dispatchPrompt(state, firstAgent, { prompt: "first", images: [] });
      expect(state.cancelTurn).toBeDefined();
      await state.cancelTurn?.();
      await first.completion;
      expect(turnLines()).toEqual([]);

      state.status = "running";
      state.promptSequence += 1;
      const secondRun = {
        ...runWith(async () => {
          throw new Error(`provider failed ${SENTINEL}`);
        }),
        id: "failed-run",
        onDidChangeStatus: () => () => undefined,
      };
      const secondAgent = { send: async () => secondRun } as unknown as SDKAgent;
      const second = await dispatchPrompt(state, secondAgent, { prompt: "second", images: [] });
      await second.completion;
      expect(state.turnCancelRequested).toBeUndefined();
      expect(state.status).toBe("error");
      expect(turnLines()).toMatchObject([{ level: "warn", event: "turn.failed" }]);
      expect(JSON.stringify(logs.records())).not.toContain(SENTINEL);
    });
  });

  test("records terminal usage when a run is cancelled", async () => {
    const state = runningSession();
    state.currentTurnOutputTokenEstimate = 7;
    const run: FollowableRun = {
      async *stream() {},
      cancel: async () => undefined,
      wait: async () => ({
        status: "cancelled",
        usage: {
          inputTokens: 12,
          outputTokens: 3,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 15,
        },
      }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.status).toBe("idle");
    expect(state.error).toBeUndefined();
    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 15,
      lastTurnTokens: 15,
    });
    expect(state.currentRunUsage).toBeUndefined();
    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(state.currentRunUsageUpdatedAt).toBeUndefined();
    expect(state.currentRunModelId).toBeUndefined();
    expect(publicContextUsage(state)).not.toHaveProperty("estimated");
  });

  test("falls back to the turn-ended delta when neither terminal nor streamed usage exists", async () => {
    // The documented compatibility path for runtimes that report usage only
    // through `onDelta`. Nothing else covers the third tier of the chain.
    const state = runningSession();
    state.composer.selectedModelId = "requested-model";
    state.currentTurnUsage = { inputTokens: 70, outputTokens: 10, cacheReadTokens: 20 };
    const run: FollowableRun = {
      async *stream() {},
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.usage?.turn).toEqual({
      inputTokens: 70,
      outputTokens: 10,
      cacheReadTokens: 20,
    });
    expect(publicContextUsage(state)).toMatchObject({
      // No provider total to trust, so the categories are summed.
      usedTokens: 100,
      lastTurnTokens: 100,
      modelId: "requested-model",
    });
    expect(state.currentTurnUsage).toBeUndefined();
  });

  test("keeps the previous snapshot when a turn reports no usage at all", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
      sessionTokenFloor: 100,
      updatedAt: new Date(1).toISOString(),
    };
    state.currentTurnOutputTokenEstimate = 5;
    state.currentRunUsageUpdatedAt = new Date(2).toISOString();
    const run: FollowableRun = {
      async *stream() {},
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    expect(publicContextUsage(state)).toMatchObject({ sessionTokens: 105, estimated: true });

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.usage?.turn).toEqual({ inputTokens: 90, outputTokens: 10, totalTokens: 100 });
    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(publicContextUsage(state)).toMatchObject({ sessionTokens: 100 });
    expect(publicContextUsage(state)).not.toHaveProperty("estimated");
  });

  test("recomputes the provider total when a streamed message omits it", async () => {
    // `terminalTurnUsage` accepts partial usage objects on purpose, so a
    // carried-forward `totalTokens` would summarise a different subset of
    // messages than the categories beside it — and the context projection
    // trusts the total over those categories.
    const state = runningSession();
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: {
            inputTokens: 40,
            outputTokens: 10,
            cacheReadTokens: 5,
            cacheWriteTokens: 0,
            totalTokens: 55,
          },
        };
        yield { type: "usage", usage: { inputTokens: 6, outputTokens: 4 } };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.usage?.turn).toMatchObject({
      inputTokens: 46,
      outputTokens: 14,
      cacheReadTokens: 5,
      cacheWriteTokens: 0,
      // 46 + 14 + 5 + 0, not the 55 the first message reported.
      totalTokens: 65,
    });
    expect(publicContextUsage(state)).toMatchObject({ lastTurnTokens: 65 });
  });

  test("drops token counts that are not usable numbers", async () => {
    const state = runningSession();
    const run: FollowableRun = {
      async *stream() {},
      cancel: async () => undefined,
      wait: async () => ({
        status: "finished",
        usage: {
          inputTokens: 50,
          outputTokens: -5,
          cacheReadTokens: Number.NaN,
          cacheWriteTokens: Number.POSITIVE_INFINITY,
          reasoningTokens: "12",
          totalTokens: 50,
        },
      }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.usage?.turn).toEqual({ inputTokens: 50, totalTokens: 50 });
  });

  test("ignores a terminal result whose usage is not an object", async () => {
    const state = runningSession();
    state.currentTurnUsage = { inputTokens: 8, outputTokens: 2 };
    const run: FollowableRun = {
      async *stream() {
        yield { type: "usage", usage: "not-an-object" };
        yield { type: "assistant", text: "no usage here" };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished", usage: "not-an-object" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.usage?.turn).toEqual({ inputTokens: 8, outputTokens: 2 });
  });
});

/** A run that is already terminal, reporting exactly this usage. */
function finishedRun(usage: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
}): FollowableRun {
  return {
    async *stream() {},
    cancel: async () => undefined,
    wait: async () => ({ status: "finished", usage }),
  };
}

/**
 * A billed-usage report in the shape `agent.getUsage()` answers with.
 *
 * `rawCostCents` is deliberately not `chargedCents`: the snapshot must read the
 * amount actually charged, not the undiscounted list price.
 */
function usageReport(totalTokens: number | undefined, chargedCents?: number): unknown {
  return {
    ...(totalTokens === undefined
      ? {}
      : {
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens,
          },
        }),
    ...(chargedCents === undefined
      ? {}
      : { cost: { rawCostCents: chargedCents * 2, chargedCents } }),
    runs: [],
  };
}

function usageAgent(getUsage: () => unknown): Pick<SDKAgent, "getUsage"> {
  return { getUsage } as unknown as Pick<SDKAgent, "getUsage">;
}

function attachUsageAgent(state: SessionState, getUsage: () => unknown): void {
  state.agent = { getUsage } as unknown as NonNullable<SessionState["agent"]>;
}

/** Let every already-resolved continuation run without advancing wall clock. */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("cumulative agent usage", () => {
  test("refreshes billed usage off the terminal path after a run finishes", async () => {
    const state = runningSession();
    attachUsageAgent(state, async () => ({
      usage: {
        inputTokens: 200,
        outputTokens: 50,
        cacheReadTokens: 750,
        cacheWriteTokens: 0,
        totalTokens: 1_000,
      },
      cost: { rawCostCents: 60, chargedCents: 40 },
      runs: [],
    }));
    const run = finishedRun({
      inputTokens: 80,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 100,
    });

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });
    // The run is already terminal; the supplemental account request catches up
    // independently and advances the authoritative snapshot when it arrives.
    expect(state.status).toBe("idle");
    await waitFor(() => state.usage?.sessionTokens === 1_000);
    expect(publicContextUsage(state)).toMatchObject({ sessionTokens: 1_000, costUsd: 0.4 });
  });

  test("adds the SDK's billed session total and actual charge to the public snapshot", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      turns: [
        {
          turnId: "run-1",
          requestId: "request-1",
          modelId: "cursor/model",
          durationMs: 42,
          pricingTier: "premium",
        },
      ],
      updatedAt: new Date(1).toISOString(),
    };

    const outcome = await refreshAgentUsage(
      state,
      usageAgent(async () => ({
        ...usageReport(3_000, 125),
        runs: [
          {
            runId: "run-1",
            usage: {
              inputTokens: 80,
              outputTokens: 20,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              totalTokens: 100,
            },
            cost: { rawCostCents: 20, chargedCents: 12 },
          },
        ],
      })),
      state.promptSequence,
      100,
      100,
    );

    // With no earlier charge baseline this useful snapshot is merged, but the
    // bounded chain still follows up in case billing has not settled.
    expect(outcome).toBe("retry");
    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 100,
      lastTurnTokens: 100,
      sessionTokens: 3_000,
      // `chargedCents`, not the undiscounted raw cost, and so a bill.
      costUsd: 1.25,
      costSource: "provider",
      account: [{ window: "agent", tokens: 3_000, spendUsd: 1.25 }],
      turns: [
        {
          turnId: "run-1",
          costUsd: 0.12,
          costSource: "provider",
          rawCostUsd: 0.2,
          requestId: "request-1",
          modelId: "cursor/model",
          durationMs: 42,
          // The account read has no tier of its own, so the run's is kept.
          pricingTier: "premium",
        },
      ],
    });
  });

  test("a session Cursor has not charged yet carries no cost and no source", () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };
    const usage = publicContextUsage(state);
    expect(usage).not.toHaveProperty("costUsd");
    expect(usage).not.toHaveProperty("costSource");
  });

  test("keeps a republished run's original time instead of re-dating it", async () => {
    const state = runningSession();
    const ranEarlier = "2026-08-03T22:30:00.000Z";
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      turns: [{ turnId: "run-1", at: ranEarlier }],
      updatedAt: new Date(1).toISOString(),
    };

    await refreshAgentUsage(
      state,
      usageAgent(async () => ({
        ...usageReport(3_000, 125),
        runs: [
          {
            runId: "run-1",
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
            cost: { rawCostCents: 20, chargedCents: 12 },
          },
          {
            runId: "run-2",
            usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
            cost: { rawCostCents: 2, chargedCents: 2 },
          },
        ],
      })),
      state.promptSequence,
      100,
      100,
    );

    // This builder rebuilds every run the agent republishes. `at` is what
    // dates recorded usage, so a run that already has one keeps it; only a
    // run seen for the first time is dated now.
    const turns = publicContextUsage(state).turns ?? [];
    expect(turns.find((entry) => entry.turnId === "run-1")?.at).toBe(ranEarlier);
    expect(turns.find((entry) => entry.turnId === "run-2")?.at).toBeDefined();
    expect(turns.find((entry) => entry.turnId === "run-2")?.at).not.toBe(ranEarlier);
  });

  test("does not let a late usage read overwrite a newer turn", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };
    let resolveUsage!: (value: unknown) => void;
    const usage = new Promise<unknown>((resolve) => {
      resolveUsage = resolve;
    });

    const refresh = refreshAgentUsage(
      state,
      usageAgent(() => usage),
      state.promptSequence,
      100,
      100,
    );
    state.promptSequence += 1;
    state.usage = {
      turn: { inputTokens: 180, outputTokens: 20, totalTokens: 200 },
      updatedAt: new Date(2).toISOString(),
    };
    resolveUsage(usageReport(1_000, 40));

    expect(await refresh).toBe("stale");
    expect(state.usage.sessionTokens).toBeUndefined();
    expect(state.usage.costUsd).toBeUndefined();
  });

  test("retries an eventually consistent total that is older than the completed turn", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };

    const outcome = await refreshAgentUsage(
      state,
      usageAgent(async () => usageReport(50)),
      state.promptSequence,
      100,
      100,
    );

    expect(outcome).toBe("retry");
    expect(state.usage.sessionTokens).toBeUndefined();
  });

  test("measures staleness against the cumulative it already had, not the last turn alone", async () => {
    const state = runningSession();
    // A second turn: 1,000 tokens were already billed before it, and it spent
    // 100 more. Anything below 1,100 is a view of the account taken before the
    // turn landed, even though it comfortably exceeds the turn's own spend.
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      sessionTokens: 1_000,
      costUsd: 0.4,
      updatedAt: new Date(1).toISOString(),
    };

    const outcome = await refreshAgentUsage(
      state,
      usageAgent(async () => usageReport(1_050, 45)),
      state.promptSequence,
      1_100,
      100,
    );

    expect(outcome).toBe("retry");
    expect(state.usage.sessionTokens).toBe(1_000);
    // The charge in that report is exactly as old as its token total, so it is
    // not taken either.
    expect(state.usage.costUsd).toBe(0.4);
  });

  test("keeps following up for a charge when an earlier turn's is carried forward", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      sessionTokens: 1_000,
      costUsd: 0.4,
      updatedAt: new Date(1).toISOString(),
    };

    // The token total has caught up; the charge has not. The $0.40 already on
    // the snapshot is the *previous* turn's, so it is not evidence that this
    // turn's charge has landed — the follow-ups have to keep running or the
    // session would show a cost that stopped advancing after the first turn.
    const outcome = await refreshAgentUsage(
      state,
      usageAgent(async () => usageReport(1_100)),
      state.promptSequence,
      1_100,
      100,
    );

    expect(outcome).toBe("retry");
    expect(state.usage.sessionTokens).toBe(1_100);
    expect(state.usage.costUsd).toBe(0.4);
  });

  test("takes a charge from a report that carries no token total at all", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };
    const before = state.revision;

    // A partial object from an older vendored runtime says nothing about
    // freshness, so its charge is still worth recording — but the missing
    // total keeps the follow-ups running.
    const outcome = await refreshAgentUsage(
      state,
      usageAgent(async () => usageReport(undefined, 250)),
      state.promptSequence,
      100,
      100,
    );

    expect(outcome).toBe("retry");
    expect(state.usage.costUsd).toBe(2.5);
    expect(state.usage.sessionTokens).toBeUndefined();
    // The bridge is polled on `revision`, so a merged snapshot nothing bumped
    // would never reach the client.
    expect(state.revision).toBe(before + 1);
  });

  test("leaves the revision alone when the report changes nothing", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      sessionTokens: 3_000,
      costUsd: 1.25,
      updatedAt: new Date(1).toISOString(),
    };
    const before = state.revision;

    const outcome = await refreshAgentUsage(
      state,
      usageAgent(async () => usageReport(3_000, 125)),
      state.promptSequence,
      100,
      100,
    );

    expect(outcome).toBe("retry");
    // The token/cost totals are unchanged, but the generic account window is
    // newly materialized from the provider report.
    expect(state.revision).toBe(before + 1);
  });

  test("never moves a cumulative token total backward on a later retry", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      sessionTokens: 3_000,
      sessionTokenFloor: 3_000,
      updatedAt: new Date(1).toISOString(),
    };

    const outcome = await refreshAgentUsage(
      state,
      usageAgent(async () => usageReport(2_500, 100)),
      state.promptSequence,
      100,
      100,
    );

    expect(outcome).toBe("retry");
    expect(state.usage.sessionTokens).toBe(3_000);
    expect(state.usage.costUsd).toBeUndefined();
  });

  test("tolerates an account read that fails", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };

    const outcome = await refreshAgentUsage(
      state,
      usageAgent(() => Promise.reject(new Error("billing is down"))),
      state.promptSequence,
      100,
      100,
    );

    expect(outcome).toBe("retry");
    expect(state.usage.sessionTokens).toBeUndefined();
  });

  test("tolerates a runtime whose agent has no account endpoint", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };

    // An older vendored SDK simply does not have `getUsage`. Usage is
    // supplemental, so that must degrade rather than throw on a turn's
    // terminal path.
    const outcome = await refreshAgentUsage(
      state,
      {} as unknown as Pick<SDKAgent, "getUsage">,
      state.promptSequence,
      100,
      100,
    );

    expect(outcome).toBe("retry");
    expect(state.usage.sessionTokens).toBeUndefined();
  });

  test("gives up on an account read that never answers", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };

    const outcome = await refreshAgentUsage(
      state,
      usageAgent(() => new Promise(() => undefined)),
      state.promptSequence,
      100,
      5,
    );

    expect(outcome).toBe("retry");
    expect(state.usage.sessionTokens).toBeUndefined();
  });
});

describe("the billed-usage retry chain", () => {
  function refreshableSession(getUsage: () => unknown): SessionState {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };
    attachUsageAgent(state, getUsage);
    return state;
  }

  test("follows a lagging account read through its bounded retries", async () => {
    let calls = 0;
    const state = refreshableSession(async () => {
      calls += 1;
      // Eventually consistent: the account only catches up on the third read.
      return calls < 3 ? usageReport(undefined) : usageReport(3_000, 125);
    });

    scheduleAgentUsageRefresh(state, 100, [1, 1], 100);

    await waitFor(() => state.usage?.sessionTokens === 3_000);
    expect(calls).toBe(3);
    expect(state.usage?.costUsd).toBe(1.25);
  });

  test("stops as soon as the charge advances from a known baseline", async () => {
    let calls = 0;
    const state = refreshableSession(async () => {
      calls += 1;
      return usageReport(3_000, 125);
    });
    state.usage = { ...state.usage!, costUsd: 0 };

    scheduleAgentUsageRefresh(state, 100, [1, 1], 100, 0);

    await waitFor(() => state.usage?.sessionTokens === 3_000);
    // Well past both delays: a chain that kept going would have read again.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(calls).toBe(1);
  });

  test("follows up a first-turn zero charge when there is no baseline", async () => {
    let calls = 0;
    const state = refreshableSession(async () => {
      calls += 1;
      return usageReport(100, calls === 1 ? 0 : 5);
    });

    scheduleAgentUsageRefresh(state, 100, [1, 1], 100);

    await waitFor(() => calls === 3);
    expect(state.usage?.sessionTokens).toBe(100);
    expect(state.usage?.costUsd).toBe(0.05);
  });

  test("keeps retrying when the token total advanced but the cumulative charge did not", async () => {
    let calls = 0;
    const state = refreshableSession(async () => {
      calls += 1;
      return calls === 1 ? usageReport(1_100, 40) : usageReport(1_100, 45);
    });
    state.usage = {
      ...state.usage!,
      sessionTokens: 1_000,
      sessionTokenFloor: 1_100,
      costUsd: 0.4,
    };

    scheduleAgentUsageRefresh(state, 1_100, [1, 1], 100, 0.4);

    await waitFor(() => state.usage?.costUsd === 0.45);
    expect(calls).toBe(2);
    expect(state.usage?.sessionTokens).toBe(1_100);
  });

  test("gives up after the last delay rather than retrying forever", async () => {
    let calls = 0;
    const state = refreshableSession(async () => {
      calls += 1;
      return usageReport(undefined);
    });

    scheduleAgentUsageRefresh(state, 100, [1, 1], 100);

    await waitFor(() => calls === 3);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(calls).toBe(3);
    expect(state.usage?.sessionTokens).toBeUndefined();
  });

  test("abandons the chain when a newer turn has taken over", async () => {
    let calls = 0;
    const state = refreshableSession(async () => {
      calls += 1;
      return usageReport(undefined);
    });

    // Delays with headroom over the poll below, so the sequence is provably
    // bumped between the first read and the retry that observes it.
    scheduleAgentUsageRefresh(state, 100, [15, 15], 100);
    await waitFor(() => calls === 1);
    // The next turn claimed the session while the first read was in flight.
    state.promptSequence += 1;

    await new Promise((resolve) => setTimeout(resolve, 60));
    // The retry woke, saw the newer sequence and stopped there — the staleness
    // check runs before the read, so a turn this chain no longer owns does not
    // cost a billing request, and cannot have its snapshot overwritten.
    expect(calls).toBe(1);
  });

  test("does nothing when the session has no attached agent", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      updatedAt: new Date(1).toISOString(),
    };
    const before = state.revision;

    scheduleAgentUsageRefresh(state, 100, [1, 1], 100);

    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(state.revision).toBe(before);
    expect(state.usage.sessionTokens).toBeUndefined();
  });
});

describe("billed usage across successive turns", () => {
  /** Run one already-terminal turn of `totalTokens` to completion. */
  async function runTurn(state: SessionState, totalTokens: number): Promise<void> {
    state.status = "running";
    state.currentTurnOutput = null;
    state.promptSequence += 1;
    await followRun(
      state,
      finishedRun({
        inputTokens: totalTokens,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens,
      }),
      state.promptSequence,
      { prompt: "x", images: [] },
    );
  }

  test("keeps the cumulative account figures visible while the next read catches up", async () => {
    const state = runningSession();
    let answer = true;
    attachUsageAgent(state, () =>
      // The second turn's read never answers, so nothing can have refreshed
      // the snapshot by the time it is asserted on.
      answer ? Promise.resolve(usageReport(1_000, 40)) : new Promise(() => undefined),
    );

    await runTurn(state, 100);
    await waitFor(() => state.usage?.sessionTokens === 1_000);

    answer = false;
    await runTurn(state, 250);

    // The exact local floor advances immediately instead of leaving the panel
    // on the prior account snapshot while billing catches up.
    expect(publicContextUsage(state)).toMatchObject({
      lastTurnTokens: 250,
      sessionTokens: 1_250,
      costUsd: 0.4,
    });
  });

  test("does not accept a billed total that predates the turn just recorded", async () => {
    let calls = 0;
    const state = runningSession();
    attachUsageAgent(state, async () => {
      calls += 1;
      // 1,050 exceeds the second turn's own 100-token spend but cannot yet
      // include it: 1,000 was already billed before that turn began.
      return calls === 1 ? usageReport(1_000, 40) : usageReport(1_050, 45);
    });

    await runTurn(state, 100);
    await waitFor(() => state.usage?.sessionTokens === 1_000);

    await runTurn(state, 100);
    await waitFor(() => calls >= 2);
    await tick();

    expect(state.usage?.sessionTokens).toBe(1_000);
    expect(state.usage?.costUsd).toBe(0.4);
  });

  test("retains an unsettled turn in the floor when the next turn takes over", async () => {
    let calls = 0;
    const state = runningSession();
    attachUsageAgent(state, () => {
      calls += 1;
      // Turn A's read never lands. Turn B must still remember A's locally
      // measured spend when this account snapshot contains A but not B.
      return calls === 1 ? new Promise(() => undefined) : usageReport(100, 40);
    });

    await runTurn(state, 100);
    await waitFor(() => calls === 1);
    await runTurn(state, 40);
    await waitFor(() => calls === 2);
    await tick();

    expect(state.usage?.sessionTokenFloor).toBe(140);
    expect(state.usage?.sessionTokens).toBeUndefined();
    expect(state.usage?.costUsd).toBeUndefined();
  });

  test("adds a new turn to a durable floor restored before billing settled", async () => {
    const state = runningSession();
    state.usage = {
      turn: { inputTokens: 100, outputTokens: 0, totalTokens: 100 },
      sessionTokens: 1_000,
      // Represents a prior turn that was persisted before its account read
      // reached 1,100 and before the bridge restarted.
      sessionTokenFloor: 1_100,
      costUsd: 0.4,
      updatedAt: new Date(1).toISOString(),
    };
    attachUsageAgent(state, () => usageReport(1_100, 45));

    await runTurn(state, 100);
    await tick();

    expect(state.usage?.sessionTokenFloor).toBe(1_200);
    expect(state.usage?.sessionTokens).toBe(1_000);
    expect(state.usage?.costUsd).toBe(0.4);
  });
});

describe("context occupancy versus turn spend", () => {
  test("keeps cumulative account figures visible after a zero-token turn", () => {
    const state = runningSession();
    state.usage = {
      turn: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
      },
      sessionTokens: 1_000,
      sessionTokenFloor: 1_000,
      costUsd: 0.4,
      updatedAt: new Date(1).toISOString(),
    };

    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 0,
      lastTurnTokens: 0,
      sessionTokens: 1_000,
      costUsd: 0.4,
    });
  });

  test("measures the context gauge from the final model call, not the run total", async () => {
    const state = runningSession();
    state.composer.models = [
      {
        platform: "cursor",
        id: "big-model",
        label: "Big Model",
        providerLabel: "Cursor",
        contextWindow: 200_000,
      },
    ];
    state.composer.selectedModelId = "big-model";
    // Four model calls, each re-reading a ~120k context out of cache. The
    // cumulative spend is far past the window; the window itself never was.
    const call = {
      inputTokens: 2_000,
      outputTokens: 1_000,
      cacheReadTokens: 117_000,
      cacheWriteTokens: 0,
      totalTokens: 120_000,
    };
    const run: FollowableRun = {
      async *stream() {
        for (let index = 0; index < 4; index += 1) {
          yield { type: "usage", usage: call };
        }
      },
      cancel: async () => undefined,
      wait: async () => ({
        status: "finished",
        model: { id: "big-model" },
        usage: {
          inputTokens: 8_000,
          outputTokens: 4_000,
          cacheReadTokens: 468_000,
          cacheWriteTokens: 0,
          totalTokens: 480_000,
        },
      }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    const usage = publicContextUsage(state);
    expect(usage).toMatchObject({
      usedTokens: 120_000,
      maximumTokens: 200_000,
      lastTurnTokens: 480_000,
    });
    // The gauge stays inside the window rather than pegging at 100%.
    expect(usage?.usedTokens).toBeLessThan(usage?.maximumTokens ?? 0);
  });

  test("keeps the last model-call-completed as the context reading over a turn total", async () => {
    // `@cursor/sdk` 1.4.1 reports each model call's own usage; the stream's
    // usage message is built from `turn-ended`, the turn's total.
    const state = runningSession();
    const first = {
      inputTokens: 1_000,
      outputTokens: 100,
      cacheReadTokens: 50_000,
      cacheWriteTokens: 0,
    };
    const second = {
      inputTokens: 1_500,
      outputTokens: 200,
      cacheReadTokens: 51_000,
      cacheWriteTokens: 0,
    };
    const total = {
      inputTokens: 2_500,
      outputTokens: 300,
      cacheReadTokens: 101_000,
      cacheWriteTokens: 0,
    };
    applyInteractionUpdate(state, {
      type: "model-call-completed",
      modelCallId: "m1",
      usage: first,
    });
    applyInteractionUpdate(state, {
      type: "model-call-completed",
      modelCallId: "m2",
      usage: second,
    });
    const run: FollowableRun = {
      async *stream() {
        yield { type: "usage", usage: total };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished", usage: total }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.usage?.context).toEqual(second);
    expect(state.currentRunModelCalls).toBeUndefined();
    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 52_700,
      lastTurnTokens: 103_800,
    });
  });

  test("a single model call is persisted as one reading", async () => {
    const state = runningSession();
    const call = { inputTokens: 30, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 };
    applyInteractionUpdate(state, { type: "model-call-completed", modelCallId: "m1", usage: call });
    const run: FollowableRun = {
      async *stream() {},
      cancel: async () => undefined,
      wait: async () => ({ status: "finished", usage: { ...call, totalTokens: 40 } }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(state.usage?.context).toBeUndefined();
    expect(publicContextUsage(state)).toMatchObject({ usedTokens: 40, lastTurnTokens: 40 });
  });

  test("reports one figure when the run made a single model call", async () => {
    const state = runningSession();
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: {
            inputTokens: 30,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 40,
          },
        };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    // One reading, so nothing to disambiguate and nothing duplicated on disk.
    expect(state.usage?.context).toBeUndefined();
    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 40,
      lastTurnTokens: 40,
    });
  });

  test("records streamed usage when the turn is abandoned after its budget", async () => {
    const state = runningSession();
    let released!: () => void;
    const streamOpen = new Promise<void>((resolve) => {
      released = resolve;
    });
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: {
            inputTokens: 25,
            outputTokens: 5,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 30,
          },
        };
        await streamOpen;
      },
      // Neither the wait nor the cancellation ever settles.
      wait: () => new Promise(() => undefined),
      cancel: () => new Promise(() => undefined),
    };

    const completion = followRun(
      state,
      run,
      state.promptSequence,
      { prompt: "x", images: [] },
      5,
      50,
    );
    await completion;
    released();

    expect(state.status).toBe("error");
    expect(state.error).toContain("did not stop");
    // The turn was abandoned, but the tokens it burned still happened.
    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 30,
      lastTurnTokens: 30,
    });
    expect(state.currentRunUsage).toBeUndefined();
    expect(state.currentRunUsageUpdatedAt).toBeUndefined();
    expect(state.currentRunModelId).toBeUndefined();
  });

  test("records streamed usage when a terminal result arrives after the budget", async () => {
    const state = runningSession();
    const run = controlledRun();
    const streaming: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: {
            inputTokens: 12,
            outputTokens: 8,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 20,
          },
        };
        yield* run.stream();
      },
      wait: run.wait,
      cancel: run.cancel,
    };

    const completion = followRun(
      state,
      streaming,
      state.promptSequence,
      { prompt: "x", images: [] },
      5,
    );
    await waitFor(() => run.cancels() === 1);
    run.finish({ status: "cancelled" });
    await completion;

    expect(state.status).toBe("idle");
    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 20,
      lastTurnTokens: 20,
    });
  });

  test("resolves the gauge window from the curated table when the composer predates it", async () => {
    const state = runningSession();
    // A catalogue hydrated before windows were normalized: the entry has no
    // window of its own, but the model id is a confirmed one.
    state.composer.models = [{ platform: "cursor", id: "grok-4-6", label: "Cursor Grok 4.6" }];
    state.composer.selectedModelId = "grok-4-6";
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: {
            inputTokens: 30,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 40,
          },
        };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 40,
      maximumTokens: 500_000,
    });
  });

  test("leaves the gauge unbounded for models with no confirmed window", async () => {
    const state = runningSession();
    state.composer.models = [{ platform: "cursor", id: "composer-2", label: "Composer" }];
    state.composer.selectedModelId = "composer-2";
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: {
            inputTokens: 30,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 40,
          },
        };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    const usage = publicContextUsage(state);
    expect(usage).toMatchObject({ usedTokens: 40, lastTurnTokens: 40 });
    expect(usage?.maximumTokens).toBeUndefined();
  });

  test("prefers the catalogue window over the curated table for the same model", async () => {
    const state = runningSession();
    // The curated table is a fallback for entries that carry no window, not an
    // override. A live catalogue that starts reporting its own size — or that
    // reports one Cursor has since changed — has to win, or the table would
    // pin the gauge to a stale figure the provider no longer serves.
    state.composer.models = [
      { platform: "cursor", id: "grok-4-6", label: "Cursor Grok 4.6", contextWindow: 250_000 },
    ];
    state.composer.selectedModelId = "grok-4-6";
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: {
            inputTokens: 30,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 40,
          },
        };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    expect(publicContextUsage(state)).toMatchObject({
      usedTokens: 40,
      maximumTokens: 250_000,
    });
  });

  test("leaves the gauge unbounded for a model id no provider published", async () => {
    const state = runningSession();
    // `parseComposerPatch` stores the client's model id without checking it
    // against the catalogue, so an inherited object key can reach the lookup.
    state.composer.models = [];
    state.composer.selectedModelId = "constructor";
    const run: FollowableRun = {
      async *stream() {
        yield {
          type: "usage",
          usage: {
            inputTokens: 30,
            outputTokens: 10,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 40,
          },
        };
      },
      cancel: async () => undefined,
      wait: async () => ({ status: "finished" }),
    };

    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] });

    const usage = publicContextUsage(state);
    expect(usage).toMatchObject({ usedTokens: 40 });
    expect(usage?.maximumTokens).toBeUndefined();
  });
});

test("turn-ended followed by missing terminal prose gives a reasoning-only step a separate answer row", async () => {
  const state = runningSession();
  applyInteractionUpdate(state, { type: "thinking-delta", text: "reasoning" });
  applyInteractionUpdate(state, { type: "turn-ended" });
  const run = controlledRun();
  const finished = followRun(state, run, state.promptSequence, { prompt: "x", images: [] }, 5000);
  run.finish({ status: "finished", result: "final answer" });
  await finished;
  expect(state.messages.map((row) => row.parts.map((part) => part.type))).toEqual([
    ["thinking"],
    ["text"],
  ]);
  expect(state.messages[1]?.content).toBe("final answer");
});

/**
 * One interruption row per stopped turn, saying who stopped it ("Provider-
 * neutral turn shapes" in docs/architecture/agent-engines.md).
 */
describe("interruption rows", () => {
  function interruptionRows(state: SessionState) {
    return state.messages
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "status" && "interruption" in part && part.interruption);
  }

  test("Stop is the user", async () => {
    const state = runningSession();
    const run = controlledRun();
    const completion = followRun(state, run, state.promptSequence, { prompt: "x", images: [] });
    state.turnCancelRequested = true;
    run.finish({ status: "cancelled" });
    await completion;
    expect(interruptionRows(state)).toMatchObject([
      {
        type: "status",
        content: "Interrupted by user",
        severity: "info",
        interruption: { source: "user" },
      },
    ]);
  });

  test("the bridge's turn budget is the system, once, even when the run then fails", async () => {
    const state = runningSession();
    const run = controlledRun();
    await followRun(state, run, state.promptSequence, { prompt: "x", images: [] }, 5, 5);
    expect(state.status).toBe("error");
    expect(interruptionRows(state)).toMatchObject([
      { content: "Stopped by the system", interruption: { source: "system" } },
    ]);
  });

  test("a run that ends cancelled with nobody here asking was stopped by the provider", async () => {
    const state = runningSession();
    const run = controlledRun();
    const completion = followRun(state, run, state.promptSequence, { prompt: "x", images: [] });
    run.finish({ status: "cancelled" });
    await completion;
    expect(interruptionRows(state)).toMatchObject([
      { content: "Stopped by the provider", interruption: { source: "provider" } },
    ]);
  });

  test("a finished or failed turn nobody stopped writes none", async () => {
    const finished = runningSession();
    const done = controlledRun();
    const completion = followRun(finished, done, finished.promptSequence, {
      prompt: "x",
      images: [],
    });
    done.finish({ status: "finished", result: "ok" });
    await completion;
    expect(interruptionRows(finished)).toEqual([]);

    const failed = runningSession();
    const broken = controlledRun();
    const failing = followRun(failed, broken, failed.promptSequence, { prompt: "x", images: [] });
    broken.finish({ status: "error" });
    await failing;
    expect(interruptionRows(failed)).toEqual([]);
  });
});

describe("parked approvals and the turn that owns them", () => {
  const ask = {
    id: "interactive-host",
    sandbox: "none",
    approvals: "ask",
    projectResources: false,
    networkAccess: "full",
  } as const;
  const shell = { kind: "shell", command: "echo hi", workingDirectory: "/workspace" } as const;

  function askingSession(): SessionState {
    const state = runningSession();
    state.policy = ask;
    state.turnStartedAt = Date.now();
    return state;
  }

  test("a turn timeout records the pending cancel and denies what is parked", async () => {
    const state = askingSession();
    const { onToolApproval } = approvalOptions(state, state.promptSequence);
    const decision = onToolApproval!(shell, { signal: new AbortController().signal });
    expect(hasApprovals(state)).toBe(true);
    const run = controlledRun();
    const completion = followRun(state, run, state.promptSequence, { prompt: "x", images: [] }, 5);
    await waitFor(() => run.cancels() === 1);
    expect(state.pendingCancelPromptSequence).toBe(state.promptSequence);
    expect(await decision).toMatchObject({ kind: "rejected" });
    expect(hasApprovals(state)).toBe(false);
    // Nothing new can park for a turn that is being cancelled.
    expect(await onToolApproval!(shell, { signal: new AbortController().signal })).toMatchObject({
      kind: "rejected",
    });
    run.finish();
    await completion;
  });

  test("a callback from an earlier run is refused while a newer run is active", async () => {
    const state = askingSession();
    const { onToolApproval: earlier } = approvalOptions(state, state.promptSequence);
    state.promptSequence += 1;
    const { onToolApproval: current } = approvalOptions(state, state.promptSequence);
    const signal = new AbortController();
    expect(await earlier!(shell, { signal: signal.signal })).toMatchObject({ kind: "rejected" });
    expect(hasApprovals(state)).toBe(false);
    const parked = current!(shell, { signal: signal.signal });
    expect(hasApprovals(state)).toBe(true);
    denyApprovals(state);
    expect(await parked).toMatchObject({ kind: "rejected" });
  });

  test("an approval at the turn limit cannot be held past it", async () => {
    const state = askingSession();
    // Fifty milliseconds of turn budget left: the request expires with the turn.
    state.turnStartedAt = Date.now() - PROMPT_TIMEOUT_MS + 50;
    const { onToolApproval } = approvalOptions(state, state.promptSequence);
    const decision = onToolApproval!(shell, { signal: new AbortController().signal });
    const [entry] = approvalsBody(state).approvals;
    expect(entry!.expiresAt).toBeLessThanOrEqual(state.turnStartedAt + PROMPT_TIMEOUT_MS);
    expect(holdApproval(state, entry!.approvalId, true).status).toBe("unavailable");
    expect(await decision).toMatchObject({ kind: "rejected" });
    expect(answerApproval(state, entry!.approvalId, true)).toBe("missing");
  });
});
