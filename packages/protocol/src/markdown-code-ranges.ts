/**
 * Where a Markdown document holds code: fenced blocks, indented blocks and
 * inline code spans, as CommonMark reads them inside block quotes and list
 * items. Callers use it to leave text the author quoted as code alone.
 *
 * It follows the block rules that decide what is code and no others: raw HTML
 * and tables are read as paragraphs. Every step is linear in the text, since
 * it runs while a transcript row renders.
 */

/** A half-open `[start, end)` range of character offsets. */
export type TextRange = [start: number, end: number];

/** Nesting past this is read as paragraph text, which bounds the work per line. */
const MAX_CONTAINERS = 64;

/** A list item's `indent` is the columns its content is indented by; null is a block quote. */
interface Container {
  indent: number | null;
}

const LIST_MARKER = /(?:[-+*]|(\d{1,9})[.)])(?=[ \t]|$)/y;
const FENCE_OPEN = /`{3,}(?=[^`]*$)|~{3,}/y;
const FENCE_CLOSE = /(`{3,}|~{3,})[ \t]*$/y;
const THEMATIC_BREAK = /(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/y;
const HEADING = /#{1,6}(?=[ \t]|$)/y;
const SETEXT_UNDERLINE = /(?:=+|-+)[ \t]*$/y;

/** Reads one line by columns, so a tab can be used up by more than one container. */
class LineCursor {
  private position = 0;
  private column = 0;
  /** Columns of an already passed tab that are not used up yet. */
  private carry = 0;

  constructor(private readonly line: string) {}

  /** Columns of whitespace before the next character. */
  indent(): number {
    let column = this.column + this.carry;
    for (let index = this.position; index < this.line.length; index += 1) {
      const char = this.line[index];
      if (char === " ") column += 1;
      else if (char === "\t") column += 4 - (column % 4);
      else break;
    }
    return column - this.column;
  }

  skipColumns(count: number): void {
    let left = count;
    while (left > 0) {
      if (this.carry > 0) {
        const used = Math.min(this.carry, left);
        this.carry -= used;
        this.column += used;
        left -= used;
      } else if (this.line[this.position] === " ") {
        this.position += 1;
        this.column += 1;
        left -= 1;
      } else if (this.line[this.position] === "\t") {
        this.position += 1;
        this.carry = 4 - (this.column % 4);
      } else return;
    }
  }

  skipCharacters(count: number): void {
    this.position += count;
    this.column += count;
  }

  /** The next character that is not indentation. */
  nextVisible(): string | undefined {
    let index = this.position;
    while (this.line[index] === " " || this.line[index] === "\t") index += 1;
    return this.line[index];
  }

  match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.position;
    return pattern.exec(this.line);
  }
}

/** The code ranges of `text`, in order and never overlapping. */
export function markdownCodeRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  const containers: Container[] = [];
  let fence: { marker: string; start: number } | null = null;
  let paragraph: TextRange | null = null;
  /** An item with no content on its own line: a blank line after it ends it. */
  let emptyItem: Container | null = null;
  const closeParagraph = () => {
    if (paragraph) appendInlineCodeRanges(text, paragraph[0], paragraph[1], ranges);
    paragraph = null;
  };

  for (let start = 0, next = 0; start <= text.length; start = next) {
    const newline = text.indexOf("\n", start);
    const end = newline < 0 ? text.length : newline;
    next = end + 1;
    const line = text.slice(start, text[end - 1] === "\r" && end > start ? end - 1 : end);
    const cursor = new LineCursor(line);

    // The containers this line continues.
    let depth = 0;
    for (; depth < containers.length; depth += 1) {
      const { indent } = containers[depth]!;
      const width = cursor.indent();
      if (indent === null) {
        if (!skipQuoteMarker(cursor, width)) break;
      } else if (width >= indent) cursor.skipColumns(indent);
      else if (cursor.nextVisible() !== undefined || containers[depth] === emptyItem) break;
    }

    emptyItem = null;

    if (fence) {
      if (depth === containers.length) {
        const width = cursor.indent();
        cursor.skipColumns(width);
        const close = width < 4 ? cursor.match(FENCE_CLOSE)?.[1] : undefined;
        if (close?.startsWith(fence.marker)) {
          ranges.push([fence.start, end]);
          fence = null;
        }
        continue;
      }
      // The quote or list item holding the fence ended, and the fence with it.
      ranges.push([fence.start, start - 1]);
      fence = null;
    }

    // The containers this line opens. Opening one ends any open paragraph.
    let width = cursor.indent();
    while (width < 4 && depth < MAX_CONTAINERS) {
      const interrupted: boolean = paragraph !== null && depth === containers.length;
      let opened: Container | null = null;
      if (skipQuoteMarker(cursor, width)) opened = { indent: null };
      else {
        cursor.skipColumns(width);
        if (cursor.match(THEMATIC_BREAK)) break;
        const marker = cursor.match(LIST_MARKER);
        if (!marker) break;
        const empty = marker.index + marker[0].length >= line.trimEnd().length;
        // Only a non-empty item, numbered from 1, may interrupt a paragraph.
        if (interrupted && (empty || (marker[1] !== undefined && Number(marker[1]) !== 1))) break;
        cursor.skipCharacters(marker[0].length);
        const gap = cursor.indent();
        const padding = empty || gap > 4 ? 1 : gap;
        cursor.skipColumns(padding);
        opened = { indent: width + marker[0].length + padding };
        if (empty) emptyItem = opened;
      }
      closeParagraph();
      containers.length = depth;
      containers.push(opened);
      depth += 1;
      width = cursor.indent();
    }

    cursor.skipColumns(width);
    if (cursor.nextVisible() === undefined) {
      closeParagraph();
      containers.length = depth;
      continue;
    }
    if (width < 4) {
      const open = cursor.match(FENCE_OPEN);
      if (open) {
        closeParagraph();
        containers.length = depth;
        fence = { marker: open[0], start };
        continue;
      }
      const heading = cursor.match(HEADING) !== null;
      const ownLine =
        heading ||
        cursor.match(THEMATIC_BREAK) !== null ||
        (paragraph !== null &&
          depth === containers.length &&
          cursor.match(SETEXT_UNDERLINE) !== null);
      if (ownLine) {
        closeParagraph();
        containers.length = depth;
        if (heading) appendInlineCodeRanges(text, start, end, ranges);
        continue;
      }
    } else if (paragraph === null) {
      containers.length = depth;
      ranges.push([start, end]);
      continue;
    }
    // Paragraph text. A line that continues an open paragraph stays in its
    // containers even without their markers (CommonMark's lazy continuation).
    if (paragraph === null) {
      containers.length = depth;
      paragraph = [start, end];
    } else (paragraph as TextRange)[1] = end;
  }
  if (fence) ranges.push([fence.start, text.length]);
  closeParagraph();
  return ranges;
}

function skipQuoteMarker(cursor: LineCursor, indent: number): boolean {
  if (indent > 3 || cursor.nextVisible() !== ">") return false;
  cursor.skipColumns(indent);
  cursor.skipCharacters(1);
  cursor.skipColumns(1);
  return true;
}

/**
 * Code spans of one paragraph: a run of backticks closed by the next run of the
 * same length. A backslash escapes a backtick only outside a span.
 */
function appendInlineCodeRanges(text: string, from: number, to: number, ranges: TextRange[]): void {
  const source = text.slice(from, to);
  const runEnd = (start: number) => {
    let end = start;
    while (source[end] === "`") end += 1;
    return end;
  };
  // Where runs of each length start. `next` only moves forwards, so pairing
  // every run costs one pass however many there are.
  const runs = new Map<number, { starts: number[]; next: number }>();
  for (let start = source.indexOf("`"); start >= 0;) {
    const end = runEnd(start);
    const sameLength = runs.get(end - start);
    if (sameLength) sameLength.starts.push(start);
    else runs.set(end - start, { starts: [start], next: 0 });
    start = source.indexOf("`", end);
  }
  if (runs.size === 0) return;
  for (let index = 0; index < source.length;) {
    if (source[index] === "\\") {
      index += 2;
      continue;
    }
    if (source[index] !== "`") {
      index += 1;
      continue;
    }
    const end = runEnd(index);
    const closers = runs.get(end - index);
    while (closers && closers.next < closers.starts.length && closers.starts[closers.next]! < end)
      closers.next += 1;
    const closer = closers?.starts[closers.next];
    if (closer === undefined) {
      index = end;
      continue;
    }
    const close = closer + (end - index);
    ranges.push([from + index, from + close]);
    index = close;
  }
}
