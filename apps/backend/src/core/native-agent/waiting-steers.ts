import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { WaitingSteerEvidence } from "../storage/index.js";
import type {
  EnsureNativeAgentSessionInput,
  NativeAgentProjectionInput,
  NativeAgentRuntimeProvider,
  PersistedNativeAgentSession,
  StorageService,
} from "./service-shared.js";

const log = createLogger("native-agent");

type SessionIdentity = Pick<
  PersistedNativeAgentSession,
  "key" | "environmentId" | "agent" | "logicalSessionKey"
>;

export interface NativeAgentWaitingSteersHost {
  storage: Pick<
    StorageService,
    "getNativeAgentSession" | "listNativeAgentSessions" | "settleWaitingNativeAgentSteers"
  >;
  isStopped(): boolean;
  /** Track a background task so shutdown drains it. */
  trackScan(task: Promise<void>): Promise<void>;
  /** Whether the session's environment can be asked at all. */
  environmentRunning(environmentId: string): Promise<boolean>;
  provider(input: EnsureNativeAgentSessionInput): Promise<NativeAgentRuntimeProvider>;
  notifyQueue(queueKey: string): void;
  refreshProjection(input: NativeAgentProjectionInput): Promise<unknown>;
}

export interface WaitingSteerTimings {
  firstMs: number;
  maxMs: number;
  /** After a read that failed, or while the environment is not running. */
  unavailableMs: number;
}

const DEFAULT_TIMINGS: WaitingSteerTimings = { firstMs: 500, maxMs: 3_000, unavailableMs: 15_000 };
/** Reads at the first interval before it grows. */
const FAST_READS = 20;
/**
 * `unknown` answers in a row before a steer is parked for Retry or Discard. A
 * bridge that answers one request with an error must not park it.
 */
const UNKNOWN_READS_BEFORE_PARKING = 3;

interface Watch {
  identity: SessionIdentity;
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  /** Asked again while a read was running. */
  again: boolean;
  reads: number;
  unknown: Map<string, number>;
}

/**
 * Follows steers a provider accepted but the agent has not read, until each is
 * read, returned to the queue or parked. The durable list is on the session
 * record; this only decides when to ask the provider about it, so losing it
 * costs nothing: a backend start, a projection read and the queue drain each
 * start following again.
 */
export class NativeAgentWaitingSteers {
  private readonly watches = new Map<string, Watch>();

  constructor(
    private readonly host: NativeAgentWaitingSteersHost,
    private readonly timings: WaitingSteerTimings = DEFAULT_TIMINGS,
  ) {}

  /** Follow what an earlier backend process left waiting. */
  async start(): Promise<void> {
    for (const session of await this.host.storage.listNativeAgentSessions()) this.watch(session);
  }

  /** Follow a session if it has waiting steers. Idempotent. */
  watch(session: SessionIdentity & Pick<PersistedNativeAgentSession, "waitingSteers">): void {
    if (session.waitingSteers?.length && !this.watches.has(session.key)) this.wake(session);
  }

  /** Ask now: a steer was just accepted, or the turn that held one just ended. */
  wake({ key, environmentId, agent, logicalSessionKey }: SessionIdentity): void {
    if (this.host.isStopped()) return;
    let watch = this.watches.get(key);
    if (!watch) {
      watch = {
        identity: { key, environmentId, agent, logicalSessionKey },
        running: false,
        again: false,
        reads: 0,
        unknown: new Map(),
      };
      this.watches.set(key, watch);
    }
    watch.reads = 0;
    this.run(watch);
  }

  /** Stop asking. The records stay, and the next `start` follows them again. */
  dispose(): void {
    for (const watch of this.watches.values()) clearTimeout(watch.timer);
    this.watches.clear();
  }

  private run(watch: Watch): void {
    clearTimeout(watch.timer);
    if (watch.running) {
      watch.again = true;
      return;
    }
    watch.running = true;
    const task = this.read(watch)
      .catch((error: unknown) => {
        log.debug("steer.reading-unavailable", {
          agent: watch.identity.agent,
          environmentId: watch.identity.environmentId,
          error: formatLogError(error, { message: false, stack: false }),
        });
        return this.timings.unavailableMs;
      })
      .then((delayMs) => {
        watch.running = false;
        if (this.host.isStopped() || this.watches.get(watch.identity.key) !== watch) return;
        if (watch.again) {
          watch.again = false;
          this.run(watch);
        } else if (delayMs === undefined) {
          this.watches.delete(watch.identity.key);
        } else {
          watch.timer = setTimeout(() => this.run(watch), delayMs);
          watch.timer.unref?.();
        }
      });
    void this.host.trackScan(task).catch(() => undefined);
  }

  /** One pass. Answers when to ask again, or undefined when nothing waits. */
  private async read(watch: Watch): Promise<number | undefined> {
    const { key, environmentId, agent, logicalSessionKey } = watch.identity;
    const session = await this.host.storage.getNativeAgentSession(key);
    const waiting = session?.waitingSteers ?? [];
    if (waiting.length === 0) return undefined;
    if (!(await this.host.environmentRunning(environmentId))) return this.timings.unavailableMs;
    const provider = await this.host.provider({ environmentId, agent, logicalSessionKey });
    const evidence: WaitingSteerEvidence[] = [];
    for (const { requestId, providerSessionId, expectedRunId, unread } of waiting) {
      // Decided. It waits for the steers beside it (`settleWaitingNativeAgentSteers`).
      if (unread) continue;
      const status =
        (await provider.steerStatus?.(providerSessionId, requestId, expectedRunId)) ?? "unknown";
      const unknown = status === "unknown" ? (watch.unknown.get(requestId) ?? 0) + 1 : 0;
      watch.unknown.set(requestId, unknown);
      if (status === "waiting") continue;
      if (status === "unknown" && unknown < UNKNOWN_READS_BEFORE_PARKING) continue;
      evidence.push({ requestId, expectedRunId, status });
    }
    if (evidence.length > 0 || waiting.every((steer) => steer.unread)) {
      const { settled, remaining } = await this.host.storage.settleWaitingNativeAgentSteers(
        key,
        evidence,
      );
      if (settled) this.host.notifyQueue(`${agent}\0${logicalSessionKey}`);
      // One newly proven unread can stay listed for the steers beside it, and
      // its row then says so and offers no interrupt.
      if (settled || evidence.some(({ status }) => status === "absent")) {
        void this.host
          .refreshProjection({ environmentId, agent, logicalSessionKey })
          .catch(() => undefined);
      }
      if (remaining === 0) return undefined;
    }
    watch.reads += 1;
    return Math.min(
      this.timings.maxMs,
      this.timings.firstMs * 1.5 ** Math.max(0, watch.reads - FAST_READS),
    );
  }
}
