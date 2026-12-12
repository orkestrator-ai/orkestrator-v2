import { promises as fs } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { boundTranscriptResponse } from "@orkestrator/protocol/node/transcript-window";
import {
  MAX_PERSISTED_PROMPT_JOURNAL_BYTES,
  MAX_PERSISTED_GROK_INTERJECTION_BYTES,
  MAX_PERSISTED_SESSION_CONFIG_BYTES,
  MAX_PERSISTED_STRUCTURED_BYTES,
  MAX_STATE_FILE_BYTES,
  MAX_SESSIONS,
  PERSISTED_WINDOW_METADATA_RESERVE_BYTES,
  persistenceScheduled,
  persistenceTail,
  provider,
  sessions,
  setPersistenceScheduled,
  setPersistenceTail,
  stateFile,
} from "./acp-context.js";
import type { PersistedState, PromptJournalEntry } from "./acp-context.js";
import type { AcpNormalizedSessionConfig } from "./session-config.js";
import type { GrokInterjectionJournalEntry } from "./grok-interjection.js";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("bridge.acp");

/**
 * Writing the bounded state file, and the coalescing scheduler the rest of
 * the bridge signals through.
 *
 * Deliberately separate from `acp-persistence`, which *restores* state and so
 * legitimately sits above `acp-tools` and `acp-transcript`. Those two modules
 * only ever need to say "state changed, save it eventually", and hosting
 * `schedulePersist` alongside the restore path made them back-edges into it.
 * Nothing here may import `acp-persistence`, `acp-tools` or `acp-transcript`.
 */

// Keep the original property order, including messages in the middle of each
// session. Subtracting the empty session size charges exactly the contents of
// its message array (the brackets are already in metadata).
function prepareSnapshot(snapshot: PersistedState, encode: boolean) {
  const bounded: PersistedState = {
    ...snapshot,
    sessions: snapshot.sessions.map((session) => ({
      ...session,
      messages: [...session.messages],
      structured: [...session.structured],
    })),
  };
  const prefix = `{"version":${snapshot.version},"provider":${JSON.stringify(snapshot.provider)},"sessions":[`;
  const suffix = "]}\n";
  const framingBytes =
    Buffer.byteLength(prefix + suffix) + Math.max(0, bounded.sessions.length - 1);
  let metadataBytes = framingBytes;
  const candidates = bounded.sessions.map((session, index) => {
    const emptyBytes = Buffer.byteLength(JSON.stringify({ ...session, messages: [] }));
    metadataBytes += emptyBytes;
    return { index, emptyBytes, extraBytes: 0 };
  });

  if (metadataBytes > MAX_STATE_FILE_BYTES) {
    throw new Error("ACP persisted session metadata exceeds its byte limit");
  }
  let remaining = Math.max(
    0,
    MAX_STATE_FILE_BYTES - metadataBytes - PERSISTED_WINDOW_METADATA_RESERVE_BYTES,
  );
  // At most MAX_SESSIONS records and MAX_STATE_FILE_BYTES of retained UTF-8
  // scratch. One incoming session can temporarily coexist with them (its
  // transcript is separately bounded by MAX_TRANSCRIPT_BYTES). Release all
  // pieces on overflow before windowing, and only join a known-fitting file.
  let pieces: string[] | undefined =
    encode && candidates.length <= MAX_SESSIONS ? [prefix] : undefined;
  let extraBytes = 0;
  // Charge all framing up front. This measures encoded bytes, excluding the
  // final payload and runtime-specific string storage or object overhead.
  let scratchBytes = framingBytes;
  let peakScratchBytes = framingBytes;
  for (const candidate of candidates) {
    const session = bounded.sessions[candidate.index]!;
    if (!pieces) {
      const bytes = Buffer.byteLength(JSON.stringify(session.messages));
      peakScratchBytes = Math.max(peakScratchBytes, bytes);
      candidate.extraBytes = bytes - 2;
      continue;
    }
    const record = JSON.stringify(session);
    const bytes = Buffer.byteLength(record);
    candidate.extraBytes = bytes - candidate.emptyBytes;
    extraBytes += candidate.extraBytes;
    peakScratchBytes = Math.max(peakScratchBytes, scratchBytes + bytes);
    if (extraBytes > remaining || scratchBytes + bytes > MAX_STATE_FILE_BYTES) {
      pieces = undefined;
      continue;
    }
    scratchBytes += bytes;
    if (candidate.index > 0) pieces.push(",");
    pieces.push(record);
  }
  if (pieces) {
    pieces.push(suffix);
    return { bounded, payload: pieces.join(""), peakScratchBytes };
  }

  const allocations = new Map<number, number>();
  let pending = candidates.filter((candidate) => candidate.extraBytes > 0);
  while (pending.length > 0) {
    const share = Math.floor(remaining / pending.length);
    const fitting = pending.filter((candidate) => candidate.extraBytes <= share);
    if (fitting.length === 0) {
      for (const candidate of pending) allocations.set(candidate.index, share);
      remaining = 0;
      break;
    }
    const fittingIndexes = new Set(fitting.map((candidate) => candidate.index));
    for (const candidate of fitting) {
      allocations.set(candidate.index, candidate.extraBytes);
      remaining -= candidate.extraBytes;
    }
    pending = pending.filter((candidate) => !fittingIndexes.has(candidate.index));
  }

  for (const candidate of candidates) {
    const session = bounded.sessions[candidate.index]!;
    const allocation = allocations.get(candidate.index) ?? 0;
    if (candidate.extraBytes <= allocation) continue;
    const targetBytes = allocation + 2;
    const originalCount = session.messages.length;
    const windowed = boundTranscriptResponse(session.messages, targetBytes, {
      envelopeReserveBytes: 0,
      contentFallbackBytes: Math.max(0, Math.min(1024 * 1024, targetBytes - 4 * 1024)),
    });
    session.messages = windowed.overflowed ? [] : windowed.messages;
    const omittedMessages = windowed.overflowed
      ? originalCount
      : (windowed.messageWindow.omittedMessages ?? 0);
    const omittedParts = windowed.overflowed ? 0 : (windowed.messageWindow.omittedParts ?? 0);
    session.droppedMessages = (session.droppedMessages ?? 0) + omittedMessages;
    session.droppedParts = (session.droppedParts ?? 0) + omittedParts;
    session.transcriptTruncated = true;
  }
  return { bounded, payload: undefined, peakScratchBytes };
}

export function boundPersistedSnapshot(snapshot: PersistedState): PersistedState {
  return prepareSnapshot(snapshot, false).bounded;
}

export function encodePersistedSnapshot(snapshot: PersistedState) {
  const { bounded, payload, peakScratchBytes } = prepareSnapshot(snapshot, true);
  return { payload: payload ?? `${JSON.stringify(bounded)}\n`, peakScratchBytes };
}

function collectSnapshot(): PersistedState {
  let retainedStructuredBytes = 0;
  let retainedPromptJournalBytes = 0;
  let retainedGrokInterjectionBytes = 0;
  let retainedSessionConfigBytes = 0;
  const structuredBySession = new Map<string, Array<[string, unknown]>>();
  const promptJournalBySession = new Map<string, PromptJournalEntry[]>();
  const grokInterjectionBySession = new Map<string, GrokInterjectionJournalEntry[]>();
  const sessionConfigBySession = new Map<string, AcpNormalizedSessionConfig>();
  // A session whose close is committing is written *without* it: the close
  // only drops the registry entry once this very write has landed, so a failed
  // write leaves it registered and retryable (see `acp-session-close.ts`).
  const persistedSessions = [...sessions.values()].filter(
    (state) => state.closing !== "committing",
  );
  const newestSessions = [...persistedSessions].reverse();
  // Prefer the newest sessions and newest results while enforcing one global
  // budget for the single state file that owns all of them.
  for (const state of newestSessions) {
    const retained: Array<[string, unknown]> = [];
    for (const entry of [...state.structured.entries()].reverse()) {
      const bytes = Buffer.byteLength(JSON.stringify(entry));
      if (retainedStructuredBytes + bytes > MAX_PERSISTED_STRUCTURED_BYTES) continue;
      retained.unshift(entry);
      retainedStructuredBytes += bytes;
    }
    structuredBySession.set(state.id, retained);
    promptJournalBySession.set(state.id, []);
    grokInterjectionBySession.set(state.id, []);

    const configBytes = Buffer.byteLength(JSON.stringify(state.sessionConfig));
    if (retainedSessionConfigBytes + configBytes <= MAX_PERSISTED_SESSION_CONFIG_BYTES) {
      sessionConfigBySession.set(state.id, state.sessionConfig);
      retainedSessionConfigBytes += configBytes;
    }
  }
  const retainJournalEntries = (unfinished: boolean): void => {
    for (const state of newestSessions) {
      const retained = promptJournalBySession.get(state.id)!;
      for (const rawEntry of [...state.promptJournal.values()].reverse()) {
        const isUnfinished = rawEntry.state === "prepared" || rawEntry.state === "accepted";
        if (isUnfinished !== unfinished) continue;
        const entry = isUnfinished ? { ...rawEntry, state: "ambiguous" as const } : rawEntry;
        const bytes = Buffer.byteLength(JSON.stringify(entry));
        if (retainedPromptJournalBytes + bytes > MAX_PERSISTED_PROMPT_JOURNAL_BYTES) {
          // Off disk, so a restart could not tell this id was ever taken.
          // Cleared before the flag is read below, so this very write already
          // records the session as incomplete.
          state.promptJournalComplete = false;
          continue;
        }
        retained.unshift(entry);
        retainedPromptJournalBytes += bytes;
      }
    }
  };
  // A live prepared or accepted dispatch becomes ambiguous after restart and
  // must win over completed history: dropping it could execute the same prompt
  // a second time.
  retainJournalEntries(true);
  retainJournalEntries(false);
  const retainGrokInterjections = (unfinished: boolean): void => {
    for (const state of newestSessions) {
      const retained = grokInterjectionBySession.get(state.id)!;
      for (const rawEntry of [...state.grokInterjectionJournal.values()].reverse()) {
        const isUnfinished = rawEntry.state === "prepared" || rawEntry.state === "queued";
        if (isUnfinished !== unfinished) continue;
        const entry = isUnfinished ? { ...rawEntry, state: "ambiguous" as const } : rawEntry;
        const bytes = Buffer.byteLength(JSON.stringify(entry));
        if (retainedGrokInterjectionBytes + bytes > MAX_PERSISTED_GROK_INTERJECTION_BYTES) {
          continue;
        }
        retained.unshift(entry);
        retainedGrokInterjectionBytes += bytes;
      }
    }
  };
  retainGrokInterjections(true);
  retainGrokInterjections(false);
  const snapshot: PersistedState = {
    version: 3,
    provider,
    sessions: persistedSessions.map((state) => ({
      id: state.id,
      ...(state.policy ? { policy: state.policy } : {}),
      ...(typeof state.readOnly === "boolean" ? { readOnly: state.readOnly } : {}),
      ...(state.clientSessionKey ? { clientSessionKey: state.clientSessionKey } : {}),
      acpSessionId: state.acpSessionId,
      ...(state.capabilityPlugins?.length ? { capabilityPlugins: state.capabilityPlugins } : {}),
      status: state.status === "running" ? "error" : state.status,
      ...(state.status === "running"
        ? { error: `${provider} prompt outcome is unknown after bridge restart` }
        : state.error
          ? { error: state.error }
          : {}),
      messages: state.messages,
      ...(state.droppedMessages > 0 ? { droppedMessages: state.droppedMessages } : {}),
      ...(state.droppedParts > 0 ? { droppedParts: state.droppedParts } : {}),
      ...(state.transcriptTruncated ? { transcriptTruncated: true } : {}),
      revision: state.revision,
      structured: structuredBySession.get(state.id) ?? [],
      promptJournal: promptJournalBySession.get(state.id) ?? [],
      ...(state.promptJournalComplete === true ? { promptJournalComplete: true as const } : {}),
      ...(grokInterjectionBySession.get(state.id)!.length > 0
        ? { grokInterjectionJournal: grokInterjectionBySession.get(state.id)! }
        : {}),
      ...(sessionConfigBySession.has(state.id)
        ? { sessionConfig: sessionConfigBySession.get(state.id)! }
        : {}),
      ...(state.usage ? { usage: state.usage } : {}),
      ...(state.availableCommands === undefined
        ? {}
        : { availableCommands: state.availableCommands }),
      ...(state.commandsRevision === undefined ? {} : { commandsRevision: state.commandsRevision }),
      ...(state.commandsTruncated ? { commandsTruncated: true } : {}),
      ...(state.title ? { title: state.title } : {}),
      ...(state.subagentLimitExceeded ? { subagentLimitExceeded: true } : {}),
    })),
  };
  return snapshot;
}

export function persistedSnapshot(): PersistedState {
  return boundPersistedSnapshot(collectSnapshot());
}

/**
 * Streaming output changes the state on every chunk and each write snapshots
 * every session, so chunks share one write per interval. A crash can lose at
 * most this much output. Everything else still persists through
 * {@link schedulePersist}, and any such write carries the output so far.
 */
const STREAMING_PERSIST_INTERVAL_MS = 1_000;
let streamingPersistTimer: ReturnType<typeof setTimeout> | null = null;

export function scheduleStreamingPersist(): void {
  if (!stateFile || streamingPersistTimer) return;
  streamingPersistTimer = setTimeout(() => {
    streamingPersistTimer = null;
    schedulePersist();
  }, STREAMING_PERSIST_INTERVAL_MS);
  streamingPersistTimer.unref();
}

/** Persist the final snapshot after producers have stopped, including delayed output. */
export function flushStreamingPersist(): Promise<void> {
  if (streamingPersistTimer) {
    clearTimeout(streamingPersistTimer);
    streamingPersistTimer = null;
  }
  return persistState();
}

export function schedulePersist(): void {
  if (!stateFile || persistenceScheduled) return;
  setPersistenceScheduled(true);
  const operation = persistenceTail.then(
    async () => {
      await new Promise<void>((resolvePromise) => {
        const timer = setTimeout(resolvePromise, 25);
        timer.unref();
      });
      setPersistenceScheduled(false);
      await writePersistedState();
    },
    async () => {
      setPersistenceScheduled(false);
      await writePersistedState();
    },
  );
  setPersistenceTail(
    operation.catch((error) => {
      log.warn("state.persist-failed", { error: formatLogError(error, { stack: false }) });
    }),
  );
}

export function persistState(): Promise<void> {
  const operation = persistenceTail.then(writePersistedState, writePersistedState);
  setPersistenceTail(operation.catch(() => undefined));
  return operation;
}

export async function writePersistedState(): Promise<void> {
  const file = stateFile;
  if (!file) return;
  const { payload } = encodePersistedSnapshot(collectSnapshot());
  if (Buffer.byteLength(payload) > MAX_STATE_FILE_BYTES) {
    throw new Error("ACP persisted state exceeds its byte limit");
  }
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  await fs.writeFile(temporary, payload, { mode: 0o600 });
  await fs.rename(temporary, file);
}
