import { createLogger } from "@orkestrator/protocol/logger";
import type { HookInput, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeQueryControl, SessionState } from "../types/index.js";

// Moving a long foreground command to the background while a steer waits.
//
// A steer is read at Claude's next step (`claude-steer-delivery.ts`), and a
// running command holds that step back for as long as it runs. So while a
// steer waits, a root-level Bash call that has run for a few seconds is asked
// to continue in the background: it keeps running, Claude reads the steer, and
// the CLI reports the command's result when it ends.
//
// A call whose result a later call of the same response may need stays in the
// foreground: the CLI would start that later call at once, without the result
// (recorded in `test-fixtures/claude-steer-priority.json`).
//
// Everything here is synchronous on the message and hook paths. The control
// request is never awaited there, and no answer to it fails a steer or a turn.

const log = createLogger("bridge.claude");

export type SteerBackgroundTimings = {
  /** How long a command runs before it is moved. */
  longCommandMs: number;
  retryMs: number;
  /** Attempts on one call before its command is left in the foreground. */
  maxAttempts: number;
};

const DEFAULT_TIMINGS: SteerBackgroundTimings = {
  // The CLI can only move a command it has registered, about 3 seconds in.
  longCommandMs: 3_000,
  retryMs: 1_000,
  maxAttempts: 15,
};

let timings = DEFAULT_TIMINGS;

export function setSteerBackgroundTimingsForTesting(next?: Partial<SteerBackgroundTimings>): void {
  timings = { ...DEFAULT_TIMINGS, ...next };
}

/** Calls followed per response. A response with more is never moved: its order is unknown. */
const MAX_BATCH_CALLS = 256;

type StepCall = {
  id: string;
  bash: boolean;
  /** The response that made the call, once its frame has arrived. */
  messageId?: string;
  startedAt?: number;
  finished?: true;
  attempts: number;
  requested?: true;
};

/** The calls of the root loop's newest model response, in the order it made them. */
type Step = {
  messageId?: string;
  /** Set while the response is still arriving: a later call may yet follow. */
  streaming: boolean;
  overflowed?: true;
  calls: Map<string, StepCall>;
  timer?: ReturnType<typeof setTimeout>;
  control?: ClaudeQueryControl;
};

const steps = new WeakMap<SessionState, Step>();

function stepOf(session: SessionState): Step {
  let step = steps.get(session);
  if (!step) {
    step = { streaming: false, calls: new Map() };
    steps.set(session, step);
  }
  return step;
}

/**
 * A new root response replaces the step. A call whose hook outran its frame has
 * no response yet; it belongs to this one and is kept.
 */
function openResponse(step: Step, messageId: string | undefined, streaming: boolean): void {
  if (messageId !== undefined && step.messageId === messageId) return;
  step.messageId = messageId;
  step.streaming = streaming;
  step.overflowed = undefined;
  for (const [id, call] of Array.from(step.calls)) {
    if (call.messageId !== undefined || call.finished) step.calls.delete(id);
  }
}

function callOf(step: Step, id: string): StepCall | undefined {
  let call = step.calls.get(id);
  if (!call) {
    if (step.calls.size >= MAX_BATCH_CALLS) {
      step.overflowed = true;
      return undefined;
    }
    call = { id, bash: false, attempts: 0 };
    step.calls.set(id, call);
  }
  return call;
}

/** Follow the root loop's calls. Runs for every frame, so it stays cheap. */
export function noteSteerStepFrame(session: SessionState, message: SDKMessage): void {
  const frame = message as unknown as {
    type?: unknown;
    subtype?: unknown;
    parent_tool_use_id?: unknown;
    tool_use_id?: unknown;
    event?: { type?: unknown; message?: { id?: unknown } };
    message?: { id?: unknown; content?: unknown };
  };
  if (frame.type === "stream_event") {
    const event = frame.event?.type;
    if ((event !== "message_start" && event !== "message_stop") || frame.parent_tool_use_id) return;
    const step = stepOf(session);
    if (event === "message_start") {
      const id = frame.event?.message?.id;
      openResponse(step, typeof id === "string" ? id : undefined, true);
    } else {
      step.streaming = false;
      considerMoving(session);
    }
    return;
  }
  if (frame.type === "system") {
    // The CLI has registered a running command, so it can be moved from now on.
    if (frame.subtype !== "task_started" || typeof frame.tool_use_id !== "string") return;
    const call = steps.get(session)?.calls.get(frame.tool_use_id);
    if (!call) return;
    call.attempts = 0;
    considerMoving(session);
    return;
  }
  if ((frame.type !== "assistant" && frame.type !== "user") || frame.parent_tool_use_id) return;
  const content = frame.message?.content;
  if (!Array.isArray(content)) return;
  const step = stepOf(session);
  if (frame.type === "assistant") {
    const id = frame.message?.id;
    openResponse(step, typeof id === "string" ? id : undefined, false);
  }
  for (const block of content as Array<Record<string, unknown> | null>) {
    if (frame.type === "assistant" && block?.type === "tool_use" && typeof block.id === "string") {
      // Re-inserted so the map keeps the response's order even when the hook
      // reported the call's start before this frame arrived.
      const call = callOf(step, block.id);
      if (!call) continue;
      call.bash = block.name === "Bash";
      call.messageId = step.messageId ?? "";
      step.calls.delete(block.id);
      step.calls.set(block.id, call);
    } else if (frame.type === "user" && block?.type === "tool_result") {
      const call = steps.get(session)?.calls.get(String(block.tool_use_id));
      if (call) call.finished = true;
    }
  }
}

/** `PreToolUse`: the CLI fires it when a call starts, not when it is queued. */
export function noteSteerStepHook(session: SessionState, input: HookInput): void {
  if (input.hook_event_name !== "PreToolUse" || !input.tool_use_id) return;
  // A subagent's own call: the root loop waits for the subagent, not for it.
  if (input.agent_id) return;
  const call = callOf(stepOf(session), input.tool_use_id);
  if (!call) return;
  call.startedAt ??= Date.now();
  if (input.tool_name === "Bash") call.bash = true;
}

/** Move long commands for as long as a steer waits; call `stop` when none does. */
export function startSteerBackgrounding(session: SessionState, control: ClaudeQueryControl): void {
  if (!control.backgroundTasks) return;
  const step = stepOf(session);
  step.control = control;
  for (const call of step.calls.values()) call.attempts = 0;
  considerMoving(session);
}

export function stopSteerBackgrounding(session: SessionState): void {
  const step = steps.get(session);
  if (!step) return;
  if (step.timer) clearTimeout(step.timer);
  step.timer = undefined;
  step.control = undefined;
}

/** The process is gone, and every call it was running with it. */
export function forgetSteerSteps(session: SessionState): void {
  stopSteerBackgrounding(session);
  steps.delete(session);
}

function considerMoving(session: SessionState): void {
  const step = steps.get(session);
  if (!step?.control) return;
  if (step.timer) clearTimeout(step.timer);
  const now = Date.now();
  if (!step.streaming && !step.overflowed) {
    // Newest call first: a call may only move when every later one has started.
    for (const call of Array.from(step.calls.values()).reverse()) {
      if (call.finished) continue;
      if (call.startedAt === undefined) break;
      if (
        call.bash &&
        !call.requested &&
        call.attempts < timings.maxAttempts &&
        now - call.startedAt >= timings.longCommandMs
      ) {
        requestMove(step.control, call);
      }
    }
  }
  step.timer = setTimeout(() => considerMoving(session), timings.retryMs);
  step.timer.unref?.();
}

function requestMove(control: ClaudeQueryControl, call: StepCall): void {
  call.attempts += 1;
  // Set until the CLI answers, so a slow answer is never asked twice.
  call.requested = true;
  let answer: Promise<boolean>;
  try {
    answer = Promise.resolve(control.backgroundTasks!(call.id));
  } catch (error) {
    answer = Promise.reject(error);
  }
  void answer.then(
    (moved) => {
      if (moved) log.debug("steer.command-backgrounded", { attempts: call.attempts });
      else call.requested = undefined;
    },
    () => {
      // Disabled for this session, refused, or the process is ending. The
      // command stays in the foreground and the steer waits for it.
      log.debug("steer.command-background-refused", { attempts: call.attempts });
    },
  );
}
