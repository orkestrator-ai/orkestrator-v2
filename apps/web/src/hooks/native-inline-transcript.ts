import type { PushKeyChange } from "@orkestrator/protocol/push-client";
import type { PushInlineLink } from "@orkestrator/protocol/push-events";
import { InlineTranscriptQueue } from "@orkestrator/protocol/push-inline-transcript";

const TRANSCRIPT_PART = "transcript";

/** Timer and clock seam so tests can drive the wait without real time. */
export interface NativeInlineTranscriptTimers {
  now(): number;
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: NativeInlineTranscriptTimers = {
  now: () => performance.now(),
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** What the session view does for its inline transcripts. */
export interface NativeInlineTranscriptHost {
  /** The token of the view a delta may apply to; `undefined` when none is held. */
  heldToken(): string | undefined;
  /** A read is in flight, or the session is still being established. */
  busy(): boolean;
  /** Apply one delta to the view of `baseToken`; `false` when it does not fit. */
  apply(baseToken: string, link: PushInlineLink): boolean;
  /** Read the session as an ordinary change signal would. */
  read(): void;
  /** Frame text reached the view, `elapsedMs` after its frame arrived. */
  applied(elapsedMs: number): void;
  /** Frame text did not fit the held view; a read follows. */
  discarded(): void;
}

/**
 * Applies the transcript deltas push frames carry to one session view
 * (docs/architecture/push-events.md, design D4), so an up-to-date view of a
 * streaming turn sends no read.
 *
 * While a read is in flight nothing is applied: the deltas wait, and are lined
 * up with whatever view the read leaves behind. So a read's answer and a
 * frame's delta never race over the same transcript.
 */
export class NativeInlineTranscript {
  private readonly queue: InlineTranscriptQueue;
  private receivedAt: number | null = null;
  private timer: unknown = null;
  private host: NativeInlineTranscriptHost | null = null;

  constructor(private readonly timers: NativeInlineTranscriptTimers = realTimers) {
    this.queue = new InlineTranscriptQueue(() => timers.now());
  }

  /** The view this works for, as its newest render sees it. Until then it applies nothing. */
  attach(host: NativeInlineTranscriptHost): void {
    this.host = host;
  }

  /** Whether this change is dealt with; `false` means read, as for any signal. */
  accept(change: PushKeyChange): boolean {
    if (change.parts !== null && !change.parts.includes(TRANSCRIPT_PART)) return false;
    if (!this.host || change.parts === null || !change.transcript) {
      this.reset();
      return false;
    }
    this.queue.add(change.transcript);
    this.receivedAt ??= this.timers.now();
    const onlyTranscript = change.parts.every((part) => part === TRANSCRIPT_PART);
    if (this.host.busy()) return onlyTranscript;
    return this.drain() && onlyTranscript;
  }

  /** A read of the session goes out. */
  readStarted(): void {
    this.cancelWait();
    this.queue.readStarted();
  }

  /** No read is in flight any more; the view holds whatever they left. */
  readSettled(): void {
    if (!this.host) return;
    this.queue.readSettled(this.host.heldToken());
    if (this.queue.size === 0) this.receivedAt = null;
    else if (!this.drain()) this.host.read();
  }

  /** Forget every queued delta and any wait: a new session, or no longer shown. */
  reset(): void {
    this.cancelWait();
    this.queue.clear();
    this.receivedAt = null;
  }

  /** Applies what lines up with the held view; `false` means read instead. */
  private drain(): boolean {
    this.cancelWait();
    const { host } = this;
    if (!host) return false;
    const held = host.heldToken();
    const step = this.queue.next(held);
    if (step.kind === "wait") {
      this.timer = this.timers.set(() => {
        this.timer = null;
        if (this.host && !this.host.busy() && !this.drain()) this.host.read();
      }, step.ms);
      return true;
    }
    const receivedAt = this.receivedAt;
    this.receivedAt = null;
    if (step.kind === "read") {
      if (held !== undefined) host.discarded();
      return false;
    }
    if (step.kind !== "apply") return true;
    let base = step.base;
    for (const link of step.links) {
      if (!host.apply(base, link)) {
        // The held view and its token still stand; the read starts from them.
        this.queue.clear();
        host.discarded();
        return false;
      }
      base = link.token;
    }
    host.applied(receivedAt === null ? 0 : this.timers.now() - receivedAt);
    return true;
  }

  private cancelWait(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }
}
