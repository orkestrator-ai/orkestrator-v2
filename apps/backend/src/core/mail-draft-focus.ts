/** Focus belongs to a live editor. It must never survive a backend restart. */
const FOCUS_TTL_MS = 12_000;
const MAX_HOLDS = 256;
/**
 * How long an editor's latest sequence is remembered after its last report.
 * Far longer than a hold lives, so a renewal still in flight when its release
 * (and the hold's expiry) has come and gone cannot start a new hold. A report
 * delayed beyond this is not a renewal anyone is still waiting on.
 */
const ORDERING_TTL_MS = 10 * 60_000;
const MAX_ORDERING = 4_096;

interface Hold {
  draftKey: string;
  /** The request the editor's visible content was submitted as, if it is still that copy. */
  submittedRequestId?: string;
  expiresAt: number;
}

interface Ordering {
  sequence: number;
  seenAt: number;
}

/**
 * Native and tmux mail and prompt queues share this state on each backend.
 * Ordering history is separate from both draft persistence and live holds. A hold
 * expires 12 seconds after its last renewal, but the editor's sequence is
 * remembered for ten minutes, so a late report never outranks a newer one.
 */
export class MailDraftFocus {
  private readonly holdsByEditor = new Map<string, Hold>();
  private readonly ordering = new Map<string, Ordering>();

  constructor(private readonly now = () => performance.now()) {}

  /**
   * `submittedRequestId` is set only while the editor shows, unchanged, the
   * content it already submitted under that id. Such a hold yields to its own
   * delivery (see {@link holds}); any edit sends a report without it.
   */
  report(
    editorId: string,
    sequence: number,
    draftKey: string | null,
    submittedRequestId?: string,
  ): void {
    if (
      !editorId ||
      editorId.length > 128 ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      (draftKey !== null && (!draftKey || draftKey.length > 4096)) ||
      (submittedRequestId !== undefined &&
        (draftKey === null || !submittedRequestId || submittedRequestId.length > 512))
    ) {
      throw new Error("Invalid composer focus report");
    }
    const now = this.now();
    // Insertion order is report order, so the oldest entries come first. Only
    // expired history goes before the comparison: evicting for room first could
    // forget this very editor and let its stale report through.
    dropExpired(this.ordering, (entry) => entry.seenAt + ORDERING_TTL_MS > now);
    const previous = this.ordering.get(editorId);
    if (previous && previous.sequence >= sequence) return;
    this.ordering.delete(editorId);
    makeRoom(this.ordering, MAX_ORDERING);
    this.ordering.set(editorId, { sequence, seenAt: now });

    this.holdsByEditor.delete(editorId);
    // Keep presence reads cheap even after a window has visited many tabs.
    dropExpired(this.holdsByEditor, (hold) => hold.expiresAt > now);
    // A release inserts nothing, so it must never evict another editor's hold.
    if (draftKey === null) return;
    makeRoom(this.holdsByEditor, MAX_HOLDS);
    this.holdsByEditor.set(editorId, {
      draftKey,
      ...(submittedRequestId !== undefined ? { submittedRequestId } : {}),
      expiresAt: now + FOCUS_TTL_MS,
    });
  }

  /**
   * Whether a live editor holds `draftKey`. A hold that shows an unchanged
   * submitted copy counts unless `submitted` confirms that request is already
   * queued or delivered: a message must never wait on its own copy. Each
   * editor is judged on its own, so another editor's new text still holds.
   */
  holds(draftKey: string, submitted?: (requestId: string) => boolean): boolean {
    const now = this.now();
    for (const hold of this.holdsByEditor.values()) {
      if (hold.draftKey !== draftKey || hold.expiresAt <= now) continue;
      if (hold.submittedRequestId !== undefined && submitted?.(hold.submittedRequestId)) continue;
      return true;
    }
    return false;
  }
}

/** Drop the oldest entries while they are stale. */
function dropExpired<T>(map: Map<string, T>, live: (entry: T) => boolean): void {
  while (map.size) {
    const [oldest, entry] = map.entries().next().value!;
    if (live(entry)) break;
    map.delete(oldest);
  }
}

/** Drop the oldest entries until there is room for one more. */
function makeRoom<T>(map: Map<string, T>, max: number): void {
  while (map.size >= max) map.delete(map.keys().next().value!);
}
