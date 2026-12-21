/**
 * The small, code-only reading of a provider's question text used by the
 * question cards (`QuestionText`).
 *
 * Only two constructs are recognised, both following CommonMark: fenced code
 * blocks (``` or ~~~, three or more, indented at most three spaces) and inline
 * code spans (a backtick run closed by a run of the same length). Everything
 * else, Markdown images, links, emphasis, headings and list markers included,
 * stays literal text. A question is untrusted provider input, and a full
 * Markdown render would let it load remote images or resolve local media
 * outside the environment that asked it.
 */
import { parseFenceInfo, type FenceInfo } from "./rich-markdown/fence-info";

export type QuestionTextSpan = { kind: "text"; text: string } | { kind: "code"; text: string };

export interface QuestionTextFence {
  kind: "fence";
  /** Fence body as authored, without the fence lines or their indentation. */
  source: string;
  info: FenceInfo;
  /** The fence has its own closing delimiter. */
  closed: boolean;
}

export type QuestionTextBlock = { kind: "text"; spans: QuestionTextSpan[] } | QuestionTextFence;

const FENCE_OPEN = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const LINE_BREAK = /\r\n|\r|\n/;

/** Split question text into literal text blocks and fenced code blocks. */
export function parseQuestionText(text: string): QuestionTextBlock[] {
  if (!text.includes("```") && !text.includes("~~~")) {
    return [{ kind: "text", spans: inlineCodeSpans(text) }];
  }
  const lines = text.split(LINE_BREAK);
  const blocks: QuestionTextBlock[] = [];
  let pending: string[] = [];
  const flushText = () => {
    const body = trimBlankLines(pending);
    pending = [];
    if (body !== null) blocks.push({ kind: "text", spans: inlineCodeSpans(body) });
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const open = FENCE_OPEN.exec(line);
    // A backtick fence's info string cannot contain a backtick.
    if (!open || (open[2]![0] === "`" && open[3]!.includes("`"))) {
      pending.push(line);
      continue;
    }
    flushText();
    const indent = open[1]!.length;
    const marker = open[2]!;
    const close = new RegExp(`^ {0,3}\\${marker[0]}{${marker.length},}[ \\t]*$`);
    const body: string[] = [];
    let closed = false;
    for (index++; index < lines.length; index++) {
      const bodyLine = lines[index]!;
      if (close.test(bodyLine)) {
        closed = true;
        break;
      }
      body.push(stripIndent(bodyLine, indent));
    }
    const info = open[3]!.trim();
    const space = info.search(/\s/);
    blocks.push({
      kind: "fence",
      source: body.join("\n"),
      info: parseFenceInfo(
        space < 0 ? info : info.slice(0, space),
        space < 0 ? null : info.slice(space + 1),
      ),
      closed,
    });
  }
  flushText();
  return blocks.length > 0 ? blocks : [{ kind: "text", spans: [] }];
}

/**
 * The question as one line of plain words, for accessible names: inline code
 * without its backticks, fenced blocks left out. Falls back when nothing but
 * code is left, and is bounded so a long prompt cannot become a long name.
 */
export function questionPlainText(text: string, fallback: string, maxLength = 160): string {
  const words = parseQuestionText(text)
    .flatMap((block) => (block.kind === "text" ? block.spans.map((span) => span.text) : [" "]))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (!words) return fallback;
  return words.length > maxLength ? `${words.slice(0, maxLength - 1).trimEnd()}…` : words;
}

/** Inline code spans; an unmatched backtick run stays literal text. */
export function inlineCodeSpans(text: string): QuestionTextSpan[] {
  const spans: QuestionTextSpan[] = [];
  let plain = "";
  let position = 0;
  while (position < text.length) {
    const start = text.indexOf("`", position);
    if (start < 0) {
      plain += text.slice(position);
      break;
    }
    plain += text.slice(position, start);
    const run = backtickRun(text, start);
    const close = closingRun(text, start + run, run);
    if (close < 0) {
      plain += "`".repeat(run);
      position = start + run;
      continue;
    }
    let code = text.slice(start + run, close).replace(/\r\n|\r|\n/g, " ");
    if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) {
      code = code.slice(1, -1);
    }
    if (plain) spans.push({ kind: "text", text: plain });
    plain = "";
    spans.push({ kind: "code", text: code });
    position = close + run;
  }
  if (plain) spans.push({ kind: "text", text: plain });
  return spans;
}

function backtickRun(text: string, start: number): number {
  let end = start;
  while (text[end] === "`") end++;
  return end - start;
}

function closingRun(text: string, from: number, length: number): number {
  let position = from;
  while (position < text.length) {
    const start = text.indexOf("`", position);
    if (start < 0) return -1;
    const run = backtickRun(text, start);
    if (run === length) return start;
    position = start + run;
  }
  return -1;
}

function stripIndent(line: string, indent: number): string {
  let removed = 0;
  while (removed < indent && line[removed] === " ") removed++;
  return line.slice(removed);
}

/** The lines joined, without blank lines at either end, or null when nothing is left. */
function trimBlankLines(lines: readonly string[]): string | null {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start]!.trim()) start++;
  while (end > start && !lines[end - 1]!.trim()) end--;
  return start < end ? lines.slice(start, end).join("\n") : null;
}
