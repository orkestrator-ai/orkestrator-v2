/**
 * `POST /sessions/activity` against the real session manager (SDK mocked by
 * the shared harness), compared with `GET /session/:id/activity` answer for
 * answer. The harness must be imported first: it installs its module mocks
 * before the session manager is evaluated.
 */
import {
  createSession,
  getSession,
  materializePersistedSession,
  mockSdkGetSessionInfo,
  mockSdkGetSessionMessages,
  nextQueryCall,
  peekSession,
  sdkSessionInfo,
  sendPrompt,
  track,
  waitFor,
} from "../services/session-manager-test-harness.js";
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import session from "./session.js";
import { sessionActivityBatch } from "./session-activity.js";
import { eventEmitter } from "../services/event-emitter.js";
import { claudeChangeEvidence } from "../services/change-evidence.js";
import { createPromptStreamState } from "../services/session-manager-prompt-stream.js";

const app = new Hono();
app.route("/session", session);
app.route("/", sessionActivityBatch);

let sequence = 0;
/** A rollout id no other test in this file has probed. */
function freshSdkId(): string {
  sequence += 1;
  return `eeeeeeee-ffff-4aaa-8bbb-${sequence.toString(16).padStart(12, "0")}`;
}

async function batch(sessionIds: string[]): Promise<Record<string, unknown>> {
  const response = await app.request("/sessions/activity", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: 1, sessionIds }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    version: number;
    observations: Record<string, unknown>;
  };
  expect(body.version).toBe(1);
  expect(Object.keys(body.observations).sort()).toEqual([...sessionIds].sort());
  return Object.fromEntries(
    Object.entries(body.observations).map(([id, observation]) => [
      id,
      withoutSpoolPosition(observation),
    ]),
  );
}

async function single(sessionId: string): Promise<unknown> {
  const response = await app.request(`/session/${encodeURIComponent(sessionId)}/activity`);
  expect(response.status).toBe(200);
  return withoutSpoolPosition(await response.json());
}

/**
 * Every answer carries this process's change-evidence spool position (2033).
 * Checked here once per answer, then removed so the activity assertions below
 * compare only what each test is about.
 */
function withoutSpoolPosition(observation: unknown): unknown {
  const { changeEvidence, contextGeneration, ...rest } = observation as Record<string, unknown>;
  if ((rest as { activity?: unknown }).activity !== "unavailable") {
    expect(changeEvidence).toEqual(claudeChangeEvidence().spool.position());
  }
  // A resident session's context generation (2032), checked in its own
  // describe below; a session this process does not hold reports none.
  if (contextGeneration !== undefined) expect(typeof contextGeneration).toBe("string");
  return rest;
}

describe("POST /sessions/activity", () => {
  test("answers each session exactly as the single route does", async () => {
    const idle = createSession("idle");
    track(idle.id);
    const background = createSession("background");
    track(background.id);
    background.backgroundTasks = { "task-1": { id: "task-1", status: "running" } };

    const observations = await batch([idle.id, background.id, "not-a-session-id"]);
    expect(observations).toEqual({
      [idle.id]: {
        activity: "idle",
        readyForInput: true,
        completionPending: false,
        contentRevision: expect.any(String),
      },
      // Background work keeps the environment working while input is ready.
      [background.id]: {
        activity: "working",
        readyForInput: true,
        completionPending: true,
        contentRevision: expect.any(String),
      },
      "not-a-session-id": { activity: "missing" },
    });
    for (const id of [idle.id, background.id, "not-a-session-id"]) {
      expect(observations[id]).toEqual(await single(id));
    }
  });

  test("distinguishes detached local shells from tasks that owe a root response", async () => {
    for (const taskType of ["local_bash", "local_agent"]) {
      const state = createSession(taskType);
      track(state.id);
      const promptPromise = sendPrompt(state.id, "start background work");
      const call = await nextQueryCall();
      try {
        call.push({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "task-1", task_type: taskType, description: "Background work" }],
        });
        call.push({ type: "result", subtype: "success" });
        await waitFor(() => state.status === "idle");
        const readAt = state.lastAccessedAt;
        for (let poll = 0; poll < 3; poll += 1) {
          expect(await single(state.id)).toEqual({
            activity: "working",
            readyForInput: true,
            completionPending: taskType !== "local_bash",
            contentRevision: expect.any(String),
          });
          expect((await batch([state.id]))[state.id]).toEqual(await single(state.id));
        }
        expect(state.lastAccessedAt).toBe(readAt);
      } finally {
        call.finish();
        await promptPromise;
      }
    }
  });

  test("withholds readiness for a running turn, as the single route does", async () => {
    const state = createSession("running");
    track(state.id);
    const promptPromise = sendPrompt(state.id, "go");
    const call = await nextQueryCall();
    try {
      const observations = await batch([state.id]);
      expect(observations[state.id]).toEqual({
        activity: "working",
        contentRevision: expect.any(String),
      });
      expect(observations[state.id]).toEqual(await single(state.id));
    } finally {
      call.finish();
      await promptPromise;
    }
  });

  test("proves missing only from the existence probe; a failed probe stays idle", async () => {
    const gone = `session-${freshSdkId()}`;
    const unreadable = `session-${freshSdkId()}`;
    const onDisk = `session-${freshSdkId()}`;
    const onDiskInfo = sdkSessionInfo({ sessionId: onDisk.slice("session-".length) });
    mockSdkGetSessionInfo.mockImplementation(async (sdkSessionId: string) => {
      if (`session-${sdkSessionId}` === unreadable) throw new Error("claude home unreadable");
      if (`session-${sdkSessionId}` === onDisk) return onDiskInfo;
      return undefined;
    });

    expect(await batch([gone, unreadable, onDisk])).toEqual({
      [gone]: { activity: "missing" },
      // An error is not evidence of deletion: answering `missing` here would
      // have the backend drop the user's session mapping.
      [unreadable]: { activity: "idle", contentRevision: expect.any(String) },
      [onDisk]: { activity: "idle", contentRevision: expect.any(String) },
    });
    // Answering must not have made the on-disk session resident.
    expect(peekSession(onDisk)).toBeUndefined();
  });

  test("does not touch, materialize or hydrate any session", async () => {
    mockSdkGetSessionMessages.mockClear();
    const state = await materializePersistedSession({ sessionId: freshSdkId() });
    const readAt = Date.now() - 60_000;
    state.lastAccessedAt = readAt;
    const notResident = `session-${freshSdkId()}`;
    mockSdkGetSessionInfo.mockImplementation(async () =>
      sdkSessionInfo({ sessionId: notResident.slice("session-".length) }),
    );

    await batch([state.id, notResident]);

    expect(state.lastAccessedAt).toBe(readAt);
    expect(state.persistedMessagesLoaded).toBe(false);
    expect(mockSdkGetSessionMessages).not.toHaveBeenCalled();
    expect(peekSession(notResident)).toBeUndefined();
    // The contrast: `getSession` is the touching read the sweep must avoid.
    getSession(state.id);
    expect(state.lastAccessedAt).toBeGreaterThan(readAt);
  });

  test("moves the content revision for transcript and background-task changes only", async () => {
    const state = createSession("content-revision");
    track(state.id);
    const revision = async () =>
      ((await single(state.id)) as { contentRevision?: string }).contentRevision;
    const first = await revision();
    expect(typeof first).toBe("string");
    // Reading changes nothing and touches nothing.
    const readAt = state.lastAccessedAt;
    expect(await revision()).toBe(first);
    expect(state.lastAccessedAt).toBe(readAt);

    // A background task reports progress: the view changed, activity did not.
    const { emitBackgroundTaskSnapshot } = await import("../services/session-manager.js");
    state.backgroundTasks = { "task-1": { id: "task-1", status: "completed" } };
    emitBackgroundTaskSnapshot(state);
    const afterTask = await revision();
    expect(afterTask).not.toBe(first);

    // A transcript change moves it too.
    const { markTranscriptChanged } = await import("../services/transcript-revision.js");
    markTranscriptChanged(state);
    const afterTranscript = await revision();
    expect(afterTranscript).not.toBe(afterTask);
    expect((await batch([state.id]))[state.id]).toEqual(await single(state.id));
  });

  test("a stream flush that changes nothing leaves the message and transcript revisions", async () => {
    const state = createSession("no-op-flush");
    track(state.id);
    const stream = createPromptStreamState(state, state.id, {
      flushIntervalMs: 60_000,
      maxBlockIndex: 100,
    });
    try {
      const revision = async () =>
        ((await single(state.id)) as { contentRevision?: string }).contentRevision;
      // A finished tool beside the streaming text: it must not count as a
      // change on every flush either.
      stream.toolTracker.addTool("tool-1", {
        type: "tool-invocation",
        toolName: "Read",
        toolUseId: "tool-1",
        toolState: "pending",
      });
      stream.applyAssistantRecord({
        apiMessageId: "msg_a",
        isRoot: true,
        contentBlockCount: 1,
        orderedParts: [{ type: "tool-ref", value: "tool-1", blockOffset: 0 }],
        receivedAt: "2026-11-03T09:00:00.000Z",
      });
      stream.toolTracker.updateToolResult("tool-1", { state: "success", output: "contents" });
      stream.refreshToolRows(["tool-1"]);
      const event = (inner: object) => ({ type: "stream_event", event: inner });
      stream.applyPartialAssistantMessage(
        event({ type: "message_start", message: { id: "msg_a", model: "claude-opus-4-1" } }),
      );
      stream.applyPartialAssistantMessage(
        event({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }),
      );
      const textDelta = (text: string) =>
        stream.applyPartialAssistantMessage(
          event({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text } }),
        );
      textDelta("hello");
      stream.flushStreamedAssistantMessage();
      const message = state.messages.find((candidate) => candidate.id === "msg_a")!;
      const messageRevision = message.revision;
      const contentRevision = await revision();
      expect(typeof contentRevision).toBe("string");

      // An empty delta schedules a flush that has nothing to publish.
      textDelta("");
      stream.flushStreamedAssistantMessage();
      // A late result for a tool on no other row rebuilds the current row too.
      stream.refreshToolRows(["tool-1"]);
      expect(message.revision).toBe(messageRevision);
      expect(await revision()).toBe(contentRevision);

      // A real change still advances both.
      textDelta(" world");
      stream.flushStreamedAssistantMessage();
      expect(message.content).toBe("hello world");
      expect(message.revision).toBe((messageRevision ?? 0) + 1);
      expect(await revision()).not.toBe(contentRevision);
    } finally {
      stream.clearFlushTimer();
    }
  });

  test("an SDK UUID-only record advances contentRevision without publishing a frame", async () => {
    const state = createSession("sdk-uuid-only");
    track(state.id);
    const stream = createPromptStreamState(state, state.id, {
      flushIntervalMs: 60_000,
      maxBlockIndex: 100,
    });
    const frames: string[] = [];
    const unsubscribe = eventEmitter.subscribe((event) => {
      if (event.sessionId === state.id) frames.push(event.type);
    });
    try {
      const revision = async () =>
        ((await single(state.id)) as { contentRevision?: string }).contentRevision;
      const event = (inner: object) => ({ type: "stream_event", event: inner });
      stream.applyPartialAssistantMessage(
        event({ type: "message_start", message: { id: "msg_a", model: "claude-opus-4-1" } }),
      );
      stream.applyPartialAssistantMessage(
        event({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "hello" },
        }),
      );
      stream.flushStreamedAssistantMessage();
      const message = state.messages.find((candidate) => candidate.id === "msg_a")!;
      const parts = structuredClone(message.parts);
      const modelId = message.modelId;
      const messageRevision = message.revision;
      const before = await revision();
      expect(typeof before).toBe("string");
      expect(message.sdkUuid).toBeUndefined();
      expect(frames).toEqual(["message.updated"]);
      frames.length = 0;

      // Finalizing the same text adds only the SDK's rewind identifier.
      stream.applyAssistantRecord({
        apiMessageId: "msg_a",
        uuid: "sdk-final-uuid",
        isRoot: true,
        contentBlockCount: 1,
        orderedParts: [{ type: "text", value: "hello", blockOffset: 0 }],
      });
      expect(message.sdkUuid).toBe("sdk-final-uuid");
      expect(message.parts).toEqual(parts);
      expect(message.modelId).toBe(modelId);
      expect(message.revision).toBe(messageRevision);
      expect(frames).toEqual([]);
      const after = await revision();
      expect(after).not.toBe(before);

      // A metadata-only repeat carries no new blocks and changes nothing.
      stream.applyAssistantRecord({
        apiMessageId: "msg_a",
        uuid: "sdk-final-uuid",
        isRoot: true,
        contentBlockCount: 0,
        orderedParts: [],
      });
      expect(message.parts).toEqual(parts);
      expect(message.modelId).toBe(modelId);
      expect(message.revision).toBe(messageRevision);
      expect(frames).toEqual([]);
      expect(await revision()).toBe(after);
    } finally {
      unsubscribe();
      stream.clearFlushTimer();
    }
  });

  test("refuses requests outside the contract", async () => {
    const post = (body: string) =>
      app.request("/sessions/activity", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
    expect((await post("{")).status).toBe(400);
    expect((await post(JSON.stringify({ version: 1, sessionIds: ["a", "a"] }))).status).toBe(400);
    expect((await post("x".repeat(200_000))).status).toBe(413);
  });
});

test("human-prompt output is bounded and does not hydrate or touch the session", async () => {
  const state = createSession("prompt-observation");
  track(state.id);
  state.messages.push({
    id: "shell",
    role: "assistant",
    content: "",
    createdAt: new Date(0).toISOString(),
    parts: [
      {
        type: "tool-invocation",
        toolName: "Bash",
        toolUseId: "login",
        toolState: "pending",
        toolOutput: "https://github.com/login/device\nPress ENTER",
      },
    ],
  } as (typeof state.messages)[number]);
  const before = JSON.stringify(state.messages);
  const hydrationReads = mockSdkGetSessionMessages.mock.calls.length;
  const response = await app.request(`/session/${state.id}/human-prompts`);
  expect(response.status).toBe(200);
  expect(JSON.stringify(await response.json())).toContain("https://github.com/login/device");
  expect(mockSdkGetSessionMessages.mock.calls).toHaveLength(hydrationReads);
  expect(JSON.stringify(state.messages)).toBe(before);
  const missing = await app.request("/session/not-held/human-prompts");
  expect(await missing.json()).toEqual({ messages: [{ parts: [] }], backgroundTasks: [] });
});

describe("the context generation (network-bytes 2032)", () => {
  async function generation(sessionId: string): Promise<unknown> {
    const response = await app.request(`/session/${encodeURIComponent(sessionId)}/activity`);
    return ((await response.json()) as { contextGeneration?: unknown }).contextGeneration;
  }

  test.each(["clear", "plan_mode_exit", "fresh_session"])(
    "moves on conversation reset (%s)",
    async (trigger) => {
      const state = createSession("resetting");
      track(state.id);
      const promptPromise = sendPrompt(state.id, "go");
      const call = await nextQueryCall();
      try {
        const before = await generation(state.id);
        expect(typeof before).toBe("string");
        call.push({ type: "conversation_reset", trigger });
        await waitFor(() => state.contextGeneration?.rewrites === 1);
        expect(await generation(state.id)).not.toBe(before);
      } finally {
        call.push({ type: "result", subtype: "success" });
        call.finish();
        await promptPromise;
      }
    },
  );

  test("moves on compaction completion, without touching the session", async () => {
    const state = createSession("compacting");
    track(state.id);
    const promptPromise = sendPrompt(state.id, "go");
    const call = await nextQueryCall();
    try {
      const before = await generation(state.id);
      expect(typeof before).toBe("string");
      call.push({ type: "system", subtype: "status", status: "compacting" });
      call.push({
        type: "system",
        subtype: "compact_boundary",
        compact_metadata: { trigger: "auto", pre_tokens: 1000 },
      });
      await waitFor(() => state.contextGeneration?.rewrites === 1);
      expect(await generation(state.id)).not.toBe(before);
      call.push({ type: "result", subtype: "success" });
      await waitFor(() => state.status === "idle");
      // The compacting status and the turn's end moved nothing.
      expect(state.contextGeneration?.rewrites).toBe(1);
      const after = await generation(state.id);
      const readAt = state.lastAccessedAt;
      expect(await generation(state.id)).toBe(after);
      expect((await batch([state.id]))[state.id]).toEqual(await single(state.id));
      expect(state.lastAccessedAt).toBe(readAt);
    } finally {
      call.finish();
      await promptPromise;
    }
  });
});
