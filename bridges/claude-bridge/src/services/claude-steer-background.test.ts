import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { HookInput, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeQueryControl, SessionState } from "../types/index.js";
import {
  forgetSteerSteps,
  noteSteerStepFrame,
  noteSteerStepHook,
  startSteerBackgrounding,
  stopSteerBackgrounding,
} from "./claude-steer-background.js";

let session: SessionState;
let asked: string[];
let answer: (id: string) => boolean | Promise<boolean>;
let control: ClaudeQueryControl;

beforeEach(() => {
  jest.useFakeTimers();
  session = { id: "session-steer-steps" } as unknown as SessionState;
  asked = [];
  answer = () => true;
  control = {
    backgroundTasks: async (id) => {
      asked.push(id!);
      return answer(id!);
    },
  };
});

afterEach(() => {
  forgetSteerSteps(session);
  jest.useRealTimers();
});

const frame = (value: Record<string, unknown>) =>
  noteSteerStepFrame(session, value as unknown as SDKMessage);
const response = (calls: Array<[id: string, name: string]>, id = "msg-1") =>
  frame({
    type: "assistant",
    message: {
      id,
      content: calls.map(([callId, name]) => ({ type: "tool_use", id: callId, name })),
    },
    parent_tool_use_id: null,
  });
const started = (id: string, name = "Bash", fields: Record<string, unknown> = {}) =>
  noteSteerStepHook(session, {
    hook_event_name: "PreToolUse",
    tool_use_id: id,
    tool_name: name,
    ...fields,
  } as unknown as HookInput);
const finished = (id: string) =>
  frame({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id }] },
    parent_tool_use_id: null,
  });
const streamEvent = (type: string, id?: string) =>
  frame({
    type: "stream_event",
    event: { type, ...(id ? { message: { id } } : {}) },
    parent_tool_use_id: null,
  });
/** Advance in small steps so each answer settles before the next attempt. */
async function pass(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) {
    jest.advanceTimersByTime(100);
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
  }
}

describe("moving a long command out of a waiting steer's way", () => {
  test("moves a command once it has run about three seconds, and asks once", async () => {
    response([["slow", "Bash"]]);
    started("slow");
    await pass(1_000);
    startSteerBackgrounding(session, control);
    await pass(1_500);
    expect(asked).toEqual([]);
    await pass(10_000);
    expect(asked).toEqual(["slow"]);
  });

  test("moves a command that was already long when the steer arrived at once", async () => {
    response([["slow", "Bash"]]);
    started("slow");
    await pass(20_000);
    startSteerBackgrounding(session, control);
    expect(asked).toEqual(["slow"]);
  });

  test("retries every second for a bounded time while the CLI answers no", async () => {
    answer = () => false;
    response([["slow", "Bash"]]);
    started("slow");
    startSteerBackgrounding(session, control);
    await pass(5_500);
    expect(asked.length).toBeGreaterThanOrEqual(2);
    await pass(60_000);
    expect(asked).toHaveLength(15);
  });

  test("tries again when the CLI registers a command that waited for approval", async () => {
    answer = () => false;
    response([["slow", "Bash"]]);
    started("slow");
    startSteerBackgrounding(session, control);
    await pass(60_000);
    expect(asked).toHaveLength(15);
    answer = () => true;
    frame({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "slow" });
    expect(asked).toHaveLength(16);
  });

  test("leaves a command whose result a later call of the response may need", async () => {
    response([
      ["build", "Bash"],
      ["use-build", "Bash"],
    ]);
    started("build");
    startSteerBackgrounding(session, control);
    await pass(30_000);
    expect(asked).toEqual([]);
    // The first ends by itself; the second then runs alone and may move.
    finished("build");
    started("use-build");
    await pass(5_000);
    expect(asked).toEqual(["use-build"]);
  });

  test("moves a command beside later calls that started without waiting for it", async () => {
    response([
      ["slow", "Bash"],
      ["read", "Read"],
    ]);
    started("slow");
    started("read", "Read");
    startSteerBackgrounding(session, control);
    await pass(5_000);
    expect(asked).toEqual(["slow"]);
  });

  test("waits for a response still arriving, whose later calls are unknown", async () => {
    streamEvent("message_start", "msg-1");
    response([["slow", "Bash"]]);
    started("slow");
    startSteerBackgrounding(session, control);
    await pass(10_000);
    expect(asked).toEqual([]);
    streamEvent("message_stop");
    expect(asked).toEqual(["slow"]);
  });

  test("keeps a start whose hook outran the response's frames", async () => {
    response([["old", "Bash"]], "msg-0");
    finished("old");
    started("slow");
    streamEvent("message_start", "msg-1");
    response([["slow", "Bash"]]);
    streamEvent("message_stop");
    startSteerBackgrounding(session, control);
    await pass(5_000);
    expect(asked).toEqual(["slow"]);
  });

  test("a refusal leaves the command alone and raises nothing", async () => {
    answer = () => Promise.reject(new Error("Background tasks are disabled in this session."));
    response([["slow", "Bash"]]);
    started("slow");
    startSteerBackgrounding(session, control);
    await pass(30_000);
    expect(asked).toEqual(["slow"]);
    // Registering the command changes nothing: the CLI rejects a request it
    // will never grant, and answers `false` to one it cannot grant yet.
    frame({ type: "system", subtype: "task_started", task_id: "t1", tool_use_id: "slow" });
    await pass(30_000);
    expect(asked).toEqual(["slow"]);
  });

  test("a control that throws at once is a refusal too", async () => {
    control.backgroundTasks = () => {
      asked.push("threw");
      throw new Error("Query closed");
    };
    response([["slow", "Bash"]]);
    started("slow");
    startSteerBackgrounding(session, control);
    await pass(10_000);
    expect(asked).toEqual(["threw"]);
  });

  test("never waits for an answer, and does not ask again while one is due", async () => {
    answer = () => new Promise<boolean>(() => {});
    response([["slow", "Bash"]]);
    started("slow");
    startSteerBackgrounding(session, control);
    await pass(30_000);
    expect(asked).toEqual(["slow"]);
  });

  test("ignores other tools and a subagent's own commands", async () => {
    response([["task", "Task"]]);
    started("task", "Task");
    started("nested", "Bash", { agent_id: "agent-1" });
    frame({
      type: "assistant",
      message: { id: "msg-nested", content: [{ type: "tool_use", id: "nested", name: "Bash" }] },
      parent_tool_use_id: "task",
    });
    startSteerBackgrounding(session, control);
    await pass(10_000);
    expect(asked).toEqual([]);
  });

  test("stops when no steer waits any more", async () => {
    response([["slow", "Bash"]]);
    started("slow");
    startSteerBackgrounding(session, control);
    stopSteerBackgrounding(session);
    await pass(10_000);
    expect(asked).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });
});
