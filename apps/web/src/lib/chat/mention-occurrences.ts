import type { FileMention } from "@/types";
import { isEnvironmentMention, isProjectMention } from "./environment-mentions";

interface MentionOccurrence {
  start: number;
  end: number;
  mention: FileMention;
}

export function mentionOccurrences(
  text: string,
  mentions: readonly FileMention[],
  tokenFor: (mention: FileMention) => string,
  textOffset = 0,
  legacyFileSuffix = "",
): MentionOccurrence[] {
  const occurrences: MentionOccurrence[] = [];
  const legacy = new Map<string, FileMention>();
  const ambiguous = new Set<string>();
  for (const mention of mentions) {
    const token = tokenFor(mention);
    if (mention.start === undefined) {
      if (legacy.has(token)) ambiguous.add(token);
      else legacy.set(token, mention);
      continue;
    }
    if (!Number.isInteger(mention.start)) continue;
    const start = mention.start - textOffset;
    if (start >= 0 && text.startsWith(token, start)) {
      occurrences.push({ start, end: start + token.length, mention });
    }
  }

  // Old drafts stored targets without occurrences. Keep legacy file links,
  // and recover a directory entry only for one standalone, unambiguous token.
  if (legacy.size > 0) {
    const tokens = Array.from(legacy.keys()).sort((a, b) => b.length - a.length);
    const matcher = new RegExp(
      tokens
        .map((token) => {
          const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const candidate = legacy.get(token)!;
          return isEnvironmentMention(candidate) || isProjectMention(candidate)
            ? `(?<!\\S)${escaped}(?!\\S)`
            : escaped + legacyFileSuffix;
        })
        .join("|"),
      "g",
    );
    const matches = Array.from(text.matchAll(matcher));
    const repeated = new Set<string>();
    const seen = new Set<string>();
    for (const [token] of matches) {
      if (seen.has(token)) repeated.add(token);
      seen.add(token);
    }
    for (const match of matches) {
      const token = match[0];
      const mention = legacy.get(token)!;
      const start = match.index;
      if (
        (isEnvironmentMention(mention) || isProjectMention(mention)) &&
        (ambiguous.has(token) || repeated.has(token))
      )
        continue;
      if (
        occurrences.some(
          (span) =>
            span.mention.start !== undefined &&
            span.start < start + token.length &&
            span.end > start,
        )
      )
        continue;
      occurrences.push({ start, end: start + token.length, mention });
    }
  }
  occurrences.sort((a, b) => a.start - b.start);
  let end = 0;
  return occurrences.filter((occurrence) => {
    if (occurrence.start < end) return false;
    end = occurrence.end;
    return true;
  });
}

export function fileMentionToken(mention: FileMention): string {
  return `@${mention.filename}`;
}

export function replaceMentionOccurrences(
  text: string,
  mentions: readonly FileMention[],
  tokenFor: (mention: FileMention) => string,
  replacement: (mention: FileMention) => string | null,
  textOffset = 0,
  legacyFileSuffix = "",
): string {
  let result = "";
  let end = 0;
  for (const span of mentionOccurrences(text, mentions, tokenFor, textOffset, legacyFileSuffix)) {
    result +=
      text.slice(end, span.start) + (replacement(span.mention) ?? text.slice(span.start, span.end));
    end = span.end;
  }
  return result + text.slice(end);
}

/** Preserve selections outside an edit, shifting those that come after it. */
export function mentionsAfterEdit(
  mentions: readonly FileMention[],
  start: number,
  end: number,
  insertedLength: number,
  tokenFor = fileMentionToken,
): FileMention[] {
  return mentions.flatMap((mention) => {
    if (mention.start === undefined) return [mention];
    if (mention.start + tokenFor(mention).length <= start) return [mention];
    if (mention.start < end) return [];
    return [{ ...mention, start: mention.start + start + insertedLength - end }];
  });
}

export function findMentionTokenRange(
  text: string,
  cursorPosition: number,
): { start: number; end: number } | null {
  const cursor = Math.max(0, Math.min(cursorPosition, text.length));
  if (cursor === 0) return null;

  const atStart = text.lastIndexOf("@", cursor - 1);
  if (atStart === -1 || /\s|@/.test(text.slice(atStart + 1, cursor))) return null;

  const tokenAfterCursor = text.slice(cursor).match(/^[^\s@]*/)?.[0] ?? "";
  return { start: atStart, end: cursor + tokenAfterCursor.length };
}
