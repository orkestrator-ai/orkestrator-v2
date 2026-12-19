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
 * The request id a persisted native composer draft says it already submitted.
 *
 * A native composer records the id of a send in the draft's `metadata` before
 * it dispatches, and clears the draft once the send is answered. A draft still
 * naming an id therefore belongs to that submission, not to a new message.
 */
export function composeDraftSubmittedRequestId(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const metadata = (value as Record<string, unknown>).metadata;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const requestId = (metadata as Record<string, unknown>).requestId;
  return typeof requestId === "string" && requestId.trim().length > 0 ? requestId : undefined;
}

/**
 * A live editor can hold the queue before its first save. Only read storage
 * to recognize a submitted copy left behind after a busy send. A request
 * already queued or delivered must never wait on its own copy.
 */
export function nativeDraftHoldsQueue(
  storage: Pick<StorageService, "mailDraftFocus" | "readComposeDraft">,
  draftKey: string,
  queue: PersistedPromptQueue | null,
  session: PersistedNativeAgentSession | null,
): boolean {
  if (!storage.mailDraftFocus.holds(draftKey)) return false;
  const submitted = composeDraftSubmittedRequestId(storage.readComposeDraft(draftKey)?.value);
  if (!submitted) return true;
  return (
    queue?.inFlight?.requestId !== submitted &&
    !queue?.messages.some(
      (message) =>
        typeof message === "object" &&
        message !== null &&
        "id" in message &&
        message.id === submitted,
    ) &&
    !session?.dispatchedRequestIds?.includes(submitted)
  );
}
