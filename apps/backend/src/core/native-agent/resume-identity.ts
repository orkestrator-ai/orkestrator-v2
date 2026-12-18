import type { PersistedNativeAgentSession } from "../models.js";
import type { StorageService } from "../storage/index.js";

type IdentitySnapshot = { status?: unknown; resumableSessionId?: unknown };

type IdentityLane = {
  /** The last source read; the next one starts after it settles. */
  reads: Promise<unknown>;
  /** Settles once the last capture has been handed to storage. */
  queued: Promise<void>;
  /** Only consecutive copies of a still-queued steer capture can be skipped. */
  deferredSteer?: { requestId: string; resumable: string };
  count: number;
};

/**
 * Order snapshot reads and their captures together, across full and progressive
 * views. Supplementary projection work never holds this lane. No older read
 * can finish after a newer read and replace its thread identity.
 *
 * Reads run one at a time. Each read's capture is handed to storage in read
 * order, and storage runs a session's writes in the order they were handed to
 * it (one FIFO lease per session key), so an older identity never lands after
 * a newer one. A caller that must not wait behind a session mutation (the
 * opening Codex state read or a pending steer's state read) passes `awaitCapture: false`.
 * It answers once its capture is queued, so teardown's after-mutations read,
 * taken later on the same lease, still observes it.
 */
export class NativeAgentResumeIdentityObserver {
  private readonly pending = new Map<string, IdentityLane>();
  private count = 0;

  constructor(
    private readonly storage: Pick<StorageService, "recordNativeAgentSessionResumeIdentity">,
  ) {}

  read<T extends IdentitySnapshot>(
    session: PersistedNativeAgentSession,
    read: () => Promise<T>,
    options: { awaitCapture?: boolean } = {},
  ): Promise<T> {
    const key = `${session.key}\0${session.providerSessionId}`;
    const previous = this.pending.get(key);
    if ((previous?.count ?? 0) >= 32 || this.count >= 512) {
      return Promise.reject(new Error("Native agent identity read is overloaded"));
    }
    const lane: IdentityLane = previous ?? {
      reads: Promise.resolve(),
      queued: Promise.resolve(),
      count: 0,
    };
    if (!previous) this.pending.set(key, lane);
    lane.count += 1;
    this.count += 1;
    const snapshot = lane.reads.then(read);
    lane.reads = snapshot.catch(() => undefined);
    // Wrapped so the write is not flattened into "queued".
    const queued = lane.queued
      .then(() => snapshot)
      .then(
        (value) => ({
          written: this.capture(session, value, lane, options.awaitCapture === false),
        }),
        () => ({ written: Promise.resolve() }),
      );
    lane.queued = queued.then(() => undefined);
    const written = queued.then(({ written }) => written);
    void written.then(() => {
      this.count -= 1;
      lane.count -= 1;
      if (lane.count === 0 && this.pending.get(key) === lane) this.pending.delete(key);
    });
    // A successful state read normally waits for its durable fallback.
    return (options.awaitCapture === false ? queued : written).then(() => snapshot);
  }

  /** Hands the snapshot's identity to storage; the result never rejects. */
  private capture(
    session: PersistedNativeAgentSession,
    value: IdentitySnapshot,
    lane: IdentityLane,
    deferred: boolean,
  ): Promise<void> {
    if (value.status === "missing" || typeof value.resumableSessionId !== "string") {
      return Promise.resolve();
    }
    const resumable = value.resumableSessionId.trim();
    if (!resumable) return Promise.resolve();
    // A slow steer can span dozens of polls. One queued write already
    // covers the same identity, but A -> B -> A must still enqueue all three.
    const requestId = deferred && session.pendingSteer?.requestId;
    if (
      requestId &&
      lane.deferredSteer?.requestId === requestId &&
      lane.deferredSteer.resumable === resumable
    )
      return Promise.resolve();
    const capture = requestId ? { requestId, resumable } : undefined;
    lane.deferredSteer = capture;
    // Storage failures remain best effort so they do not hide a live transcript.
    try {
      return this.storage
        .recordNativeAgentSessionResumeIdentity(session.key, session.providerSessionId, resumable)
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (lane.deferredSteer === capture) lane.deferredSteer = undefined;
        });
    } catch {
      lane.deferredSteer = undefined;
      return Promise.resolve();
    }
  }
}
