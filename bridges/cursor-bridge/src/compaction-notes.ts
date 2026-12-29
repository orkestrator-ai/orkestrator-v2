/**
 * The project notes this bridge gives an agent again after a compaction
 * (`@orkestrator/protocol/compaction-notes`).
 *
 * Cursor's SDK (1.6.1) has no place of its own for context after a
 * compaction, so the text is steered into the running run, in a
 * system-instructions frame that the transcript leaves out. A steer that comes
 * too late for the run is not sent as a follow-up, which would start a turn:
 * the next prompt carries the notes. So it is after `/compact`, whose run is
 * the summary itself.
 */
import { CompactionNotesHolder } from "@orkestrator/protocol/compaction-notes";
import {
  contextGenerationToken,
  newContextGeneration,
} from "@orkestrator/protocol/context-generation";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { SessionState } from "./state.js";

const log = createLogger("bridge.cursor");

export const compactionNotes = new CompactionNotesHolder();

type Run = NonNullable<SessionState["activeRun"]>;

/** What the session's latest compaction was given. In memory only. */
export interface CompactionNotesSteer {
  revision: number;
  delivered?: true;
}

const summarizeRuns = new WeakSet<Run>();

/** This run is an `agent.summarize()`: it has no turn to steer. */
export function noteSummarizeRun(run: Run): void {
  summarizeRuns.add(run);
}

function recordGiven(state: SessionState, revision: number): void {
  compactionNotes.recordGiven(state.id, {
    revision,
    contextGeneration: contextGenerationToken((state.contextGeneration ??= newContextGeneration())),
  });
}

/** The main agent's compaction completed. Called from the SDK's callback, so it never waits. */
export function steerCompactionNotes(state: SessionState): void {
  state.compactionNotes = undefined;
  const run = state.activeRun;
  if (
    !run?.steer ||
    summarizeRuns.has(run) ||
    state.status !== "running" ||
    state.closed ||
    state.turnCancelRequested ||
    !run.supports("stream")
  ) {
    return;
  }
  const notes = compactionNotes.heldFor(state.id);
  if (!notes) return;
  const steer: CompactionNotesSteer = { revision: notes.revision };
  state.compactionNotes = steer;
  void Promise.resolve()
    .then(() => run.steer!(notes.text))
    .then(
      (outcome) => {
        // Any other answer means that the run did not take them: too late, or
        // (cloud runs only) queued as the follow-up that starts the next run.
        // A later compaction dropped them again and was given its own.
        if (outcome !== "complete_delivered" || state.compactionNotes !== steer) return;
        steer.delivered = true;
        recordGiven(state, steer.revision);
        log.debug("project-notes.given-after-compaction", { revision: steer.revision });
      },
      (error: unknown) => {
        log.warn("project-notes.steer-failed", {
          revision: notes.revision,
          error: formatLogError(error, { message: false, stack: false }),
        });
      },
    );
}

/**
 * The summary's text can arrive after its completion, and moves the context
 * generation once more for the same compaction. Notes delivered in between are
 * still there.
 */
export function noteLateSummary(state: SessionState): void {
  if (state.compactionNotes?.delivered) recordGiven(state, state.compactionNotes.revision);
}
