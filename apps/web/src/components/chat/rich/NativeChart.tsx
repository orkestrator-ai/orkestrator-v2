import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { toast } from "sonner";
import {
  BarChart3,
  Braces,
  ClipboardCopy,
  Download,
  FileJson,
  Filter,
  Image as ImageIcon,
  Maximize2,
  RotateCcw,
  Table2,
} from "lucide-react";
import type { ChartSpecV1 } from "@orkestrator/protocol/chart-spec";
import { buildChartScene, type ChartLegendEntry } from "@orkestrator/protocol/chart-scene";
import { writeTextWithHtml } from "@/lib/clipboard-html-write";
import { writeText } from "@/lib/native/clipboard";
import { useAppAppearance } from "@/lib/chat/artifact-theme";
import {
  chartCsvExport,
  chartHtmlTableExport,
  chartInspectItems,
  chartJsonExport,
  chartSvgExport,
  chartVisibleCsvExport,
  type ChartInspectItem,
} from "@/lib/chat/artifact-chart-export";
import { artifactFilename, downloadText } from "@/lib/chat/artifact-download";
import { useRichViewField, type RichViewChoice } from "@/stores/richContentViewStore";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { RichBlockFrame, RichToolbarButton } from "./RichBlockFrame";
import { ChartSwatch, NativeChartSvg } from "./NativeChartSvg";
import { NativeChartDataTable, NativeChartSource } from "./NativeChartData";
import { RichPinRecoveryNotice, useRichViewPin } from "./CodeBlockViewer";

/**
 * A validated ChartSpecV1 rendered natively: a figure with title, description
 * and summary; a legend whose toggles change only the view; hover/keyboard
 * value inspection with a focused marker; a row of small multiples that can be
 * followed across the panels; a semantic data view; the exact
 * source; and exports that always contain the whole dataset (the filtered CSV
 * is a separate, explicitly named action). View choices live in the scoped
 * rich view store, so they survive virtualization and remounts.
 */

export type NativeChartProvenance =
  { kind: "inline" } | { kind: "published"; revision: number; detail?: string };

export interface NativeChartProps {
  spec: ChartSpecV1;
  /** Scoped view identity (block or artifact occurrence key). */
  viewKey: string;
  /** Exact validated source text; Download JSON and Source use it verbatim. */
  source?: string;
  provenance: NativeChartProvenance;
  /** Extra toolbar actions owned by the caller (artifact card actions). */
  extraActions?: ReactNode;
}

const NO_HIDDEN: readonly string[] = [];

function provenanceLabel(provenance: NativeChartProvenance): string {
  return provenance.kind === "inline"
    ? "Inline chart from message text"
    : `Published chart · revision ${provenance.revision}${provenance.detail ? ` · ${provenance.detail}` : ""}`;
}

async function copyText(
  text: string,
  label: string,
  recovery: string,
  html?: string,
): Promise<void> {
  try {
    if (html === undefined) await writeText(text);
    else if (!(await writeTextWithHtml(text, html))) return;
    toast.success(`Copied ${label}`);
  } catch {
    toast.error("Clipboard is unavailable", { description: recovery });
  }
}

function runDownload(action: () => void): void {
  try {
    action();
  } catch (error) {
    toast.error("Download failed", {
      description: error instanceof Error ? error.message : undefined,
    });
  }
}

export function NativeChart({ spec, viewKey, source, provenance, extraActions }: NativeChartProps) {
  const appearance = useAppAppearance();
  const [hiddenList, setHiddenList] = useRichViewField(viewKey, "hiddenSeries", NO_HIDDEN);
  const [view, setView] = useRichViewField(viewKey, "view", "preview" as RichViewChoice);
  const [expanded, setExpanded] = useRichViewField(viewKey, "expanded", false);
  const [selected, setSelected] = useRichViewField(viewKey, "selectedSeries", "");
  const hidden = useMemo(() => new Set(hiddenList), [hiddenList]);
  // Hiding the followed series would leave every other one dimmed for nothing.
  const selectedSeriesId = selected && !hidden.has(selected) ? selected : null;
  const sourceText = useMemo(() => chartJsonExport(spec, source), [source, spec]);
  const label = provenanceLabel(provenance);

  const pin = useRichViewPin(viewKey, expanded, () => setExpanded(false));

  const resetView = useCallback(() => {
    setHiddenList([]);
    setSelected("");
    setView("preview");
  }, [setHiddenList, setSelected, setView]);

  const selectSeries = useCallback((id: string | null) => setSelected(id ?? ""), [setSelected]);

  const toggleEntry = useCallback(
    (entry: ChartLegendEntry) => {
      const next = new Set(hiddenList);
      for (const id of entry.seriesIds) {
        if (entry.hidden) next.delete(id);
        else next.add(id);
      }
      setHiddenList(Array.from(next));
    },
    [hiddenList, setHiddenList],
  );

  const filenameBase = spec.title;
  const actions = (
    <>
      {extraActions}
      <RichToolbarButton
        label="Reset view"
        onClick={resetView}
        disabled={hiddenList.length === 0 && !selected && view === "preview"}
      >
        <RotateCcw aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Chart view"
        pressed={view === "preview"}
        onClick={() => setView("preview")}
      >
        <BarChart3 aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Data view"
        pressed={view === "data"}
        onClick={() => setView(view === "data" ? "preview" : "data")}
      >
        <Table2 aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Source JSON"
        pressed={view === "source"}
        onClick={() => setView(view === "source" ? "preview" : "source")}
      >
        <Braces aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton label="Expand chart" pressed={expanded} onClick={() => setExpanded(true)}>
        <Maximize2 aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Copy CSV"
        onClick={() =>
          void copyText(
            chartCsvExport(spec),
            "CSV",
            "Use Download CSV instead.",
            chartHtmlTableExport(spec),
          )
        }
      >
        <ClipboardCopy aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Download CSV"
        onClick={() =>
          runDownload(() =>
            downloadText(
              `${String.fromCharCode(0xfeff)}${chartCsvExport(spec)}`,
              artifactFilename(filenameBase, "csv"),
              "text/csv;charset=utf-8",
            ),
          )
        }
      >
        <Download aria-hidden="true" />
      </RichToolbarButton>
      {hiddenList.length > 0 ? (
        <RichToolbarButton
          label="Download CSV of visible series only (filtered)"
          onClick={() =>
            runDownload(() =>
              downloadText(
                `${String.fromCharCode(0xfeff)}${chartVisibleCsvExport(spec, hidden)}`,
                artifactFilename(`${filenameBase} (filtered)`, "csv"),
                "text/csv;charset=utf-8",
              ),
            )
          }
        >
          <Filter aria-hidden="true" />
        </RichToolbarButton>
      ) : null}
      <RichToolbarButton
        label="Download JSON specification"
        onClick={() =>
          runDownload(() =>
            downloadText(sourceText, artifactFilename(filenameBase, "json"), "application/json"),
          )
        }
      >
        <FileJson aria-hidden="true" />
      </RichToolbarButton>
      <RichToolbarButton
        label="Download SVG"
        onClick={() =>
          runDownload(() =>
            downloadText(
              chartSvgExport(spec, appearance),
              artifactFilename(filenameBase, "svg"),
              "image/svg+xml",
            ),
          )
        }
      >
        <ImageIcon aria-hidden="true" />
      </RichToolbarButton>
    </>
  );

  return (
    <>
      <RichBlockFrame
        kind="chart"
        blockKey={viewKey}
        title={spec.title}
        status={<span data-chart-provenance={provenance.kind}>{label}</span>}
        actions={actions}
        fallback={<NativeChartSource source={sourceText} />}
      >
        {pin.displaced ? (
          <RichPinRecoveryNotice
            what="expanded chart"
            onReopen={pin.reopen}
            onDismiss={pin.dismiss}
          />
        ) : null}
        <NativeChartBody
          spec={spec}
          hidden={hidden}
          view={view}
          sourceText={sourceText}
          appearance={appearance}
          selectedSeriesId={selectedSeriesId}
          onSelectSeries={selectSeries}
          onToggleEntry={toggleEntry}
          onReset={resetView}
        />
      </RichBlockFrame>
      {expanded ? (
        <Dialog open onOpenChange={(open) => setExpanded(open)}>
          <DialogContent
            size="5xl"
            onEscapeKeyDown={(event) => {
              // The first Escape stops following a series; the next one closes.
              if (selectedSeriesId === null) return;
              event.preventDefault();
              selectSeries(null);
            }}
          >
            <DialogTitle>{spec.title}</DialogTitle>
            <DialogDescription>{label}</DialogDescription>
            <NativeChartBody
              spec={spec}
              hidden={hidden}
              view={view}
              sourceText={sourceText}
              appearance={appearance}
              selectedSeriesId={selectedSeriesId}
              onSelectSeries={selectSeries}
              onToggleEntry={toggleEntry}
              onReset={resetView}
              expanded
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}

/**
 * Content width of `ref`, so the chart is laid out for the space it has: text
 * keeps its size and panels reflow, instead of one drawing scaled to fit.
 * Null until measured (and without layout, as in tests).
 */
function useContentWidth(ref: RefObject<HTMLElement | null>): number | null {
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

/** Plot height in the expanded dialog, short enough to leave its text in view. */
function expandedHeight(): number {
  return Math.max(280, Math.min(540, Math.round(window.innerHeight * 0.6)));
}

/**
 * The inspected value. Its anchor slides with the mark, from its left edge at
 * the left of the chart to its right edge at the right, so it is never cut off
 * by the frame; near the top it opens below the mark.
 */
function ChartTooltip({
  item,
  sceneWidth,
  sceneHeight,
}: {
  item: ChartInspectItem;
  sceneWidth: number;
  sceneHeight: number;
}) {
  const across = (item.px / sceneWidth) * 100;
  const below = item.py < 64;
  return (
    <div
      role="tooltip"
      data-chart-tooltip="true"
      className="pointer-events-none absolute z-10 w-max max-w-full rounded border border-border bg-popover px-2 py-1 text-[11px] text-popover-foreground shadow"
      style={{
        left: `${across}%`,
        top: `${((below ? item.bottom : item.py) / sceneHeight) * 100}%`,
        transform: `translate(-${across}%, ${below ? "10px" : "calc(-100% - 10px)"})`,
      }}
    >
      <div className="font-medium">
        {item.seriesLabel}
        {item.group ? (
          <span className="font-normal text-muted-foreground"> · {item.group}</span>
        ) : null}
      </div>
      <div>
        {item.label}: {item.valueText}
      </div>
      {item.rangeText ? <div className="text-muted-foreground">Range {item.rangeText}</div> : null}
    </div>
  );
}

function announcement(item: ChartInspectItem): string {
  const group = item.group ? ` (${item.group})` : "";
  const range = item.rangeText ? `, range ${item.rangeText}` : "";
  return `${item.seriesLabel}${group}, ${item.label}: ${item.valueText}${range}`;
}

export function NativeChartBody({
  spec,
  hidden,
  view,
  sourceText,
  appearance,
  selectedSeriesId,
  onSelectSeries,
  onToggleEntry,
  onReset,
  expanded = false,
}: {
  spec: ChartSpecV1;
  hidden: ReadonlySet<string>;
  view: RichViewChoice;
  sourceText: string;
  appearance: "light" | "dark";
  selectedSeriesId: string | null;
  onSelectSeries: (id: string | null) => void;
  onToggleEntry: (entry: ChartLegendEntry) => void;
  onReset: () => void;
  /** Shown in the expanded dialog, with more height to use. */
  expanded?: boolean;
}) {
  const rawId = useId();
  const uid = `chart-${rawId.replace(/[^A-Za-z0-9_-]/g, "")}`;
  const titleId = `${uid}-title`;
  const descriptionId = `${uid}-desc`;
  const contentRef = useRef<HTMLDivElement>(null);
  const width = useContentWidth(contentRef) ?? undefined;
  const height = expanded ? expandedHeight() : undefined;
  const scene = useMemo(
    () => buildChartScene(spec, { width, height, hiddenSeriesIds: hidden, legend: "outside" }),
    [height, hidden, spec, width],
  );
  const items = useMemo(() => chartInspectItems(spec, scene), [scene, spec]);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const focused =
    focusedKey === null ? null : (items.find((item) => item.key === focusedKey) ?? null);
  const allHidden = scene.legend.length > 0 && scene.legend.every((entry) => entry.hidden);
  const smallMultiples = scene.kind === "bar" && scene.layout === "small-multiples";
  const seriesNoun = spec.kind === "donut" ? "slices" : "series";
  const legendNoun = scene.legend.some((entry) => entry.seriesIds.length > 1)
    ? "groups"
    : seriesNoun;

  return (
    <div className="min-w-0 px-3 pb-3 pt-2">
      <div ref={contentRef} />
      <p id={titleId} className="sr-only">
        {spec.title}
      </p>
      {spec.description ? (
        <p className="mb-1 text-xs text-foreground/90">{spec.description}</p>
      ) : null}
      <div
        role="group"
        aria-label={`Legend: toggle ${legendNoun} in this view`}
        data-rich-chrome="true"
        className="-ml-1.5 mb-2 flex select-none flex-wrap gap-x-1.5 gap-y-0.5"
      >
        {scene.legend.map((entry) => (
          <button
            key={entry.id}
            type="button"
            aria-pressed={!entry.hidden}
            onClick={() => onToggleEntry(entry)}
            data-legend-series={entry.seriesIds.join(" ")}
            className={cn(
              "inline-flex max-w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-[12px] outline-none hover:bg-elevated focus-hairline",
              entry.hidden ? "text-muted-foreground line-through opacity-60" : "text-foreground",
            )}
            title={entry.hidden ? `Show ${entry.label}` : `Hide ${entry.label}`}
          >
            <ChartSwatch slot={entry.slot} kind={scene.kind} theme={appearance} uid={uid} />
            <span className="truncate">{entry.label}</span>
          </button>
        ))}
      </div>
      {view === "source" ? (
        <NativeChartSource source={sourceText} />
      ) : view === "data" ? (
        <NativeChartDataTable
          spec={spec}
          caption={`Data for ${spec.title}. Full dataset in source order.`}
        />
      ) : allHidden ? (
        <div
          className="flex flex-col items-center gap-2 py-8 text-xs text-muted-foreground"
          data-chart-empty-selection="true"
        >
          <span>All {seriesNoun} are hidden in this view. The stored data is unchanged.</span>
          <button
            type="button"
            onClick={onReset}
            className="rounded border border-border px-2 py-1 text-foreground outline-none hover:bg-elevated focus-hairline"
          >
            Reset view
          </button>
        </div>
      ) : (
        <div className="relative">
          <NativeChartSvg
            scene={scene}
            theme={appearance}
            uid={uid}
            items={items}
            focusedKey={focusedKey}
            onFocusItem={setFocusedKey}
            selectedSeriesId={smallMultiples ? selectedSeriesId : null}
            onSelectSeries={smallMultiples ? onSelectSeries : undefined}
            titleId={titleId}
            descriptionId={descriptionId}
          />
          {focused ? (
            <ChartTooltip item={focused} sceneWidth={scene.width} sceneHeight={scene.height} />
          ) : null}
        </div>
      )}
      <p aria-live="polite" className="sr-only">
        {focused ? announcement(focused) : ""}
      </p>
      <p id={descriptionId} className="mt-1 text-[11px] text-muted-foreground">
        {scene.summary}
        {view === "preview" && items.length > 0
          ? smallMultiples
            ? " Select a row to follow it across the panels; Escape clears it."
            : " Focus the chart and use arrow keys for exact values, or open the data view."
          : ""}
      </p>
      {spec.sourceNotes && spec.sourceNotes.length > 0 ? (
        <ul
          className="mt-1 list-disc pl-4 text-[11px] text-muted-foreground"
          aria-label="Source notes"
        >
          {spec.sourceNotes.map((note, index) => (
            <li key={index}>{note}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
