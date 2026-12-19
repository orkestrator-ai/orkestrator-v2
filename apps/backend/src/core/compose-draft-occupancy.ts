import type { PersistedNativeAgentSession, PersistedPromptQueue } from "./models.js";
import type { StorageService } from "./storage/service.js";

/**
 * Whether a persisted draft occupies the composer for transfers and sign-in recovery.
 * Automatic queue delivery uses live editor focus instead.
 *
 * Unknown and malformed shapes fail closed. `annotations` is optional for
 * drafts written by older renderers, but when present it must be an array and
 * any entry means the composer is occupied.
 */
export function composeDraftHoldsQueue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (!value || typeof value !== "object" || Array.isArray(value)) return true;
  const draft = value as Record<string, unknown>;
  if (typeof draft.text !== "string") return true;
  if (!Array.isArray(draft.mentions) || !Array.isArray(draft.attachments)) return true;
  if (draft.annotations !== undefined && !Array.isArray(draft.annotations)) return true;
  return (
    draft.text.trim().length > 0 ||
    draft.mentions.length > 0 ||
    draft.attachments.length > 0 ||
    (Array.isArray(draft.annotations) && draft.annotations.length > 0)
  );
}

/**
 * Whether a live native editor holds this tab's queue. An editor showing, unchanged,
 * a copy it already submitted reports that request id with its focus; that
 * editor alone yields once the request is queued or delivered, because a
 * message must never wait on its own copy. Any other focused editor, or the
 * same one after an edit, still holds. The saved draft is not consulted: it
 * lags the editor and can name an earlier submission than the one on screen.
 */
export function nativeDraftHoldsQueue(
  storage: Pick<StorageService, "mailDraftFocus">,
  draftKey: string,
  queue: PersistedPromptQueue | null,
  session: PersistedNativeAgentSession | null,
): boolean {
  return storage.mailDraftFocus.holds(
    draftKey,
    (submitted) =>
      queue?.inFlight?.requestId === submitted ||
      queue?.messages.some(
        (message) =>
          typeof message === "object" &&
          message !== null &&
          "id" in message &&
          message.id === submitted,
      ) === true ||
      session?.dispatchedRequestIds?.includes(submitted) === true,
  );
}
