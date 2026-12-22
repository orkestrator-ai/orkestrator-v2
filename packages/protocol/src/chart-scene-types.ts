/** The scene model `buildChartScene` produces; drawn by the renderer and by `chartSceneToSvg`. */
import type { BarLayout, BarOrientation } from "./chart-spec.js";
import type { ChartTick } from "./chart-scales.js";
import type { TabularCell } from "./tabular-export.js";

// v2: horizontal bars, small multiples, groups, whiskers, the colour-blind-safe palette,
// rounded thin bars and textured exports. Bump it whenever a stored chart would look different.
export const CHART_RENDERER_VERSION = "native-chart:v2";

export interface ChartSceneOptions {
  width?: number;
  /**
   * Ignored by horizontal bars and small multiples: their rows set the height,
   * so that a long list scrolls with the page instead of being squeezed.
   */
  height?: number;
  /** View-only selection; never changes stored data or default exports. */
  hiddenSeriesIds?: ReadonlySet<string>;
  /**
   * `inside` (default) keeps room at the top for the legend that
   * `chartSceneToSvg` draws; `outside` is for a caller with its own legend.
   */
  legend?: "inside" | "outside";
}

export interface ChartAxisScene {
  label: string;
  unit?: string;
  kind: "category" | "number" | "utc-time";
  domain: [number, number];
  ticks: ChartTick[];
}

export interface ChartLegendEntry {
  id: string;
  label: string;
  /** Palette slot by stable source order; identical across view toggles. */
  slot: number;
  hidden: boolean;
  /** The series (or slice) ids this entry stands for: a group's members, or just its own. */
  seriesIds: string[];
}

export interface PlotRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Text placed by the layout: `text` fits its space, `full` is what it stands for. */
export interface ChartLabel {
  text: string;
  full: string;
  x: number;
  y: number;
}

export interface BarRect extends PlotRect {
  seriesId: string;
  categoryId: string;
  value: number | null;
  slot: number;
  missing: boolean;
  /** Outline with a rounded data end and a square base; empty for a zero or missing value. */
  path: string;
  low?: number;
  high?: number;
  /** Whisker ends along the value axis, and its position across the bar. */
  whisker?: { from: number; to: number; at: number };
  /** Pointer target: the bar's whole slot or row, not only the painted pixels. */
  hit: PlotRect;
  /** Left-aligned series name of the row, where rows are named directly. */
  rowLabel?: ChartLabel;
  /** Right-aligned value in the row's value column (horizontal bars). */
  valueLabel?: ChartLabel;
}

export interface BarCategoryScene {
  id: string;
  label: string;
  /** Centre along the category axis: an x for vertical bars, a y for horizontal ones. */
  center: number;
  /** Lines of the axis label, first baseline at (`x`, `y`); empty when there is no room for it. */
  lines: string[];
  x: number;
  y: number;
  anchor: "start" | "middle";
  /** A panel or block title rather than an axis label. */
  heading: boolean;
}

export interface ScenePoint {
  seriesId: string;
  index: number;
  x: number;
  y: number;
  px: number;
  py: number;
  slot: number;
}

export interface ScenePathSegment {
  seriesId: string;
  slot: number;
  points: Array<{ px: number; py: number }>;
}

export interface DonutArc {
  id: string;
  label: string;
  value: number;
  /** Derived percentage of the positive total; zero entries report 0. */
  percent: number;
  startAngle: number;
  endAngle: number;
  slot: number;
  fullRing: boolean;
  path: string;
}

export interface ChartDataTable {
  header: string[];
  rows: TabularCell[][];
  note?: string;
}

export interface SceneBase {
  rendererVersion: typeof CHART_RENDERER_VERSION;
  width: number;
  height: number;
  title: string;
  description: string;
  summary: string;
  legend: ChartLegendEntry[];
  plot: PlotRect;
}

export interface BarChartScene extends SceneBase {
  kind: "bar";
  orientation: BarOrientation;
  layout: BarLayout;
  xAxis: ChartAxisScene;
  /** The value axis, whichever way it runs; its tick positions are x when horizontal. */
  yAxis: ChartAxisScene;
  categories: BarCategoryScene[];
  /** In display order: by category or panel, then sorted when the spec asks for it. */
  bars: BarRect[];
  /**
   * Where the value gridlines run, across the value axis. More than one
   * stretch when category headings interrupt them; none in small multiples.
   */
  gridSpans: Array<{ from: number; to: number }>;
  /** The zero line, one per panel or per interrupted stretch. */
  baselines: Array<{ x1: number; y1: number; x2: number; y2: number }>;
}

export type ChartScene =
  | BarChartScene
  | (SceneBase & {
      kind: "line" | "area" | "scatter";
      xAxis: ChartAxisScene;
      yAxis: ChartAxisScene;
      segments: ScenePathSegment[];
      /** Closed polygons for area fills, one per nonnull run. */
      areas: ScenePathSegment[];
      points: ScenePoint[];
      baselineY: number | null;
    })
  | (SceneBase & {
      kind: "donut";
      center: { x: number; y: number };
      outerRadius: number;
      innerRadius: number;
      arcs: DonutArc[];
      total: number;
      empty: boolean;
    });
