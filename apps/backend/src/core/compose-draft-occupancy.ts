/**
 * Whether a persisted compose draft must hold background work behind the user.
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
