import { promptQueueMessageMatches } from "./prompt-queue-store.js";
import { promptQueueEditLease } from "@orkestrator/protocol/prompt-queue-edit";
import { sameCoordinatorMachineFilter } from "@orkestrator/protocol/coordinator";
import {
  goalContinuationRequestId,
  isGoalContinuationRequestId,
  sessionGoal,
} from "@orkestrator/protocol/native-agent-goal";
import { attachmentsReferencedByPath } from "@orkestrator/protocol/initial-prompt-attachments";
import type { ProjectNotesDelivery } from "@orkestrator/protocol/project-notes";
import { createHash } from "node:crypto";
import {
  isNativeAgentSteerRejectedOutcome,
  nativeAsyncQuestionItemId,
  type NativeAgentControlUpdate,
  type NativeAgentSessionActionOutcome,
} from "@orkestrator/protocol/native-agent";
import {
  nativeAgentSessionWithControls,
  queuedByPerson,
  queuedQuestionAttempt,
  queuedQuestionSelections,
} from "../native-agent/index.js";
import { turnPreventsPlanMode } from "@orkestrator/protocol/environment-interaction";
import type {
  Environment,
  IncompleteTurnNotice,
  PersistedNativeAgentPendingDispatch,
  PersistedNativeAgentPendingSteer,
  PersistedNativeAgentSession,
  PersistedNativeAgentSignInResend,
  PersistedNativeAgentWaitingSteer,
  PersistedPromptQueue,
} from "../models.js";
import {
  type WaitingSteerEvidence,
  parkedWaitingSteer,
  steeredByPerson,
  steerSentByPerson,
  waitingSteerQueueItem,
  waitingSteersHaveRoom,
  withWaitingSteer,
  withoutSteerDelivery,
  withoutWaitingSteers,
} from "./native-waiting-steers.js";
import {
  currentUsageLimitStop,
  nextUsageLimitStopRevision,
  withoutPendingResume,
  type UsageLimitStopRecord,
} from "@orkestrator/protocol/usage-limit-resume";
import { usageLimitResendRequestId } from "@orkestrator/protocol/agent-account-auto-switch";
import type { StorageContext } from "./context.js";
import type { StorageFiles } from "./files.js";
import type { StorageRepositories } from "./repositories.js";
import {
  MAX_PERSISTED_NATIVE_AGENT_PENDING_DISPATCH_BYTES,
  MAX_PERSISTED_NATIVE_AGENT_PENDING_STEER_BYTES,
  MAX_PROMPT_QUEUE_SOURCE_MESSAGE_ID_BYTES,
  PendingNativeAgentDispatchError,
  PendingNativeAgentSteerError,
  RecoverableDispatchChangedError,
  deliveredAgentHandoffIds,
  isNonBlankString,
  isRecord,
  nowIso,
  sessionSignInResend,
  withDeliveredAgentHandoffId,
} from "./shared.js";

/** Inline-question answers kept after they leave the dispatch window. */
export const MAX_RETAINED_ASYNC_QUESTION_ANSWERS = 64;
/** Room for the next dispatch within the persisted 1,000-id bound. */
const DISPATCH_HISTORY_KEPT = 999;

/**
 * The dispatch ids kept before a new one is appended: the newest ids, plus up
 * to {@link MAX_RETAINED_ASYNC_QUESTION_ANSWERS} inline-question answers that
 * are older. An answer is the only record that its card was answered, so once
 * it aged out the card and its waiting attention would reopen. Order is kept,
 * so `at(-1)` still names the latest dispatch, and the result never exceeds
 * {@link DISPATCH_HISTORY_KEPT} ids.
 */
export function retainedDispatchHistory(previous: readonly string[]): string[] {
  if (previous.length <= DISPATCH_HISTORY_KEPT) return [...previous];
  const answers = new Set(
    previous
      .filter((id) => nativeAsyncQuestionItemId(id) !== undefined)
      .slice(-MAX_RETAINED_ASYNC_QUESTION_ANSWERS),
  );
  // Each older answer kept takes one slot from the window of newest ids.
  let window = DISPATCH_HISTORY_KEPT;
  const olderAnswers = (size: number) =>
    previous.slice(0, previous.length - size).filter((id) => answers.has(id)).length;
  while (window > 0 && window + olderAnswers(window) > DISPATCH_HISTORY_KEPT) window -= 1;
  const start = previous.length - window;
  return previous.filter((id, index) => index >= start || answers.has(id));
}

/**
 * Put a steer reservation's item back where it was queued: after the item that
 * was ahead of it when reserved, or at the head when it was the head or that
 * item has since left the queue. Every other item keeps its order.
 */
export function restoreSteeredQueueItem(
  inFlight: NonNullable<PersistedPromptQueue["inFlight"]>,
  messages: readonly unknown[],
): unknown[] {
  const restored = inFlight.message;
  const others = messages.filter(
    (item) => !isRecord(item) || !isRecord(restored) || item.id !== restored.id,
  );
  const afterId = isNonBlankString(inFlight.restoreAfterId) ? inFlight.restoreAfterId : undefined;
  const after =
    afterId === undefined ? -1 : others.findIndex((item) => isRecord(item) && item.id === afterId);
  return [...others.slice(0, after + 1), restored, ...others.slice(after + 1)];
}

/**
 * What a dispatch callback reports. Nothing (or `dispatched: true`) means the
 * provider accepted it; a delivered handoff is journaled with the request.
 */
export type NativeAgentDispatchOutcome =
  | void
  | {
      dispatched: true;
      deliveredAgentHandoffId?: string;
      /** What the accepted prompt gave the agent of its project's notes. */
      projectNotes?: ProjectNotesDelivery;
      goalCarrier?: { goalId: string };
      mode?: "plan" | "build";
      preventPlanMode?: boolean;
      userInteraction?: boolean;
      executionAgent?: string;
    }
  | {
      dispatched: false;
      mailRefused?: true;
      /** Recorded under the session's persisted notice field; `null` clears it. */
      incompleteTurnNotice?: IncompleteTurnNotice | null;
    };

/**
 * Whether a queued message's own turn would carry the plan mode guard. Most
 * senders leave that to the dispatch (`native-agent/plan-mode-guard.ts`), which
 * a steer never reaches, so the same rule is asked here. A person's message
 * follows the turn they steer it into.
 */
function queuedTurnIsGuarded(
  message: Record<string, unknown>,
  environment: Pick<Environment, "interactionMode"> | null,
): boolean {
  if (message.preventPlanMode === true) return true;
  if (!environment || message.mode === "plan" || message.planModeEnabled === true) return false;
  return (
    !queuedByPerson(message) &&
    turnPreventsPlanMode({ interactionMode: environment.interactionMode, byPerson: false })
  );
}

/**
 * What `admit` answers: control changes to record with the send, nothing, or
 * `withheld` when its caller decided not to send this request after all.
 */
export type NativeAgentAdmission = NativeAgentControlUpdate | "withheld" | undefined;

/**
 * The session's usage-limit stop once `requestId` is about to be sent. Anything
 * but the pending resume's own request takes the conversation on, so it cancels
 * that resume in a write before the provider sees it.
 */
function stopBeforeDispatch(
  session: PersistedNativeAgentSession,
  requestId: string,
): Pick<PersistedNativeAgentSession, "usageLimitStop"> | undefined {
  const stop = currentUsageLimitStop(session);
  return stop?.state === "scheduled" && requestId !== usageLimitResendRequestId(stop.requestId)
    ? {
        usageLimitStop: {
          ...withoutPendingResume(stop),
          revision: nextUsageLimitStopRevision(stop),
        },
      }
    : undefined;
}

/** What one turn may do, where a prompt can override its session's controls. */
export interface NativeAgentTurnLimits {
  mode?: "plan" | "build";
  executionAgent?: string;
}

/**
 * The per-session delivery journals: a prompt dispatch or steer is recorded
 * on its native agent session before the provider sees it, and settled once
 * the provider acknowledges, refuses or loses it. Each runs under the
 * session's lease (`NativeAgentSessionsRepository`), and a queued steer also
 * moves its item in and out of the prompt queue (`PromptQueueStore`).
 */
export class NativeAgentDeliveries {
  private readonly sendingTurns = new Map<string, NativeAgentTurnLimits>();

  constructor(
    private readonly context: StorageContext,
    private readonly files: StorageFiles,
    private readonly repos: StorageRepositories,
  ) {}

  private async scrubPendingNativeAgentSteerBackups(key: string, requestId: string): Promise<void> {
    await this.context.transformSensitiveJsonBackups(
      this.files.nativeAgentSessionsFile(),
      (records) => {
        const record = records[key];
        if (!isRecord(record)) return records;
        const pending =
          isRecord(record.pendingSteer) && record.pendingSteer.requestId === requestId;
        const holds = (steer: unknown) => isRecord(steer) && steer.requestId === requestId;
        const waiting = Array.isArray(record.waitingSteers) ? record.waitingSteers : [];
        if (!pending && !waiting.some(holds)) return records;
        const next = { ...record };
        if (pending) delete next.pendingSteer;
        if (waiting.length > 0) next.waitingSteers = waiting.filter((steer) => !holds(steer));
        return { ...records, [key]: next };
      },
    );
  }

  /**
   * Commit the selected options with the dispatch id, before the queue drops
   * the reservation. Both normal turns and mid-turn answers use this path.
   * Keep only positions, never a second copy of the user's prompt.
   */
  private dispatchHistory(session: PersistedNativeAgentSession, requestId: string) {
    const previous = (session.dispatchedRequestIds ?? []).filter((id) => id !== requestId);
    const retained = retainedDispatchHistory(previous);
    const dispatchedRequestIds = [...retained, requestId];
    let selections = session.asyncQuestionSelections;
    let attempts = session.asyncQuestionAttempts;
    // Every id outside the kept history ages out, so an over-long legacy
    // list cannot strand selections the history no longer reaches.
    const kept = new Set(retained);
    const expired = previous.filter((id) => !kept.has(id));
    if (selections && expired.some((id) => id in selections!)) {
      selections = { ...selections };
      for (const id of expired) delete selections[id];
    }
    if (attempts && expired.some((id) => id in attempts!)) {
      attempts = { ...attempts };
      for (const id of expired) delete attempts[id];
    }
    if (session.agent === "codex" && nativeAsyncQuestionItemId(requestId)) {
      const queue = this.repos.promptQueues.loadPromptQueue(
        `${session.agent}\0${session.logicalSessionKey}`,
      );
      if (
        queue?.environmentId === session.environmentId &&
        queue.inFlight?.requestId === requestId
      ) {
        const selected = queuedQuestionSelections(queue.inFlight.message);
        if (selected) selections = { ...selections, [requestId]: selected };
        const attempt = queuedQuestionAttempt(queue.inFlight.message);
        if (attempt) attempts = { ...attempts, [requestId]: attempt };
      }
    }
    return {
      dispatchedRequestIds,
      ...(selections ? { asyncQuestionSelections: selections } : {}),
      ...(attempts ? { asyncQuestionAttempts: attempts } : {}),
    };
  }

  /**
   * The turn being sent, for callers that must not act on the previous one's
   * limits: only composer prompts journal theirs beforehand, and a provider can
   * run tools before its acceptance is recorded. Kept after a send of unknown
   * outcome, whose turn may be running. In memory, like the credentials that
   * turn holds.
   */
  nativeAgentSendingTurn(key: string): NativeAgentTurnLimits | undefined {
    return this.sendingTurns.get(key);
  }

  async dispatchNativeAgentPromptOnce(
    key: string,
    requestId: string,
    dispatch: (
      session: PersistedNativeAgentSession,
      /** Call right before the send, and with nothing once it was surely refused. */
      sending: (turn?: NativeAgentTurnLimits) => void,
    ) => Promise<NativeAgentDispatchOutcome>,
    pendingDispatch?: PersistedNativeAgentPendingDispatch,
    /** Runs after deduplication/conflict checks, under the delivery lease, before journaling. */
    admit?: (session: PersistedNativeAgentSession) => Promise<NativeAgentAdmission>,
  ): Promise<{
    session: PersistedNativeAgentSession;
    dispatched: boolean;
  }> {
    if (!isNonBlankString(key) || !isNonBlankString(requestId)) {
      throw new Error("Native agent dispatch key must not be blank");
    }
    if (pendingDispatch) {
      let serialized: string;
      try {
        serialized = JSON.stringify(pendingDispatch);
      } catch {
        throw new Error("Pending native agent dispatch must be JSON serializable");
      }
      if (
        Buffer.byteLength(serialized, "utf8") > MAX_PERSISTED_NATIVE_AGENT_PENDING_DISPATCH_BYTES
      ) {
        throw new Error("Pending native agent dispatch exceeds the 32 MB limit");
      }
    }
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      let session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session) throw new Error("Native agent session was not found");
      // A withdrawn steer handed to a new turn stays parked until that turn is
      // journaled, so the turn that carries its text is the one prompt it admits.
      if (session.pendingSteer && session.pendingSteer.replacementRequestId !== requestId) {
        throw new PendingNativeAgentSteerError(session.pendingSteer.requestId);
      }
      if (session.pendingDispatch && session.pendingDispatch.requestId !== requestId) {
        throw new PendingNativeAgentDispatchError(session.pendingDispatch.requestId);
      }
      if (session.dispatchedRequestIds?.includes(requestId)) {
        if (session.pendingDispatch?.requestId === requestId) {
          session = { ...session, pendingDispatch: undefined, updatedAt: nowIso() };
          await this.repos.nativeAgentSessions.saveNativeAgentSession(key, session);
          await this.repos.nativeAgentSessions.scrubPendingNativeAgentDispatchBackups(
            key,
            requestId,
          );
        }
        return { session, dispatched: false };
      }

      // The session mutation lease also orders pause/clear against provider I/O.
      // A reservation may outlive its goal, but must never start a new turn.
      if (isGoalContinuationRequestId(requestId)) {
        const goal = sessionGoal(session);
        if (
          !goal ||
          goal.status !== "active" ||
          goal.providerSessionId !== session.providerSessionId ||
          requestId !== goalContinuationRequestId(goal.goalId, goal.iterations - 1)
        ) {
          return { session, dispatched: false };
        }
      }

      if (pendingDispatch && pendingDispatch.requestId !== requestId) {
        throw new Error("Pending native agent dispatch request ID mismatch");
      }
      // A replay of a parked request resends its text, project notes included.
      const parkedNotes = session.pendingDispatch?.projectNotes;
      const admission = await admit?.(session);
      const controlUpdate = admission === "withheld" ? undefined : admission;
      if (controlUpdate) {
        session = nativeAgentSessionWithControls(session, controlUpdate);
        await this.repos.nativeAgentSessions.saveNativeAgentSession(key, session);
        this.repos.nativeAgentSessions.announceNativeAgentRecord(session, "record-dispatch");
      }

      // A request held back is not sent, so it leaves a pending resume alone.
      const stopChange =
        admission === "withheld" ? undefined : stopBeforeDispatch(session, requestId);
      if (pendingDispatch || session.pendingDispatch?.mailRefused) {
        session = {
          ...session,
          ...stopChange,
          // Even a composer retry with the same ID invalidates prior refusal
          // evidence before provider I/O. Its outcome may now be ambiguous.
          pendingDispatch: {
            ...(parkedNotes ? { projectNotes: parkedNotes } : {}),
            ...(pendingDispatch ?? session.pendingDispatch!),
            mailRefused: undefined,
          },
          updatedAt: nowIso(),
        };
        // Persist before touching the provider. A crash or lost acknowledgement
        // can then replay this exact request through the same idempotency key.
        await this.repos.nativeAgentSessions.saveNativeAgentSession(key, session);
      } else if (stopChange) {
        // A queued prompt is journaled by its queue, not here. Its send can still be
        // refused or its outcome lost, and the resume must not follow it either way.
        session = { ...session, ...stopChange, updatedAt: nowIso() };
        await this.repos.nativeAgentSessions.saveNativeAgentSession(key, session);
        this.repos.nativeAgentSessions.announceNativeAgentRecord(session, "record-dispatch");
      }

      // Keep the cross-process lock until the provider has acknowledged this
      // stable request id. If the process dies after provider acceptance but
      // before this write, recovery retries the same id rather than inventing a
      // second turn.
      const outcome = await dispatch(session, (turn) => {
        if (turn) this.sendingTurns.set(key, turn);
        else this.sendingTurns.delete(key);
      });
      if (outcome?.dispatched === false) {
        this.sendingTurns.delete(key);
        if (outcome.mailRefused && session.pendingDispatch?.requestId === requestId) {
          const updated: PersistedNativeAgentSession = {
            ...session,
            pendingDispatch: { ...session.pendingDispatch, mailRefused: true },
            updatedAt: nowIso(),
          };
          // Persist proof of refusal before cleanup. A restart can release this
          // fence without interpreting a missing provider journal as unsent.
          await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
          this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
          return { session: updated, dispatched: false };
        }
        if (outcome.incompleteTurnNotice === undefined) {
          // A preparation refusal happens before provider.send. The durable
          // pending row was opened only to protect the provider side effect,
          // so retaining it here would park a request that was never sent and
          // block every later request id for this session.
          if (session.pendingDispatch?.requestId === requestId) {
            const updated: PersistedNativeAgentSession = {
              ...session,
              pendingDispatch: undefined,
              updatedAt: nowIso(),
            };
            await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
            await this.repos.nativeAgentSessions.scrubPendingNativeAgentDispatchBackups(
              key,
              requestId,
            );
            this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
            return { session: updated, dispatched: false };
          }
          return { session, dispatched: false };
        }
        const updated: PersistedNativeAgentSession = {
          ...session,
          pendingDispatch: undefined,
          ...(outcome.incompleteTurnNotice === null
            ? { openCodeIncompleteTurnNotice: undefined }
            : {
                openCodeIncompleteTurnNotice: outcome.incompleteTurnNotice,
              }),
          updatedAt: nowIso(),
        };
        await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
        await this.repos.nativeAgentSessions.scrubPendingNativeAgentDispatchBackups(key, requestId);
        this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
        return { session: updated, dispatched: false };
      }
      const deliveredHandoffId = outcome?.dispatched ? outcome.deliveredAgentHandoffId : undefined;
      const projectNotes = (outcome?.dispatched ? outcome.projectNotes : undefined) ?? parkedNotes;
      const carrier = outcome?.dispatched ? outcome.goalCarrier : undefined;
      const goal = carrier ? sessionGoal(session) : undefined;
      const updated: PersistedNativeAgentSession = {
        ...session,
        ...(carrier && goal?.goalId === carrier.goalId
          ? {
              goal: {
                ...goal,
                carrierContext: undefined,
              },
            }
          : {}),
        // Any successfully accepted prompt supersedes a prior recovery notice,
        // and a prompt held for re-sending after a sign-in: the conversation
        // has moved on, so sending it later would answer a stale question.
        openCodeIncompleteTurnNotice: undefined,
        signInResend: undefined,
        // The stop belonged to the turn before this one.
        usageLimitStop: undefined,
        pendingDispatch: undefined,
        retiredDispatch: undefined,
        ...this.dispatchHistory(session, requestId),
        ...(projectNotes ? { projectNotes } : {}),
        // Atomic with the journal entry above: this one write makes the request
        // dispatched and its handoff delivered, so a crash cannot split them.
        ...(deliveredHandoffId
          ? {
              deliveredAgentHandoffIds: withDeliveredAgentHandoffId(
                deliveredAgentHandoffIds(session),
                deliveredHandoffId,
              ),
            }
          : {}),
        lastDispatchedTurn: outcome?.dispatched
          ? {
              requestId,
              ...(outcome.mode ? { mode: outcome.mode } : {}),
              ...(outcome.preventPlanMode ? { preventPlanMode: true } : {}),
              ...(outcome.userInteraction ? { userInteraction: true } : {}),
              ...(outcome.executionAgent ? { executionAgent: outcome.executionAgent } : {}),
            }
          : undefined,
        updatedAt: nowIso(),
      };
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
      this.sendingTurns.delete(key);
      await this.repos.nativeAgentSessions.scrubPendingNativeAgentDispatchBackups(key, requestId);
      const supersededResend = sessionSignInResend(session);
      if (supersededResend) await this.scrubSignInResendBackups(key, supersededResend.requestId);
      this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
      return { session: updated, dispatched: true };
    });
  }

  /** The held prompt's text must not outlive the record in a rotated backup. */
  private async scrubSignInResendBackups(key: string, requestId: string): Promise<void> {
    await this.context.transformSensitiveJsonBackups(
      this.files.nativeAgentSessionsFile(),
      (records) => {
        const record = records[key];
        if (
          isRecord(record) &&
          isRecord(record.signInResend) &&
          record.signInResend.requestId === requestId
        ) {
          const next = { ...record };
          delete next.signInResend;
          return { ...records, [key]: next };
        }
        return records;
      },
    );
  }

  /**
   * Hold a prompt Claude refused for want of a login. Only while that refusal
   * is still the session's last word: a later dispatch or a replaced provider
   * session means the conversation moved on, and it is not recorded.
   */
  async recordNativeAgentSignInResend(
    key: string,
    resend: PersistedNativeAgentSignInResend,
  ): Promise<boolean> {
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (
        !session ||
        session.providerSessionId !== resend.providerSessionId ||
        session.dispatchedRequestIds?.at(-1) !== resend.requestId ||
        session.pendingDispatch ||
        session.pendingSteer
      ) {
        return false;
      }
      const updated = { ...session, signInResend: resend, updatedAt: nowIso() };
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
      this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
      return true;
    });
  }

  /**
   * Record that a sign-in covering the held refusal `requestId` completed, so
   * a resend deferred by a focused draft can still go out after a restart.
   * False when the session no longer holds that refusal.
   */
  async markNativeAgentSignInResendSignedIn(
    key: string,
    requestId: string,
    signedInAt: string,
  ): Promise<boolean> {
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      const held = session ? sessionSignInResend(session) : undefined;
      if (!session || !held || held.requestId !== requestId) return false;
      if (held.signedInAt) return true;
      const updated = {
        ...session,
        signInResend: { ...held, signedInAt },
        updatedAt: nowIso(),
      };
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
      return true;
    });
  }

  /**
   * Remove and return a held prompt, under the session's lease. Exactly one
   * caller gets it, so one refusal is re-sent at most once however many
   * sign-ins or clients race.
   */
  async takeNativeAgentSignInResend(
    key: string,
    requestId: string,
  ): Promise<PersistedNativeAgentSignInResend | null> {
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      const held = session ? sessionSignInResend(session) : undefined;
      if (!session || held?.requestId !== requestId) return null;
      const updated = { ...session, signInResend: undefined, updatedAt: nowIso() };
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
      await this.scrubSignInResendBackups(key, requestId);
      this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
      return held;
    });
  }

  /**
   * Change what the session records about the usage limit that stopped
   * `requestId`, under the session's lease. `update` sees the current record, or
   * nothing when there is none, and answers the next one, or null to leave it.
   * Null when nothing was written: the update declined, or that turn is no
   * longer the conversation's last word.
   */
  async updateNativeAgentUsageLimitStop(
    key: string,
    requestId: string,
    update: (
      stop: UsageLimitStopRecord | undefined,
      session: PersistedNativeAgentSession,
    ) => UsageLimitStopRecord | null,
  ): Promise<UsageLimitStopRecord | null> {
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session || session.dispatchedRequestIds?.at(-1) !== requestId) return null;
      const current = currentUsageLimitStop(session);
      const change = update(current, session);
      if (!change) return null;
      const next = { ...change, revision: nextUsageLimitStopRevision(current) };
      const updated: PersistedNativeAgentSession = {
        ...session,
        usageLimitStop: next,
        updatedAt: nowIso(),
      };
      // An interrupted turn, or a record for another turn, would never be read back.
      if (!currentUsageLimitStop(updated)) return null;
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
      this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
      return next;
    });
  }

  /**
   * Record that a parked dispatch is known to have reached the provider.
   *
   * This is the settled end of the ambiguity the pending record exists to
   * describe: the provider has since confirmed it holds this request id, so the
   * record is cleared *and* the id joins `dispatchedRequestIds`. Both halves
   * matter — clearing alone would let a later retry of the same id dispatch the
   * turn a second time, which is the exact outcome the journal exists to
   * prevent.
   *
   * Returns false when this key has no pending record for `requestId`, so a
   * caller racing a real acknowledgement cannot resurrect one.
   */
  async confirmNativeAgentDispatch(key: string, requestId: string): Promise<boolean> {
    if (!isNonBlankString(key) || !isNonBlankString(requestId)) {
      throw new Error("Native agent dispatch identity must not be blank");
    }
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session || session.pendingDispatch?.requestId !== requestId) {
        return false;
      }
      const carriedHandoffId: unknown = session.pendingDispatch.agentHandoffId;
      const pendingAgent =
        session.pendingDispatch.executionAgent ?? session.pendingDispatch.subAgent;
      const updated: PersistedNativeAgentSession = {
        ...session,
        lastDispatchedTurn: {
          requestId,
          mode: session.pendingDispatch.mode ?? session.controls?.mode,
          ...(session.pendingDispatch.preventPlanMode ? { preventPlanMode: true } : {}),
          ...(session.pendingDispatch.userInteraction ? { userInteraction: true } : {}),
          ...(pendingAgent ? { executionAgent: pendingAgent } : {}),
        },
        pendingDispatch: undefined,
        retiredDispatch: undefined,
        usageLimitStop: undefined,
        ...(session.dispatchedRequestIds?.includes(requestId)
          ? {}
          : this.dispatchHistory(session, requestId)),
        ...(session.pendingDispatch.projectNotes
          ? { projectNotes: session.pendingDispatch.projectNotes }
          : {}),
        // The parked request reached the provider, so its handoff did too.
        ...(typeof carriedHandoffId === "string" && carriedHandoffId
          ? {
              deliveredAgentHandoffIds: withDeliveredAgentHandoffId(
                deliveredAgentHandoffIds(session),
                carriedHandoffId,
              ),
            }
          : {}),
        updatedAt: nowIso(),
      };
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
      await this.repos.nativeAgentSessions.scrubPendingNativeAgentDispatchBackups(key, requestId);
      this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
      return true;
    });
  }

  async clearPendingNativeAgentDispatch(
    key: string,
    requestId: string,
    onlyMailRefused = false,
  ): Promise<boolean> {
    if (!isNonBlankString(key) || !isNonBlankString(requestId)) {
      throw new Error("Pending native agent dispatch identity must not be blank");
    }
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (
        !session ||
        session.pendingDispatch?.requestId !== requestId ||
        (onlyMailRefused && !session.pendingDispatch.mailRefused)
      ) {
        return false;
      }
      const updated: PersistedNativeAgentSession = {
        ...session,
        pendingDispatch: undefined,
        updatedAt: nowIso(),
      };
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
      await this.releaseOpeningInteraction(session, requestId);
      await this.repos.nativeAgentSessions.scrubPendingNativeAgentDispatchBackups(key, requestId);
      this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
      return true;
    });
  }

  private async releaseOpeningInteraction(
    session: PersistedNativeAgentSession,
    requestId: string,
  ): Promise<void> {
    const environment = await this.repos.projects.getEnvironment(session.environmentId);
    const opening = environment?.openingInteraction;
    if (opening?.sessionKey !== session.key || opening.requestId !== requestId) return;
    await this.repos.projects.updateEnvironment(
      session.environmentId,
      { openingInteraction: null },
      (current) =>
        current.openingInteraction?.sessionKey === session.key &&
        current.openingInteraction.requestId === requestId,
    );
  }

  /**
   * Resolve a parked dispatch the provider reports lost.
   *
   * The provider recorded this id in an earlier process and will refuse it for
   * good, so the record can never be retried into a turn. It is cleared like a
   * retry refused with `requestIdRetired`, and a content-free
   * `retiredDispatch` marker replaces any earlier one so every renderer can
   * release the draft's id without a click. The id never joins
   * `dispatchedRequestIds`: nothing proves its turn ran.
   *
   * Returns false when this key has no pending record for `requestId`.
   */
  async retireNativeAgentDispatch(key: string, requestId: string): Promise<boolean> {
    if (!isNonBlankString(key) || !isNonBlankString(requestId)) {
      throw new Error("Native agent dispatch identity must not be blank");
    }
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session || session.pendingDispatch?.requestId !== requestId) {
        return false;
      }
      const stop = currentUsageLimitStop(session);
      const updated: PersistedNativeAgentSession = {
        ...session,
        pendingDispatch: undefined,
        retiredDispatch: { requestId, retiredAt: nowIso() },
        // The provider refuses this id for good and cannot say whether the turn
        // ran, so the resume it carried is over too.
        ...(stop && requestId === usageLimitResendRequestId(stop.requestId)
          ? {
              usageLimitStop: {
                ...withoutPendingResume(stop),
                state: "unavailable",
                reason: "send-unknown",
              },
            }
          : {}),
        updatedAt: nowIso(),
      };
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
      await this.releaseOpeningInteraction(session, requestId);
      await this.repos.nativeAgentSessions.scrubPendingNativeAgentDispatchBackups(key, requestId);
      this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
      return true;
    });
  }

  /** Reserve under the session lock before publishing a durable steer record.
   * Lock order is session, then queue. A crash between the two writes leaves
   * an unsent reservation that recoverPromptQueueSteer restores.
   */
  async reservePromptQueueSteer(
    key: string,
    messageId: string,
    expectedRunId: string,
    /**
     * The home main conversation's stored machine filter. A message sent under
     * another selection waits for its own turn: steering would leave the
     * running turn on the old selection (coordinator.md, the Orkestrator home section).
     */
    options: {
      machineFilter?: readonly string[];
      interrupt?: boolean;
      /** Told beside the message, unless an edit changed its text meanwhile. */
      mergeNote?: { textDigest: string; note: string };
    } = {},
  ): Promise<PersistedNativeAgentPendingSteer | null> {
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session) throw new Error("Native agent session was not found");
      if (session.pendingDispatch)
        throw new PendingNativeAgentDispatchError(session.pendingDispatch.requestId);
      if (session.pendingSteer)
        throw new PendingNativeAgentSteerError(session.pendingSteer.requestId);
      const environment = await this.repos.projects.getEnvironment(session.environmentId);
      return this.repos.promptQueues.enqueuePromptQueueMutation(async () => {
        const queueKey = `${session.agent}\0${session.logicalSessionKey}`;
        // Announced below, once the session holds the receipt as well.
        const pending =
          this.repos.promptQueues.updatePromptQueue<PersistedNativeAgentPendingSteer | null>(
            queueKey,
            (queue) => {
              if (!queue || queue.environmentId !== session.environmentId) return { result: null };
              if (queue.inFlight)
                throw new Error(
                  "A queued prompt is already being delivered; refresh before steering",
                );
              const index = queue.messages.findIndex(
                (item) => isRecord(item) && item.id === messageId,
              );
              const message = queue.messages[index];
              if (!isRecord(message)) return { result: null };
              if (promptQueueEditLease(queue, messageId)) {
                throw new Error(
                  "This queued prompt is being edited; save or cancel the edit first",
                );
              }
              const requestId = isNonBlankString(message.requestId) ? message.requestId : messageId;
              if (
                message.command !== undefined ||
                message.origin !== undefined ||
                nativeAsyncQuestionItemId(messageId) ||
                nativeAsyncQuestionItemId(requestId) ||
                // Steering carries text only. Attachments steer only when the
                // text names each one by its workspace path, so the agent
                // still receives every file.
                (Array.isArray(message.attachments) &&
                  !attachmentsReferencedByPath(
                    typeof message.text === "string" ? message.text : "",
                    message.attachments,
                  ))
              ) {
                throw new Error("This queued item cannot be steered");
              }
              // An automated Build request (Resolve, a coordinator's or the
              // CLI's prompt) is guarded against Plan per turn. Steered into a
              // turn without that guard it would run unguarded and never get
              // its own dispatch, so it waits for one.
              if (
                queuedTurnIsGuarded(message, environment) &&
                (session.lastDispatchedTurn?.preventPlanMode !== true ||
                  session.lastDispatchedTurn.mode === "plan")
              ) {
                throw new Error(
                  "This automated request runs as its own Build turn once the current turn ends",
                );
              }
              if (
                options.machineFilter &&
                !sameCoordinatorMachineFilter(message.machineFilter, options.machineFilter)
              ) {
                throw new Error(
                  "This request was sent with a different machine selection from the running turn, so it runs as its own turn once the current turn ends",
                );
              }
              if (
                !isNonBlankString(message.text) ||
                Buffer.byteLength(message.text, "utf8") > 64 * 1024 ||
                Buffer.byteLength(requestId, "utf8") > 512
              )
                throw new Error("Queued steering text or identity is invalid");
              if (session.dispatchedRequestIds?.includes(requestId)) {
                throw new Error(
                  "This queued request was already delivered; refresh before steering",
                );
              }
              const ahead = queue.messages[index - 1];
              const restoreAfterId =
                isRecord(ahead) &&
                isNonBlankString(ahead.id) &&
                Buffer.byteLength(ahead.id, "utf8") <= MAX_PROMPT_QUEUE_SOURCE_MESSAGE_ID_BYTES
                  ? ahead.id
                  : undefined;
              const inputDigest = createHash("sha256").update(message.text.trim()).digest("hex");
              return {
                result: {
                  requestId,
                  text: message.text.trim(),
                  inputDigest,
                  expectedRunId,
                  state: "prepared",
                  sourceQueue: true,
                  ...(options.interrupt ? { interrupt: true as const } : {}),
                  ...(options.mergeNote?.textDigest === inputDigest
                    ? { mergeNote: options.mergeNote.note }
                    : {}),
                  createdAt: nowIso(),
                },
                value: {
                  ...queue,
                  messages: queue.messages.filter((_, i) => i !== index),
                  inFlight: {
                    message,
                    requestId,
                    reservedAt: nowIso(),
                    steer: true,
                    ...(restoreAfterId ? { restoreAfterId } : {}),
                  },
                  updatedAt: nowIso(),
                  revision: queue.revision + 1,
                },
              };
            },
            { announce: false },
          );
        if (!pending) return null;
        await this.repos.nativeAgentSessions.saveNativeAgentSession(key, {
          ...session,
          pendingSteer: pending,
          updatedAt: nowIso(),
        });
        this.context.changes.announceRecord("prompt-queue", session.environmentId, queueKey);
        return pending;
      });
    });
  }

  /** Called with the session lock. Persist a terminal intent before touching
   * the source, so restart/retry can finish even an explicit discard exactly once.
   */
  private async finishQueuedSteer(
    session: PersistedNativeAgentSession,
    settlement: "applied" | "restore" | "discard",
  ): Promise<void> {
    const pending = session.pendingSteer;
    if (!pending?.sourceQueue) return;
    await this.repos.nativeAgentSessions.saveNativeAgentSession(session.key, {
      ...session,
      pendingSteer: { ...pending, queueSettlement: settlement },
    });
    await this.settlePromptQueueSteerSource(session, pending.requestId, settlement);
  }

  private async settlePromptQueueSteerSource(
    session: PersistedNativeAgentSession,
    requestId: string,
    settlement: "applied" | "restore" | "discard",
  ): Promise<void> {
    await this.repos.promptQueues.enqueuePromptQueueMutation(async () => {
      const queueKey = `${session.agent}\0${session.logicalSessionKey}`;
      this.repos.promptQueues.updatePromptQueue<void>(queueKey, (queue) => {
        if (
          !queue?.inFlight?.steer ||
          queue.inFlight.requestId !== requestId ||
          queue.environmentId !== session.environmentId
        )
          return { result: undefined };
        const { inFlight, ...rest } = queue;
        if (settlement !== "restore") {
          if (promptQueueMessageMatches(inFlight.message, queue.dispatchError))
            delete rest.dispatchError;
          if (promptQueueMessageMatches(inFlight.message, queue.retryMessage))
            delete rest.retryMessage;
        }
        return {
          result: undefined,
          value: {
            ...rest,
            messages:
              settlement === "restore"
                ? restoreSteeredQueueItem(inFlight, queue.messages)
                : queue.messages,
            updatedAt: nowIso(),
            revision: queue.revision + 1,
          },
        };
      });
    });
  }

  private async completePendingSteer(
    session: PersistedNativeAgentSession,
    settlement: "applied" | "restore" | "discard",
    /** Accepted, but held for the current step: keep what undoing it needs. */
    waiting = false,
  ): Promise<void> {
    const requestId = session.pendingSteer!.requestId;
    // A person redirected this turn, so what it leads to is theirs from here on.
    // Saved with the settlement intent: afterwards the queue has let the message go.
    const byPerson =
      settlement === "applied" &&
      (steerSentByPerson(session.pendingSteer!) ||
        steeredByPerson(this.steerQueueMessage(session, requestId)));
    if (byPerson && session.lastDispatchedTurn) {
      session = {
        ...session,
        lastDispatchedTurn: { ...session.lastDispatchedTurn, userInteraction: true },
      };
    }
    if (settlement === "applied" && waiting) {
      // Saved with the settlement intent below, while the queue still holds
      // the message, so a crash between the two writes loses neither.
      session = withWaitingSteer(
        session,
        session.pendingSteer!,
        this.steerQueueMessage(session, requestId),
      );
    }
    await this.finishQueuedSteer(session, settlement);
    const saved = {
      ...session,
      pendingSteer: undefined,
      ...(settlement === "applied"
        ? {
            lastDispatchedTurn: {
              requestId,
              modelRequestId:
                session.lastDispatchedTurn?.modelRequestId ??
                session.lastDispatchedTurn?.requestId ??
                session.dispatchedRequestIds?.at(-1),
              ...(session.lastDispatchedTurn?.preventPlanMode ? { preventPlanMode: true } : {}),
              ...(byPerson || session.lastDispatchedTurn?.userInteraction
                ? { userInteraction: true }
                : {}),
              ...(session.lastDispatchedTurn?.executionAgent
                ? { executionAgent: session.lastDispatchedTurn.executionAgent }
                : {}),
              mode: session.lastDispatchedTurn
                ? session.lastDispatchedTurn.mode
                : session.controls?.mode,
            },
            ...this.dispatchHistory(session, requestId),
          }
        : {}),
      updatedAt: nowIso(),
    };
    await this.repos.nativeAgentSessions.saveNativeAgentSession(session.key, saved);
    await this.scrubPendingNativeAgentSteerBackups(session.key, requestId);
    this.repos.nativeAgentSessions.announceNativeAgentRecord(saved, "record-dispatch");
  }

  /** Whether `pending` could join the waiting list. */
  private hasRoomToWait(
    session: PersistedNativeAgentSession,
    pending: PersistedNativeAgentPendingSteer,
  ): boolean {
    return waitingSteersHaveRoom(
      session,
      pending,
      this.steerQueueMessage({ ...session, pendingSteer: pending }, pending.requestId),
    );
  }

  /** The queued message a queue steer reserved, whole. */
  private steerQueueMessage(session: PersistedNativeAgentSession, requestId: string): unknown {
    if (!session.pendingSteer?.sourceQueue) return undefined;
    const queue = this.repos.promptQueues.loadPromptQueue(
      `${session.agent}\0${session.logicalSessionKey}`,
    );
    return queue?.inFlight?.steer && queue.inFlight.requestId === requestId
      ? queue.inFlight.message
      : undefined;
  }

  /**
   * Act on what the provider said became of accepted steers. A read one is
   * done. An unread one goes back to the front of the queue and its delivery is
   * undone, once every steer beside it is decided: returned one by one, a later
   * steer would end up ahead of an earlier one. An `unknown` one parks for
   * Retry or Discard, one at a time. Evidence is matched on the attempt it was
   * read for, so a stale answer never settles a later one.
   */
  async settleWaitingNativeAgentSteers(
    key: string,
    evidence: readonly WaitingSteerEvidence[],
  ): Promise<{ settled: boolean; remaining: number }> {
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      const waiting = session?.waitingSteers ?? [];
      if (!session || waiting.length === 0) return { settled: false, remaining: 0 };
      const settled = new Set<string>();
      const unread: PersistedNativeAgentWaitingSteer[] = [];
      let undecided = false;
      let marked = false;
      let next = session;
      for (const steer of waiting) {
        // Its settlement is still being written; `recoverPromptQueueSteer` finishes it.
        if (session.pendingSteer?.requestId === steer.requestId) {
          undecided = true;
          continue;
        }
        const status = steer.unread
          ? "absent"
          : evidence.find(
              (item) =>
                item.requestId === steer.requestId && item.expectedRunId === steer.expectedRunId,
            )?.status;
        if (status === "dispatched") {
          settled.add(steer.requestId);
        } else if (status === "absent") {
          unread.push(steer);
          marked ||= !steer.unread;
        } else if (
          status === "unknown" &&
          !next.pendingSteer &&
          !next.pendingDispatch &&
          (await this.reserveParkedSteerSource(session, steer))
        ) {
          settled.add(steer.requestId);
          next = {
            ...withoutSteerDelivery(next, steer.requestId),
            pendingSteer: parkedWaitingSteer(steer),
          };
        } else {
          undecided = true;
        }
      }
      if (undecided) {
        if (settled.size === 0 && !marked) return { settled: false, remaining: waiting.length };
        const proven = new Set(unread.map((steer) => steer.requestId));
        next = {
          ...next,
          waitingSteers: waiting.map((steer) =>
            proven.has(steer.requestId) ? { ...steer, unread: true as const } : steer,
          ),
        };
      } else if (unread.length > 0) {
        // The queue first: until the session write below, the drain is held by
        // the waiting record, and a repeat finds the item already there.
        await this.returnUnreadSteers(session, unread.map(waitingSteerQueueItem));
        for (const { requestId } of unread) {
          settled.add(requestId);
          next = withoutSteerDelivery(next, requestId);
        }
      }
      const saved = { ...withoutWaitingSteers(next, settled), updatedAt: nowIso() };
      await this.repos.nativeAgentSessions.saveNativeAgentSession(key, saved);
      for (const requestId of settled) {
        if (saved.pendingSteer?.requestId === requestId) continue;
        await this.scrubPendingNativeAgentSteerBackups(key, requestId);
      }
      this.repos.nativeAgentSessions.announceNativeAgentRecord(saved, "record-dispatch");
      return { settled: settled.size > 0, remaining: saved.waitingSteers?.length ?? 0 };
    });
  }

  /**
   * Hold the queue item a parked steer goes back to, as `reservePromptQueueSteer`
   * does for one taken from the queue: Retry or a proven miss restores it and
   * Discard drops it. A redirect the user typed has none. False while another
   * item is in flight; the steer is then parked on a later pass. A crash before
   * the session write leaves a reservation of a request the session still
   * counts as delivered, which `recoverPromptQueueSteer` removes.
   */
  private async reserveParkedSteerSource(
    session: PersistedNativeAgentSession,
    steer: PersistedNativeAgentWaitingSteer,
  ): Promise<boolean> {
    if (steer.origin === "user") return true;
    const queueKey = `${session.agent}\0${session.logicalSessionKey}`;
    return this.repos.promptQueues.enqueuePromptQueueMutation(async () =>
      this.repos.promptQueues.updatePromptQueue<boolean>(queueKey, (queue) => {
        if (queue && (queue.inFlight || queue.environmentId !== session.environmentId))
          return { result: queue.inFlight?.requestId === steer.requestId };
        const base =
          queue ??
          this.repos.promptQueues.nextPromptQueue(queueKey, session.environmentId, [], undefined);
        return {
          result: true,
          value: {
            ...base,
            inFlight: {
              message: waitingSteerQueueItem(steer),
              requestId: steer.requestId,
              reservedAt: nowIso(),
              steer: true,
            },
            updatedAt: nowIso(),
            revision: base.revision + 1,
          },
        };
      }),
    );
  }

  private async returnUnreadSteers(
    session: PersistedNativeAgentSession,
    items: readonly unknown[],
  ): Promise<void> {
    const queueKey = `${session.agent}\0${session.logicalSessionKey}`;
    await this.repos.promptQueues.enqueuePromptQueueMutation(async () => {
      this.repos.promptQueues.updatePromptQueue<void>(queueKey, (queue) => {
        if (queue && queue.environmentId !== session.environmentId) return { result: undefined };
        const held = [...(queue?.messages ?? []), queue?.inFlight?.message];
        const missing = items.filter(
          (item) =>
            !held.some((message) => isRecord(message) && isRecord(item) && message.id === item.id),
        );
        if (missing.length === 0) return { result: undefined };
        const messages = [...missing, ...(queue?.messages ?? [])];
        return {
          result: undefined,
          value: queue
            ? { ...queue, messages, updatedAt: nowIso(), revision: queue.revision + 1 }
            : this.repos.promptQueues.nextPromptQueue(
                queueKey,
                session.environmentId,
                messages,
                undefined,
              ),
        };
      });
    });
  }

  /** The journal read shares dispatch's lock: an absent answer read before a
   * concurrent send must never clear that send's newer ambiguous receipt.
   */
  async reconcileNativeAgentSteer(
    key: string,
    requestId: string,
    readStatus: () => Promise<"dispatched" | "waiting" | "absent" | "unknown">,
  ): Promise<"dispatched" | "absent" | undefined> {
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session || session.pendingSteer?.requestId !== requestId) return undefined;
      if (session.pendingSteer.queueSettlement) {
        const settlement = session.pendingSteer.queueSettlement;
        await this.completePendingSteer(session, settlement);
        return settlement === "applied" ? "dispatched" : "absent";
      }
      const status = await readStatus();
      if (status === "unknown") return undefined;
      // It stays parked until the waiting list can hold it.
      if (status === "waiting" && !this.hasRoomToWait(session, session.pendingSteer))
        return undefined;
      await this.completePendingSteer(
        session,
        status === "absent" ? "restore" : "applied",
        status === "waiting",
      );
      return status === "absent" ? "absent" : "dispatched";
    });
  }

  /** No provider calls: recover an interrupted transfer/settlement under the
   * same lock as dispatch. A live pending receipt always keeps its source reserved.
   */
  async recoverPromptQueueSteer(key: string, requestId: string): Promise<void> {
    await this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session) return;
      if (session.pendingSteer?.requestId === requestId) {
        const settlement = session.pendingSteer.queueSettlement;
        if (!settlement) return;
        await this.completePendingSteer(session, settlement);
        return;
      }
      await this.settlePromptQueueSteerSource(
        session,
        requestId,
        session.dispatchedRequestIds?.includes(requestId) ? "applied" : "restore",
      );
    });
  }

  /**
   * Persist one backend-owned steering identity across the provider boundary.
   *
   * A provider exception is ambiguous by default: once the request was handed
   * off, this layer cannot prove which side of admission it occurred on. The
   * exact record therefore stays parked as `unknown` and every retry reuses it.
   * Only a returned, verified `rejected` outcome (never a thrown error) proves
   * the provider refused the request before delivery.
   *
   * `stillEligible` may withdraw a new steer, never a parked one: it is asked
   * under this session's lease before the record is written and again just
   * before `dispatch`. A withdrawal settles as `idle` with nothing sent.
   */
  async dispatchNativeAgentSteerOnce(
    key: string,
    pendingSteer: PersistedNativeAgentPendingSteer,
    dispatch: (session: PersistedNativeAgentSession) => Promise<NativeAgentSessionActionOutcome>,
    options: {
      stillEligible?: () => boolean;
      requirePending?: boolean;
      /**
       * An explicit Retry of a user steer: a miss (`idle`, `mismatch`) keeps
       * the record and names this id for the turn that will carry its text,
       * instead of clearing it before that turn exists.
       */
      handOffMiss?: string;
    } = {},
  ): Promise<NativeAgentSessionActionOutcome> {
    const { stillEligible, requirePending, handOffMiss } = options;
    if (
      !isNonBlankString(key) ||
      !isNonBlankString(pendingSteer.requestId) ||
      Buffer.byteLength(pendingSteer.requestId, "utf8") > 512 ||
      !isNonBlankString(pendingSteer.text) ||
      Buffer.byteLength(pendingSteer.text, "utf8") > 64 * 1024 ||
      !/^[a-f0-9]{64}$/.test(pendingSteer.inputDigest) ||
      !isNonBlankString(pendingSteer.expectedRunId) ||
      Buffer.byteLength(pendingSteer.expectedRunId, "utf8") > 512
    ) {
      throw new Error("Native agent steer record is invalid");
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(pendingSteer);
    } catch {
      throw new Error("Pending native agent steer must be JSON serializable");
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_PERSISTED_NATIVE_AGENT_PENDING_STEER_BYTES) {
      throw new Error("Pending native agent steer exceeds its persistence limit");
    }

    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      let session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session) throw new Error("Native agent session was not found");
      let fresh = false;
      if (session.pendingDispatch) {
        throw new PendingNativeAgentDispatchError(session.pendingDispatch.requestId);
      }
      if (session.dispatchedRequestIds?.includes(pendingSteer.requestId) && !session.pendingSteer) {
        return { outcome: "applied" };
      }
      // Recovery can race another client's Retry or Discard after its
      // journal read. Only the original submission may create a receipt.
      if (requirePending && session.pendingSteer?.requestId !== pendingSteer.requestId) {
        throw new RecoverableDispatchChangedError();
      }
      if (pendingSteer.sourceQueue && session.pendingSteer?.requestId !== pendingSteer.requestId)
        return { outcome: "mismatch" };
      if (session.pendingSteer?.queueSettlement) {
        throw new Error("Queued steering settlement is pending; refresh before retrying");
      }
      if (session.pendingSteer) {
        if (session.pendingSteer.requestId !== pendingSteer.requestId) {
          throw new PendingNativeAgentSteerError(session.pendingSteer.requestId);
        }
        if (
          session.pendingSteer.inputDigest !== pendingSteer.inputDigest ||
          session.pendingSteer.expectedRunId !== pendingSteer.expectedRunId
        ) {
          return { outcome: "unknown", requestId: pendingSteer.requestId };
        }
        // Just reserved from the queue and not sent: the refusal is definite,
        // and the message goes back to its place. A recovery cannot know that.
        if (
          !requirePending &&
          session.pendingSteer.sourceQueue &&
          session.pendingSteer.state === "prepared" &&
          session.waitingSteers?.length &&
          !this.hasRoomToWait(session, session.pendingSteer)
        ) {
          await this.completePendingSteer(session, "restore");
          return {
            outcome: "rejected",
            reason: "steer-capacity-exceeded",
            requestId: pendingSteer.requestId,
          };
        }
      } else {
        if (stillEligible?.() === false) return { outcome: "idle" };
        if (session.waitingSteers?.length && !this.hasRoomToWait(session, pendingSteer)) {
          return {
            outcome: "rejected",
            reason: "steer-capacity-exceeded",
            requestId: pendingSteer.requestId,
          };
        }
        fresh = true;
        session = {
          ...session,
          pendingSteer,
          updatedAt: nowIso(),
        };
        // The record must be durable before a provider can queue the text.
        await this.repos.nativeAgentSessions.saveNativeAgentSession(key, session);
      }

      pendingSteer = session.pendingSteer ?? pendingSteer;
      let outcome: NativeAgentSessionActionOutcome;
      try {
        // Nothing has been handed to the provider yet, so a withdrawal here is
        // definite and settles like idle: the record goes and nothing is sent.
        outcome =
          fresh && stillEligible?.() === false ? { outcome: "idle" } : await dispatch(session);
      } catch {
        outcome = { outcome: "unknown", requestId: pendingSteer.requestId };
      }
      // A refusal is definitive only in its verified shape for this exact
      // request. It then settles like idle/mismatch: the parked record and its
      // backups go, and the id never joins the delivered history.
      if (
        outcome.outcome === "rejected" &&
        !isNativeAgentSteerRejectedOutcome(outcome, pendingSteer.requestId)
      ) {
        outcome = { outcome: "unknown", requestId: pendingSteer.requestId };
      }
      // Room was checked before a new steer was sent; a parked one retried
      // here can find the list full, and stays parked until it is not.
      if (
        outcome.outcome === "applied" &&
        outcome.reading === "waiting" &&
        !this.hasRoomToWait(session, pendingSteer)
      ) {
        outcome = { outcome: "unknown", requestId: pendingSteer.requestId };
      }

      if (outcome.outcome === "unknown") {
        const updated: PersistedNativeAgentSession = {
          ...session,
          pendingSteer: {
            ...pendingSteer,
            state: "unknown",
            // Only the original send starts the wait for a late confirmation.
            // After a Retry the user is already deciding.
            ...(requirePending || pendingSteer.unconfirmedAt ? {} : { unconfirmedAt: nowIso() }),
          },
          updatedAt: nowIso(),
        };
        await this.repos.nativeAgentSessions.saveNativeAgentSession(key, updated);
        this.repos.nativeAgentSessions.announceNativeAgentRecord(updated, "record-dispatch");
        return { ...outcome, requestId: pendingSteer.requestId };
      }

      if (
        handOffMiss &&
        !pendingSteer.sourceQueue &&
        (outcome.outcome === "idle" || outcome.outcome === "mismatch")
      ) {
        await this.saveSteerHandoff(session, pendingSteer, handOffMiss);
        return outcome;
      }
      await this.completePendingSteer(
        session,
        outcome.outcome === "applied" ? "applied" : "restore",
        outcome.outcome === "applied" && outcome.reading === "waiting",
      );
      return outcome;
    });
  }

  /** Called with the session lock. The text stays recoverable until its turn exists. */
  private async saveSteerHandoff(
    session: PersistedNativeAgentSession,
    pending: PersistedNativeAgentPendingSteer,
    replacementRequestId: string,
  ): Promise<PersistedNativeAgentPendingSteer> {
    const handedOff: PersistedNativeAgentPendingSteer = {
      ...pending,
      state: "unknown",
      replacementRequestId: pending.replacementRequestId ?? replacementRequestId,
    };
    const saved: PersistedNativeAgentSession = {
      ...session,
      pendingSteer: handedOff,
      updatedAt: nowIso(),
    };
    await this.repos.nativeAgentSessions.saveNativeAgentSession(session.key, saved);
    this.repos.nativeAgentSessions.announceNativeAgentRecord(saved, "record-dispatch");
    return handedOff;
  }

  /**
   * An explicit Retry of a user steer the provider may have withdrawn. Under
   * the session lease, ask the provider once: delivered settles it, proven
   * absence keeps the record and names the turn that will carry its text
   * (`handoff`). A record already handed off is not asked about again: the
   * provider no longer holds it. Unknown leaves it exactly as it was.
   */
  async handOffWithdrawnNativeAgentSteer(
    key: string,
    requestId: string,
    replacementRequestId: string,
    readStatus: () => Promise<"dispatched" | "waiting" | "absent" | "unknown">,
  ): Promise<
    | { status: "dispatched" }
    | { status: "handoff"; pendingSteer: PersistedNativeAgentPendingSteer }
    | { status: "changed" }
    | { status: "unknown" }
  > {
    if (!isNonBlankString(replacementRequestId)) {
      throw new Error("Replacement request ID must not be blank");
    }
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      const pending = session?.pendingSteer;
      if (!session || pending?.requestId !== requestId) {
        return session?.dispatchedRequestIds?.includes(requestId)
          ? { status: "dispatched" as const }
          : { status: "changed" as const };
      }
      if (pending.sourceQueue) return { status: "unknown" as const };
      if (pending.replacementRequestId)
        return { status: "handoff" as const, pendingSteer: pending };
      const status = await readStatus();
      if (status === "unknown" || (status === "waiting" && !this.hasRoomToWait(session, pending)))
        return { status: "unknown" as const };
      if (status === "dispatched" || status === "waiting") {
        await this.completePendingSteer(session, "applied", status === "waiting");
        return { status: "dispatched" as const };
      }
      return {
        status: "handoff" as const,
        pendingSteer: await this.saveSteerHandoff(session, pending, replacementRequestId),
      };
    });
  }

  /**
   * Release a handed-off steer once the turn carrying its text is journaled
   * (sent, or parked as its own recoverable dispatch) or queued. Returns
   * whether the record was released; a replacement not yet held anywhere
   * keeps it.
   */
  async finishNativeAgentSteerHandoff(key: string, requestId: string): Promise<boolean> {
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      const pending = session?.pendingSteer;
      const replacement = pending?.replacementRequestId;
      if (!session || pending?.requestId !== requestId || !replacement) return false;
      const queue = this.repos.promptQueues.loadPromptQueue(
        `${session.agent}\0${session.logicalSessionKey}`,
      );
      const held =
        session.dispatchedRequestIds?.includes(replacement) ||
        session.pendingDispatch?.requestId === replacement ||
        (queue?.environmentId === session.environmentId &&
          (queue.inFlight?.requestId === replacement ||
            queue.messages.some((message) => isRecord(message) && message.id === replacement)));
      if (!held) return false;
      await this.completePendingSteer(session, "restore");
      return true;
    });
  }

  async confirmNativeAgentSteer(key: string, requestId: string): Promise<boolean> {
    if (!isNonBlankString(key) || !isNonBlankString(requestId)) {
      throw new Error("Native agent steer identity must not be blank");
    }
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session || session.pendingSteer?.requestId !== requestId) {
        return false;
      }
      await this.completePendingSteer(session, "applied");
      return true;
    });
  }

  async clearPendingNativeAgentSteer(
    key: string,
    requestId: string,
    discard = false,
  ): Promise<boolean> {
    if (!isNonBlankString(key) || !isNonBlankString(requestId)) {
      throw new Error("Native agent steer identity must not be blank");
    }
    return this.repos.nativeAgentSessions.enqueueNativeAgentSessionMutation(key, async () => {
      const session = await this.repos.nativeAgentSessions.readNativeAgentSessionUnderLease(key);
      if (!session || session.pendingSteer?.requestId !== requestId) {
        return false;
      }
      await this.completePendingSteer(session, discard ? "discard" : "restore");
      return true;
    });
  }
}
