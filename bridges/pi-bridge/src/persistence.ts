/**
 * Durable bridge state across restarts.
 *
 * What survives is the rendered transcript, the composer selection, the prompt
 * journal and the pointer to Pi's own session file — the things a renderer or a
 * caller would otherwise have no way to recover. What does not survive is
 * anything about the process that produced them: an attached session, an
 * in-flight turn, a parked approval, a cancel handle. A promise from a dead
 * process means nothing to its successor, and an approval it was holding was
 * denied on the way out.
 */
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  isNativeAgentCostSource,
  isNativeAgentExecutionPolicy,
  isNativeAgentInterruptionSource,
  type NativeAgentInterruptionSource,
} from "@orkestrator/protocol/native-agent";
import { agentConnectionLostMessage } from "@orkestrator/protocol/provider-failures";
import { MAX_STATE_FILE_BYTES, stateFilePath } from "./config.js";
import { captureHistoryEntries, MAX_HISTORY_TARGETS } from "./history-target.js";
import { emptyComposer } from "./models.js";
import { readTodos } from "./tool-rendering.js";
import {
  cancelRequestedFor,
  clientSessionKeys,
  isObject,
  isPendingRemoval,
  type LostTurn,
  nonBlank,
  setSteerJournal,
  sessions,
  type PersistedSession,
  type PersistedState,
  type SessionState,
} from "./state.js";
import { newSessionState } from "./session-factory.js";
import { restoreCommandCatalogue } from "./commands.js";
import { appendTurnInterruption, settleInterruptedTools } from "./translate.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("bridge.pi");

let tail: Promise<void> = Promise.resolve();
let scheduled = false;
let shuttingDown = false;
let draining: Promise<void> | undefined;
let writeGateForTests: ((write: PersistWriteForTests) => Promise<void>) | undefined;

/** What a test write gate is told about the publication it is holding. */
export interface PersistWriteForTests {
  /**
   * Whether this is a `persistBarrier` write a caller awaits, as opposed to a
   * best-effort scheduled or shutdown write. A route that sets a journal entry
   * schedules a best-effort write before it reaches its barrier, so a test
   * holding "the journal write" has to tell the two apart.
   */
  barrier: boolean;
}

/**
 * A durability barrier refused because shutdown has begun.
 *
 * The drain's final write is the last publication this process makes, so a
 * barrier cannot promise anything after it started. The caller must not hand
 * work to Pi as though its journal entry were durable; it answers an error.
 * The message is fixed text.
 */
export class PersistenceClosedError extends Error {
  override readonly name = "PersistenceClosedError";
  constructor() {
    super("Pi bridge is shutting down");
  }
}

/**
 * Hold every state-file publication at its write boundary in deterministic
 * tests. Serialization, queueing and failure propagation stay real; only the
 * moment the bytes are written is controlled. Pass nothing to remove it.
 */
export function setPersistWriteGateForTests(
  gate?: (write: PersistWriteForTests) => Promise<void>,
): void {
  writeGateForTests = gate;
}

/**
 * Queue a write, coalescing bursts.
 *
 * Persistence runs behind a single tail promise so two concurrent turns cannot
 * interleave writes to the same file, and `scheduled` collapses a streaming
 * turn's thousands of revisions into one write per drain.
 */
export function schedulePersist(): void {
  if (!stateFilePath() || scheduled || shuttingDown) return;
  scheduled = true;
  tail = tail
    .then(async () => {
      scheduled = false;
      await persistNow();
    })
    .catch(() => {
      scheduled = false;
    });
}

/**
 * Publish every mutation made before this call before allowing dispatch.
 *
 * A prepared prompt journal is the crash boundary for at-most-once delivery.
 * Merely scheduling its write is not enough: Pi could accept the prompt while
 * the state file still described no journal entry, and a restart would then
 * dispatch the same request id again. Chaining an explicit write behind the
 * normal persistence tail preserves serialization while surfacing failure to
 * the caller instead of swallowing it like a best-effort streaming write.
 */
export async function persistBarrier(): Promise<void> {
  if (!stateFilePath()) return;
  // Shutdown closes admission before the drain's final write. A barrier that
  // chained behind it would run its own write on the same `.tmp` file
  // concurrently with that final write, and resolving it after the final write
  // would claim a durability nothing will provide.
  if (shuttingDown) throw new PersistenceClosedError();
  const operation = tail.then(() => {
    // Queued before shutdown began but not yet running: the drain is waiting
    // on this tail, and the caller must not dispatch into a closing bridge.
    if (shuttingDown) throw new PersistenceClosedError();
    return persistNow({ barrier: true });
  });
  tail = operation.catch(() => undefined);
  await operation;
}

/**
 * Wait for every queued write, including writes queued meanwhile, without
 * closing the queue. A write already running keeps the state path it read, so
 * a test clears `PI_BRIDGE_STATE_DIR` and awaits this before removing it.
 */
export async function settlePersistenceForTests(): Promise<void> {
  let settled: Promise<void>;
  do {
    settled = tail;
    await settled.catch(() => undefined);
  } while (settled !== tail);
}

/**
 * Flush and stop accepting further writes. Used on shutdown.
 *
 * Concurrent calls share one drain, so there is exactly one final write.
 */
export function drainPersistence(): Promise<void> {
  if (!stateFilePath()) return Promise.resolve();
  // Closed to new writes *first*. Draining before this flag was set let a
  // write scheduled during the drain (a turn settling as shutdown denies its
  // approvals) chain onto the tail and run concurrently with the final write
  // below — two writers truncating the same `.tmp` file, with the rename
  // publishing whichever interleaving won. `persistBarrier` refuses on the
  // same flag, so nothing can queue behind the tail awaited here.
  shuttingDown = true;
  draining ??= (async () => {
    await tail.catch(() => undefined);
    await persistNow().catch(() => undefined);
  })();
  return draining;
}

/** Re-open persistence after a drain. Test harnesses only. */
export function reopenPersistenceForTests(): void {
  shuttingDown = false;
  draining = undefined;
}

/**
 * The state file's text, brought under `budget` by shedding transcripts.
 *
 * Transcripts are trimmed per session, never in aggregate, so enough sessions
 * will always eventually exceed the whole-file bound. Skipping the write there
 * — which is what this used to do — is silently permanent: nothing shrinks the
 * aggregate afterwards, so every later write is skipped too and a restart
 * loses every session pointer *and* the at-most-once prompt journal.
 *
 * What is shed is only the rendered transcript, oldest-touched session first.
 * The session id, its Pi session file, its journal and its composer are what
 * make a session recoverable, and they are tiny — a shed session re-attaches
 * to the same Pi conversation, it just starts with an empty rendered copy.
 * Live state is deliberately untouched: the tab the user is looking at keeps
 * its transcript.
 *
 * Each record is encoded once and spliced into the envelope, so the bytes are
 * exactly `JSON.stringify(payload)`'s and shedding costs only the records it
 * trims, however many sessions there are. Undefined when even the non-transcript
 * state does not fit.
 */
export function encodeStateWithinBudget(
  payload: PersistedState,
  lastAccessedById: ReadonlyMap<string, number>,
  budget: number,
): string | undefined {
  const envelope = JSON.stringify({ ...payload, sessions: [] });
  const head = envelope.slice(0, -2);
  const records = payload.sessions.map((session) => JSON.stringify(session));
  const separators = Math.max(0, records.length - 1);
  let total = Buffer.byteLength(envelope) + separators;
  for (const record of records) total += Buffer.byteLength(record);

  if (total > budget) {
    const oldestFirst = payload.sessions
      .map((session, index) => ({ session, index }))
      .sort(
        (left, right) =>
          (lastAccessedById.get(left.session.id) ?? 0) -
          (lastAccessedById.get(right.session.id) ?? 0),
      );
    let shed = 0;
    for (const { session, index } of oldestFirst) {
      if (total <= budget) break;
      if (session.messages.length === 0) continue;
      session.droppedMessages = (session.droppedMessages ?? 0) + session.messages.length;
      session.messages = [];
      session.transcriptTruncated = true;
      shed += 1;
      const trimmed = JSON.stringify(session);
      total += Buffer.byteLength(trimmed) - Buffer.byteLength(records[index]!);
      records[index] = trimmed;
    }
    if (total > budget) {
      // Every transcript is gone and it still does not fit, which means the
      // non-transcript state alone is over budget. Report it rather than failing
      // silently forever.
      log.warn("state.over-budget", { sessions: shed });
      return undefined;
    }
    log.warn("state.transcripts-shed", { sessions: shed });
  }
  return `${head}${records.join(",")}]}`;
}

async function persistNow(write: PersistWriteForTests = { barrier: false }): Promise<void> {
  const stateFile = stateFilePath();
  if (!stateFile) return;
  // A session whose close is publishing its removal is still registered (so a
  // retry reaches it) but must already be absent from what is written.
  const live = Array.from(sessions.values()).filter((state) => !isPendingRemoval(state));
  const serialized = encodeStateWithinBudget(
    { version: 1, provider: "pi", sessions: live.map(toPersisted) },
    new Map(live.map((state) => [state.id, state.lastAccessed])),
    MAX_STATE_FILE_BYTES,
  );
  if (serialized === undefined) {
    // Best-effort callers swallow this through the queue tail. A durability
    // barrier does not: dispatch must stop when no state file was published.
    throw new Error("Pi bridge state exceeds its persistence budget");
  }
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 });
  if (writeGateForTests) await writeGateForTests(write);
  const temporary = `${stateFile}.tmp`;
  // Write-then-rename: a bridge killed mid-write must not leave a truncated
  // file that the next start reads as a session with no history.
  await writeFile(temporary, serialized, { mode: 0o600 });
  await rename(temporary, stateFile);
}

/** The error of a turn that was running when the bridge process died. Fixed text. */
export const PI_TURN_LOST_MESSAGE = agentConnectionLostMessage("Pi");

/**
 * Whether someone asked the turn in flight to stop. A stop whose abort Pi
 * rejected still counts: its claim keeps the request, which stays pending
 * until a later cancel or the turn's own end.
 */
function stopRequested(state: SessionState): boolean {
  // Until this turn runs, `turnCancelRequested` still describes the last one.
  return (
    (state.status === "running" && state.turnCancelRequested === true) ||
    cancelRequestedFor(state, state.promptClaim)
  );
}

/**
 * Who stopped the running turn, while it has not settled. Its interruption row
 * is written only then, so a death of this process would leave a prompt with
 * neither an answer nor a word about the stop. A prompt still being prepared
 * has no row in the transcript yet, so there is nothing to write below.
 */
function stoppedTurn(state: SessionState): NativeAgentInterruptionSource | undefined {
  if (state.status !== "running" || !stopRequested(state)) return undefined;
  return state.turnAbortSource ?? "user";
}

/**
 * The turn a death of this process would lose, or the one an earlier death
 * already did while its error still stands (a second restart must not hide it).
 *
 * A prompt still being handed to Pi counts: its journal entry is durable
 * before Pi can take it. A turn someone asked to stop does not, because a
 * restart must not be blamed for a stop. Nor does other work that claims the
 * session (a branch switch, a compaction, a local reply): it has no entry.
 */
function lostTurn(state: SessionState): LostTurn | undefined {
  const running = state.status === "running";
  // Newest first. A queued follow-up can stay `accepted` after its turn, so
  // outside a running turn only an entry still being handed over counts.
  const unfinished = Array.from(state.promptJournal.values())
    .reverse()
    .find(
      (entry) =>
        !entry.local && (entry.state === "prepared" || (running && entry.state === "accepted")),
    );
  if (running || (state.dispatching && unfinished)) {
    if (stopRequested(state)) return undefined;
    return {
      ...(unfinished ? { requestId: unfinished.requestId } : {}),
      startedAt:
        (running ? state.turnStartedAt : undefined) ?? unfinished?.acceptedAt ?? Date.now(),
    };
  }
  const failed = state.failedTurn;
  return state.status === "error" && failed?.lost && failed.error === state.error
    ? failed.lost
    : undefined;
}

function restoreLostTurn(value: unknown): LostTurn | undefined {
  if (!isObject(value)) return undefined;
  const { startedAt, requestId } = value;
  // `Date` holds no later time, and an unusable one must not lose the session.
  if (typeof startedAt !== "number" || !(startedAt >= 0 && startedAt <= 8.64e15)) return undefined;
  return { startedAt, ...(nonBlank(requestId) ? { requestId } : {}) };
}

function toPersisted(state: SessionState): PersistedSession {
  const lost = lostTurn(state);
  const stopped = stoppedTurn(state);
  if (state.session) captureHistoryEntries(state, state.session.sessionManager);
  return {
    ...(state.historyEntries?.size ? { historyEntries: Array.from(state.historyEntries) } : {}),
    id: state.id,
    ...(state.policy ? { policy: state.policy } : {}),
    ...(state.readOnly ? { readOnly: true } : {}),
    ...(state.clientSessionKey ? { clientSessionKey: state.clientSessionKey } : {}),
    ...(state.sessionFile ? { sessionFile: state.sessionFile } : {}),
    ...(state.resumeFallbackFile ? { resumeFallbackFile: state.resumeFallbackFile } : {}),
    ...(state.lostWriteNoticed ? { lostWriteNoticed: true as const } : {}),
    ...(state.piSessionId ? { piSessionId: state.piSessionId } : {}),
    ...(state.historyLeaf ? { historyLeaf: state.historyLeaf } : {}),
    ...(state.interruptedEntries?.size
      ? { interruptedEntries: Array.from(state.interruptedEntries) }
      : {}),
    // A session that was mid-turn when the process died is not running now.
    // Recording it as `running` would have the next start report a turn that
    // nothing is executing; recording it as `idle` would hide that it was lost.
    status: lost ? "error" : state.status === "running" ? "idle" : state.status,
    ...(lost
      ? { error: PI_TURN_LOST_MESSAGE, lostTurn: lost }
      : state.error
        ? { error: state.error }
        : {}),
    ...(stopped ? { stoppedTurn: stopped } : {}),
    ...(state.title ? { title: state.title } : {}),
    messages: state.messages,
    droppedMessages: state.droppedMessages,
    droppedParts: state.droppedParts,
    transcriptTruncated: state.transcriptTruncated,
    revision: state.revision,
    structured: Array.from(state.structured.entries()),
    promptJournal: Array.from(state.promptJournal.values()).map((entry) =>
      // An accepted turn whose outcome this process never recorded is exactly
      // the ambiguous case: the successor must refuse to reuse the id rather
      // than re-dispatch work that may already have run.
      entry.state === "accepted" || entry.state === "prepared"
        ? { ...entry, state: "ambiguous" as const }
        : entry,
    ),
    // Always in the same snapshot as the journal it describes: an eviction
    // clears it in memory before the next write can publish either.
    ...(state.promptJournalComplete ? { promptJournalComplete: true as const } : {}),
    steerJournal: Array.from(state.steerJournal.values()).map((entry) =>
      entry.state === "prepared" || entry.state === "queued"
        ? { ...entry, state: "ambiguous" as const }
        : entry,
    ),
    composer: state.composer,
    ...(state.autoCompaction === undefined ? {} : { autoCompaction: state.autoCompaction }),
    ...(state.usage ? { usage: state.usage } : {}),
    // Public descriptors only — ids and fingerprints, never a path. They let a
    // restarted bridge answer a catalogue read (as `stale`) and validate a
    // selection before the session has re-attached.
    ...(state.slashCommands.length > 0 ? { commands: state.slashCommands } : {}),
    ...(state.commandCatalogue.truncated ? { commandsTruncated: true } : {}),
    ...(state.commandCatalogue.attachPending && state.slashCommands.length > 0
      ? { commandsAttachPending: true }
      : {}),
  };
}

export async function loadPersistedState(): Promise<void> {
  const stateFile = stateFilePath();
  if (!stateFile) return;
  const raw = await readFile(stateFile, "utf8").catch(() => undefined);
  if (!raw || Buffer.byteLength(raw) > MAX_STATE_FILE_BYTES) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt file loads as "no sessions" rather than throwing: a bad write
    // must never wedge every environment that shares this bridge.
    return;
  }
  if (!isObject(parsed) || parsed.provider !== "pi" || !Array.isArray(parsed.sessions)) return;

  for (const entry of parsed.sessions) {
    // Persistence is shared by every Pi session. One structurally malformed
    // entry must not prevent valid siblings from re-attaching to their own
    // conversation files after a restart.
    try {
      const restored = restoreSession(entry);
      if (!restored) continue;
      // Two records under one id: whichever is kept, the other's journal is
      // gone, so neither can vouch for a complete history.
      if (sessions.has(restored.id)) restored.promptJournalComplete = false;
      sessions.set(restored.id, restored);
      if (restored.clientSessionKey) clientSessionKeys.set(restored.clientSessionKey, restored.id);
    } catch {
      continue;
    }
  }
}

function restoreSession(entry: unknown): SessionState | undefined {
  if (!isObject(entry) || !nonBlank(entry.id)) return undefined;
  const state = newSessionState(
    nonBlank(entry.clientSessionKey) ? entry.clientSessionKey : undefined,
  );
  if (Array.isArray(entry.historyEntries)) {
    state.historyEntries = new Map();
    for (const pair of entry.historyEntries.slice(-MAX_HISTORY_TARGETS)) {
      if (
        Array.isArray(pair) &&
        pair.length === 2 &&
        nonBlank(pair[0]) &&
        pair[0].length <= 256 &&
        nonBlank(pair[1]) &&
        pair[1].length <= 256
      ) {
        state.historyEntries.set(pair[0], pair[1]);
      }
    }
  }
  state.readOnly = entry.readOnly === true;
  state.id = entry.id;
  if (isNativeAgentExecutionPolicy(entry.policy)) state.policy = entry.policy;
  state.policyPending = true;
  if (nonBlank(entry.sessionFile)) state.sessionFile = entry.sessionFile;
  if (nonBlank(entry.resumeFallbackFile)) state.resumeFallbackFile = entry.resumeFallbackFile;
  if (entry.lostWriteNoticed === true) state.lostWriteNoticed = true;
  if (nonBlank(entry.piSessionId)) state.piSessionId = entry.piSessionId;
  const leaf = entry.historyLeaf;
  if (
    isObject(leaf) &&
    (leaf.entryId === null || nonBlank(leaf.entryId)) &&
    typeof leaf.entries === "number" &&
    Number.isSafeInteger(leaf.entries) &&
    leaf.entries >= 0
  ) {
    state.historyLeaf = { entryId: leaf.entryId, entries: leaf.entries };
  }
  if (Array.isArray(entry.interruptedEntries)) {
    for (const pair of entry.interruptedEntries.slice(-64)) {
      if (Array.isArray(pair) && nonBlank(pair[0]) && isNativeAgentInterruptionSource(pair[1])) {
        (state.interruptedEntries ??= new Map()).set(pair[0], pair[1]);
      }
    }
  }
  state.status = entry.status === "error" ? "error" : "idle";
  if (nonBlank(entry.error)) state.error = entry.error;
  const lost = restoreLostTurn(entry.lostTurn);
  if (lost && state.status === "error" && state.error) {
    state.failedTurn = {
      id: lost.requestId ?? `${state.id}:${lost.startedAt}`,
      occurredAt: new Date(lost.startedAt).toISOString(),
      error: state.error,
      lost,
    };
  }
  if (nonBlank(entry.title)) state.title = entry.title;
  state.messages = Array.isArray(entry.messages)
    ? (entry.messages as SessionState["messages"])
    : [];
  state.droppedMessages = readCount(entry.droppedMessages);
  state.droppedParts = readCount(entry.droppedParts);
  state.transcriptTruncated = entry.transcriptTruncated === true;
  state.revision = readCount(entry.revision);
  state.composer = restoreComposer(entry.composer);
  if (typeof entry.autoCompaction === "boolean") state.autoCompaction = entry.autoCompaction;
  const usage = restoreUsage(entry.usage);
  if (usage) state.usage = usage;
  // Stale until this process reads the list from an attached session: the
  // resources behind it may have changed while the bridge was down.
  state.slashCommands = restoreCommandCatalogue(entry.commands);
  state.commandCatalogue = {
    status: "stale",
    revision: 0,
    ...(entry.commandsTruncated === true ? { truncated: true } : {}),
    // Rows a resource-only read produced still lack extension commands.
    ...(entry.commandsAttachPending === true && state.slashCommands.length > 0
      ? { attachPending: true }
      : {}),
  };
  // The whole transcript is unmeasured after a restore, so the first read
  // re-bounds it rather than trusting a budget this process never charged.
  state.uncheckedTranscriptBytes = Buffer.byteLength(JSON.stringify(state.messages));

  if (Array.isArray(entry.structured)) {
    for (const pair of entry.structured) {
      if (Array.isArray(pair) && nonBlank(pair[0])) state.structured.set(pair[0], pair[1]);
    }
  }
  // Complete only if the record says so and every journal entry it holds is
  // restored: a skipped or collapsed entry is an id that may have reached Pi
  // and that "no record" would no longer cover.
  let journalComplete = entry.promptJournalComplete === true && Array.isArray(entry.promptJournal);
  if (Array.isArray(entry.promptJournal)) {
    for (const journalEntry of entry.promptJournal) {
      if (!isObject(journalEntry) || !nonBlank(journalEntry.requestId)) {
        journalComplete = false;
        continue;
      }
      if (state.promptJournal.has(journalEntry.requestId)) journalComplete = false;
      state.promptJournal.set(journalEntry.requestId, {
        requestId: journalEntry.requestId,
        state: readJournalState(journalEntry.state),
        acceptedAt: readCount(journalEntry.acceptedAt),
        ...(journalEntry.local === true ? { local: true } : {}),
      });
    }
  }
  state.promptJournalComplete = journalComplete;
  if (Array.isArray(entry.steerJournal)) {
    for (const journalEntry of entry.steerJournal) {
      if (
        !isObject(journalEntry) ||
        !nonBlank(journalEntry.requestId) ||
        !nonBlank(journalEntry.inputDigest) ||
        !nonBlank(journalEntry.expectedRunId)
      ) {
        continue;
      }
      setSteerJournal(state, {
        requestId: journalEntry.requestId,
        inputDigest: journalEntry.inputDigest,
        expectedRunId: journalEntry.expectedRunId,
        state:
          journalEntry.state === "delivered"
            ? "delivered"
            : journalEntry.state === "dropped"
              ? "dropped"
              : "ambiguous",
        createdAt: readCount(journalEntry.createdAt),
      });
    }
  }
  state.todos = restoreTodos(state);
  // The end the stopped turn never reached, as `finishTurn` writes it. The next
  // write holds the row and no longer the mark, so it appears once.
  if (isNativeAgentInterruptionSource(entry.stoppedTurn)) {
    settleInterruptedTools(state);
    state.lastInterruption = { source: entry.stoppedTurn };
    appendTurnInterruption(state, state.lastInterruption);
  }
  return state;
}

/**
 * Restore only the composer fields a user actually chose.
 *
 * The model list is deliberately not restored: it is a live catalogue read, and
 * reviving a stale one would offer models whose provider the account may no
 * longer be signed into. The selection survives, so the picker still shows the
 * user's choice while the catalogue refreshes behind it.
 */
function restoreComposer(value: unknown): SessionState["composer"] {
  const composer = emptyComposer();
  if (!isObject(value)) return composer;
  return {
    ...composer,
    ...(nonBlank(value.selectedModelId) ? { selectedModelId: value.selectedModelId } : {}),
    ...(nonBlank(value.selectedReasoningId)
      ? { selectedReasoningId: value.selectedReasoningId }
      : {}),
  };
}

function restoreUsage(value: unknown): SessionState["usage"] {
  if (!isObject(value) || !isObject(value.turn)) return undefined;
  const turn: NonNullable<SessionState["usage"]>["turn"] = {};
  for (const key of [
    "inputTokens",
    "outputTokens",
    "cacheReadTokens",
    "cacheWriteTokens",
    "reasoningTokens",
  ] as const) {
    const count = value.turn[key];
    if (typeof count === "number" && Number.isFinite(count)) turn[key] = count;
  }
  if (Object.keys(turn).length === 0) return undefined;
  return {
    turn,
    ...(Array.isArray(value.turns)
      ? {
          turns: value.turns.slice(-20).flatMap((candidate) => {
            if (!isObject(candidate) || !nonBlank(candidate.turnId)) return [];
            const entry: NonNullable<NonNullable<SessionState["usage"]>["turns"]>[number] = {
              turnId: candidate.turnId,
            };
            for (const key of [
              "costUsd",
              "inputTokens",
              "outputTokens",
              "cacheReadTokens",
              "cacheWriteTokens",
              "reasoningTokens",
              "totalTokens",
              "durationMs",
              "apiDurationMs",
              "toolCalls",
              "subagentCostUsd",
            ] as const) {
              const number = candidate[key];
              if (typeof number === "number" && Number.isFinite(number) && number >= 0) {
                entry[key] = number;
              }
            }
            if (entry.costUsd !== undefined && isNativeAgentCostSource(candidate.costSource)) {
              entry.costSource = candidate.costSource;
            }
            if (isObject(candidate.subagentTokens)) {
              const tokens: { input?: number; output?: number } = {};
              for (const key of ["input", "output"] as const) {
                const number = candidate.subagentTokens[key];
                if (typeof number === "number" && Number.isFinite(number) && number >= 0) {
                  tokens[key] = number;
                }
              }
              if (Object.keys(tokens).length > 0) entry.subagentTokens = tokens;
            }
            if (nonBlank(candidate.requestId)) entry.requestId = candidate.requestId;
            if (nonBlank(candidate.modelId)) entry.modelId = candidate.modelId;
            // Restored so a turn kept across a restart is still dated by when
            // it ran, not by when the reattached session republishes it.
            if (nonBlank(candidate.at)) entry.at = candidate.at;
            return [entry];
          }),
        }
      : {}),
    ...(nonBlank(value.modelId) ? { modelId: value.modelId } : {}),
    ...readNumber(value, "sessionTokens"),
    ...readNumber(value, "sessionToolCalls"),
    ...readNumber(value, "durationMs"),
    ...readNumber(value, "apiDurationMs"),
    ...readNumber(value, "costUsd"),
    ...(typeof value.costUsd === "number" && isNativeAgentCostSource(value.costSource)
      ? { costSource: value.costSource }
      : {}),
    ...readNumber(value, "sessionCostParts"),
    ...readNumber(value, "sessionProviderCostParts"),
    ...readNumber(value, "contextTokens"),
    ...readNumber(value, "contextWindow"),
    ...readNumber(value, "contextPercent"),
    ...(value.estimated === true ? { estimated: true as const } : {}),
    updatedAt: nonBlank(value.updatedAt) ? value.updatedAt : new Date().toISOString(),
  };
}

function readNumber(value: Record<string, unknown>, key: string): Record<string, number> {
  const candidate = value[key];
  return typeof candidate === "number" && Number.isFinite(candidate) ? { [key]: candidate } : {};
}

/**
 * Rebuild the session todo list from the newest card that carried one.
 *
 * Persisting a second copy would let the two disagree after a transcript trim;
 * the card is the only place the list was ever displayed from, so it is the
 * one that decides.
 */
function restoreTodos(state: SessionState): SessionState["todos"] {
  for (let index = state.messages.length - 1; index >= 0; index -= 1) {
    const parts = state.messages[index]!.parts;
    for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const part = parts[partIndex]!;
      if (part.type !== "tool-invocation") continue;
      const todos = readTodos(part.toolArgs?.todos);
      if (todos.length > 0) return todos;
    }
  }
  return [];
}

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function readJournalState(value: unknown): "completed" | "failed" | "dropped" | "ambiguous" {
  if (value === "completed" || value === "failed" || value === "dropped") return value;
  return "ambiguous";
}
