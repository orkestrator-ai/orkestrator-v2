/**
 * User steers a stage's turn accepted but its agent has not read
 * (docs/architecture/native-agent-service.md, "Steers the agent has not read
 * yet"). A stop drops such a steer, so the pipeline keeps it, marked `waiting`,
 * and asks the provider about it on each pass: read, it is done; never read, it
 * returns to the front of the message queue, before the stage can advance.
 */
import {
  MAX_PIPELINE_USER_MESSAGES,
  type BuildPipeline,
  type PipelineSession,
  type PipelineUserMessage,
  type PipelineUserSteer,
} from "@orkestrator/protocol/build-pipeline";
import type { PollTrigger } from "../workflows/index.js";
import type { BuildPipelineProvider } from "./provider.js";

/** Passes a finished turn is held for a steer nobody can account for. */
export const MAX_WAITING_USER_STEER_CHECKS = 5;

export function waitingUserSteers(pipeline: BuildPipeline): PipelineUserSteer[] {
  return (pipeline.pendingUserSteers ?? []).filter((steer) => steer.waiting !== undefined);
}

/** Queued messages, counting the waiting steers that may still return to the queue. */
export function heldUserMessageCount(pipeline: BuildPipeline): number {
  return (pipeline.pendingUserMessages?.length ?? 0) + waitingUserSteers(pipeline).length;
}

/** Keep every waiting steer for the user to check: nothing will account for it any more. */
export function retainWaitingUserSteers(pipeline: BuildPipeline): void {
  for (const steer of pipeline.pendingUserSteers ?? []) delete steer.waiting;
}

/**
 * Ask what became of the waiting steers. Returns whether the pipeline changed.
 * Unread ones return together, and only once no other is undecided, so they
 * keep the order they were sent in.
 */
export async function settleWaitingUserSteers(
  pipeline: BuildPipeline,
  session: PipelineSession,
  provider: BuildPipelineProvider,
): Promise<boolean> {
  const waiting = waitingUserSteers(pipeline);
  if (waiting.length === 0) return false;
  let changed = false;
  let undecided = false;
  const settled = new Set<string>();
  const unread: PipelineUserSteer[] = [];
  for (const steer of waiting) {
    const { sessionId, runId } = steer.waiting!;
    if (sessionId !== session.sdkSessionId) {
      // A fresh session replaced the one it was sent to.
      delete steer.waiting;
      changed = true;
      continue;
    }
    let status: string | undefined;
    try {
      status = await provider.steerStatus?.(sessionId, steer.requestId, runId);
    } catch {
      status = undefined;
    }
    if (status === "dispatched") settled.add(steer.requestId);
    else if (status === "absent") unread.push(steer);
    else undecided = true;
  }
  if (!undecided) {
    // The queue is bounded: what does not fit waits for a message to leave it.
    const queue = pipeline.pendingUserMessages ?? [];
    const returned = unread.slice(0, Math.max(0, MAX_PIPELINE_USER_MESSAGES - queue.length));
    if (returned.length > 0) {
      for (const { requestId } of returned) settled.add(requestId);
      pipeline.pendingUserMessages = [
        ...returned.map(({ id, text, createdAt }): PipelineUserMessage => ({
          id,
          text,
          createdAt,
        })),
        ...queue,
      ];
    }
  }
  if (settled.size === 0) return changed;
  const rest = pipeline.pendingUserSteers!.filter((steer) => !settled.has(steer.requestId));
  if (rest.length > 0) pipeline.pendingUserSteers = rest;
  else delete pipeline.pendingUserSteers;
  return true;
}

/**
 * Whether a finished turn must wait for its steers to be accounted for before
 * another message goes out or the stage advances. Bounded: after
 * {@link MAX_WAITING_USER_STEER_CHECKS} passes they are kept for the user to
 * check, like any other unconfirmed steer. Changes the pipeline either way.
 */
export function holdForWaitingUserSteers(
  pipeline: BuildPipeline,
  gate: {
    count(scope: string, trigger: PollTrigger): boolean;
    exhausted(scope: string, count: number, limit: number): boolean;
    clear(scope: string): void;
  },
  trigger: PollTrigger,
): boolean {
  const waiting = waitingUserSteers(pipeline);
  const scope = `${pipeline.id}\0user-steers`;
  const checks = Math.max(0, ...waiting.map((steer) => steer.waiting!.checks ?? 0));
  if (
    checks >= MAX_WAITING_USER_STEER_CHECKS ||
    gate.exhausted(scope, checks, MAX_WAITING_USER_STEER_CHECKS)
  ) {
    gate.clear(scope);
    retainWaitingUserSteers(pipeline);
    return false;
  }
  if (gate.count(scope, trigger))
    for (const steer of waiting) steer.waiting = { ...steer.waiting!, checks: checks + 1 };
  return true;
}
