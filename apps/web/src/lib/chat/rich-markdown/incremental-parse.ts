/**
 * Completed-prefix reuse for streaming Markdown.
 *
 * A streaming answer re-renders up to 20 times a second
 * (`MARKDOWN_POLICY.maxStreamingUpdatesPerSecond`), and running the whole
 * pipeline over a long answer costs tens of milliseconds, growing with its
 * length. Everything before the last block boundary that is proven safe cannot
 * change while text is appended after it, so it runs through the pipeline once
 * and its React elements are kept. React skips an element it has already
 * rendered, so only the tail costs anything per update.
 *
 * Correctness comes first and is conservative:
 *
 * - A block boundary is the start of a line that follows a blank line, outside
 *   any fenced code, whose first character cannot continue or join the block
 *   before it (no indentation, list marker, block quote, table row, HTML or
 *   bracket). Rendering both sides on their own gives the same output as
 *   rendering the whole, which the equivalence tests check for every prefix of
 *   their fixtures.
 * - An item boundary is the start of an unindented list item that continues a
 *   tight list (one with no blank line between or inside its items): a long
 *   list with no blank lines would otherwise offer no boundary at all, and
 *   every update would parse all of it. Both sides are rendered on their own
 *   and the two lists are joined into one: the earlier list's element keeps its
 *   attributes and gains the later list's items, renumbered. The join is
 *   checked against both sides' parse trees (both lists tight, the later one
 *   starting exactly at the boundary, the same list kind and marker); when a
 *   check fails, the text is rendered again using block boundaries. Item
 *   boundaries can resume after a safe block boundary past the failed split.
 *   A list that becomes loose later stops offering item boundaries, which
 *   resets the cache.
 * - Constructs with document-wide meaning disable reuse for the whole text:
 *   link reference definitions and footnotes, raw HTML blocks (including the
 *   custom disclosures), and carriage returns.
 * - Reuse requires the new text to extend the cached prefix exactly, and the
 *   cached prefix to still be a boundary of the new text; any other change
 *   resets the cache.
 * - Positions (line, column, offset) are shifted into document coordinates and
 *   the plugins still see the whole document, so block identities derived from
 *   source offsets are unchanged.
 * - Keys match a whole render's (`p-0`, `p-1`, counted per tag name among
 *   siblings, and `li-N` inside a joined list), so the final render updates
 *   these elements in place rather than remounting them.
 *
 * Every remark/rehype transform, the URL policy and sanitisation still run over
 * every block; each block just runs once.
 */
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import type { Processor } from "unified";

interface Point {
  line: number;
  column: number;
  offset?: number;
}

/** The slice of mdast this module touches: positions, children and list shape. */
interface MdNode {
  type: string;
  position?: { start: Point; end: Point };
  children?: MdNode[];
  ordered?: boolean | null;
  spread?: boolean | null;
}

interface Root extends MdNode {
  type: "root";
  children: MdNode[];
}

/** Reuse is disabled for text containing any of these (document-wide or ambiguous). */
// Definitions can live inside any number of quote/list containers. A broad
// match is intentional: false positives only disable this optimisation.
const DOCUMENT_WIDE = /\[[^\]\n]+\]:|\[\^|^ {0,3}<|\r/m;

/** First characters a block boundary line may not start with. */
const NON_BOUNDARY_START = /^(?:[ \t>|<[]|[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|$)/;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** An unindented list item marker; group 1 is a bullet, 2 an ordered number, 3 its delimiter. */
const LIST_MARKER = /^(?:([-+*])|(\d{1,9})([.)]))(?:[ \t]|$)/;

/** An unindented list item line with content after its marker. */
const LIST_ITEM_WITH_CONTENT = /^(?:[-+*]|\d{1,9}[.)])[ \t]+\S/;

const THEMATIC_BREAK = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;

/** What makes two items members of one list: the bullet, or an ordered list's delimiter. */
function listKind(marker: RegExpExecArray): string {
  return marker[1] ?? `ordered${marker[3]}`;
}

/** The list kind of the marker at `offset`, after up to three spaces of indentation. */
function listKindAt(text: string, offset: number): string | null {
  const marker = LIST_MARKER.exec(text.slice(offset, offset + 16).replace(/^ {0,3}/, ""));
  return marker ? listKind(marker) : null;
}

/** Treat pipes as ambiguous unless they are enclosed in closed backtick spans. */
function hasAmbiguousPipe(line: string): boolean {
  let offset = line.indexOf("|");
  if (offset === -1) return false;
  let spanLength = 0;
  for (const match of line.matchAll(/`+/g)) {
    const start = match.index;
    if (offset < start && spanLength === 0) return true;
    const length = match[0].length;
    if (spanLength === 0) {
      // Outside code, an escape may change how many backticks open a span.
      if (line[start - 1] === "\\") return true;
      spanLength = length;
    } else if (spanLength === length) {
      spanLength = 0;
      if (offset < start) {
        offset = line.indexOf("|", start + length);
        if (offset === -1) return false;
      }
    }
  }
  return true;
}

interface Boundary {
  offset: number;
  /** Splits one tight list between two of its items; the two sides' lists are joined. */
  item: boolean;
}

/** The unindented, tight list the scan is inside, with its candidate item boundaries. */
interface ListRun {
  kind: string;
  /** A blank line followed it; the list is loose if anything continues it. */
  pendingBlank: boolean;
  loose: boolean;
  last: Boundary | null;
  keeps: boolean;
}

interface BoundaryScan {
  last: Boundary;
  /** Whether `keep` is itself a boundary of the text (always true for 0). */
  keeps: boolean;
}

function scanBoundaries(
  text: string,
  items: boolean,
  keep: number,
  failedJoinAt: number | null = null,
): BoundaryScan {
  let last: Boundary = { offset: 0, item: false };
  let keeps = keep === 0;
  if (DOCUMENT_WIDE.test(text)) return { last, keeps };
  let fence: { char: string; length: number } | null = null;
  let previousBlank = false;
  let run: ListRun | null = null;
  let scanItems = items && failedJoinAt === null;
  const endRun = () => {
    if (run && !run.loose && run.last) {
      last = run.last;
      keeps ||= run.keeps;
    }
    run = null;
  };
  const blockBoundary = (offset: number) => {
    last = { offset, item: false };
    if (offset === keep) keeps = true;
    if (items && failedJoinAt !== null && offset > failedJoinAt) scanItems = true;
  };
  let offset = 0;
  while (offset < text.length) {
    const newline = text.indexOf("\n", offset);
    // The final line may still be growing: never a boundary, but it can still
    // continue (and loosen) the list before it, as the parse of this text sees.
    const complete = newline !== -1;
    const end = complete ? newline : text.length;
    const line = text.slice(offset, end);
    const marker = FENCE.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1]![0] === fence.char &&
        marker[1]!.length >= fence.length &&
        line.slice(marker[0].length).trim() === ""
      ) {
        fence = null;
      }
      previousBlank = false;
    } else if (marker) {
      if (line[0] === "`" || line[0] === "~") {
        // An unindented fence ends any list. An indented one can belong to a list item.
        endRun();
        if (complete && previousBlank && offset > 0) blockBoundary(offset);
      } else if (run?.pendingBlank) {
        run.loose = true;
      }
      fence = { char: marker[1]![0]!, length: marker[1]!.length };
      previousBlank = false;
    } else if (line.trim() === "") {
      if (run) run.pendingBlank = true;
      previousBlank = true;
    } else {
      const listMarker = scanItems ? LIST_MARKER.exec(line) : null;
      const kind = listMarker ? listKind(listMarker) : null;
      if (run && (line[0] === " " || line[0] === "\t")) {
        // Continues the open item; after a blank line that makes the list loose.
        if (run.pendingBlank) run.loose = true;
      } else if (run && kind === run.kind && !THEMATIC_BREAK.test(line)) {
        if (run.pendingBlank) {
          run.loose = true;
        } else if (
          complete &&
          !run.loose &&
          LIST_ITEM_WITH_CONTENT.test(line) &&
          !hasAmbiguousPipe(line)
        ) {
          run.last = { offset, item: true };
          if (offset === keep) run.keeps = true;
        }
      } else {
        endRun();
        if (
          listMarker &&
          complete &&
          LIST_ITEM_WITH_CONTENT.test(line) &&
          !THEMATIC_BREAK.test(line) &&
          !hasAmbiguousPipe(line) &&
          // Only a bullet or a list starting at 1 can interrupt a paragraph.
          (previousBlank || offset === 0 || listMarker[1] !== undefined || listMarker[2] === "1")
        ) {
          run = { kind: kind!, pendingBlank: false, loose: false, last: null, keeps: false };
        }
        if (complete && previousBlank && offset > 0 && !NON_BOUNDARY_START.test(line)) {
          blockBoundary(offset);
        }
      }
      previousBlank = false;
    }
    if (!complete) break;
    offset = newline + 1;
  }
  endRun();
  return { last, keeps };
}

/**
 * The offset of the last safe boundary in `text`, or 0 when there is none.
 * Exported for tests.
 */
export function lastSafeBoundary(text: string, options: { items?: boolean } = {}): number {
  return scanBoundaries(text, options.items ?? true, 0).last.offset;
}

function countLines(text: string): number {
  let lines = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    lines += 1;
  }
  return lines;
}

function shiftPoint(point: Point | undefined, lines: number, offset: number): void {
  if (!point) return;
  point.line += lines;
  if (point.offset !== undefined) point.offset += offset;
}

/** Shift every position in `node`'s subtree from segment to document coordinates. */
function shift(node: MdNode, lines: number, offset: number): void {
  if (node.position) {
    shiftPoint(node.position.start, lines, offset);
    shiftPoint(node.position.end, lines, offset);
  }
  if (node.children) for (const child of node.children) shift(child, lines, offset);
}

/** A top-level block of a parsed range, in document coordinates. */
export interface ParsedBlock {
  type: string;
  start: number;
  end: number;
  /** Lists only. */
  ordered?: boolean;
  /** Lists only: whether its items render their paragraphs as `<p>`. */
  loose?: boolean;
}

/** The first and last top-level blocks of a parsed range. */
export interface ParsedRange {
  first: ParsedBlock | null;
  last: ParsedBlock | null;
}

/** One stretch of the document to render on its own. */
export interface MarkdownRange {
  start: number;
  end: number;
  /** Lines before `start`, to move positions into document coordinates. */
  lines: number;
  /** Written by `remarkParseRange` when the range is parsed; read to join split lists. */
  parsed?: ParsedRange;
}

/** The same looseness `mdast-util-to-hast` gives a list's items. */
function listLoose(list: MdNode): boolean {
  if (list.spread) return true;
  return (list.children ?? []).some((item) =>
    item.spread === null || item.spread === undefined
      ? (item.children?.length ?? 0) > 1
      : item.spread,
  );
}

function parsedBlock(node: MdNode | undefined): ParsedBlock | null {
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  if (!node || start === undefined || end === undefined) return null;
  if (node.type !== "list") return { type: node.type, start, end };
  return { type: "list", start, end, ordered: Boolean(node.ordered), loose: listLoose(node) };
}

const TOP_LEVEL_KEY = /^(.*)-(\d+)$/;

/**
 * Moves one stretch's top-level keys past the blocks before it. `seen` holds how
 * many of each tag name came before, and is advanced past this stretch.
 */
function continueKeys(nodes: readonly ReactNode[], seen: Map<string, number>): ReactNode[] {
  const added = new Map<string, number>();
  const continued = nodes.map((node) => {
    if (!isValidElement(node) || node.key === null) return node;
    const match = TOP_LEVEL_KEY.exec(node.key);
    if (!match) return node;
    const name = match[1]!;
    const index = Number(match[2]);
    added.set(name, index + 1);
    const before = seen.get(name) ?? 0;
    return before === 0 ? node : cloneElement(node, { key: `${name}-${before + index}` });
  });
  for (const [name, count] of added) seen.set(name, (seen.get(name) ?? 0) + count);
  return continued;
}

/** Blocks at the root of a rendered Markdown document are separated by a newline. */
function appendBlocks(blocks: readonly ReactNode[], next: readonly ReactNode[]): ReactNode[] {
  return blocks.length > 0 && next.length > 0 ? [...blocks, "\n", ...next] : [...blocks, ...next];
}

type ListProps = Record<string, unknown> & { children?: unknown; className?: unknown };

/** The hast element react-markdown passes components as `node`. */
interface HastElement {
  properties?: Record<string, unknown>;
  children?: unknown[];
  position?: { start: unknown; end: unknown };
}

function childArray(element: ReactElement<ListProps>): readonly ReactNode[] | null {
  const { children } = element.props;
  return Array.isArray(children) ? (children as ReactNode[]) : null;
}

/** Props that only describe where the element came from, or that the join sets itself. */
const JOINED_LIST_PROPS = new Set(["children", "node", "start", "className"]);

/**
 * One list element from two rendered halves of the same tight list, or null
 * when they are not shaped like the two halves of one (the caller re-renders).
 * `mdast-util-to-hast` wraps list children as `["\n", li, "\n", li, "\n"]`;
 * the list-level attributes are the first item's `start` and a task-list class
 * when any item is a task.
 */
function joinLists(
  head: ReactElement<ListProps>,
  tail: ReactElement<ListProps>,
): ReactElement | null {
  const headChildren = childArray(head);
  const tailChildren = childArray(tail);
  if (head.type !== tail.type || !headChildren || !tailChildren) return null;
  if (headChildren.at(-1) !== "\n" || tailChildren[0] !== "\n") return null;
  for (const name of new Set([...Object.keys(head.props), ...Object.keys(tail.props)])) {
    if (!JOINED_LIST_PROPS.has(name) && head.props[name] !== tail.props[name]) return null;
  }
  const headClass = head.props.className;
  const tailClass = tail.props.className;
  if (headClass !== undefined && tailClass !== undefined && headClass !== tailClass) return null;
  let items = 0;
  for (const child of headChildren) if (isValidElement(child)) items += 1;
  const renumbered: ReactNode[] = [];
  for (const child of tailChildren) {
    if (!isValidElement(child)) {
      renumbered.push(child);
      continue;
    }
    const match = child.key === null ? null : TOP_LEVEL_KEY.exec(child.key);
    if (!match || match[1] !== "li") return null;
    renumbered.push(cloneElement(child, { key: `li-${items + Number(match[2])}` }));
  }
  const props: Record<string, unknown> = {
    children: [...headChildren.slice(0, -1), ...renumbered],
  };
  // Only a task item gives a list a class, so either half having one means the whole does.
  const classFromTail = headClass === undefined && tailClass !== undefined;
  if (classFromTail) props.className = tailClass;
  const headNode = head.props.node as HastElement | undefined;
  const tailNode = tail.props.node as HastElement | undefined;
  if (headNode?.children && tailNode?.children) {
    props.node = {
      ...headNode,
      properties: classFromTail
        ? { ...headNode.properties, className: tailNode.properties?.className }
        : headNode.properties,
      children: [...headNode.children.slice(0, -1), ...tailNode.children],
      ...(headNode.position && tailNode.position
        ? { position: { start: headNode.position.start, end: tailNode.position.end } }
        : {}),
    };
  }
  return cloneElement(head, props);
}

/** The previous line of `text` before `offset` (a line start) has content. */
function previousLineHasContent(text: string, offset: number): boolean {
  const start = text.lastIndexOf("\n", offset - 2) + 1;
  return text.slice(start, offset - 1).trim() !== "";
}

/**
 * Per text part, owned by its renderer. Holds the elements of the safe prefix;
 * bounded by that part's text, and released when the part stops streaming.
 */
export class IncrementalMarkdownCache {
  /**
   * @param configuration The plugins and components the elements were rendered
   *   with; a cache is only ever used with that one configuration.
   */
  constructor(readonly configuration?: unknown) {}

  private prefix = "";
  private prefixLines = 0;
  private blocks: ReactNode[] = [];
  private seenTags = new Map<string, number>();
  /** The prefix ends inside a tight list, which the text after it continues. */
  private prefixSplitsList = false;
  /** The prefix's last top-level block, as parsed. */
  private lastBlock: ParsedBlock | null = null;
  /** Prefix ending at a failed join. Only later independent blocks may use item boundaries. */
  private failedJoinPrefix: string | null = null;
  /** Characters actually rendered and renders reusing a prefix, for tests. */
  renderedCharacters = 0;
  reused = 0;
  /** List joins whose checks failed, each followed by a render without item boundaries. */
  abandonedJoins = 0;

  reset(): void {
    this.clear();
    this.failedJoinPrefix = null;
  }

  private clear(): void {
    this.prefix = "";
    this.prefixLines = 0;
    this.blocks = [];
    this.seenTags = new Map();
    this.prefixSplitsList = false;
    this.lastBlock = null;
  }

  /** The top-level nodes for `document`, rendering only what the cache does not hold. */
  render(
    document: string,
    renderRange: (range: MarkdownRange) => readonly ReactNode[],
  ): ReactNode[] {
    if (!document.startsWith(this.prefix) || DOCUMENT_WIDE.test(document)) this.clear();
    if (this.failedJoinPrefix !== null && !document.startsWith(this.failedJoinPrefix)) {
      this.failedJoinPrefix = null;
    }
    const rendered = this.renderWithBoundaries(document, renderRange);
    if (rendered) return rendered;
    // A list join did not hold: render without item boundaries, which cannot fail.
    this.abandonedJoins += 1;
    this.failedJoinPrefix = this.prefix;
    this.clear();
    return this.renderWithBoundaries(document, renderRange, false) ?? [];
  }

  private renderWithBoundaries(
    document: string,
    renderRange: (range: MarkdownRange) => readonly ReactNode[],
    items = true,
  ): ReactNode[] | null {
    const scan = scanBoundaries(
      document,
      items,
      this.prefix.length,
      this.failedJoinPrefix?.length ?? null,
    );
    // The prefix is no longer a safe split of this document.
    if (!scan.keeps) this.clear();
    const boundary = scan.last;
    if (boundary.offset > this.prefix.length) {
      // Extend the cache by the newly completed segment, rendered on its own.
      const range: MarkdownRange = {
        start: this.prefix.length,
        end: boundary.offset,
        lines: this.prefixLines,
      };
      const seen = new Map(this.seenTags);
      const blocks = this.join(document, range, renderRange(range), seen);
      if (!blocks) return null;
      this.blocks = blocks;
      this.seenTags = seen;
      this.renderedCharacters += boundary.offset - range.start;
      this.lastBlock = this.lastBlockAfter(range);
      this.prefix = document.slice(0, boundary.offset);
      this.prefixLines += countLines(document.slice(range.start, boundary.offset));
      this.prefixSplitsList = boundary.item;
    }
    const tail: MarkdownRange = {
      start: this.prefix.length,
      end: document.length,
      lines: this.prefixLines,
    };
    this.renderedCharacters += tail.end - tail.start;
    const nodes = renderRange(tail);
    if (tail.start === 0) {
      return [...nodes];
    }
    const joined = this.join(document, tail, nodes, new Map(this.seenTags));
    if (!joined) return null;
    this.reused += 1;
    return joined;
  }

  /** The prefix's last block once `range` (already rendered and joined) is added to it. */
  private lastBlockAfter(range: MarkdownRange): ParsedBlock | null {
    const parsed = range.parsed;
    if (!parsed) return null;
    if (this.prefixSplitsList && parsed.first === parsed.last && parsed.first && this.lastBlock) {
      return { ...this.lastBlock, end: parsed.first.end };
    }
    return parsed.last;
  }

  /**
   * The cached blocks followed by `nodes`, the rendering of `range`. When the
   * prefix splits a list, the range's first block is the rest of that list and
   * is joined into the prefix's last; null when that join does not hold.
   * `seen` (a copy of the prefix's tag counts) is advanced past `nodes`.
   */
  private join(
    document: string,
    range: MarkdownRange,
    nodes: readonly ReactNode[],
    seen: Map<string, number>,
  ): ReactNode[] | null {
    if (!this.prefixSplitsList) {
      return appendBlocks(this.blocks, continueKeys(nodes, seen));
    }
    const head = this.lastBlock;
    const first = range.parsed?.first;
    if (
      !head ||
      !first ||
      head.type !== "list" ||
      first.type !== "list" ||
      head.loose ||
      first.loose ||
      head.ordered !== first.ordered ||
      first.start !== range.start ||
      !previousLineHasContent(document, range.start) ||
      listKindAt(document, head.start) !== listKindAt(document, range.start)
    ) {
      return null;
    }
    const tag = head.ordered ? "ol" : "ul";
    const headElement = this.blocks.at(-1);
    const tailElement = nodes[0];
    if (!isValidElement<ListProps>(headElement) || !isValidElement<ListProps>(tailElement)) {
      return null;
    }
    if (
      headElement.key !== `${tag}-${(seen.get(tag) ?? 0) - 1}` ||
      tailElement.key !== `${tag}-0`
    ) {
      return null;
    }
    const joined = joinLists(headElement, tailElement);
    if (!joined) return null;
    // The tail's first list is the prefix's last, already counted.
    seen.set(tag, (seen.get(tag) ?? 0) - 1);
    const continued = continueKeys(nodes, seen);
    return [...this.blocks.slice(0, -1), joined, ...continued.slice(1)];
  }
}

/**
 * Makes the processor parse only `range` of its document, and records the
 * range's first and last top-level blocks on it (`range.parsed`). Must follow
 * `remark-parse` (react-markdown adds it first): the parse configuration —
 * micromark and mdast extensions registered by later plugins such as GFM —
 * is still read by the original parser at call time.
 */
export function remarkParseRange(this: Processor, range: MarkdownRange): void {
  const original = this.parser;
  if (!original) return;
  this.parser = ((document: string, file: Parameters<typeof original>[1]) => {
    const tree = original(String(document).slice(range.start, range.end), file) as unknown as Root;
    for (const child of tree.children) shift(child, range.lines, range.start);
    const first = parsedBlock(tree.children[0]);
    range.parsed = {
      first,
      last: tree.children.length > 1 ? parsedBlock(tree.children.at(-1)) : first,
    };
    return tree;
  }) as never;
}
