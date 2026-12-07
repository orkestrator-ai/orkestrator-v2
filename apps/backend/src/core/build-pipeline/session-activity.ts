import {
  isPipelineSessionActivityTransition,
  pipelineSessionActivity,
} from "@orkestrator/protocol/build-pipeline-session-activity";
import type { PipelineSession } from "@orkestrator/protocol/build-pipeline";
import type { ProviderSessionActivity } from "../agent-provider-contract.js";
import { isDeepStrictEqual } from "node:util";

export interface PipelineSessionActivityChange {
  /** The stored record differs from what was there. */
  changed: boolean;
  /**
   * The change is one a reader should see at once (a task started or settled,
   * compaction began or ended), so the caller saves now rather than at the
   * transcript persist boundary.
   */
  transition: boolean;
}

const UNCHANGED: PipelineSessionActivityChange = { changed: false, transition: false };

/**
 * Keeps the stage's copy of what its agent is doing beyond the transcript.
 *
 * `observed` is the provider's own report from the read this pass made. Tasks
 * the read did not report stay as they were; an empty report clears them.
 * Turn activity is kept only while a model turn runs (`turnRunning`): a turn
 * that ended while background work goes on is no longer compacting or
 * thinking.
 */
export function recordPipelineSessionActivity(
  session: PipelineSession,
  observed: ProviderSessionActivity | undefined,
  turnRunning: boolean,
): PipelineSessionActivityChange {
  const previous = session.activity;
  const next = pipelineSessionActivity({
    backgroundTasks: observed?.backgroundTasks ?? previous?.backgroundTasks,
    turn: turnRunning ? observed?.turn : undefined,
  });
  if (isDeepStrictEqual(next, previous)) return UNCHANGED;
  if (next) session.activity = next;
  else delete session.activity;
  return { changed: true, transition: isPipelineSessionActivityTransition(previous, next) };
}
