import { beforeEach, describe, expect, mock, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  normalizePersistedSessionMessages,
  persistedBackgroundTaskMessage,
  reducePersistedBackgroundTaskMessage,
} from "./session-manager-messages.js";
import type { BackgroundTaskSnapshot, SessionState } from "../types/index.js";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { backgroundTaskOwner } from "./session-manager-background-tasks.js";

import {
  MAX_TERMINAL_BACKGROUND_TASKS,
  PERSISTED_SDK_ID,
  abortSession,
  blockClaudeConfigDir,
  captureEvents,
  createSession,
  deleteSession,
  closeSessionRetainingHistory,
  getSession,
  hydratePersistedSessionMessages,
  inspectDuringTurn,
  materializePersistedSession,
  mockSdkGetSessionMessages,
  nextQueryCall,
  pushSuccessfulContinuationResult,
  queryControlOverrides,
  readSessionPreferences,
  runPromptWithMessages,
  sendPrompt,
  settleSessionPreferenceWritesForTesting,
  stopBackgroundTask,
  track,
  waitFor,
  withTemporaryClaudeHome,
} from "./session-manager-test-harness.js";
import { readSessionActivityObservation } from "../routes/session-activity.js";
import { flushMicrotasks } from "@orkestrator/protocol/testing/manual-clock";
import { setBeforeOwnedFilePublishForTesting } from "./session-preferences.js";
import { setClaudeRuntimeIdleTimingForTesting } from "./session-manager-runtime-idle.js";

// These cases pin the moment a turn stops owing anything to its CLI. With no
// idle window, that moment closes the CLI's input, so each one stays visible
// as an input close; `session-manager-runtime-idle.test.ts` covers the warm
// window itself. The harness restores the default after each case.
beforeEach(() => setClaudeRuntimeIdleTimingForTesting({ idleMs: 0 }));

/**
 * Take over the idle window's scheduler: `elapse` lets every armed window run
 * out at once, as if that much silence had passed, instead of waiting for it.
 */
function controlSilenceWindow() {
  const armed: Array<{ fire: () => void; done: boolean }> = [];
  setClaudeRuntimeIdleTimingForTesting({
    idleMs: 0,
    schedule: (fire) => {
      const entry = { fire, done: false };
      armed.push(entry);
      return {
        cancel: () => {
          entry.done = true;
        },
      };
    },
  });
  return {
    elapse: () => {
      for (const entry of armed.splice(0)) {
        if (entry.done) continue;
        entry.done = true;
        entry.fire();
      }
    },
  };
}

/** The control a stop for `taskId` reaches: its owning CLI's, if one still owns it. */
function taskControl(session: SessionState, taskId: string) {
  return backgroundTaskOwner(session, taskId)?.control;
}

/** Whether the session's CLI owns `taskId` as live work. */
function ownsTask(session: SessionState, taskId: string): boolean {
  return backgroundTaskOwner(session, taskId) !== undefined;
}

/** Whether the session's CLI is still waiting for an owed continuation. */
function awaitingContinuation(session: {
  claudeRuntime?: { latestTurn: { isAwaitingContinuation(): boolean } };
}) {
  return session.claudeRuntime?.latestTurn.isAwaitingContinuation() ?? false;
}

function replayTaskFrames(frames: unknown[], processGone = true) {
  if (!processGone) {
    let tasks: Record<string, BackgroundTaskSnapshot> | undefined;
    for (const frame of frames) {
      const message = persistedBackgroundTaskMessage({ message: frame });
      if (message) tasks = reducePersistedBackgroundTaskMessage(tasks, message, Date.now());
    }
    return tasks;
  }
  return normalizePersistedSessionMessages(
    frames.map((message, index) => ({
      type: "system" as const,
      uuid: `task-frame-${index}`,
      session_id: "replay-task-session",
      parent_tool_use_id: null,
      message,
    })),
  ).backgroundTasks;
}

describe("background task reducer", () => {
  test("projects SDK task and subagent hooks through the existing background-task snapshot", async () => {
    const created = createSession("hook task lifecycle");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate work");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;

    await hooks.TaskCreated![0]!.hooks[0]!({
      hook_event_name: "TaskCreated",
      task_id: "task-hook-1",
      task_subject: "Check the adapter",
      task_description: "Inspect lifecycle projection",
    });
    await hooks.SubagentStart![0]!.hooks[0]!({
      hook_event_name: "SubagentStart",
      agent_id: "agent-hook-1",
      agent_type: "Explore",
    });

    expect(created.backgroundTasks?.["task-hook-1"]).toMatchObject({
      id: "task-hook-1",
      description: "Check the adapter",
      status: "running",
      isBackgrounded: true,
    });
    expect(created.backgroundTasks?.["agent-hook-1"]).toMatchObject({
      id: "agent-hook-1",
      description: "Explore",
      status: "running",
      isBackgrounded: true,
      subagentType: "Explore",
    });
    expect(created.backgroundTasks?.["task-hook-1"]?.subagentType).toBeUndefined();

    await hooks.TaskCompleted![0]!.hooks[0]!({
      hook_event_name: "TaskCompleted",
      task_id: "task-hook-1",
      task_subject: "Check the adapter",
    });
    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-hook-1",
      agent_type: "Explore",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-hook-1.jsonl",
    });

    expect(created.backgroundTasks?.["task-hook-1"]?.status).toBe("completed");
    expect(created.backgroundTasks?.["agent-hook-1"]?.status).toBe("completed");
    expect(created.backgroundTasks?.["agent-hook-1"]?.subagentType).toBe("Explore");
    expect(created.backgroundTasks?.["task-hook-1"]?.endedAt).toBeNumber();
    expect(created.backgroundTasks?.["agent-hook-1"]?.endedAt).toBeNumber();

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("keeps the released query alive when a subagent stop hook precedes its notification", async () => {
    const created = createSession("subagent stop hook before notification");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate the survey");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    // A backgrounded subagent is announced by the hook and by the message
    // stream under the same id: the SDK's `agent_id` *is* the background task
    // id the notification later reports.
    await hooks.SubagentStart![0]!.hooks[0]!({
      hook_event_name: "SubagentStart",
      agent_id: "agent-survey-1",
      agent_type: "Explore",
    });
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-survey-1",
      description: "Survey bridge permissions",
      is_backgrounded: true,
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(
      () =>
        created.status === "idle" &&
        created.backgroundTasks?.["agent-survey-1"]?.status === "running",
    );
    expect(inputClosed).toBe(false);

    // The stop hook is delivered on the control channel and lands before the
    // notification the SDK injects into the root loop. Settling the task there
    // releases the last reference to this query, so nothing but explicit
    // retention keeps the CLI alive long enough to answer.
    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-survey-1",
      agent_type: "Explore",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-survey-1.jsonl",
    });
    expect(created.backgroundTasks?.["agent-survey-1"]?.status).toBe("completed");
    expect(call.isClosed()).toBe(false);
    expect(inputClosed).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-survey-1",
      status: "completed",
      summary: "Survey complete",
    });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-after-subagent-stop-hook",
        role: "assistant",
        content: [{ type: "text", text: "Here is the proposal." }],
        stop_reason: "end_turn",
      },
      parent_tool_use_id: null,
    });
    await waitFor(() => created.status === "running");
    expect(inputClosed).toBe(false);

    call.push({ type: "result", subtype: "success" });
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });

    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
    expect(created.backgroundTasks?.["agent-survey-1"]?.status).toBe("completed");
  });

  test("bounds a query retained by a subagent stop hook when no continuation follows", async () => {
    const silence = controlSilenceWindow();
    const created = createSession("stop hook without a continuation");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate to a silent provider");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    const inputCompletion = input.next();

    await hooks.SubagentStart![0]!.hooks[0]!({
      hook_event_name: "SubagentStart",
      agent_id: "agent-silent-hook",
      agent_type: "Explore",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-silent-hook",
      agent_type: "Explore",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-silent-hook.jsonl",
    });

    // Waiting buys the continuation a window, not an unbounded lease: a
    // provider that answers the stop hook with nothing must still release the
    // held stdin and the CLI child behind it.
    expect(awaitingContinuation(created)).toBe(true);
    silence.elapse();
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
    expect(created.backgroundTasks?.["agent-silent-hook"]?.status).toBe("completed");
  });

  test("closes input normally when a subagent stops before the turn's result", async () => {
    const created = createSession("foreground subagent stop");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate in the foreground");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    // The turn never released, so there is no continuation owed and no reason
    // to keep the query alive past its own result.
    await hooks.SubagentStart![0]!.hooks[0]!({
      hook_event_name: "SubagentStart",
      agent_id: "agent-foreground",
      agent_type: "Explore",
    });
    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-foreground",
      agent_type: "Explore",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-foreground.jsonl",
    });
    expect(created.status).toBe("running");
    expect(inputClosed).toBe(false);

    call.push({ type: "result", subtype: "success" });
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });

    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
  });

  test("keeps the released query alive when a TaskCompleted hook precedes its notification", async () => {
    const created = createSession("task completed hook before notification");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "run the survey in the background");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    // The other arm of the same branch. `TaskCompleted` carries `task_id`
    // where `SubagentStop` carries `agent_id`, but a backgrounded Bash task
    // owes the same continuation and must survive the same gap.
    await hooks.TaskCreated![0]!.hooks[0]!({
      hook_event_name: "TaskCreated",
      task_id: "task-survey-1",
      task_subject: "Survey bridge permissions",
      task_description: "Inspect the permission table",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(
      () =>
        created.status === "idle" &&
        created.backgroundTasks?.["task-survey-1"]?.status === "running",
    );
    expect(inputClosed).toBe(false);

    await hooks.TaskCompleted![0]!.hooks[0]!({
      hook_event_name: "TaskCompleted",
      task_id: "task-survey-1",
      task_subject: "Survey bridge permissions",
    });
    expect(created.backgroundTasks?.["task-survey-1"]?.status).toBe("completed");
    expect(call.isClosed()).toBe(false);
    expect(inputClosed).toBe(false);

    // The edge that follows still writes the authoritative terminal status
    // over the provisional `completed` the hook wrote.
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "task-survey-1",
      status: "failed",
      summary: "The survey command exited non-zero",
    });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-after-task-completed-hook",
        role: "assistant",
        content: [{ type: "text", text: "The survey failed; here is what it managed." }],
        stop_reason: "end_turn",
      },
      parent_tool_use_id: null,
    });
    await waitFor(() => created.status === "running");
    expect(inputClosed).toBe(false);

    call.push({ type: "result", subtype: "success" });
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });

    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
    expect(created.backgroundTasks?.["task-survey-1"]).toMatchObject({
      status: "failed",
      description: "Survey bridge permissions",
      error: "The survey command exited non-zero",
    });
  });

  test("re-arms rather than expires while a second task this query owns is still running", async () => {
    const silence = controlSilenceWindow();
    const created = createSession("stop hook with a sibling still running");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate two surveys");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    for (const agentId of ["agent-pair-first", "agent-pair-second"]) {
      await hooks.SubagentStart![0]!.hooks[0]!({
        hook_event_name: "SubagentStart",
        agent_id: agentId,
        agent_type: "Explore",
      });
    }
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-pair-first",
      agent_type: "Explore",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-pair-first.jsonl",
    });
    expect(created.backgroundTasks?.["agent-pair-first"]?.status).toBe("completed");
    expect(created.backgroundTasks?.["agent-pair-second"]?.status).toBe("running");

    // Several windows with no frame at all. Expiry here would close held
    // stdin and take the CLI child down with the second subagent still
    // running inside it, so the window has to keep deferring while this
    // process owns live work rather than counting silence against it.
    for (let window = 0; window < 3; window += 1) silence.elapse();
    await Promise.resolve();
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);
    expect(created.backgroundTasks?.["agent-pair-second"]?.status).toBe("running");

    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-pair-second",
      agent_type: "Explore",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-pair-second.jsonl",
    });

    // Nothing this process owns is live any more, so the next expiry is the
    // one that releases it.
    silence.elapse();
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
    expect(created.backgroundTasks?.["agent-pair-second"]?.status).toBe("completed");
  });

  test("drops unresolved Bash candidates past the bound without failing the turn", async () => {
    const created = createSession("bounded Bash candidates");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "run too many commands");
    const call = await nextQueryCall();
    call.push({
      type: "assistant",
      message: {
        id: "assistant-background-before-the-bound",
        content: [
          {
            type: "tool_use",
            id: "bash-real-background",
            name: "Bash",
            input: { command: "bun run test", run_in_background: true },
          },
        ],
      },
    });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-too-many-bash-candidates",
        content: Array.from({ length: 129 }, (_, index) => ({
          type: "tool_use",
          id: `bash-candidate-${index}`,
          name: "Bash",
          input: { command: `printf ${index}` },
        })),
      },
    });

    await waitFor(() => created.claudeRuntime?.tasks.candidates.size === 128);
    const runtime = created.claudeRuntime!;
    // The bound sheds the overflow only: everything up to it stays tracked and
    // the already-running background task is untouched.
    expect(runtime.tasks.candidates.has("bash-candidate-127")).toBe(true);
    expect(runtime.tasks.candidates.has("bash-candidate-128")).toBe(false);
    expect(created.backgroundTasks?.["pending-bash:bash-real-background"]).toMatchObject({
      status: "running",
    });

    call.finish();
    await promptPromise;
    expect(runtime.tasks.candidates.size).toBe(0);
  });

  test("lets a background notification resume before closing the completed turn", async () => {
    const created = createSession("held input");
    track(created.id);
    const { events, stop } = captureEvents();
    const promptPromise = sendPrompt(created.id, "delegate the review");
    const call = await nextQueryCall();
    try {
      expect(typeof call.prompt).not.toBe("string");
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      const firstInput = await input.next();
      expect(firstInput.done).toBe(false);
      if (firstInput.done) throw new Error("Held prompt closed before sending its user message");
      expect(firstInput.value.message.content).toEqual([
        { type: "text", text: "delegate the review" },
      ]);

      let inputClosed = false;
      const inputCompletion = input.next().then((result) => {
        inputClosed = result.done === true;
        return result;
      });

      call.push({
        type: "system",
        subtype: "task_started",
        task_id: "agent-1",
        description: "Review the bridge",
      });
      call.push({
        type: "result",
        subtype: "success",
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {
          "claude-mock": {
            inputTokens: 1,
            outputTokens: 1,
            contextWindow: 200_000,
          },
        },
      });
      await waitFor(
        () =>
          getSession(created.id)?.backgroundTasks?.["agent-1"]?.status === "running" &&
          getSession(created.id)?.usage !== undefined,
      );

      expect(inputClosed).toBe(false);
      expect(getSession(created.id)?.status).toBe("idle");
      expect(getSession(created.id)?.completionBlockedByBackgroundTasks).toBe(false);
      expect(await readSessionActivityObservation(created.id)).toEqual({
        changeEvidence: expect.any(Object),
        activity: "working",
        readyForInput: true,
        completionPending: true,
        contentRevision: expect.any(String),
        contextGeneration: expect.any(String),
      });

      call.push({
        type: "system",
        subtype: "task_notification",
        task_id: "agent-1",
        status: "completed",
        summary: "Review complete",
      });
      await waitFor(
        () => getSession(created.id)?.backgroundTasks?.["agent-1"]?.status === "completed",
      );
      expect(call.isClosed()).toBe(false);
      expect(inputClosed).toBe(false);
      expect(getSession(created.id)?.status).toBe("idle");

      // Poll repeatedly in the delayed-first-frame interval: releasing the
      // composer must not fabricate an idle completion before the root reply.
      for (let poll = 0; poll < 3; poll += 1) {
        expect(await readSessionActivityObservation(created.id)).toEqual({
          changeEvidence: expect.any(Object),
          activity: "working",
          readyForInput: true,
          completionPending: true,
          contentRevision: expect.any(String),
          contextGeneration: expect.any(String),
        });
      }
      // Claude Code injects the notification into the root loop. The first
      // assistant frame proves the released query resumed and must reclaim the
      // foreground until its own result arrives.
      call.push({
        type: "assistant",
        message: {
          id: "assistant-after-background-notification",
          role: "assistant",
          content: [{ type: "text", text: "The review is complete." }],
          stop_reason: "end_turn",
        },
        parent_tool_use_id: null,
      });
      await waitFor(() => getSession(created.id)?.status === "running");
      expect(getSession(created.id)?.turnStartedAt).toBeDefined();
      expect(inputClosed).toBe(false);

      call.push({
        type: "result",
        subtype: "success",
        usage: { input_tokens: 2, output_tokens: 2 },
        modelUsage: {
          "claude-mock": {
            inputTokens: 2,
            outputTokens: 2,
            contextWindow: 200_000,
          },
        },
      });
      await waitFor(() => inputClosed);
      expect(await inputCompletion).toEqual({ done: true, value: undefined });
      expect(getSession(created.id)?.completionBlockedByBackgroundTasks).toBe(false);
      expect(
        events.flatMap((event) => {
          const data = event.data as { completionBlockedByBackgroundTasks?: boolean };
          return typeof data.completionBlockedByBackgroundTasks === "boolean"
            ? [data.completionBlockedByBackgroundTasks]
            : [];
        }),
      ).toEqual([false, false, false]);
      // The continuation's result ends the turn; it does not wait for the
      // process to exit.
      expect(getSession(created.id)?.status).toBe("idle");

      expect(await readSessionActivityObservation(created.id)).toEqual({
        changeEvidence: expect.any(Object),
        activity: "idle",
        readyForInput: true,
        completionPending: false,
        contentRevision: expect.any(String),
        contextGeneration: expect.any(String),
      });
      call.finish();
      await promptPromise;
      expect(getSession(created.id)?.status).toBe("idle");
    } finally {
      stop();
    }
  });

  test("keeps input open past a result the CLI wrote for another input", async () => {
    const created = createSession("foreign result");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "what's the latest?");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    const firstInput = await input.next();
    if (firstInput.done) throw new Error("Held prompt closed before sending its user message");
    // The prompt carries the client uuid every result answering it echoes.
    const promptUuid = firstInput.value.uuid;
    expect(promptUuid).toBeString();
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    // A resumed CLI answers the replayed task notification first. Neither a
    // result naming no prompt nor one naming another send ends this turn.
    call.push({ type: "result", subtype: "success", result_index: 0, duration_ms: 19 });
    call.push({
      type: "result",
      subtype: "success",
      result_index: 1,
      user_message_uuid: "another-send",
      user_message_uuids: ["another-send"],
    });
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-late",
      description: "Launched by the real turn",
    });
    await waitFor(() => getSession(created.id)?.backgroundTasks?.["agent-late"] !== undefined);
    expect(inputClosed).toBe(false);
    expect(getSession(created.id)?.status).toBe("running");

    // This turn's own result releases it to the task the real turn launched,
    // and the task's continuation result — which names no prompt — ends it.
    call.push({
      type: "result",
      subtype: "success",
      result_index: 2,
      user_message_uuid: promptUuid,
      user_message_uuids: [promptUuid],
    });
    await waitFor(() => getSession(created.id)?.status === "idle");
    expect(inputClosed).toBe(false);
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-late",
      status: "completed",
      summary: "done",
    });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-continuation",
        role: "assistant",
        content: [{ type: "text", text: "The agent finished." }],
        stop_reason: "end_turn",
      },
      parent_tool_use_id: null,
    });
    await waitFor(() => getSession(created.id)?.status === "running");
    call.push({ type: "result", subtype: "success", result_index: 3 });
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });

    call.finish();
    await promptPromise;
    expect(getSession(created.id)?.status).toBe("idle");
  });

  test("revives a finished agent resumed via SendMessage and holds input for it", async () => {
    const created = createSession("resumed agent");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "resume the perf agent");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-perf",
      tool_use_id: "agent-call",
      description: "Perf pass",
    });
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-perf",
      tool_use_id: "agent-call",
      status: "stopped",
      summary: "didn't finish before the previous session ended",
    });
    await waitFor(
      () => getSession(created.id)?.backgroundTasks?.["agent-perf"]?.status === "killed",
    );
    // A late edge of the finished run enriches it and cannot revive it.
    call.push({
      type: "system",
      subtype: "task_progress",
      task_id: "agent-perf",
      tool_use_id: "agent-call",
      description: "Late progress",
    });
    await waitFor(
      () =>
        getSession(created.id)?.backgroundTasks?.["agent-perf"]?.description === "Late progress",
    );
    expect(getSession(created.id)?.backgroundTasks?.["agent-perf"]?.status).toBe("killed");

    // `SendMessage` re-runs the agent under its old task id, announced from
    // the resuming call. That run is live and owned by this query.
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-perf",
      tool_use_id: "send-message-call",
      description: "Perf pass",
    });
    await waitFor(
      () => getSession(created.id)?.backgroundTasks?.["agent-perf"]?.status === "running",
    );
    expect(getSession(created.id)?.backgroundTasks?.["agent-perf"]).toMatchObject({
      toolUseId: "send-message-call",
      endedAt: undefined,
    });

    // The turn's result must hand the turn to that agent, not close the CLI's
    // input: a closed input is what made the CLI stop the agent later.
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => getSession(created.id)?.status === "idle");
    expect(inputClosed).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-perf",
      tool_use_id: "send-message-call",
      status: "completed",
      summary: "Perf pass complete",
    });
    await waitFor(
      () => getSession(created.id)?.backgroundTasks?.["agent-perf"]?.status === "completed",
    );
    pushSuccessfulContinuationResult(call);
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
  });

  test("keeps released agents alive when a lifecycle hook lands while the result settles", async () => {
    // The result handler waits on control round trips (rate limits, context
    // usage) that can take seconds on a large session. A hook that released the
    // turn in that gap took ownership away from the handler, which then left
    // the message loop — closing the query and every agent it owned.
    let releaseContextUsage!: () => void;
    let contextUsageRequested = false;
    queryControlOverrides.getContextUsage = mock(() => {
      // Only the first result's request is held; a continuation's answers.
      if (contextUsageRequested) return Promise.resolve({ totalTokens: 1, maxTokens: 100 });
      contextUsageRequested = true;
      return new Promise((resolve) => {
        releaseContextUsage = () => resolve({ totalTokens: 1, maxTokens: 100 });
      });
    });
    const created = createSession("hook during result settle");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate the research");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    for (const id of ["agent-research-1", "agent-research-2"]) {
      call.push({
        type: "system",
        subtype: "task_started",
        task_id: id,
        tool_use_id: `${id}-call`,
      });
      await hooks.SubagentStart![0]!.hooks[0]!({
        hook_event_name: "SubagentStart",
        agent_id: id,
        agent_type: "general-purpose",
      });
    }
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => contextUsageRequested);

    await hooks.SubagentStart![0]!.hooks[0]!({
      hook_event_name: "SubagentStart",
      agent_id: "agent-research-3",
      agent_type: "general-purpose",
    });
    // The handler, not the hook, settles the turn.
    expect(created.status).toBe("running");

    releaseContextUsage();
    await waitFor(() => created.status === "idle");
    await call.consumed();
    await flushMicrotasks();
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);
    for (const id of ["agent-research-1", "agent-research-2", "agent-research-3"]) {
      expect(created.backgroundTasks?.[id]?.status).toBe("running");
    }

    for (const id of ["agent-research-1", "agent-research-2", "agent-research-3"]) {
      call.push({
        type: "system",
        subtype: "task_notification",
        task_id: id,
        tool_use_id: `${id}-call`,
        status: "completed",
      });
    }
    await waitFor(() => created.backgroundTasks?.["agent-research-3"]?.status === "completed");
    pushSuccessfulContinuationResult(call);
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
  });

  test.each(["SubagentStop", "TaskCompleted"])(
    "holds input when %s arrives while the result settles",
    async (event) => {
      let releaseContextUsage!: () => void;
      let contextUsageRequested = false;
      queryControlOverrides.getContextUsage = mock(() => {
        // Only the first result's request is held; a continuation's answers.
        if (contextUsageRequested) return Promise.resolve({ totalTokens: 1, maxTokens: 100 });
        contextUsageRequested = true;
        return new Promise((resolve) => {
          releaseContextUsage = () => resolve({ totalTokens: 1, maxTokens: 100 });
        });
      });
      const created = createSession("stop during result settle");
      track(created.id);
      const promptPromise = sendPrompt(created.id, "delegate one survey");
      const call = await nextQueryCall();
      const hooks = call.options.hooks as Record<
        string,
        Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
      >;
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      expect((await input.next()).done).toBe(false);
      let inputClosed = false;
      const inputCompletion = input.next().then((result) => {
        inputClosed = result.done === true;
        return result;
      });

      call.push({
        type: "system",
        subtype: "task_started",
        task_id: "agent-survey",
        tool_use_id: "agent-survey-call",
      });
      call.push({ type: "result", subtype: "success" });
      await waitFor(() => contextUsageRequested);

      // The agent finishes after the CLI wrote its result, so the CLI will answer
      // the notification with a continuation that needs open input.
      await hooks[event]![0]!.hooks[0]!({
        hook_event_name: event,
        agent_id: "agent-survey",
        task_id: "agent-survey",
        task_subject: "Survey",
        agent_type: "general-purpose",
        stop_hook_active: false,
        agent_transcript_path: "/tmp/agent-survey.jsonl",
      });
      releaseContextUsage();
      await call.consumed();
      await flushMicrotasks();
      expect(created.backgroundTasks?.["agent-survey"]?.status).toBe("completed");
      expect(inputClosed).toBe(false);
      expect(call.isClosed()).toBe(false);

      call.push({
        type: "system",
        subtype: "task_notification",
        task_id: "agent-survey",
        tool_use_id: "agent-survey-call",
        status: "completed",
      });
      call.push({
        type: "assistant",
        message: {
          id: "assistant-after-settle-stop",
          role: "assistant",
          content: [{ type: "text", text: "The survey is in." }],
          stop_reason: "end_turn",
        },
        parent_tool_use_id: null,
      });
      pushSuccessfulContinuationResult(call);
      await waitFor(() => inputClosed);
      expect(await inputCompletion).toEqual({ done: true, value: undefined });
      call.finish();
      await promptPromise;
      expect(created.status).toBe("idle");
    },
  );

  test.each(["edge-first", "level-first"])(
    "preserves a wake ahead of queued terminal frames (%s)",
    async (order) => {
      let releaseUsage!: () => void;
      let usagePending = false;
      queryControlOverrides.getContextUsage = mock(() => {
        if (usagePending) return Promise.resolve({ totalTokens: 1, maxTokens: 100 });
        usagePending = true;
        return new Promise((resolve) => {
          releaseUsage = () => resolve({ totalTokens: 1, maxTokens: 100 });
        });
      });
      const created = createSession("wake before old stream drains");
      track(created.id);
      const prompt = sendPrompt(created.id, "delegate");
      const call = await nextQueryCall();
      const hooks = call.options.hooks as Record<
        string,
        Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
      >;
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      await input.next();
      let inputClosed = false;
      const completion = input.next().then((value) => {
        inputClosed = true;
        return value;
      });
      await hooks.SubagentStart![0]!.hooks[0]!({
        hook_event_name: "SubagentStart",
        agent_id: "waking",
        agent_type: "Explore",
      });
      call.push({
        type: "system",
        subtype: "task_started",
        task_id: "waking",
        tool_use_id: "same-call",
      });
      call.push({ type: "result", subtype: "success" });
      await waitFor(() => usagePending);
      await hooks.SubagentStop![0]!.hooks[0]!({
        hook_event_name: "SubagentStop",
        agent_id: "waking",
        agent_type: "Explore",
        stop_hook_active: false,
        agent_transcript_path: "/tmp/waking.jsonl",
      });
      const edge = {
        type: "system",
        subtype: "task_notification",
        task_id: "waking",
        tool_use_id: "same-call",
        status: "completed",
      };
      const level = { type: "system", subtype: "background_tasks_changed", tasks: [] };
      for (const frame of order === "edge-first" ? [edge, level] : [level, edge]) call.push(frame);
      // Both old frames are queued behind usage. The hook revives the same id
      // before the consumer has seen either terminal lifecycle signal.
      await hooks.SubagentStart![0]!.hooks[0]!({
        hook_event_name: "SubagentStart",
        agent_id: "waking",
        agent_type: "Explore",
      });
      call.push({
        type: "system",
        subtype: "task_updated",
        task_id: "waking",
        patch: { status: "failed", end_time: 1, error: "Old failure" },
      });
      releaseUsage();
      // Exercise inheritance through a progress snapshot and another level.
      call.push({
        type: "system",
        subtype: "task_progress",
        task_id: "waking",
        description: "Woken work",
      });
      call.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: [{ task_id: "waking" }],
      });
      pushSuccessfulContinuationResult(call);
      call.push({
        type: "system",
        subtype: "task_progress",
        task_id: "waking",
        description: "After old result",
      });
      // This progress frame is after the old continuation result, proving
      // the consumer drained every old frame before the assertions.
      await waitFor(() => created.backgroundTasks?.waking?.description === "After old result");
      expect(created.backgroundTasks?.waking).toMatchObject({
        status: "running",
        toolUseId: "same-call",
        endedAt: undefined,
        error: undefined,
      });
      expect(taskControl(created, "waking")).toBeDefined();
      expect(inputClosed).toBe(false);
      expect(call.isClosed()).toBe(false);
      await hooks.SubagentStop![0]!.hooks[0]!({
        hook_event_name: "SubagentStop",
        agent_id: "waking",
        agent_type: "Explore",
        stop_hook_active: false,
        agent_transcript_path: "/tmp/waking.jsonl",
      });
      call.push(edge);
      pushSuccessfulContinuationResult(call);
      expect(await completion).toEqual({ done: true, value: undefined });
      call.finish();
      await prompt;
      expect(created.backgroundTasks?.waking?.status).toBe("completed");
    },
  );

  test("a wake consumes a parked snapshot that coexists with its terminal record", async () => {
    const created = createSession("parked wake");
    track(created.id);
    const prompt = sendPrompt(created.id, "delegate");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    await input.next();
    let inputClosed = false;
    const completion = input.next().then((value) => {
      inputClosed = true;
      return value;
    });
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "parked-wake",
      description: "Original work",
      tool_use_id: "original-call",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");
    call.push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    await waitFor(() => created.claudeRuntime?.tasks.settling.has("parked-wake") === true);
    call.push({
      type: "system",
      subtype: "task_updated",
      task_id: "parked-wake",
      description: "Original work",
      tool_use_id: "original-call",
      patch: { status: "completed", end_time: 1, error: "old error" },
    });
    await waitFor(() => created.backgroundTasks?.["parked-wake"]?.status === "completed");
    expect(created.claudeRuntime?.tasks.settling.has("parked-wake")).toBe(true);
    await hooks.SubagentStart![0]!.hooks[0]!({
      hook_event_name: "SubagentStart",
      agent_id: "parked-wake",
      agent_type: "Explore",
    });
    expect(created.claudeRuntime?.tasks.settling.size ?? 0).toBe(0);
    expect(created.backgroundTasks?.["parked-wake"]).toMatchObject({
      status: "running",
      description: "Original work",
      toolUseId: "original-call",
      endedAt: undefined,
      error: undefined,
    });
    expect(taskControl(created, "parked-wake")).toBeDefined();
    pushSuccessfulContinuationResult(call);
    await call.consumed();
    await flushMicrotasks();
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);
    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "parked-wake",
      agent_type: "Explore",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/parked-wake.jsonl",
    });
    pushSuccessfulContinuationResult(call);
    expect(await completion).toEqual({ done: true, value: undefined });
    call.finish();
    await prompt;
  });

  test("revives a subagent that wakes from a pause under its original tool-use id", async () => {
    const created = createSession("subagent wakes from pause");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate a long download");
    const call = await nextQueryCall();
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });
    const level = (ids: string[]) =>
      call.push({
        type: "system",
        subtype: "background_tasks_changed",
        tasks: ids.map((id) => ({
          task_id: id,
          task_type: id.startsWith("bash") ? "local_bash" : "local_agent",
          description: id === "agent-dl" ? "Download artifacts" : "python3 download.py",
        })),
      });
    // Hooks run on the control channel while pushed frames are consumed
    // asynchronously; let the stream catch up so each step sees the order the
    // CLI produced.
    const drain = () => call.consumed();

    level(["agent-dl"]);
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-dl",
      tool_use_id: "agent-dl-call",
      description: "Download artifacts",
    });
    await hooks.SubagentStart![0]!.hooks[0]!({
      hook_event_name: "SubagentStart",
      agent_id: "agent-dl",
      agent_type: "general-purpose",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    // The subagent backgrounds its own Bash and pauses: CLI 2.1.284 reports
    // that exactly like completion, while the Bash task stays live.
    level(["agent-dl", "bash-dl"]);
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "bash-dl",
      tool_use_id: "bash-dl-call",
    });
    await drain();
    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-dl",
      agent_type: "general-purpose",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-dl.jsonl",
    });
    level(["bash-dl"]);
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-dl",
      tool_use_id: "agent-dl-call",
      status: "completed",
      summary: "Prior run complete",
      output_file: "/tmp/prior.output",
      usage: { total_tokens: 900, tool_uses: 2, duration_ms: 4_000 },
    });
    pushSuccessfulContinuationResult(call);
    await waitFor(() => created.backgroundTasks?.["agent-dl"]?.summary === "Prior run complete");

    // The Bash finishes and wakes the subagent under the same ids.
    level(["agent-dl"]);
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "bash-dl",
      tool_use_id: "bash-dl-call",
      status: "completed",
    });
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-dl",
      tool_use_id: "agent-dl-call",
    });
    await drain();
    expect(created.backgroundTasks?.["agent-dl"]?.status).toBe("completed");
    await hooks.SubagentStart![0]!.hooks[0]!({
      hook_event_name: "SubagentStart",
      agent_id: "agent-dl",
      agent_type: "general-purpose",
    });
    await waitFor(() => created.backgroundTasks?.["agent-dl"]?.status === "running");
    expect(created.backgroundTasks?.["agent-dl"]).toMatchObject({
      description: "Download artifacts",
      toolUseId: "agent-dl-call",
    });
    expect(created.backgroundTasks?.["agent-dl"]?.endedAt).toBeUndefined();
    expect(created.backgroundTasks?.["agent-dl"]?.summary).toBeUndefined();
    expect(created.backgroundTasks?.["agent-dl"]?.outputFile).toBeUndefined();
    expect(created.backgroundTasks?.["agent-dl"]?.usage).toBeUndefined();

    // The Bash notification's own continuation must not close the CLI under
    // the woken agent.
    pushSuccessfulContinuationResult(call);
    await drain();
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-dl",
      agent_type: "general-purpose",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-dl.jsonl",
    });
    level([]);
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-dl",
      tool_use_id: "agent-dl-call",
      status: "completed",
    });
    pushSuccessfulContinuationResult(call);
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
    expect(created.backgroundTasks?.["agent-dl"]?.status).toBe("completed");
  });

  test("writes a follow-up into the CLI still running the released turn's agent", async () => {
    const created = createSession("released query hooks");
    track(created.id);
    const firstPrompt = sendPrompt(created.id, "delegate then keep chatting");
    const call = await nextQueryCall();
    const firstController = call.options.abortController;
    const hooks = call.options.hooks as Record<
      string,
      Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
    >;
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-bg",
      tool_use_id: "agent-bg-call",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");
    const control = created.claudeRuntime?.control;
    expect(control).toBeDefined();

    // One conversation, one CLI: the follow-up is the next message on the
    // running process's input, never a second process resumed from the rollout.
    const secondPrompt = sendPrompt(created.id, "a follow-up while it runs");
    const followUp = await input.next();
    expect(followUp.done).toBe(false);
    expect(followUp.value).toMatchObject({
      type: "user",
      message: { content: [{ type: "text", text: "a follow-up while it runs" }] },
      uuid: expect.any(String),
    });
    await expect(nextQueryCall(50)).rejects.toThrow();
    expect(created.status).toBe("running");
    expect(created.queryControl).toBe(control);
    expect(created.abortController).toBeDefined();
    expect(created.abortController).not.toBe(firstController);
    // The released turn is done waiting once the follow-up owns the process.
    await firstPrompt;

    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });
    // The process's hooks keep recording every agent it runs, whichever turn
    // started it.
    await hooks.TaskCreated![0]!.hooks[0]!({
      hook_event_name: "TaskCreated",
      task_id: "foreground-task",
      task_subject: "New work",
    });
    expect(created.backgroundTasks?.["foreground-task"]?.status).toBe("running");
    expect(taskControl(created, "foreground-task")).toBe(control);
    await hooks.SubagentStop![0]!.hooks[0]!({
      hook_event_name: "SubagentStop",
      agent_id: "agent-bg",
      agent_type: "general-purpose",
      stop_hook_active: false,
      agent_transcript_path: "/tmp/agent-bg.jsonl",
    });
    expect(created.backgroundTasks?.["agent-bg"]?.status).toBe("completed");
    expect(inputClosed).toBe(false);
    expect(created.status).toBe("running");

    await hooks.TaskCompleted![0]!.hooks[0]!({
      hook_event_name: "TaskCompleted",
      task_id: "foreground-task",
      task_subject: "New work",
    });
    call.push({ type: "result", subtype: "success" });
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await secondPrompt;
    expect(created.status).toBe("idle");
    // The prompt settles at its result; the process exits after it.
    await waitFor(() => created.claudeRuntime === undefined);
  });

  test("reclaims a resumed turn from its first streamed partial, before any assistant record", async () => {
    const created = createSession("long thinking continuation");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate then write the plan");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-export",
      description: "Inventory export pipeline",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-export",
      status: "completed",
    });
    await waitFor(() => created.backgroundTasks?.["agent-export"]?.status === "completed");

    // Neither a keep-alive ping nor a subagent's partial is the root loop
    // resuming, so neither may take the foreground.
    call.push({ type: "stream_event", parent_tool_use_id: null, event: { type: "ping" } });
    call.push({
      type: "stream_event",
      parent_tool_use_id: "agent-tool-use",
      event: { type: "message_start", message: { id: "subagent-partial" } },
    });
    await call.consumed();
    expect(created.status).toBe("idle");

    // The resumed root turn thinks for minutes: only partials and thinking
    // estimates arrive, and its first complete assistant record is far away.
    // Claude is working, so the session must say so from the first partial.
    call.push({
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "message_start", message: { id: "assistant-plan", model: "claude-mock" } },
    });
    call.push({
      type: "stream_event",
      parent_tool_use_id: null,
      event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
    });
    call.push({ type: "system", subtype: "thinking_tokens", estimated_tokens: 1200 });
    await waitFor(() => created.status === "running");
    expect(created.turnStartedAt).toBeDefined();
    expect(created.abortController).toBeDefined();
    await waitFor(() => created.thinkingTokens === 1200);

    call.push({
      type: "assistant",
      message: {
        id: "assistant-plan",
        role: "assistant",
        content: [{ type: "text", text: "The plan is written." }],
        stop_reason: "end_turn",
      },
      parent_tool_use_id: null,
    });
    call.push({ type: "result", subtype: "success" });
    expect((await input.next()).done).toBe(true);
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
  });

  test("can release again when a resumed root turn launches another background task", async () => {
    const created = createSession("repeated background releases");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate twice");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-cycle-one",
      description: "First delegated task",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-cycle-one",
      status: "completed",
    });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-cycle-two",
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "bash-cycle-two",
            name: "Bash",
            input: {
              command: "bun run build",
              description: "Second background task",
              run_in_background: true,
            },
          },
        ],
        stop_reason: "tool_use",
      },
      parent_tool_use_id: null,
    });
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "task-cycle-two",
      tool_use_id: "bash-cycle-two",
      description: "Second background task",
    });
    await waitFor(() => created.status === "running");
    call.push({ type: "result", subtype: "success" });

    await waitFor(
      () =>
        created.status === "idle" &&
        created.backgroundTasks?.["task-cycle-two"]?.status === "running",
    );
    expect(created.abortController).toBeUndefined();
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "task-cycle-two",
      tool_use_id: "bash-cycle-two",
      status: "completed",
    });
    expect(call.isClosed()).toBe(false);
    call.push({
      type: "assistant",
      message: {
        id: "assistant-cycle-final",
        role: "assistant",
        content: [{ type: "text", text: "Both tasks are complete." }],
        stop_reason: "end_turn",
      },
      parent_tool_use_id: null,
    });
    await waitFor(() => created.status === "running");
    call.push({ type: "result", subtype: "success" });

    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
    expect(created.backgroundTasks?.["task-cycle-two"]?.status).toBe("completed");
  });

  test("closing the session closes a query retained for a continuation", async () => {
    const created = createSession("close while retained");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate then close");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-delete",
      description: "Long review",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-delete",
      status: "completed",
    });
    // The retained window: the continuation has not arrived, so the query is
    // deliberately still alive and no longer owns a live background task.
    await waitFor(() => created.backgroundTasks?.["agent-delete"]?.status === "completed");
    expect(call.isClosed()).toBe(false);
    expect(created.abortController).toBeUndefined();

    // Close is the point at which the user has said the work should stop. The
    // retained control must still be reachable, or the CLI would keep running
    // after its tab has gone.
    expect(await closeSessionRetainingHistory(created.id)).toBe("closed");
    await waitFor(() => call.isClosed());
    await promptPromise;
  });

  test("closes a CLI awaiting a continuation that never follows the notification", async () => {
    const silence = controlSilenceWindow();
    const created = createSession("continuation never arrives");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate to a silent provider");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-silent",
      description: "Silent task",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-silent",
      status: "completed",
    });
    await waitFor(() => created.backgroundTasks?.["agent-silent"]?.status === "completed");
    expect(inputClosed).toBe(false);
    expect(await readSessionActivityObservation(created.id)).toEqual({
      changeEvidence: expect.any(Object),
      activity: "working",
      readyForInput: true,
      completionPending: true,
      contentRevision: expect.any(String),
      contextGeneration: expect.any(String),
    });

    // Nothing further arrives. The idle window must close the held input
    // rather than strand the CLI child for the bridge's life.
    silence.elapse();
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    expect(await readSessionActivityObservation(created.id)).toEqual({
      changeEvidence: expect.any(Object),
      activity: "idle",
      readyForInput: true,
      completionPending: false,
      contentRevision: expect.any(String),
      contextGeneration: expect.any(String),
    });
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
  });

  test("does not let the idle window close input while a sibling task runs", async () => {
    const silence = controlSilenceWindow();
    const created = createSession("sibling task still running");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate twice");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    for (const taskId of ["agent-sibling-one", "agent-sibling-two"]) {
      call.push({
        type: "system",
        subtype: "task_started",
        task_id: taskId,
        description: taskId,
      });
    }
    call.push({ type: "result", subtype: "success" });
    await waitFor(
      () =>
        created.status === "idle" &&
        created.backgroundTasks?.["agent-sibling-two"]?.status === "running",
    );

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-sibling-one",
      status: "completed",
    });
    await waitFor(() => created.backgroundTasks?.["agent-sibling-one"]?.status === "completed");

    // The window bounds a *silent* CLI. The second task is still running, so
    // closing stdin here would kill work the user is waiting on.
    silence.elapse();
    silence.elapse();
    await Promise.resolve();
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);
    expect(created.backgroundTasks?.["agent-sibling-two"]?.status).toBe("running");

    // Once the last task settles with no continuation, the bound does apply.
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-sibling-two",
      status: "completed",
    });
    await waitFor(() => created.backgroundTasks?.["agent-sibling-two"]?.status === "completed");
    silence.elapse();
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
  });

  test("a follow-up takes over the continuation the released turn was waiting for", async () => {
    const created = createSession("released turn superseded");
    track(created.id);
    const firstPrompt = sendPrompt(created.id, "delegate first");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-older",
      description: "Older task",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");
    // The notification owes a root continuation the CLI has not started yet.
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-older",
      status: "completed",
    });
    await waitFor(() => created.backgroundTasks?.["agent-older"]?.status === "completed");

    const secondPrompt = sendPrompt(created.id, "delegate second");
    const followUp = await input.next();
    const followUpUuid = (followUp.value as SDKUserMessage).uuid;
    expect(followUpUuid).toEqual(expect.any(String));
    await expect(nextQueryCall(50)).rejects.toThrow();
    await firstPrompt;
    const followUpController = created.abortController;
    expect(followUpController).toBeDefined();

    // The CLI answers the queued notification first. That is the root
    // conversation, owned by the newest turn: it stays running under the
    // follow-up's controller, and the continuation's result is not its own.
    call.push({
      type: "assistant",
      message: {
        id: "assistant-older-continuation",
        role: "assistant",
        content: [{ type: "text", text: "The older task finished." }],
        stop_reason: "end_turn",
      },
      parent_tool_use_id: null,
    });
    call.push({
      type: "result",
      subtype: "success",
      user_message_uuid: "notification-older",
      result_index: 0,
    });
    await call.consumed();
    await flushMicrotasks();
    expect(created.status).toBe("running");
    expect(created.abortController).toBe(followUpController);

    let inputClosed = false;
    void input.next().then((result) => {
      inputClosed = result.done === true;
    });
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-newer",
      description: "Newer task",
    });
    call.push({
      type: "result",
      subtype: "success",
      user_message_uuid: followUpUuid,
      result_index: 1,
    });
    await waitFor(
      () =>
        created.status === "idle" && created.backgroundTasks?.["agent-newer"]?.status === "running",
    );
    expect(inputClosed).toBe(false);

    // The newest turn reclaims the foreground for its own agent's continuation.
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-newer",
      status: "completed",
    });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-newer-continuation",
        role: "assistant",
        content: [{ type: "text", text: "The newer task finished too." }],
        stop_reason: "end_turn",
      },
      parent_tool_use_id: null,
    });
    await waitFor(() => created.status === "running");
    expect(created.abortController).toBe(followUpController);
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => inputClosed);
    call.finish();
    await secondPrompt;
    expect(created.status).toBe("idle");
  });

  test("a continuation's result does not settle the follow-up or move its usage", async () => {
    const contextUsage = mock(async () => ({
      totalTokens: 100,
      maxTokens: 1_000,
      percentage: 10,
    }));
    queryControlOverrides.getContextUsage = contextUsage;

    const created = createSession("released usage ownership");
    track(created.id);
    const firstPrompt = sendPrompt(created.id, "delegate first");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-older-usage",
      description: "Older task",
    });
    call.push({
      type: "result",
      subtype: "success",
      modelUsage: {
        "claude-mock": {
          inputTokens: 10,
          outputTokens: 20,
          cacheReadInputTokens: 70,
          contextWindow: 1_000,
        },
      },
      total_cost_usd: 0.5,
    });
    await waitFor(() => created.status === "idle");
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "agent-older-usage",
      status: "completed",
    });
    await waitFor(() => created.backgroundTasks?.["agent-older-usage"]?.status === "completed");
    expect(contextUsage).toHaveBeenCalledTimes(1);

    const secondPrompt = sendPrompt(created.id, "foreground successor");
    const followUp = await input.next();
    const followUpUuid = (followUp.value as SDKUserMessage).uuid;
    await firstPrompt;

    // The notification's continuation answers before the follow-up. Its result
    // names other input, so it is discarded before differencing or querying
    // context, and the follow-up keeps running.
    call.push({
      type: "result",
      subtype: "success",
      user_message_uuid: "notification-older",
      result_index: 1,
      modelUsage: {
        "claude-mock": {
          inputTokens: 30,
          outputTokens: 60,
          cacheReadInputTokens: 210,
          contextWindow: 1_000,
        },
      },
      total_cost_usd: 1.5,
    });
    await call.consumed();
    await flushMicrotasks();
    expect(contextUsage).toHaveBeenCalledTimes(1);
    expect(created.status).toBe("running");
    expect(created.claudeUsageBaseline).toMatchObject({ input: 10, cost: 0.5 });
    expect(created.usage).toMatchObject({ inputTokens: 10, sessionTokens: 100, costUsd: 0.5 });

    call.push({
      type: "result",
      subtype: "success",
      user_message_uuid: followUpUuid,
      result_index: 2,
      modelUsage: {
        "claude-mock": {
          inputTokens: 50,
          outputTokens: 100,
          cacheReadInputTokens: 350,
          contextWindow: 1_000,
        },
      },
      total_cost_usd: 2.5,
    });
    call.finish();
    await secondPrompt;

    // One process reports running totals. The session total is that total;
    // this turn is what it grew by since the last result the session counted,
    // continuation included.
    expect(contextUsage).toHaveBeenCalledTimes(2);
    expect(created.usage).toMatchObject({
      inputTokens: 50,
      sessionTokens: 500,
      costUsd: 2.5,
      lastTurnTokens: 400,
    });
    expect(created.status).toBe("idle");
  });

  test("does not let an aborted result handler reassert a hold or clobber a restart", async () => {
    let resolveUsage!: (value: unknown) => void;
    let usageRequestStarted = false;
    queryControlOverrides.getContextUsage = mock(() => {
      usageRequestStarted = true;
      return new Promise<unknown>((resolve) => {
        resolveUsage = resolve;
      });
    });

    const created = createSession("abort held result");
    track(created.id);
    const { events, stop } = captureEvents();
    const firstPrompt = sendPrompt(created.id, "delegate then abort");
    const firstCall = await nextQueryCall();
    try {
      firstCall.push({
        type: "system",
        subtype: "task_started",
        task_id: "agent-aborted",
        description: "Wait for usage",
      });
      firstCall.push({
        type: "result",
        subtype: "success",
        modelUsage: {
          "claude-mock": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 },
        },
      });
      await waitFor(() => usageRequestStarted);

      expect(abortSession(created.id)).toBe(true);
      delete queryControlOverrides.getContextUsage;
      const secondPrompt = sendPrompt(created.id, "restart immediately");
      await expect(nextQueryCall(30)).rejects.toThrow();
      resolveUsage({ totalTokens: 2, maxTokens: 200_000, percentage: 0.001 });
      await firstPrompt;
      const secondCall = await nextQueryCall();

      const hooks = firstCall.options.hooks as Record<
        string,
        Array<{ hooks: Array<(input: Record<string, unknown>) => Promise<unknown>> }>
      >;
      const verifyStaleHooks = async () => {
        const tasksBefore = created.backgroundTasks;
        for (const event of ["SubagentStart", "SubagentStop", "TaskCreated", "TaskCompleted"]) {
          await hooks[event]![0]!.hooks[0]!({
            hook_event_name: event,
            agent_id: "late-aborted",
            task_id: "late-aborted",
            task_subject: "Late work",
            agent_type: "Explore",
            stop_hook_active: false,
            agent_transcript_path: "/tmp/late-aborted.jsonl",
          });
        }
        expect(created.backgroundTasks).toBe(tasksBefore);
        expect(created.abortController).toBe(secondCall.options.abortController);
        expect(created.queryControl).toBeDefined();
        expect(created.status).toBe("running");
      };
      await verifyStaleHooks();

      expect(getSession(created.id)?.status).toBe("running");
      expect(getSession(created.id)?.abortController).toBe(secondCall.options.abortController);
      expect(getSession(created.id)?.completionBlockedByBackgroundTasks).toBe(false);
      const abortedIdleIndex = events.findIndex(
        (event) =>
          event.type === "session.idle" && (event.data as { aborted?: boolean }).aborted === true,
      );
      expect(abortedIdleIndex).toBeGreaterThanOrEqual(0);
      expect(
        events
          .slice(abortedIdleIndex + 1)
          .some(
            (event) =>
              (event.data as { completionBlockedByBackgroundTasks?: boolean })
                .completionBlockedByBackgroundTasks === true,
          ),
      ).toBe(false);

      secondCall.push({ type: "result", subtype: "success" });
      secondCall.finish();
      await secondPrompt;
      expect(getSession(created.id)?.status).toBe("idle");
      expect(getSession(created.id)?.completionBlockedByBackgroundTasks).toBe(false);
    } finally {
      stop();
    }
  });

  test.each(["refresh", "context"])(
    "retains live tasks when a follow-up joins during %s settlement",
    async (stage) => {
      let resolveUsage!: (value: unknown) => void;
      let usageRequestStarted = false;
      // Only the released turn's request is held; the follow-up runs on the
      // same process, so its own request is answered at once.
      const holdUsage = mock(() => {
        if (usageRequestStarted) {
          return Promise.resolve({ totalTokens: 2, maxTokens: 200_000, percentage: 0.001 });
        }
        usageRequestStarted = true;
        return new Promise<unknown>((resolve) => {
          resolveUsage = resolve;
        });
      });
      if (stage === "context") queryControlOverrides.getContextUsage = holdUsage;
      else {
        let calls = 0;
        queryControlOverrides.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET = mock(
          () => {
            // The startup refresh answers; the final refresh is held.
            if (++calls === 1) return Promise.resolve({});
            return holdUsage();
          },
        );
      }
      const created = createSession("superseded held input");
      track(created.id);
      const promptPromise = sendPrompt(created.id, "delegate then supersede");
      const call = await nextQueryCall();
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      expect((await input.next()).done).toBe(false);
      call.push({
        type: "system",
        subtype: "task_started",
        task_id: "agent-superseded",
        description: "Wait for usage",
      });
      call.push({
        type: "result",
        subtype: "success",
        modelUsage: { "claude-mock": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 } },
      });
      await waitFor(() => usageRequestStarted);
      const staleSettlement = created.finishTurnInputIfSettled;
      const baseline = created.claudeUsageBaseline;
      const usage = created.usage;
      const control = taskControl(created, "agent-superseded");
      // Force foreground release at this asynchronous boundary so a real
      // follow-up dispatch can exercise both post-await ownership checks.
      created.status = "idle";
      created.abortController = undefined;
      const successorPrompt = sendPrompt(created.id, "foreground successor");
      expect((await input.next()).done).toBe(false);
      await expect(nextQueryCall(50)).rejects.toThrow();
      await promptPromise;
      const successorController = created.abortController;
      expect(successorController).toBeDefined();
      // The superseded turn's settlement no longer owns the input: closing it
      // would end the follow-up's conversation and kill the running agent.
      staleSettlement!();
      let inputClosed = false;
      const inputCompletion = input.next().then((result) => {
        inputClosed = result.done === true;
        return result;
      });
      resolveUsage({ totalTokens: 2, maxTokens: 200_000, percentage: 0.001 });
      call.push({
        type: "system",
        subtype: "task_progress",
        task_id: "agent-superseded",
        description: "After ownership check",
      });
      await waitFor(
        () =>
          created.backgroundTasks?.["agent-superseded"]?.description === "After ownership check",
      );
      expect(inputClosed).toBe(false);
      expect(call.isClosed()).toBe(false);
      expect(taskControl(created, "agent-superseded")).toBe(control);
      expect(created.backgroundTasks?.["agent-superseded"]?.status).toBe("running");
      expect(created.claudeUsageBaseline).toBe(baseline);
      expect(created.usage).toBe(usage);
      expect(created.status).toBe("running");
      expect(created.queryControl).toBe(control);
      expect(created.abortController).toBe(successorController);
      call.push({
        type: "system",
        subtype: "task_notification",
        task_id: "agent-superseded",
        status: "completed",
      });
      call.push({ type: "result", subtype: "success" });
      expect(await inputCompletion).toEqual({ done: true, value: undefined });
      call.finish();
      await successorPrompt;
      expect(created.status).toBe("idle");
    },
  );

  test("deleting a session closes its retained background runtime", async () => {
    const created = createSession("delete retained background runtime");
    track(created.id);
    const { stop } = captureEvents();
    const promptPromise = sendPrompt(created.id, "delegate then abort");
    const call = await nextQueryCall();
    try {
      call.push({
        type: "system",
        subtype: "task_started",
        task_id: "agent-abort-held",
        description: "Keep the turn open",
      });
      call.push({
        type: "result",
        subtype: "success",
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {
          "claude-mock": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 },
        },
      });
      await waitFor(() => created.status === "idle");

      expect(deleteSession(created.id)).toBe(true);
      call.finish();
      await promptPromise;
      expect(getSession(created.id)).toBeUndefined();
    } finally {
      stop();
    }
  });

  test("settles retained tasks when their provider stream fails", async () => {
    const created = createSession("failed held result");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "delegate then fail");
    const call = await nextQueryCall();

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-failed",
      description: "Fail after result",
    });
    call.push({
      type: "result",
      subtype: "success",
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {
        "claude-mock": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 },
      },
    });
    await waitFor(() => getSession(created.id)?.status === "idle");

    call.fail(new Error("provider stream disconnected"));
    await expect(promptPromise).rejects.toThrow("provider stream disconnected");
    expect(getSession(created.id)?.status).toBe("idle");
    expect(getSession(created.id)?.completionBlockedByBackgroundTasks).toBe(false);
    expect(getSession(created.id)?.backgroundTasks?.["agent-failed"]?.status).toBe("killed");
  });

  test("clears unresolved Bash candidates and settles live tasks when the stream dies", async () => {
    const created = createSession("stream death with a pending candidate");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "background one command and run another");
    const call = await nextQueryCall();

    call.push({
      type: "assistant",
      message: {
        id: "assistant-candidate-and-task",
        content: [
          {
            type: "tool_use",
            id: "dying-background",
            name: "Bash",
            input: { command: "bun run test", run_in_background: true },
          },
          {
            type: "tool_use",
            id: "dying-candidate",
            name: "Bash",
            input: { command: "echo still running" },
          },
        ],
      },
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");
    // One live provisional task and one still-unresolved candidate, both owned
    // by the query that is about to die.
    expect(created.backgroundTasks?.["pending-bash:dying-background"]?.status).toBe("running");
    const runtime = created.claudeRuntime!;
    expect(runtime.tasks.candidates.has("dying-candidate")).toBe(true);

    call.fail(new Error("provider stream disconnected"));
    await expect(promptPromise).rejects.toThrow("provider stream disconnected");

    // A handle that can only fail must not be retained: the candidate is
    // dropped and the task it owned is settled rather than wedged at running.
    expect(created.claudeRuntime).toBeUndefined();
    expect(runtime.tasks.candidates.size).toBe(0);
    expect(created.backgroundTasks?.["pending-bash:dying-background"]).toMatchObject({
      status: "killed",
      error: "The Claude session that owned this task ended before it reported a result",
    });
    expect(runtime.tasks.live.size).toBe(0);
  });

  test.each([
    ["tool result", false],
    ["tool result", true],
    ["task_started", false],
  ] as const)(
    "keeps a Bash launch live when confirmed by %s (first preference write fails: %s)",
    async (confirmation, failFirst) => {
      await withTemporaryClaudeHome("claude-bash-launch-", async (home) => {
        const created = createSession("structured background launch");
        track(created.id);
        const promptPromise = sendPrompt(created.id, "run the suite in the background");
        const call = await nextQueryCall();

        call.push({
          type: "system",
          subtype: "init",
          session_id: PERSISTED_SDK_ID,
          mcp_servers: [],
        });
        await call.consumed();
        const shellHook = call.options.hooks?.PreToolUse?.find(
          ({ matcher }) => matcher === "^Bash$",
        );
        expect(shellHook).toBeDefined();
        await shellHook!.hooks[0]!(
          {
            hook_event_name: "PreToolUse",
            session_id: PERSISTED_SDK_ID,
            transcript_path: "",
            cwd: "/workspace",
            tool_name: "Bash",
            tool_use_id: "bash-tool-1",
            tool_input: { command: "bun run test" },
          },
          "bash-tool-1",
          { signal: new AbortController().signal },
        );
        await settleSessionPreferenceWritesForTesting();

        const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
        expect((await input.next()).done).toBe(false);
        let inputClosed = false;
        const inputCompletion = input.next().then((result) => {
          inputClosed = result.done === true;
          return result;
        });

        call.push({
          type: "assistant",
          message: {
            id: "assistant-background-bash",
            content: [
              {
                type: "tool_use",
                id: "bash-tool-1",
                name: "Bash",
                input: {
                  command: "bun run test",
                  description: "Run the full test suite",
                  run_in_background: true,
                },
              },
            ],
          },
        });
        await call.consumed();
        await settleSessionPreferenceWritesForTesting();
        expect((await readSessionPreferences(PERSISTED_SDK_ID))?.shellTaskDetails).toBeUndefined();
        const launch = {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "bash-tool-1",
                content: "Command running in background with ID: bash-task-1",
              },
            ],
          },
          parent_tool_use_id: null,
          tool_use_result: {
            stdout: "",
            stderr: "",
            interrupted: false,
            backgroundTaskId: "bash-task-1",
          },
        };
        const confirmLaunch = () =>
          call.push(
            confirmation === "tool result"
              ? launch
              : {
                  type: "system",
                  subtype: "task_started",
                  task_id: "bash-task-1",
                  tool_use_id: "bash-tool-1",
                  patch: { is_backgrounded: true },
                },
          );
        if (failFirst) {
          await blockClaudeConfigDir(home);
          confirmLaunch();
        } else {
          const started = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          setBeforeOwnedFilePublishForTesting(() => {
            started.resolve();
            return release.promise;
          });
          try {
            confirmLaunch();
            await started.promise;
            expect(created.backgroundTasks?.["bash-task-1"]).toBeUndefined();
            expect(created.backgroundTasks?.["pending-bash:bash-tool-1"]?.status).toBe("running");
            expect(
              (await readSessionPreferences(PERSISTED_SDK_ID))?.shellTaskDetails,
            ).toBeUndefined();
          } finally {
            setBeforeOwnedFilePublishForTesting(null);
            release.resolve();
          }
          await call.consumed();
          expect((await readSessionPreferences(PERSISTED_SDK_ID))?.shellTaskDetails).toContainEqual(
            {
              toolUseId: "bash-tool-1",
              command: "bun run test",
            },
          );

          mockSdkGetSessionMessages.mockImplementation(async () => [
            {
              type: "system",
              uuid: "restored-bash-launch",
              session_id: PERSISTED_SDK_ID,
              parent_tool_use_id: null,
              message: {
                type: "system",
                subtype: "task_started",
                task_id: "bash-task-1",
                tool_use_id: "bash-tool-1",
                task_type: "local_bash",
              },
            },
          ]);
          const restored = await materializePersistedSession();
          expect(restored).not.toBe(created);
          await hydratePersistedSessionMessages(restored.id);
          expect(restored.backgroundTasks?.["bash-task-1"]?.command).toBe("bun run test");
        }
        // The real incident delivered the result before task_started. The
        // structured Bash result must already make the task live, otherwise this
        // result closes stdin and the CLI sends SIGTERM to the test process.
        call.push({
          type: "result",
          subtype: "success",
          usage: { input_tokens: 1, output_tokens: 1 },
          modelUsage: {
            "claude-mock": {
              inputTokens: 1,
              outputTokens: 1,
              contextWindow: 200_000,
            },
          },
        });
        await waitFor(
          () =>
            getSession(created.id)?.backgroundTasks?.["bash-task-1"]?.status === "running" &&
            getSession(created.id)?.usage !== undefined,
        );

        expect(getSession(created.id)?.backgroundTasks?.["bash-task-1"]).toMatchObject({
          toolUseId: "bash-tool-1",
          command: "bun run test",
          description: "Run the full test suite",
          status: "running",
          isBackgrounded: true,
        });
        expect(inputClosed).toBe(false);
        expect(getSession(created.id)?.status).toBe("idle");

        const expectedDetails = { toolUseId: "bash-tool-1", command: "bun run test" };
        await settleSessionPreferenceWritesForTesting();
        if (failFirst) {
          await rm(join(home, ".claude"));
          expect(
            (await readSessionPreferences(PERSISTED_SDK_ID))?.shellTaskDetails,
          ).toBeUndefined();
        } else {
          expect((await readSessionPreferences(PERSISTED_SDK_ID))?.shellTaskDetails).toContainEqual(
            expectedDetails,
          );
        }

        // A late level edge enriches/reconciles the provisional launch without
        // closing the turn or losing correlation.
        call.push({
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            {
              task_id: "bash-task-1",
              task_type: "bash",
              description: "Run the full test suite",
            },
          ],
        });
        await waitFor(
          () => getSession(created.id)?.backgroundTasks?.["bash-task-1"]?.status === "running",
        );
        expect(inputClosed).toBe(false);

        call.push({
          type: "system",
          subtype: "task_notification",
          task_id: "bash-task-1",
          tool_use_id: "bash-tool-1",
          status: "completed",
          summary: "Tests passed",
        });
        pushSuccessfulContinuationResult(call);
        await waitFor(() => inputClosed);
        expect(await inputCompletion).toEqual({ done: true, value: undefined });

        call.finish();
        await promptPromise;
        await settleSessionPreferenceWritesForTesting();
        expect((await readSessionPreferences(PERSISTED_SDK_ID))?.shellTaskDetails).toContainEqual(
          expectedDetails,
        );
        expect(getSession(created.id)?.status).toBe("idle");
        expect(getSession(created.id)?.backgroundTasks?.["bash-task-1"]?.status).toBe("completed");
      });
    },
  );

  /**
   * The SDK documents the level signal as preceding the edge bookend ("in
   * practice the level precedes them"), so the empty `background_tasks_changed`
   * lands while the released turn still owes its "I'll report back" reply.
   * Treating it as permission to tear down closed the CLI and stdin, and the
   * `task_notification` that would have resumed the model was delivered to a
   * dead process.
   */
  async function releaseTurnHoldingOneBackgroundTask(title: string) {
    const created = createSession(title);
    track(created.id);
    const promptPromise = sendPrompt(created.id, "run the suite in the background", {
      requestId: "background-report",
    });
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    const closedState = { inputClosed: false };
    void input.next().then((result) => {
      closedState.inputClosed = result.done === true;
      return result;
    });

    call.push({
      type: "assistant",
      message: {
        id: "assistant-level-first",
        content: [
          {
            type: "tool_use",
            id: "bash-tool-lf",
            name: "Bash",
            input: { command: "bun run test", run_in_background: true },
          },
        ],
      },
    });
    call.push({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "bash-tool-lf",
            content: "Command running in background with ID: bash-task-lf",
          },
        ],
      },
      parent_tool_use_id: null,
      tool_use_result: { backgroundTaskId: "bash-task-lf" },
    });
    call.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        {
          task_id: "bash-task-lf",
          task_type: "bash",
          description: "Run the full test suite",
        },
      ],
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => getSession(created.id)?.status === "idle");
    expect(closedState.inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);
    return { created, call, promptPromise, closedState };
  }

  test("an empty level signal before the edge keeps the CLI alive for the continuation", async () => {
    const { created, call, promptPromise, closedState } =
      await releaseTurnHoldingOneBackgroundTask("level before edge");

    call.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
    });
    await waitFor(() => getSession(created.id)?.backgroundTasks?.["bash-task-lf"] === undefined);
    expect(getSession(created.id)?.retainedContinuationRequestIds?.has("background-report")).toBe(
      true,
    );

    // Liveness is honest: the task is out of the live set, so no stale running
    // indicator can wedge. But the continuation has not arrived, so neither the
    // CLI nor its stdin may be torn down.
    expect(closedState.inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "bash-task-lf",
      tool_use_id: "bash-tool-lf",
      status: "completed",
      summary: "Tests passed",
    });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-level-first-continuation",
        content: [{ type: "text", text: "The suite finished; here is the report." }],
      },
    });

    // The resumed root loop reclaims the foreground so the UI shows the report
    // being written rather than a session that silently stayed idle.
    await waitFor(() => getSession(created.id)?.status === "running");
    expect(getSession(created.id)?.retainedContinuationRequestIds).toBeUndefined();

    // The edge settles the task the level had already dropped, and the parked
    // snapshot supplies the description the edge itself never carries.
    expect(getSession(created.id)?.backgroundTasks?.["bash-task-lf"]).toMatchObject({
      status: "completed",
      description: "Run the full test suite",
      toolUseId: "bash-tool-lf",
    });

    // Closing held input ends the stream, which is what publishes the real idle
    // edge for the reclaimed turn.
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => closedState.inputClosed);
    call.finish();
    await promptPromise;
    expect(getSession(created.id)?.status).toBe("idle");
    expect(
      getSession(created.id)?.messages.some((message) =>
        message.parts.some(
          (part) => part.type === "text" && part.content.includes("here is the report"),
        ),
      ),
    ).toBe(true);
  });

  test("a terminal task_updated before the edge keeps the CLI alive for the continuation", async () => {
    const { created, call, promptPromise, closedState } =
      await releaseTurnHoldingOneBackgroundTask("patch before edge");

    // The SDK's documented order for a finishing task: the terminal patch, then
    // the notification, then the level. The patch lands first, while the CLI is
    // queueing the notification it will answer.
    call.push({
      type: "system",
      subtype: "task_updated",
      task_id: "bash-task-lf",
      patch: { status: "completed", end_time: Date.now() },
    });
    await waitFor(
      () => getSession(created.id)?.backgroundTasks?.["bash-task-lf"]?.status === "completed",
    );
    expect(getSession(created.id)?.retainedContinuationRequestIds?.has("background-report")).toBe(
      true,
    );
    expect(closedState.inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "bash-task-lf",
      tool_use_id: "bash-tool-lf",
      status: "completed",
      summary: "Tests passed",
    });
    call.push({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-patch-first-continuation",
        content: [{ type: "text", text: "The suite finished; here is the report." }],
      },
    });
    await waitFor(() => getSession(created.id)?.status === "running");
    expect(closedState.inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    call.push({ type: "result", subtype: "success" });
    await waitFor(() => closedState.inputClosed);
    call.finish();
    await promptPromise;
    expect(getSession(created.id)?.status).toBe("idle");
  });

  test("the idle window releases a terminal patch with no notification or continuation", async () => {
    const silence = controlSilenceWindow();
    const { created, call, promptPromise, closedState } =
      await releaseTurnHoldingOneBackgroundTask("silent terminal patch");
    const runtime = created.claudeRuntime!;
    expect(ownsTask(created, "bash-task-lf")).toBe(true);

    call.push({
      type: "system",
      subtype: "task_updated",
      task_id: "bash-task-lf",
      patch: { status: "completed", end_time: 1234 },
    });
    await waitFor(() => created.backgroundTasks?.["bash-task-lf"]?.status === "completed");
    expect(ownsTask(created, "bash-task-lf")).toBe(false);
    expect(awaitingContinuation(created)).toBe(true);
    expect(created.retainedContinuationRequestIds?.has("background-report")).toBe(true);
    expect(closedState.inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    // No further SDK frames arrive: the silence bound must release stdin, and
    // with it the process, while preserving the terminal task snapshot.
    silence.elapse();
    await waitFor(() => closedState.inputClosed);
    call.finish();
    await promptPromise;
    expect(created.retainedContinuationRequestIds).toBeUndefined();
    expect(runtime.tasks.live.size).toBe(0);
    expect(created.backgroundTasks?.["bash-task-lf"]).toMatchObject({
      status: "completed",
      endedAt: 1234,
    });
    expect(created.status).toBe("idle");
  });

  test("a terminal patch before the turn releases closes input at its own result", async () => {
    const created = createSession("foreground terminal patch");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "run the suite", {
      requestId: "foreground-patch",
    });
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    call.push({ type: "system", subtype: "task_started", task_id: "foreground-task" });
    call.push({
      type: "system",
      subtype: "task_updated",
      task_id: "foreground-task",
      patch: { status: "completed" },
    });
    await waitFor(() => created.backgroundTasks?.["foreground-task"]?.status === "completed");
    expect(created.status).toBe("running");
    expect(awaitingContinuation(created)).toBe(false);
    expect(created.retainedContinuationRequestIds).toBeUndefined();
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    call.push({ type: "result", subtype: "success" });
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
  });

  test.each(["completed", "failed", "killed"] as const)(
    "a terminal patch does not retain a released query whose prior task status is %s",
    async (status) => {
      const { created, call, promptPromise, closedState } =
        await releaseTurnHoldingOneBackgroundTask(`already ${status} patch`);
      // Keep the owning control to isolate the prior-status guard: without it,
      // the owner guard alone would make a duplicate terminal patch pass.
      created.backgroundTasks!["bash-task-lf"] = {
        ...created.backgroundTasks!["bash-task-lf"]!,
        status,
      };
      expect(taskControl(created, "bash-task-lf")).toBeDefined();
      call.push({
        type: "system",
        subtype: "task_updated",
        task_id: "bash-task-lf",
        patch: { status, end_time: 1234 },
      });
      await waitFor(() => created.backgroundTasks?.["bash-task-lf"]?.endedAt === 1234);
      expect(awaitingContinuation(created)).toBe(false);
      expect(created.retainedContinuationRequestIds).toBeUndefined();
      await waitFor(() => closedState.inputClosed);
      call.finish();
      await promptPromise;
      expect(created.status).toBe("idle");
      expect(created.backgroundTasks?.["bash-task-lf"]?.status).toBe(status);
    },
  );

  test("a terminal patch for a task its CLI does not own does not retain the released query", async () => {
    const { created, call, promptPromise, closedState } = await releaseTurnHoldingOneBackgroundTask(
      "foreign owner terminal patch",
    );
    // The task is still live and this turn is released; only ownership differs.
    created.claudeRuntime!.tasks.live.delete("bash-task-lf");
    call.push({
      type: "system",
      subtype: "task_updated",
      task_id: "bash-task-lf",
      patch: { status: "completed" },
    });
    await waitFor(() => created.backgroundTasks?.["bash-task-lf"]?.status === "completed");
    expect(awaitingContinuation(created)).toBe(false);
    expect(created.retainedContinuationRequestIds).toBeUndefined();
    await waitFor(() => closedState.inputClosed);
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
  });

  test("a first concrete terminal patch rekeys and retains provisional-only ownership until continuation settles", async () => {
    const created = createSession("provisional terminal patch");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "run the suite in the background", {
      requestId: "provisional-patch-report",
    });
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    call.push({
      type: "assistant",
      message: {
        id: "assistant-provisional-patch",
        content: [
          {
            type: "tool_use",
            id: "bash-provisional-patch",
            name: "Bash",
            input: {
              command: "bun run test",
              description: "Run the full test suite",
              run_in_background: true,
            },
          },
        ],
      },
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");
    const provisionalId = "pending-bash:bash-provisional-patch";
    expect(ownsTask(created, provisionalId)).toBe(true);
    expect(created.backgroundTasks?.[provisionalId]?.status).toBe("running");
    expect(created.backgroundTasks?.["concrete-patch-task"]).toBeUndefined();
    expect(ownsTask(created, "concrete-patch-task")).toBe(false);

    // No tool result, start or progress frame ever assigned the concrete id.
    // The terminal patch must obtain its owner from the provisional record.
    call.push({
      type: "system",
      subtype: "task_updated",
      task_id: "concrete-patch-task",
      tool_use_id: "bash-provisional-patch",
      patch: { status: "completed", end_time: 1234 },
    });
    await waitFor(() => created.backgroundTasks?.["concrete-patch-task"]?.status === "completed");
    expect(created.backgroundTasks?.[provisionalId]).toBeUndefined();
    expect(created.claudeRuntime?.tasks.live.size ?? 0).toBe(0);
    expect(created.claudeRuntime?.tasks.candidates.size ?? 0).toBe(0);
    expect(created.backgroundTasks?.["concrete-patch-task"]).toMatchObject({
      id: "concrete-patch-task",
      toolUseId: "bash-provisional-patch",
      description: "Run the full test suite",
      status: "completed",
      endedAt: 1234,
    });
    expect(awaitingContinuation(created)).toBe(true);
    expect(created.retainedContinuationRequestIds?.has("provisional-patch-report")).toBe(true);
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "concrete-patch-task",
      tool_use_id: "bash-provisional-patch",
      status: "completed",
      summary: "Tests passed",
    });
    call.push({
      type: "assistant",
      message: {
        id: "assistant-provisional-patch-report",
        content: [{ type: "text", text: "The provisional suite finished." }],
      },
    });
    await waitFor(() => created.status === "running");
    expect(awaitingContinuation(created)).toBe(false);
    expect(created.retainedContinuationRequestIds).toBeUndefined();
    expect(created.queryControl).toBe(created.claudeRuntime?.control);
    expect(inputClosed).toBe(false);
    expect(call.isClosed()).toBe(false);

    call.push({ type: "result", subtype: "success" });
    await waitFor(() => inputClosed);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
    expect(created.queryControl).toBeUndefined();
    expect(created.backgroundTasks?.["concrete-patch-task"]?.status).toBe("completed");
    expect(
      created.messages.some((message) =>
        message.parts.some(
          (part) =>
            part.type === "text" && part.content.includes("The provisional suite finished."),
        ),
      ),
    ).toBe(true);
  });

  test("the idle window still releases a CLI parked by a level signal", async () => {
    const created = createSession("level before edge, no continuation");
    track(created.id);
    const silence = controlSilenceWindow();
    const promptPromise = sendPrompt(created.id, "run the suite in the background", {
      requestId: "watchdog-report",
    });
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    const inputCompletion = input.next();

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-parked",
      description: "Parked task",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    call.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
    });
    await waitFor(() => (created.claudeRuntime?.tasks.settling.size ?? 0) > 0);
    const runtime = created.claudeRuntime!;

    // The edge never arrives. The idle window must release the held input
    // and, once the process is gone, the parked snapshot rather than strand
    // the CLI child and its metadata for the lifetime of the bridge.
    silence.elapse();
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await waitFor(() => runtime.tasks.settling.size === 0);
    expect(awaitingContinuation(created)).toBe(false);
    expect(created.retainedContinuationRequestIds).toBeUndefined();
    await promptPromise;
  });

  test("a level signal mid-turn does not park or retain anything", async () => {
    const created = createSession("level while still running");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "run work in the background");
    const call = await nextQueryCall();

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "agent-midturn",
      description: "Mid-turn task",
    });
    await waitFor(() => created.backgroundTasks?.["agent-midturn"]?.status === "running");

    // No result has been published, so the turn was never released: the query
    // still owns the foreground and needs no continuation bookkeeping.
    call.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [],
    });
    await waitFor(() => created.backgroundTasks?.["agent-midturn"] === undefined);
    expect(created.claudeRuntime?.tasks.settling.size ?? 0).toBe(0);
    expect(awaitingContinuation(created)).toBe(false);
    expect(call.isClosed()).toBe(false);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
    expect(created.status).toBe("idle");
  });

  test("holds from Bash intent before result and recovers an omitted structured task id", async () => {
    const created = createSession("provisional background launch");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "start the suite in the background");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    call.push({
      type: "assistant",
      message: {
        id: "assistant-provisional-bash",
        content: [
          {
            type: "tool_use",
            id: "bash-tool-provisional",
            name: "Bash",
            input: {
              command: "bun run test",
              description: "Run tests provisionally",
              run_in_background: true,
            },
          },
        ],
      },
    });
    call.push({
      type: "result",
      subtype: "success",
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {
        "claude-mock": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 },
      },
    });
    await waitFor(() => getSession(created.id)?.status === "idle");

    expect(inputClosed).toBe(false);
    expect(
      getSession(created.id)?.backgroundTasks?.["pending-bash:bash-tool-provisional"],
    ).toMatchObject({
      toolUseId: "bash-tool-provisional",
      status: "running",
    });

    // The live CLI has occasionally omitted SDKUserMessage.tool_use_result.
    // Exact built-in Bash correlation makes its provider result label a safe
    // fallback and replaces the provisional id without a liveness gap.
    call.push({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "bash-tool-provisional",
            content: "Command running in background with ID: bash-task-fallback",
          },
        ],
      },
      parent_tool_use_id: null,
    });
    await waitFor(
      () => getSession(created.id)?.backgroundTasks?.["bash-task-fallback"]?.status === "running",
    );
    expect(
      getSession(created.id)?.backgroundTasks?.["pending-bash:bash-tool-provisional"],
    ).toBeUndefined();
    expect(inputClosed).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "bash-task-fallback",
      tool_use_id: "bash-tool-provisional",
      status: "completed",
    });
    pushSuccessfulContinuationResult(call);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
  });

  test("fails and releases a provisional Bash task when its correlated result fails", async () => {
    await withTemporaryClaudeHome("claude-provisional-failure-", async () => {
      const created = createSession("failed provisional background launch");
      track(created.id);
      const promptPromise = sendPrompt(created.id, "start background work");
      const call = await nextQueryCall();
      call.push({
        type: "system",
        subtype: "init",
        session_id: PERSISTED_SDK_ID,
        mcp_servers: [],
      });
      await call.consumed();
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      expect((await input.next()).done).toBe(false);
      let inputClosed = false;
      const inputCompletion = input.next().then((result) => {
        inputClosed = result.done === true;
        return result;
      });

      call.push({
        type: "assistant",
        message: {
          id: "assistant-failed-provisional",
          content: [
            {
              type: "tool_use",
              id: "bash-failed-provisional",
              name: "Bash",
              input: { command: "bun run test", run_in_background: true },
            },
          ],
        },
      });
      call.push({ type: "result", subtype: "success" });
      await waitFor(() => created.status === "idle");
      expect(inputClosed).toBe(false);
      const toolUseId = "bash-failed-provisional";
      const hookInput = {
        session_id: PERSISTED_SDK_ID,
        transcript_path: "",
        cwd: "/workspace",
        tool_name: "Bash",
        tool_use_id: toolUseId,
        tool_input: { command: "bun run test" },
      };
      const hookOptions = { signal: new AbortController().signal };
      const hooks = call.options.hooks;
      await hooks?.PreToolUse?.find(({ matcher }) => matcher === "^Bash$")?.hooks[0]?.(
        { ...hookInput, hook_event_name: "PreToolUse" },
        toolUseId,
        hookOptions,
      );
      await hooks?.PostToolUseFailure?.find(({ matcher }) => matcher === "^Bash$")?.hooks[0]?.(
        { ...hookInput, hook_event_name: "PostToolUseFailure", error: "Exit code 2\nboom" },
        toolUseId,
        hookOptions,
      );

      call.push({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "bash-failed-provisional",
              content: "command failed",
              is_error: true,
            },
          ],
        },
        tool_use_result: { backgroundTaskId: "must-not-launch" },
      });
      await waitFor(() => inputClosed);
      expect(created.backgroundTasks?.["pending-bash:bash-failed-provisional"]).toMatchObject({
        status: "failed",
        command: "bun run test",
        error: "Exit code 2",
        outputTail: "boom",
      });
      expect(created.backgroundTasks?.["must-not-launch"]).toBeUndefined();
      expect(await inputCompletion).toEqual({ done: true, value: undefined });

      call.finish();
      await promptPromise;
      await settleSessionPreferenceWritesForTesting();
      expect((await readSessionPreferences(PERSISTED_SDK_ID))?.shellTaskDetails).toBeUndefined();
    });
  });

  test("rekeys multiple provisional Bash tasks from lifecycle-only evidence", async () => {
    const created = createSession("multiple lifecycle launches");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "start two background commands");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    call.push({
      type: "assistant",
      message: {
        id: "assistant-two-provisionals",
        content: [
          {
            type: "tool_use",
            id: "bash-provisional-one",
            name: "Bash",
            input: {
              command: "bun run test",
              description: "First command",
              run_in_background: true,
            },
          },
          {
            type: "tool_use",
            id: "bash-provisional-two",
            name: "Bash",
            input: {
              command: "bun run build",
              description: "Second command",
              run_in_background: true,
            },
          },
        ],
      },
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");
    expect(Object.keys(created.backgroundTasks ?? {}).sort()).toEqual([
      "pending-bash:bash-provisional-one",
      "pending-bash:bash-provisional-two",
    ]);
    expect(inputClosed).toBe(false);

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "provider-task-one",
      tool_use_id: "bash-provisional-one",
    });
    await waitFor(() => created.backgroundTasks?.["provider-task-one"] !== undefined);
    expect(created.backgroundTasks?.["pending-bash:bash-provisional-one"]).toBeUndefined();
    expect(created.backgroundTasks?.["provider-task-one"]).toMatchObject({
      toolUseId: "bash-provisional-one",
      description: "First command",
      status: "running",
    });

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "provider-task-two",
      tool_use_id: "bash-provisional-two",
      status: "completed",
    });
    await waitFor(() => created.backgroundTasks?.["provider-task-two"]?.status === "completed");
    expect(created.backgroundTasks?.["pending-bash:bash-provisional-two"]).toBeUndefined();
    expect(created.backgroundTasks?.["provider-task-two"]).toMatchObject({
      toolUseId: "bash-provisional-two",
      description: "Second command",
      status: "completed",
    });
    expect(inputClosed).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "provider-task-one",
      tool_use_id: "bash-provisional-one",
      status: "completed",
    });
    pushSuccessfulContinuationResult(call);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
  });

  test.each(["task_progress", "task_updated"])(
    "rekeys a provisional Bash task when %s is the first lifecycle edge",
    async (subtype) => {
      const { session, finish } = await inspectDuringTurn(
        [
          {
            type: "assistant",
            message: {
              id: `assistant-${subtype}`,
              content: [
                {
                  type: "tool_use",
                  id: `tool-${subtype}`,
                  name: "Bash",
                  input: {
                    command: "bun run test",
                    description: `${subtype} command`,
                    run_in_background: true,
                  },
                },
              ],
            },
          },
          {
            type: "system",
            subtype,
            task_id: `task-${subtype}`,
            tool_use_id: `tool-${subtype}`,
            patch: { status: "running" },
          },
        ],
        (state) => state.backgroundTasks?.[`task-${subtype}`] !== undefined,
      );

      expect(session.backgroundTasks?.[`pending-bash:tool-${subtype}`]).toBeUndefined();
      expect(session.backgroundTasks?.[`task-${subtype}`]).toMatchObject({
        toolUseId: `tool-${subtype}`,
        description: `${subtype} command`,
        status: "running",
      });
      await finish();
    },
  );

  test.each([
    [
      "manual structured evidence",
      "Command was manually backgrounded by user with ID: manual-task",
      { backgroundedByUser: true, backgroundTaskId: "manual-task" },
      "manual-task",
    ],
    [
      "the canonical timeout label",
      "Command did not complete within its 120s timeout and was moved to the background (ID: timeout-task). Output is being written.",
      undefined,
      "timeout-task",
    ],
    [
      "array-form text blocks",
      [{ type: "text", text: "Command running in background with ID: array-task" }],
      undefined,
      "array-task",
    ],
    [
      "the alternate task id label",
      "Background task ID: alternate-task",
      undefined,
      "alternate-task",
    ],
  ])(
    "retains a foreground Bash candidate until delayed %s arrives",
    async (_label, content, toolUseResult, taskId) => {
      const created = createSession(`delayed ${taskId}`);
      track(created.id);
      const promptPromise = sendPrompt(created.id, "run a command");
      const call = await nextQueryCall();
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      expect((await input.next()).done).toBe(false);
      let inputClosed = false;
      const inputCompletion = input.next().then((result) => {
        inputClosed = result.done === true;
        return result;
      });

      call.push({
        type: "assistant",
        message: {
          id: `assistant-${taskId}`,
          content: [
            {
              type: "tool_use",
              id: `tool-${taskId}`,
              name: "Bash",
              input: { command: "bun run test" },
            },
          ],
        },
      });
      call.push({ type: "result", subtype: "success" });
      await waitFor(() => created.status === "idle");
      expect(created.backgroundTasks).toBeUndefined();
      expect(inputClosed).toBe(false);

      call.push({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: `tool-${taskId}`,
              content,
            },
          ],
        },
        ...(toolUseResult === undefined ? {} : { tool_use_result: toolUseResult }),
      });
      await waitFor(() => created.backgroundTasks?.[taskId]?.status === "running");
      expect(inputClosed).toBe(false);

      call.push({
        type: "system",
        subtype: "task_notification",
        task_id: taskId,
        tool_use_id: `tool-${taskId}`,
        status: "completed",
      });
      pushSuccessfulContinuationResult(call);
      expect(await inputCompletion).toEqual({ done: true, value: undefined });
      call.finish();
      await promptPromise;
    },
  );

  test.each([
    ["manual backgrounding", { backgroundedByUser: true }],
    ["timeout backgrounding", { timedOutAfterMs: 120_000 }],
  ])(
    "retains missing-id %s evidence until lifecycle supplies the id",
    async (_label, toolUseResult) => {
      const created = createSession("missing background task id");
      track(created.id);
      const promptPromise = sendPrompt(created.id, "run a command");
      const call = await nextQueryCall();
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      expect((await input.next()).done).toBe(false);
      let inputClosed = false;
      const inputCompletion = input.next().then((result) => {
        inputClosed = result.done === true;
        return result;
      });

      call.push({
        type: "assistant",
        message: {
          id: "assistant-missing-background-id",
          content: [
            {
              type: "tool_use",
              id: "tool-missing-background-id",
              name: "Bash",
              input: { command: "bun run test" },
            },
          ],
        },
      });
      call.push({ type: "result", subtype: "success" });
      await waitFor(() => created.status === "idle");
      call.push({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tool-missing-background-id",
              content: "Backgrounding acknowledged without an id",
            },
          ],
        },
        tool_use_result: toolUseResult,
      });
      await Bun.sleep(0);
      expect(created.backgroundTasks).toBeUndefined();
      expect(inputClosed).toBe(false);

      call.push({
        type: "system",
        subtype: "task_started",
        task_id: "late-lifecycle-task",
        tool_use_id: "tool-missing-background-id",
        description: "Late lifecycle task",
      });
      await waitFor(() => created.backgroundTasks?.["late-lifecycle-task"]?.status === "running");
      expect(inputClosed).toBe(false);
      call.push({
        type: "system",
        subtype: "task_notification",
        task_id: "late-lifecycle-task",
        tool_use_id: "tool-missing-background-id",
        status: "completed",
      });
      pushSuccessfulContinuationResult(call);
      expect(await inputCompletion).toEqual({ done: true, value: undefined });
      call.finish();
      await promptPromise;
    },
  );

  // Parallel tool calls arrive as several tool_result blocks in one user
  // message. Judging the message as a whole discarded the background handoff
  // whenever Claude ran two commands at once, releasing the candidate and
  // closing stdin under the process that had just been backgrounded.
  test("keeps a batched Bash result's background handoff and releases only its sibling", async () => {
    const created = createSession("batched parallel Bash results");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "run two commands");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });

    call.push({
      type: "assistant",
      message: {
        id: "assistant-batched-parallel",
        content: [
          {
            type: "tool_use",
            id: "batched-backgrounded",
            name: "Bash",
            input: { command: "bun run test", description: "Slow suite" },
          },
          {
            type: "tool_use",
            id: "batched-foreground",
            name: "Bash",
            input: { command: "echo hi" },
          },
        ],
      },
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");
    expect(created.claudeRuntime?.tasks.candidates.size).toBe(2);

    call.push({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "batched-backgrounded",
            content:
              "Command did not complete within its 120s timeout and was moved to the background (ID: batched-task). Output is being written.",
          },
          { type: "tool_result", tool_use_id: "batched-foreground", content: "hi" },
        ],
      },
    });

    await waitFor(() => created.backgroundTasks?.["batched-task"]?.status === "running");
    expect(created.backgroundTasks?.["batched-task"]).toMatchObject({
      toolUseId: "batched-backgrounded",
      description: "Slow suite",
    });
    // The sibling had no background evidence of its own, so only it is released.
    expect(created.claudeRuntime?.tasks.candidates.size ?? 0).toBe(0);
    expect(inputClosed).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "batched-task",
      tool_use_id: "batched-backgrounded",
      status: "completed",
    });
    pushSuccessfulContinuationResult(call);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await promptPromise;
  });

  test("releases every candidate when a batched message carries no background evidence", async () => {
    const created = createSession("batched foreground Bash results");
    track(created.id);
    const promptPromise = sendPrompt(created.id, "run two commands");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    const inputCompletion = input.next();

    call.push({
      type: "assistant",
      message: {
        id: "assistant-batched-foreground",
        content: [
          { type: "tool_use", id: "plain-a", name: "Bash", input: { command: "echo a" } },
          { type: "tool_use", id: "plain-b", name: "Bash", input: { command: "echo b" } },
        ],
      },
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    call.push({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "plain-a", content: "a" },
          { type: "tool_result", tool_use_id: "plain-b", content: "b" },
        ],
      },
    });

    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    expect(created.claudeRuntime?.tasks.candidates.size ?? 0).toBe(0);
    expect(created.backgroundTasks).toBeUndefined();
    call.finish();
    await promptPromise;
  });

  test("never attributes a batched message's structured task id to one of its blocks", async () => {
    const { session } = await runPromptWithMessages([
      {
        type: "assistant",
        message: {
          id: "assistant-batched-structured",
          content: [
            { type: "tool_use", id: "ambiguous-a", name: "Bash", input: { command: "echo a" } },
            { type: "tool_use", id: "ambiguous-b", name: "Bash", input: { command: "echo b" } },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "ambiguous-a", content: "a" },
            { type: "tool_result", tool_use_id: "ambiguous-b", content: "b" },
          ],
        },
        // One flat object that never names the block it belongs to.
        tool_use_result: { backgroundedByUser: true, backgroundTaskId: "unattributable-task" },
      },
    ]);

    expect(session.backgroundTasks).toBeUndefined();
  });

  test("one CLI owns every task, whichever turn started it", async () => {
    const created = createSession("one runtime for every turn");
    track(created.id);
    const firstPrompt = sendPrompt(created.id, "start background work");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);

    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "first-turn-task",
      description: "Started by the first turn",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");
    const control = taskControl(created, "first-turn-task");
    expect(control).toBe(created.claudeRuntime?.control);

    const secondPrompt = sendPrompt(created.id, "continue while it runs");
    const followUp = await input.next();
    const followUpUuid = (followUp.value as SDKUserMessage).uuid;
    await firstPrompt;
    // The process's level signal names everything it runs: the first turn's
    // task and the follow-up's alike.
    call.push({
      type: "system",
      subtype: "background_tasks_changed",
      tasks: [
        { task_id: "first-turn-task", description: "Started by the first turn" },
        { task_id: "second-turn-task", description: "Started by the follow-up" },
      ],
    });
    await waitFor(() => created.backgroundTasks?.["second-turn-task"] !== undefined);
    expect(taskControl(created, "first-turn-task")).toBe(control);
    expect(taskControl(created, "second-turn-task")).toBe(control);
    expect(created.backgroundTasks?.["first-turn-task"]?.status).toBe("running");

    let inputClosed = false;
    const inputCompletion = input.next().then((result) => {
      inputClosed = result.done === true;
      return result;
    });
    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "second-turn-task",
      status: "completed",
    });
    call.push({
      type: "result",
      subtype: "success",
      user_message_uuid: followUpUuid,
      result_index: 1,
    });
    await waitFor(() => created.status === "idle");
    expect(inputClosed).toBe(false);

    call.push({
      type: "system",
      subtype: "task_notification",
      task_id: "first-turn-task",
      status: "completed",
    });
    pushSuccessfulContinuationResult(call);
    expect(await inputCompletion).toEqual({ done: true, value: undefined });
    call.finish();
    await secondPrompt;
    expect(created.backgroundTasks?.["first-turn-task"]?.status).toBe("completed");
    expect(created.backgroundTasks?.["second-turn-task"]?.status).toBe("completed");
  });

  test("stopping an earlier turn's task reaches the CLI a follow-up is running on", async () => {
    const stopTask = mock(async (_taskId: string) => {});
    queryControlOverrides.stopTask = stopTask;
    const created = createSession("stop across turns");
    track(created.id);
    const firstPrompt = sendPrompt(created.id, "start background work");
    const call = await nextQueryCall();
    const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
    expect((await input.next()).done).toBe(false);
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "shared-task",
      description: "Started by the first turn",
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => created.status === "idle");

    const secondPrompt = sendPrompt(created.id, "continue while it runs");
    expect((await input.next()).done).toBe(false);
    await firstPrompt;

    expect(await stopBackgroundTask(created.id, "shared-task")).toEqual({ ok: true });
    expect(stopTask).toHaveBeenCalledWith("shared-task");
    expect(created.backgroundTasks?.["shared-task"]?.status).toBe("killed");
    // The follow-up still owns the process; stopping a task does not end it.
    expect(created.status).toBe("running");
    expect(call.isClosed()).toBe(false);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await secondPrompt;
    expect(created.status).toBe("idle");
  });

  test.each([
    ["an MCP tool", "mcp_build_run"],
    ["a dynamic tool", "CustomBackgroundRunner"],
  ])("does not mistake %s structured output for a Bash launch", async (_label, toolName) => {
    const { session } = await runPromptWithMessages([
      {
        type: "assistant",
        message: {
          id: `assistant-${toolName}`,
          content: [
            {
              type: "tool_use",
              id: "colliding-tool",
              name: toolName,
              input: { run_in_background: true },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "colliding-tool",
              content: "arbitrary third-party output",
            },
          ],
        },
        tool_use_result: { backgroundTaskId: "collision" },
      },
    ]);

    expect(session.backgroundTasks).toBeUndefined();
  });

  test("requires structured evidence that the correlated Bash invocation backgrounded", async () => {
    const { session } = await runPromptWithMessages([
      {
        type: "assistant",
        message: {
          id: "assistant-foreground-bash",
          content: [
            {
              type: "tool_use",
              id: "foreground-bash",
              name: "Bash",
              input: { command: "bun test" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "foreground-bash",
              content: "done",
            },
          ],
        },
        tool_use_result: { backgroundTaskId: "unvouched-task" },
      },
    ]);

    expect(session.backgroundTasks).toBeUndefined();
  });

  // A foreground Bash tool_result *is* the command's stdout. Without provider
  // intent the label may only be believed when it is the whole result, or any
  // command that prints one (`cat` of a doc, a build log) mints a task nothing
  // will ever settle — pinning the CLI process and the session transcript.
  test.each([
    ["an embedded label", "the docs say Command running in background with ID: fake-task"],
    [
      "a line-leading label inside multi-line output",
      "reading notes\nBackground task ID: fake-task\ndone",
    ],
    [
      "a label on the last line of output",
      "build ok\nCommand running in background with ID: fake-task",
    ],
    [
      "a label in one of several text blocks",
      [
        { type: "text", text: "header" },
        { type: "text", text: "Background task ID: fake-task" },
      ],
    ],
    ["a label preceded by output on the same line", "  done. Background task ID: fake-task"],
  ])("does not parse %s from ordinary Bash output", async (_label, content) => {
    const { session } = await runPromptWithMessages([
      {
        type: "assistant",
        message: {
          id: "assistant-foreground-doc-output",
          content: [
            {
              type: "tool_use",
              id: "foreground-doc-output",
              name: "Bash",
              input: { command: "printf docs" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "foreground-doc-output",
              content,
            },
          ],
        },
      },
    ]);

    expect(session.backgroundTasks).toBeUndefined();
    // The CLI that held the candidate has gone, and with it the candidate.
    expect(session.claudeRuntime).toBeUndefined();
  });

  test("still accepts a provider label that is the entire tool result", async () => {
    const { session } = await runPromptWithMessages([
      {
        type: "assistant",
        message: {
          id: "assistant-foreground-exclusive-label",
          content: [
            {
              type: "tool_use",
              id: "foreground-exclusive-label",
              name: "Bash",
              input: { command: "printf docs" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "foreground-exclusive-label",
              content: "\n  Background task ID: real-task  \n",
            },
          ],
        },
      },
    ]);

    expect(session.backgroundTasks?.["real-task"]).toMatchObject({
      toolUseId: "foreground-exclusive-label",
      description: "printf docs",
    });
  });

  test("still parses an embedded label once provider intent is structured", async () => {
    const { session } = await runPromptWithMessages([
      {
        type: "assistant",
        message: {
          id: "assistant-structured-intent-embedded-label",
          content: [
            {
              type: "tool_use",
              id: "structured-intent-embedded-label",
              name: "Bash",
              input: { command: "bun run test" },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "structured-intent-embedded-label",
              content: "partial output\nCommand running in background with ID: trusted-task",
            },
          ],
        },
        tool_use_result: { timedOutAfterMs: 120_000 },
      },
    ]);

    expect(session.backgroundTasks?.["trusted-task"]).toMatchObject({
      toolUseId: "structured-intent-embedded-label",
    });
  });

  test.each([
    ["null structured output", null],
    ["array structured output", [{ backgroundTaskId: "array-task" }]],
    ["missing task id", { stdout: "" }],
    ["non-string task id", { backgroundTaskId: 42 }],
    ["blank task id", { backgroundTaskId: "   " }],
    ["control character in task id", { backgroundTaskId: "bad\ntask" }],
    ["oversized task id", { backgroundTaskId: "x".repeat(513) }],
  ])("ignores %s in a Bash tool result", async (_label, toolUseResult) => {
    const { session } = await runPromptWithMessages([
      {
        type: "assistant",
        message: {
          id: "assistant-malformed-launch",
          content: [
            {
              type: "tool_use",
              id: "bash-malformed-launch",
              name: "Bash",
              input: { command: "bun test", run_in_background: true },
            },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "bash-malformed-launch",
              content: "result",
            },
          ],
        },
        tool_use_result: toolUseResult,
      },
    ]);

    expect(session.backgroundTasks).toEqual({
      "pending-bash:bash-malformed-launch": expect.objectContaining({
        id: "pending-bash:bash-malformed-launch",
        status: "killed",
      }),
    });
  });

  test.each([
    ["no correlated result block", []],
    [
      "multiple candidate result ids",
      [
        { type: "tool_result", tool_use_id: "bash-ambiguous", content: "first" },
        { type: "tool_result", tool_use_id: "bash-other", content: "second" },
      ],
    ],
    [
      "duplicate correlated result blocks",
      [
        { type: "tool_result", tool_use_id: "bash-ambiguous", content: "first" },
        { type: "tool_result", tool_use_id: "bash-ambiguous", content: "duplicate" },
      ],
    ],
    [
      "a failed correlated result block",
      [
        {
          type: "tool_result",
          tool_use_id: "bash-ambiguous",
          content: "failed",
          is_error: true,
        },
      ],
    ],
    [
      "an invalid correlated result id",
      [{ type: "tool_result", tool_use_id: "bad\nid", content: "invalid" }],
    ],
  ])("rejects a Bash launch with %s", async (label, content) => {
    const { session } = await runPromptWithMessages([
      {
        type: "assistant",
        message: {
          id: "assistant-ambiguous-launch",
          content: [
            {
              type: "tool_use",
              id: "bash-ambiguous",
              name: "Bash",
              input: { command: "bun test", run_in_background: true },
            },
          ],
        },
      },
      {
        type: "user",
        message: { role: "user", content },
        tool_use_result: { backgroundTaskId: "ambiguous-task" },
      },
    ]);

    expect(session.backgroundTasks?.["ambiguous-task"]).toBeUndefined();
    expect(session.backgroundTasks).toEqual({
      "pending-bash:bash-ambiguous": expect.objectContaining({
        id: "pending-bash:bash-ambiguous",
        status: label === "a failed correlated result block" ? "failed" : "killed",
      }),
    });
  });

  test.each([
    [
      "the command when description is absent",
      { command: "bun run test", run_in_background: true },
      {},
      "bun run test",
    ],
    [
      "the retained tool title when command and description are absent",
      { run_in_background: true },
      {},
      "Bash",
    ],
    [
      "the command for a user-backgrounded process",
      { command: "bun run build" },
      { backgroundedByUser: true },
      "bun run build",
    ],
    [
      "the command for a process backgrounded after its timeout",
      { command: "bun run lint" },
      { timedOutAfterMs: 30_000 },
      "bun run lint",
    ],
  ])(
    "describes a provisional Bash launch using %s",
    async (_label, input, structuredFields, expectedDescription) => {
      const { session, finish } = await inspectDuringTurn(
        [
          {
            type: "assistant",
            message: {
              id: "assistant-description-fallback",
              content: [
                {
                  type: "tool_use",
                  id: "bash-description-fallback",
                  name: "Bash",
                  input,
                },
              ],
            },
          },
          {
            type: "user",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "bash-description-fallback",
                  content: "backgrounded",
                },
              ],
            },
            tool_use_result: {
              backgroundTaskId: "description-task",
              ...structuredFields,
            },
          },
        ],
        (s) => s.backgroundTasks?.["description-task"] !== undefined,
      );

      expect(session.backgroundTasks?.["description-task"]).toMatchObject({
        description: expectedDescription,
        status: "running",
      });
      await finish();
      // No lifecycle edge followed the provisional launch, so closing the only
      // provider stream must leave an honest terminal snapshot rather than a
      // task that remains live forever.
      expect(session.backgroundTasks?.["description-task"]).toMatchObject({
        status: "killed",
      });
    },
  );

  test.each([
    ["completed", "completed"],
    ["failed", "failed"],
    ["stopped", "killed"],
  ] as const)(
    "does not resurrect a %s task when its Bash launch arrives late",
    async (notificationStatus, expectedStatus) => {
      const { session } = await runPromptWithMessages([
        {
          type: "assistant",
          message: {
            id: `assistant-late-${notificationStatus}`,
            content: [
              {
                type: "tool_use",
                id: "bash-late-launch",
                name: "Bash",
                input: { command: "bun test", run_in_background: true },
              },
            ],
          },
        },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "late-launch-task",
          status: notificationStatus,
          summary: "already settled",
        },
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "bash-late-launch",
                content: "backgrounded",
              },
            ],
          },
          tool_use_result: { backgroundTaskId: "late-launch-task" },
        },
      ]);

      expect(session.backgroundTasks?.["late-launch-task"]).toMatchObject({
        status: expectedStatus,
        toolUseId: "bash-late-launch",
      });
    },
  );

  test("does not resume a paused task when its Bash launch arrives late", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        {
          type: "assistant",
          message: {
            id: "assistant-late-paused",
            content: [
              {
                type: "tool_use",
                id: "bash-late-paused",
                name: "Bash",
                input: { command: "bun test", run_in_background: true },
              },
            ],
          },
        },
        {
          type: "system",
          subtype: "task_started",
          task_id: "paused-launch-task",
        },
        {
          type: "system",
          subtype: "task_updated",
          task_id: "paused-launch-task",
          patch: { status: "paused" },
        },
        {
          type: "user",
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "bash-late-paused",
                content: "backgrounded",
              },
            ],
          },
          tool_use_result: { backgroundTaskId: "paused-launch-task" },
        },
      ],
      (s) => s.backgroundTasks?.["paused-launch-task"]?.toolUseId !== undefined,
    );

    expect(session.backgroundTasks?.["paused-launch-task"]).toMatchObject({
      status: "paused",
      toolUseId: "bash-late-paused",
    });
    await finish();
  });

  test("publishes a provisional launch and routes stop through its owning control", async () => {
    const stopTask = mock(async (_taskId: string) => {});
    queryControlOverrides.stopTask = stopTask;
    const { events, stop } = captureEvents();
    const created = createSession("stop provisional launch");
    track(created.id);
    try {
      const promptPromise = sendPrompt(created.id, "run in the background");
      const call = await nextQueryCall();
      call.push({
        type: "assistant",
        message: {
          id: "assistant-stop-provisional",
          content: [
            {
              type: "tool_use",
              id: "bash-stop-provisional",
              name: "Bash",
              input: { command: "bun test", run_in_background: true },
            },
          ],
        },
      });
      call.push({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "bash-stop-provisional",
              content: "backgrounded",
            },
          ],
        },
        tool_use_result: { backgroundTaskId: "stop-provisional-task" },
      });
      call.push({
        type: "result",
        subtype: "success",
        usage: { input_tokens: 1, output_tokens: 1 },
      });
      await waitFor(
        () =>
          getSession(created.id)?.backgroundTasks?.["stop-provisional-task"]?.status === "running",
      );

      expect(
        events.some(
          (event) =>
            event.type === "session.updated" &&
            (event.data as { backgroundTasks?: Record<string, BackgroundTaskSnapshot> })
              .backgroundTasks?.["stop-provisional-task"]?.status === "running",
        ),
      ).toBe(true);
      expect(await stopBackgroundTask(created.id, "stop-provisional-task")).toEqual({ ok: true });
      expect(stopTask).toHaveBeenCalledWith("stop-provisional-task");
      expect(getSession(created.id)?.backgroundTasks?.["stop-provisional-task"]).toMatchObject({
        status: "killed",
      });

      call.finish();
      await promptPromise;
    } finally {
      stop();
    }
  });

  test("records a started task as running, then settles it when the stream ends", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        {
          type: "system",
          subtype: "task_started",
          task_id: "task-1",
          tool_use_id: "agent-tool-1",
          description: "Run the suite",
        },
      ],
      (s) => s.backgroundTasks?.["task-1"] !== undefined,
    );

    expect(session.backgroundTasks?.["task-1"]).toMatchObject({
      id: "task-1",
      toolUseId: "agent-tool-1",
      description: "Run the suite",
      status: "running",
    });
    expect(session.backgroundTasks?.["task-1"]?.startedAt).toBeNumber();

    await finish();
    // Nothing is left that could ever report a result for this task, so leaving
    // it at "running" would wedge `GET /session/:id` for the bridge's lifetime.
    expect(session.backgroundTasks?.["task-1"]).toMatchObject({ status: "killed" });
    expect(session.backgroundTasks?.["task-1"]?.endedAt).toBeNumber();
  });

  test("merges task_progress and task_updated patches", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        { type: "system", subtype: "task_started", task_id: "task-1", description: "Build" },
        { type: "system", subtype: "task_progress", task_id: "task-1" },
        {
          type: "system",
          subtype: "task_updated",
          task_id: "task-1",
          patch: { is_backgrounded: true, description: "Build (backgrounded)" },
        },
      ],
      (s) => s.backgroundTasks?.["task-1"]?.isBackgrounded === true,
    );

    expect(session.backgroundTasks?.["task-1"]).toMatchObject({
      description: "Build (backgrounded)",
      status: "running",
      isBackgrounded: true,
    });
    await finish();
  });

  test("accepts lifecycle correlation first reported by progress", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        { type: "system", subtype: "task_started", task_id: "task-1", description: "Build" },
        {
          type: "system",
          subtype: "task_progress",
          task_id: "task-1",
          tool_use_id: "agent-tool-progress",
          description: "Building",
        },
      ],
      (s) => s.backgroundTasks?.["task-1"]?.toolUseId !== undefined,
    );

    expect(session.backgroundTasks?.["task-1"]).toMatchObject({
      toolUseId: "agent-tool-progress",
      description: "Building",
      status: "running",
    });
    await finish();
  });

  test("creates a correlated live task from progress without a start edge", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        {
          type: "system",
          subtype: "task_progress",
          task_id: "task-progress-only",
          tool_use_id: "agent-tool-progress-only",
          description: "Recovered progress",
        },
      ],
      (s) => s.backgroundTasks?.["task-progress-only"] !== undefined,
    );

    expect(session.backgroundTasks?.["task-progress-only"]).toMatchObject({
      toolUseId: "agent-tool-progress-only",
      description: "Recovered progress",
      status: "running",
    });
    await finish();
  });

  const terminalCases: Array<{
    status: string;
    expected: BackgroundTaskSnapshot["status"];
  }> = [
    { status: "completed", expected: "completed" },
    { status: "failed", expected: "failed" },
    { status: "stopped", expected: "killed" },
  ];

  for (const { status, expected } of terminalCases) {
    test(`task_notification '${status}' settles the task as ${expected}`, async () => {
      const { events, stop } = captureEvents();
      let session;
      try {
        ({ session } = await runPromptWithMessages([
          { type: "system", subtype: "task_started", task_id: "task-1", description: "Build" },
          {
            type: "system",
            subtype: "task_notification",
            task_id: "task-1",
            status,
            summary: "the summary",
            output_file: "/tmp/out",
          },
        ]));
      } finally {
        stop();
      }

      // Without this edge nothing ever cleared "running" and GET /session/:id
      // reported live background work forever.
      expect(session.backgroundTasks?.["task-1"]).toMatchObject({
        status: expected,
        description: "Build",
      });
      expect(session.backgroundTasks?.["task-1"]?.endedAt).toBeNumber();
      expect(
        events.filter(
          (event) =>
            event.type === "session.updated" &&
            (event.data as { backgroundTasks?: unknown })?.backgroundTasks !== undefined,
        ).length,
      ).toBeGreaterThanOrEqual(2);
    });
  }

  test("task_notification for an unseen task still lands terminal", async () => {
    const { session } = await runPromptWithMessages([
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-orphan",
        tool_use_id: "agent-tool-orphan",
        status: "failed",
        summary: "exploded",
        output_file: "/tmp/out",
      },
    ]);

    expect(session.backgroundTasks?.["task-orphan"]).toMatchObject({
      status: "failed",
      toolUseId: "agent-tool-orphan",
      description: "exploded",
      error: "exploded",
    });
  });

  test("keeps the report, output file and usage a task's edges carried", async () => {
    // These are what a card shows for a task whose launch row is not loaded:
    // without them the snapshot can say a task failed but never why.
    const { session } = await runPromptWithMessages([
      { type: "system", subtype: "task_started", task_id: "task-1", description: "Run tests" },
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task-1",
        description: "Run tests",
        usage: { total_tokens: 900, tool_uses: 2, duration_ms: 4_000 },
      },
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-1",
        status: "completed",
        summary: 'Background command "Run tests" completed (exit code 0)',
        output_file: "/tmp/claude/tasks/task-1.output",
        usage: { total_tokens: 1_500, tool_uses: 4, duration_ms: 9_000 },
      },
    ]);

    expect(session.backgroundTasks?.["task-1"]).toMatchObject({
      status: "completed",
      description: "Run tests",
      summary: 'Background command "Run tests" completed (exit code 0)',
      outputFile: "/tmp/claude/tasks/task-1.output",
      usage: { totalTokens: 1_500, toolUses: 4, durationMs: 9_000 },
    });
    expect(session.backgroundTasks?.["task-1"]?.error).toBeUndefined();
  });

  test("keeps progress usage when the live task membership is replaced", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        {
          type: "system",
          subtype: "task_progress",
          task_id: "task-1",
          usage: { total_tokens: 900, tool_uses: 2, duration_ms: 4_000 },
        },
        {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "task-1", description: "Replacement" }],
        },
      ],
      (state) => state.backgroundTasks?.["task-1"]?.description === "Replacement",
    );
    expect(session.backgroundTasks?.["task-1"]).toMatchObject({
      status: "running",
      usage: { totalTokens: 900, toolUses: 2, durationMs: 4_000 },
    });
    await finish();
  });

  test("terminal usage wins over delayed progress live and on replay", async () => {
    const frames = [
      { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "launch-1" },
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-1",
        status: "completed",
        usage: { total_tokens: 1_500, tool_uses: 4, duration_ms: 9_000 },
      },
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task-1",
        usage: { total_tokens: 900, tool_uses: 2, duration_ms: 4_000 },
      },
    ];
    const { session } = await runPromptWithMessages(frames);
    for (const tasks of [session.backgroundTasks, replayTaskFrames(frames)]) {
      expect(tasks?.["task-1"]).toMatchObject({
        status: "completed",
        usage: { totalTokens: 1_500, toolUses: 4, durationMs: 9_000 },
      });
    }
  });

  test("clears prior-run outcomes on a same-id SDK restart live and on replay", async () => {
    const frames = [
      { type: "system", subtype: "task_started", task_id: "task-1", tool_use_id: "launch-1" },
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-1",
        status: "failed",
        summary: "Old failure",
        output_file: "/tmp/old.output",
        usage: { total_tokens: 900, tool_uses: 2, duration_ms: 4_000 },
      },
      {
        type: "system",
        subtype: "task_started",
        task_id: "task-1",
        tool_use_id: "launch-2",
        description: "New run",
      },
    ];
    const { session, finish } = await inspectDuringTurn(
      frames,
      (state) => state.backgroundTasks?.["task-1"]?.toolUseId === "launch-2",
    );
    for (const tasks of [session.backgroundTasks, replayTaskFrames(frames, false)]) {
      expect(tasks?.["task-1"]).toMatchObject({
        status: "running",
        toolUseId: "launch-2",
        description: "New run",
      });
      for (const field of ["summary", "outputFile", "usage", "error", "endedAt"] as const) {
        expect(tasks?.["task-1"]?.[field]).toBeUndefined();
      }
    }
    await finish();
    const nextFrames = [
      ...frames,
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task-1",
        usage: { total_tokens: 10, tool_uses: 1, duration_ms: 100 },
      },
      { type: "system", subtype: "task_notification", task_id: "task-1", status: "completed" },
    ];
    const next = await runPromptWithMessages(nextFrames);
    for (const tasks of [next.session.backgroundTasks, replayTaskFrames(nextFrames)]) {
      expect(tasks?.["task-1"]).toMatchObject({
        status: "completed",
        usage: { totalTokens: 10, toolUses: 1, durationMs: 100 },
      });
      expect(tasks?.["task-1"]?.summary).toBeUndefined();
      expect(tasks?.["task-1"]?.outputFile).toBeUndefined();
      expect(tasks?.["task-1"]?.error).toBeUndefined();
    }
  });

  for (const status of [undefined, "succeeded", "", 42]) {
    test(`ignores malformed live terminal status ${String(status)} consistently with hydration`, async () => {
      const frames = [
        {
          type: "system",
          subtype: "task_started",
          task_id: "task-1",
          description: "Still running",
        },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "task-1",
          status,
          summary: "Invalid completion",
        },
        { type: "system", subtype: "task_notification", task_id: "unknown-task", status },
        {
          type: "system",
          subtype: "task_progress",
          task_id: "task-1",
          description: "After invalid edge",
        },
      ];
      const { session, finish } = await inspectDuringTurn(
        frames,
        (state) => state.backgroundTasks?.["task-1"]?.description === "After invalid edge",
      );
      const replay = replayTaskFrames(frames);
      expect(session.backgroundTasks?.["task-1"]?.status).toBe("running");
      expect(replay?.["task-1"]?.status).toBe("killed");
      expect(session.backgroundTasks?.["unknown-task"]).toBeUndefined();
      expect(replay?.["unknown-task"]).toBeUndefined();
      await finish();
      expect(session.backgroundTasks?.["task-1"]?.status).toBe(replay?.["task-1"]?.status);
    });
  }

  test("sanitizes a failed live summary and error just like replay", async () => {
    const frames = [
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-1",
        status: "failed",
        summary: `\u0000${"a".repeat(5_000)}`,
      },
    ];
    const { session } = await runPromptWithMessages(frames);
    for (const tasks of [session.backgroundTasks, replayTaskFrames(frames)]) {
      expect(tasks?.["task-1"]?.summary).toBe("a".repeat(4_096));
      expect(tasks?.["task-1"]?.error).toBe(tasks?.["task-1"]?.summary);
    }
  });

  test("drops an output path it cannot pass on intact and usage it cannot read", async () => {
    // Stripping a control character from a path names a different file, so
    // the path is withheld whole rather than repaired.
    const { session } = await runPromptWithMessages([
      {
        type: "system",
        subtype: "task_progress",
        task_id: "task-1",
        description: "Build",
        usage: { total_tokens: 10, tool_uses: 1, duration_ms: 100 },
      },
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-1",
        status: "completed",
        summary: "done",
        output_file: "/tmp/out\nput",
        usage: { total_tokens: -1, tool_uses: 1, duration_ms: 100 },
      },
    ]);

    expect(session.backgroundTasks?.["task-1"]?.outputFile).toBeUndefined();
    expect(session.backgroundTasks?.["task-1"]?.usage).toEqual({
      totalTokens: 10,
      toolUses: 1,
      durationMs: 100,
    });
  });

  for (const { status, expected } of terminalCases) {
    for (const edgeFirst of [false, true]) {
      test(`${status} remains ${expected} when the level ${
        edgeFirst ? "follows" : "precedes"
      } its terminal edge`, async () => {
        const notification = {
          type: "system",
          subtype: "task_notification",
          task_id: "task-ordered",
          tool_use_id: "agent-tool-ordered",
          status,
          summary: status === "failed" ? "failed summary" : "done",
        };
        const level = {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [],
        };
        const { session } = await runPromptWithMessages([
          {
            type: "system",
            subtype: "task_started",
            task_id: "task-ordered",
            description: "Ordered task",
          },
          ...(edgeFirst ? [notification, level] : [level, notification]),
        ]);

        expect(session.backgroundTasks?.["task-ordered"]).toMatchObject({
          status: expected,
          toolUseId: "agent-tool-ordered",
        });
      });
    }
  }

  test("background_tasks_changed replaces the whole set", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        { type: "system", subtype: "task_started", task_id: "task-1", description: "Build" },
        { type: "system", subtype: "task_started", task_id: "task-2", description: "Lint" },
        {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            { task_id: "task-2", task_type: "bash", description: "Lint" },
            { task_id: "task-3", task_type: "agent", description: "Research" },
          ],
        },
      ],
      (s) => s.backgroundTasks?.["task-3"] !== undefined,
    );

    // REPLACE semantics, per the SDK's own contract: a missed bookend must not
    // be able to wedge a stale running indicator.
    expect(Object.keys(session.backgroundTasks ?? {}).sort()).toEqual(["task-2", "task-3"]);
    expect(session.backgroundTasks?.["task-2"]).toMatchObject({
      description: "Lint",
      status: "running",
    });
    expect(session.backgroundTasks?.["task-3"]).toMatchObject({
      description: "Research",
      status: "running",
      isBackgrounded: true,
    });
    await finish();
  });

  test("keeps the level's subagent type through later edges and levels without it", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            { task_id: "task-agent", task_type: "local_agent", subagent_type: "Explore" },
            { task_id: "task-main", task_type: "local_agent", subagent_type: "main-session" },
            { task_id: "task-shell", task_type: "local_bash", description: "Watch" },
          ],
        },
        {
          type: "system",
          subtype: "task_progress",
          task_id: "task-agent",
          description: "Survey the repo",
        },
        // A CLI that predates the field: the earlier value stands.
        {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [
            { task_id: "task-agent", task_type: "local_agent" },
            { task_id: "task-main", task_type: "local_agent" },
            { task_id: "task-shell", task_type: "local_bash", subagent_type: "" },
          ],
        },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "task-agent",
          status: "completed",
          summary: "Surveyed",
        },
      ],
      (s) => s.backgroundTasks?.["task-agent"]?.status === "completed",
    );

    expect(session.backgroundTasks?.["task-agent"]).toMatchObject({
      status: "completed",
      description: "Survey the repo",
      subagentType: "Explore",
    });
    expect(session.backgroundTasks?.["task-main"]?.subagentType).toBe("main-session");
    expect(session.backgroundTasks?.["task-shell"]?.subagentType).toBeUndefined();
    await finish();
  });

  test("background_tasks_changed replaces live membership but retains terminal history", async () => {
    const { session, finish } = await inspectDuringTurn(
      [
        { type: "system", subtype: "task_started", task_id: "task-live-old" },
        { type: "system", subtype: "task_started", task_id: "task-terminal" },
        {
          type: "system",
          subtype: "task_notification",
          task_id: "task-terminal",
          status: "failed",
          summary: "terminal failure",
        },
        {
          type: "system",
          subtype: "background_tasks_changed",
          tasks: [{ task_id: "task-live-new", task_type: "agent", description: "New" }],
        },
      ],
      (s) => s.backgroundTasks?.["task-live-new"] !== undefined,
    );

    expect(Object.keys(session.backgroundTasks ?? {}).sort()).toEqual([
      "task-live-new",
      "task-terminal",
    ]);
    expect(session.backgroundTasks?.["task-terminal"]).toMatchObject({
      status: "failed",
      error: "terminal failure",
    });
    expect(session.backgroundTasks?.["task-live-new"]).toMatchObject({
      status: "running",
      description: "New",
    });
    await finish();
  });

  test("an empty background_tasks_changed clears every task", async () => {
    const { session } = await runPromptWithMessages([
      { type: "system", subtype: "task_started", task_id: "task-1", description: "Build" },
      { type: "system", subtype: "background_tasks_changed", tasks: [] },
    ]);
    expect(session.backgroundTasks).toEqual({});
  });

  test("ignores task messages with no task id", async () => {
    const { session } = await runPromptWithMessages([
      { type: "system", subtype: "task_started", description: "no id" },
      { type: "system", subtype: "task_notification", status: "completed" },
    ]);
    expect(session.backgroundTasks).toBeUndefined();
  });

  test("bounds retained terminal lifecycle history", async () => {
    const messages = Array.from({ length: MAX_TERMINAL_BACKGROUND_TASKS + 7 }, (_, index) => ({
      type: "system",
      subtype: "task_notification",
      task_id: `task-terminal-${index}`,
      status: "completed",
      summary: `Task ${index}`,
    }));
    const { session } = await runPromptWithMessages(messages);

    expect(Object.keys(session.backgroundTasks ?? {})).toHaveLength(MAX_TERMINAL_BACKGROUND_TASKS);
    expect(
      session.backgroundTasks?.[`task-terminal-${MAX_TERMINAL_BACKGROUND_TASKS + 6}`],
    ).toBeDefined();
    expect(session.backgroundTasks?.["task-terminal-0"]).toBeUndefined();
  });
});

describe("stopBackgroundTask", () => {
  test("distinguishes an unknown session from an unknown task", async () => {
    expect(await stopBackgroundTask("session-missing", "task-1")).toEqual({
      ok: false,
      reason: "session_not_found",
      message: "Session not found",
    });

    const session = createSession("no tasks");
    track(session.id);
    expect(await stopBackgroundTask(session.id, "task-1")).toEqual({
      ok: false,
      reason: "task_not_found",
      message: "Task not found",
    });
  });

  test("stops a live task and settles the snapshot without waiting for a notification", async () => {
    const stopTask = mock(async (_taskId: string) => {});
    queryControlOverrides.stopTask = stopTask;

    const { session, finish } = await inspectDuringTurn(
      [
        {
          type: "system",
          subtype: "task_started",
          task_id: "task-1",
          description: "Long build",
        },
        {
          type: "system",
          subtype: "task_updated",
          task_id: "task-1",
          patch: { is_backgrounded: true },
        },
      ],
      (s) => s.backgroundTasks?.["task-1"]?.isBackgrounded === true,
    );

    expect(await stopBackgroundTask(session.id, "task-1")).toEqual({ ok: true });
    expect(stopTask).toHaveBeenCalledWith("task-1");
    // The SDK answers a stop with a `task_notification`, but a stop issued
    // after the turn has no reader for it, so the snapshot is patched here
    // rather than left to a message that may never be consumed.
    expect(session.backgroundTasks?.["task-1"]).toMatchObject({ status: "killed" });
    await finish();
  });

  test.each([
    ["completed", "completed", "completed", false],
    ["failed", "failed", "failed", true],
    // `stopped` maps to the same terminal state the stop itself would write,
    // so the notification must still win rather than be re-settled behind it.
    ["stopped", "stopped", "killed", false],
    ["stopped after a rejected request", "stopped", "killed", true],
  ] as const)(
    "preserves a natural %s notification that races a pending stop",
    async (_label, notificationStatus, expectedStatus, rejectStop) => {
      let resolveStop!: () => void;
      let rejectStopRequest!: (error: Error) => void;
      let stopCalled = false;
      queryControlOverrides.stopTask = mock(() => {
        stopCalled = true;
        return new Promise<void>((resolve, reject) => {
          resolveStop = resolve;
          rejectStopRequest = reject;
        });
      });

      const session = createSession(`stop race ${_label}`);
      track(session.id);
      const promptPromise = sendPrompt(session.id, "start then stop");
      const call = await nextQueryCall();
      call.push({
        type: "system",
        subtype: "task_started",
        task_id: "stop-race-task",
        description: "Natural terminal state wins",
      });
      await waitFor(() => session.backgroundTasks?.["stop-race-task"]?.status === "running");

      const stopPromise = stopBackgroundTask(session.id, "stop-race-task");
      await waitFor(() => stopCalled);
      call.push({
        type: "system",
        subtype: "task_notification",
        task_id: "stop-race-task",
        status: notificationStatus,
        ...(notificationStatus === "failed" ? { summary: "natural failure" } : {}),
      });
      await waitFor(() => session.backgroundTasks?.["stop-race-task"]?.status === expectedStatus);
      const settledAt = session.backgroundTasks?.["stop-race-task"]?.endedAt;

      if (rejectStop) {
        rejectStopRequest(new Error("stop transport closed after notification"));
      } else {
        resolveStop();
      }
      expect(await stopPromise).toEqual({ ok: true });
      expect(session.backgroundTasks?.["stop-race-task"]).toMatchObject({
        status: expectedStatus,
        // The terminal record the notification wrote is kept verbatim; the stop
        // must not re-settle it and stamp a second end time over the real one.
        endedAt: settledAt,
        ...(notificationStatus === "failed" ? { error: "natural failure" } : {}),
      });

      call.finish();
      await promptPromise;
    },
  );

  test("stopping the last retained task closes its runtime and leaves the session idle", async () => {
    const stopTask = mock(async (_taskId: string) => {});
    queryControlOverrides.stopTask = stopTask;

    const session = createSession("stop held task");
    track(session.id);
    const { events, stop } = captureEvents();
    const promptPromise = sendPrompt(session.id, "delegate then stop");
    const call = await nextQueryCall();
    try {
      const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
      expect((await input.next()).done).toBe(false);
      const inputCompletion = input.next();

      call.push({
        type: "system",
        subtype: "task_started",
        task_id: "task-held",
        description: "Long review",
      });
      call.push({
        type: "result",
        subtype: "success",
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: {
          "claude-mock": { inputTokens: 1, outputTokens: 1, contextWindow: 200_000 },
        },
      });
      await waitFor(
        () =>
          session.status === "idle" && session.backgroundTasks?.["task-held"]?.status === "running",
      );

      expect(await stopBackgroundTask(session.id, "task-held")).toEqual({ ok: true });
      expect(stopTask).toHaveBeenCalledWith("task-held");
      expect(session.backgroundTasks?.["task-held"]?.status).toBe("killed");
      expect(session.completionBlockedByBackgroundTasks).toBe(false);
      expect(await inputCompletion).toEqual({ done: true, value: undefined });
      expect(
        events.flatMap((event) => {
          const data = event.data as { completionBlockedByBackgroundTasks?: boolean };
          return typeof data.completionBlockedByBackgroundTasks === "boolean"
            ? [data.completionBlockedByBackgroundTasks]
            : [];
        }),
      ).toEqual([false, false]);

      expect(session.status).toBe("idle");
      call.finish();
      await promptPromise;
      expect(session.status).toBe("idle");
    } finally {
      stop();
    }
  });

  test("reports no control channel once the turn that owned the task has ended", async () => {
    const stopTask = mock(async (_taskId: string) => {});
    queryControlOverrides.stopTask = stopTask;

    const { session } = await runPromptWithMessages([
      {
        type: "system",
        subtype: "task_started",
        task_id: "task-1",
        description: "Long build",
      },
      {
        type: "system",
        subtype: "task_updated",
        task_id: "task-1",
        patch: { is_backgrounded: true },
      },
    ]);

    // The turn's iterator is the only consumer of the stream, so once it is
    // finished with the provider process behind the handle is gone. Reporting
    // `ok` here would claim a stop that never reached anything.
    expect(session.status).toBe("idle");
    expect(session.backgroundTasks?.["task-1"]).toMatchObject({ status: "killed" });
    expect(await stopBackgroundTask(session.id, "task-1")).toEqual({
      ok: false,
      reason: "no_control_channel",
      message: "No live Claude control channel can reach this task",
    });
    expect(stopTask).not.toHaveBeenCalled();
  });

  test("routes a stop through the control that owns the task, not the newest one", async () => {
    const firstStop = mock(async () => {});
    const secondStop = mock(async () => {});
    queryControlOverrides.stopTask = firstStop;
    const session = createSession("follow-up");
    track(session.id);

    const firstPrompt = sendPrompt(session.id, "start task");
    const firstCall = await nextQueryCall();
    firstCall.push({
      type: "system",
      subtype: "task_started",
      task_id: "task-old",
      description: "Old build",
    });
    await waitFor(() => getSession(session.id)?.backgroundTasks?.["task-old"] !== undefined);
    firstCall.finish();
    await firstPrompt;

    queryControlOverrides.stopTask = secondStop;
    const secondPrompt = sendPrompt(session.id, "follow up");
    const secondCall = await nextQueryCall();
    secondCall.push({
      type: "system",
      subtype: "task_started",
      task_id: "task-new",
      description: "New build",
    });
    await waitFor(() => getSession(session.id)?.backgroundTasks?.["task-new"] !== undefined);

    // The second turn's control must not be handed a task it never owned.
    expect(await stopBackgroundTask(session.id, "task-old")).toEqual({
      ok: false,
      reason: "no_control_channel",
      message: "No live Claude control channel can reach this task",
    });
    expect(firstStop).not.toHaveBeenCalled();
    expect(secondStop).not.toHaveBeenCalled();

    expect(await stopBackgroundTask(session.id, "task-new")).toEqual({ ok: true });
    expect(secondStop).toHaveBeenCalledWith("task-new");

    secondCall.finish();
    await secondPrompt;
  });

  test("does not 500 when the stop lands on a closed transport", async () => {
    queryControlOverrides.stopTask = mock(async () => {
      throw new Error("Query closed before response received");
    });

    const { session, finish } = await inspectDuringTurn(
      [
        {
          type: "system",
          subtype: "task_started",
          task_id: "task-1",
          description: "Long build",
        },
      ],
      (s) => s.backgroundTasks?.["task-1"] !== undefined,
    );

    // A handle whose transport has gone is a conflict the user can act on, not
    // a bridge fault: the route maps `no_control_channel` to 409.
    expect(await stopBackgroundTask(session.id, "task-1")).toEqual({
      ok: false,
      reason: "no_control_channel",
      message: "No live Claude control channel can reach this task",
    });
    expect(session.backgroundTasks?.["task-1"]).toMatchObject({ status: "killed" });
    await finish();
  });

  test("tolerates a rejected query-control close during deletion", async () => {
    const session = createSession("close rejection");
    track(session.id);
    const close = mock(async () => {
      throw new Error("already closed");
    });
    session.queryControl = { close };

    expect(deleteSession(session.id)).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(close).toHaveBeenCalledTimes(1);
    expect(getSession(session.id)).toBeUndefined();
  });

  test("deletion closes a CLI held only by an unresolved Bash candidate", async () => {
    const session = createSession("candidate-only control");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "run a command");
    const call = await nextQueryCall();
    call.push({
      type: "assistant",
      message: {
        id: "assistant-candidate-only",
        content: [
          { type: "tool_use", id: "candidate-tool", name: "Bash", input: { command: "sleep 9" } },
        ],
      },
    });
    call.push({ type: "result", subtype: "success" });
    await waitFor(() => session.status === "idle");
    const runtime = session.claudeRuntime!;
    expect(runtime.tasks.candidates.has("candidate-tool")).toBe(true);

    expect(deleteSession(session.id)).toBe(true);
    await waitFor(() => call.isClosed());
    expect(runtime.tasks.candidates.size).toBe(0);
    await promptPromise;
  });

  test("releases the control handle once every task has settled", async () => {
    queryControlOverrides.stopTask = mock(async () => {});

    const { session } = await runPromptWithMessages([
      { type: "system", subtype: "task_started", task_id: "task-1", description: "Build" },
      {
        type: "system",
        subtype: "task_notification",
        task_id: "task-1",
        status: "completed",
        summary: "done",
        output_file: "/tmp/out",
      },
    ]);

    expect(session.queryControl).toBeUndefined();
    expect(await stopBackgroundTask(session.id, "task-1")).toEqual({
      ok: false,
      reason: "no_control_channel",
      message: "No live Claude control channel can reach this task",
    });
  });

  test("aborting a session drops the retained control handle", async () => {
    queryControlOverrides.stopTask = mock(async () => {});
    const session = createSession("abortable");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "start work");
    const call = await nextQueryCall();
    call.push({
      type: "system",
      subtype: "task_started",
      task_id: "task-1",
      description: "Build",
    });
    await waitFor(() => getSession(session.id)?.backgroundTasks?.["task-1"] !== undefined);

    expect(abortSession(session.id)).toBe(true);
    expect(getSession(session.id)?.queryControl).toBeUndefined();

    call.finish();
    await promptPromise;
  });
});
