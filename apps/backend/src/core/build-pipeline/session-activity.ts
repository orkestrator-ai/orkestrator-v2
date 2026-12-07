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
 * thinking. Set `recordDetails` only at a checkpoint when unrelated callers
 * can also save this session; lifecycle changes are recorded either way.
 */
export function recordPipelineSessionActivity(
  session: PipelineSession,
  observed: ProviderSessionActivity | undefined,
  turnRunning: boolean,
  recordDetails = true,
): PipelineSessionActivityChange {
  const previous = session.activity;
  const next = pipelineSessionActivity({
    backgroundTasks: observed?.backgroundTasks ?? previous?.backgroundTasks,
    turn: turnRunning ? observed?.turn : undefined,
  });
  if (isDeepStrictEqual(next, previous)) return UNCHANGED;
  const transition = isPipelineSessionActivityTransition(previous, next);
  if (!recordDetails && !transition) return UNCHANGED;
  if (next) session.activity = next;
  else delete session.activity;
  return { changed: true, transition };
}

/** Keep reported outcomes when a stage stops, without guessing how live tasks ended. */
export function settlePipelineSessionActivity(
  session: PipelineSession,
  observed?: ProviderSessionActivity,
): PipelineSessionActivityChange {
  const waitCleared = session.awaitingBackgroundWork !== undefined;
  delete session.awaitingBackgroundWork;
  const tasks = observed?.backgroundTasks ?? session.activity?.backgroundTasks;
  const change = recordPipelineSessionActivity(
    session,
    {
      backgroundTasks: tasks?.filter(
        ({ status }) => status === "completed" || status === "failed" || status === "killed",
      ),
    },
    false,
  );
  return { ...change, changed: change.changed || waitCleared };
}
