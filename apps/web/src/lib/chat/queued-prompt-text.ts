import { extractMarkedAttachmentReferences } from "@orkestrator/protocol/initial-prompt-attachments";
import { foldMentionReferences } from "@orkestrator/protocol/mention-references";
import { parseRichInteractionPrompt } from "@orkestrator/protocol/rich-interactions";
import { stripUserCommandContext } from "@orkestrator/protocol/user-commands";
import { webAnnotationBriefLabel } from "@/lib/web-annotations/request-label";
import {
  parsePromptTranscriptReferences,
  type TranscriptAnnotation,
} from "./transcript-annotations";
import { userPromptDisplayText } from "./user-prompt-display";

/** An attachment a queued prompt carries, as the queue row shows it. */
export interface QueuedPromptAttachment {
  name: string;
  path?: string;
  type?: "image" | "file";
}

/** A quote a queued prompt carries, with its `@` mentions folded. */
export interface QueuedPromptQuote {
  text: string;
  comment?: string;
  /**
   * Collected inside a browser page: the comment is that page's content too,
   * never the user's own words.
   */
  fromPage?: boolean;
}

export interface QueuedPromptDisplay {
  /** What the row reads; empty for a prompt that is only attachments. */
  text: string;
  attachments: QueuedPromptAttachment[];
  quotes: QueuedPromptQuote[];
}

const TOOLTIP_QUOTE_CHARS = 200;

function quoted(text: string): string {
  return `“${text.trim()}”`;
}

function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > TOOLTIP_QUOTE_CHARS ? `${flat.slice(0, TOOLTIP_QUOTE_CHARS)}…` : flat;
}

/** A quote as it is shown, from the text and comment sent with the prompt. */
export function queuedPromptQuote(
  quote: Pick<TranscriptAnnotation, "text" | "comment" | "source">,
): QueuedPromptQuote {
  const comment = quote.comment.trim();
  return {
    text: foldMentionReferences(quote.text),
    ...(comment ? { comment: foldMentionReferences(comment) } : {}),
    ...(quote.source === "browser" ? { fromPage: true } : {}),
  };
}

/** What a row reads when the user typed no text: their comments, else the quotes. */
function quotesText(quotes: readonly QueuedPromptQuote[]): string {
  const comments = quotes.flatMap(({ comment, fromPage }) => (comment && !fromPage ? comment : []));
  return comments.length > 0
    ? comments.join(" · ")
    : quotes.map(({ text }) => quoted(text)).join(" ");
}

/**
 * What a queued or waiting prompt's row shows: what the user wrote, and what
 * goes with it. Everything Orkestrator adds for the agent is taken out with the
 * parsers the transcript uses, in its order (`parseNativeUserContent`), so the
 * same message reads the same in both places and a malformed or hand-written
 * tag stays visible in both. Editing or sending the item keeps the full text.
 *
 * With no typed text the row reads the user's comments on the quotes, and with
 * no comment either, the quotes. The structured attachments win when the row
 * has them; otherwise the files the path-reference block names are shown.
 */
export function queuedPromptDisplay(
  prompt: string,
  attachments?: readonly QueuedPromptAttachment[],
  options: {
    /** A web annotation request: its text is a brief for the agent, so it is named instead. */
    webAnnotation?: boolean;
  } = {},
): QueuedPromptDisplay {
  const source = stripUserCommandContext(prompt);
  const structured = attachments ? [...attachments] : [];
  const brief = options.webAnnotation ? webAnnotationBriefLabel(source) : null;
  if (brief) return { text: brief, attachments: structured, quotes: [] };
  const interaction = parseRichInteractionPrompt(source);
  if (interaction) {
    const { envelope, summary } = interaction;
    return {
      text: summary ? `${envelope.title}: ${summary}` : envelope.title,
      attachments: structured,
      quotes: [],
    };
  }
  const { cleanPrompt, references } = parsePromptTranscriptReferences(source);
  const marked = extractMarkedAttachmentReferences(cleanPrompt);
  const quotes = references.map((reference) =>
    queuedPromptQuote({
      text: reference.selectedText,
      comment: reference.userComment ?? "",
      source: reference.source,
    }),
  );
  const typed = userPromptDisplayText(marked.prompt, undefined, { mentionText: "plain" });
  return {
    text: typed.trim() ? typed : quotesText(quotes),
    attachments:
      structured.length > 0
        ? structured
        : marked.attachments.map(({ name, path }) => ({ name, path })),
    quotes,
  };
}

/** The one text that names a row: what it reads, else the files it carries. */
export function queuedPromptPreview(display: QueuedPromptDisplay): string {
  return display.text || display.attachments.map((attachment) => attachment.name).join(", ");
}

/** One quote as short lines: the passage, and whose note is on it. */
export function queuedPromptQuoteLines(quote: QueuedPromptQuote): {
  passage: string;
  note?: string;
} {
  const passage = quoted(excerpt(quote.text));
  if (!quote.comment) return { passage };
  return {
    passage,
    note: quote.fromPage
      ? `Note from the page: ${quoted(excerpt(quote.comment))}`
      : `Your comment: ${excerpt(quote.comment)}`,
  };
}

/** One quote in full words, for a tooltip or a screen reader. */
export function queuedPromptQuoteDescription(quote: QueuedPromptQuote): string {
  const { passage, note } = queuedPromptQuoteLines(quote);
  return note ? `${passage}\n${note}` : passage;
}

/**
 * The structured attachments a queued item carries, read defensively from its
 * stored record (`{ type, path, filename }`).
 */
export function queuedPromptAttachments(queued: unknown): QueuedPromptAttachment[] {
  if (!queued || typeof queued !== "object") return [];
  const candidates = (queued as { attachments?: unknown }).attachments;
  if (!Array.isArray(candidates)) return [];
  return candidates.flatMap((candidate): QueuedPromptAttachment[] => {
    if (!candidate || typeof candidate !== "object") return [];
    const attachment = candidate as Record<string, unknown>;
    const path = typeof attachment.path === "string" && attachment.path ? attachment.path : "";
    const name =
      typeof attachment.filename === "string" && attachment.filename
        ? attachment.filename
        : (path.split(/[\\/]/).at(-1) ?? "");
    return [
      {
        name: name || "attachment",
        ...(path ? { path } : {}),
        ...(attachment.type === "image" || attachment.type === "file"
          ? { type: attachment.type }
          : {}),
      },
    ];
  });
}

export { queuedPromptEditText } from "@orkestrator/protocol/initial-prompt-attachments";
