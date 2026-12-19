import { createClaudeTmuxStateKey } from "@orkestrator/protocol/tmux-prompt";

/** The compose draft key a Claude tmux tab's editor reports focus under. */
export function claudeTmuxDraftKey(environmentId: string, tabId: string): string {
  return `claude-tmux:${environmentId}:${encodeURIComponent(createClaudeTmuxStateKey(environmentId, tabId))}`;
}

/**
 * Thrown by a queued tmux submission that a focused draft withdrew under the
 * tmux locks, before anything was pasted. Definite: nothing reached the pane.
 */
export class TmuxSubmitHeldByDraftError extends Error {
  override readonly name = "TmuxSubmitHeldByDraftError";
  constructor() {
    super("A focused draft holds this tab's input; nothing was typed");
  }
}

/** True for {@link TmuxSubmitHeldByDraftError}, including across a rethrow that kept its name. */
export function isTmuxSubmitHeldByDraft(error: unknown): boolean {
  return (
    error instanceof TmuxSubmitHeldByDraftError ||
    (error instanceof Error && error.name === "TmuxSubmitHeldByDraftError")
  );
}
