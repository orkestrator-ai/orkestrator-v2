/**
 * A moved pipeline transcript, refreshed from a bounded window rather than a
 * whole `/messages` read (efficiency item 2005, finding T-9).
 *
 * The supervisor reads a running session's transcript only at a persist
 * boundary, and only when a bounded summary probe shows it moved since the
 * committed copy (`refreshMovedTranscript`). Each such boundary used to read
 * the whole transcript. Now the copy the last refresh observed is kept (with
 * the probe that preceded it) and only the newest rows are read again, as the
 * provider's raw v1 window, and spliced onto it.
 *
 * The splice is exact or it is not used. Rows before the window are kept only
 * when the bridge contract certifies them unchanged (`bridges/AGENTS.md`,
 * "Transcript rows"): a row changes after a newer row exists only through a
 * `revisedMessages` note, and a lost note moves `historyReconciliationToken`.
 * So the splice needs, against the copy's own probe:
 *
 * - the same history epoch, generation and reconciliation token;
 * - every revised row outside the raw window with the summary it had then;
 * - the raw window overlapping the copy's newest row (which may have changed
 *   while it was newest, when no note is written), at the absolute position
 *   the copy holds it: that also proves the copy starts at the history's
 *   first row, so `/messages` had not trimmed its head;
 * - a raw window at the summary's revision, with whole rows and every row
 *   of the probe's window inside it;
 * - a resulting copy within the legacy whole-response byte budget.
 *
 * Anything else reads the whole transcript, as before. The probe still
 * precedes every read, so a baseline never vouches for content newer than its
 * copy. Sealing chunks at row boundaries inside a turn (which would bound the
 * tail rewrite too) is not done here: it changes what is durable when and
 * needs the maintainer's sign-off (plan item 2005, Decision 3).
 */
import { createHash } from "node:crypto";
import type { PipelineSession } from "@orkestrator/protocol/build-pipeline";
import type {
  AgentSessionProvider,
  NativeAgentRuntimeProvider,
  ProviderTranscriptSnapshot,
} from "../agent-provider-contract.js";
import {
  hasProgressSnapshot,
  readTranscriptProgressSample,
  type ProgressReadKind,
  type ProgressSample,
} from "../native-agent/index.js";
import type { BuildPipelineTranscriptCheckpoints } from "./transcript-checkpoints.js";

/** Newest rows a bounded refresh asks for: a persist boundary's worth of movement. */
export const BOUNDED_REFRESH_WINDOW_MESSAGES = 32;
/** Byte target of the bounded refresh window (the bridges' own v1 ceiling). */
export const BOUNDED_REFRESH_TARGET_BYTES = 512 * 1024;

/** What a summary probe certified about the history around its window. */
export interface TranscriptSummaryState {
  revision?: number;
  historyEpoch: string;
  generation?: string;
  reconciliation?: string;
  /** Absolute position of the probe window's first row. */
  startIndex: number;
  /** Ids of the probe window's rows, oldest first (at most the probe's limit). */
  windowIds: readonly string[];
  /** Summary digest of every row the probe listed as revised before its window. */
  revised: ReadonlyMap<string, string>;
}

/** How a refresh obtained the copy it observed, for content-free measurement. */
export type TranscriptRefreshRead = "whole" | "window" | "spliced" | "reused";

type RefreshProvider = Pick<AgentSessionProvider, "messages"> &
  Partial<Pick<NativeAgentRuntimeProvider, "transcriptSnapshot">>;

type SnapshotAnswer = ProviderTranscriptSnapshot | { unchanged: true; sourceToken: string };

function rowId(row: unknown): string | undefined {
  const id = (row as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function rowIds(rows: readonly unknown[]): string[] | undefined {
  const ids: string[] = [];
  for (const row of rows) {
    const id = rowId(row);
    if (id === undefined) return undefined;
    ids.push(id);
  }
  return ids;
}

function rowDigest(row: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(row) ?? "")
    .digest("hex");
}

/**
 * The state a summary probe certifies, or undefined when it cannot certify
 * anything (a raw window, no absolute position, rows without ids).
 */
export function summaryStateOf(snapshot: SnapshotAnswer): TranscriptSummaryState | undefined {
  if ("unchanged" in snapshot) return undefined;
  if (
    snapshot.representation !== "summary" ||
    snapshot.freshness === "cached" ||
    typeof snapshot.historyEpoch !== "string"
  ) {
    return undefined;
  }
  const startIndex = snapshot.historyStartIndex;
  if (startIndex === undefined || !Number.isSafeInteger(startIndex) || startIndex < 0) {
    return undefined;
  }
  const windowIds = rowIds(snapshot.messages);
  if (!windowIds) return undefined;
  const revised = new Map<string, string>();
  for (const row of snapshot.revisedMessages ?? []) {
    const id = rowId(row);
    if (id === undefined) return undefined;
    revised.set(id, rowDigest(row));
  }
  return {
    historyEpoch: snapshot.historyEpoch,
    ...(snapshot.revision === undefined ? {} : { revision: snapshot.revision }),
    ...(snapshot.generation === undefined ? {} : { generation: String(snapshot.generation) }),
    ...(snapshot.historyReconciliationToken
      ? { reconciliation: snapshot.historyReconciliationToken }
      : {}),
    startIndex,
    windowIds,
    revised,
  };
}

function sameHistory(a: TranscriptSummaryState, b: TranscriptSummaryState): boolean {
  return (
    a.historyEpoch === b.historyEpoch &&
    a.generation === b.generation &&
    a.reconciliation === b.reconciliation
  );
}

/**
 * Whether a bounded window can possibly be spliced onto `base`: the history
 * did not reset, the new rows fit the window, and the copy holds the probe's
 * first row where the probe says it is. Saves the window read when it cannot.
 */
export function boundedRefreshMayApply(
  base: readonly unknown[],
  baseState: TranscriptSummaryState,
  current: TranscriptSummaryState,
): boolean {
  if (!sameHistory(baseState, current) || current.revision === undefined || base.length === 0) {
    return false;
  }
  const total = current.startIndex + current.windowIds.length;
  // The window must reach back to the copy's newest row.
  if (total - (base.length - 1) > BOUNDED_REFRESH_WINDOW_MESSAGES) return false;
  const first = current.windowIds[0];
  if (first !== undefined && current.startIndex < base.length) {
    return rowId(base[current.startIndex]) === first;
  }
  return true;
}

/**
 * `base` with its tail replaced by the raw `window`, or undefined when the
 * result could differ from the provider's whole transcript (see the module
 * comment for each condition).
 */
export function spliceTranscriptWindow(input: {
  base: readonly unknown[];
  baseState: TranscriptSummaryState;
  current: TranscriptSummaryState;
  window: ProviderTranscriptSnapshot;
}): unknown[] | undefined {
  const { base, baseState, current, window } = input;
  if (!sameHistory(baseState, current)) return undefined;
  // A summary row is not the raw row `/messages` returns.
  if (window.representation === "summary" || window.freshness === "cached") return undefined;
  if (current.revision === undefined || window.revision !== current.revision) return undefined;
  // V1 clips text only when a single row remains. A truncated singleton can
  // have zero omitted parts, so it cannot certify the original content.
  if (window.messages.length === 1 && window.complete !== true) return undefined;
  if ((window.omittedParts ?? 0) > 0) return undefined;
  if (window.historyEpoch !== current.historyEpoch) return undefined;
  const start = window.historyStartIndex;
  if (start === undefined || !Number.isSafeInteger(start) || start < 0) return undefined;
  // The window must overlap the copy's newest row, which could change while
  // it was newest without a revision note.
  if (start >= base.length || base.length - start > window.messages.length) return undefined;
  const ids = rowIds(window.messages);
  if (!ids) return undefined;
  // The copy's rows from `start` must be the window's first rows, by
  // position: a copy whose head `/messages` trimmed is offset and fails here.
  for (let index = start; index < base.length; index += 1) {
    if (rowId(base[index]) !== ids[index - start]) return undefined;
  }
  const inWindow = new Set(ids);
  if (!current.windowIds.every((id) => inWindow.has(id))) return undefined;
  for (const [id, digest] of current.revised) {
    if (inWindow.has(id)) continue;
    // A row revised outside the window since the copy was taken.
    if (baseState.revised.get(id) !== digest) return undefined;
  }
  const candidate = [...base.slice(0, start), ...window.messages];
  // Match the 16 MiB legacy bridge limit and its reserve for response metadata
  // (boundTranscriptResponse). A larger result may have a trimmed head.
  if (Buffer.byteLength(JSON.stringify(candidate)) + 256 > 16 * 1024 * 1024) return undefined;
  return candidate;
}

/**
 * The supervisor's `refreshMovedTranscript`: probe, then refresh only what
 * moved. Returns whether the observed copy differs from the committed one.
 *
 * `force` (the pass that sees a turn end) still reads the whole transcript:
 * once per turn, it re-anchors the copy on the provider's exact read, which
 * the handoff window and request-id recovery then use.
 */
export async function refreshMovedPipelineTranscript(input: {
  checkpoints: BuildPipelineTranscriptCheckpoints;
  session: PipelineSession;
  provider: RefreshProvider;
  force?: boolean;
  read?: () => Promise<readonly unknown[]>;
  onProbe?: (kind: ProgressReadKind) => void;
  onRead?: (kind: TranscriptRefreshRead) => void;
}): Promise<boolean> {
  const { checkpoints, session, provider } = input;
  const sessionId = session.sdkSessionId;
  let whole: Promise<readonly unknown[]> | undefined;
  const readWhole = () => {
    if (!whole) {
      input.onRead?.("whole");
      whole = input.read ? input.read() : provider.messages(sessionId);
    }
    return whole;
  };
  if (!hasProgressSnapshot(provider)) {
    return checkpoints.observe(session, await readWhole());
  }
  const snapshot = provider.transcriptSnapshot!.bind(provider);
  let captured: SnapshotAnswer | undefined;
  let probe: ProgressSample | undefined;
  try {
    probe = await readTranscriptProgressSample({
      provider: {
        messages: (id, options) => provider.messages(id, options),
        transcriptSnapshot: async (id, options) => (captured = await snapshot(id, options)),
      },
      sessionId,
      known: checkpoints.knownProbe(session),
      // An oversized tail row is hashed from the exact tail; take it from the
      // whole read this pass is about to need anyway.
      fallbackRead: async () => Array.from(await readWhole()),
      ...(input.onProbe ? { onRead: input.onProbe } : {}),
    });
  } catch {
    // Nothing learned: the whole read below decides, as before the probe.
  }
  if (!input.force && probe && checkpoints.matchesProbe(session, probe)) return false;

  const retained = probe ? checkpoints.retainedCopy(session) : undefined;
  // `unchanged` was answered against the baseline's own token, so the state
  // it certifies is the one stored with the baseline's copy.
  const state =
    probe && captured
      ? "unchanged" in captured
        ? retained?.state
        : summaryStateOf(captured)
      : undefined;
  if (!input.force && probe && state && retained && !whole) {
    if (captured && "unchanged" in captured) {
      // Nothing moved since the copy was read; it was only never committed.
      input.onRead?.("reused");
      return checkpoints.observe(session, retained.messages, probe, state);
    }
    if (boundedRefreshMayApply(retained.messages, retained.state, state)) {
      try {
        input.onRead?.("window");
        const window = await snapshot(sessionId, {
          limit: BOUNDED_REFRESH_WINDOW_MESSAGES,
          targetBytes: BOUNDED_REFRESH_TARGET_BYTES,
        });
        const spliced =
          "unchanged" in window
            ? undefined
            : spliceTranscriptWindow({
                base: retained.messages,
                baseState: retained.state,
                current: state,
                window,
              });
        if (spliced) {
          input.onRead?.("spliced");
          return checkpoints.observe(session, spliced, probe, state);
        }
      } catch {
        // The whole read below decides.
      }
    }
  }
  return checkpoints.observe(session, Array.from(await readWhole()), probe, state);
}
