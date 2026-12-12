import type { PipelineSession } from "@orkestrator/protocol/build-pipeline";
import type { PersistedBuildPipeline } from "../models.js";
import {
  stablePrefix,
  type TranscriptRead,
  type TranscriptReadWindow,
} from "./transcript-store.js";
import {
  LEGACY_BUILD_PIPELINE_SNAPSHOT_LIMIT_BYTES,
  committedTranscriptCursor,
  snapshotWithoutInlineTranscripts,
} from "./transcripts.js";
import { normalizeOpenCodeDisplayEntry } from "../opencode2/index.js";
import { createHash } from "node:crypto";
import { omitBuildPipelineDetail } from "@orkestrator/protocol/build-pipeline-detail";
import {
  extractBuildPipelineLive,
  omitBuildPipelineLive,
  type BuildPipelineLive,
} from "@orkestrator/protocol/build-pipeline-live";

/**
 * Transcript-aware projections for the build-pipeline read commands.
 *
 * Control records are returned without transcript bodies. A caller that wants
 * bodies names the revision/count it already holds per session and receives
 * only the referenced window each stale session needs, read straight from the
 * transcript store (or the legacy inline array of an unmigrated record).
 *
 * Stored bodies are the provider's raw messages. OpenCode entries are
 * normalized to display messages here, on the way out, so a pipeline persisted
 * by any version renders through the renderer's one generic transcript path.
 */

/**
 * Transcript bytes one conditional read may return. Matches the bound the
 * inline format put on a whole snapshot, so a response is never larger than
 * before the split; sessions past it are marked deferred and fetched by the
 * next read.
 */
export const BUILD_PIPELINE_PATCH_BUDGET_BYTES = LEGACY_BUILD_PIPELINE_SNAPSHOT_LIMIT_BYTES;

export interface BuildPipelineMessagePatch {
  sessionKey: string;
  baseRevision?: number;
  baseCount?: number;
  startIndex: number;
  revision: number;
  messages: unknown[];
  /** The stored transcript could not be read; the client keeps what it has. */
  unavailable?: true;
  /** Over this response's budget; the client asks again. */
  deferred?: true;
  /** Some history was not retained (see the session's transcript reference). */
  complete?: false;
}

export interface TranscriptReader {
  readBuildPipelineTranscript(
    pipelineId: string,
    session: Pick<PipelineSession, "sessionKey" | "transcript" | "messages" | "messageRevision">,
    /** `maxBytes` is a hint: a reader may return more, the projection still bounds the patch. */
    window?: TranscriptReadWindow,
  ): Promise<TranscriptRead>;
}

type Cursor = { revision: number; count: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCursor(value: unknown): value is Cursor {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.revision) &&
    (value.revision as number) >= 0 &&
    Number.isSafeInteger(value.count) &&
    (value.count as number) >= 0
  );
}

/** A record safe to return from any read: no inline transcript bodies. */
export function withoutTranscriptBodies(record: PersistedBuildPipeline): PersistedBuildPipeline {
  const snapshot = snapshotWithoutInlineTranscripts(record.snapshot);
  return snapshot === record.snapshot ? record : { ...record, snapshot };
}

/**
 * The detail a renderer read asked about (`knownDetailFingerprint`): the
 * record's current detail fingerprint, and whether the caller already holds
 * that detail. `null` fingerprint: the detail cannot be split, never omitted.
 */
export interface DetailReadInput {
  fingerprint: string | null;
  known: string;
}

/**
 * The fingerprint of what a renderer's control read carries apart from the
 * detail and the live fields (`@orkestrator/protocol/build-pipeline-live`):
 * equal fingerprints mean only live fields (or detail) differ. `null` when
 * the record cannot be split, which is never answered live (network-bytes
 * 2001).
 */
export function buildPipelineControlFingerprint(record: PersistedBuildPipeline): string | null {
  const projected = withoutTranscriptBodies(record);
  if (!extractBuildPipelineLive(projected.snapshot)) return null;
  const { revision: _revision, updatedAt: _updatedAt, snapshot, ...envelope } = projected;
  const control = omitBuildPipelineLive(omitBuildPipelineDetail(snapshot));
  const digest = createHash("sha256").update(JSON.stringify({ envelope, control }));
  return `cf1:${digest.digest("hex").slice(0, 32)}`;
}

/** The live fields of `record` as a renderer read carries them, or `null`. */
export function buildPipelineLiveFields(record: PersistedBuildPipeline): BuildPipelineLive | null {
  return extractBuildPipelineLive(withoutTranscriptBodies(record).snapshot);
}

/** Whether a read that named `detail` may leave the record's detail out. */
export function detailOmittable(detail: DetailReadInput | undefined): boolean {
  return detail !== undefined && detail.fingerprint !== null && detail.known === detail.fingerprint;
}

/** `record` for a renderer read: without transcript bodies, and without its detail when held. */
export function projectRendererRecord(
  record: PersistedBuildPipeline,
  detail: DetailReadInput | undefined,
): PersistedBuildPipeline {
  const projected = withoutTranscriptBodies(record);
  return detailOmittable(detail)
    ? { ...projected, snapshot: omitBuildPipelineDetail(projected.snapshot) }
    : projected;
}

/**
 * The detail fields of a renderer read's answer: present only when the read
 * named a fingerprint. `detailFingerprint` is absent when the detail cannot
 * be split, which tells the caller to drop what it holds.
 */
export function detailResponseFields(detail: DetailReadInput | undefined): {
  detailFingerprint?: string;
  detailOmitted?: true;
} {
  if (!detail || detail.fingerprint === null) return {};
  return {
    detailFingerprint: detail.fingerprint,
    ...(detailOmittable(detail) ? { detailOmitted: true as const } : {}),
  };
}

function sessionNeedsPatch(session: PipelineSession, cursor: Cursor | undefined): boolean {
  const committed = committedTranscriptCursor(session);
  if (committed.revision === 0 && committed.count === 0) return false;
  return !cursor || cursor.revision !== committed.revision || cursor.count !== committed.count;
}

function validSessions(snapshot: unknown): PipelineSession[] {
  if (!isRecord(snapshot) || !Array.isArray(snapshot.sessions)) return [];
  return (snapshot.sessions as unknown[]).filter(
    (session): session is PipelineSession =>
      isRecord(session) &&
      typeof session.sessionKey === "string" &&
      session.sessionKey.length > 0 &&
      (session.messageRevision === undefined || Number.isSafeInteger(session.messageRevision)),
  );
}

/**
 * Conditional point read: `unchanged` only when the control revision and every
 * session's transcript cursor match; otherwise the body-free record plus one
 * patch per stale session, newest-needed first and within the byte budget.
 */
export async function conditionalBuildPipelineRead(
  reader: TranscriptReader,
  record: PersistedBuildPipeline,
  input: {
    knownRevision?: unknown;
    knownSessions: Record<string, unknown>;
    prioritySessionKey?: unknown;
    /** Present when the caller named the detail fingerprint it holds. */
    detail?: DetailReadInput;
  },
  budgetBytes = BUILD_PIPELINE_PATCH_BUDGET_BYTES,
  /**
   * Places published transcript artifacts beside their calls in a patch's
   * rows (`BuildPipelineService.placeStageArtifacts`). Rows are never added or
   * removed, so `startIndex`/`baseCount` still address the client's copy.
   */
  placeArtifacts?: (sessionKey: string, rows: unknown[]) => unknown[],
): Promise<
  | { unchanged: true; revision: number }
  | {
      unchanged: false;
      record: PersistedBuildPipeline;
      messagePatches: BuildPipelineMessagePatch[];
      detailFingerprint?: string;
      detailOmitted?: true;
    }
> {
  const sessions = validSessions(record.snapshot);
  const cursorFor = (session: PipelineSession) => {
    const cursor = input.knownSessions[session.sessionKey];
    return isCursor(cursor) ? cursor : undefined;
  };
  const stale = sessions.filter((session) => sessionNeedsPatch(session, cursorFor(session)));
  if (
    Number.isSafeInteger(input.knownRevision) &&
    input.knownRevision === record.revision &&
    stale.length === 0
  ) {
    return { unchanged: true, revision: record.revision };
  }
  const currentIndex = isRecord(record.snapshot)
    ? (record.snapshot.currentSessionIndex as number)
    : -1;
  const currentKey = sessions[currentIndex]?.sessionKey;
  const rank = (session: PipelineSession): number => {
    if (session.sessionKey === input.prioritySessionKey) return 0;
    if (cursorFor(session)) return 1;
    if (session.sessionKey === currentKey) return 2;
    return 3;
  };
  const ordered = stale
    .map((session, index) => ({ session, index }))
    .sort((left, right) => rank(left.session) - rank(right.session) || right.index - left.index);
  const projectedRecord = projectRendererRecord(record, input.detail);
  const detailFields = detailResponseFields(input.detail);
  const responseAllowance =
    budgetBytes -
    Buffer.byteLength(
      JSON.stringify({
        unchanged: false,
        record: projectedRecord,
        messagePatches: [],
        ...detailFields,
      }),
      "utf8",
    );
  let remaining = responseAllowance;
  const messagePatches: BuildPipelineMessagePatch[] = [];
  const defer = (sessionKey: string, revision: number) => {
    const patch: BuildPipelineMessagePatch = {
      sessionKey,
      startIndex: 0,
      revision,
      messages: [],
      deferred: true,
    };
    const size =
      Buffer.byteLength(JSON.stringify(patch), "utf8") + (messagePatches.length > 0 ? 1 : 0);
    if (size <= remaining) {
      messagePatches.push(patch);
      remaining -= size;
    }
  };
  for (const { session } of ordered) {
    const committed = committedTranscriptCursor(session);
    const cursor = cursorFor(session);
    const mayHaveBase = cursor !== undefined && cursor.count > 0;
    if (remaining <= 0) {
      defer(session.sessionKey, committed.revision);
      continue;
    }
    // Overlap by one: the entry the client saw last may still have streamed.
    // One budgeted read serves the whole patch: the store pins one manifest
    // and reads each overlapping chunk once, stopping at the byte budget, so
    // a stored 48 MiB body is materialized only when it is the next row due.
    const tailStart = mayHaveBase ? cursor.count - 1 : 0;
    let read = await reader.readBuildPipelineTranscript(record.id, session, {
      fromIndex: tailStart,
      maxBytes: remaining,
    });
    // An unrelated generation cannot use the client's tail. A continuation
    // of the same substituted generation can keep paging from that base.
    const exactBase =
      read.status === "found" &&
      mayHaveBase &&
      cursor.count <= read.messageCount &&
      (read.substituted
        ? cursor.revision === read.revision
        : cursor.revision === committed.revision);
    // A newer revision of the same session keeps the client's leading rows up
    // to the first one an intervening checkpoint edited (the store records
    // where each checkpoint's edit began), so a growing transcript is patched
    // from its edit rather than resent whole.
    const shared =
      read.status === "found" &&
      !exactBase &&
      mayHaveBase &&
      (read.substituted || read.revision === committed.revision)
        ? stablePrefix(read, cursor.revision)
        : undefined;
    const editedBase = shared !== undefined && shared > 0;
    let patchedFromBase = exactBase || editedBase;
    if (read.status === "found" && editedBase && shared < tailStart) {
      const initial = read;
      read = await reader.readBuildPipelineTranscript(record.id, session, {
        fromIndex: shared,
        maxBytes: remaining,
      });
      // Each store call reloads the manifest. The prefix proven by the first
      // read cannot be retained if a checkpoint landed before the reread,
      // even when that checkpoint reused the display revision. One full read
      // reconciles safely without an unbounded retry loop.
      if (
        read.status === "found" &&
        (read.manifestRevision !== initial.manifestRevision ||
          read.revision !== initial.revision ||
          read.substituted !== initial.substituted)
      ) {
        patchedFromBase = false;
        read = await reader.readBuildPipelineTranscript(record.id, session, {
          fromIndex: 0,
          maxBytes: remaining,
        });
      }
    } else if (read.status === "found" && !exactBase && !editedBase && tailStart > 0) {
      read = await reader.readBuildPipelineTranscript(record.id, session, {
        fromIndex: 0,
        maxBytes: remaining,
      });
    }
    // Without a recorded edit history reaching the client's revision, no
    // prefix can be retained. Reconcile from zero, then page under that
    // revision/count until all committed rows have arrived; never acknowledge
    // stale held rows.
    if (read.status !== "found") {
      const unavailable: BuildPipelineMessagePatch = {
        sessionKey: session.sessionKey,
        startIndex: 0,
        revision: committed.revision,
        messages: [],
        unavailable: true,
      };
      const size =
        Buffer.byteLength(JSON.stringify(unavailable), "utf8") +
        (messagePatches.length > 0 ? 1 : 0);
      if (size <= remaining) {
        messagePatches.push(unavailable);
        remaining -= size;
      }
      continue;
    }
    const patch: BuildPipelineMessagePatch = {
      sessionKey: session.sessionKey,
      ...(patchedFromBase ? { baseRevision: cursor!.revision, baseCount: cursor!.count } : {}),
      startIndex: read.startIndex,
      revision: read.substituted ? read.revision : committed.revision,
      messages: [],
      ...(read.complete ? {} : { complete: false as const }),
    };
    // Include the patch envelope and its comma in the response budget.
    const patchOverhead =
      Buffer.byteLength(JSON.stringify(patch), "utf8") + (messagePatches.length > 0 ? 1 : 0);
    let allowance = remaining - patchOverhead;
    let nextIndex = read.startIndex;
    let page: TranscriptRead = read;
    pages: while (page.status === "found") {
      for (const stored of page.messages) {
        // The store keeps what the provider returned; the renderer gets display
        // messages. One in, one out, so `startIndex`/`baseCount` still address
        // the client's copy. Measured after normalizing: that is what is sent.
        let message = normalizeOpenCodeDisplayEntry(stored, nextIndex);
        let bytes =
          Buffer.byteLength(JSON.stringify(message) ?? "null", "utf8") +
          (patch.messages.length > 0 ? 1 : 0);
        // A row that cannot fit even in an otherwise empty response must not
        // fence all later history forever. Keep one raw index and make the
        // display limitation explicit; the persisted provider body stays intact.
        if (bytes > responseAllowance - patchOverhead) {
          const display = isRecord(message) ? message : {};
          message = {
            id:
              typeof display.id === "string"
                ? display.id.slice(0, 512)
                : `pipeline-message-${nextIndex}`,
            role: display.role === "user" || display.role === "system" ? display.role : "assistant",
            content:
              "[Transcript entry omitted from display: its normalized body exceeds the response byte limit. The complete entry remains in the persisted transcript.]",
            ...(typeof display.createdAt === "string"
              ? { createdAt: display.createdAt.slice(0, 64) }
              : {}),
          };
          bytes =
            Buffer.byteLength(JSON.stringify(message), "utf8") +
            (patch.messages.length > 0 ? 1 : 0);
        }
        if (bytes > allowance) break pages;
        patch.messages.push(message);
        allowance -= bytes;
        nextIndex += 1;
      }
      if (nextIndex >= page.messageCount) break;
      // A reader that returned nothing without a budget stop is done.
      if (page.messages.length === 0 && !page.truncated) break;
      // The store budgets raw rows and stops before the row that would pass
      // the allowance. Read that row alone: its display form may still fit,
      // and one too large for any response becomes the placeholder above
      // instead of fencing later history. A reader that pages on its own
      // (fewer messages than asked, no budget stop) is asked for the rest.
      page = await reader.readBuildPipelineTranscript(
        record.id,
        session,
        page.truncated
          ? { fromIndex: nextIndex, toIndex: nextIndex + 1 }
          : { fromIndex: nextIndex, maxBytes: allowance },
      );
      if (
        page.status !== "found" ||
        page.substituted !== read.substituted ||
        page.revision !== read.revision ||
        page.manifestRevision !== read.manifestRevision ||
        page.startIndex !== nextIndex
      )
        break;
    }
    if (patch.messages.length === 0 && read.messageCount > read.startIndex) {
      defer(session.sessionKey, committed.revision);
      continue;
    }
    remaining = allowance;
    if (placeArtifacts) patch.messages = placeArtifacts(session.sessionKey, patch.messages);
    messagePatches.push(patch);
  }
  return {
    unchanged: false,
    record: projectedRecord,
    messagePatches,
    ...detailFields,
  };
}
