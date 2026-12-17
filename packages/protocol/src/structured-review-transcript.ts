/**
 * Which assistant text a transcript reader should show for a structured review
 * turn: streamed JSON drafts, review-package plans and trailing payloads are
 * withheld, and at most one accepted payload is retained.
 *
 * Pure and generic over the message shape, so every client that reads a
 * transcript makes the same decision about the same rows. Every other property
 * of a message or part is carried through untouched.
 */
import {
  isWithheldMachineOutput,
  jsonDocumentState,
  lastMachineJsonDocument,
} from "./structured-output.js";
import { parseJsonPayload, type JsonPayload } from "./transcript-json-payload.js";

/** The fields these filters read; only `text` parts' `content` is ever classified. */
export interface TranscriptMessageLike {
  role: string;
  content: string;
  parts: ReadonlyArray<{ type: string; content?: unknown }>;
}

/** The text of a `text` part; anything else is carried through unread. */
function textPartContent(part: TranscriptMessageLike["parts"][number]): string | null {
  return part.type === "text" && typeof part.content === "string" ? part.content : null;
}

/** Concatenated visible text, the `content` fallback some persisted adapters derive. */
function joinedText(parts: TranscriptMessageLike["parts"]): string {
  return parts
    .map(textPartContent)
    .filter((text): text is string => text !== null)
    .join("");
}

function isPayloadKind(value: string, kind: JsonPayload["kind"]): boolean {
  return parseJsonPayload(value)?.kind === kind;
}

function hasMessageContent(message: TranscriptMessageLike): boolean {
  return message.parts.length > 0 || message.content.length > 0;
}

interface PayloadPosition {
  messageIndex: number;
  partIndex?: number;
  /** A concatenated machine-output sequence is replaced by its final document. */
  replacement?: string;
}

function matchingPayload(
  value: string,
  kind: JsonPayload["kind"],
): { replacement?: string } | null {
  if (isPayloadKind(value, kind)) return {};
  const lastDocument = lastMachineJsonDocument(value);
  if (!lastDocument || !isPayloadKind(lastDocument, kind)) return null;
  return { replacement: lastDocument };
}

/**
 * The last payload of `kind` in the transcript, parsed: what
 * {@link showOnlyFinalPayloadMessage} would retain when asked to show it. The
 * caller decides whether that payload was accepted; this never does.
 */
export function finalTranscriptPayload<M extends TranscriptMessageLike>(
  messages: readonly M[],
  kind: JsonPayload["kind"],
): JsonPayload | null {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex]!;
    if (message.role !== "assistant") continue;
    for (let partIndex = message.parts.length - 1; partIndex >= 0; partIndex -= 1) {
      const text = textPartContent(message.parts[partIndex]!);
      const payload = text === null ? null : finalPayloadOf(text, kind);
      if (payload) return payload;
    }
    const payload = finalPayloadOf(message.content, kind);
    if (payload) return payload;
  }
  return null;
}

function finalPayloadOf(text: string, kind: JsonPayload["kind"]): JsonPayload | null {
  const match = matchingPayload(text, kind);
  if (!match) return null;
  const payload = parseJsonPayload(match.replacement ?? text);
  return payload?.kind === kind ? payload : null;
}

/** Remove every matching payload, or retain only the last one as authoritative. */
function showOnlyFinalPayloadMessage<M extends TranscriptMessageLike>(
  messages: M[],
  kind: JsonPayload["kind"],
  showFinal: boolean,
): M[] {
  let final: PayloadPosition | undefined;
  const payloadParts = new Map<string, { replacement?: string }>();
  const payloadContentMessages = new Map<number, { replacement?: string }>();

  messages.forEach((message, messageIndex) => {
    if (message.role !== "assistant") return;
    let foundPart = false;
    message.parts.forEach((part, partIndex) => {
      const text = textPartContent(part);
      if (text === null) return;
      const match = matchingPayload(text, kind);
      if (!match) return;
      foundPart = true;
      payloadParts.set(`${messageIndex}:${partIndex}`, match);
      final = { messageIndex, partIndex, ...match };
    });
    // Native providers normally duplicate the last text part into `content`.
    // Treat it as a fallback only when this message has no matching text part,
    // otherwise retaining both would duplicate the final payload again.
    const contentMatch = matchingPayload(message.content, kind);
    if (!foundPart && contentMatch) {
      payloadContentMessages.set(messageIndex, contentMatch);
      final = { messageIndex, ...contentMatch };
    } else if (foundPart && contentMatch) {
      payloadContentMessages.set(messageIndex, contentMatch);
    }
  });

  return messages.flatMap((message, messageIndex): M[] => {
    if (message.role !== "assistant") return [message];
    let partsChanged = false;
    const parts: M["parts"][number][] = message.parts.flatMap((part, partIndex) => {
      const match = payloadParts.get(`${messageIndex}:${partIndex}`);
      if (!match) return [part];
      if (!(showFinal && final?.messageIndex === messageIndex && final.partIndex === partIndex)) {
        partsChanged = true;
        return [];
      }
      if (match.replacement && match.replacement !== part.content) {
        partsChanged = true;
        return [{ ...part, content: match.replacement }];
      }
      return [part];
    });
    const contentIsPayload = payloadContentMessages.has(messageIndex);
    const keepContent =
      contentIsPayload &&
      showFinal &&
      final?.messageIndex === messageIndex &&
      final.partIndex === undefined;
    let content = contentIsPayload
      ? keepContent
        ? (payloadContentMessages.get(messageIndex)?.replacement ?? message.content)
        : ""
      : message.content;
    if (!contentIsPayload && partsChanged) {
      // Some persisted adapters derive `content` by concatenating every text
      // part rather than mirroring only the final one. Once a provisional
      // payload part is removed or replaced, rebuild that fallback as well so
      // transcript search or a content-only renderer cannot recover hidden JSON.
      content = joinedText(parts);
    }
    const filtered = { ...message, content, parts } as M;
    return hasMessageContent(filtered) ? [filtered] : [];
  });
}

/**
 * Withhold every agent text block that is a JSON document rather than prose.
 *
 * A schema-constrained turn is answered with one JSON document, and providers
 * that write it into the text channel — Codex, Cursor, and Grok — also emit
 * longer and longer *drafts* of it as their progress updates. A draft is not a
 * recognized payload (it is usually still streaming, and even when finished it
 * is a provisional report the workflow has not accepted), so nothing else
 * filters it and the reader gets a screen of raw JSON where the commentary
 * should be.
 *
 * Applied after {@link showOnlyFinalStructuredReviewMessage}, which handles the
 * documents that do validate. This is deliberately shape-based rather than
 * schema-based: it withholds a document the moment it opens, long before
 * enough of it exists to validate against anything.
 *
 * `retainPayloadKind` names the contract a preceding `showOnlyFinal*` pass owns.
 * That pass has already made an explicit keep-or-drop decision about every
 * payload of that kind, so anything of it still present was kept deliberately —
 * withholding it here would silently undo a caller's `showFinal: true`. Every
 * other document, including arbitrary JSON that happens to parse, stays subject
 * to withholding: no filter claimed it, so nothing has vouched for it.
 */
export function hideMachineOutputText<M extends TranscriptMessageLike>(
  messages: M[],
  options: {
    retainPayloadKind?: JsonPayload["kind"];
    /** ACP-style providers can append the final dataset to a prose text part. */
    stripTrailingPayload?: boolean;
    /**
     * Extra first-keys that identify a same-line *streaming* draft. Complete
     * same-line documents are classified by schema, not by property order.
     */
    trailingPayloadRootKeys?: readonly string[];
    /** Replace the default standalone-document withhold. */
    withholdStandaloneText?: (text: string) => boolean;
  } = {},
): M[] {
  const { retainPayloadKind, stripTrailingPayload = false, withholdStandaloneText } = options;
  const trailingKeys = trailingPayloadRootKeySet(options.trailingPayloadRootKeys);
  const isWithheld = (text: string): boolean => {
    if (withholdStandaloneText) return withholdStandaloneText(text);
    if (!isWithheldMachineOutput(text)) return false;
    return retainPayloadKind === undefined || !isPayloadKind(text, retainPayloadKind);
  };
  const visibleText = (text: string): string => {
    if (isWithheld(text)) return "";
    return stripTrailingPayload ? withoutTrailingJsonPayload(text, trailingKeys) : text;
  };
  return messages.flatMap((message): M[] => {
    if (message.role !== "assistant") return [message];
    let partsChanged = false;
    const parts: M["parts"][number][] = [];
    for (const part of message.parts) {
      const text = textPartContent(part);
      if (text === null) {
        parts.push(part);
        continue;
      }
      const content = visibleText(text);
      if (content === text) {
        parts.push(part);
        continue;
      }
      partsChanged = true;
      if (content) parts.push({ ...part, content });
    }
    // `content` mirrors the provider's last text part, so it is withheld on the
    // same terms; a message rendered from `content` alone would otherwise put
    // the document straight back on screen.
    let content = visibleText(message.content);
    if (partsChanged && content === message.content) {
      // Persisted pipeline adapters can concatenate every text part into
      // `content`, so a prose update followed by machine output is neither a
      // standalone document nor safe to retain verbatim. Once a part was
      // withheld, rebuild this fallback from the surviving visible text.
      content = joinedText(parts);
    }
    if (!partsChanged && content === message.content) {
      return [message];
    }
    const filtered = { ...message, content, parts } as M;
    return hasMessageContent(filtered) ? [filtered] : [];
  });
}

const TRAILING_PAYLOAD_SCAN_CHARS = 1024 * 1024;
const TRAILING_PAYLOAD_SCAN_CANDIDATES = 256;
const KNOWN_REVIEW_PAYLOAD_ROOT_KEYS = new Set([
  "complete",
  "headRef",
  "issues",
  "reportIndex",
  "reviewScope",
  "status",
  "validation",
  "verdict",
]);

/** First keys a streaming review-package plan or preparation result may open with. */
export const REVIEW_PACKAGE_PLAN_ROOT_KEYS = [
  "headRef",
  "commands",
  "limitations",
  "validation",
  "uncommittedFiles",
] as const;

function trailingPayloadRootKeySet(extra?: readonly string[]): ReadonlySet<string> {
  if (!extra || extra.length === 0) return KNOWN_REVIEW_PAYLOAD_ROOT_KEYS;
  const keys = new Set(KNOWN_REVIEW_PAYLOAD_ROOT_KEYS);
  for (const key of extra) keys.add(key);
  return keys;
}

function unfencedJsonCandidate(candidate: string): string {
  const trimmed = candidate.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  return trimmed
    .replace(/^```(?:json[5c]?)?[ \t]*\r?\n/i, "")
    .replace(/\r?\n?```$/, "")
    .trim();
}

function hasKnownReviewPayloadRoot(candidate: string, keys: ReadonlySet<string>): boolean {
  const json = unfencedJsonCandidate(candidate);
  const firstKey = /^\{\s*"([^"]+)"\s*:/.exec(json)?.[1];
  return firstKey !== undefined && keys.has(firstKey);
}

function tryParseJsonObject(candidate: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(unfencedJsonCandidate(candidate));
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

function looksLikeReviewPackagePlan(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const hasHeadRef = typeof record.headRef === "string" && record.headRef.length > 0;
  const hasCommands = Array.isArray(record.commands);
  const hasLimitations = Array.isArray(record.limitations);
  if (hasHeadRef && (hasCommands || hasLimitations)) return true;
  return (
    Array.isArray(record.validation) && Array.isArray(record.uncommittedFiles) && hasLimitations
  );
}

/** True when a text block is, or is becoming, a review-package plan. */
export function looksLikeReviewPackagePlanText(text: string): boolean {
  const document = lastMachineJsonDocument(text);
  if (document) {
    try {
      if (looksLikeReviewPackagePlan(JSON.parse(document))) return true;
    } catch {
      // The recovered document can still be a streaming draft.
    }
  }
  return hasKnownReviewPayloadRoot(text, new Set(REVIEW_PACKAGE_PLAN_ROOT_KEYS));
}

/**
 * Withhold review-package JSON without redacting earlier implementation dumps
 * on a reused build or fix transcript.
 */
export function hideReviewPackagePlanText<M extends TranscriptMessageLike>(messages: M[]): M[] {
  return hideMachineOutputText(messages, {
    stripTrailingPayload: true,
    trailingPayloadRootKeys: REVIEW_PACKAGE_PLAN_ROOT_KEYS,
    withholdStandaloneText: (text) =>
      isWithheldMachineOutput(text) && looksLikeReviewPackagePlanText(text),
  });
}

function hasLineBreakBefore(text: string, index: number): boolean {
  let cursor = index - 1;
  while (cursor >= 0 && /[ \t\r\n]/.test(text[cursor]!)) cursor -= 1;
  return /[\r\n]/.test(text.slice(cursor + 1, index));
}

function isNonEmptyJsonDocument(candidate: string): boolean {
  const document = lastMachineJsonDocument(candidate);
  if (!document) return false;
  try {
    const value: unknown = JSON.parse(document);
    if (Array.isArray(value)) return value.length > 0;
    return value !== null && typeof value === "object" && Object.keys(value).length > 0;
  } catch {
    return false;
  }
}

/**
 * Remove a structured JSON value appended to prose in the same provider text
 * part, including an incomplete streaming draft. Ordinary sentence-ending
 * values stay visible: a candidate must either begin on a new line or expose a
 * known review-workflow root key. Complete values must also be non-empty.
 *
 * The scan is bounded and fails open. Streaming candidates are classified by
 * delimiter state and never sent through JSON.parse. A complete same-line
 * document is stripped when it is a review-package plan, regardless of key
 * order; other same-line values still need a known first key.
 */
function withoutTrailingJsonPayload(
  text: string,
  keys: ReadonlySet<string> = KNOWN_REVIEW_PAYLOAD_ROOT_KEYS,
): string {
  const trimmed = text.trimEnd();
  const firstCandidate = Math.max(0, trimmed.length - TRAILING_PAYLOAD_SCAN_CHARS);
  let candidates = 0;
  for (let index = firstCandidate; index < trimmed.length; index += 1) {
    const character = trimmed[index];
    const isFence =
      character === "`" &&
      trimmed.startsWith("```", index) &&
      (index === 0 || trimmed[index - 1] === "\n");
    if (character !== "{" && character !== "[" && !isFence) continue;
    if (index > 0 && !/\s/.test(trimmed[index - 1]!)) continue;
    candidates += 1;
    if (candidates > TRAILING_PAYLOAD_SCAN_CANDIDATES) return text;
    const candidate = trimmed.slice(index);
    const state = jsonDocumentState(candidate);
    if (state === "not-json") continue;
    if (!hasLineBreakBefore(trimmed, index)) {
      if (state === "complete") {
        const parsed = tryParseJsonObject(candidate);
        if (
          !(parsed && looksLikeReviewPackagePlan(parsed)) &&
          !hasKnownReviewPayloadRoot(candidate, KNOWN_REVIEW_PAYLOAD_ROOT_KEYS)
        ) {
          continue;
        }
      } else if (!hasKnownReviewPayloadRoot(candidate, keys)) {
        continue;
      }
    }
    if (state === "complete" && !isNonEmptyJsonDocument(candidate)) continue;
    const unfinished = unfencedJsonCandidate(candidate);
    if (state === "incomplete" && unfinished.slice(1).trim().length === 0) continue;
    return trimmed.slice(0, index).trimEnd();
  }
  return text;
}

/**
 * Retain only an accepted historical review's final structured report.
 * Current reports render through the dedicated pipeline-owned report view.
 */
export function showOnlyFinalStructuredReviewMessage<M extends TranscriptMessageLike>(
  messages: M[],
  showFinal: boolean,
): M[] {
  return showOnlyFinalPayloadMessage(messages, "structured-review", showFinal);
}

/**
 * Keep at most the completed turn's last verification verdict.
 *
 * A tool-using provider can emit several agent messages in one turn. The
 * verification prompt used to force every one of those progress messages into
 * the verdict schema, so a provisional `complete: false` looked like a real
 * failed validation. Provider activity is not authority: pause and cancellation
 * also make a session idle. The caller shows the last payload only after the
 * backend has accepted that request's structured result.
 */
export function showOnlyFinalVerificationMessage<M extends TranscriptMessageLike>(
  messages: M[],
  showFinal: boolean,
): M[] {
  return showOnlyFinalPayloadMessage(messages, "verification", showFinal);
}
