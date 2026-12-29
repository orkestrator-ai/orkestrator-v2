/**
 * The project notes this bridge gives a session again after a compaction
 * (`@orkestrator/protocol/compaction-notes`).
 *
 * Pi (1.11.0) takes a custom message for the model that no transcript shows
 * (`display: false`). Where it goes depends on when the compaction ran:
 *
 * - between two responses of a run, or before Pi retries a response the full
 *   context refused: steered in, so the next request holds it;
 * - before a run's first request, after its last response, or on an idle
 *   session (`/compact`): appended with `triggerTurn: false`, which neither
 *   starts a run nor continues a finished one.
 *
 * It counts as given once Pi reports the message as part of the session.
 */
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { CompactionNotesHolder } from "@orkestrator/protocol/compaction-notes";
import {
  contextGenerationToken,
  newContextGeneration,
} from "@orkestrator/protocol/context-generation";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { SessionState } from "./state.js";

const log = createLogger("bridge.pi");

export const compactionNotes = new CompactionNotesHolder();

const CUSTOM_TYPE = "orkestrator-project-notes";

/** Follow one session event. Synchronous: it runs in Pi's own event callback. */
export function followCompactionNotes(
  state: SessionState,
  event: AgentSessionEvent,
  session: Pick<AgentSession, "sendCustomMessage">,
): void {
  switch (event.type) {
    case "agent_start":
      state.agentLoopRunning = true;
      return;
    case "agent_end":
      state.agentLoopRunning = false;
      return;
    case "compaction_end":
      if (event.result && !event.aborted) {
        addNotes(state, session, state.agentLoopRunning === true || event.willRetry);
      }
      return;
    case "message_start": {
      const { message } = event;
      if (message.role !== "custom" || message.customType !== CUSTOM_TYPE) return;
      const revision = (message.details as { revision?: unknown } | undefined)?.revision;
      if (typeof revision !== "number") return;
      compactionNotes.recordGiven(state.id, {
        revision,
        contextGeneration: contextGenerationToken(
          (state.contextGeneration ??= newContextGeneration()),
        ),
      });
      log.debug("project-notes.given-after-compaction", { revision });
      return;
    }
    default:
  }
}

function addNotes(
  state: SessionState,
  session: Pick<AgentSession, "sendCustomMessage">,
  runGoesOn: boolean,
): void {
  const notes = compactionNotes.heldFor(state.id);
  if (!notes) return;
  session
    .sendCustomMessage(
      {
        customType: CUSTOM_TYPE,
        content: notes.text,
        display: false,
        details: { revision: notes.revision },
      },
      runGoesOn ? { deliverAs: "steer" } : { triggerTurn: false },
    )
    .catch((error: unknown) => {
      log.warn("project-notes.add-failed", {
        revision: notes.revision,
        error: formatLogError(error, { message: false, stack: false }),
      });
    });
}
