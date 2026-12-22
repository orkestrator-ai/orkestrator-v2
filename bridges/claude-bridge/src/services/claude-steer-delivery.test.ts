import { afterEach, describe, expect, test } from "bun:test";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  abortSession,
  createSession,
  getSessionMessages,
  nextQueryCall,
  queryControlOverrides,
  readSessionPreferences,
  sendPrompt,
  track,
  waitFor,
} from "./session-manager-test-harness.js";
import { claudeProjectsDir } from "./claude-home.js";
import { currentWorkingDirectory } from "./session-manager-core.js";
import {
  claudeSteerInterrupted,
  gracefulInterruptClaudeSession,
  readClaudeSteerDispatch,
  readClaudeSteerReading,
  sessions,
  setClaudeSteerTestHooks,
  steerClaudeSession,
} from "./session-manager.js";
import { steerJournalMapFromPreferences } from "./session-preferences.js";

afterEach(() => {
  setClaudeSteerTestHooks();
});

const STEER = "7d5c79f1-a6bd-4b8e-8e94-7b291d9eaf48";

async function startTurn(title: string) {
  const session = createSession(title);
  track(session.id);
  const prompt = sendPrompt(session.id, "Run the tests");
  const call = await nextQueryCall();
  const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
  const first = await input.next();
  if (first.done) throw new Error("Held input closed before the prompt");
  const promptUuid = first.value.uuid!;
  const sdkSessionId = crypto.randomUUID();
  call.push({
    type: "system",
    subtype: "init",
    session_id: sdkSessionId,
    capabilities: ["msg_lifecycle_v1", "interrupt_cancel_queued_v1"],
    mcp_servers: [],
    plugins: [],
  });
  await waitFor(() => session.sdkSessionId === sdkSessionId);
  const steer = (options?: { interrupt?: boolean; relayed?: boolean }) =>
    steerClaudeSession(
      session.id,
      "use bun instead",
      STEER,
      String(session.latestTurnGeneration),
      options,
    );
  const lifecycle = (state: string, uuid = STEER) =>
    call.push({ type: "command_lifecycle", command_uuid: uuid, state });
  const reply = (id: string, text: string) =>
    call.push({
      type: "assistant",
      message: { id, model: "claude-opus-test", content: [{ type: "text", text }] },
      parent_tool_use_id: null,
    });
  const result = (uuids: string[], fields: Record<string, unknown> = {}) =>
    call.push({ type: "result", subtype: "success", user_message_uuids: uuids, ...fields });
  return {
    session,
    prompt,
    call,
    input,
    promptUuid,
    sdkSessionId,
    steer,
    lifecycle,
    reply,
    result,
  };
}

const record = (value: unknown) => `${JSON.stringify(value)}\n`;

async function writeRollout(sdkSessionId: string, content: unknown[] | string): Promise<void> {
  const project = join(
    claudeProjectsDir(),
    currentWorkingDirectory().replace(/[^a-zA-Z0-9]/g, "-"),
  );
  await mkdir(project, { recursive: true });
  await writeFile(
    join(project, `${sdkSessionId}.jsonl`),
    typeof content === "string" ? content : content.map(record).join(""),
  );
}

const userTexts = (sessionId: string) =>
  getSessionMessages(sessionId)
    .filter((message) => message.role === "user")
    .map((message) => message.content);

describe("a steer waits for Claude's current step", () => {
  test("is sent behind the step, and joins the transcript when Claude reads it", async () => {
    const turn = await startTurn("Waits");
    expect(await turn.steer()).toBe("applied");
    const delivered = await turn.input.next();
    expect(delivered.value).toMatchObject({ uuid: STEER, priority: "next" });
    turn.lifecycle("queued");
    turn.reply("msg-1", "still on the current step");
    await waitFor(() => turn.session.messages.some((m) => m.content.startsWith("still on")));
    expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe("waiting");
    expect(userTexts(turn.session.id)).toEqual(["Run the tests"]);

    turn.lifecycle("started");
    turn.reply("msg-2", "switching to bun");
    // Folded into the prompt's turn: one result names both.
    turn.result([turn.promptUuid, STEER]);
    await turn.prompt;
    expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe("read");
    expect(getSessionMessages(turn.session.id).map((message) => message.content)).toEqual([
      "Run the tests",
      "still on the current step",
      "use bun instead",
      "switching to bun",
    ]);
    turn.call.finish();
  });

  test("moves a long command to the background for it, off the frame path", async () => {
    const asked: string[] = [];
    // Never answers: frames must keep being handled all the same.
    queryControlOverrides.backgroundTasks = (id: string) => {
      asked.push(id);
      return new Promise<boolean>(() => {});
    };
    const turn = await startTurn("Long command");
    turn.call.push({
      type: "assistant",
      message: {
        id: "msg-1",
        model: "claude-opus-test",
        content: [{ type: "tool_use", id: "slow", name: "Bash", input: { command: "sleep 60" } }],
      },
      parent_tool_use_id: null,
    });
    await waitFor(() => turn.session.messages.length > 1);
    const { hooks } = turn.call.options as {
      hooks: { PreToolUse: Array<{ matcher?: string; hooks: Array<(input: unknown) => unknown> }> };
    };
    const startedAt = Date.now;
    try {
      const now = startedAt();
      Date.now = () => now - 10_000;
      for (const group of hooks.PreToolUse.filter((entry) => !entry.matcher)) {
        for (const hook of group.hooks) {
          await hook({
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_use_id: "slow",
            tool_input: { command: "sleep 60" },
          });
        }
      }
    } finally {
      Date.now = startedAt;
    }
    expect(await turn.steer()).toBe("applied");
    expect(asked).toEqual(["slow"]);
    turn.call.push({
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "slow", content: "done" }],
      },
      parent_tool_use_id: null,
    });
    turn.lifecycle("started");
    turn.result([turn.promptUuid, STEER]);
    await turn.prompt;
    turn.call.finish();
  });

  test("a retry that races the first send never writes a second copy", async () => {
    const turn = await startTurn("Race");
    const [first, second] = await Promise.all([turn.steer(), turn.steer()]);
    expect(first).toBe("applied");
    expect(second).toBe("unknown");
    expect(await turn.steer()).toBe("applied");
    turn.result([turn.promptUuid, STEER]);
    await turn.prompt;
    turn.call.finish();
    const delivered: unknown[] = [];
    for (let next = await turn.input.next(); !next.done; next = await turn.input.next()) {
      delivered.push(next.value.uuid);
    }
    expect(delivered).toEqual([STEER]);
  });

  test("a steer Claude did not get to runs as the same turn's next input", async () => {
    const turn = await startTurn("Last response");
    await turn.steer();
    // The model was on its last response, so its result names only the prompt.
    turn.result([turn.promptUuid], { queued_turn_count: 0 });
    turn.lifecycle("started");
    turn.reply("msg-2", "bun it is");
    await waitFor(() => turn.session.messages.some((m) => m.content === "bun it is"));
    expect(turn.session.status).toBe("running");
    turn.result([STEER]);
    await turn.prompt;
    expect(userTexts(turn.session.id)).toEqual(["Run the tests", "use bun instead"]);
    turn.call.finish();
  });
});

// The CLI names relayed text in no result (`claude-steer-priority.json`).
describe("a relayed steer", () => {
  test("read inside the turn does not keep it open", async () => {
    const turn = await startTurn("Relayed, folded");
    expect(await turn.steer({ relayed: true })).toBe("applied");
    await turn.input.next();
    turn.lifecycle("queued");
    turn.lifecycle("started");
    turn.lifecycle("completed");
    turn.reply("msg-1", "noted");
    turn.result([turn.promptUuid]);
    await turn.prompt;
    expect(turn.session.status).toBe("idle");
    expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe("read");
    turn.call.finish();
  });

  test("not read yet holds the turn open for the result that follows it", async () => {
    const turn = await startTurn("Relayed, own turn");
    expect(await turn.steer({ relayed: true })).toBe("applied");
    await turn.input.next();
    turn.lifecycle("queued");
    turn.reply("msg-1", "last response");
    turn.result([turn.promptUuid]);
    turn.lifecycle("started");
    turn.reply("msg-2", "reply to the mail");
    await waitFor(() => turn.session.messages.some((m) => m.content === "reply to the mail"));
    expect(turn.session.status).toBe("running");
    turn.result([]);
    await turn.prompt;
    expect(turn.session.status).toBe("idle");
    turn.call.finish();
  });
});

describe("a steer the turn never read", () => {
  test("a stop withdraws it, ends the turn and reports it unread", async () => {
    const interrupts: unknown[] = [];
    const turn = await startTurn("Stopped");
    Object.assign(turn.session.queryControl!, {
      interrupt: async (options: unknown) => {
        interrupts.push(options);
        return { still_queued: [], cancelled: [STEER] };
      },
    });
    await turn.steer();
    await gracefulInterruptClaudeSession(turn.session.id);
    expect(interrupts).toEqual([{ cancelQueued: true }]);
    turn.lifecycle("cancelled");
    turn.result([turn.promptUuid], {
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_tools",
    });
    await turn.prompt;
    expect(turn.session.status).toBe("idle");
    expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe("unread");
    expect(userTexts(turn.session.id)).toEqual(["Run the tests"]);
    // Asking for the same request again never delivers it.
    expect(await turn.steer()).toBe("idle");
    turn.call.finish();
  });

  test("steered again into a later turn, it is sent under an id the CLI has not cancelled", async () => {
    const turn = await startTurn("Offered again");
    const firstRun = String(turn.session.latestTurnGeneration);
    await turn.steer();
    await turn.input.next();
    turn.lifecycle("cancelled");
    await waitFor(() => !turn.session.waitingSteers?.size);
    // The turn that follows, in the same process.
    turn.session.latestTurnGeneration = (turn.session.latestTurnGeneration ?? 0) + 1;
    const laterRun = String(turn.session.latestTurnGeneration);
    // The first attempt's fate is not an answer about the second.
    expect(await readClaudeSteerReading(turn.session.id, STEER, laterRun)).toBe("unknown");
    expect(readClaudeSteerDispatch(turn.session.id, STEER, laterRun)).toBe("unknown");
    expect(await turn.steer()).toBe("applied");
    const again = (await turn.input.next()).value!;
    expect(again.uuid).not.toBe(STEER);
    expect(await readClaudeSteerReading(turn.session.id, STEER, laterRun)).toBe("waiting");
    expect(await readClaudeSteerReading(turn.session.id, STEER, firstRun)).toBe("unknown");
    turn.lifecycle("started", again.uuid);
    await waitFor(() => !turn.session.waitingSteers?.size);
    expect(await readClaudeSteerReading(turn.session.id, STEER, laterRun)).toBe("read");
    expect(turn.session.messages.filter((message) => message.id === `steer:${STEER}`)).toHaveLength(
      1,
    );
    // The reading is saved in the background; the uuid was saved before the send.
    const stored = await readSessionPreferences(turn.sdkSessionId);
    expect(steerJournalMapFromPreferences(stored?.steerJournal)?.get(STEER)).toMatchObject({
      inputUuid: again.uuid,
    });
    turn.session.latestTurnGeneration = Number(firstRun);
    turn.result([turn.promptUuid, again.uuid!]);
    await turn.prompt;
    turn.call.finish();
  });

  test("a stop with nothing waiting, or a CLI that cannot withdraw, asks for a plain stop", async () => {
    const interrupts: unknown[] = [];
    const turn = await startTurn("Plain stop");
    Object.assign(turn.session.queryControl!, {
      interrupt: async (options: unknown) => {
        interrupts.push(options);
        return { still_queued: [] };
      },
    });
    await gracefulInterruptClaudeSession(turn.session.id);
    await turn.steer();
    turn.session.sdkCapabilities = ["msg_lifecycle_v1"];
    await gracefulInterruptClaudeSession(turn.session.id);
    expect(interrupts).toEqual([undefined, undefined]);
    turn.result([turn.promptUuid, STEER]);
    await turn.prompt;
    turn.call.finish();
  });

  const queueLine = { type: "queue-operation", operation: "remove", commandUuid: STEER };
  for (const [name, lines, reading, texts] of [
    ["unread when its rollout never got it", [queueLine], "unread", ["Run the tests"]],
    [
      "read when it was folded into the conversation",
      [{ type: "attachment", attachment: { type: "queued_command", source_uuid: STEER } }],
      "read",
      ["Run the tests", "use bun instead"],
    ],
    [
      "read when it ran as its own turn",
      [{ type: "user", uuid: STEER }],
      "read",
      ["Run the tests", "use bun instead"],
    ],
    ["unknown when there is no rollout to read", undefined, "unknown", ["Run the tests"]],
  ] as const) {
    test(`a killed process leaves it ${name}`, async () => {
      const turn = await startTurn("Killed");
      await writeRollout(turn.sdkSessionId, []);
      await turn.steer();
      if (lines) await writeRollout(turn.sdkSessionId, [...lines]);
      else turn.session.sdkSessionId = crypto.randomUUID();
      expect(abortSession(turn.session.id)).toBe(true);
      await turn.prompt;
      turn.call.finish();
      await waitFor(() => !turn.session.waitingSteers?.size);
      expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe(reading);
      expect(userTexts(turn.session.id)).toEqual([...texts]);
    });
  }

  for (const [name, before, after, reading] of [
    // The cut can take the uuid with it, so nothing says whose record it was.
    [
      "unknown when the last record is cut short",
      "",
      `${record(queueLine)}{"type":"user","mess`,
      "unknown",
    ],
    [
      "unknown when an earlier process's record is cut short",
      "",
      `{"type":"us${record(queueLine)}`,
      "unknown",
    ],
    [
      "read when it is found beside a record cut short",
      "",
      `${record({ type: "user", uuid: STEER })}{"type":"assis`,
      "read",
    ],
    // Begun before the steer was handed over, so it cannot be the steer's.
    [
      "unread when a record was half written at the hand-over",
      '{"type":"us',
      `{"type":"user"}\n${record(queueLine)}`,
      "unread",
    ],
  ] as const) {
    test(`a killed process leaves it ${name}`, async () => {
      const turn = await startTurn("Killed mid-write");
      await writeRollout(turn.sdkSessionId, before);
      await turn.steer();
      await writeRollout(turn.sdkSessionId, after);
      expect(abortSession(turn.session.id)).toBe(true);
      await turn.prompt;
      turn.call.finish();
      await waitFor(() => !turn.session.waitingSteers?.size);
      expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe(reading);
    });
  }

  test("withdrawn before its sender is answered, it is not reported as delivered", async () => {
    const turn = await startTurn("Withdrawn while saving");
    setClaudeSteerTestHooks({
      beforePersistDispatched: async () => {
        turn.lifecycle("cancelled");
        await waitFor(() => !turn.session.waitingSteers?.size);
      },
    });
    expect(await turn.steer()).toBe("idle");
    expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe("unread");
    turn.result([turn.promptUuid]);
    await turn.prompt;
    turn.call.finish();
  });

  test("after a bridge restart only the rollout can say it was read", async () => {
    const turn = await startTurn("Restarted");
    await writeRollout(turn.sdkSessionId, []);
    await turn.steer();
    // What a new bridge process knows: the preferences file and the rollout.
    const stored = await readSessionPreferences(turn.sdkSessionId);
    const restarted = {
      ...turn.session,
      waitingSteers: undefined,
      steerJournal: steerJournalMapFromPreferences(stored?.steerJournal),
    };
    sessions.set(turn.session.id, restarted);
    expect(readClaudeSteerDispatch(turn.session.id, STEER)).toBe("dispatched");
    expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe("unknown");
    // A retry must not report a delivery nothing proves.
    expect(await turn.steer()).toBe("unknown");
    await writeRollout(turn.sdkSessionId, [{ type: "user", uuid: STEER }]);
    expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe("read");
    expect(await turn.steer()).toBe("applied");
    sessions.set(turn.session.id, turn.session);
    abortSession(turn.session.id);
    await turn.prompt;
    turn.call.finish();
  });
});

describe("Interrupt and send", () => {
  test("stops the step first, then the message is what Claude reads next", async () => {
    const order: string[] = [];
    const turn = await startTurn("Interrupt");
    const control = turn.session.queryControl!;
    const push = control.pushInput!;
    Object.assign(control, {
      interrupt: async () => {
        order.push("interrupt");
        // The stopped step's result can arrive before the message is written.
        turn.result([turn.promptUuid], {
          subtype: "error_during_execution",
          is_error: true,
          terminal_reason: "aborted_tools",
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { still_queued: [] };
      },
      pushInput: (message: SDKUserMessage) => {
        order.push("message");
        return push(message);
      },
    });
    expect(await turn.steer({ interrupt: true })).toBe("applied");
    expect(order).toEqual(["interrupt", "message"]);
    expect(turn.session.status).toBe("running");
    // The user sent a message; they did not ask for the turn to stop.
    expect(turn.session.interruptRequestedGeneration).toBeUndefined();
    turn.lifecycle("started");
    turn.reply("msg-2", "stopping that, using bun");
    turn.result([STEER]);
    await turn.prompt;
    expect(turn.session.status).toBe("idle");
    expect(turn.session.error).toBeUndefined();
    expect(getSessionMessages(turn.session.id).map((message) => message.content)).toEqual([
      "Run the tests",
      "use bun instead",
      "stopping that, using bun",
    ]);
    turn.call.finish();
  });

  test("a failed interrupt still sends the message, which then waits", async () => {
    const turn = await startTurn("Interrupt refused");
    Object.assign(turn.session.queryControl!, {
      interrupt: async () => {
        throw new Error("refused");
      },
    });
    expect(await turn.steer({ interrupt: true })).toBe("applied");
    expect(await readClaudeSteerReading(turn.session.id, STEER)).toBe("waiting");
    // The sender is not told that the step was stopped.
    expect(claudeSteerInterrupted(turn.session.id, STEER)).toBe(false);
    turn.result([turn.promptUuid, STEER]);
    await turn.prompt;
    turn.call.finish();
  });

  // Recorded as "earlier next withdrawn, interrupt, then next".
  test("goes ahead of a steer that is still waiting, which is withdrawn", async () => {
    const order: string[] = [];
    const turn = await startTurn("Urgent first");
    const earlier = crypto.randomUUID();
    const run = String(turn.session.latestTurnGeneration);
    expect(await steerClaudeSession(turn.session.id, "rename it", earlier, run)).toBe("applied");
    expect((await turn.input.next()).value!.uuid).toBe(earlier);
    const control = turn.session.queryControl!;
    const push = control.pushInput!;
    Object.assign(control, {
      cancelAsyncMessage: async (uuid: string) => {
        order.push(`withdraw ${uuid === earlier ? "earlier" : "other"}`);
        turn.lifecycle("cancelled", uuid);
        return true;
      },
      interrupt: async (options: unknown) => {
        // Not `cancelQueued`, which also drops a finished command's report.
        order.push(`interrupt ${JSON.stringify(options)}`);
        return { still_queued: [] };
      },
      pushInput: (message: SDKUserMessage) => {
        order.push("message");
        return push(message);
      },
    });
    expect(await turn.steer({ interrupt: true })).toBe("applied");
    expect(order).toEqual(["withdraw earlier", "interrupt undefined", "message"]);
    expect(claudeSteerInterrupted(turn.session.id, STEER)).toBe(true);
    turn.result([turn.promptUuid], {
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_tools",
    });
    await waitFor(() => turn.session.waitingSteers?.has(earlier) !== true);
    expect(await readClaudeSteerReading(turn.session.id, earlier)).toBe("unread");
    turn.lifecycle("started");
    turn.result([STEER]);
    await turn.prompt;
    expect(turn.session.error).toBeUndefined();
    expect(userTexts(turn.session.id)).toEqual(["Run the tests", "use bun instead"]);
    turn.call.finish();
  });

  test("never touches the turn that replaced the one it was for", async () => {
    const turn = await startTurn("Replaced");
    let interrupts = 0;
    let pushes = 0;
    const control = turn.session.queryControl!;
    const push = control.pushInput!;
    Object.assign(control, {
      interrupt: async () => {
        interrupts += 1;
        return { still_queued: [] };
      },
      pushInput: (message: SDKUserMessage) => {
        pushes += 1;
        return push(message);
      },
    });
    const run = turn.session.latestTurnGeneration!;
    setClaudeSteerTestHooks({
      // The turn ends and the next one starts while the journal is written.
      afterPersistPrepared: async () => {
        turn.session.latestTurnGeneration = run + 1;
      },
    });
    expect(await turn.steer({ interrupt: true })).toBe("idle");
    expect(readClaudeSteerDispatch(turn.session.id, STEER)).toBe("absent");
    turn.session.latestTurnGeneration = run;
    const plain = crypto.randomUUID();
    expect(await steerClaudeSession(turn.session.id, "again", plain, String(run))).toBe("idle");
    turn.session.latestTurnGeneration = run;
    setClaudeSteerTestHooks();
    expect({ interrupts, pushes }).toEqual({ interrupts: 0, pushes: 0 });

    // Replaced while the interrupt is answered: the message is not handed over.
    const late = crypto.randomUUID();
    Object.assign(control, {
      interrupt: async () => {
        turn.session.latestTurnGeneration = run + 1;
        return { still_queued: [] };
      },
    });
    expect(
      await steerClaudeSession(turn.session.id, "late", late, String(run), { interrupt: true }),
    ).toBe("idle");
    expect(readClaudeSteerDispatch(turn.session.id, late)).toBe("absent");
    expect(pushes).toBe(0);
    turn.session.latestTurnGeneration = run;
    abortSession(turn.session.id);
    await turn.prompt;
    turn.call.finish();
  });

  // Recorded as "continuation, interrupt, then next": the stopped continuation
  // names no input, so only the interrupt says whose result it is.
  test("stops a background continuation without failing the turn", async () => {
    const turn = await startTurn("Continuation");
    Object.assign(turn.session.queryControl!, {
      interrupt: async () => ({ still_queued: [] }),
    });
    turn.call.push({
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      tool_use_id: "tool-1",
      description: "build",
      task_type: "local_bash",
    });
    turn.reply("msg-1", "building in the background");
    turn.result([turn.promptUuid]);
    await waitFor(() => turn.session.status === "idle");
    turn.call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "task-1",
      tool_use_id: "tool-1",
      status: "completed",
      summary: "built",
    });
    turn.reply("msg-2", "the build is done, testing");
    await waitFor(() => turn.session.status === "running");

    expect(await turn.steer({ interrupt: true })).toBe("applied");
    turn.result([], {
      subtype: "error_during_execution",
      is_error: true,
      terminal_reason: "aborted_tools",
    });
    turn.lifecycle("started");
    turn.reply("msg-3", "using bun");
    await waitFor(() => turn.session.messages.some((m) => m.content === "using bun"));
    expect(turn.session.status).toBe("running");
    turn.result([STEER]);
    await turn.prompt;
    await waitFor(() => turn.session.status === "idle");
    expect(turn.session.error).toBeUndefined();
    expect(userTexts(turn.session.id)).toEqual(["Run the tests", "use bun instead"]);
    turn.call.finish();
  });
});
