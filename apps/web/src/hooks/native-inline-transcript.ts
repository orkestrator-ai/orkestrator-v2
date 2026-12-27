import type { PushKeyChange } from "@orkestrator/protocol/push-client";
import {
  PUSH_INLINE_VIEWS,
  type PushInlineLink,
  type PushInlineView,
} from "@orkestrator/protocol/push-events";
import { InlineTranscriptQueue } from "@orkestrator/protocol/push-inline-transcript";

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

/** One view of the session a frame's data can move: its transcript or its state. */
export interface NativeInlineViewHost {
  /** The token of the view a delta may apply to; `undefined` when none is held. */
  heldToken(): string | undefined;
  /**
   * The token the shown view has, when it can be compared but no delta may
   * apply to it (a view restored from a cache). Absent: `heldToken`.
   */
  shownToken?(): string | undefined;
  /** Apply one delta to the view of `baseToken`; `false` when it does not fit. */
  apply(baseToken: string, link: PushInlineLink): boolean;
}

/** What the session view does for the data in its frames. */
export interface NativeInlineTranscriptHost extends NativeInlineViewHost {
  /** The session state's view. Without it every state change is read. */
  state?: NativeInlineViewHost;
  /** A read is in flight, or the session is still being established. */
  busy(): boolean;
  /**
   * The same for the state alone, which one read can settle long before its
   * transcript. Absent: `busy`.
   */
  stateBusy?(): boolean;
  /** Read the session as an ordinary change signal would. */
  read(): void;
  /** Frame text reached the view, `elapsedMs` after its frame arrived. */
  applied(elapsedMs: number): void;
  /** Frame data did not fit the held view; a read follows. */
  discarded(): void;
}

/**
 * Applies the transcript and state deltas push frames carry to one session
 * view (docs/architecture/push-events.md, design D4), so an up-to-date view of
 * a streaming turn sends no read. A change that names only a view's token is
 * settled without a read when the view already has that token.
 *
 * While a view's read is in flight nothing is applied to it: the deltas wait,
 * and are lined up with whatever view the read leaves behind. So a read's
 * answer and a frame's delta never race over the same view. State can hold an
 * approval, so it waits for its own part of a read only, never for the text.
 */
export class NativeInlineTranscript {
  private readonly queues: Record<PushInlineView, InlineTranscriptQueue>;
  private receivedAt: number | null = null;
  private timer: unknown = null;
  private host: NativeInlineTranscriptHost | null = null;

  constructor(private readonly timers: NativeInlineTranscriptTimers = realTimers) {
    const now = () => timers.now();
    this.queues = {
      transcript: new InlineTranscriptQueue(now),
      // State can hold an approval: what does not line up is read at once.
      state: new InlineTranscriptQueue(now, 0),
    };
  }

  /** The view this works for, as its newest render sees it. Until then it applies nothing. */
  attach(host: NativeInlineTranscriptHost): void {
    this.host = host;
  }

  /** Whether this change is dealt with; `false` means read, as for any signal. */
  accept(change: PushKeyChange): boolean {
    // The views a new subscription starts from: one it cannot name yet is
    // announced by a frame as soon as the backend has read it.
    const baseline = change.reason === "subscribed" && change.tokens !== undefined;
    const parts = baseline ? Object.keys(change.tokens!) : change.parts;
    if (!this.host || parts === null) {
      this.reset();
      return false;
    }
    let settled = true;
    for (const view of PUSH_INLINE_VIEWS) {
      if (!parts.includes(view)) continue;
      const queue = this.queues[view];
      const data = change[view];
      const token = change.tokens?.[view];
      if (!this.view(view) || (!data && token === undefined)) {
        queue.clear();
        settled = false;
        continue;
      }
      if (data) {
        queue.add(data);
        if (view === "transcript") this.receivedAt ??= this.timers.now();
      } else queue.announce(token!);
    }
    if (parts.some((part) => !(PUSH_INLINE_VIEWS as readonly string[]).includes(part))) {
      settled = false;
    }
    if (!this.host.busy()) return this.drain() && settled;
    return this.stateBusy() ? settled : this.drainView("state") && settled;
  }

  /** A read of the session goes out. */
  readStarted(): void {
    this.cancelWait();
    for (const view of PUSH_INLINE_VIEWS) this.queues[view].readStarted();
  }

  /**
   * The state part of the read in flight has landed, with the transcript still
   * on its way: what frames said about the state since applies now.
   */
  stateReadSettled(): void {
    if (!this.host || this.stateBusy()) return;
    this.queues.state.readSettled(this.token("state"));
    if (!this.drainView("state")) this.host.read();
  }

  /** No read is in flight any more; the view holds whatever they left. */
  readSettled(): void {
    if (!this.host) return;
    for (const view of PUSH_INLINE_VIEWS) {
      this.queues[view].readSettled(this.token(view));
    }
    if (!this.queues.transcript.pending) this.receivedAt = null;
    if (!this.drain()) this.host.read();
  }

  /** Forget every queued delta and any wait: a new session, or no longer shown. */
  reset(): void {
    this.cancelWait();
    for (const view of PUSH_INLINE_VIEWS) this.queues[view].clear();
    this.receivedAt = null;
  }

  private stateBusy(): boolean {
    return this.host?.stateBusy?.() ?? this.host?.busy() ?? true;
  }

  private view(view: PushInlineView): NativeInlineViewHost | undefined {
    return view === "transcript" ? (this.host ?? undefined) : this.host?.state;
  }

  private token(view: PushInlineView): string | undefined {
    const target = this.view(view);
    const compareOnly = this.queues[view].size === 0;
    return (compareOnly ? target?.shownToken?.() : undefined) ?? target?.heldToken();
  }

  /** Applies what lines up with the held views; `false` means read instead. */
  private drain(): boolean {
    this.cancelWait();
    // State first: it can hold an approval, and names the turn the text is in.
    const state = this.drainView("state");
    return this.drainView("transcript") && state;
  }

  private drainView(view: PushInlineView): boolean {
    const { host } = this;
    const target = this.view(view);
    if (!host || !target) return true;
    const queue = this.queues[view];
    const held = this.token(view);
    const hadDeltas = queue.size > 0;
    const step = queue.next(held);
    if (step.kind === "idle" || step.kind === "current") {
      if (view === "transcript") this.receivedAt = null;
      return true;
    }
    if (step.kind === "wait") {
      this.timer = this.timers.set(() => {
        this.timer = null;
        if (this.host && !this.host.busy() && !this.drain()) this.host.read();
      }, step.ms);
      return true;
    }
    const receivedAt = this.receivedAt;
    if (view === "transcript") this.receivedAt = null;
    if (step.kind !== "apply") {
      if (held !== undefined && hadDeltas) host.discarded();
      return false;
    }
    let base = step.base;
    for (const link of step.links) {
      if (!target.apply(base, link)) {
        // The held view and its token still stand; the read starts from them.
        queue.clear();
        host.discarded();
        return false;
      }
      base = link.token;
    }
    if (view === "transcript") {
      host.applied(receivedAt === null ? 0 : this.timers.now() - receivedAt);
    }
    return true;
  }

  private cancelWait(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }
}
