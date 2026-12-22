import {
  cloneElement,
  isValidElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Copy,
  Download,
  FileSpreadsheet,
  Maximize2,
  Sheet,
  WrapText,
} from "lucide-react";
import { toCsv, toHtmlTable, toMarkdownTable } from "@orkestrator/protocol/tabular-export";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { downloadText } from "@/lib/chat/artifact-download";
import { copyRichText } from "@/lib/chat/rich-markdown/clipboard";
import { useDialogFocusReturn } from "@/lib/dialog-focus";
import type { HastNode } from "@/lib/chat/rich-markdown/markdown-search";
import {
  nodeSourceSlice,
  reachesOmissionBoundary,
  tableModelFromHast,
  type TableModel,
} from "@/lib/chat/rich-markdown/table-model";
import { nextTableSort, numericColumn, sortedRowOrder } from "@/lib/chat/rich-markdown/table-sort";
import { useRichMarkdownRender } from "@/lib/chat/rich-markdown/render-context";
import { useRichViewField, type RichTableSort } from "@/stores/richContentViewStore";
import { cn } from "@/lib/utils";
import { SEARCH_TEXT_MOVED_EVENT } from "../chat-find-context";
import { RichBlockFrame, RichToolbarButton } from "./RichBlockFrame";

export interface RichTableProps {
  /** The rendered thead/tbody, produced by react-markdown from the parsed table. */
  children: ReactNode;
  /** Semantic header/rows/alignment from the same parse. */
  model: TableModel;
  /** Exact Markdown source of the table, when the parser offsets are known. */
  markdownSource: string | null;
  /** The table reaches the parser-cap omission boundary; rows may be missing. */
  partial: boolean;
  omittedCharacters?: number;
  blockKey: string;
}

const UTF8_BOM = String.fromCharCode(0xfeff);

/** CSV for download: UTF-8 with a byte-order mark so spreadsheets detect the encoding. */
export function csvDownloadText(model: TableModel, mode: "exact" | "spreadsheet-safe"): string {
  return `${UTF8_BOM}${toCsv(model.header, model.rows, mode)}`;
}

const UNSORTED: RichTableSort = { column: -1, direction: "ascending" };

type CellProps = { children?: ReactNode; style?: CSSProperties };
type RowProps = { children?: ReactNode };

function elementsOf<P>(children: ReactNode, type: string): ReactElement<P>[] {
  const list: ReactNode[] = Array.isArray(children) ? children : [children];
  return list.filter(
    (child): child is ReactElement<P> => isValidElement(child) && child.type === type,
  );
}

/** Whether a header holds something to click of its own, which cannot sit inside a button. */
function hasInteractiveContent(node: ReactNode): boolean {
  if (Array.isArray(node)) return node.some(hasInteractiveContent);
  if (!isValidElement<{ children?: ReactNode }>(node)) return false;
  // Emphasis is plain text; a link, inline code (it may be a file link) or an image is not.
  if (typeof node.type !== "string" || node.type === "a") return true;
  return hasInteractiveContent(node.props.children);
}

function SortableHeader({
  children,
  name,
  sort,
  right,
  onSort,
}: {
  children: ReactNode;
  name: string;
  sort: RichTableSort["direction"] | null;
  right: boolean;
  onSort: () => void;
}) {
  const Icon = sort === null ? ArrowUpDown : sort === "ascending" ? ArrowUp : ArrowDown;
  const icon = (
    <Icon
      aria-hidden="true"
      className={cn(
        "size-3 shrink-0",
        sort === null &&
          "opacity-30 group-hover/sort:opacity-80 group-focus-visible/sort:opacity-80",
      )}
    />
  );
  const next =
    sort === null ? "ascending" : sort === "ascending" ? "descending" : "back to source order";
  const title = `Sort by ${name || "this column"}: ${next} (this view only)`;
  const className = cn(
    "group/sort inline-flex max-w-full align-top cursor-pointer items-center gap-1 rounded text-inherit outline-none hover:text-foreground focus-hairline",
    right && "flex-row-reverse",
  );
  if (hasInteractiveContent(children)) {
    return (
      <span className={cn("inline-flex items-center gap-1 align-top", right && "flex-row-reverse")}>
        <span>{children}</span>
        <button
          type="button"
          data-rich-chrome="true"
          aria-label={`Sort by ${name || "this column"}`}
          title={title}
          onClick={onSort}
          className={className}
        >
          {icon}
        </button>
      </span>
    );
  }
  return (
    <button type="button" title={title} onClick={onSort} className={className}>
      <span className={cn("select-text", right ? "text-right" : "text-left")}>{children}</span>
      {icon}
    </button>
  );
}

/**
 * The parsed thead/tbody with the view applied: rows in the sorted order,
 * sort buttons in the headers, and number columns set right where the author
 * chose no alignment. Cells are the parser's own elements, so links, code and
 * emphasis stay as they were. Null when the elements are not the shape
 * the model was read from; the table is then shown as parsed.
 */
function arrangeTable(
  children: ReactNode,
  model: TableModel,
  view: {
    order: readonly number[] | null;
    sort: RichTableSort;
    alignRight: readonly boolean[];
    onSort: ((column: number) => void) | null;
  },
): ReactNode | null {
  const head = elementsOf<RowProps>(children, "thead")[0];
  const body = elementsOf<RowProps>(children, "tbody")[0];
  const headRow = head ? elementsOf<RowProps>(head.props.children, "tr")[0] : undefined;
  if (!head || !headRow) return null;
  const rows = body ? elementsOf<RowProps>(body.props.children, "tr") : [];
  const headers = elementsOf<CellProps>(headRow.props.children, "th");
  if (rows.length !== model.rows.length || headers.length !== model.header.length) return null;

  const styleOf = (cell: ReactElement<CellProps>, column: number): CSSProperties | undefined =>
    view.alignRight[column] ? { ...cell.props.style, textAlign: "right" } : cell.props.style;
  const { onSort } = view;
  const arrangedHead = headers.map((cell, column) => {
    const direction = view.sort.column === column ? view.sort.direction : null;
    const style = styleOf(cell, column);
    return cloneElement(
      cell as ReactElement<CellProps & { "aria-sort"?: string }>,
      { style, ...(onSort ? { "aria-sort": direction ?? "none" } : {}) },
      onSort ? (
        <SortableHeader
          name={model.header[column]!}
          sort={direction}
          right={style?.textAlign === "right"}
          onSort={() => onSort(column)}
        >
          {cell.props.children}
        </SortableHeader>
      ) : (
        cell.props.children
      ),
    );
  });
  const align = view.alignRight.some(Boolean);
  const arrangedRow = (index: number) => {
    const row = rows[index]! as ReactElement<RowProps & { "data-source-row"?: number }>;
    const cells = align
      ? elementsOf<CellProps>(row.props.children, "td").map((cell, column) =>
          view.alignRight[column] ? cloneElement(cell, { style: styleOf(cell, column) }) : cell,
        )
      : row.props.children;
    return cloneElement(row, view.order ? { "data-source-row": index } : {}, cells);
  };
  return (
    <>
      {cloneElement(head, {}, cloneElement(headRow, {}, arrangedHead))}
      {body
        ? cloneElement(
            body as ReactElement<RowProps & { "data-rich-sorted-rows"?: string }>,
            // Find reads the rows of a marked body back in source order.
            view.order ? { "data-rich-sorted-rows": "true" } : {},
            (view.order ?? rows.map((_, index) => index)).map(arrangedRow),
          )
        : null}
    </>
  );
}

/**
 * A Markdown table in a local horizontal scroll container (a wide table never
 * widens the transcript), with wrap, expand, Markdown/CSV copy and CSV
 * downloads. A header sorts the view: ascending, descending, source order.
 * The model, copies and downloads keep source order, so a copy is always the
 * table the agent wrote and "Copy as Markdown" stays its exact source.
 */
export function RichTable({
  children,
  model,
  markdownSource,
  partial,
  omittedCharacters = 0,
  blockKey,
}: RichTableProps) {
  const [wrap, setWrap] = useRichViewField(blockKey, "wrap", true);
  const [storedSort, setSort] = useRichViewField(blockKey, "tableSort", UNSORTED);
  const [expanded, setExpanded] = useState(false);
  const { live } = useRichMarkdownRender();
  // The expanded dialog returns focus to "Expand table" when it closes.
  const focusReturn = useDialogFocusReturn();
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollLeft = useRef(0);
  const [overflowing, setOverflowing] = useState(false);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    // Toggling wrap keeps the reader's horizontal position.
    element.scrollLeft = scrollLeft.current;
    const measure = () => setOverflowing(element.scrollWidth > element.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [wrap]);

  const columns = model.header.length;
  // Rows still arriving, or cut off, would make a sorted table claim an order it does not have.
  const sortable = !partial && !live && model.rows.length > 1;
  const sort = sortable && storedSort.column < columns ? storedSort : UNSORTED;
  const alignRight = useMemo(
    () =>
      model.header.map(
        (_, column) =>
          model.align[column] === null &&
          numericColumn(model.rows.map((row) => row[column] ?? "")) !== null,
      ),
    [model],
  );
  const order = useMemo(
    () => (sort.column < 0 ? null : sortedRowOrder(model.rows, sort)),
    [model, sort],
  );
  // Moving a row takes its nodes out of any Find range drawn over them.
  const drawnOrder = useRef(order);
  useLayoutEffect(() => {
    if (drawnOrder.current === order) return;
    drawnOrder.current = order;
    scrollRef.current?.dispatchEvent(new CustomEvent(SEARCH_TEXT_MOVED_EVENT, { bubbles: true }));
  }, [order]);
  const content =
    arrangeTable(children, model, {
      order,
      sort,
      alignRight,
      onSort: sortable ? (column) => setSort(nextTableSort(storedSort, column)) : null,
    }) ?? children;
  const markdown = useMemo(
    () => markdownSource?.trim() || toMarkdownTable(model.header, model.rows, model.align),
    [markdownSource, model],
  );
  const scope = partial ? "partial table" : "table";
  const filename = partial ? "table-partial" : "table";

  const actions = (
    <>
      {overflowing || !wrap ? (
        <RichToolbarButton
          label="Wrap cells"
          pressed={wrap}
          onClick={() => {
            scrollLeft.current = scrollRef.current?.scrollLeft ?? 0;
            setWrap(!wrap);
          }}
        >
          <WrapText aria-hidden="true" />
        </RichToolbarButton>
      ) : null}
      <RichToolbarButton label="Expand table" onClick={() => setExpanded(true)}>
        <Maximize2 aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Copy as Markdown"
        onClick={() => void copyRichText(markdown, `${scope} as Markdown`)}
      >
        <Copy aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Copy as CSV"
        onClick={() =>
          // The HTML flavor is what spreadsheets paste: none of them parse
          // pasted plain text as quoted CSV, so a cell with a comma would split.
          void copyRichText(toCsv(model.header, model.rows, "exact"), `${scope} as CSV`, {
            html: toHtmlTable(model.header, model.rows, "exact"),
          })
        }
      >
        <Sheet aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Download CSV (exact text)"
        onClick={() =>
          downloadText(csvDownloadText(model, "exact"), `${filename}.csv`, "text/csv;charset=utf-8")
        }
      >
        <Download aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Download CSV for spreadsheets (formulas neutralized)"
        title="Download CSV for spreadsheets: cells starting with =, +, -, @ get a leading apostrophe so they are not evaluated as formulas"
        onClick={() =>
          downloadText(
            csvDownloadText(model, "spreadsheet-safe"),
            `${filename}-spreadsheet-safe.csv`,
            "text/csv;charset=utf-8",
          )
        }
      >
        <FileSpreadsheet aria-hidden="true" />
      </RichToolbarButton>
    </>
  );

  const tableClassName = cn(
    "my-0 w-max min-w-full border-collapse text-xs tabular-nums [&_td]:border-t [&_td]:border-border/60 [&_td]:px-2 [&_td]:py-1.5 [&_td]:align-top [&_th]:px-2 [&_th]:py-1.5 [&_th]:text-left [&_th]:align-bottom [&_th]:font-semibold",
    wrap
      ? "[&_td]:max-w-[28rem] [&_td]:whitespace-normal [&_td]:break-words [&_th]:max-w-[28rem]"
      : "[&_td]:whitespace-nowrap [&_th]:whitespace-nowrap",
  );

  return (
    <RichBlockFrame
      kind="table"
      blockKey={blockKey}
      title="Table"
      ariaLabel={`Table with ${columns} columns and ${model.rows.length} rows`}
      subtitle={`${model.rows.length} ${model.rows.length === 1 ? "row" : "rows"} × ${columns} ${columns === 1 ? "column" : "columns"}`}
      status={
        partial ? (
          <span className="text-amber-600 dark:text-amber-400">
            Partial · {omittedCharacters.toLocaleString()} characters omitted
          </span>
        ) : null
      }
      actions={actions}
    >
      <div
        ref={scrollRef}
        role="region"
        aria-label="Table contents, scroll horizontally"
        tabIndex={0}
        className="max-w-full overflow-x-auto overscroll-x-contain outline-none focus-hairline"
      >
        <table className={tableClassName}>{content}</table>
      </div>
      {expanded ? (
        <Dialog open={expanded} onOpenChange={setExpanded}>
          <DialogContent
            {...focusReturn}
            size="full"
            className="flex max-h-[85vh] w-[min(90rem,calc(100vw-2rem))] flex-col gap-2"
          >
            <DialogHeader>
              <DialogTitle>Table</DialogTitle>
              <DialogDescription>
                {partial
                  ? "Partial table: the message was clipped, so later rows may be missing."
                  : `${model.rows.length} rows × ${columns} columns, ${
                      order
                        ? `sorted by ${model.header[sort.column] || "one column"}`
                        : "in source order"
                    }.`}
              </DialogDescription>
            </DialogHeader>
            <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border [&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:bg-background">
              <table className={tableClassName}>{content}</table>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </RichBlockFrame>
  );
}

/** Build table props from the hast node react-markdown passes to `table`. */
export function richTablePropsFromHast(
  node: HastNode,
  renderedSource: string,
  clipped: boolean,
): Pick<RichTableProps, "model" | "markdownSource" | "partial"> {
  return {
    model: tableModelFromHast(node),
    markdownSource: nodeSourceSlice(node, renderedSource),
    partial: reachesOmissionBoundary(node, renderedSource, clipped),
  };
}
