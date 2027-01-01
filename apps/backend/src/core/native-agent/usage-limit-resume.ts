/**
 * "Resume at reset": continues a native tab a usage limit stopped once that limit
 * resets, when the user asked for it or turned the automatic setting on.
 *
 * `NativeAgentUsageLimitResend` decides first, because moving to another account
 * continues the work now. A stop it leaves standing arrives here
 * (`noteStopped`), and what is known about it is written to the session record
 * (`usageLimitStop`): the reset and an offer, a pending resume, or why there is
 * neither. The record is the only durable state, so a restart loses nothing.
 *
 * At most once:
 * - the resume carries the resend's own request id (`usageLimitResendRequestId`),
 *   so an account switch and a reset can never both continue one turn, and they
 *   share one budget;
 * - storage journals that id before the provider sees it. A crash in between
 *   leaves a parked dispatch, and nothing here sends while one exists: the
 *   provider's own journal settles it, or the user does;
 * - any other request cancels the resume in the write that records it, and Stop
 *   cancels it too. Both are asked about again under the session's lease and
 *   once more just before the send.
 *
 * The account is read afresh just before sending. A limit that is still used up
 * moves the resume to its new reset; nothing is sent. The reading counts only for
 * the login it was taken on: under the lease, the bridge that would receive the
 * prompt has to run on that login, or the check starts again.
 */
import {
  MAX_USAGE_LIMIT_RESENDS,
  usageLimitResendCount,
  usageLimitResendPrompt,
  usageLimitResendRequestId,
} from "@orkestrator/protocol/agent-account-auto-switch";
import {
  isAgentAccountPlatform,
  type AgentAccountPlatform,
} from "@orkestrator/protocol/agent-accounts";
import { usageLimitFailure, type TurnFailureKind } from "@orkestrator/protocol/agent-usage-limits";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { NativeAgentDispatchOutcome } from "@orkestrator/protocol/native-agent";
import { continuedTurnFields } from "./plan-mode-guard.js";
import {
  currentUsageLimitStop,
  usageLimitResetIsAhead,
  usageLimitResumeDueAt,
  usageLimitResumeIsLate,
  withoutPendingResume,
  type UsageLimitResumeAction,
  type UsageLimitResumeWait,
  type UsageLimitStopReason,
  type UsageLimitStopRecord,
  type UsageLimitStopView,
} from "@orkestrator/protocol/usage-limit-resume";
import {
  isEnvironmentReadyForAgents,
  nativeAgentSessionStorageKey,
  type AgentActivityState,
  type DispatchNativeAgentPromptInput,
  type NativeAgentProjectionInput,
  type NativeAgentRuntimeProvider,
  type PersistedNativeAgentSession,
  type PromptDispatchPreparation,
  type StorageService,
} from "./service-shared.js";
import type { NextTurnLimitReading } from "../agent-accounts/index.js";
import { continuesAfterUsageLimit, type UsageLimitStops } from "./usage-limit-resend.js";

const log = createLogger("native-agent");

/** The timer never sleeps longer, so a suspended machine or a changed clock costs a minute. */
const MAX_TIMER_MS = 60_000;
/** Tabs of one provider stopped together resume this far apart. */
export const USAGE_LIMIT_RESUME_SPACING_MS = 20_000;
/** After a start, bridges and the network get this long before the first resume. */
const START_DELAY_MS = 10_000;
/** A resume held by something else in its session is looked at again after this. */
const HELD_RETRY_MS = 60_000;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Refused sends in a row before the user is asked instead. */
export const USAGE_LIMIT_RESUME_SEND_ATTEMPTS = 5;
/** How long a stop with no usable reading keeps being read. */
export const USAGE_LIMIT_RESET_READ_MS = 10 * 60_000;
const RESET_READ_RETRY_MS = 60_000;
const OUTCOME_RETRY_MS = 15_000;
/** A stop found after a restart is only offered while it is this recent. */
const RESTORED_STOP_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_TRACKED = 1_024;

export interface NativeAgentUsageLimitResumesHost {
  storage: Pick<
    StorageService,
    | "getEnvironment"
    | "getNativeAgentSession"
    | "getPromptQueue"
    | "readNativeAgentSessionsSnapshot"
    | "updateNativeAgentUsageLimitStop"
  >;
  stops(): Pick<UsageLimitStops, "stoppedTurnLimit" | "nextTurnLimit" | "sendingLogin"> | undefined;
  /** The global setting: set a resume without waiting for a click. */
  automatic(): Promise<boolean>;
  now(): number;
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
  dispatch(
    input: DispatchNativeAgentPromptInput,
    prepare: (
      session: PersistedNativeAgentSession,
      provider: NativeAgentRuntimeProvider,
    ) => Promise<PromptDispatchPreparation>,
  ): Promise<NativeAgentDispatchOutcome>;
}

/** A stop whose reset is still being worked out. */
interface OpenStop {
  requestId: string;
  turnStartedAt?: string;
  /** Found in the record after a restart: offered, never set without a click. */
  restored: boolean;
  since: number;
  nextAt: number;
}

/** A pending resume. The record decides; this only says when to look next. */
interface PendingResume {
  requestId: string;
  automatic: boolean;
  nextAt: number;
  /** The machine moved to another account: look before the reset. */
  early: boolean;
  failures: number;
  sendFailures: number;
}

export class NativeAgentUsageLimitResumes {
  private readonly open = new Map<string, OpenStop>();
  private readonly pending = new Map<string, PendingResume>();
  private readonly tasks = new Map<string, Promise<void>>();
  private readonly background = new Set<Promise<void>>();
  /** Sessions whose resume the user is cancelling, checked just before a send. */
  private readonly withdrawn = new Map<string, number>();
  /** The earliest the provider's next resume may be checked and sent. */
  private readonly nextSlot = new Map<AgentAccountPlatform, number>();
  /** Providers whose usage is being checked for a resume, or whose resume is being sent. */
  private readonly admitting = new Set<AgentAccountPlatform>();
  /** When the durable resumes are read again, after a read of them failed. */
  private loadAt: number | undefined;
  private loadFailures = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly host: NativeAgentUsageLimitResumesHost) {}

  /** Load what an earlier process left pending, then keep looking. Never rejects. */
  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    await this.load();
    this.arm();
  }

  /** A read that fails is tried again from the timer: tabs still show these resumes as set. */
  private async load(): Promise<void> {
    this.loadAt = undefined;
    let sessions: readonly PersistedNativeAgentSession[];
    try {
      sessions = await this.host.storage.readNativeAgentSessionsSnapshot();
    } catch (error) {
      this.loadAt = this.host.now() + this.backoff(this.loadFailures++);
      log.warn("usage-limit.resume-load-failed", {
        error: formatLogError(error, { message: false }),
      });
      return;
    }
    if (this.stopped) return;
    const now = this.host.now();
    for (const session of sessions) {
      const stop = currentUsageLimitStop(session);
      if (stop?.state === "scheduled" && !this.pending.has(session.key)) {
        this.watch(
          session.key,
          stop,
          usageLimitResumeIsLate(stop, now) ? now : now + START_DELAY_MS,
        );
      } else if (stop?.reason === "usage-unreadable") {
        this.reopen(session, stop, now);
      }
    }
  }

  /** The earlier process was still reading this stop's usage: finish the time it had. */
  private reopen(
    session: PersistedNativeAgentSession,
    stop: UsageLimitStopRecord,
    now: number,
  ): void {
    const since = Date.parse(stop.stoppedAt);
    if (
      now - since >= USAGE_LIMIT_RESET_READ_MS ||
      !continuesAfterUsageLimit(session) ||
      this.open.has(session.key) ||
      this.open.size >= MAX_TRACKED
    ) {
      return;
    }
    this.open.set(session.key, {
      requestId: stop.requestId,
      restored: true,
      since,
      nextAt: now + START_DELAY_MS,
    });
  }

  /** Nothing is read or sent after this. Pending resumes stay on their records. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.open.clear();
    this.pending.clear();
  }

  pendingTasks(): Promise<void>[] {
    return [...this.tasks.values(), ...this.background];
  }

  /**
   * A turn ended and nothing resent it. Whether a usage limit was the reason is
   * checked here, so a caller only has to say that it is finished with the turn.
   */
  noteStopped(
    session: PersistedNativeAgentSession,
    input: { requestId: string; turnStartedAt?: string; restored?: boolean },
  ): void {
    if (this.stopped || !continuesAfterUsageLimit(session)) return;
    if (this.open.get(session.key)?.requestId === input.requestId) return;
    if (input.restored && !this.restoredStop(session, input.requestId)) return;
    if (!this.open.has(session.key) && this.open.size >= MAX_TRACKED) return;
    const now = this.host.now();
    this.open.set(session.key, {
      requestId: input.requestId,
      restored: input.restored === true,
      since: now,
      nextAt: now,
      ...(input.turnStartedAt ? { turnStartedAt: input.turnStartedAt } : {}),
    });
    this.runDue();
  }

  /** Whether the record itself says a recent usage limit ended this turn. */
  private restoredStop(session: PersistedNativeAgentSession, requestId: string): boolean {
    if (currentUsageLimitStop(session)) return false;
    const outcome = session.turnOutcomes?.find((entry) => entry.requestId === requestId);
    return (
      outcome?.outcome === "failed" &&
      usageLimitFailure(outcome) !== null &&
      this.host.now() - Date.parse(outcome.observedAt) < RESTORED_STOP_MAX_AGE_MS
    );
  }

  /** The user's choice on a stopped turn. Answers the stop as it now stands. */
  async act(
    input: NativeAgentProjectionInput & { requestId: string; action: UsageLimitResumeAction },
  ): Promise<UsageLimitStopView | null> {
    const key = nativeAgentSessionStorageKey(
      input.environmentId,
      input.agent,
      input.logicalSessionKey,
    );
    if (input.action === "cancel") {
      await this.cancel(key, input.requestId);
    } else {
      const wantsNow = input.action === "now";
      const next = await this.host.storage.updateNativeAgentUsageLimitStop(
        key,
        input.requestId,
        (stop, session) => {
          if (!stop || stop.state === "scheduled") return null;
          if (stop.state === "unavailable") {
            throw new Error("This turn cannot be resumed. Send a message to continue.");
          }
          if (session.pendingDispatch || session.pendingSteer || session.waitingSteers?.length) {
            throw new Error("A message to this tab is still being confirmed.");
          }
          const now = this.host.now();
          const ahead = usageLimitResetIsAhead(stop, now);
          if (wantsNow && ahead) throw new Error("The usage limit has not reset yet.");
          if (!wantsNow && !ahead) {
            throw new Error("That reset has already passed, so it cannot be set.");
          }
          return {
            ...withoutPendingResume(stop),
            state: "scheduled",
            setAt: new Date(now).toISOString(),
          };
        },
      );
      if (next) {
        this.open.delete(key);
        this.watch(key, next, this.host.now());
        this.runDue();
      }
    }
    const session = await this.host.storage.getNativeAgentSession(key);
    const stop = session && currentUsageLimitStop(session);
    if (!stop || stop.requestId !== input.requestId) return null;
    const { providerSessionId: _providerSessionId, ...view } = stop;
    return view;
  }

  /**
   * Stop was pressed. The mark is synchronous, so a send that has not left yet is
   * withdrawn even while it holds the session's lease.
   */
  async userStop(key: string): Promise<void> {
    await this.cancel(key);
  }

  private async cancel(key: string, requestId?: string): Promise<void> {
    this.withdrawn.set(key, (this.withdrawn.get(key) ?? 0) + 1);
    try {
      const session = await this.host.storage.getNativeAgentSession(key);
      const stop = session && currentUsageLimitStop(session);
      if (stop?.state !== "scheduled" || (requestId && stop.requestId !== requestId)) return;
      await this.host.storage.updateNativeAgentUsageLimitStop(key, stop.requestId, (current) =>
        current?.state === "scheduled" ? withoutPendingResume(current) : null,
      );
      this.pending.delete(key);
    } finally {
      const left = (this.withdrawn.get(key) ?? 1) - 1;
      if (left > 0) this.withdrawn.set(key, left);
      else this.withdrawn.delete(key);
    }
  }

  /** A parked send the user gave up on must not be sent again by the timer. */
  async dispatchDiscarded(key: string, requestId: string): Promise<void> {
    const session = await this.host.storage.getNativeAgentSession(key);
    const stop = session && currentUsageLimitStop(session);
    if (stop && usageLimitResendRequestId(stop.requestId) === requestId) await this.cancel(key);
  }

  /**
   * The machine moved to another account by itself. A pending resume may continue
   * there now, which is what the user is waiting for, so each is looked at once.
   */
  accountMoved(platform: AgentAccountPlatform): void {
    if (this.stopped || this.pending.size === 0) return;
    const now = this.host.now();
    this.track(
      (async () => {
        for (const [key, entry] of Array.from(this.pending)) {
          const session = await this.host.storage.getNativeAgentSession(key);
          if (session?.agent !== platform || this.pending.get(key) !== entry) continue;
          entry.early = true;
          entry.nextAt = Math.min(entry.nextAt, now);
        }
        this.runDue();
      })(),
    );
  }

  private track(work: Promise<void>): void {
    const task = work
      .catch((error: unknown) => {
        log.warn("usage-limit.resume-check-failed", {
          error: formatLogError(error, { message: false }),
        });
      })
      .finally(() => this.background.delete(task));
    this.background.add(task);
  }

  private watch(key: string, stop: UsageLimitStopRecord, notBefore: number): void {
    this.pending.set(key, {
      requestId: stop.requestId,
      automatic: stop.automatic === true,
      nextAt: Math.max(usageLimitResumeDueAt(stop), notBefore),
      early: false,
      failures: 0,
      sendFailures: 0,
    });
    this.arm();
  }

  /** One timer for everything, and none while there is nothing to wait for. */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.started || this.stopped) return;
    let next = this.loadAt ?? Number.POSITIVE_INFINITY;
    for (const [key, entry] of [...this.open, ...this.pending]) {
      if (!this.tasks.has(key)) next = Math.min(next, entry.nextAt);
    }
    if (next === Number.POSITIVE_INFINITY) return;
    const wait = Math.min(Math.max(next - this.host.now(), 250), MAX_TIMER_MS);
    this.timer = setTimeout(() => this.runDue(), wait);
    this.timer.unref?.();
  }

  /** Look at everything that is due. The timer calls it; so does anything that changes what is. */
  runDue(): void {
    if (this.stopped) return;
    const now = this.host.now();
    if (this.loadAt !== undefined && this.loadAt <= now) {
      this.track(this.load().then(() => this.arm()));
    }
    if (Array.from(this.pending.values()).some((entry) => entry.automatic)) {
      this.track(this.dropAutomaticWhenOff());
    }
    const due = (entries: Iterable<[string, OpenStop | PendingResume]>) =>
      Array.from(entries)
        .filter(([key, entry]) => entry.nextAt <= now && !this.tasks.has(key))
        .sort(([, left], [, right]) => left.nextAt - right.nextAt);
    for (const [key, entry] of due(this.open)) {
      this.run(key, () => this.settleStop(key, entry as OpenStop), entry);
    }
    for (const [key, entry] of due(this.pending)) {
      if (this.tasks.has(key)) continue;
      this.run(key, () => this.attempt(key, entry as PendingResume), entry);
    }
    this.arm();
  }

  private run(key: string, work: () => Promise<void>, entry: { nextAt: number }): void {
    const task = work()
      .catch((error: unknown) => {
        // Storage or an account read failed; nothing was sent that is not journaled.
        entry.nextAt = this.host.now() + HELD_RETRY_MS;
        log.warn("usage-limit.resume-failed", { error: formatLogError(error, { message: false }) });
      })
      .finally(() => {
        this.tasks.delete(key);
        this.arm();
      });
    this.tasks.set(key, task);
  }

  /**
   * Turning the setting off drops what it set. What the user set stays. This only
   * keeps the tabs current: a send asks for the setting itself (`settingOn`).
   */
  private async dropAutomaticWhenOff(): Promise<void> {
    if (await this.host.automatic()) return;
    for (const [key, entry] of Array.from(this.pending)) {
      if (entry.automatic && this.pending.get(key) === entry) {
        await this.cancel(key, entry.requestId);
      }
    }
  }

  /** The automatic setting now; undefined when it cannot be read, which allows no send. */
  private async settingOn(): Promise<boolean | undefined> {
    try {
      return await this.host.automatic();
    } catch (error) {
      log.warn("usage-limit.resume-check-failed", {
        error: formatLogError(error, { message: false }),
      });
      return undefined;
    }
  }

  // --- What a stop allows ---------------------------------------------------

  private async settleStop(key: string, entry: OpenStop): Promise<void> {
    const finish = () => {
      if (this.open.get(key) === entry) this.open.delete(key);
    };
    const session = await this.host.storage.getNativeAgentSession(key);
    const recorded = session && currentUsageLimitStop(session);
    if (
      !session ||
      session.dispatchedRequestIds?.at(-1) !== entry.requestId ||
      (recorded && recorded.reason !== "usage-unreadable")
    ) {
      return finish();
    }
    const environment = await this.host.storage.getEnvironment(session.environmentId);
    if (!environment || environment.deletionRequestedAt) return finish();
    const platform = session.agent;
    if (!isAgentAccountPlatform(platform)) return finish();
    if (!entry.restored && !recorded) {
      const outcome = await this.host.requestOutcome({
        environmentId: session.environmentId,
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
        requestId: entry.requestId,
        expectedProviderSessionId: session.providerSessionId,
      });
      if (
        outcome.outcome === "pending" &&
        this.host.now() - entry.since < USAGE_LIMIT_RESET_READ_MS
      ) {
        entry.nextAt = this.host.now() + OUTCOME_RETRY_MS;
        return;
      }
      if (outcome.outcome !== "failed" || !usageLimitFailure(outcome)) return finish();
    }
    if (usageLimitResendCount(entry.requestId) >= MAX_USAGE_LIMIT_RESENDS) {
      await this.record(key, session, entry, { state: "unavailable", reason: "resend-limit" });
      return finish();
    }
    // A turn with no record of its mode is never continued: a planning turn must
    // not come back as Build.
    if (session.lastDispatchedTurn?.requestId !== entry.requestId) return finish();
    const limit = (await this.host.stops()?.stoppedTurnLimit?.({
      platform,
      environmentId: session.environmentId,
      ...(entry.turnStartedAt ? { turnStartedAt: entry.turnStartedAt } : {}),
    })) ?? { status: "unreadable" as const };
    if (limit.status === "unreadable") {
      if (!entry.restored && !recorded) {
        await this.record(key, session, entry, {
          state: "unavailable",
          reason: "usage-unreadable",
        });
      }
      if (this.host.now() - entry.since >= USAGE_LIMIT_RESET_READ_MS) return finish();
      entry.nextAt = this.host.now() + RESET_READ_RETRY_MS;
      return;
    }
    if (limit.status !== "limited" || limit.resetsAt === undefined) {
      const reason: UsageLimitStopReason =
        limit.status === "own-login"
          ? "own-login"
          : limit.status === "limited"
            ? "no-reset-time"
            : "other-limit";
      // After a restart, room means the limit has reset or the account changed
      // since. Nothing useful can be said about a stop that old.
      if (!entry.restored) await this.record(key, session, entry, { state: "unavailable", reason });
      return finish();
    }
    const resetsAt = new Date(limit.resetsAt).toISOString();
    const automatic = !entry.restored && (await this.host.automatic());
    const saved = await this.record(
      key,
      session,
      entry,
      automatic
        ? {
            state: "scheduled",
            resetsAt,
            setAt: new Date(this.host.now()).toISOString(),
            automatic: true,
          }
        : { state: "available", resetsAt },
    );
    finish();
    if (saved?.state === "scheduled") this.watch(key, saved, 0);
  }

  private record(
    key: string,
    session: PersistedNativeAgentSession,
    entry: OpenStop,
    stop: Pick<UsageLimitStopRecord, "state" | "resetsAt" | "reason" | "setAt" | "automatic">,
  ): Promise<UsageLimitStopRecord | null> {
    return this.host.storage.updateNativeAgentUsageLimitStop(
      key,
      entry.requestId,
      (current, now) =>
        now.providerSessionId !== session.providerSessionId ||
        (current && current.reason !== "usage-unreadable")
          ? null
          : {
              requestId: entry.requestId,
              providerSessionId: session.providerSessionId,
              stoppedAt: current?.stoppedAt ?? new Date(entry.since).toISOString(),
              ...stop,
            },
    );
  }

  // --- Sending ----------------------------------------------------------------

  private async attempt(key: string, entry: PendingResume): Promise<void> {
    const session = await this.host.storage.getNativeAgentSession(key);
    const stop = session && currentUsageLimitStop(session);
    if (!session || stop?.state !== "scheduled" || stop.requestId !== entry.requestId) {
      this.forget(key, entry);
      return;
    }
    const now = this.host.now();
    const later = (at: number) => {
      entry.nextAt = Math.max(at, this.host.now());
    };
    const early = entry.early;
    if (!early && now < usageLimitResumeDueAt(stop)) return later(usageLimitResumeDueAt(stop));
    // A parked send holds the conversation, this resume's own included. It is
    // settled against the provider's journal or by the user, never by sending.
    if (session.pendingDispatch || session.pendingSteer) return later(now + HELD_RETRY_MS);
    if (usageLimitResumeIsLate(stop, now)) {
      await this.finish(key, entry, stop, "ask", "late");
      return;
    }
    const environment = await this.host.storage.getEnvironment(session.environmentId);
    if (!environment || environment.deletionRequestedAt) {
      this.forget(key, entry);
      return;
    }
    if (!isEnvironmentReadyForAgents(environment)) {
      entry.early = false;
      if (!early) await this.wait(key, stop, "environment");
      return later(now + HELD_RETRY_MS);
    }
    // A steer that proves unread goes back to the queue and is sent before any resume.
    if (this.busy(session) || session.waitingSteers?.length) return later(now + HELD_RETRY_MS);
    const platform = session.agent;
    if (!isAgentAccountPlatform(platform)) {
      this.forget(key, entry);
      return;
    }
    if (stop.automatic) {
      const on = await this.settingOn();
      if (on === false) return this.cancel(key, entry.requestId);
      if (on === undefined) return later(this.host.now() + HELD_RETRY_MS);
    }
    // One at a time per provider, from the usage check to the end of the send, so
    // checks that take different times cannot end in two sends together.
    const slot = this.nextSlot.get(platform) ?? 0;
    if (this.host.now() < slot) return later(slot);
    if (this.admitting.has(platform)) {
      return later(this.host.now() + USAGE_LIMIT_RESUME_SPACING_MS);
    }
    this.admitting.add(platform);
    this.takeSlot(platform);
    try {
      await this.checkAndSend(key, entry, session, stop, platform, later);
    } finally {
      this.admitting.delete(platform);
    }
  }

  private takeSlot(platform: AgentAccountPlatform): void {
    this.nextSlot.set(platform, this.host.now() + USAGE_LIMIT_RESUME_SPACING_MS);
  }

  /** The account's room, read now, and then the send it allows. */
  private async checkAndSend(
    key: string,
    entry: PendingResume,
    session: PersistedNativeAgentSession,
    stop: UsageLimitStopRecord,
    platform: AgentAccountPlatform,
    later: (at: number) => void,
  ): Promise<void> {
    const { early } = entry;
    const limit: NextTurnLimitReading = (await this.host
      .stops()
      ?.nextTurnLimit?.(platform, session.environmentId)) ?? { status: "unreadable" };
    const now = this.host.now();
    if (limit.status !== "room") {
      // Before the reset, anything but room leaves the resume as it was set.
      entry.early = false;
      if (early && usageLimitResumeDueAt(stop) > now) return later(usageLimitResumeDueAt(stop));
      if (limit.status === "would-pay" || limit.status === "own-login") {
        await this.finish(key, entry, stop, "unavailable", limit.status);
        return;
      }
      if (limit.status === "limited" && limit.resetsAt !== undefined) {
        entry.failures = 0;
        const resetsAt = new Date(limit.resetsAt).toISOString();
        await this.update(key, stop, (current) => {
          const { waitingFor: _waitingFor, ...rest } = current;
          return { ...rest, resetsAt, waitingFor: "still-limited" };
        });
        return later(usageLimitResumeDueAt({ resetsAt }));
      }
      await this.wait(key, stop, limit.status === "limited" ? "still-limited" : "usage-unreadable");
      return later(now + this.backoff(entry.failures++));
    }
    entry.failures = 0;
    await this.send(key, entry, session, stop, platform, limit.login);
  }

  private busy(session: PersistedNativeAgentSession): boolean {
    const observed = this.host.observedActivity(session.key);
    return observed?.providerSessionId === session.providerSessionId && observed.state !== "idle";
  }

  private backoff(failures: number): number {
    return Math.min(RETRY_BASE_MS * 2 ** Math.min(failures, 8), RETRY_MAX_MS);
  }

  private async send(
    key: string,
    entry: PendingResume,
    session: PersistedNativeAgentSession,
    stop: UsageLimitStopRecord,
    platform: AgentAccountPlatform,
    /** The login whose room was just read. Absent in narrow doubles. */
    login: string | undefined,
  ): Promise<void> {
    const requestId = usageLimitResendRequestId(stop.requestId);
    const turn = session.lastDispatchedTurn;
    if (turn?.requestId !== stop.requestId) {
      await this.finish(key, entry, stop, "ask", "not-sent");
      return;
    }
    const allowed = () => !this.stopped && !this.withdrawn.has(key);
    let loginChanged = false;
    const outcome = await this.host.dispatch(
      {
        environmentId: session.environmentId,
        agent: session.agent,
        logicalSessionKey: session.logicalSessionKey,
        origin: session.origin,
        interactionPolicy: session.interactionPolicy,
        prompt: usageLimitResendPrompt("reset"),
        allowProviderCommands: false,
        requestId,
        requireProviderSessionId: stop.providerSessionId,
        ...(turn.mode ? { mode: turn.mode } : {}),
        ...continuedTurnFields(turn),
      },
      // Under the session's lease: a message or Stop that got here first is
      // already in what this reads.
      async (locked) => {
        const current = currentUsageLimitStop(locked);
        if (
          !allowed() ||
          current?.state !== "scheduled" ||
          current.requestId !== stop.requestId ||
          locked.pendingDispatch ||
          locked.pendingSteer ||
          locked.waitingSteers?.length ||
          this.busy(locked)
        ) {
          return { dispatch: false };
        }
        const queue = await this.host.storage.getPromptQueue(
          `${locked.agent}\0${locked.logicalSessionKey}`,
        );
        if (queue && !queue.dispatchError && queue.inFlight) return { dispatch: false };
        // Asked again here because the usage read and a bridge start took time.
        if (current.automatic && (await this.settingOn()) !== true) return { dispatch: false };
        if (login !== undefined) {
          const sending = await this.sendingLogin(platform, locked.environmentId);
          loginChanged = sending !== login;
          if (loginChanged) return { dispatch: false };
        }
        return {
          dispatch: true,
          stillEligible: () => {
            if (!allowed()) return false;
            // The provider gets it now, so the next tab's wait counts from here.
            this.takeSlot(platform);
            return true;
          },
        };
      },
    );
    // A withdrawn preparation also reads as accepted, so the journal decides.
    const after = await this.host.storage.getNativeAgentSession(key);
    if (after?.dispatchedRequestIds?.includes(requestId)) {
      log.info("usage-limit.resumed", {
        provider: session.agent,
        environmentId: session.environmentId,
        automatic: stop.automatic === true,
      });
      this.forget(key, entry);
      return;
    }
    if (outcome.outcome === "rejected" && outcome.requestIdRetired) {
      await this.finish(key, entry, stop, "unavailable", "send-unknown");
      return;
    }
    // Parked, withdrawn or held: the next look reads what the record says.
    if (outcome.outcome !== "rejected") {
      // The room that was read belongs to another login: read the new one's.
      entry.nextAt = this.host.now() + (loginChanged ? 0 : HELD_RETRY_MS);
      return;
    }
    log.warn("usage-limit.resume-refused", {
      provider: session.agent,
      environmentId: session.environmentId,
      attempt: entry.sendFailures + 1,
    });
    // Before the reset this was only a chance to continue sooner. It costs none of
    // the attempts, and the reset that was set still stands.
    if (entry.early) {
      entry.early = false;
      if (usageLimitResumeDueAt(stop) > this.host.now()) {
        entry.nextAt = usageLimitResumeDueAt(stop);
        return;
      }
    }
    if (++entry.sendFailures >= USAGE_LIMIT_RESUME_SEND_ATTEMPTS) {
      await this.finish(key, entry, stop, "ask", "not-sent");
      return;
    }
    entry.nextAt = this.host.now() + this.backoff(entry.sendFailures - 1);
  }

  /** The login the bridge that takes this prompt runs on; undefined when it cannot be told. */
  private async sendingLogin(
    platform: AgentAccountPlatform,
    environmentId: string,
  ): Promise<string | undefined> {
    try {
      return await this.host.stops()?.sendingLogin?.(platform, environmentId);
    } catch (error) {
      log.warn("usage-limit.resume-check-failed", {
        error: formatLogError(error, { message: false }),
      });
      return undefined;
    }
  }

  private forget(key: string, entry: PendingResume): void {
    if (this.pending.get(key) === entry) this.pending.delete(key);
  }

  private update(
    key: string,
    stop: UsageLimitStopRecord,
    change: (current: UsageLimitStopRecord) => UsageLimitStopRecord,
  ): Promise<UsageLimitStopRecord | null> {
    return this.host.storage.updateNativeAgentUsageLimitStop(key, stop.requestId, (current) =>
      current?.state === "scheduled" ? change(current) : null,
    );
  }

  private async wait(
    key: string,
    stop: UsageLimitStopRecord,
    waitingFor: UsageLimitResumeWait,
  ): Promise<void> {
    if (stop.waitingFor === waitingFor) return;
    await this.update(key, stop, (current) => ({ ...current, waitingFor }));
  }

  /** The resume is over without a send; the tab says why. */
  private async finish(
    key: string,
    entry: PendingResume,
    stop: UsageLimitStopRecord,
    state: "ask" | "unavailable",
    reason: UsageLimitStopReason,
  ): Promise<void> {
    await this.update(key, stop, (current) => ({
      ...withoutPendingResume(current),
      state,
      reason,
    }));
    this.forget(key, entry);
  }
}
