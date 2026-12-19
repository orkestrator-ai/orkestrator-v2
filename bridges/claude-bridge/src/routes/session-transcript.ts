import type { Context, Hono } from "hono";
import { compress } from "hono/compress";
import {
  bridgeTranscriptDetailRouteBodyWithEarlier,
  bridgeTranscriptOutputRouteBodyWithEarlier,
  bridgeTranscriptPageRouteBodyWithEarlier,
  bridgeTranscriptRouteBody,
  type BridgeTranscriptSource,
} from "@orkestrator/protocol/node/bridge-transcript-routes";
import { idleTranscriptPreview, idleTranscriptTail } from "../services/idle-transcript-tail.js";
import { earlierHistoryFor } from "../services/earlier-history.js";
import {
  getSessionMessages,
  hydratePersistedSessionMessages,
  peekSession,
} from "../services/session-manager.js";
import { readTranscriptVersion } from "../services/transcript-revision.js";
import type { NormalizedMessage } from "../types/index.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("bridge.claude");

/**
 * What every transcript route of one resident session reads right now.
 *
 * The token is built from the session's transcript revision and epoch rather
 * than a hash of the history, so an unchanged poll touches no message. That is
 * only sound because every mutation of `messages` marks the revision
 * (`services/transcript-revision.ts`). Messages, loaded state and version are
 * read together here, so a summary, a detail locator and a page cursor always
 * describe the same array.
 *
 * `peekSession` only: building a source never materializes a persisted session
 * or probes the catalogue. The summary route materializes one first (see
 * {@link registerSessionTranscriptRoutes}); detail and page never do.
 * Only the summary refreshes the idle clock.
 *
 * A hydrated transcript begins at the session's last compaction. The source
 * names what the rollout holds before that as `earlier`
 * (`services/earlier-history.ts`), which the page, detail and output routes
 * read on demand; the summary only says that it is there.
 */
export function claudeTranscriptSource(
  id: string,
  generation: string,
  touch = false,
): { source: BridgeTranscriptSource<NormalizedMessage>; needsHydration: boolean } | undefined {
  const sessionData = peekSession(id);
  if (!sessionData) return undefined;
  const needsHydration = sessionData.persistedMessagesLoaded === false;
  // An idle preview exists only until a full history is installed, including
  // while a prompt that claimed the transcript is still reading it.
  const tail = idleTranscriptTail(sessionData);
  // A prompt claims the transcript (`persistedMessagesLoaded = true`) before
  // its own pre-turn read has installed the history; while that read is in
  // flight `messages` is still the preview and must not read as a complete,
  // current (and possibly empty) conversation.
  const loaded = !needsHydration && sessionData.persistedHydration === undefined && !tail;
  const resident = touch ? getSessionMessages(id) : sessionData.messages;
  const messages = tail ? idleTranscriptPreview(tail, resident) : resident;
  const version = readTranscriptVersion(sessionData);
  const earlier = loaded ? earlierHistoryFor(sessionData, version.epoch) : undefined;
  return {
    needsHydration,
    source: {
      messages,
      sessionIdentity: id,
      generation,
      // The prefix keeps the long-standing preview/hydrated distinction
      // visible to readers; the epoch separates successive histories of each.
      // A cursor minted in the preview therefore expires once hydration
      // installs the full history, rather than naming a position in it.
      contentEpoch: `${loaded ? "hydrated" : "preview"}:${version.epoch}`,
      revision: version.revision,
      complete: loaded,
      freshness: loaded ? "current" : "cached",
      title: sessionData.title,
      ...(sessionData.revisedRows
        ? {
            revisedMessageIds: sessionData.revisedRows.ids(),
            revisedRowsOverflowVersion: sessionData.revisedRows.overflowVersion,
          }
        : {}),
      ...(earlier ? { earlier } : {}),
    },
  };
}

/**
 * Gzip for the detail and page reads, registered by the composition root
 * beside the transcript's own. Exact details carry the tool output and images
 * summaries leave out and pages carry history: both are as compressible as the
 * transcript. `Vary` keeps a shared cache from serving gzip to a plain client.
 */
export function compressTranscriptReads(app: Hono): void {
  for (const path of ["/session/:id/transcript/detail", "/session/:id/transcript/page"]) {
    app.use(path, async (c, next) => {
      await next();
      c.res.headers.append("Vary", "Accept-Encoding");
    });
    app.use(path, compress({ encoding: "gzip" }));
  }
}

function query(c: Context) {
  return (name: string) => c.req.query(name);
}

/**
 * `GET /:id/transcript`, `/:id/transcript/detail` and `/:id/transcript/page`.
 *
 * The summary route keeps its 404 for an unknown session (unchanged v1
 * contract). Detail and page are newer: an older bridge answers them 404, so
 * they answer an unknown session in band (`missing` / `expired`) instead.
 * Neither of them hydrates: they serve exactly what the summary route serves,
 * preview or hydrated, and it is the summary route that starts hydration.
 * A cursor or locator that names an earlier block is served from the rollout
 * instead, without changing the session.
 *
 * The summary route first materializes a session that exists on disk but is
 * not resident yet (after a bridge restart), exactly as `/messages` does, so
 * its 404 means the session does not exist. Bridges before this change
 * answered 404 there too, and a backend `/messages` fallback loaded the
 * session; that fallback retired on 2026-11-15 (#2285), so the backend
 * now reads this 404 as a missing session.
 */
export function registerSessionTranscriptRoutes(
  app: Hono,
  generation: string,
  materialize: (
    id: string,
  ) => Promise<
    { ok: true } | { ok: false; body: { error: string }; status: 400 | 404 | 409 | 500 | 503 }
  >,
): void {
  // Transcript-first display route. Persisted hydration continues in the
  // background; callers keep the preview visible and poll its conditional
  // token. The response is serialized before hydration is started, so the
  // token always describes exactly the content it was sent with.
  app.get("/:id/transcript", async (c) => {
    const id = c.req.param("id");
    if (!peekSession(id)) {
      const resolved = await materialize(id);
      if (!resolved.ok) return c.json(resolved.body, resolved.status);
    }
    const read = claudeTranscriptSource(id, generation, true);
    if (!read) return c.json({ error: "Session not found" }, 404);
    const response = c.json(bridgeTranscriptRouteBody(read.source, query(c)));
    if (read.needsHydration) {
      void hydratePersistedSessionMessages(id).catch((error) => {
        log.warn("transcript.background-hydrate-failed", {
          error: formatLogError(error, { stack: false }),
        });
      });
    }
    return response;
  });

  app.get("/:id/transcript/detail", async (c) =>
    c.json(
      await bridgeTranscriptDetailRouteBodyWithEarlier(
        claudeTranscriptSource(c.req.param("id"), generation)?.source,
        query(c),
      ),
    ),
  );

  app.get("/:id/transcript/output", async (c) =>
    c.json(
      await bridgeTranscriptOutputRouteBodyWithEarlier(
        claudeTranscriptSource(c.req.param("id"), generation)?.source,
        query(c),
      ),
    ),
  );

  app.get("/:id/transcript/page", async (c) =>
    c.json(
      await bridgeTranscriptPageRouteBodyWithEarlier(
        claudeTranscriptSource(c.req.param("id"), generation)?.source,
        query(c),
      ),
    ),
  );
}
