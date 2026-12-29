import {
  answerCompactionNotes,
  COMPACTION_NOTES_ACTION,
  COMPACTION_NOTES_LIMITS,
} from "@orkestrator/protocol/compaction-notes";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compactionNotes } from "../services/compaction-notes.js";

/**
 * `GET` and `POST /session/:id/project-notes`: what a session gets after its
 * next compaction, and what it was given after the last one
 * (`answerCompactionNotes`). Neither resolves or touches the session.
 */
export function registerCompactionNotesRoute(app: Hono): void {
  const path = `/:id/${COMPACTION_NOTES_ACTION}` as const;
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
