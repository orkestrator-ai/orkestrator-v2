/**
 * Which threads app-server holds as archived, for the resume list.
 *
 * The list needs every archived row only when it shows them. Otherwise it only
 * asks which of the rollouts it found on disk are archived, and Codex 0.173.0
 * answers exactly that with `ThreadListParams.includedThreadIds`: at most 100
 * ids per request, repeated on every page. An app-server that rejects the
 * parameter (an older Codex) gets the full archived listing instead.
 */
import { AppServerRpcError } from "../app-server/errors.js";
import { MAX_INCLUDED_THREAD_IDS, type CodexEngine, type EngineThread } from "../engine/types.js";

/**
 * Candidates beyond which the full listing is used instead: past this many
 * targeted requests, paging through every archived thread costs no more.
 */
export const MAX_TARGETED_ARCHIVE_LOOKUP_IDS = 500;

export interface ArchivedThreads {
  ids: Set<string>;
  /** Every archived thread read, by id (all of them for a full listing). */
  threads: Map<string, EngineThread>;
}

type ThreadLister = Pick<CodexEngine, "listThreads">;

async function readPages(
  engine: ThreadLister,
  cwd: string,
  into: ArchivedThreads,
  includedThreadIds?: readonly string[],
): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await engine.listThreads({
      cwd,
      onlyArchived: true,
      ...(includedThreadIds ? { includedThreadIds } : {}),
      ...(cursor ? { cursor } : {}),
    });
    for (const thread of page.threads) {
      if (!thread.id) continue;
      into.ids.add(thread.id);
      into.threads.set(thread.id, thread);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
}

/**
 * The archived threads among `candidateIds`, or every archived thread when
 * `candidateIds` is undefined or too long to ask for. A failure keeps what the
 * pages already read returned; the caller still has its path filter.
 */
export async function listArchivedThreads(
  engine: ThreadLister,
  cwd: string,
  candidateIds?: readonly string[],
): Promise<ArchivedThreads> {
  const archived: ArchivedThreads = { ids: new Set(), threads: new Map() };
  const candidates = candidateIds ? [...new Set(candidateIds)] : undefined;
  try {
    if (candidates && candidates.length <= MAX_TARGETED_ARCHIVE_LOOKUP_IDS) {
      try {
        for (let start = 0; start < candidates.length; start += MAX_INCLUDED_THREAD_IDS) {
          const chunk = candidates.slice(start, start + MAX_INCLUDED_THREAD_IDS);
          await readPages(engine, cwd, archived, chunk);
        }
        return archived;
      } catch (error) {
        // A server without the parameter refuses the request outright; any
        // other failure keeps the pages already read, as the full listing does.
        if (!(error instanceof AppServerRpcError)) return archived;
      }
    }
    await readPages(engine, cwd, archived);
  } catch {
    // Keep IDs from pages already read.
  }
  return archived;
}
