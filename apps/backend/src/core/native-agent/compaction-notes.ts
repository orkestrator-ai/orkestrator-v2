/**
 * Keeps the project notes ready beside every agent that follows them, for the
 * moment its context is compacted (docs/architecture/backend-operations.md,
 * "Project notes").
 *
 * The provider adds the text itself, in its own way, without waiting for the
 * backend (`@orkestrator/protocol/compaction-notes`); this only keeps what it
 * would add current: before each prompt, and when the notes change while a
 * turn may be running. Neither touches the turn. Everything here is best
 * effort: when it fails, the next prompt carries the notes.
 *
 * Which agents these are is decided by whoever sends the prompt
 * (`ProviderSendOptions.notesProjectId`).
 */
import { compactionNotes } from "@orkestrator/protocol/compaction-notes";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { boundedWait } from "@orkestrator/protocol/node/bounded-wait";
import type { NativeAgentRuntimeProvider } from "../agent-provider-contract.js";
import { notesUnlessUnreadable } from "../prompt-project-notes.js";
import type { StorageService } from "../storage/index.js";

const log = createLogger("native-agent");

/** Sessions one provider keeps notes ready for; the one prompted longest ago goes first. */
const MAX_SESSIONS = 256;
/** A prompt never waits longer than this for its session's notes to be handed over. */
const HAND_OVER_WAIT_MS = 2_000;

/** Where the notes come from, and when they change. */
export interface CompactionNotesSource {
  read(projectId: string): Promise<{ content: string; revision?: number }>;
  onChange(listener: (projectId: string) => void): () => void;
}

/** The notes as the backend stores them. Undefined for a test double without them. */
export function storedCompactionNotes(
  storage: Pick<StorageService, "kanban" | "addResourceChangeListener"> | undefined,
): CompactionNotesSource | undefined {
  if (!storage?.kanban?.getProjectNotes || !storage.addResourceChangeListener) {
    return undefined;
  }
  return {
    // Damaged notes are not handed over as none: the session keeps the text it has.
    read: (projectId) => storage.kanban.getProjectNotes(projectId, { unreadable: "throw" }),
    onChange: (listener) =>
      storage.addResourceChangeListener((change) => {
        if (change.resource === "project-notes") listener(change.id);
      }),
  };
}

interface FollowedSession {
  projectId: string;
  /** The session holds no text, as told by this provider. */
  empty?: boolean;
  /** One hand-over at a time, so an older text can never replace a newer one. */
  tail: Promise<void>;
}

/** Wraps a provider's `send` so the sessions it prompts are kept supplied. */
export function followProjectNotes(
  provider: NativeAgentRuntimeProvider,
  source: CompactionNotesSource,
): void {
  const hold = provider.holdCompactionNotes?.bind(provider);
  if (!hold) return;
  const sessions = new Map<string, FollowedSession>();
  let unsubscribe: (() => void) | undefined;
  let disposed = false;

  const handOver = (sessionId: string, session: FollowedSession): Promise<void> => {
    session.tail = session.tail.then(async () => {
      if (disposed || sessions.get(sessionId) !== session) return;
      try {
        // Read in turn, so the last hand-over always carries the newest text.
        const read = await notesUnlessUnreadable({ projectId: session.projectId }, () =>
          source.read(session.projectId),
        );
        if (!read) return;
        const { content, revision = 0 } = read;
        const notes = compactionNotes({ content, revision });
        // Told once: a bridge can outlive the backend that gave it a text.
        if (!notes && session.empty) return;
        // Not known until it answers: a hand-over that fails may have arrived.
        session.empty = false;
        await hold(sessionId, notes);
        session.empty = !notes;
      } catch (error) {
        log.debug("project-notes.hand-over-failed", {
          error: formatLogError(error, { message: false, stack: false }),
        });
      }
    });
    return session.tail;
  };

  const follow = (sessionId: string, projectId: string): FollowedSession => {
    const known = sessions.get(sessionId);
    const session: FollowedSession =
      known?.projectId === projectId ? known : { projectId, tail: Promise.resolve() };
    // Re-inserted, so the map stays in the order the sessions were prompted.
    sessions.delete(sessionId);
    sessions.set(sessionId, session);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
    unsubscribe ??= source.onChange((changed) => {
      for (const [id, entry] of sessions) {
        if (entry.projectId === changed) void handOver(id, entry);
      }
    });
    return session;
  };

  const send = provider.send.bind(provider);
  provider.send = async (sessionId, prompt, options) => {
    if (options.notesProjectId && !disposed) {
      const session = follow(sessionId, options.notesProjectId);
      await boundedWait(handOver(sessionId, session), HAND_OVER_WAIT_MS);
    }
    return send(sessionId, prompt, options);
  };
  const closeSession = provider.closeSession?.bind(provider);
  if (closeSession) {
    provider.closeSession = (sessionId) => {
      sessions.delete(sessionId);
      return closeSession(sessionId);
    };
  }
  const releaseSession = provider.releaseSession?.bind(provider);
  if (releaseSession) {
    provider.releaseSession = (sessionId) => {
      sessions.delete(sessionId);
      releaseSession(sessionId);
    };
  }
  const dispose = provider.dispose?.bind(provider);
  provider.dispose = () => {
    disposed = true;
    sessions.clear();
    unsubscribe?.();
    unsubscribe = undefined;
    return dispose?.();
  };
}
