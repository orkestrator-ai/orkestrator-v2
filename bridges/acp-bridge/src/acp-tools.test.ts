import { describe, expect, test } from "bun:test";

// Must precede every bridge import below: `acp-tools.js` pulls in
// `acp-context.js`, which resolves `ACP_PROVIDER` at module scope and throws
// without it. Keep this first.
import "./testing/unit-test-env.js";
import {
  MAX_WAIT_DIAGNOSTIC_BYTES,
  codedError,
  nativeFetch,
  unusedPort,
  waitFor,
} from "./acp-test-harness.js";
import {
  acpSubagentState,
  mergeCursorTodos,
  parseAcpPlanEntries,
  parseCursorTodos,
  restoreCursorTodosFromMessages,
  isAcpTodosToolName,
  preserveTaskLaunchArgs,
  ensureAcpToolSource,
  finishSubagentTool,
  omitActiveSpawnDuration,
  renderAcpToolSource,
  stampSubagentRuntimeDuration,
  MAX_CURSOR_TODOS,
  MAX_CURSOR_TODO_CANDIDATES,
} from "./acp-tools.js";
import type { BridgeToolPart } from "./acp-context.js";
import { normalizeBridgePart } from "./acp-persistence.js";

describe("waitFor", () => {
  test("retries ConnectionRefused until the read succeeds", async () => {
    let attempts = 0;
    const value = await waitFor(
      async () => {
        attempts += 1;
        if (attempts < 3) throw codedError("ConnectionRefused");
        return { ready: true };
      },
      (current) => current.ready,
    );
    expect(value).toEqual({ ready: true });
    expect(attempts).toBe(3);
  });

  test("retries ECONNREFUSED until the read succeeds", async () => {
    let attempts = 0;
    const value = await waitFor(
      async () => {
        attempts += 1;
        if (attempts < 2) throw codedError("ECONNREFUSED");
        return "up";
      },
      (current) => current === "up",
    );
    expect(value).toBe("up");
    expect(attempts).toBe(2);
  });

  test("retries a real Bun fetch connection failure until the read succeeds", async () => {
    const port = await unusedPort();
    let attempts = 0;
    const value = await waitFor(
      async () => {
        attempts += 1;
        if (attempts >= 3) return "recovered";
        // `unusedPort` releases the port before returning, so a parallel worker
        // could in principle bind it between then and now. Convert that into an
        // explicit non-retryable error, which `waitFor` rethrows on the spot and
        // names, instead of letting it surface as a bare `expect(1).toBe(3)`.
        // Reaching attempt 3 therefore also proves Bun's own error shape is what
        // `isRetryableWaitError` classifies as retryable.
        throw await nativeFetch(`http://127.0.0.1:${port}/health`).then(
          () => new Error(`Expected 127.0.0.1:${port} to refuse the connection, but it answered`),
          (reason: unknown) => reason,
        );
      },
      (current) => current === "recovered",
    );
    expect(value).toBe("recovered");
    expect(attempts).toBe(3);
  });

  test("polls until accept is satisfied and returns the accepted value", async () => {
    let reads = 0;
    const value = await waitFor(
      async () => {
        reads += 1;
        return { status: reads < 3 ? "running" : "idle" };
      },
      (current) => current.status === "idle",
    );
    expect(value).toEqual({ status: "idle" });
    expect(reads).toBe(3);
  });

  test("rethrows a non-retryable coded error on the first attempt", async () => {
    const error = codedError("EPERM");
    let attempts = 0;
    await expect(
      waitFor(
        async () => {
          attempts += 1;
          throw error;
        },
        () => true,
      ),
    ).rejects.toBe(error);
    expect(attempts).toBe(1);
  });

  test("rethrows errors that have no code on the first attempt", async () => {
    const error = new Error("parse failed");
    let attempts = 0;
    await expect(
      waitFor(
        async () => {
          attempts += 1;
          throw error;
        },
        () => true,
      ),
    ).rejects.toBe(error);
    expect(attempts).toBe(1);
  });

  test("rethrows non-object rejections on the first attempt", async () => {
    // `isRetryableWaitError` reads `error.code`, so a bare string that merely
    // *names* a retryable code — and a nullish rejection — must fail fast
    // rather than spin until the deadline.
    for (const rejection of ["ConnectionRefused", null]) {
      let attempts = 0;
      await expect(
        waitFor(
          async () => {
            attempts += 1;
            throw rejection;
          },
          () => true,
        ),
      ).rejects.toBe(rejection);
      expect(attempts).toBe(1);
    }
  });

  test("times out when ConnectionRefused never recovers and names the code", async () => {
    let attempts = 0;
    // 400 ms rather than a value just above the 20 ms poll interval: the
    // assertion below is about retrying, and one scheduler stall on a loaded
    // parallel run must not be able to consume the budget before attempt two.
    await expect(
      waitFor(
        async () => {
          attempts += 1;
          throw codedError("ConnectionRefused");
        },
        () => true,
        400,
      ),
    ).rejects.toThrow("Timed out waiting for ACP state: undefined (last error: ConnectionRefused)");
    expect(attempts).toBeGreaterThan(1);
  });

  test("reports the last read value when accept is never satisfied", async () => {
    await expect(
      waitFor(
        async () => ({ status: "running" }),
        (current) => current.status === "idle",
        200,
      ),
    ).rejects.toThrow('Timed out waiting for ACP state: {"status":"running"}');
  });

  test("truncates an oversized diagnostic instead of logging the whole snapshot", async () => {
    const oversized = "x".repeat(MAX_WAIT_DIAGNOSTIC_BYTES * 2);
    const rejection = await waitFor(
      async () => oversized,
      () => false,
      200,
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(Error);
    const { message } = rejection as Error;
    expect(message).toContain("chars, truncated)");
    expect(message.length).toBeLessThan(oversized.length);
  });
});

describe("Cursor todo list helpers", () => {
  test("parses well-formed Cursor todos and drops malformed entries", () => {
    expect(
      parseCursorTodos([
        { id: "1", content: "Valid", status: "pending" },
        { id: "", content: "Missing id", status: "pending" },
        { id: "2", content: "Valid too", status: "done" },
        { id: "3", content: "Cancelled", status: "cancelled" },
        { content: "Plan entry", status: "in_progress", priority: "high" },
        null,
        "nope",
      ]),
    ).toEqual([
      { id: "1", content: "Valid", status: "pending" },
      { id: "2", content: "Missing id", status: "pending" },
      { id: "3", content: "Cancelled", status: "cancelled" },
      { id: "4", content: "Plan entry", status: "in_progress" },
    ]);
  });

  test("does not let a generated id overwrite an explicit neighbour", () => {
    expect(
      parseCursorTodos([
        { id: "2", content: "Explicit two", status: "pending" },
        { content: "No id", status: "pending" },
      ]),
    ).toEqual([
      { id: "2", content: "Explicit two", status: "pending" },
      { id: "1", content: "No id", status: "pending" },
    ]);
    expect(
      parseCursorTodos([
        { content: "No id first", status: "in_progress" },
        { id: "1", content: "Explicit one", status: "completed" },
      ]),
    ).toEqual([
      { id: "2", content: "No id first", status: "in_progress" },
      { id: "1", content: "Explicit one", status: "completed" },
    ]);
  });

  test("does not treat ACP tool kind plan as a todo tool", () => {
    expect(isAcpTodosToolName("plan")).toBe(false);
    expect(isAcpTodosToolName("todo_write")).toBe(true);
    expect(isAcpTodosToolName("todo_list")).toBe(true);
    expect(isAcpTodosToolName("updateTodos")).toBe(true);
  });

  test("parses ACP plan entries from v1 entries and v2 plan.entries", () => {
    const entries = [
      { content: "First", priority: "high", status: "completed" },
      { content: "Second", priority: "low", status: "pending" },
    ];
    expect(parseAcpPlanEntries({ entries })).toEqual([
      { id: "1", content: "First", status: "completed" },
      { id: "2", content: "Second", status: "pending" },
    ]);
    expect(parseAcpPlanEntries({ plan: { entries } })).toEqual([
      { id: "1", content: "First", status: "completed" },
      { id: "2", content: "Second", status: "pending" },
    ]);
    expect(parseAcpPlanEntries({ entries: [] })).toEqual([]);
    expect(parseAcpPlanEntries({ goal: "ship it" })).toBeUndefined();
  });

  test("merges by id, appends new items, and replaces when merge is false", () => {
    const current = [
      { id: "1", content: "First", status: "pending" as const },
      { id: "2", content: "Second", status: "in_progress" as const },
    ];
    expect(
      mergeCursorTodos(
        current,
        [
          { id: "2", content: "Second", status: "completed" },
          { id: "3", content: "Third", status: "pending" },
        ],
        true,
      ),
    ).toEqual([
      { id: "1", content: "First", status: "pending" },
      { id: "2", content: "Second", status: "completed" },
      { id: "3", content: "Third", status: "pending" },
    ]);
    expect(
      mergeCursorTodos(current, [{ id: "9", content: "Only", status: "pending" }], false),
    ).toEqual([{ id: "9", content: "Only", status: "pending" }]);
  });

  test("does not inherit merge: false onto a later todo list that omits merge", () => {
    expect(
      preserveTaskLaunchArgs(
        {
          merge: false,
          todos: [{ id: "1", content: "Plan item", status: "pending" }],
        },
        { todos: [{ id: "2", content: "Write item", status: "in_progress" }] },
      ),
    ).toEqual({
      todos: [{ id: "2", content: "Write item", status: "in_progress" }],
    });
    expect(
      preserveTaskLaunchArgs(
        {
          merge: true,
          todos: [{ id: "1", content: "Kept", status: "pending" }],
        },
        { _toolName: "updateTodos" },
      ),
    ).toEqual({
      _toolName: "updateTodos",
      merge: true,
      todos: [{ id: "1", content: "Kept", status: "pending" }],
    });
  });

  test("restores the newest stamped Cursor todo list from a transcript", () => {
    expect(
      restoreCursorTodosFromMessages([
        {
          id: "a",
          role: "assistant",
          content: "",
          createdAt: "2026-08-16T00:00:00.000Z",
          parts: [
            {
              type: "tool-invocation",
              content: "Update TODOs",
              sourcePartId: "tool:1",
              sourceMessageId: "a",
              toolUseId: "1",
              toolName: "updateTodos",
              toolArgs: {
                merge: false,
                todos: [{ id: "1", content: "Old", status: "pending" }],
              },
            },
          ],
        },
        {
          id: "b",
          role: "assistant",
          content: "",
          createdAt: "2026-08-16T00:00:01.000Z",
          parts: [
            {
              type: "tool-invocation",
              content: "Update TODOs",
              sourcePartId: "tool:2",
              sourceMessageId: "b",
              toolUseId: "2",
              toolName: "updateTodos",
              toolArgs: {
                merge: true,
                todos: [{ id: "1", content: "New", status: "completed" }],
              },
            },
          ],
        },
      ]),
    ).toEqual([{ id: "1", content: "New", status: "completed" }]);
  });

  test("ignores a non-todo tool part that happens to carry a todos argument", () => {
    expect(
      restoreCursorTodosFromMessages([
        {
          id: "a",
          role: "assistant",
          content: "",
          createdAt: "2026-08-16T00:00:00.000Z",
          parts: [
            {
              type: "tool-invocation",
              content: "Update TODOs",
              sourcePartId: "tool:1",
              sourceMessageId: "a",
              toolUseId: "1",
              toolName: "todo_write",
              toolArgs: {
                merge: true,
                todos: [{ id: "1", content: "Mine", status: "pending" }],
              },
            },
            {
              type: "tool-invocation",
              content: "Sync tasks",
              sourcePartId: "tool:2",
              sourceMessageId: "a",
              toolUseId: "2",
              toolName: "mcp__tracker__sync",
              toolArgs: {
                todos: [{ id: "9", content: "Someone else's list", status: "pending" }],
              },
            },
          ],
        },
      ]),
    ).toEqual([{ id: "1", content: "Mine", status: "pending" }]);
  });

  test("bounds both the parsed list and the candidate scan", () => {
    const oversized: Array<Record<string, unknown>> = Array.from(
      { length: MAX_CURSOR_TODO_CANDIDATES + 5 },
      (_, index) => ({ content: `Item ${index + 1}`, status: "pending" }),
    );
    // Reusing id "1" past the scan bound must never be reached: if it were,
    // it would reserve "1" and push every generated id along by one.
    oversized[oversized.length - 1] = {
      id: "1",
      content: "Beyond the candidate bound",
      status: "pending",
    };

    const parsed = parseCursorTodos(oversized);

    expect(parsed).toHaveLength(MAX_CURSOR_TODOS);
    expect(parsed[0]).toEqual({ id: "1", content: "Item 1", status: "pending" });
    expect(parsed.at(-1)).toEqual({
      id: String(MAX_CURSOR_TODOS),
      content: `Item ${MAX_CURSOR_TODOS}`,
      status: "pending",
    });
  });
});

function spawnTaskPart(overrides: Partial<BridgeToolPart> = {}): BridgeToolPart {
  return {
    type: "tool-invocation",
    content: "Task",
    sourcePartId: "tool:cursor-subagent-1",
    sourceMessageId: "assistant-1",
    toolUseId: "cursor-subagent-1",
    toolName: "task",
    toolState: "success",
    agentState: "active",
    createdAt: "2026-03-21T10:00:00.000Z",
    toolArgs: { agentId: "child-wait-1", durationMs: 31 },
    toolOutput: JSON.stringify({ durationMs: 31, isBackground: true, agentId: "child-wait-1" }),
    ...overrides,
  };
}

describe("sub-agent runtime duration", () => {
  test("strips Cursor spawn-echo duration from a still-active child", () => {
    const part = spawnTaskPart();
    const source = ensureAcpToolSource(part);
    renderAcpToolSource(part, source);
    omitActiveSpawnDuration(part, source);
    expect(part.agentState).toBe("active");
    expect(part.toolArgs).toMatchObject({ agentId: "child-wait-1" });
    expect(part.toolArgs?.durationMs).toBeUndefined();
    expect(source.cursorTask?.durationMs).toBeUndefined();
  });

  test("stamps launch-to-settle elapsed when Cursor only echoed spawn time", () => {
    const part = spawnTaskPart({ agentState: "finished" });
    const source = ensureAcpToolSource(part);
    source.agentState = "finished";
    source.toolArgs = { ...part.toolArgs };
    source.rawOutput = part.toolOutput;
    stampSubagentRuntimeDuration(part, Date.parse(part.createdAt!) + 5_400);
    expect(part.toolArgs?.durationMs).toBe(5_400);
  });

  test("keeps a real Cursor completion duration instead of overwriting it", () => {
    const part = spawnTaskPart({
      agentState: "finished",
      toolArgs: { agentId: "child-wait-1", durationMs: 84 },
    });
    const source = ensureAcpToolSource(part);
    source.agentState = "finished";
    source.cursorTask = { durationMs: 84 };
    source.toolArgs = { ...part.toolArgs };
    source.rawOutput = part.toolOutput;
    stampSubagentRuntimeDuration(part, Date.parse(part.createdAt!) + 5_400);
    expect(part.toolArgs?.durationMs).toBe(84);
  });

  test("projects a real duration from a terminal background result", () => {
    const part = spawnTaskPart({
      agentState: "finished",
      toolArgs: { agentId: "child-wait-1" },
      toolOutput: JSON.stringify({
        durationMs: 84,
        isBackground: true,
        status: "completed",
      }),
    });
    const source = ensureAcpToolSource(part);
    source.agentState = "finished";
    source.toolArgs = { ...part.toolArgs };
    source.rawOutput = part.toolOutput;
    stampSubagentRuntimeDuration(part, Date.parse(part.createdAt!) + 5_400);
    expect(part.toolArgs?.durationMs).toBe(84);
  });
});

describe("sub-agent lifecycle errors", () => {
  test("does not invent an error for a failed child without a lifecycle error", () => {
    const part = spawnTaskPart({ agentState: "failed" });
    const source = ensureAcpToolSource(part);

    renderAcpToolSource(part, source);

    expect(part.agentState).toBe("failed");
    expect(part).not.toHaveProperty("toolError");
  });

  test("preserves a persisted lifecycle error through source reconstruction", () => {
    const part = spawnTaskPart({
      agentState: "failed",
      toolError: "Grok Build usage balance is exhausted. Add usage credits, then retry.",
    });
    const source = ensureAcpToolSource(part);
    source.rawOutput = JSON.stringify({ status: "completed", isBackground: true });

    renderAcpToolSource(part, source);

    expect(part.agentState).toBe("failed");
    expect(part.toolError).toBe(
      "Grok Build usage balance is exhausted. Add usage credits, then retry.",
    );
  });

  test("charges a newly rendered lifecycle error to transcript accounting", () => {
    const part = spawnTaskPart({ createdAt: undefined });
    const source = ensureAcpToolSource(part);
    const chargedBytes = Buffer.byteLength(JSON.stringify(part));
    source.chargedBytes = chargedBytes;
    const state = {
      messages: [
        {
          id: "assistant-1",
          role: "assistant" as const,
          content: "",
          createdAt: "2026-03-21T10:00:00.000Z",
          parts: [part],
        },
      ],
      activeSubagentToolIds: new Set([part.toolUseId]),
      activeSubagentDescriptors: new Map([[part.toolUseId, {}]]),
      subagentToolIds: new Map([["child-wait-1", part.toolUseId]]),
      revision: 0,
      uncheckedTranscriptBytes: 0,
    };

    finishSubagentTool(state as never, part.toolUseId, "failed", "Provider child failed");

    expect(part.toolError).toBe("Provider child failed");
    expect(state.uncheckedTranscriptBytes).toBe(
      Buffer.byteLength(JSON.stringify(part)) - chargedBytes,
    );
    expect(state.uncheckedTranscriptBytes).toBeGreaterThan(0);
    expect(state.revision).toBe(1);
    expect(state.activeSubagentToolIds.size).toBe(0);
    expect(state.activeSubagentDescriptors.size).toBe(0);
    expect(state.subagentToolIds.size).toBe(0);
  });
});

/**
 * The launch/liveness distinction, which the incident behind
 * `settleTerminalCursorChildren` turned on. Grok's Task input says "this call
 * detached a child", so the call succeeding is the spawn succeeding; Cursor's
 * `isBackground` stays true on the update that reports the child's end, so a
 * status in the same payload supersedes it.
 */
describe("acpSubagentState", () => {
  test("keeps a Cursor launch-only background payload active", () => {
    const source = {
      inputName: "task",
      title: "Task: Subagent task",
      toolState: "success" as const,
    };
    const output = JSON.stringify({ durationMs: 31, isBackground: true });
    expect(acpSubagentState(source as never, output)).toBe("active");
  });

  test("settles when the same background payload also reports completion", () => {
    const source = {
      inputName: "task",
      title: "Task: Subagent task",
      toolState: "success" as const,
    };
    const output = JSON.stringify({ durationMs: 84, isBackground: true, status: "completed" });
    expect(acpSubagentState(source as never, output)).toBe("finished");
  });

  test("fails when the background payload reports a terminal failure", () => {
    const source = { inputName: "task", toolState: "success" as const };
    const output = JSON.stringify({ isBackground: true, status: "failed" });
    expect(acpSubagentState(source as never, output)).toBe("failed");
  });

  test("does not read a Grok launch result as the child's own outcome", () => {
    const source = {
      inputName: "task",
      toolState: "success" as const,
      toolArgs: { background: true, description: "Run snapshot validation" },
    };
    const output = JSON.stringify({ status: "completed" });
    expect(acpSubagentState(source as never, output)).toBe("active");
  });

  test("never reopens a child that a lifecycle notification already settled", () => {
    const finished = {
      inputName: "task",
      toolState: "success" as const,
      toolArgs: { background: true },
      agentState: "finished" as const,
    };
    expect(acpSubagentState(finished as never, JSON.stringify({ isBackground: true }))).toBe(
      "finished",
    );
    const failed = { ...finished, agentState: "failed" as const };
    expect(acpSubagentState(failed as never, JSON.stringify({ status: "completed" }))).toBe(
      "failed",
    );
  });
});

describe("Antigravity command exit codes on the card", () => {
  function commandCard(
    toolState: "pending" | "success" | "failure",
    commandExitCode: number | undefined,
    kind = "execute",
  ) {
    const part: BridgeToolPart = {
      type: "tool-invocation",
      content: "run_command",
      sourcePartId: "tool:cmd-1",
      sourceMessageId: "assistant-1",
      toolUseId: "cmd-1",
      toolState,
    };
    const source = {
      ...ensureAcpToolSource(part),
      kind,
      title: "run_command",
      toolState,
      rawOutput: JSON.stringify({ exitCode: commandExitCode, combinedOutput: "boom\n" }),
      ...(commandExitCode === undefined ? {} : { commandExitCode }),
    };
    renderAcpToolSource(part, source);
    return { part, source };
  }

  test("a completed command with a non-zero code is a failed card", () => {
    const { part, source } = commandCard("success", 7);
    expect(part.toolState).toBe("failure");
    expect(part.toolError).toBe("Command exited with code 7");
    expect(part.toolOutput).toContain("boom");
    // The wire status is kept, so a later frame re-derives the card.
    expect(source.toolState).toBe("success");
  });

  test("rerendering a saved command rebuilds its wire status and preserves the exit error", () => {
    const { part } = commandCard("success", 7);
    const restored = normalizeBridgePart(JSON.parse(JSON.stringify(part)), 0, "assistant-1");
    if (restored?.type !== "tool-invocation") throw new Error("Expected a restored tool card");
    const source = ensureAcpToolSource(restored);
    expect(source).toMatchObject({ kind: "execute", commandExitCode: 7, toolState: "success" });
    renderAcpToolSource(restored, source);
    expect(restored).toMatchObject({
      toolState: "failure",
      toolError: "Command exited with code 7",
      toolOutput: part.toolOutput,
    });
  });

  test("zero, missing, running, failed and non-execute calls keep their state", () => {
    expect(commandCard("success", 0).part).toMatchObject({ toolState: "success" });
    expect(commandCard("success", 0).part.toolError).toBeUndefined();
    expect(commandCard("success", undefined).part.toolState).toBe("success");
    expect(commandCard("pending", 7).part).toMatchObject({ toolState: "pending" });
    expect(commandCard("pending", 7).part.toolError).toBeUndefined();
    expect(commandCard("success", 7, "read").part.toolState).toBe("success");
    const failed = commandCard("failure", 7).part;
    expect(failed.toolState).toBe("failure");
    expect(failed.toolError).toContain("boom");
  });
});
