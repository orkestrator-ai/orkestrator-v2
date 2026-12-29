// A turn that a bridge restart cut short.
//
// Session state lives in memory and the bridge dies with the backend, so a
// restarted bridge restores every session idle, and a turn that stopped
// partway looks finished. A workflow then reads a finished turn without its
// result: the reviewer was asked for a report it had never written. While a
// turn is in flight this module keeps a mark in the session's preferences
// file, and clears it when the turn settles. A later process that restores
// the session with the mark still there reports the turn failed, with
// `interruption: "restart"` beside the error, which is what the backend
// continues a turn on (`ReviewFanoutRunner`, the Multi Review step runner).
//
// A turn that failed is kept the same way (`turnFailure`): a container's
// bridge outlives a backend restart, reports the failure, and is then replaced
// once the restarted backend opens the tab, which would otherwise show the
// refused turn as an ordinary reply.

import { boundedWait } from "@orkestrator/protocol/node/bounded-wait";
import type { SessionState } from "../types/index.js";
import { eventEmitter } from "./event-emitter.js";
import { debugLog } from "./logger.js";
import {
  BRIDGE_INSTANCE_ID,
  currentIdentityFields,
  recordedOwnerState,
} from "./process-identity.js";
import { sdkSessionIdFromBridgeId, sessions } from "./session-manager-core.js";
import {
  type ClaudeTurnFailureRecord,
  MAX_STORED_TURN_ERROR_CHARS,
  readSessionPreferences,
  type SessionPreferences,
  updateSessionPreferences,
} from "./session-preferences.js";

export const CLAUDE_RESTARTED_MID_TURN_MESSAGE =
  "Claude restarted before this turn finished, so its work stopped partway. Send a message to continue.";

/**
 * The notice for a turn whose Claude Code process was killed by a signal
 * (the OOM killer, a user's `pkill`, a container under memory pressure) while
 * this bridge stayed up. The rollout holds the turn so far and the next prompt
 * resumes it in a new process, exactly as after a bridge restart.
 */
export function claudeProcessKilledMessage(signal: string): string {
  return `Claude Code was stopped (${signal}) before this turn finished, so its work stopped partway. Send a message to continue.`;
}

/**
 * The SDK's own classification of a turn error, when it says the CLI was
 * killed by a signal. Only that class counts: a non-zero exit is as likely a
 * launch or sign-in fault, where continuing would fail the same way. The
 * bridge's own stops never reach it, since they abort the turn first (an
 * aborted turn settles before this is read) or end through `Query.close()`,
 * which fails with its own "closed" error. `errorClass` and `signal` are
 * undocumented SDK fields; `sdk-compatibility.test.ts` pins them.
 */
export function killedClaudeProcessSignal(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { errorClass?: unknown; signal?: unknown };
  if (record.errorClass !== "process_killed_by_signal") return undefined;
  return typeof record.signal === "string" && /^SIG[A-Z0-9]{1,8}$/.test(record.signal)
    ? record.signal
    : "a signal";
}

/**
 * Whether the session owes its caller more of the current turn: the model is
 * running, the CLI owes the root continuation a background task's
 * notification starts, or a restart cut the turn short and nothing has
 * continued it yet. A turn released to live background work with nothing
 * owed is over; its caller has its answer.
 */
function turnInFlight(session: SessionState): boolean {
  return (
    session.status === "running" ||
    (session.retainedContinuationRequestIds?.size ?? 0) > 0 ||
    (session.status === "error" && session.interruption === "restart")
  );
}

/**
 * The failure a later process should restore. A turn a restart cut short is
 * the mark's to report, not this one's. Keys in the order `parseTurnFailure`
 * reads them back, since records are compared serialized.
 */
function turnFailure(session: SessionState): ClaudeTurnFailureRecord | undefined {
  if (session.status !== "error" || session.interruption || !session.error) return undefined;
  return {
    error: session.error.slice(0, MAX_STORED_TURN_ERROR_CHARS),
    ...(session.failedTurn
      ? { failedTurn: session.failedTurn }
      : session.failedAt
        ? { failedAt: session.failedAt }
        : {}),
    ...(session.errorCode ? { errorCode: session.errorCode } : {}),
    ...(session.failureReason ? { failureReason: session.failureReason } : {}),
  };
}

/**
 * Bring the durable mark, and the failure of a turn that ended on one, in line
 * with the session. Called at the edges where
 * a turn starts or settles; between edges it costs nothing, and one write per
 * edge. Best effort: a mark that was never written leaves a restart reported
 * as before (idle), and one that was never cleared costs one continuation a
 * workflow would accept the earlier result on anyway.
 *
 * `stopped`: the user stopped the turn. A restart before it settles must not
 * be blamed for a stop someone asked for.
 *
 * `requestId`, with `started`: the dispatch request id of the turn the SDK
 * just took. The mark names it, so a later process can say which request a
 * restart cut short.
 */
export function syncTurnInFlightMark(
  session: SessionState,
  options: { stopped?: boolean; started?: boolean; requestId?: string } = {},
): void {
  if (session.deleting) return;
  if (options.started) session.turnInFlightRequestId = options.requestId;
  const wanted = options.stopped !== true && turnInFlight(session);
  // While more of the turn is owed the mark alone speaks for it; a failure is
  // recorded once nothing can continue it.
  writeTurnInFlightMark(session, wanted, wanted ? undefined : turnFailure(session), {
    claim: options.started,
  });
}

/**
 * Clear the mark and the failure of a session a tab close is releasing. Closing
 * stops the turn on purpose, so a later process must not report it cut short,
 * and a conversation resumed later starts without the closed tab's error. Runs
 * while the close holds `deleting`, which {@link syncTurnInFlightMark}
 * refuses; a durable delete removes the whole file instead.
 */
export function clearTurnInFlightMarkForClose(session: SessionState): void {
  writeTurnInFlightMark(session, false, undefined);
}

/**
 * {@link clearTurnInFlightMarkForClose} for a tab whose session this process
 * never loaded: only the failure an earlier process stored is dropped. The
 * dispatch journal stays, and so does a mark, which may be a live bridge's.
 * Best effort; never rejects.
 */
export async function clearUnloadedTurnFailure(sessionId: string): Promise<void> {
  const sdkSessionId = sdkSessionIdFromBridgeId(sessionId);
  if (!sdkSessionId) return;
  // The same conversation can be loaded under its other bridge id.
  for (const session of sessions.values()) {
    if ((session.sdkSessionId ?? sdkSessionIdFromBridgeId(session.id)) === sdkSessionId) return;
  }
  try {
    // Read first: a conversation with nothing stored gets no write or lock.
    if (!(await readSessionPreferences(sdkSessionId))?.turnFailure) return;
    await updateSessionPreferences(sdkSessionId, { turnFailure: undefined });
  } catch (error) {
    debugLog(
      "[session-manager] Failed to clear a closed tab's failure:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/** How long a read waits for the record of how a turn ended. */
const TURN_OUTCOME_WAIT_MS = 2_000;

/**
 * Wait until the disk says what the session does about how its last turn
 * ended. Every route that reports a session's status awaits this first: a
 * caller told of a failure may replace this process at once, and the next one
 * would otherwise still find the mark of a running turn. Bounded, because a
 * stuck write (a held lock, a full disk) must not hide the outcome.
 */
export async function turnOutcomeRecorded(
  session: Pick<SessionState, "turnOutcomeWrite"> | null | undefined,
  timeoutMs = TURN_OUTCOME_WAIT_MS,
): Promise<void> {
  // The write itself never rejects; see `writeTurnInFlightMark`.
  if (session?.turnOutcomeWrite) await boundedWait(session.turnOutcomeWrite, timeoutMs);
}

/**
 * `claim`: the SDK just took a turn of this process. `superseded`: the failure
 * is dropped because the conversation moved past it, which says nothing about
 * a different one another bridge has stored since; that one is kept.
 */
function writeTurnInFlightMark(
  session: SessionState,
  wanted: boolean,
  failure: ClaudeTurnFailureRecord | undefined,
  { claim = false, superseded }: { claim?: boolean; superseded?: string } = {},
): void {
  // A new turn rewrites a mark it already owns only to name its own request.
  const renamed =
    claim &&
    session.turnInFlightMarkOwned === true &&
    session.turnInFlightMarkRequestId !== session.turnInFlightRequestId;
  const markChanged =
    wanted !== (session.turnInFlightMarked === true) ||
    (wanted && claim && (!session.turnInFlightMarkOwned || renamed));
  const serializedFailure = failure && JSON.stringify(failure);
  const failureChanged = serializedFailure !== session.storedTurnFailure;
  if (!markChanged && !failureChanged) return;
  const sdkSessionId = session.sdkSessionId ?? sdkSessionIdFromBridgeId(session.id);
  if (!sdkSessionId) return;
  // One write for both, so no process dying in between leaves neither.
  const update: SessionPreferences = {};
  // A new mark drops whatever failure is on disk, also one another bridge
  // stored since this process read the file: this turn is the last one now.
  if (failureChanged || (markChanged && wanted)) {
    session.storedTurnFailure = serializedFailure;
    update.turnFailure = failure;
  }
  if (markChanged) {
    session.turnInFlightMarked = wanted;
    session.turnInFlightMarkOwned = wanted;
    const requestId = wanted ? session.turnInFlightRequestId : undefined;
    session.turnInFlightMarkRequestId = requestId;
    update.turnInFlight = wanted
      ? {
          bridgeInstanceId: BRIDGE_INSTANCE_ID,
          pid: process.pid,
          startedAt: Date.now(),
          ...(requestId ? { requestId } : {}),
          ...currentIdentityFields(),
        }
      : undefined;
  }
  const write = updateSessionPreferences(sdkSessionId, (stored) => {
    if (
      superseded === undefined ||
      !stored.turnFailure ||
      JSON.stringify(stored.turnFailure) === superseded
    )
      return update;
    return { ...update, turnFailure: stored.turnFailure };
  }).catch((error: unknown) => {
    debugLog(
      "[session-manager] Failed to record the turn-in-flight mark:",
      error instanceof Error ? error.message : String(error),
    );
  });
  // A write that ends a turn; see `turnOutcomeRecorded`.
  if (!wanted) {
    session.turnOutcomeWrite = write;
    void write.then(() => {
      if (session.turnOutcomeWrite === write) session.turnOutcomeWrite = undefined;
    });
  }
}

/**
 * The state a session restored from disk starts with, given its stored mark
 * and failure. A stored failure reads exactly as it did in the process that
 * saw it, until the next turn.
 *
 * Reported as interrupted only when the process that wrote the mark is gone.
 * Several environments' bridges can share one Claude home, so a mark from a
 * live process that is not this one belongs to that process. Pids repeat
 * across container restarts and reboots, so a mark carrying this process's own
 * pid but another instance id, or a live pid whose start time or boot differs
 * from the recorded one, is from a dead predecessor. A live pid that cannot be
 * checked is still left to its owner. Runs once
 * per restored session, so on hosts without `/proc` it may ask `ps`.
 */
export function restoredTurnInterruption(
  preferences: SessionPreferences | undefined,
): Pick<
  SessionState,
  | "status"
  | "error"
  | "errorCode"
  | "failedTurn"
  | "failedAt"
  | "failureReason"
  | "storedTurnFailure"
  | "interruption"
  | "interruptedRequestId"
  | "turnInFlightMarked"
  | "turnInFlightMarkOwned"
> {
  const mark = preferences?.turnInFlight;
  const failure = preferences?.turnFailure;
  // Carried whatever the mark says, so the next settle clears it.
  const stored = failure ? { storedTurnFailure: JSON.stringify(failure) } : {};
  if (!mark) return failure ? { status: "error", ...failure, ...stored } : { status: "idle" };
  if (mark.bridgeInstanceId === BRIDGE_INSTANCE_ID) {
    // Restored by the process that wrote it, after the session left memory.
    // Nothing was cut short; the next settle clears it.
    return { status: "idle", turnInFlightMarked: true, turnInFlightMarkOwned: true, ...stored };
  }
  const writer = recordedOwnerState(
    {
      pid: mark.pid,
      instance: mark.bridgeInstanceId,
      ...(mark.procStart ? { procStart: mark.procStart } : {}),
      ...(mark.bootId ? { bootId: mark.bootId } : {}),
      ...(mark.processStartedAt !== undefined ? { processStartedAt: mark.processStartedAt } : {}),
    },
    { slowPath: true },
  );
  if (writer !== "dead") return { status: "idle", ...stored };
  return {
    status: "error",
    error: CLAUDE_RESTARTED_MID_TURN_MESSAGE,
    interruption: "restart",
    ...(mark.requestId ? { interruptedRequestId: mark.requestId } : {}),
    // Stays on disk until a turn settles here, so a second restart before the
    // continuation still reports the turn as cut short.
    turnInFlightMarked: true,
    ...stored,
  };
}

/** When a failure happened (ms), or NaN when its record does not say. */
function failureTime(failure: Pick<ClaudeTurnFailureRecord, "failedTurn" | "failedAt">): number {
  return Date.parse(failure.failedTurn?.occurredAt ?? failure.failedAt ?? "");
}

function showTurnFailure(session: SessionState, failure: ClaudeTurnFailureRecord | undefined) {
  session.status = failure ? "error" : "idle";
  session.error = failure?.error;
  session.errorCode = failure?.errorCode;
  session.failedTurn = failure?.failedTurn;
  session.failedAt = failure?.failedAt;
  session.failureReason = failure?.failureReason;
  eventEmitter.announceState(session.id);
}

/**
 * Whether a user record is a prompt typed into a Claude terminal. The terminal
 * records those as a bare string, like the CLI's own rows, which all start with
 * a tag (`<command-name>`, `<local-command-stdout>`, a task report) or are a
 * compaction summary. Such a prompt has no row in the tab; it still shows that
 * the conversation went on.
 */
export function isTerminalPrompt(raw: { message: unknown }): boolean {
  if ((raw as { isCompactSummary?: unknown }).isCompactSummary === true) return false;
  const content = (raw.message as { content?: unknown } | null | undefined)?.content;
  return typeof content === "string" && /^\s*[^\s<]/.test(content);
}

/**
 * Bring a failure in line with the conversation as just read from disk.
 * Another process (a Claude terminal, another bridge) can have run turns since
 * this one learned of the failure, and none of them tells it. A newer stored
 * failure replaces the one shown; a later prompt drops it.
 *
 * `lastPromptAt` is the provider's time for the newest prompt in the rollout.
 * Rows of `session.messages` are no evidence: an undated record gets a made-up
 * time, and an idle `/steer` adds a row Claude never saw.
 */
export function reconcileRestoredTurnFailure(
  session: SessionState,
  read: { lastPromptAt?: number; turnFailure?: ClaudeTurnFailureRecord } | undefined,
): void {
  if (!read || session.status !== "error" || session.interruption) return;
  const newer = read.turnFailure;
  // An older one on disk is this process's own write still pending.
  if (
    newer &&
    Number.isFinite(failureTime(newer)) &&
    !(failureTime(newer) <= failureTime(session))
  ) {
    session.storedTurnFailure = JSON.stringify(newer);
    showTurnFailure(session, newer);
  }
  // False for a failure without a time: nothing shows the prompt came later.
  if (!((read.lastPromptAt ?? 0) > failureTime(session))) return;
  const superseded = session.storedTurnFailure;
  showTurnFailure(session, undefined);
  if (superseded !== undefined) writeTurnInFlightMark(session, false, undefined, { superseded });
}

/** Test-only: the id this process writes into its marks. */
export function bridgeInstanceIdForTesting(): string {
  return BRIDGE_INSTANCE_ID;
}
