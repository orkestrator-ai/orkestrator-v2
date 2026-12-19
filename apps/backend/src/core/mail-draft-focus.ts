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

  report(editorId: string, sequence: number, draftKey: string | null): void {
    if (
      !editorId ||
      editorId.length > 128 ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1 ||
      (draftKey !== null && (!draftKey || draftKey.length > 4096))
    ) {
      throw new Error("Invalid composer focus report");
    }
    const now = this.now();
    // Insertion order is report order, so the oldest entries come first.
    prune(this.ordering, MAX_ORDERING, (entry) => entry.seenAt + ORDERING_TTL_MS > now);
    const previous = this.ordering.get(editorId);
    if (previous && previous.sequence >= sequence) return;
    this.ordering.delete(editorId);
    this.ordering.set(editorId, { sequence, seenAt: now });

    this.holdsByEditor.delete(editorId);
    // Keep presence reads cheap even after a window has visited many tabs.
    prune(this.holdsByEditor, MAX_HOLDS, (hold) => hold.expiresAt > now);
    if (draftKey !== null) {
      this.holdsByEditor.set(editorId, { draftKey, expiresAt: now + FOCUS_TTL_MS });
    }
  }

  holds(draftKey: string): boolean {
    const now = this.now();
    for (const hold of this.holdsByEditor.values()) {
      if (hold.draftKey === draftKey && hold.expiresAt > now) return true;
    }
    return false;
  }
}

/** Drop the oldest entries while they are stale or leave no room for one more. */
function prune<T>(map: Map<string, T>, max: number, live: (entry: T) => boolean): void {
  while (map.size) {
    const [oldest, entry] = map.entries().next().value!;
    if (live(entry) && map.size < max) break;
    map.delete(oldest);
  }
}
