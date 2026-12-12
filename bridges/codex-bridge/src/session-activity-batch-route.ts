import type { Hono } from "hono";
import {
  answerSessionActivityBatch,
  SESSION_ACTIVITY_BATCH_PATH,
} from "@orkestrator/protocol/session-activity-batch";
import {
  changeEvidencePositionField,
  type ChangeEvidenceSpool,
} from "@orkestrator/protocol/node/change-tracking/evidence-spool";

export interface SessionActivityRuntime {
  getActivitySnapshot(sessionId: string): unknown;
}

/**
 * The one answer both `GET /session/:id/activity` and `POST /sessions/activity`
 * give for a session: the runtime's no-touch snapshot plus where this
 * process's change-evidence spool stands, so the backend reads
 * `/change-evidence` only when it moved.
 */
export function sessionActivityAnswer(
  runtime: SessionActivityRuntime,
  sessionId: string,
  spool?: () => ChangeEvidenceSpool,
): unknown {
  const snapshot = runtime.getActivitySnapshot(sessionId);
  if (!spool || typeof snapshot !== "object" || snapshot === null) return snapshot;
  return { ...snapshot, ...changeEvidencePositionField(spool) };
}

/**
 * `POST /sessions/activity` — `GET /session/:id/activity` for a bounded set of
 * sessions in one request.
 *
 * Each id is answered by `getActivitySnapshot`, the same synchronous no-touch
 * read the single route serves, so the two answers cannot drift: it never
 * calls `touchSession`, `registry.touch` or `ensureAttached`, and a detached
 * thread is reported detached rather than re-attached. An unknown session is
 * answered in band as `missing`; the route itself only 404s on a bridge that
 * predates it, which is how the backend detects support.
 *
 * Registered after the authentication middleware like every data route.
 */
export function registerSessionActivityBatchRoute(
  app: Hono,
  runtime: SessionActivityRuntime,
  spool?: () => ChangeEvidenceSpool,
): void {
  app.post(SESSION_ACTIVITY_BATCH_PATH, async (c) => {
    const answer = await answerSessionActivityBatch(
      c.req.raw.body,
      // Resolved per call so a replaced runtime method is honoured.
      (sessionId) => sessionActivityAnswer(runtime, sessionId, spool),
      { contentLength: c.req.header("content-length") },
    );
    return c.json(answer.body, answer.status as 200);
  });
}
