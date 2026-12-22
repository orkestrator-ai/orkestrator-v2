import { afterEach, describe, expect, test } from "bun:test";
import type { PromptOptions } from "../types/index.js";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { createHash } from "node:crypto";
import {
  abortSession,
  captureEvents,
  createSession,
  evictIdleHydratedTranscripts,
  getPromptDispatchState,
  getSessionMessages,
  hydratePersistedSessionMessages,
  IDLE_TRANSCRIPT_EVICTION_MS,
  nextQueryCall,
  queryControlOverrides,
  persistSessionMetadata,
  readSessionPreferences,
  sendPrompt,
  track,
  waitFor,
} from "./session-manager-test-harness.js";
import {
  answerIdleSteerPrompt,
  gracefulInterruptClaudeSession,
  readClaudeSteerDispatch,
  sessions,
  setClaudeSteerTestHooks,
  steerClaudeSession,
} from "./session-manager.js";
import { steerJournalMapFromPreferences } from "./session-preferences.js";
import { sdkSessionIdFromBridgeId } from "./session-manager-core.js";

afterEach(() => {
  setClaudeSteerTestHooks();
});

/** Such a CLI never says when it reads a steer, so its row is written at once. */
const CLI_WITHOUT_LIFECYCLE = ["interrupt_receipt_v1"];

/** The CLI's frame for a message it is about to put in a model request. */
const readFrame = (uuid: string) => ({
  type: "command_lifecycle",
  command_uuid: uuid,
  state: "started",
});

describe("Claude steer journal and transcript", () => {
  test("pushes once, records the user row, and is idempotent for the same request", async () => {
    const session = createSession("Steer");
    track(session.id);
    session.sdkCapabilities = CLI_WITHOUT_LIFECYCLE;
    const pushed: unknown[] = [];
    session.status = "running";
    session.latestTurnGeneration = 7;
    session.queryControl = {
      pushInput: (message) => {
        pushed.push(message);
        return true;
      },
    };

    expect(await steerClaudeSession(session.id, "narrow the scope", "steer-1", "7")).toBe(
      "applied",
    );
    expect(await steerClaudeSession(session.id, "narrow the scope", "steer-1", "7")).toBe(
      "applied",
    );
    expect(pushed).toHaveLength(1);
    expect(readClaudeSteerDispatch(session.id, "steer-1")).toBe("dispatched");
    expect(session.messages).toEqual([
      expect.objectContaining({
        id: "steer:steer-1",
        role: "user",
        content: "narrow the scope",
      }),
    ]);
  });

  test("refuses a reused request id that carries different text", async () => {
    const session = createSession("Steer conflict");
    track(session.id);
    session.sdkCapabilities = CLI_WITHOUT_LIFECYCLE;
    session.status = "running";
    session.latestTurnGeneration = 3;
    session.queryControl = { pushInput: () => true };

    expect(await steerClaudeSession(session.id, "first", "steer-dup", "3")).toBe("applied");
    expect(await steerClaudeSession(session.id, "second", "steer-dup", "3")).toBe("unknown");
    expect(session.messages).toHaveLength(1);
  });

  test("answers idle when nothing is running and does not invent a turn", async () => {
    const session = createSession("Idle steer");
    track(session.id);
    expect(await steerClaudeSession(session.id, "too late", "steer-idle", "1")).toBe("idle");
    expect(readClaudeSteerDispatch(session.id, "steer-idle")).toBe("absent");
    expect(session.messages).toEqual([]);
  });

  test("pins the expected run and splits the live assistant row", async () => {
    const session = createSession("Split");
    track(session.id);
    session.sdkCapabilities = CLI_WITHOUT_LIFECYCLE;
    const splits: string[] = [];
    session.status = "running";
    session.latestTurnGeneration = 2;
    session.queryControl = { pushInput: () => true };
    session.splitAssistantAfterSteer = () => {
      splits.push("split");
    };

    expect(await steerClaudeSession(session.id, "stop", "steer-split", "1")).toBe("mismatch");
    expect(await steerClaudeSession(session.id, "stop", "steer-split", "2")).toBe("applied");
    expect(splits).toEqual(["split"]);
    expect(session.steerJournal?.get("steer-split")?.inputDigest).toBe(
      createHash("sha256").update("stop").digest("hex"),
    );
  });

  test("does not push before a durable session key exists", async () => {
    const session = createSession("No key");
    track(session.id);
    sessions.delete(session.id);
    session.id = "not-a-uuid";
    session.sdkSessionId = undefined;
    sessions.set(session.id, session);
    session.status = "running";
    session.latestTurnGeneration = 1;
    const pushed: unknown[] = [];
    session.queryControl = {
      pushInput: (message) => {
        pushed.push(message);
        return true;
      },
    };

    expect(await steerClaudeSession(session.id, "too soon", "steer-early", "1")).toBe("unknown");
    expect(pushed).toEqual([]);
  });

  test("persists prepared before push and never redispatches after process-loss windows", async () => {
    const session = createSession("Durable steer");
    track(session.id);
    session.status = "running";
    session.latestTurnGeneration = 4;
    const pushed: unknown[] = [];
    session.queryControl = {
      pushInput: (message) => {
        pushed.push(message);
        return true;
      },
    };
    const sdkSessionId = sdkSessionIdFromBridgeId(session.id)!;

    let lostBeforePush = false;
    setClaudeSteerTestHooks({
      afterPersistPrepared: async () => {
        if (!lostBeforePush) {
          lostBeforePush = true;
          throw new Error("process lost after prepared write");
        }
      },
    });
    await expect(steerClaudeSession(session.id, "narrow", "steer-loss", "4")).rejects.toThrow(
      "process lost after prepared write",
    );
    expect(pushed).toEqual([]);
    expect((await readSessionPreferences(sdkSessionId))?.steerJournal?.[0]?.state).toBe("prepared");

    setClaudeSteerTestHooks();
    expect(await steerClaudeSession(session.id, "narrow", "steer-loss", "4")).toBe("unknown");
    expect(pushed).toEqual([]);

    session.steerJournal = undefined;
    setClaudeSteerTestHooks({ failPersistDispatched: true });
    expect(await steerClaudeSession(session.id, "other", "steer-after-push", "4")).toBe("unknown");
    expect(pushed).toHaveLength(1);
    expect(session.steerJournal?.get("steer-after-push")?.state).toBe("prepared");
    expect(await steerClaudeSession(session.id, "other", "steer-after-push", "4")).toBe("unknown");
    expect(pushed).toHaveLength(1);
  });

  test("restores the journal from preferences and refuses to push a retried id", async () => {
    const session = createSession("Restore journal");
    track(session.id);
    session.status = "running";
    session.latestTurnGeneration = 9;
    const pushed: unknown[] = [];
    session.queryControl = {
      pushInput: (message) => {
        pushed.push(message);
        return true;
      },
    };

    expect(await steerClaudeSession(session.id, "keep going", "steer-restore", "9")).toBe(
      "applied",
    );
    const sdkSessionId = sdkSessionIdFromBridgeId(session.id)!;
    const stored = await readSessionPreferences(sdkSessionId);
    session.steerJournal = steerJournalMapFromPreferences(stored?.steerJournal);
    expect(await steerClaudeSession(session.id, "keep going", "steer-restore", "9")).toBe(
      "applied",
    );
    expect(pushed).toHaveLength(1);
  });

  test("writes an idle /steer as a local transcript pair", async () => {
    const session = createSession("Local idle");
    track(session.id);
    const reply = await answerIdleSteerPrompt(session, "/steer keep going");
    expect(reply).toContain("no active Claude turn to steer");
    expect(session.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(session.messages[1]?.content).toContain("no active Claude turn to steer");
  });

  test("keeps the idle /steer pair across eviction and hydrate", async () => {
    const session = createSession("Idle persist");
    track(session.id);
    session.sdkSessionId = sdkSessionIdFromBridgeId(session.id) ?? undefined;
    session.persistedMessagesLoaded = true;
    session.lastAccessedAt = Date.now() - IDLE_TRANSCRIPT_EVICTION_MS - 1;
    await answerIdleSteerPrompt(session, "/steer keep going", "idle-persist");
    await persistSessionMetadata(session);

    expect(evictIdleHydratedTranscripts(Date.now())).toContain(session.id);
    expect(session.messages).toEqual([]);

    session.persistedMessagesLoaded = false;
    const messages = await hydratePersistedSessionMessages(session.id);
    expect(messages.map((message) => message.id)).toEqual([
      "idle-steer:idle-persist",
      "idle-steer-reply:idle-persist",
    ]);
  });

  test("records the idle /steer request id so a retry does not append again", async () => {
    const session = createSession("Idle journal");
    track(session.id);
    await answerIdleSteerPrompt(session, "/steer keep going", "idle-steer");
    await answerIdleSteerPrompt(session, "/steer keep going", "idle-steer");
    expect(session.messages).toHaveLength(2);
    expect(getPromptDispatchState(session.id, "idle-steer")).toBe("already-processed");
  });

  const textStream = (messageId: string, index: number, text: string) => [
    {
      type: "stream_event",
      event: { type: "message_start", message: { id: messageId, model: "claude-opus-test" } },
      parent_tool_use_id: null,
    },
    {
      type: "stream_event",
      event: { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      parent_tool_use_id: null,
    },
    {
      type: "stream_event",
      event: { type: "content_block_delta", index, delta: { type: "text_delta", text } },
      parent_tool_use_id: null,
    },
  ];
  const finalText = (messageId: string, text: string) => ({
    type: "assistant",
    message: { id: messageId, model: "claude-opus-test", content: [{ type: "text", text }] },
    parent_tool_use_id: null,
  });

  async function startSteerTurn(title: string, options?: PromptOptions) {
    const session = createSession(title);
    track(session.id);
    const prompt = sendPrompt(session.id, "Write the plan", options);
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    const first = await input.next();
    if (first.done) throw new Error("Held input closed before prompt");
    const promptUuid = first.value.uuid!;
    const steer = async (id: string) => {
      const outcome = await steerClaudeSession(
        session.id,
        id,
        id,
        String(session.latestTurnGeneration),
      );
      expect(outcome).toBe("applied");
      const delivered = await input.next();
      expect(delivered.done ? undefined : delivered.value.uuid).toBe(id);
    };
    const read = (id: string) => call.push(readFrame(id));
    const result = (uuids: string[], index: number, fields: Record<string, unknown> = {}) => {
      call.push({
        type: "result",
        subtype: "success",
        result_index: index,
        user_message_uuids: uuids,
        ...fields,
      });
    };
    const finish = async (uuids: string[], index = 1, fields: Record<string, unknown> = {}) => {
      result(uuids, index, fields);
      // Do not finish the mock output until the result settles the prompt:
      // finishing it first would mask a skipped terminal result.
      await prompt;
      expect(session.status).toBe("idle");
      expect(session.queryControl).toBeUndefined();
      call.finish();
      return getSessionMessages(session.id);
    };
    return { session, prompt, call, input, promptUuid, steer, read, result, finish };
  }

  test("bounds coalesced input at 64 UUIDs and definitively refuses excess steers", async () => {
    const { events, stop } = captureEvents();
    try {
      const turn = await startSteerTurn("Correlation boundary");
      const ids = Array.from({ length: 63 }, (_, i) => `boundary-${i}`);
      for (const id of ids) await turn.steer(id);
      for (const id of ["boundary-63", "boundary-64"]) {
        const refused = { outcome: "rejected", reason: "steer-capacity-exceeded", requestId: id };
        const send = () =>
          steerClaudeSession(turn.session.id, id, id, String(turn.session.latestTurnGeneration));
        expect(await send()).toEqual(refused);
        expect(readClaudeSteerDispatch(turn.session.id, id)).toBe("absent");
        // Persisted refusals and accepted requests remain idempotent.
        const saved = await readSessionPreferences(sdkSessionIdFromBridgeId(turn.session.id)!);
        turn.session.steerJournal = steerJournalMapFromPreferences(saved?.steerJournal);
        expect(await send()).toEqual(refused);
      }
      expect(
        await steerClaudeSession(
          turn.session.id,
          ids[0]!,
          ids[0]!,
          String(turn.session.latestTurnGeneration),
        ),
      ).toBe("applied");
      const transcript = await turn.finish([turn.promptUuid, ...ids]);
      expect(transcript.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
        "Write the plan",
        ...ids,
      ]);
      expect(transcript[0]?.sdkUuid).toBe(turn.promptUuid);
      expect(events.some((e) => e.type === "session.idle" && e.sessionId === turn.session.id)).toBe(
        true,
      );
      for (const id of ids) expect(readClaudeSteerDispatch(turn.session.id, id)).toBe("dispatched");
    } finally {
      stop();
    }
  });

  test("settles successive steers only after the last result and preserves transcript order", async () => {
    const turn = await startSteerTurn("Successive steers");
    callText(turn.call, "original", "original reply");
    await waitFor(() => turn.session.messages.some((m) => m.content === "original reply"));
    await turn.steer("first-steer");
    turn.result([turn.promptUuid], 0);
    turn.read("first-steer");
    callText(turn.call, "first-reply", "first reply");
    await waitFor(() => turn.session.messages.some((m) => m.content === "first reply"));
    await turn.steer("second-steer");
    turn.result(["first-steer"], 1, { queued_turn_count: 0 });
    turn.read("second-steer");
    callText(turn.call, "second-reply", "second reply");
    await waitFor(() => turn.session.messages.some((m) => m.content === "second reply"));
    expect(turn.session.status).toBe("running");
    expect(turn.session.messages[0]?.sdkUuid).toBe(turn.promptUuid);
    const transcript = await turn.finish(["second-steer"], 2);
    expect(transcript.map((m) => m.content)).toEqual([
      "Write the plan",
      "original reply",
      "first-steer",
      "first reply",
      "second-steer",
      "second reply",
    ]);
    expect(transcript[0]?.sdkUuid).toBe(turn.promptUuid);
  });

  const callText = (call: Awaited<ReturnType<typeof nextQueryCall>>, id: string, text: string) => {
    call.push(finalText(id, text));
  };

  test("reconciles omitted steer UUIDs only when the latest steer reports a drained queue", async () => {
    const turn = await startSteerTurn("Drained coalesced steers");
    await turn.steer("coalesced-a");
    await turn.steer("coalesced-b");
    turn.result([turn.promptUuid], 0, { queued_turn_count: 0 });
    callText(turn.call, "old-final", "interrupted reply");
    await waitFor(() => turn.session.messages.some((m) => m.content === "interrupted reply"));
    expect(turn.session.status).toBe("running");
    const transcript = await turn.finish(["coalesced-b"], 1, { queued_turn_count: 0 });
    expect(transcript[0]?.sdkUuid).toBe(turn.promptUuid);
    expect(readClaudeSteerDispatch(turn.session.id, "coalesced-a")).toBe("dispatched");
  });

  test("ignores a result naming neither this prompt nor a pending steer", async () => {
    const turn = await startSteerTurn("Unrelated result");
    await turn.steer("owned-steer");
    turn.result(["other-input"], 0, { queued_turn_count: 0 });
    callText(turn.call, "original", "original reply");
    await waitFor(() => turn.session.messages.some((m) => m.content === "original reply"));
    expect(turn.session.status).toBe("running");
    expect(turn.session.messages[0]?.sdkUuid).toBeUndefined();
    turn.result([turn.promptUuid], 1);
    turn.result(["other-input"], 2);
    callText(turn.call, "steered", "steered reply");
    await waitFor(() => turn.session.messages.some((m) => m.content === "steered reply"));
    expect(turn.session.status).toBe("running");
    const transcript = await turn.finish(["owned-steer"], 3);
    expect(transcript[0]?.sdkUuid).toBe(turn.promptUuid);
  });

  test("a graceful interrupt retains an unanswered queued steer until its own result", async () => {
    queryControlOverrides.interrupt = async () => ({ still_queued: ["surviving-steer"] });
    const turn = await startSteerTurn("Graceful interrupt");
    await turn.steer("surviving-steer");
    expect(await gracefulInterruptClaudeSession(turn.session.id)).toEqual({
      interrupted: true,
      stillQueued: ["surviving-steer"],
    });
    turn.result([turn.promptUuid], 0, { subtype: "error_during_execution", is_error: true });
    callText(turn.call, "interrupted", "partial reply");
    await waitFor(() => turn.session.messages.some((m) => m.content === "partial reply"));
    expect(turn.session.status).toBe("running");
    await turn.finish(["surviving-steer"]);
  });

  // The frame CLI 2.1.296 sends when Stop (or Escape) lands before any text
  // streamed. Found by the live design cycle: it surfaced as a turn failure.
  const stoppedBeforeText = {
    subtype: "error_during_execution",
    is_error: true,
    errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
    terminal_reason: "aborted_streaming",
  };

  for (const terminalReason of ["aborted_streaming", "aborted_tools"]) {
    for (const streamed of [false, true]) {
      test(`a matching user stop (${terminalReason}, streamed=${streamed}) settles without failure`, async () => {
        queryControlOverrides.interrupt = async () => ({ still_queued: [] });
        const turn = await startSteerTurn("Requested stop");
        if (streamed) {
          callText(turn.call, "partial", "partial reply");
          await waitFor(() =>
            turn.session.messages.some((message) => message.content === "partial reply"),
          );
        }
        expect(await gracefulInterruptClaudeSession(turn.session.id)).toEqual({
          interrupted: true,
          stillQueued: [],
        });
        expect(turn.session.interruptRequestedGeneration).toBe(turn.session.latestTurnGeneration);
        const messages = await turn.finish([turn.promptUuid], 0, {
          ...stoppedBeforeText,
          terminal_reason: terminalReason,
        });
        expect(turn.session.error).toBeUndefined();
        expect(turn.session.interruptRequestedGeneration).toBeUndefined();
        expect(messages.map((message) => message.content)).toEqual(
          streamed ? ["Write the plan", "partial reply"] : ["Write the plan"],
        );
      });
    }
  }

  test("a normal result after a stop consumes the request too", async () => {
    queryControlOverrides.interrupt = async () => ({ still_queued: [] });
    const turn = await startSteerTurn("Completion won stop race");
    await gracefulInterruptClaudeSession(turn.session.id);
    await turn.finish([turn.promptUuid]);
    expect(turn.session.interruptRequestedGeneration).toBeUndefined();
  });

  for (const offset of [-1, 1]) {
    test(`a stop for another generation (${offset}) cannot suppress an aborted result`, async () => {
      const turn = await startSteerTurn("Generation isolation");
      const requested = turn.session.latestTurnGeneration! + offset;
      turn.session.interruptRequestedGeneration = requested;
      turn.result([turn.promptUuid], 0, stoppedBeforeText);
      await expect(turn.prompt).rejects.toThrow("[ede_diagnostic]");
      expect(turn.session.status).toBe("error");
      expect(turn.session.interruptRequestedGeneration).toBe(requested);
      turn.call.finish();
    });
  }

  test("a matching stop cannot turn a structured-output abort into success", async () => {
    queryControlOverrides.interrupt = async () => ({ still_queued: [] });
    const turn = await startSteerTurn("Structured stop", {
      requestId: "structured-stop",
      outputSchema: { type: "object" },
    });
    await gracefulInterruptClaudeSession(turn.session.id);
    turn.result([turn.promptUuid], 0, stoppedBeforeText);
    await expect(turn.prompt).rejects.toThrow("[ede_diagnostic]");
    expect(turn.session.status).toBe("error");
    expect(turn.session.structuredOutput).toMatchObject({
      ok: false,
      requestId: "structured-stop",
      error: { code: "provider_error" },
    });
    expect(turn.session.interruptRequestedGeneration).toBeUndefined();
    turn.call.finish();
  });

  test("a stopped turn losing its transport clears its request before a later turn", async () => {
    queryControlOverrides.interrupt = async () => ({ still_queued: [] });
    const turn = await startSteerTurn("Transport lost after stop");
    await gracefulInterruptClaudeSession(turn.session.id);
    turn.call.fail(new Error("Transport lost"));
    await expect(turn.prompt).rejects.toThrow("Transport lost");
    expect(turn.session.interruptRequestedGeneration).toBeUndefined();
    const generation = turn.session.latestTurnGeneration!;
    const laterPrompt = sendPrompt(turn.session.id, "A later turn");
    const laterCall = await nextQueryCall();
    expect(turn.session.latestTurnGeneration).toBeGreaterThan(generation);
    laterCall.push({ type: "result", ...stoppedBeforeText });
    await expect(laterPrompt).rejects.toThrow("[ede_diagnostic]");
    expect(turn.session.status).toBe("error");
    laterCall.finish();
  });

  test("an aborted result nobody asked to stop is still a failure", async () => {
    const turn = await startSteerTurn("Unrequested abort");
    turn.result([turn.promptUuid], 0, stoppedBeforeText);
    await expect(turn.prompt).rejects.toThrow("[ede_diagnostic]");
    expect(turn.session.status).toBe("error");
    turn.call.finish();
  });

  test("aborting with an unanswered steer closes input and publishes terminal state", async () => {
    const { events, stop } = captureEvents();
    try {
      const turn = await startSteerTurn("Abort pending steer");
      await turn.steer("unanswered-steer");
      const completion = turn.input.next();
      expect(abortSession(turn.session.id)).toBe(true);
      await turn.prompt;
      expect((await completion).done).toBe(true);
      expect(turn.session.status).toBe("idle");
      expect(turn.session.queryControl).toBeUndefined();
      expect(readClaudeSteerDispatch(turn.session.id, "unanswered-steer")).toBe("dispatched");
      expect(
        events.some(
          (e) =>
            e.type === "session.idle" &&
            e.sessionId === turn.session.id &&
            (e.data as { aborted?: boolean }).aborted,
        ),
      ).toBe(true);
    } finally {
      stop();
    }
  });

  for (const phase of ["before-first-event", "after-message-stop"] as const) {
    test(`splits delayed root records when steering ${phase}`, async () => {
      const turn = await startSteerTurn(phase);
      if (phase === "after-message-stop") {
        for (const frame of textStream("old-root", 0, "before steer")) turn.call.push(frame);
        turn.call.push({
          type: "stream_event",
          event: { type: "message_stop" },
          parent_tool_use_id: null,
        });
        turn.call.push({
          ...finalText("old-root", "before steer"),
          message: {
            id: "old-root",
            content: [
              { type: "text", text: "before steer" },
              { type: "tool_use", id: "tool-running", name: "Bash", input: { command: "sleep 1" } },
            ],
          },
        });
        await waitFor(() =>
          turn.session.messages.some((m) => m.parts.some((p) => p.type === "tool-invocation")),
        );
      }
      await turn.steer("deferred-steer");
      turn.call.push(
        finalText("old-root", phase === "before-first-event" ? "delayed original" : "old final"),
      );
      turn.result([turn.promptUuid], 0);
      if (phase === "after-message-stop") {
        turn.call.push({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "tool-running", content: "done" }],
          },
          parent_tool_use_id: null,
        });
      }
      turn.read("deferred-steer");
      turn.call.push(finalText("new-root", "steer reply"));
      const transcript = await turn.finish(["deferred-steer"]);
      const assistants = transcript.filter((m) => m.role === "assistant");
      expect(assistants).toHaveLength(2);
      expect(assistants[0]?.content).toContain(
        phase === "before-first-event" ? "delayed original" : "old final",
      );
      expect(assistants[1]?.content).toBe("steer reply");
      expect(assistants[0]?.id).not.toBe(assistants[1]?.id);
    });
  }

  for (const emptySnapshot of [false, true]) {
    test(`sidechain frames and repeated steers preserve the deferred root split (empty=${emptySnapshot})`, async () => {
      const turn = await startSteerTurn("Sidechain ordering");
      if (!emptySnapshot) {
        turn.call.push(finalText("old-root", "before steer"));
        await waitFor(() => turn.session.messages.some((m) => m.content === "before steer"));
      }
      await turn.steer("side-steer-a");
      for (const frame of textStream("side-api", 0, "side work")) {
        turn.call.push({ ...frame, parent_tool_use_id: "agent-tool", isSidechain: true });
      }
      turn.call.push({
        ...finalText("side-api", "side work"),
        uuid: "side-record",
        parent_tool_use_id: "agent-tool",
        isSidechain: true,
      });
      // The final record's UUID is a synchronization marker, including when
      // sidechain text is excluded from root content.
      await waitFor(() =>
        turn.session.messages.some(
          (m) =>
            m.sdkUuid === "side-record" ||
            m.parts.some((p) => p.type === "text" && p.content === "side work"),
        ),
      );
      await turn.steer("side-steer-b");
      turn.call.push(finalText("old-root", "delayed original"));
      turn.result([turn.promptUuid], 0);
      turn.read("side-steer-a");
      turn.read("side-steer-b");
      turn.call.push(finalText("steer-root", "steer reply"));
      const transcript = await turn.finish(["side-steer-a", "side-steer-b"]);
      const assistants = transcript.filter((m) => m.role === "assistant");
      // Each root response is a row of its own. Sidechain output whose call
      // this turn never saw joins the current row, or opens one when the turn
      // has none yet.
      expect(assistants.map((m) => m.id)).toEqual(
        emptySnapshot ? ["side-api", "old-root", "steer-root"] : ["old-root", "steer-root"],
      );
      expect(assistants.at(-2)?.content).toContain("delayed original");
      expect(assistants.at(-1)?.content).toBe("steer reply");
      expect(transcript.filter((m) => m.role === "user").map((m) => m.content)).toEqual([
        "Write the plan",
        "side-steer-a",
        "side-steer-b",
      ]);
    });
  }

  test("keeps a response that started before a steer above the steer, however late its content", async () => {
    const turn = await startSteerTurn("Started before steer");
    // The response is under way when the steer lands, but has produced nothing.
    const [start, ...content] = textStream("pre-steer", 0, "written without the steer");
    turn.call.push(start);
    await turn.steer("late-steer");
    for (const frame of content) turn.call.push(frame);
    turn.call.push(finalText("pre-steer", "written without the steer"));
    turn.result([turn.promptUuid], 0);
    turn.read("late-steer");
    turn.call.push(finalText("steer-reply", "answer to the steer"));
    const transcript = await turn.finish(["late-steer"]);

    expect(transcript.map((message) => [message.role, message.content])).toEqual([
      ["user", "Write the plan"],
      ["assistant", "written without the steer"],
      ["user", "late-steer"],
      ["assistant", "answer to the steer"],
    ]);
  });

  /** Start a turn, stream its first text, and steer it. */
  async function steerAfterFirstText(title: string) {
    const session = createSession(title);
    track(session.id);
    const prompt = sendPrompt(session.id, "Write the plan");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    const first = await input.next();
    if (first.done) throw new Error("Held prompt closed before sending its user message");
    for (const frame of textStream("msg-plan", 0, "before steer")) call.push(frame);
    await waitFor(() =>
      getSessionMessages(session.id).some((message) => message.content === "before steer"),
    );
    const steerId = "steer-live";
    expect(
      await steerClaudeSession(
        session.id,
        "narrow the scope",
        steerId,
        String(session.latestTurnGeneration ?? ""),
      ),
    ).toBe("applied");
    const finish = async () => {
      call.push({
        type: "result",
        subtype: "success",
        result_index: 1,
        user_message_uuids: [steerId],
      });
      call.finish();
      await prompt;
      return getSessionMessages(session.id);
    };
    const read = () => call.push(readFrame(steerId));
    return { session, call, promptUuid: first.value.uuid!, read, finish };
  }

  test("keeps the interrupted message on its row and starts the steer's reply on a new one", async () => {
    const { call, promptUuid, read, finish } = await steerAfterFirstText("Live split");

    // CLI 2.1.284 (unchanged in 2.1.292) aborts the interrupted message and writes its final record
    // only now, after the steer, then answers the steer in a new API message.
    call.push(finalText("msg-plan", "before steer"));
    call.push({
      type: "result",
      subtype: "success",
      result_index: 0,
      terminal_reason: "aborted_streaming",
      user_message_uuids: [promptUuid],
    });
    read();
    for (const frame of textStream("msg-steer", 0, "after steer")) call.push(frame);
    call.push(finalText("msg-steer", "after steer"));
    const transcript = await finish();

    expect(transcript.map((message) => ({ role: message.role, content: message.content }))).toEqual(
      [
        { role: "user", content: "Write the plan" },
        { role: "assistant", content: "before steer" },
        { role: "user", content: "narrow the scope" },
        { role: "assistant", content: "after steer" },
      ],
    );
    expect(transcript[1]?.id).not.toBe(transcript[3]?.id);
  });

  test("keeps blocks the in-flight message streams after a steer on the pre-steer row", async () => {
    const { call, read, finish } = await steerAfterFirstText("Continued split");

    // Anything more from the message under way was produced without the steer;
    // only the next API message can have seen it.
    call.push({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "!" } },
      parent_tool_use_id: null,
    });
    call.push(finalText("msg-plan", "before steer!"));
    read();
    for (const frame of textStream("msg-steer", 0, "after steer")) call.push(frame);
    call.push(finalText("msg-steer", "after steer"));
    const transcript = await finish();

    expect(transcript.map((message) => message.content)).toEqual([
      "Write the plan",
      "before steer!",
      "narrow the scope",
      "after steer",
    ]);
  });

  // The frames the CLI sends when a step is stopped for a steer: a result for
  // the interrupted prompt, then the steer's own turn and result.
  const interruptedPromptResults = {
    "mid-thinking": {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null"],
      result_index: 0,
      terminal_reason: "aborted_streaming",
    },
    "mid-text": {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "The plan so far",
      result_index: 0,
      terminal_reason: "aborted_streaming",
    },
  } as const;

  for (const [phase, interrupted] of Object.entries(interruptedPromptResults)) {
    test(`keeps the turn running through a steer that interrupts ${phase}`, async () => {
      const session = createSession(`Steer ${phase}`);
      track(session.id);
      const prompt = sendPrompt(session.id, "Write the plan");
      const call = await nextQueryCall();
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      const first = await input.next();
      if (first.done) throw new Error("Held prompt closed before sending its user message");
      const promptUuid = first.value.uuid!;
      let inputClosed = false;
      const steerInput = input.next();

      call.push({
        type: "stream_event",
        uuid: "thinking-start",
        event: { type: "message_start", message: { id: "msg-plan", model: "claude-opus-test" } },
      });
      const steerId = "7d5c79f1-a6bd-4b8e-8e94-7b291d9eaf48";
      expect(
        await steerClaudeSession(
          session.id,
          "the game is called Open Battle Master",
          steerId,
          String(session.latestTurnGeneration ?? ""),
        ),
      ).toBe("applied");
      const steered = await steerInput;
      expect(steered.done ? undefined : steered.value.uuid).toBe(steerId);
      const inputCompletion = input.next().then((result) => {
        inputClosed = result.done === true;
      });

      call.push({
        ...interrupted,
        user_message_uuids: [promptUuid],
      });
      call.push(readFrame(steerId));
      call.push({
        type: "assistant",
        uuid: "steer-reply",
        message: {
          id: "msg-steer",
          model: "claude-opus-test",
          content: [{ type: "text", text: "Noted: Open Battle Master." }],
        },
        parent_tool_use_id: null,
      });
      await waitFor(() =>
        getSessionMessages(session.id).some(
          (message) => message.content === "Noted: Open Battle Master.",
        ),
      );
      expect(sessions.get(session.id)?.status).toBe("running");
      expect(inputClosed).toBe(false);

      call.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result_index: 1,
        user_message_uuid: steerId,
        user_message_uuids: [steerId],
      });
      // The terminal result settles the prompt; the CLI stays warm.
      await prompt;
      expect(inputClosed).toBe(false);
      call.finish();
      await inputCompletion;

      expect(sessions.get(session.id)?.status).toBe("idle");
      const transcript = getSessionMessages(session.id);
      expect(transcript.filter((message) => message.role === "user").map((m) => m.content)).toEqual(
        ["Write the plan", "the game is called Open Battle Master"],
      );
      expect(transcript.at(-1)?.content).toBe("Noted: Open Battle Master.");
      // The prompt keeps its own transcript uuid; the steer's is not it.
      expect(transcript[0]?.sdkUuid).toBe(promptUuid);
    });
  }

  test("keeps the turn running through a steer that arrives while a command runs", async () => {
    // A result for the prompt alone, then the steer's own turn: what the CLI
    // sends whenever a steer is not folded into the prompt's turn. The CLI also
    // tracks the foreground command as a task.
    const session = createSession("Steer mid-command");
    track(session.id);
    const prompt = sendPrompt(session.id, "Run the slow command");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    const first = await input.next();
    if (first.done) throw new Error("Held prompt closed before sending its user message");
    const promptUuid = first.value.uuid!;
    let inputClosed = false;
    const steerInput = input.next();

    call.push({
      type: "assistant",
      uuid: "command-call",
      message: {
        id: "msg-plan",
        model: "claude-haiku-test",
        content: [
          {
            type: "tool_use",
            id: "tool-fg",
            name: "Bash",
            input: { command: "python3 -c 'import time; time.sleep(25); print(1234)'" },
          },
        ],
      },
      parent_tool_use_id: null,
    });
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "task-fg",
      tool_use_id: "tool-fg",
      run_id: "run-fg",
      description: "Sleep then print 1234",
    });
    const steerId = "1f0c8a43-3c3e-4f1d-9d55-6a2a3b8c9e10";
    expect(
      await steerClaudeSession(
        session.id,
        "reply with PINEAPPLE too",
        steerId,
        String(session.latestTurnGeneration ?? ""),
      ),
    ).toBe("applied");
    const steered = await steerInput;
    expect(steered.done ? undefined : steered.value.uuid).toBe(steerId);
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
    });

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "task-fg",
      tool_use_id: "tool-fg",
      status: "completed",
      run_id: "run-fg",
      summary: "Sleep then print 1234",
    });
    call.push({
      type: "user",
      uuid: "command-result",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tool-fg", content: "1234" }],
      },
      tool_use_result: { stdout: "1234", stderr: "", interrupted: false },
      parent_tool_use_id: null,
    });
    call.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "",
      result_index: 0,
      terminal_reason: "aborted_tools",
      user_message_uuids: [promptUuid],
    });
    call.push(readFrame(steerId));
    call.push({
      type: "assistant",
      uuid: "steer-reply",
      message: {
        id: "msg-steer",
        model: "claude-haiku-test",
        content: [{ type: "text", text: "The command printed 1234. PINEAPPLE" }],
      },
      parent_tool_use_id: null,
    });
    await waitFor(() =>
      getSessionMessages(session.id).some(
        (message) => message.content === "The command printed 1234. PINEAPPLE",
      ),
    );
    expect(sessions.get(session.id)?.status).toBe("running");
    expect(inputClosed).toBe(false);

    call.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result_index: 1,
      user_message_uuid: steerId,
      user_message_uuids: [steerId],
    });
    // The terminal result settles the prompt; the CLI stays warm.
    await prompt;
    expect(inputClosed).toBe(false);
    call.finish();
    await inputCompletion;

    const settled = sessions.get(session.id);
    expect(settled?.status).toBe("idle");
    expect(settled?.backgroundTasks?.["task-fg"]?.status).toBe("completed");
    const transcript = getSessionMessages(session.id);
    expect(transcript.filter((message) => message.role === "user").map((m) => m.content)).toEqual([
      "Run the slow command",
      "reply with PINEAPPLE too",
    ]);
    expect(transcript.at(-1)?.content).toBe("The command printed 1234. PINEAPPLE");
  });
});
