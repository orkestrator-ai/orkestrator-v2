import { describe, expect, test } from "bun:test";
import { ARTIFACT_TOOL_NAMES } from "@orkestrator/protocol/transcript-artifacts";
import {
  RECORDED_ARTIFACT_ERROR_CODE,
  RECORDED_PUBLICATION_ID,
  RECORDED_PUBLISH_ARTIFACT_ARGS,
  SUCCESSFUL_PUBLISH_CONTRACT,
  publishArtifactCallContract,
  recordedArtifactCallToolResult,
} from "@orkestrator/protocol/testing/artifact-tool-fixtures";
import {
  ToolTracker,
  normalizePersistedSessionMessages,
  parseMcpToolName,
  parseMessageContent,
} from "./session-manager-messages.js";
import {
  captureEvents,
  createSession,
  getSession,
  mockGetMcpServerNames,
  mockGetMcpServersForSdk,
  nextQueryCall,
  runPromptWithMessages,
  sendPrompt,
  track,
} from "./session-manager-test-harness.js";

function sdkMessage(uuid: string, timestamp: string, content: unknown[]): Record<string, unknown> {
  return { uuid, timestamp, message: { role: "assistant", content } };
}

test("a remote shell call keeps no typed or printed text, live or reloaded", () => {
  const name = "mcp__orkestrator__remote_shell";
  const input = { action: "write", id: "s", input: "marker-typed" };
  const result = { type: "tool_result", tool_use_id: "shell-1", content: "marker-printed" };
  for (const is_error of [false, true]) {
    const { messages } = normalizePersistedSessionMessages([
      {
        type: "assistant",
        uuid: "a",
        session_id: "s",
        parent_tool_use_id: null,
        message: { role: "assistant", content: [{ type: "tool_use", id: "shell-1", name, input }] },
      },
      {
        type: "user",
        uuid: "b",
        session_id: "s",
        parent_tool_use_id: null,
        message: { role: "user", content: [{ ...result, is_error }] },
      },
    ]);
    expect(JSON.stringify(messages)).not.toContain("marker");
    expect(messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ toolName: name, toolUseId: "shell-1" }),
    );
  }
  const tracker = new ToolTracker();
  tracker.addTool("shell-1", {
    type: "tool-invocation",
    content: name,
    toolName: name,
    toolArgs: input,
    toolState: "pending",
  });
  tracker.updateToolResult("shell-1", { output: "marker-printed", state: "success" });
  expect(tracker.getTool("shell-1")).toMatchObject({ toolState: "success" });
  expect(JSON.stringify(tracker.getTools())).not.toContain("marker");
});

test("malformed thinking cannot abort replay or replace an answer", () => {
  for (const value of [42, {}, [], null, undefined]) {
    const { messages } = normalizePersistedSessionMessages([
      {
        type: "assistant",
        uuid: "row",
        session_id: "s",
        parent_tool_use_id: null,
        message: {
          id: "msg",
          role: "assistant",
          content: [
            { type: "thinking", thinking: "first" },
            { type: "thinking", ...(value === undefined ? {} : { thinking: value }) },
            { type: "text", text: "Answer" },
          ],
        },
      },
    ]);
    expect(messages[0]?.content).toBe("Answer");
    expect(messages[0]?.parts.map((part) => [part.type, part.content, part.summarized])).toEqual([
      ["thinking", "first", undefined],
      ["thinking", "", undefined],
      ["text", "Answer", undefined],
    ]);
  }
});

test("a replayed progress note is summarized text, as it is live", () => {
  const record = (uuid: string, id: string, block: unknown, parent: string | null = null) => ({
    type: "assistant" as const,
    uuid,
    session_id: "s",
    parent_tool_use_id: parent,
    message: { id, role: "assistant", content: [block] },
  });
  const thinking = (value: string) => ({ type: "thinking", thinking: value, signature: "sig" });
  const { messages } = normalizePersistedSessionMessages([
    record("a", "msg_1", thinking("")),
    // Another response's record in between does not break the pair.
    record("other", "msg_2", thinking("a subagent's reasoning"), "task-1"),
    record("b", "msg_1", thinking("The limit is 2,000 records.\n\n")),
    record("c", "msg_1", { type: "tool_use", id: "call-1", name: "Bash", input: {} }),
    record("d", "msg_3", thinking("reasoning about the next step")),
  ]);
  const byId = new Map(messages.map((message) => [message.id, message]));
  expect(byId.get("b")).toMatchObject({
    content: "The limit is 2,000 records.",
    parts: [{ type: "text", content: "The limit is 2,000 records.", summarized: true }],
  });
  for (const id of ["other", "d"]) {
    expect(byId.get(id)?.parts.map((part) => part.type)).toEqual(["thinking"]);
  }
});

describe("settle stamps", () => {
  /*
   * A long-running child is shown at the bottom of the transcript while it runs,
   * so the renderer needs to be told where it belongs once it stops. That answer
   * is recorded here, from the record carrying the result — never from this
   * process's clock, which would give a different answer every time the same
   * transcript was replayed.
   */
  const launch = sdkMessage("assistant-1", "2026-08-17T10:00:00.000Z", [
    {
      type: "tool_use",
      id: "task-1",
      name: "Task",
      input: { description: "Review the bridge" },
    },
  ]);
  const result = (isError = false) =>
    sdkMessage("user-1", "2026-08-17T10:04:30.000Z", [
      {
        type: "tool_result",
        tool_use_id: "task-1",
        content: isError ? "boom" : "done",
        is_error: isError,
      },
    ]);

  test.each([[false], [true]])(
    "stamps a child's terminal edge from the record that carried it (error: %s)",
    (isError) => {
      const toolTracker = new ToolTracker();
      parseMessageContent(launch, toolTracker);
      parseMessageContent(result(isError), toolTracker);

      const [part] = toolTracker.getTools();
      expect(part?.toolState).toBe(isError ? "failure" : "success");
      // The result record's own clock, so a replay after a restart reproduces
      // exactly this position rather than "whenever the bridge came back".
      expect(part?.settledAt).toBe("2026-08-17T10:04:30.000Z");
      // Distinct from the launch, which is where the card would otherwise snap
      // back to the moment the child finished.
      expect(part?.settledAt).not.toBe(part?.createdAt);
    },
  );

  test("leaves a child with no result unstamped", () => {
    const toolTracker = new ToolTracker();
    parseMessageContent(launch, toolTracker);

    const [part] = toolTracker.getTools();
    expect(part?.toolState).not.toBe("success");
    // Still running: it belongs at the bottom, and a position would move it off
    // the spot the reader is watching.
    expect(part?.settledAt).toBeUndefined();
  });

  test("keeps the first terminal edge when a later record repeats it", () => {
    const toolTracker = new ToolTracker();
    parseMessageContent(launch, toolTracker);
    parseMessageContent(result(), toolTracker);
    parseMessageContent(
      sdkMessage("user-2", "2026-08-17T11:00:00.000Z", [
        {
          type: "tool_result",
          tool_use_id: "task-1",
          content: "done again",
          is_error: false,
        },
      ]),
      toolTracker,
    );

    // A child settles once. Rewriting the stamp would move a card the reader has
    // already found in its place.
    expect(toolTracker.getTools()[0]?.settledAt).toBe("2026-08-17T10:04:30.000Z");
  });

  test("leaves the stamp off when the record carries no usable timestamp", () => {
    const toolTracker = new ToolTracker();
    parseMessageContent(launch, toolTracker);
    parseMessageContent(
      {
        uuid: "user-1",
        timestamp: "not-a-date",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "task-1",
              content: "done",
              is_error: false,
            },
          ],
        },
      },
      toolTracker,
    );

    const [part] = toolTracker.getTools();
    expect(part?.toolState).toBe("success");
    // No position is better than a wrong one: the card stays in its launch row.
    expect(part?.settledAt).toBeUndefined();
  });

  describe("the caller's fallback clock", () => {
    /*
     * `timestamp` is optional on an SDK record and older emitters omit it, so
     * the caller offers the one clock it assigned this record — receive time
     * live, or the record's position in a materialization on replay. It is a
     * fallback, never an override: a record that dated itself is still the
     * only thing that can reproduce the same answer on the next replay.
     */
    const undatedResult = (timestamp?: string) => ({
      uuid: "user-1",
      ...(timestamp === undefined ? {} : { timestamp }),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "task-1",
            content: "done",
            is_error: false,
          },
        ],
      },
    });

    const settleWith = (result: Record<string, unknown>, fallback?: string) => {
      const toolTracker = new ToolTracker();
      parseMessageContent(launch, toolTracker, undefined, undefined, undefined, fallback);
      parseMessageContent(result, toolTracker, undefined, undefined, undefined, fallback);
      return toolTracker.getTools()[0];
    };

    test("does not override a record that dated itself", () => {
      const part = settleWith(
        undatedResult("2026-08-17T10:04:30.000Z"),
        "2026-08-17T23:59:00.000Z",
      );

      expect(part?.toolState).toBe("success");
      expect(part?.settledAt).toBe("2026-08-17T10:04:30.000Z");
    });

    test("stamps a record that carries no clock of its own", () => {
      const part = settleWith(undatedResult(), "2026-08-17T10:04:30.000Z");

      expect(part?.toolState).toBe("success");
      expect(part?.settledAt).toBe("2026-08-17T10:04:30.000Z");
    });

    test("covers a record whose own clock is unreadable", () => {
      // An unparseable timestamp is no clock at all, so it takes the same path
      // as a missing one rather than leaving the card unplaced.
      const part = settleWith(undatedResult("not-a-date"), "2026-08-17T10:04:30.000Z");

      expect(part?.toolState).toBe("success");
      expect(part?.settledAt).toBe("2026-08-17T10:04:30.000Z");
    });

    test("is ignored when it is itself unreadable", () => {
      const part = settleWith(undatedResult(), "not-a-date");

      expect(part?.toolState).toBe("success");
      expect(part?.settledAt).toBeUndefined();
    });
  });
});

describe("prompt suggestions", () => {
  test("records a suggestion the turn produced", async () => {
    const { session } = await runPromptWithMessages([
      { type: "prompt_suggestion", suggestion: "  Run the tests  " },
    ]);
    expect(session.promptSuggestion).toBe("Run the tests");
  });

  test("ignores a blank suggestion", async () => {
    const { session } = await runPromptWithMessages([
      { type: "prompt_suggestion", suggestion: "   " },
    ]);
    expect(session.promptSuggestion).toBeUndefined();
  });

  test("clears the previous suggestion when the next turn starts", async () => {
    const session = createSession("suggesting");
    track(session.id);

    const first = sendPrompt(session.id, "one");
    const firstCall = await nextQueryCall();
    firstCall.push({ type: "prompt_suggestion", suggestion: "Run the tests" });
    firstCall.finish();
    await first;
    expect(getSession(session.id)?.promptSuggestion).toBe("Run the tests");

    const { events, stop } = captureEvents();
    try {
      const second = sendPrompt(session.id, "two");
      const secondCall = await nextQueryCall();

      // Nothing else clears it, and GET /session/:id replays the snapshot on
      // every mount, restore and reconnect — so a consumed suggestion would be
      // resurrected turns later.
      expect(getSession(session.id)?.promptSuggestion).toBeUndefined();
      const cleared = events.find(
        (event) =>
          event.type === "session.updated" &&
          event.sessionId === session.id &&
          (event.data as object | undefined) !== undefined &&
          "promptSuggestion" in (event.data as object),
      );
      // JSON preserves null, so it is the explicit wire-level clear signal.
      expect(cleared).toBeDefined();
      expect((cleared!.data as { promptSuggestion?: string | null }).promptSuggestion).toBeNull();

      secondCall.finish();
      await second;
    } finally {
      stop();
    }

    expect(getSession(session.id)?.promptSuggestion).toBeUndefined();
  });
});

describe("parseMcpToolName", () => {
  test("reads Claude Code's mcp__server__tool form, including the Orkestrator server", () => {
    expect(parseMcpToolName("mcp__orkestrator__publish_artifact")).toEqual({
      isMcpTool: true,
      mcpServerName: "orkestrator",
    });
    expect(parseMcpToolName("mcp__team_tools__search", new Set(["team_tools"]))).toEqual({
      isMcpTool: true,
      mcpServerName: "team_tools",
    });
  });

  test("keeps the legacy single-underscore form and non-MCP names", () => {
    expect(parseMcpToolName("mcp_team_tools_search", new Set(["team_tools"]))).toEqual({
      isMcpTool: true,
      mcpServerName: "team_tools",
    });
    expect(parseMcpToolName("Read")).toEqual({ isMcpTool: false });
  });
});

describe("transcript artifact tools", () => {
  /*
   * The web client places a published artifact beside the successful
   * `publish_artifact` call that names it, reading the call's name and
   * arguments, never its output. Replay the recorded SDK frames through a
   * real turn and check the projected part keeps both.
   */
  async function publishThroughTurn(isError: boolean) {
    mockGetMcpServerNames.mockImplementationOnce(async () => new Set(["orkestrator"]));
    mockGetMcpServersForSdk.mockImplementationOnce(async () => ({
      orkestrator: { type: "http", url: "http://localhost/mcp" },
    }));
    const result = recordedArtifactCallToolResult(isError);
    const { session, call } = await runPromptWithMessages([
      {
        type: "assistant",
        uuid: "artifact-assistant-1",
        message: {
          id: "msg_artifact_1",
          content: [
            {
              type: "tool_use",
              id: "toolu_publish_1",
              name: "mcp__orkestrator__publish_artifact",
              input: { ...RECORDED_PUBLISH_ARTIFACT_ARGS },
            },
          ],
        },
      },
      {
        type: "user",
        uuid: "artifact-user-1",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_publish_1",
              content: result.content,
              ...(isError ? { is_error: true } : {}),
            },
          ],
        },
      },
      { type: "result", subtype: "success" },
    ]);
    const part = session.messages
      .flatMap((message) => message.parts)
      .find((candidate) => candidate.toolUseId === "toolu_publish_1");
    return { call, part };
  }

  test("a successful publish projects a recognisable call with its arguments", async () => {
    const { call, part } = await publishThroughTurn(false);

    expect(part).toBeDefined();
    expect(publishArtifactCallContract(part!)).toEqual({ ...SUCCESSFUL_PUBLISH_CONTRACT });
    expect(part!.mcpServerName).toBe("orkestrator");
    expect(part!.toolOutput).toContain(RECORDED_PUBLICATION_ID);
    // Auto-allowed alongside the mail tools, never by whitelisting the server.
    for (const name of ARTIFACT_TOOL_NAMES) {
      expect(call.options.allowedTools).toContain(`mcp__orkestrator__${name}`);
    }
    expect(call.options.allowedTools).not.toContain("mcp__orkestrator");
  });

  test("a refused publish is not a success and keeps its error code", async () => {
    const { part } = await publishThroughTurn(true);

    expect(part).toBeDefined();
    const contract = publishArtifactCallContract(part!);
    expect(contract.tool).toBe("publish_artifact");
    expect(contract.toolState).not.toBe("success");
    expect(part!.toolError).toContain(RECORDED_ARTIFACT_ERROR_CODE);
  });
});

describe("a sub-agent's model", () => {
  const assistant = (parent: string | null, model: string) =>
    ({
      type: "assistant",
      parent_tool_use_id: parent,
      message: { id: `${parent}-${model}`, model, content: [] },
    }) as never;
  const launch = {
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      id: "root",
      model: "claude-root",
      content: [{ type: "tool_use", id: "task-1", name: "Agent", input: {} }],
    },
  } as never;

  test("comes from its own responses, never the parent's or a synthetic one", () => {
    const tracker = new ToolTracker();
    parseMessageContent(launch, tracker);
    expect(tracker.getTool("task-1")?.subagentModelId).toBeUndefined();
    parseMessageContent(assistant("task-1", "<synthetic>"), tracker);
    expect(tracker.getTool("task-1")?.subagentModelId).toBeUndefined();
    parseMessageContent(assistant("task-1", "claude-haiku"), tracker);
    expect(tracker.getTool("task-1")?.subagentModelId).toBe("claude-haiku");
  });
});

describe("partial Claude search results", () => {
  function search(name: string, field: string, stoppedByMessage: boolean, extra: unknown[] = []) {
    const tracker = new ToolTracker();
    parseMessageContent(
      sdkMessage("call", "2026-12-21T10:00:00Z", [
        { type: "tool_use", id: "search", name, input: {} },
      ]),
      tracker,
    );
    const parsed = parseMessageContent(
      {
        type: "user",
        [field]: { timedOut: true, stoppedByMessage },
        message: {
          content: [{ type: "tool_result", tool_use_id: "search", content: "a.ts" }, ...extra],
        },
      },
      tracker,
    );
    expect(parsed.interrupted).toBe(false);
    return tracker.getTool("search");
  }

  test.each(["Grep", "Glob"])(
    "%s keeps partial output and distinguishes interruption from timeout",
    (name) => {
      for (const field of ["tool_use_result", "toolUseResult"]) {
        expect(search(name, field, true)).toMatchObject({
          toolState: "failure",
          toolOutput: "a.ts",
          toolError: expect.stringContaining("new message"),
        });
        expect(search(name, field, false)?.toolError).toContain("timed out");
      }
    },
  );
  test("does not attribute unkeyed flags to another tool or a batch", () => {
    expect(search("Bash", "tool_use_result", true)?.toolState).toBe("success");
    expect(
      search("Grep", "tool_use_result", true, [{ type: "tool_result", tool_use_id: "other" }])
        ?.toolState,
    ).toBe("success");
  });

  test("does not attribute the flags to an MCP tool, even one tracked as Grep", () => {
    // An MCP server's own search tool reports its own shape; the flags belong
    // to Claude Code's built-in Grep and Glob only.
    expect(search("mcp__search__Grep", "tool_use_result", true)?.toolState).toBe("success");
    const tracker = new ToolTracker();
    tracker.addTool("search", {
      type: "tool-invocation",
      content: "Grep",
      toolName: "Grep",
      toolArgs: {},
      toolState: "pending",
      toolUseId: "search",
      isMcpTool: true,
      mcpServerName: "search",
    });
    parseMessageContent(
      {
        type: "user",
        tool_use_result: { timedOut: true, stoppedByMessage: false },
        message: { content: [{ type: "tool_result", tool_use_id: "search", content: "a.ts" }] },
      },
      tracker,
    );
    expect(tracker.getTool("search")).toMatchObject({ toolState: "success", toolOutput: "a.ts" });
  });

  test("reads the tool's own camel-case fields inside either container spelling", () => {
    // Only the container is renamed between the rollout (`toolUseResult`) and
    // the SDK (`tool_use_result`). The object inside is the tool's output,
    // which the SDK types (`GrepOutput`, `GlobOutput`) declare in camel case
    // only, so snake-case inner fields are not a shape Claude Code sends.
    const tracker = new ToolTracker();
    parseMessageContent(
      sdkMessage("call", "2026-12-21T10:00:00Z", [
        { type: "tool_use", id: "search", name: "Glob", input: {} },
      ]),
      tracker,
    );
    parseMessageContent(
      {
        type: "user",
        tool_use_result: { timed_out: true, stopped_by_message: true },
        message: { content: [{ type: "tool_result", tool_use_id: "search", content: "a.ts" }] },
      },
      tracker,
    );
    expect(tracker.getTool("search")?.toolState).toBe("success");
  });
});
