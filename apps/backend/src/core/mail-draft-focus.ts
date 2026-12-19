/** Focus belongs to a live editor. It must never survive a backend restart. */
const FOCUS_TTL_MS = 12_000;
const MAX_EDITORS = 256;

interface Editor {
  sequence: number;
  draftKey: string | null;
  expiresAt: number;
}

/** Shared by native and tmux mail on one backend, independent of draft persistence. */
export class MailDraftFocus {
  private readonly editors = new Map<string, Editor>();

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
    const previous = this.editors.get(editorId);
    if (previous && previous.sequence >= sequence) return;

    // Retain a release briefly too, so a delayed renewal cannot undo it.
    this.editors.delete(editorId);
    // Insertion order is expiry order. Keep presence reads cheap even after
    // a window has visited many tabs.
    while (this.editors.size) {
      const [oldest, editor] = this.editors.entries().next().value!;
      if (editor.expiresAt > now && this.editors.size < MAX_EDITORS) break;
      this.editors.delete(oldest);
    }
    this.editors.set(editorId, { sequence, draftKey, expiresAt: now + FOCUS_TTL_MS });
  }

  holds(draftKey: string): boolean {
    const now = this.now();
    for (const editor of this.editors.values()) {
      if (editor.draftKey === draftKey && editor.expiresAt > now) return true;
    }
    return false;
  }
}
