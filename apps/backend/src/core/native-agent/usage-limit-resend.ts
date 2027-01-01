/**
 * Resends a native tab's turn a 5-hour or weekly limit stopped, on the account the
 * machine moved to. Like `NativeAgentTurnRecovery` it works from the backend's
 * activity sweep, so it needs no mounted renderer.
 *
 * A resend is one continuation prompt under a durable request id derived from
 * the stopped turn, so:
 * - a repeated observation or a restart finds the journal entry, never a second
 *   turn;
 * - only `failed` qualifies: a turn the user stopped reads `interrupted`, one a
 *   later prompt followed reads `superseded`, and an unknown or pending outcome
 *   is never guessed at;
 * - the id carries a count, so a chain of refusing accounts runs out.
 *
 * Only an edge seen while this backend is running starts one, and nothing here
 * looks again once it has decided. A turn that stays stopped, one from before a
 * restart included, is handed to `NativeAgentUsageLimitResumes`, which may
 * continue it when the limit resets, under the same request id.
 *
 * Workflows have their own turns and results (see `usageLimitStop` on the
 * provider), and a coordinator's conversation is not a native tab.
 *
 * Every session a limit really stopped is also reported, whatever happens to it
 * next: a resend, a wait, or nothing (auto-switch off, a coordinator's own turn,
 * a provider without accounts). A turn the provider retried while the session
 * carried on ends without a failed outcome, so it never gets this far.
 */
import {
  usageLimitResendCount,
  usageLimitResendPrompt,
  usageLimitResendRequestId,
  type UsageLimitStopVerdict,
} from "@orkestrator/protocol/agent-account-auto-switch";
import type { NextTurnLimitReading, SessionLimitReading } from "../agent-accounts/index.js";
import { usageLimitFailure, type TurnFailureKind } from "@orkestrator/protocol/agent-usage-limits";
import { isAgentAccountPlatform } from "@orkestrator/protocol/agent-accounts";
import { continuedTurnFields } from "./plan-mode-guard.js";
import { coordinatorIdFromRuntimeId } from "@orkestrator/protocol/coordinator";
import {
  isAgentTurnEndTransition,
  type AgentActivityState,
  type DispatchNativeAgentPromptInput,
  type NativeAgentRuntimeProvider,
  type PersistedNativeAgentSession,
  type PromptDispatchPreparation,
  type StorageService,
} from "./service-shared.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("native-agent");

const RETRY_MS = 15_000;
/** A stop still undecided after this stays stopped, and the queue it holds is let go. */
export const USAGE_LIMIT_CANDIDATE_MAX_MS = 45 * 60_000;
const MAX_TRACKED_SESSIONS = 1_024;

/** The tab a native session belongs to, from its logical key. */
function sessionTabId(session: PersistedNativeAgentSession): { tabId?: string } {
  const prefix = `env-${session.environmentId}:`;
  return session.logicalSessionKey.startsWith(prefix)
    ? { tabId: session.logicalSessionKey.slice(prefix.length) }
    : {};
}

/**
 * The tabs a usage limit's stop can be continued in: a user's own Claude or Codex
 * tab. Workflows and coordinators have their own way of going on.
 */
export function continuesAfterUsageLimit(session: PersistedNativeAgentSession): boolean {
  return (
    isAgentAccountPlatform(session.agent) &&
    session.origin === "interactive-native" &&
    session.owner?.kind !== "coordinator" &&
    coordinatorIdFromRuntimeId(session.environmentId) === null
  );
}

/** The part of the auto-switcher a session needs; absent in tests and older wiring. */
export interface UsageLimitStops {
  hasPendingLimitStop?(requestId: string): boolean;
  automatic(platform: "claude" | "codex"): Promise<boolean>;
  noteTurnEnded(platform: "claude" | "codex"): void;
  handleLimitStop(input: {
    platform: "claude" | "codex";
    environmentId: string;
    requestId: string;
    error: string | undefined;
    failureKind?: TurnFailureKind;
    resends: number;
    turnStartedAt?: string;
    siblingTurnRunning?: () => boolean;
    session?: { tabId?: string; label?: string };
  }): Promise<UsageLimitStopVerdict>;
  /** A turn a limit stopped that nothing here will resend. Absent in narrow doubles. */
  noteUnresentStop?(input: {
    platform: string;
    environmentId: string;
    requestId: string;
    error: string | undefined;
    failureKind?: TurnFailureKind;
    turnStartedAt?: string;
    session?: { tabId?: string; label?: string };
  }): Promise<void>;
  /** When the limit that stopped a turn lifts. Absent in narrow doubles. */
  stoppedTurnLimit?(input: {
    platform: "claude" | "codex";
    environmentId: string;
    turnStartedAt?: string;
  }): Promise<SessionLimitReading>;
  /** Whether the session's next turn has room, read afresh. Absent in narrow doubles. */
  nextTurnLimit?(
    platform: "claude" | "codex",
    environmentId: string,
  ): Promise<NextTurnLimitReading>;
  /** The login the session's bridge sends on right now. Absent in narrow doubles. */
  sendingLogin?(platform: "claude" | "codex", environmentId: string): Promise<string | undefined>;
}

export interface NativeAgentUsageLimitResendDependencies {
  storage: Pick<StorageService, "getEnvironment" | "getNativeAgentSession" | "getPromptQueue">;
  stops(): UsageLimitStops | undefined;
  now(): number;
  isStopped(): boolean;
  requestOutcome(input: {
    environmentId: string;
    agent: PersistedNativeAgentSession["agent"];
    logicalSessionKey: string;
    requestId: string;
    expectedProviderSessionId: string;
  }): Promise<{ outcome: string; error?: string; failureKind?: TurnFailureKind }>;
  observedActivity(
    key: string,
  ): { providerSessionId: string; state: AgentActivityState } | undefined;
  dispatchPrompt(
    input: DispatchNativeAgentPromptInput,
    prepare: (
      session: PersistedNativeAgentSession,
      provider: NativeAgentRuntimeProvider,
    ) => Promise<PromptDispatchPreparation>,
  ): Promise<unknown>;
  /** The turn ended and nothing here will resend it. */
  noteStopped?(
    session: PersistedNativeAgentSession,
    input: { requestId: string; turnStartedAt?: string; restored?: boolean },
  ): void;
}

type Candidate = {
  providerSessionId: string;
  requestId: string;
  retryAt: number;
  firstSeenAt: number;
};

export class NativeAgentUsageLimitResend {
  private readonly candidates = new Map<string, Candidate>();
  private readonly noticeCandidates = new Map<string, Candidate>();
  private readonly tasks = new Map<string, Promise<void>>();
  /** Reads for sessions that can only get a notice; they hold no queue, unlike `tasks`. */
  private readonly noticeTasks = new Map<string, Promise<void>>();
  /** The newest request seen per session: a turn refused between two sweeps shows no busy state. */
  private readonly seenRequests = new Map<string, string>();
  /** When each session's newest request was first seen, in any state. */
  private readonly turnsSeen = new Map<string, { requestId: string; at: number }>();
  /** The last resend sent on each bridge. */
  private readonly bridgeSends = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: NativeAgentUsageLimitResendDependencies) {}

  /** When this process first saw the session's request, if that is still its newest. */
  private turnStarted(key: string, requestId: string): { turnStartedAt?: string } {
    const turn = this.turnsSeen.get(key);
    return turn?.requestId === requestId ? { turnStartedAt: new Date(turn.at).toISOString() } : {};
  }

  private noteStopped(session: PersistedNativeAgentSession, requestId: string): void {
    this.deps.noteStopped?.(session, { requestId, ...this.turnStarted(session.key, requestId) });
  }

  /** A retained candidate keeps its group from settling as idle, so it is looked at again. */
  hasCandidate(key: string): boolean {
    return this.candidates.has(key) || this.noticeCandidates.has(key);
  }

  /**
   * Whether only a notice can come of this session's stop. Its queue is not held:
   * it has no resend to wait for. Workflows report through their own provider.
   */
  private noticeOnly(session: PersistedNativeAgentSession): boolean {
    if (continuesAfterUsageLimit(session)) return false;
    return (
      session.owner?.kind === "coordinator" ||
      coordinatorIdFromRuntimeId(session.environmentId) !== null ||
      session.origin === "interactive-native"
    );
  }

  /** The queue holds its head back rather than parking it while a resend is decided. */
  isPending(key: string): boolean {
    return this.candidates.has(key) || this.tasks.has(key);
  }

  pendingTasks(): Promise<void>[] {
    return [...this.tasks.values(), ...this.noticeTasks.values()];
  }

  clear(): void {
    this.candidates.clear();
    this.noticeCandidates.clear();
    this.seenRequests.clear();
    this.turnsSeen.clear();
    this.bridgeSends.clear();
  }

  noteActivity(
    session: PersistedNativeAgentSession,
    state: AgentActivityState,
    previous: AgentActivityState | undefined,
  ): void {
    const stops = this.deps.stops();
    if (!stops) return;
    const turnEnded = isAgentTurnEndTransition({ previousState: previous, state });
    if (turnEnded && isAgentAccountPlatform(session.agent)) stops.noteTurnEnded(session.agent);
    const requestId = session.dispatchedRequestIds?.at(-1);
    if (requestId && this.turnsSeen.get(session.key)?.requestId !== requestId) {
      if (!this.turnsSeen.has(session.key) && this.turnsSeen.size >= MAX_TRACKED_SESSIONS) {
        const oldest = this.turnsSeen.keys().next().value;
        if (oldest !== undefined) this.turnsSeen.delete(oldest);
      }
      this.turnsSeen.set(session.key, { requestId, at: this.deps.now() });
    }
    if (state !== "idle") {
      this.candidates.delete(session.key);
      this.noticeCandidates.delete(session.key);
      return;
    }
    const seen = this.seenRequests.get(session.key);
    {
      if (seen === undefined && this.seenRequests.size >= MAX_TRACKED_SESSIONS) {
        const oldest = this.seenRequests.keys().next().value;
        if (oldest !== undefined) this.seenRequests.delete(oldest);
      }
      this.seenRequests.set(session.key, requestId ?? "");
    }
    // A first observation is a restart or an adopted session, not a turn ending
    // here. Nothing resends its stop; at most a resume is offered for it.
    if (previous === undefined && seen === undefined && requestId) {
      this.deps.noteStopped?.(session, { requestId, restored: true });
    }
    const newRequest = previous !== undefined && seen !== undefined && requestId !== seen;
    if (this.noticeCandidates.has(session.key)) this.reportNoticeOnlyStop(session);
    if (!continuesAfterUsageLimit(session)) {
      if ((turnEnded || newRequest) && this.noticeOnly(session)) this.reportNoticeOnlyStop(session);
      return;
    }
    if (requestId && (turnEnded || newRequest)) {
      if (!this.candidates.has(session.key) && this.candidates.size >= MAX_TRACKED_SESSIONS) {
        const oldest = this.candidates.keys().next().value;
        if (oldest !== undefined) this.candidates.delete(oldest);
      }
      this.candidates.set(session.key, {
        providerSessionId: session.providerSessionId,
        requestId,
        retryAt: 0,
        firstSeenAt: this.deps.now(),
      });
    }
    this.schedule(session);
  }

  /** Sweep-driven notice reads retry without holding the prompt queue; unknown is never a stop. */
  private reportNoticeOnlyStop(session: PersistedNativeAgentSession): void {
    const requestId = session.dispatchedRequestIds?.at(-1);
    const stops = this.deps.stops();
    if (!requestId || !stops?.noteUnresentStop || this.deps.isStopped()) return;
    let candidate = this.noticeCandidates.get(session.key);
    if (
      candidate &&
      (candidate.requestId !== requestId ||
        candidate.providerSessionId !== session.providerSessionId ||
        this.deps.now() - candidate.firstSeenAt >= USAGE_LIMIT_CANDIDATE_MAX_MS)
    ) {
      this.noticeCandidates.delete(session.key);
      return;
    }
    if (!candidate) {
      if (this.noticeCandidates.size >= MAX_TRACKED_SESSIONS) return;
      candidate = {
        requestId,
        providerSessionId: session.providerSessionId,
        firstSeenAt: this.deps.now(),
        retryAt: 0,
      };
      this.noticeCandidates.set(session.key, candidate);
    }
    if (candidate.retryAt > this.deps.now()) return;
    const retained = candidate;
    const key = `notice\0${session.key}\0${session.providerSessionId}\0${requestId}`;
    if (this.noticeTasks.has(key)) return;
    const task = this.deps
      .requestOutcome({
        environmentId: session.environmentId,
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
        requestId,
        expectedProviderSessionId: session.providerSessionId,
      })
      .then(async (outcome) => {
        if (this.noticeCandidates.get(session.key) !== retained) return;
        if (outcome.outcome === "pending") {
          retained.retryAt = this.deps.now() + RETRY_MS;
          return;
        }
        if (outcome.outcome !== "failed" || !usageLimitFailure(outcome)) {
          this.noticeCandidates.delete(session.key);
          return;
        }
        await stops.noteUnresentStop?.({
          platform: session.agent,
          environmentId: session.environmentId,
          requestId,
          error: outcome.error,
          ...(outcome.failureKind ? { failureKind: outcome.failureKind } : {}),
          session: sessionTabId(session),
        });
        this.noteStopped(session, requestId);
        if (this.noticeCandidates.get(session.key) === retained)
          this.noticeCandidates.delete(session.key);
      })
      .catch(() => {
        if (this.noticeCandidates.get(session.key) === retained)
          retained.retryAt = this.deps.now() + RETRY_MS;
        log.warn("usage-limit.notice-failed", { environmentId: session.environmentId });
      })
      .finally(() => {
        if (this.noticeTasks.get(key) === task) this.noticeTasks.delete(key);
      });
    this.noticeTasks.set(key, task);
  }

  private schedule(session: PersistedNativeAgentSession): void {
    const candidate = this.candidates.get(session.key);
    if (candidate && this.deps.now() - candidate.firstSeenAt >= USAGE_LIMIT_CANDIDATE_MAX_MS) {
      this.candidates.delete(session.key);
      this.noteStopped(session, candidate.requestId);
      return;
    }
    if (
      !candidate ||
      this.deps.isStopped() ||
      this.tasks.has(session.key) ||
      candidate.providerSessionId !== session.providerSessionId ||
      candidate.retryAt > this.deps.now()
    ) {
      return;
    }
    const task = this.pass(session, candidate)
      .then((result) => {
        if (this.candidates.get(session.key) !== candidate) return;
        if (result === "retry") {
          candidate.retryAt = this.deps.now() + RETRY_MS;
          return;
        }
        this.candidates.delete(session.key);
        if (result === "stopped") this.noteStopped(session, candidate.requestId);
      })
      .catch(() => {
        // A failed decision or send leaves the turn as it stopped: the user sees
        // the provider's own error, and an unknown send stays in the journal.
        if (this.candidates.get(session.key) === candidate) this.candidates.delete(session.key);
        log.warn("usage-limit.resend-failed", { environmentId: session.environmentId });
        // The reset can still continue it. A send that is parked holds that off.
        this.noteStopped(session, candidate.requestId);
      })
      .finally(() => {
        if (this.tasks.get(session.key) === task) this.tasks.delete(session.key);
      });
    this.tasks.set(session.key, task);
  }

  private async pass(
    session: PersistedNativeAgentSession,
    candidate: Candidate,
  ): Promise<"done" | "retry" | "stopped"> {
    const stops = this.deps.stops();
    const platform = session.agent;
    if (!stops || !isAgentAccountPlatform(platform) || this.deps.isStopped()) return "done";
    const automatic = await stops.automatic(platform);
    // With nothing to report to, a machine that is not switching has nothing to read.
    if (!automatic && !stops.noteUnresentStop) return "done";
    const { requestId } = candidate;
    const durable = await this.deps.storage.getNativeAgentSession(session.key);
    if (
      durable?.providerSessionId !== candidate.providerSessionId ||
      durable.dispatchedRequestIds?.at(-1) !== requestId
    ) {
      return "done";
    }
    // A resend runs in the mode its turn ran in. A prompt can state its own mode
    // without changing the session's controls, and a planning turn must not come
    // back as Build. A turn with no such record stays stopped rather than guess.
    const stoppedTurn = durable.lastDispatchedTurn;
    const resendable = automatic && stoppedTurn?.requestId === requestId;
    if (!resendable && !stops.noteUnresentStop) return "done";
    const environment = await this.deps.storage.getEnvironment(session.environmentId);
    if (!environment || environment.deletionRequestedAt) return "done";

    const outcome = await this.deps.requestOutcome({
      environmentId: session.environmentId,
      agent: session.agent,
      logicalSessionKey: session.logicalSessionKey,
      requestId,
      expectedProviderSessionId: candidate.providerSessionId,
    });
    if (outcome.outcome === "pending") {
      if (!resendable) {
        this.reportNoticeOnlyStop(session);
        return "done";
      }
      return "retry";
    }
    if (outcome.outcome !== "failed") return "done";

    const turnStartedAt = this.turnStarted(session.key, requestId);
    if (!resendable || !stoppedTurn) {
      await stops.noteUnresentStop?.({
        platform,
        environmentId: session.environmentId,
        requestId,
        error: outcome.error,
        ...(outcome.failureKind ? { failureKind: outcome.failureKind } : {}),
        ...turnStartedAt,
        session: sessionTabId(session),
      });
      return "stopped";
    }
    const verdict = await stops.handleLimitStop({
      platform,
      environmentId: session.environmentId,
      requestId,
      error: outcome.error,
      ...(outcome.failureKind ? { failureKind: outcome.failureKind } : {}),
      resends: usageLimitResendCount(requestId),
      ...turnStartedAt,
      session: sessionTabId(session),
    });
    if (verdict === "stop") return "stopped";
    if (verdict === "wait") return "retry";

    let disposition: "done" | "retry" = "done";
    await this.oneSendPerBridge(session, () =>
      this.deps.dispatchPrompt(
        {
          environmentId: session.environmentId,
          agent: session.agent,
          logicalSessionKey: session.logicalSessionKey,
          origin: session.origin,
          interactionPolicy: session.interactionPolicy,
          prompt: usageLimitResendPrompt(),
          requestId: usageLimitResendRequestId(requestId),
          ...(stoppedTurn.mode ? { mode: stoppedTurn.mode } : {}),
          ...continuedTurnFields(stoppedTurn),
        },
        // Inside the session's mutation fence, so a prompt or Stop the user sent
        // meanwhile has already landed in what these read.
        async (locked) => {
          if (
            this.deps.isStopped() ||
            locked.providerSessionId !== candidate.providerSessionId ||
            locked.dispatchedRequestIds?.at(-1) !== requestId ||
            locked.interruptedRequestIds?.includes(requestId)
          ) {
            return { dispatch: false };
          }
          if (locked.pendingDispatch || locked.pendingSteer) {
            disposition = "retry";
            return { dispatch: false };
          }
          const observed = this.deps.observedActivity(locked.key);
          if (
            observed?.providerSessionId === locked.providerSessionId &&
            observed.state !== "idle"
          ) {
            return { dispatch: false };
          }
          const queue = await this.deps.storage.getPromptQueue(
            `${locked.agent}\0${locked.logicalSessionKey}`,
          );
          if (queue && !queue.dispatchError && queue.inFlight) {
            disposition = "retry";
            return { dispatch: false };
          }
          return { dispatch: true };
        },
      ),
    );
    return disposition;
  }

  /**
   * The first send after a move replaces the bridge. Tabs stopped together would
   * otherwise send over the connection it just closed, and read as a failed send.
   */
  private async oneSendPerBridge<T>(
    session: PersistedNativeAgentSession,
    send: () => Promise<T>,
  ): Promise<T> {
    const key = `${session.agent}:${session.environmentId}`;
    const previous = this.bridgeSends.get(key) ?? Promise.resolve();
    const current = previous.then(send, send);
    this.bridgeSends.set(key, current);
    try {
      return await current;
    } finally {
      if (this.bridgeSends.get(key) === current) this.bridgeSends.delete(key);
    }
  }
}
