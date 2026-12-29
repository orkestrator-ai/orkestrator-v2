/**
 * The project notes this bridge gives a thread again after a compaction
 * (`@orkestrator/protocol/compaction-notes`).
 *
 * `thread/inject_items` appends to the history the model sees. During a turn
 * app-server hands the item over with the next request but one after the
 * compaction, as it does a steer, and it draws no row; on an idle thread it
 * starts no turn. Observed on Codex 0.179.0. An agent whose first response
 * after the compaction would have been its last is asked once more, inside the
 * same turn. A compaction outside a turn (`/compact`) injects nothing: the next
 * prompt carries the notes.
 */
import {
  answerCompactionNotes,
  COMPACTION_NOTES_ACTION,
  COMPACTION_NOTES_LIMITS,
  CompactionNotesHolder,
} from "@orkestrator/protocol/compaction-notes";
import {
  contextGenerationToken,
  newContextGeneration,
} from "@orkestrator/protocol/context-generation";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppServerEngine } from "./engine/app-server-engine.js";
import type { ThreadContext } from "./sessions/thread-registry.js";

const log = createLogger("bridge.codex");

export const compactionNotes = new CompactionNotesHolder();

/** The injection of the thread's latest compaction, kept until its turn ends. */
export interface CompactionNotesInjection {
  turnId: string;
  /** The turn did not finish, so the model may never have read the notes. */
  lost?: true;
}

/**
 * A compaction completed inside the running turn. Called from the stdout loop,
 * so it starts the request and returns; a failure only means that the next
 * prompt carries the notes.
 */
export function injectCompactionNotes(
  engine: Pick<AppServerEngine, "injectDeveloperText">,
  context: ThreadContext,
  turnId: string,
): void {
  if (context.activeTurn?.turnId !== turnId) return;
  // Sessions that share a thread share its context and its project.
  const sessionIds = [...context.bridgeSessionIds];
  const notes = sessionIds.map((id) => compactionNotes.heldFor(id)).find((held) => held);
  if (!notes) return;
  const contextGeneration = contextGenerationToken(
    (context.contextGeneration ??= newContextGeneration()),
  );
  const injection: CompactionNotesInjection = { turnId };
  context.compactionNotes = injection;
  void engine.injectDeveloperText(context.threadId, notes.text).then(
    () => {
      if (injection.lost) return;
      for (const id of sessionIds) {
        if (context.bridgeSessionIds.has(id)) {
          compactionNotes.recordGiven(id, { revision: notes.revision, contextGeneration });
        }
      }
      log.debug("project-notes.given-after-compaction", { revision: notes.revision });
    },
    (error: unknown) => {
      log.warn("project-notes.injection-failed", {
        revision: notes.revision,
        error: formatLogError(error, { message: false, stack: false }),
      });
    },
  );
}

/** A turn ended. One that did not complete may have dropped what was still queued for it. */
export function settleCompactionNotes(
  context: ThreadContext,
  turnId: string,
  completed: boolean,
): void {
  const injection = context.compactionNotes;
  if (injection?.turnId !== turnId) return;
  context.compactionNotes = undefined;
  if (completed) return;
  injection.lost = true;
  for (const id of context.bridgeSessionIds) compactionNotes.withdrawGiven(id);
}

/** `GET` and `POST /session/:id/project-notes` (`answerCompactionNotes`). */
export function registerCompactionNotesRoute(app: Hono): void {
  const path = `/session/:id/${COMPACTION_NOTES_ACTION}` as const;
  app.get(path, (c) =>
    c.json(answerCompactionNotes(compactionNotes, c.req.param("id")!, { method: "GET" }).body),
  );
  app.post(
    path,
    bodyLimit({
      // A JSON escape is at most six bytes for one of the text's.
      maxSize: COMPACTION_NOTES_LIMITS.maxTextBytes * 6 + 1_024,
      onError: (c) => c.json({ error: "Project notes are too large" }, 413),
    }),
    async (c) => {
      const body: unknown = await c.req.json().catch(() => undefined);
      const answer = answerCompactionNotes(compactionNotes, c.req.param("id")!, {
        method: "POST",
        body,
      });
      return c.json(answer.body, answer.status);
    },
  );
}
