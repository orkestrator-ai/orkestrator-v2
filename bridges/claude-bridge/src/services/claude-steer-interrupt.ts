import { randomUUID } from "node:crypto";
import type { NativeAgentSteerReading } from "@orkestrator/protocol/native-agent";
import { createLogger } from "@orkestrator/protocol/logger";
import { boundedWait } from "@orkestrator/protocol/node/bounded-wait";
import type {
  ClaudeQueryControl,
  ClaudeSteerJournalEntry,
  ClaudeWaitingSteer,
  SessionState,
} from "../types/index.js";
import {
  awaitSteerReading,
  outcomeOfReading,
  persistSteerJournal,
  readClaudeSteerReading,
  settleSteer,
  steerInputMessage,
  steerInputUuid,
} from "./claude-steer-delivery.js";
import { sessions } from "./session-manager-core.js";
import { diagnosticErrorClass } from "./session-manager-prompt-turn-lifecycle.js";

// "Interrupt and send": stopping the current step so that one message is what
// Claude reads next. Either a new message (`steerClaudeSession`) or one that
// is already waiting (`interruptForWaitingClaudeSteer`).

const log = createLogger("bridge.claude");

/** How long an "Interrupt and send" waits for each of the CLI's answers. */
const STEER_INTERRUPT_WAIT_MS = 2_000;
/** How long the frame saying a steer was read may trail the refusal to give it back. */
const STEER_READ_FRAME_WAIT_MS = 1_000;

/**
 * Stop the current step for a steer that is about to be pushed. Best effort:
 * where it fails, the steer waits for the step like any other. Whether the CLI
 * confirmed it is what the user is told, so a timeout is not a success.
 *
 * Not `priority: "now"`: a running command ignores that and runs to its end,
 * while an interrupt stops it at once (`test-fixtures/claude-steer-priority.json`).
 * The turn is not marked as stopped by the user: the steer continues it, and
 * the interrupted result is skipped as superseded.
 */
export async function interruptForSteer(control: ClaudeQueryControl): Promise<boolean> {
  if (!control.interrupt) return false;
  try {
    return (await boundedWait(control.interrupt(), STEER_INTERRUPT_WAIT_MS)).settled;
  } catch (error) {
    log.warn("steer.interrupt-failed", { errorClass: diagnosticErrorClass(error) });
    return false;
  }
}

/**
 * Ask the CLI for one unread message back. `refused` means that it has read the
 * message; `unknown`, no answer, that it may still hold it.
 */
async function takeBack(
  control: ClaudeQueryControl,
  uuid: string,
): Promise<"given-back" | "refused" | "unknown"> {
  if (!control.cancelAsyncMessage) return "unknown";
  try {
    const answer = await boundedWait(control.cancelAsyncMessage(uuid), STEER_INTERRUPT_WAIT_MS);
    if (!answer.settled) return "unknown";
    return answer.value === true ? "given-back" : "refused";
  } catch (error) {
    log.warn("steer.withdraw-failed", { errorClass: diagnosticErrorClass(error) });
    return "unknown";
  }
}

/**
 * Take back the steers the CLI has not read, so the urgent one is what Claude
 * reads next. The CLI reports each as `cancelled`, which makes it `unread`, and
 * the backend returns it to the queue. One it is already reading stays.
 *
 * One at a time by id rather than `interrupt({ cancelQueued: true })`: that
 * also drops the report of a background command that has just finished, which
 * a stop can afford and a turn that continues cannot.
 *
 * A steer with an interrupt of its own is left to that one: its new uuid may
 * not have been written yet, and the CLI silently drops a uuid cancelled first.
 *
 * True when the CLI is proven to hold none of them any more. Otherwise one may
 * still be read ahead of the urgent message.
 */
export async function withdrawEarlierSteers(
  session: SessionState,
  control: ClaudeQueryControl,
  urgent?: ClaudeWaitingSteer,
): Promise<boolean> {
  const others = Array.from(session.waitingSteers ?? []).filter(([, steer]) => steer !== urgent);
  const gone = await Promise.all(
    others.map(async ([uuid, steer]) => {
      if (steer.interrupting) return false;
      const answer = await takeBack(control, uuid);
      // Without an answer, its lifecycle frame may still have settled it.
      return answer !== "unknown" || session.waitingSteers?.get(uuid) !== steer;
    }),
  );
  return gone.every(Boolean);
}

export interface WaitingSteerInterrupt {
  /**
   * `applied`: read, or still held by the CLI. `idle`: proven unread, for the
   * backend to queue again. `mismatch`: its turn is not the running one, and
   * nothing was touched. `unknown`: nothing says what became of it.
   */
  outcome: "applied" | "idle" | "mismatch" | "unknown";
  reading: NativeAgentSteerReading;
  /** The CLI confirmed that it stopped the running step. */
  interrupted: boolean;
}

/**
 * Stop the current step for a message that is already waiting, so Claude reads
 * it next.
 *
 * The message is taken back first. That is what makes it safe: the CLI gives
 * back only a message it has not read, so one Claude is reading at that moment
 * is refused, and the step that reads it is not interrupted. It is then sent
 * again under a new uuid. The steers beside it are withdrawn in the same
 * breath, so none is read in between, and return to the queue as for a new
 * urgent message. When the CLI does not say that it let one of them go, that
 * one could be read first, so nothing is interrupted and this one waits again.
 *
 * All along it stays `waiting` under its request id, so nobody else sends it.
 * A repeated request joins the running one.
 */
export async function interruptForWaitingClaudeSteer(
  sessionId: string,
  requestId: string,
  expectedRunId: string,
): Promise<WaitingSteerInterrupt> {
  const session = sessions.get(sessionId);
  const entry = session?.steerJournal?.get(requestId);
  const waiting = entry && session?.waitingSteers?.get(steerInputUuid(entry));
  if (!session || !entry || !waiting || entry.expectedRunId !== expectedRunId) {
    return settledOutcome(await readClaudeSteerReading(sessionId, requestId, expectedRunId));
  }
  if (waiting.interrupting) return waiting.interrupting;
  const running = interruptForWaiting(session, entry, waiting).finally(() => {
    waiting.interrupting = undefined;
  });
  waiting.interrupting = running;
  return running;
}

function settledOutcome(reading: NativeAgentSteerReading): WaitingSteerInterrupt {
  return { outcome: outcomeOfReading(reading), reading, interrupted: false };
}

async function interruptForWaiting(
  session: SessionState,
  entry: ClaudeSteerJournalEntry,
  waiting: ClaudeWaitingSteer,
): Promise<WaitingSteerInterrupt> {
  const { requestId, expectedRunId } = entry;
  // Every await below can outlast the turn, or the user can stop it: the
  // message must then neither interrupt nor start anything.
  const controlOfThisRun = (): ClaudeQueryControl | undefined =>
    session.status === "running" &&
    session.latestTurnGeneration !== undefined &&
    String(session.latestTurnGeneration) === expectedRunId &&
    session.interruptRequestedGeneration !== session.latestTurnGeneration
      ? session.queryControl
      : undefined;
  const isWaiting = (uuid: string) => session.waitingSteers?.get(uuid) === waiting;
  const reading = () => readClaudeSteerReading(session.id, requestId, expectedRunId);
  const control = controlOfThisRun();
  /** Taken back and not sent again: the backend returns it to the queue. */
  const notSent = async (uuid: string) => {
    // The turn no longer waits for a result that names it, and ends now if the
    // stopped step's result has already come.
    control?.releaseInput?.(uuid);
    if (isWaiting(uuid)) settleSteer(session, uuid, "unread");
    return settledOutcome(await reading());
  };

  if (!control?.pushInput || !control.replaceInput || !control.cancelAsyncMessage) {
    return { outcome: "mismatch", reading: "waiting", interrupted: false };
  }
  const uuid = steerInputUuid(entry);
  const nextUuid = randomUUID();
  entry.nextInputUuid = nextUuid;
  if (!(await persistSteerJournal(session)) || controlOfThisRun() !== control || !isWaiting(uuid)) {
    // Nothing has been touched yet.
    entry.nextInputUuid = undefined;
    return settledOutcome(await reading());
  }

  // Written in one go, this one first: the CLI answers them in order.
  waiting.takingBack = true;
  const [answer, othersGone] = await Promise.all([
    takeBack(control, uuid),
    withdrawEarlierSteers(session, control, waiting),
  ]);
  // Its process ended, or it was read, while the CLI answered.
  if (!isWaiting(uuid)) return settledOutcome(await reading());
  if (answer !== "given-back" && !waiting.withdrawn) {
    // Most likely it is being read right now, and the frame that says so is on
    // its way. Without an answer it simply goes on waiting.
    await boundedWait(
      new Promise<void>((resolve) => (waiting.onSettled = resolve)),
      STEER_READ_FRAME_WAIT_MS,
    );
    if (!waiting.withdrawn || !isWaiting(uuid)) {
      waiting.takingBack = undefined;
      entry.nextInputUuid = undefined;
      return settledOutcome(await reading());
    }
  }

  // From here the CLI does not have it. The turn is held open by the old uuid
  // up to this line and by the new one after it. Whatever the CLI says of the
  // new uuid is no longer this interrupt's doing, and counts at once.
  if (controlOfThisRun() !== control || !control.replaceInput(uuid, nextUuid)) return notSent(uuid);
  session.waitingSteers?.delete(uuid);
  waiting.takingBack = undefined;
  waiting.withdrawn = undefined;
  waiting.runtime = session.claudeRuntime;
  session.waitingSteers?.set(nextUuid, waiting);
  entry.inputUuid = nextUuid;
  entry.nextInputUuid = undefined;

  const interrupted = othersGone && (await interruptForSteer(control));
  if (controlOfThisRun() !== control || !isWaiting(nextUuid)) return notSent(nextUuid);
  if (interrupted) entry.interrupted = true;
  const message = steerInputMessage(session, nextUuid, waiting.text, waiting.relayed === true);
  if (control.pushInput(message) !== true) return notSent(nextUuid);
  awaitSteerReading(session, nextUuid);
  // The record saved above already finds it under either uuid.
  await persistSteerJournal(session);
  return { ...settledOutcome(await reading()), interrupted };
}
