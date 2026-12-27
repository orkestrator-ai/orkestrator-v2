import { randomBytes } from "node:crypto";
import {
  BUILD_PIPELINE_AGENTS,
  type BuildPipelineAgent,
} from "@orkestrator/protocol/build-pipeline";
import {
  DEFAULT_NATIVE_AGENT_LIVE_WINDOW,
  NATIVE_AGENT_LIVE_UPDATE_VERSION,
  type NativeAgentLiveUpdate,
  type NativeAgentPendingUpdate,
  type NativeAgentSessionStateUpdate,
  type NativeAgentTranscriptDelta,
} from "@orkestrator/protocol/native-agent";
import type { NativeAgentLeanTranscriptDelta } from "@orkestrator/protocol/native-agent-lean-update";
import { NATIVE_AGENT_TRANSCRIPT_PATCH_VERSION } from "@orkestrator/protocol/native-agent-transcript-patch";
import {
  NATIVE_AGENT_ACTIVITY_EVENT,
  NATIVE_QUIET_BACKOFF_CONTENT_REVISION_PLATFORMS,
  NATIVE_QUIET_BACKOFF_QUALIFIED_PLATFORMS,
  parseNativeAgentActivityAnnouncement,
} from "@orkestrator/protocol/native-agent-observation";
import {
  NATIVE_SESSION_PUSH_TOPIC,
  PUSH_KEY_THROTTLE_MS,
  PUSH_LIMITS,
  formatNativeSessionPushKey,
  parseNativeSessionPushKey,
  pushUtf8Bytes,
  type NativeSessionPushKey,
  type NativeSessionPushPart,
  type PushChangeData,
  type PushInlineTranscript,
  type PushStamp,
  type PushViewTokens,
} from "@orkestrator/protocol/push-events";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { PushHubTimers, PushResolveAnswer, PushTopicProvider } from "./push-hub.js";

const log = createLogger("push");

export { NATIVE_SESSION_PUSH_TOPIC };

/**
 * Observation cadence of one subscribed session. These are the cadences each
 * viewer polled at before push (recurring-work C01), now paid once per
 * session on the backend however many viewers there are, and never on the
 * wire unless something moved.
 */
export const NATIVE_SESSION_OBSERVE_RESPONSIVE_MS = 500;
export const NATIVE_SESSION_OBSERVE_IDLE_MS = 1_500;
/** The idle ladder a qualified provider backs off through (as the view's quiet backoff). */
export const NATIVE_SESSION_OBSERVE_QUIET_LADDER_MS: readonly number[] = [
  3_000, 5_000, 10_000, 15_000,
];
/** A part answered `pending` (the combined read's deadline passed): look again soon. */
export const NATIVE_SESSION_OBSERVE_PENDING_MS = 250;
/** After a failed read. */
export const NATIVE_SESSION_OBSERVE_ERROR_MS = 2_000;

/**
 * The backstop read of a session whose bridge announces its changes: the
 * observer reads on the bridge's hints and otherwise only this often
 * (push-events.md, design D7). Also reconciles a hint that was lost.
 */
export const NATIVE_SESSION_BRIDGE_BACKSTOP_MS = 30_000;
/**
 * The shortest gap between two reads a bridge hint may cause. It is the
 * hub's per-key throttle ({@link PUSH_KEY_THROTTLE_MS}), so a streaming turn
 * (a hint per delta) is read once per frame it may send: about six reads a
 * second at 150 ms, each two bridge requests where a poll used to be five.
 */
export const NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS = PUSH_KEY_THROTTLE_MS;

/**
 * How a session's bridge may wake its observer (push-events.md, design D7):
 * `revisions`: the observe stream is live and announces every change of the
 * state and transcript reads, so a running or idle session is read on its
 * hints plus the backstop; `hints`: a live stream without revisions (an older
 * Claude or Codex bridge), which qualifies only a quiet idle session; `none`:
 * the cadence.
 */
export type NativeSessionBridgeWake = "revisions" | "hints" | "none";

const RESPONSIVE_PHASES = new Set(["running", "blocked", "cancelling", "recovering"]);

export interface NativeSessionLiveRead {
  environmentId: string;
  agent: string;
  logicalSessionKey: string;
  transcriptToken?: string;
  stateToken?: string;
  /**
   * Read only these parts: every wake since the last read was a bridge hint
   * naming them (efficiency report T-4). Absent: read both.
   */
  parts?: readonly BridgeHintPart[];
  /** A subscriber takes transcript deltas in its frames: answer one, with patches. */
  delta?: boolean;
}

/** A part a revision-carrying bridge hint names as moved. */
export type BridgeHintPart = "state" | "transcript";

export interface NativeSessionPushTopicOptions {
  /** The same combined read the live view sends, with the observer's own tokens. */
  readLiveUpdate(input: NativeSessionLiveRead): Promise<NativeAgentLiveUpdate>;
  /** Whether the session exists: the same lookup `get_native_agent_session` uses. */
  sessionExists(key: NativeSessionPushKey): Promise<boolean>;
  /**
   * Announce a key's change to its subscribers, with the tokens of the views
   * that moved and their deltas when small enough to travel in the frame
   * (design D4).
   */
  publish(
    key: string,
    stamp: PushStamp,
    parts: readonly NativeSessionPushPart[],
    data?: PushChangeData,
  ): void;
  /** Whether a subscriber of the key takes data from its frames. */
  wantsInline?(key: string): boolean;
  /** A delta without what its base already says; `undefined` when the base is unknown. */
  leanDelta?(delta: NativeAgentTranscriptDelta): NativeAgentLeanTranscriptDelta | undefined;
  /**
   * The state fields a snapshot changed from the view the read named;
   * `undefined` when that view is unknown or the change is not smaller.
   */
  leanState?(snapshot: NativeAgentSessionStateUpdate): Record<string, unknown> | undefined;
  /**
   * Something outside the observer says the session moved. Shared settled
   * reads of it must not answer the next read.
   */
  onWake?(key: NativeSessionPushKey): void;
  /**
   * A bridge hint woke the observer. Its next read must start fresh provider
   * work, but the settled answer it last announced stays shared with the
   * viewers reading after that frame.
   */
  onBridgeWake?(key: NativeSessionPushKey): void;
  /** See {@link NativeSessionBridgeWake}; `true` reads as `hints`. */
  canWakeFromBridge?(key: NativeSessionPushKey): NativeSessionBridgeWake | boolean;
  /** The session is observed from now until the returned stop is called. */
  observeSession?(key: NativeSessionPushKey): () => void;
  timers?: PushHubTimers;
  /** Clock for the bridge wake floor; a manual clock's `now` in tests. */
  now?: () => number;
}

/** The answer for a part a narrowed read skipped: kept apart from a real `pending`. */
const SKIPPED: NativeAgentPendingUpdate = {
  viewVersion: NATIVE_AGENT_LIVE_UPDATE_VERSION,
  status: "pending",
};

type PartStatus = "ok" | "missing" | "unavailable" | "pending" | "unknown";

interface Observer {
  key: string;
  parsed: NativeSessionPushKey;
  generation: string;
  revision: number;
  transcriptToken: string | undefined;
  stateToken: string | undefined;
  transcriptStatus: PartStatus;
  stateStatus: PartStatus;
  phase: string | undefined;
  quietObservation: boolean;
  /** An unconfirmed dispatch is settling (`recoverable-dispatch.ts`). */
  dispatchReconciling: boolean;
  bridgeBackoff: boolean;
  providerSessionId?: string;
  quietIndex: number;
  timer: unknown;
  reading: boolean;
  wakeAgain: boolean;
  /** A bridge hint arrived during a read: read again, but not before the floor. */
  bridgeWakeAgain: boolean;
  bridgeWakeCandidate?: string;
  bridgeWakeCandidatesOverflow?: boolean;
  /** When the last read started, for the bridge wake floor. */
  lastReadAt: number;
  /** When the scheduled read is due. */
  dueAt: number;
  /**
   * What the next read owes: `all`, or only the parts bridge hints named
   * when nothing else has woken or scheduled the observer since the last
   * read began (efficiency report T-4).
   */
  owed: "all" | Set<BridgeHintPart>;
  /** The scheduled read was made due by a bridge hint, not the cadence. */
  hintRead: boolean;
  /** When the last read of both parts started; the backstop covers each part. */
  lastFullReadAt: number;
  stopped: boolean;
  stopObserving: (() => void) | null;
  /** A connection subscribes to the key (the hub retained it). */
  hubRetained: boolean;
  /** In-process holders (another topic watching this session), each told of every change. */
  listeners: Set<NativeSessionChangeListener>;
}

/** Told the parts that moved each time an observed session's revision moves. */
export type NativeSessionChangeListener = (parts: readonly NativeSessionPushPart[]) => void;

export interface NativeSessionPushTopicMetrics {
  observers: number;
  reads: number;
  readFailures: number;
  changes: number;
  wakes: number;
  /** Bridge hints that woke an observer reading on hints (push-events.md, design D7). */
  bridgeWakes: number;
  /** Observers currently reading on bridge hints plus the backstop. */
  bridgeObservers: number;
  /** Reads that covered only the parts a bridge hint named (efficiency report T-4). */
  narrowedReads: number;
  /** View changes published with their delta, and ones too large for a frame. */
  inlineDeltas: number;
  inlineOversize: number;
}

const defaultTimers: PushHubTimers = {
  setTimeout: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The `native-session` topic (design D4, D7 and D9 step 3).
 *
 * While at least one connection subscribes to a session, one observer reads
 * that session's live update with tokens of its own, at the cadence a single
 * viewer used to poll at, and wakes at once on the session's activity
 * announcements and invalidations. When the transcript or state token moves
 * (or a part becomes missing or unavailable) the key's revision moves and the
 * hub announces it with the parts that changed. Viewers then read through the
 * same conditional read, which the progressive reads serve from the
 * observer's settled answer (`NativeAgentProgressiveReads.observedSettled`),
 * so N viewers cost one provider read per change, not N.
 *
 * The observer stops when the last subscriber lets go: an inactive or hidden
 * view is not subscribed, so nothing here keeps a session observed that no
 * one is looking at.
 */
export class NativeSessionPushTopic implements PushTopicProvider {
  readonly topic = NATIVE_SESSION_PUSH_TOPIC;
  private readonly observers = new Map<string, Observer>();
  private readonly timers: PushHubTimers;
  private readonly processGeneration = randomBytes(6).toString("base64url");
  private generationCounter = 0;
  private readonly counters = {
    reads: 0,
    readFailures: 0,
    changes: 0,
    wakes: 0,
    bridgeWakes: 0,
    narrowedReads: 0,
    inlineDeltas: 0,
    inlineOversize: 0,
  };
  private readonly now: () => number;

  constructor(private readonly options: NativeSessionPushTopicOptions) {
    this.timers = options.timers ?? defaultTimers;
    this.now = options.now ?? (() => performance.now());
  }

  validKey(key: string): boolean {
    const parsed = parseNativeSessionPushKey(key);
    return parsed !== null && (BUILD_PIPELINE_AGENTS as readonly string[]).includes(parsed.agent);
  }

  async resolve(key: string): Promise<PushResolveAnswer> {
    const parsed = parseNativeSessionPushKey(key);
    if (!parsed) return { status: "denied" };
    if (!(await this.options.sessionExists(parsed))) return { status: "missing" };
    const observer = this.observers.get(key);
    // Registered before this read (the hub retains first); one that is gone
    // was released while this ran, and the hub drops the answer's key anyway.
    if (!observer) return { status: "missing" };
    const tokens = this.baselineTokens(observer);
    return {
      status: "ok",
      generation: observer.generation,
      revision: observer.revision,
      ...(tokens ? { tokens } : {}),
    };
  }

  retain(key: string): void {
    const existing = this.observers.get(key);
    if (existing) {
      existing.hubRetained = true;
      return;
    }
    this.start(key, true);
  }

  release(key: string): void {
    const observer = this.observers.get(key);
    if (!observer) return;
    observer.hubRetained = false;
    if (observer.listeners.size === 0) this.stop(observer);
  }

  /**
   * Observe a session for another topic (`tool-output`): the session's
   * observer runs while a connection subscribes to it or a hold is kept, and
   * `listener` hears each change it announces. Nothing is read for the
   * holder: it shares the observer's reads. Returns the release.
   */
  hold(key: NativeSessionPushKey, listener: NativeSessionChangeListener): () => void {
    const formatted = formatNativeSessionPushKey(key);
    const observer = this.observers.get(formatted) ?? this.start(formatted, false);
    if (!observer) return () => undefined;
    observer.listeners.add(listener);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      observer.listeners.delete(listener);
      if (!observer.hubRetained && observer.listeners.size === 0) this.stop(observer);
    };
  }

  private start(key: string, hubRetained: boolean): Observer | null {
    const parsed = parseNativeSessionPushKey(key);
    if (!parsed) return null;
    this.generationCounter += 1;
    const observer: Observer = {
      key,
      parsed,
      generation: `${this.processGeneration}.${this.generationCounter}`,
      revision: 0,
      transcriptToken: undefined,
      stateToken: undefined,
      transcriptStatus: "unknown",
      stateStatus: "unknown",
      phase: undefined,
      quietObservation: false,
      dispatchReconciling: false,
      bridgeBackoff: false,
      quietIndex: 0,
      timer: null,
      reading: false,
      wakeAgain: false,
      bridgeWakeAgain: false,
      lastReadAt: Number.NEGATIVE_INFINITY,
      dueAt: 0,
      owed: "all",
      hintRead: false,
      lastFullReadAt: Number.NEGATIVE_INFINITY,
      stopped: false,
      stopObserving: null,
      hubRetained,
      listeners: new Set(),
    };
    try {
      observer.stopObserving = this.options.observeSession?.(parsed) ?? null;
    } catch (error) {
      log.warn("native-session.observe-hook-failed", { error: formatLogError(error) });
    }
    this.observers.set(key, observer);
    this.schedule(observer, 0);
    return observer;
  }

  private stop(observer: Observer): void {
    if (observer.stopped) return;
    observer.stopped = true;
    this.cancel(observer);
    if (this.observers.get(observer.key) === observer) this.observers.delete(observer.key);
    observer.listeners.clear();
    observer.stopObserving?.();
    observer.stopObserving = null;
  }

  /**
   * Every backend event passes through here (the backend's one emit). Only a
   * session's activity announcement or invalidation wakes its observer; any
   * other event costs a string comparison.
   */
  observeEvent(event: string, payload: unknown): void {
    if (this.observers.size === 0) return;
    if (event === NATIVE_AGENT_ACTIVITY_EVENT) {
      const announcement = parseNativeAgentActivityAnnouncement(payload);
      if (!announcement) return;
      this.wakeMatching(
        announcement.environmentId,
        announcement.agent,
        announcement.logicalSessionKey,
      );
      return;
    }
    if (event === "resource-changed") {
      const change = payload as {
        resource?: unknown;
        id?: unknown;
        agent?: unknown;
        logicalSessionKey?: unknown;
      } | null;
      if (!change || change.resource !== "native-agent-session" || typeof change.id !== "string") {
        return;
      }
      this.wakeMatching(
        change.id,
        typeof change.agent === "string" ? change.agent : undefined,
        typeof change.logicalSessionKey === "string" ? change.logicalSessionKey : undefined,
      );
    }
  }

  /** Wake one observed session now (tests, and callers that know a session moved). */
  wake(key: NativeSessionPushKey): void {
    const observer = this.observers.get(formatNativeSessionPushKey(key));
    if (observer) this.wakeObserver(observer);
  }

  /**
   * A bridge frame is a wake hint (push-events.md, design D7). It wakes only an
   * observer reading on hints (`bridgeBackoff`) or an in-flight read that
   * may be about to switch onto hints. `providerSessionId` undefined means the stream lost or
   * regained continuity: every such observer of the provider reads, and falls
   * back to its cadence if the stream is no longer live. `parts` (what moved,
   * from a bridge carrying revisions) narrows the read the hint makes due to
   * those parts, unless something else also woke the observer, the observer
   * holds no settled token for the other part, or the read is also its
   * cadence read; a hint without parts reads both. A hint never reads sooner than
   * {@link NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS} after the previous read.
   * Activity and projections still come from reads.
   */
  wakeProvider(
    environmentId: string,
    agent: string,
    providerSessionId?: string,
    parts?: readonly BridgeHintPart[],
  ): void {
    for (const observer of this.observers.values()) {
      if (!observer.bridgeBackoff && !observer.reading) continue;
      if (observer.parsed.environmentId !== environmentId || observer.parsed.agent !== agent)
        continue;
      if (
        providerSessionId !== undefined &&
        observer.providerSessionId !== providerSessionId &&
        !observer.reading
      )
        continue;
      if (
        observer.reading &&
        providerSessionId !== undefined &&
        (!observer.bridgeBackoff || observer.providerSessionId !== providerSessionId)
      ) {
        if (observer.bridgeWakeCandidate && observer.bridgeWakeCandidate !== providerSessionId) {
          observer.bridgeWakeCandidatesOverflow = true;
        }
        observer.bridgeWakeCandidate = providerSessionId;
        // The candidate may be a session this observer is switching onto.
        observer.owed = "all";
        continue;
      }
      // A continuity hint (connect, gap, loss) is one event: read at once.
      const immediate = providerSessionId === undefined;
      this.owe(observer, immediate ? undefined : parts);
      this.wakeFromBridge(observer, immediate);
    }
  }

  metrics(): NativeSessionPushTopicMetrics {
    let bridgeObservers = 0;
    for (const observer of this.observers.values())
      if (observer.bridgeBackoff) bridgeObservers += 1;
    return { observers: this.observers.size, ...this.counters, bridgeObservers };
  }

  dispose(): void {
    for (const observer of Array.from(this.observers.values())) this.stop(observer);
  }

  // -------------------------------------------------------------------------

  private wakeMatching(environmentId: string, agent?: string, logicalSessionKey?: string): void {
    for (const observer of Array.from(this.observers.values())) {
      if (observer.parsed.environmentId !== environmentId) continue;
      if (agent !== undefined && observer.parsed.agent !== agent) continue;
      if (
        logicalSessionKey !== undefined &&
        observer.parsed.logicalSessionKey !== logicalSessionKey
      )
        continue;
      this.wakeObserver(observer);
    }
  }

  /** Records what the next read must cover; `undefined` parts means both. */
  private owe(observer: Observer, parts: readonly BridgeHintPart[] | undefined): void {
    if (!parts?.length) {
      observer.owed = "all";
      return;
    }
    if (observer.owed === "all") return;
    for (const part of parts) observer.owed.add(part);
  }

  /**
   * The parts this read may narrow to, or `undefined` for both. Only a read a
   * hint made due narrows, and only while the last full read is within the
   * backstop, so a run of single-part hints never postpones the other part's
   * backstop. Narrowing also needs a settled token for the part it skips, so
   * that part keeps an answer the observer already holds.
   */
  private narrowedParts(observer: Observer, owed: Observer["owed"]): BridgeHintPart[] | undefined {
    if (owed === "all" || owed.size !== 1 || !observer.hintRead) return undefined;
    if (this.now() - observer.lastFullReadAt >= NATIVE_SESSION_BRIDGE_BACKSTOP_MS) return undefined;
    if (observer.transcriptStatus !== "ok" || observer.stateStatus !== "ok") return undefined;
    if (!observer.transcriptToken || !observer.stateToken) return undefined;
    return Array.from(owed);
  }

  private wakeObserver(observer: Observer): void {
    if (observer.stopped) return;
    observer.owed = "all";
    this.counters.wakes += 1;
    observer.quietIndex = 0;
    try {
      this.options.onWake?.(observer.parsed);
    } catch (error) {
      log.warn("native-session.wake-hook-failed", { error: formatLogError(error) });
    }
    if (observer.reading) {
      observer.wakeAgain = true;
      return;
    }
    this.schedule(observer, 0);
  }

  private wakeFromBridge(observer: Observer, immediate: boolean): void {
    if (observer.stopped) return;
    this.noteBridgeWake(observer);
    if (observer.reading) {
      if (immediate) observer.wakeAgain = true;
      else observer.bridgeWakeAgain = true;
      return;
    }
    const delay = immediate ? 0 : this.bridgeWakeDelay(observer);
    // A read already due sooner covers this hint.
    if (observer.timer !== null && observer.dueAt <= this.now() + delay) return;
    this.schedule(observer, delay, true);
  }

  private noteBridgeWake(observer: Observer): void {
    this.counters.bridgeWakes += 1;
    observer.quietIndex = 0;
    try {
      this.options.onBridgeWake?.(observer.parsed);
    } catch (error) {
      log.warn("native-session.wake-hook-failed", { error: formatLogError(error) });
    }
  }

  private bridgeWakeDelay(observer: Observer): number {
    return Math.max(0, observer.lastReadAt + NATIVE_SESSION_BRIDGE_WAKE_FLOOR_MS - this.now());
  }

  private bridgeWake(observer: Observer): NativeSessionBridgeWake {
    let mode: NativeSessionBridgeWake | boolean | undefined;
    try {
      mode = this.options.canWakeFromBridge?.(observer.parsed);
    } catch {
      mode = undefined;
    }
    if (mode === true) return "hints";
    return mode === "revisions" || mode === "hints" ? mode : "none";
  }

  private cancel(observer: Observer): void {
    if (observer.timer !== null) this.timers.clearTimeout(observer.timer);
    observer.timer = null;
  }

  private schedule(observer: Observer, delayMs: number, byHint = false): void {
    if (observer.stopped) return;
    this.cancel(observer);
    observer.hintRead = byHint;
    observer.dueAt = this.now() + delayMs;
    observer.timer = this.timers.setTimeout(() => {
      observer.timer = null;
      void this.read(observer);
    }, delayMs);
  }

  private async read(observer: Observer): Promise<void> {
    if (observer.stopped) return;
    if (observer.reading) {
      observer.wakeAgain = true;
      return;
    }
    observer.reading = true;
    observer.wakeAgain = false;
    observer.bridgeWakeAgain = false;
    observer.bridgeWakeCandidate = undefined;
    observer.bridgeWakeCandidatesOverflow = false;
    observer.lastReadAt = this.now();
    const narrowed = this.narrowedParts(observer, observer.owed);
    if (!narrowed) observer.lastFullReadAt = observer.lastReadAt;
    // Wakes from here on are owed by the next read.
    observer.owed = new Set();
    this.counters.reads += 1;
    if (narrowed) this.counters.narrowedReads += 1;
    const transcriptBefore = observer.transcriptToken;
    const stateBefore = observer.stateToken;
    const inline = this.options.wantsInline?.(observer.key) === true;
    const delta = inline && transcriptBefore !== undefined;
    let update: NativeAgentLiveUpdate | null = null;
    try {
      update = await this.options.readLiveUpdate({
        ...observer.parsed,
        ...(observer.transcriptToken ? { transcriptToken: observer.transcriptToken } : {}),
        ...(observer.stateToken ? { stateToken: observer.stateToken } : {}),
        ...(narrowed ? { parts: narrowed } : {}),
        ...(delta ? { delta: true } : {}),
      });
    } catch (error) {
      this.counters.readFailures += 1;
      log.debug("native-session.read-failed", { error: formatLogError(error) });
    }
    observer.reading = false;
    if (observer.stopped) return;
    if (!update) {
      observer.bridgeBackoff = false;
      observer.bridgeWakeAgain = false;
      observer.owed = "all";
      this.schedule(observer, observer.wakeAgain ? 0 : NATIVE_SESSION_OBSERVE_ERROR_MS);
      return;
    }
    // A part this read skipped answers `pending` unread: nothing to apply.
    const skipped = (part: BridgeHintPart) => narrowed !== undefined && !narrowed.includes(part);
    if (skipped("transcript")) update = { ...update, transcript: SKIPPED };
    if (skipped("state")) update = { ...update, state: SKIPPED };
    const parts = this.apply(observer, update);
    if (parts.length > 0) {
      observer.revision += 1;
      observer.quietIndex = 0;
      this.counters.changes += 1;
      this.options.publish(
        observer.key,
        { generation: observer.generation, revision: observer.revision },
        parts,
        inline
          ? this.changeData(observer, parts, update, {
              transcript: transcriptBefore,
              state: stateBefore,
            })
          : undefined,
      );
      for (const listener of Array.from(observer.listeners)) {
        try {
          listener(parts);
        } catch (error) {
          log.warn("native-session.listener-failed", { error: formatLogError(error) });
        }
      }
    }
    if (
      observer.bridgeWakeCandidate !== undefined &&
      (observer.bridgeWakeCandidatesOverflow ||
        observer.bridgeWakeCandidate === observer.providerSessionId)
    ) {
      this.noteBridgeWake(observer);
      observer.bridgeWakeAgain = true;
      observer.owed = "all";
    }
    const cadence = this.nextDelay(observer, update, parts.length > 0);
    observer.bridgeBackoff = cadence === NATIVE_SESSION_BRIDGE_BACKSTOP_MS;
    const delay = narrowed
      ? Math.min(
          cadence,
          Math.max(0, observer.lastFullReadAt + NATIVE_SESSION_BRIDGE_BACKSTOP_MS - this.now()),
        )
      : cadence;
    const bridgeAgain = observer.bridgeWakeAgain && observer.bridgeBackoff;
    observer.bridgeWakeAgain = false;
    const next = observer.wakeAgain
      ? 0
      : bridgeAgain
        ? Math.min(delay, this.bridgeWakeDelay(observer))
        : delay;
    // Only a read a hint made due may narrow; the cadence reads both.
    this.schedule(observer, next, !observer.wakeAgain && bridgeAgain && next < delay);
  }

  /**
   * The views a new subscriber starts from. A view not read yet is left out:
   * its first answer is always announced. `undefined` when a view is settled
   * without a token (missing, unavailable): only the viewer's own read says so.
   */
  private baselineTokens(observer: Observer): PushViewTokens | undefined {
    const named = (status: PartStatus) => status === "ok" || status === "unknown";
    if (!named(observer.transcriptStatus) || !named(observer.stateStatus)) return undefined;
    return viewTokens(observer.transcriptToken, observer.stateToken);
  }

  private changeData(
    observer: Observer,
    parts: readonly NativeSessionPushPart[],
    update: NativeAgentLiveUpdate,
    announced: PushViewTokens,
  ): PushChangeData {
    const moved = { transcript: parts.includes("transcript"), state: parts.includes("state") };
    const transcript = moved.transcript
      ? this.inlineTranscript(update.transcript, announced.transcript)
      : undefined;
    const state = moved.state ? this.inlineState(update.state, announced.state) : undefined;
    return {
      ...(transcript ? { transcript } : {}),
      ...(state ? { state } : {}),
      tokens: viewTokens(
        moved.transcript ? observer.transcriptToken : undefined,
        moved.state ? observer.stateToken : undefined,
      ),
    };
  }

  /** The state answer as a frame can carry it: the fields that changed. */
  private inlineState(
    state: NativeAgentLiveUpdate["state"],
    announced: string | undefined,
  ): PushInlineTranscript | undefined {
    if (state.status !== "snapshot" || announced === undefined) return undefined;
    const delta = this.options.leanState?.(state);
    if (!delta) return undefined;
    return this.bounded({ base: announced, links: [{ token: state.token, delta }] });
  }

  /**
   * The transcript answer as a frame can carry it: one delta from the view the
   * observer last announced. A snapshot (a new history, a base too old) and a
   * delta over the inline bound go out as a signal, which the viewers read.
   */
  private inlineTranscript(
    transcript: NativeAgentLiveUpdate["transcript"],
    announced: string | undefined,
  ): PushInlineTranscript | undefined {
    if (transcript.status !== "delta" || transcript.baseToken !== announced) return undefined;
    const lean = this.options.leanDelta?.(transcript.delta);
    if (!lean) return undefined;
    // A viewer may hold the base view as a cached copy, whose freshness is not
    // the base's own, so this one field is always said.
    const delta: Record<string, unknown> = { ...lean, freshness: transcript.delta.freshness };
    return this.bounded({
      base: transcript.baseToken,
      links: [{ token: transcript.token, delta }],
    });
  }

  /** `inline` when it fits a frame, else nothing: the change is then a signal. */
  private bounded(inline: PushInlineTranscript): PushInlineTranscript | undefined {
    if (pushUtf8Bytes(JSON.stringify(inline)) > PUSH_LIMITS.maxInlineBytes) {
      this.counters.inlineOversize += 1;
      return undefined;
    }
    this.counters.inlineDeltas += 1;
    return inline;
  }

  /** Applies one answer to the observer and returns the parts that moved. */
  private apply(observer: Observer, update: NativeAgentLiveUpdate): NativeSessionPushPart[] {
    const parts = new Set<NativeSessionPushPart>();

    const transcript = update.transcript;
    const transcriptStatus = partStatus(transcript.status);
    if (
      transcript.status === "unchanged" ||
      transcript.status === "delta" ||
      transcript.status === "snapshot"
    ) {
      if (transcript.token !== observer.transcriptToken) parts.add("transcript");
      observer.transcriptToken = transcript.token;
    } else if (transcript.status !== "pending") {
      if (transcriptStatus !== observer.transcriptStatus) parts.add("transcript");
      observer.transcriptToken = undefined;
    }
    if (transcriptStatus !== "pending") observer.transcriptStatus = transcriptStatus;

    const state = update.state;
    const stateStatus = partStatus(state.status);
    if (state.status === "unchanged" || state.status === "snapshot") {
      if (state.token !== observer.stateToken) parts.add("state");
      observer.stateToken = state.token;
      if (state.status === "snapshot") {
        const phase = state.value.turn?.phase;
        if (observer.phase !== undefined && phase !== observer.phase) parts.add("discovery");
        observer.phase = phase;
        observer.providerSessionId = state.value.identity?.providerSessionId;
        observer.quietObservation = state.value.turn?.quietObservation === true;
        observer.dispatchReconciling = state.value.recoverableDispatch?.status === "reconciling";
      }
    } else if (state.status !== "pending") {
      if (stateStatus !== observer.stateStatus) parts.add("state");
      observer.stateToken = undefined;
      observer.quietObservation = false;
      observer.dispatchReconciling = false;
      observer.providerSessionId = undefined;
    }
    if (stateStatus !== "pending") observer.stateStatus = stateStatus;

    // The mount read and the observer query can race. Publish even the first
    // settled answer so a viewer cannot miss a change absorbed by the baseline.
    return Array.from(parts);
  }

  private nextDelay(observer: Observer, update: NativeAgentLiveUpdate, changed: boolean): number {
    if (
      (update.transcript.status === "pending" && update.transcript !== SKIPPED) ||
      (update.state.status === "pending" && update.state !== SKIPPED)
    ) {
      return NATIVE_SESSION_OBSERVE_PENDING_MS;
    }
    const bridge = this.bridgeWake(observer);
    // A bridge that announces every state and transcript change: read on its
    // hints, running or idle, with the backstop (push-events.md, design D7).
    // An unconfirmed dispatch turns into a choice by time alone, which no hint
    // announces, so such a session keeps the timed cadences until it settles.
    const settling = observer.dispatchReconciling;
    if (bridge === "revisions" && !settling && observer.providerSessionId !== undefined) {
      return NATIVE_SESSION_BRIDGE_BACKSTOP_MS;
    }
    if (observer.phase !== undefined && RESPONSIVE_PHASES.has(observer.phase)) {
      return NATIVE_SESSION_OBSERVE_RESPONSIVE_MS;
    }
    const agent = observer.parsed.agent;
    const qualified =
      (NATIVE_QUIET_BACKOFF_QUALIFIED_PLATFORMS as readonly string[]).includes(agent) &&
      (!(NATIVE_QUIET_BACKOFF_CONTENT_REVISION_PLATFORMS as readonly string[]).includes(agent) ||
        observer.quietObservation);
    if (
      observer.phase === "idle" &&
      observer.quietObservation &&
      !settling &&
      observer.providerSessionId !== undefined &&
      bridge === "hints"
    )
      return NATIVE_SESSION_BRIDGE_BACKSTOP_MS;
    if (!qualified || changed || settling) return NATIVE_SESSION_OBSERVE_IDLE_MS;
    const ladder = NATIVE_SESSION_OBSERVE_QUIET_LADDER_MS;
    const delay = ladder[Math.min(observer.quietIndex, ladder.length - 1)]!;
    observer.quietIndex += 1;
    return delay;
  }
}

function viewTokens(transcript: string | undefined, state: string | undefined): PushViewTokens {
  return {
    ...(transcript === undefined ? {} : { transcript }),
    ...(state === undefined ? {} : { state }),
  };
}

function partStatus(status: string): PartStatus {
  switch (status) {
    case "unchanged":
    case "delta":
    case "snapshot":
      return "ok";
    case "missing":
      return "missing";
    case "pending":
      return "pending";
    default:
      return "unavailable";
  }
}

export function nativeSessionLiveReadInput(input: NativeSessionLiveRead) {
  return {
    environmentId: input.environmentId,
    // `validKey` admitted only a build pipeline agent.
    agent: input.agent as BuildPipelineAgent,
    logicalSessionKey: input.logicalSessionKey,
    viewVersion: NATIVE_AGENT_LIVE_UPDATE_VERSION,
    pushObservation: true,
    liveWindow: { ...DEFAULT_NATIVE_AGENT_LIVE_WINDOW },
    ...(input.transcriptToken === undefined ? {} : { transcriptToken: input.transcriptToken }),
    ...(input.stateToken === undefined ? {} : { stateToken: input.stateToken }),
    ...(input.parts?.length ? { parts: input.parts } : {}),
    ...(input.delta ? { patchVersion: NATIVE_AGENT_TRANSCRIPT_PATCH_VERSION } : {}),
  };
}
