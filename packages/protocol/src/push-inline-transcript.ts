/**
 * Lines up the deltas push frames carry for one view of a session (its
 * transcript or its state) with the view a client holds
 * (docs/architecture/push-events.md, design D4).
 *
 * Reads and frames travel on different connections, so either can overtake the
 * other: a frame can arrive while a read is in flight, and a read can answer
 * with a view whose frame is still on its way. The queue keeps what frames
 * announced as one chain of deltas, each naming the token of the view it
 * applies to and the token it produces, and answers what the client should do
 * for the token it holds:
 *
 * - `apply`: the held view is in the chain; apply these deltas in order.
 * - `current`: the held view is the newest one announced; nothing to do.
 * - `wait`: the held view came from a read and no frame has named it yet. Its
 *   frame is expected within {@link PUSH_INLINE_ALIGN_MS}; reading again at
 *   once would only get ahead of the frames again, for as long as text streams.
 * - `read`: the chain does not lead from the held view. Discard it and read.
 * - `idle`: nothing is queued.
 *
 * A change that names only the view's new token (`announce`) is `current` for a
 * client that holds it already, and otherwise a `read` at once: there is no
 * delta to wait for.
 *
 * Nothing is applied unless its base token is the held one, so a missed,
 * repeated or reordered frame can cost a read but never text. The queue is
 * bounded by links and bytes, and drops its oldest links past either.
 *
 * Browser-safe; it owns no timer (`wait` says how long, the caller arms it).
 */
import type { PushInlineLink, PushInlineTranscript } from "./push-events.js";

/** How long a view that came from a read waits for the frame that names it. */
export const PUSH_INLINE_ALIGN_MS = 1_000;
export const PUSH_INLINE_QUEUE_MAX_LINKS = 64;
export const PUSH_INLINE_QUEUE_MAX_CHARS = 128 * 1024;

export type InlineTranscriptStep =
  | { kind: "apply"; base: string; links: PushInlineLink[] }
  | { kind: "wait"; ms: number }
  | { kind: "current" | "read" | "idle" };

interface QueuedLink extends PushInlineLink {
  /** Order of arrival, to tell which links a finished read already covers. */
  index: number;
  chars: number;
}

export class InlineTranscriptQueue {
  /** The token the first queued link applies to; the newest one once drained. */
  private base: string | null = null;
  private links: QueuedLink[] = [];
  private chars = 0;
  private added = 0;
  /** Links that had arrived when the read in flight was sent. */
  private coveredBy = 0;
  private alignUntil: number | null = null;
  /** The arrival order of an announced view the client has not matched yet. */
  private owed: number | null = null;

  /**
   * `alignMs` is how long `wait` may last. State uses none: it can carry an
   * approval, so a view that does not line up is read at once.
   */
  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly alignMs: number = PUSH_INLINE_ALIGN_MS,
  ) {}

  /** Links waiting to be applied. */
  get size(): number {
    return this.links.length;
  }

  /** Something announced is still to be applied, matched or read. */
  get pending(): boolean {
    return this.links.length > 0 || this.owed !== null;
  }

  /** The view moved to `token`, and no delta says how. */
  announce(token: string): void {
    this.drop();
    this.base = token;
    this.added += 1;
    this.owed = this.added;
  }

  /** A frame's deltas. A chain that does not continue the queue replaces it. */
  add(transcript: PushInlineTranscript): void {
    const tail = this.links.at(-1)?.token ?? this.base;
    if (tail !== transcript.base) {
      this.drop();
      this.base = transcript.base;
      this.owed = null;
    }
    for (const { token, delta } of transcript.links) {
      const chars = JSON.stringify(delta).length;
      this.added += 1;
      this.links.push({ token, delta, chars, index: this.added });
      this.chars += chars;
    }
    while (
      this.links.length > PUSH_INLINE_QUEUE_MAX_LINKS ||
      this.chars > PUSH_INLINE_QUEUE_MAX_CHARS
    ) {
      this.shift();
    }
  }

  /** The transcript moved in a way no delta describes: only a read can follow. */
  clear(): void {
    this.drop();
    this.base = null;
    this.alignUntil = null;
    this.owed = null;
  }

  /** A transcript read goes out: it covers every change announced before now. */
  readStarted(): void {
    this.coveredBy = this.added;
  }

  /**
   * That read has finished and the client holds `held`. Links it covered are
   * dropped unless the held view is in the chain (a failed read, or one that
   * answered with a view older than the newest frame).
   */
  readSettled(held: string | undefined): void {
    if (this.find(held) !== null) {
      this.alignUntil = null;
      return;
    }
    while (this.links.length > 0 && this.links[0]!.index <= this.coveredBy) this.shift();
    if (this.owed !== null && this.owed <= this.coveredBy) this.owed = null;
    if (!this.pending) this.base = null;
    this.alignUntil = held === undefined || this.alignMs === 0 ? null : this.now() + this.alignMs;
  }

  /** What to do for a client that holds the view of `held`. */
  next(held: string | undefined): InlineTranscriptStep {
    if (!this.pending) return { kind: "idle" };
    const from = this.find(held);
    if (from === null) {
      const ms = this.alignUntil === null || this.owed !== null ? 0 : this.alignUntil - this.now();
      if (held !== undefined && ms > 0) return { kind: "wait", ms };
      this.clear();
      return { kind: "read" };
    }
    this.alignUntil = null;
    this.owed = null;
    const links = this.links.slice(from).map(({ token, delta }) => ({ token, delta }));
    this.base = this.links.at(-1)?.token ?? this.base;
    this.drop();
    return links.length === 0 ? { kind: "current" } : { kind: "apply", base: held!, links };
  }

  /** The first queued link that applies to `held`, or `null` when none does. */
  private find(held: string | undefined): number | null {
    if (held === undefined) return null;
    // Newest first: a view that recurred is the latest one with its token.
    for (let index = this.links.length - 1; index >= 0; index -= 1) {
      if (this.links[index]!.token === held) return index + 1;
    }
    return this.base === held ? 0 : null;
  }

  private shift(): void {
    const link = this.links.shift();
    if (!link) return;
    this.base = link.token;
    this.chars -= link.chars;
  }

  private drop(): void {
    this.links = [];
    this.chars = 0;
  }
}
