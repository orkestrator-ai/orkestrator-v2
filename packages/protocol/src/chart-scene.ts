/**
 * Deterministic chart layout for ChartSpecV1.
 *
 * `buildChartScene` turns a validated spec into a plain scene model: plot
 * bounds, domains, ticks, per-series geometry, legend entries, an accessible
 * summary and the rows of the equivalent data view. The renderer draws that
 * model with React; the backend serializes the same model to a self-contained
 * SVG for validation and export. Nothing here touches the DOM, evaluates
 * options or reads application state.
 */
import type {
  AreaChartSpecV1,
  ChartSpecV1,
  DonutChartSpecV1,
  LineChartSpecV1,
  ScatterChartSpecV1,
} from "./chart-spec.js";
import {
  layoutChartLegend,
  niceStep,
  normalizeDomain,
  numericTicks,
  scaleLinear,
  thinHorizontalTicks,
  valueAxisLabelWidth,
  type ChartTick,
} from "./chart-scales.js";
import { AXIS_FONT_SIZE, barLegend, buildBarScene } from "./chart-scene-bars.js";
import {
  CHART_RENDERER_VERSION,
  type ChartAxisScene,
  type ChartDataTable,
  type ChartLegendEntry,
  type ChartScene,
  type ChartSceneOptions,
  type DonutArc,
  type ScenePathSegment,
  type ScenePoint,
} from "./chart-scene-types.js";
import { toCsv, toHtmlTable, type CsvMode, type TabularCell } from "./tabular-export.js";

export * from "./chart-scales.js";
export * from "./chart-scene-types.js";
export { AXIS_FONT_SIZE, HEADING_FONT_SIZE, ROW_FONT_SIZE } from "./chart-scene-bars.js";

const DEFAULT_WIDTH = 640;
const DEFAULT_HEIGHT = 360;
/** Below this width (a phone, a split pane) a plot of the usual height is needlessly tall. */
const NARROW_WIDTH = 480;
const NARROW_HEIGHT = 280;

const TIME_STEPS_MS = [
  1_000, 5_000, 15_000, 30_000, 60_000, 300_000, 900_000, 1_800_000, 3_600_000, 10_800_000,
  21_600_000, 43_200_000, 86_400_000, 172_800_000, 604_800_000, 2_592_000_000, 7_776_000_000,
  31_536_000_000,
];

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatUtc(ms: number, step = 86_400_000): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(ms);
  const day = `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
  if (step >= 86_400_000) return day;
  const time = `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}`;
  return step >= 60_000 ? `${day} ${time}` : `${day} ${time}:${pad2(date.getUTCSeconds())}`;
}

function timeDomain(
  min: number,
  max: number,
  range: [number, number],
): { domain: [number, number]; ticks: ChartTick[] } {
  let lo = min;
  let hi = max;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = 0;
    hi = 86_400_000;
  }
  if (lo === hi) {
    lo -= 43_200_000;
    hi += 43_200_000;
  }
  const target = (hi - lo) / 5;
  const step = TIME_STEPS_MS.find((candidate) => candidate >= target) ?? niceStep(hi - lo);
  const domain: [number, number] = [lo, hi];
  const ticks: ChartTick[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi && ticks.length < 12; t += step) {
    ticks.push({
      value: t,
      position: scaleLinear(t, domain, range),
      label: `${formatUtc(t, step)}`,
    });
  }
  return { domain, ticks };
}

function legendFor(
  items: ReadonlyArray<{ id: string; label: string }>,
  hidden: ReadonlySet<string>,
): ChartLegendEntry[] {
  return items.map((item, index) => ({
    id: item.id,
    label: item.label,
    slot: index,
    hidden: hidden.has(item.id),
    seriesIds: [item.id],
  }));
}

function legendOf(spec: ChartSpecV1, hidden: ReadonlySet<string>): ChartLegendEntry[] {
  if (spec.kind === "bar") return barLegend(spec.series, hidden);
  return legendFor(spec.kind === "donut" ? spec.slices : spec.series, hidden);
}

/** Legend text as an export prints it, where a hidden entry cannot be struck through. */
export function chartLegendLabels(legend: readonly ChartLegendEntry[]): string[] {
  return legend.map((entry) => (entry.hidden ? `${entry.label} (hidden)` : entry.label));
}

type XYSpec = LineChartSpecV1 | AreaChartSpecV1 | ScatterChartSpecV1;

function buildXYScene(
  spec: XYSpec,
  width: number,
  height: number,
  top: number,
  hidden: ReadonlySet<string>,
): ChartScene {
  const visible = spec.series.filter((series) => !hidden.has(series.id));
  const xs: number[] = [];
  const ys: number[] = [];
  for (const series of visible) {
    for (const point of series.points) {
      xs.push(point.x);
      if (point.y !== null) ys.push(point.y);
    }
  }
  const { domain: yDomain, step: yStep } = normalizeDomain(
    ys.length ? Math.min(...ys) : 0,
    ys.length ? Math.max(...ys) : 0,
    { includeZero: spec.kind === "area", pad: spec.kind !== "area" },
  );
  const left = valueAxisLabelWidth(yDomain, yStep, AXIS_FONT_SIZE);
  const plot = {
    x: left,
    y: top,
    width: Math.max(1, width - left - 16),
    height: Math.max(1, height - top - 56),
  };
  const xRange: [number, number] = [plot.x, plot.x + plot.width];
  const yRange: [number, number] = [plot.y + plot.height, plot.y];
  const xMin = xs.length ? Math.min(...xs) : 0;
  const xMax = xs.length ? Math.max(...xs) : 1;
  let xAxis: ChartAxisScene;
  if (spec.xAxis.kind === "utc-time") {
    const time = timeDomain(xMin, xMax, xRange);
    xAxis = {
      label: spec.xAxis.label,
      unit: "UTC",
      kind: "utc-time",
      domain: time.domain,
      ticks: thinHorizontalTicks(time.ticks, AXIS_FONT_SIZE),
    };
  } else {
    const { domain, step } = normalizeDomain(xMin, xMax, {
      includeZero: false,
      pad: spec.kind === "scatter",
    });
    xAxis = {
      label: spec.xAxis.label,
      unit: spec.xAxis.unit,
      kind: "number",
      domain,
      ticks: thinHorizontalTicks(numericTicks(domain, step, xRange), AXIS_FONT_SIZE),
    };
  }
  const yAxis: ChartAxisScene = {
    label: spec.yAxis.label,
    unit: spec.yAxis.unit,
    kind: "number",
    domain: yDomain,
    ticks: numericTicks(yDomain, yStep, yRange),
  };
  const slotOf = new Map(spec.series.map((series, index) => [series.id, index]));
  const segments: ScenePathSegment[] = [];
  const areas: ScenePathSegment[] = [];
  const points: ScenePoint[] = [];
  const baselineY = spec.kind === "area" ? scaleLinear(0, yDomain, yRange) : null;
  for (const series of visible) {
    const slot = slotOf.get(series.id) ?? 0;
    let current: Array<{ px: number; py: number }> = [];
    const flush = () => {
      if (current.length === 0) return;
      if (spec.kind !== "scatter") segments.push({ seriesId: series.id, slot, points: current });
      if (spec.kind === "area" && baselineY !== null) {
        const first = current[0]!;
        const last = current[current.length - 1]!;
        areas.push({
          seriesId: series.id,
          slot,
          points: [...current, { px: last.px, py: baselineY }, { px: first.px, py: baselineY }],
        });
      }
      current = [];
    };
    series.points.forEach((point, index) => {
      if (point.y === null) {
        // A null closes the run: it never becomes zero or an interpolated span.
        flush();
        return;
      }
      const px = scaleLinear(point.x, xAxis.domain, xRange);
      const py = scaleLinear(point.y, yDomain, yRange);
      points.push({ seriesId: series.id, index, x: point.x, y: point.y, px, py, slot });
      current.push({ px, py });
    });
    flush();
  }
  const nulls = spec.series.reduce(
    (count, series) => count + series.points.filter((point) => point.y === null).length,
    0,
  );
  const totalPoints = spec.series.reduce((count, series) => count + series.points.length, 0);
  const kindLabel = spec.kind === "line" ? "Line" : spec.kind === "area" ? "Area" : "Scatter";
  return {
    kind: spec.kind,
    rendererVersion: CHART_RENDERER_VERSION,
    width,
    height,
    title: spec.title,
    description: spec.description,
    summary: `${kindLabel} chart with ${spec.series.length} series and ${totalPoints} points${nulls ? `; ${nulls} gaps` : ""}. X axis: ${spec.xAxis.label}${spec.xAxis.kind === "utc-time" ? " (UTC)" : ""}. Y axis: ${spec.yAxis.label}${spec.yAxis.unit ? ` (${spec.yAxis.unit})` : ""}.`,
    legend: legendFor(spec.series, hidden),
    plot,
    xAxis,
    yAxis,
    segments,
    areas,
    points,
    baselineY,
  };
}

/** Kahan-compensated sum of nonnegative finite values. */
export function stableSum(values: readonly number[]): number {
  let sum = 0;
  let compensation = 0;
  for (const value of values) {
    const y = value - compensation;
    const t = sum + y;
    compensation = t - sum - y;
    sum = t;
  }
  return sum;
}

function polar(cx: number, cy: number, radius: number, angle: number) {
  return { x: cx + radius * Math.sin(angle), y: cy - radius * Math.cos(angle) };
}

function round(value: number): string {
  return String(Math.round(value * 1000) / 1000);
}

function arcPath(
  cx: number,
  cy: number,
  outer: number,
  inner: number,
  start: number,
  end: number,
): string {
  const largeArc = end - start > Math.PI ? 1 : 0;
  const o0 = polar(cx, cy, outer, start);
  const o1 = polar(cx, cy, outer, end);
  const i1 = polar(cx, cy, inner, end);
  const i0 = polar(cx, cy, inner, start);
  return [
    `M${round(o0.x)} ${round(o0.y)}`,
    `A${round(outer)} ${round(outer)} 0 ${largeArc} 1 ${round(o1.x)} ${round(o1.y)}`,
    `L${round(i1.x)} ${round(i1.y)}`,
    `A${round(inner)} ${round(inner)} 0 ${largeArc} 0 ${round(i0.x)} ${round(i0.y)}`,
    "Z",
  ].join(" ");
}

/** Full ring as two half arcs so a single positive slice never collapses. */
function ringPath(cx: number, cy: number, outer: number, inner: number): string {
  return [
    `M${round(cx)} ${round(cy - outer)}`,
    `A${round(outer)} ${round(outer)} 0 1 1 ${round(cx)} ${round(cy + outer)}`,
    `A${round(outer)} ${round(outer)} 0 1 1 ${round(cx)} ${round(cy - outer)}`,
    `M${round(cx)} ${round(cy - inner)}`,
    `A${round(inner)} ${round(inner)} 0 1 0 ${round(cx)} ${round(cy + inner)}`,
    `A${round(inner)} ${round(inner)} 0 1 0 ${round(cx)} ${round(cy - inner)}`,
    "Z",
  ].join(" ");
}

function buildDonutScene(
  spec: DonutChartSpecV1,
  width: number,
  height: number,
  top: number,
  hidden: ReadonlySet<string>,
): ChartScene {
  const plot = { x: 16, y: top, width: width - 32, height: Math.max(1, height - top - 16) };
  const center = { x: plot.x + plot.width / 2, y: plot.y + plot.height / 2 };
  const outerRadius = Math.max(8, Math.min(plot.width, plot.height) / 2 - 8);
  const innerRadius = outerRadius * 0.6;
  const visible = spec.slices.filter((slice) => !hidden.has(slice.id));
  const total = stableSum(visible.map((slice) => slice.value));
  const positive = visible.filter((slice) => slice.value > 0);
  const slotOf = new Map(spec.slices.map((slice, index) => [slice.id, index]));
  const arcs: DonutArc[] = [];
  let angle = 0;
  for (const slice of visible) {
    const slot = slotOf.get(slice.id) ?? 0;
    if (total <= 0 || slice.value <= 0) {
      arcs.push({
        id: slice.id,
        label: slice.label,
        value: slice.value,
        percent: 0,
        startAngle: angle,
        endAngle: angle,
        slot,
        fullRing: false,
        path: "",
      });
      continue;
    }
    const fraction = slice.value / total;
    const percent = fraction * 100;
    if (positive.length === 1) {
      arcs.push({
        id: slice.id,
        label: slice.label,
        value: slice.value,
        percent: 100,
        startAngle: 0,
        endAngle: Math.PI * 2,
        slot,
        fullRing: true,
        path: ringPath(center.x, center.y, outerRadius, innerRadius),
      });
      continue;
    }
    const end = angle + fraction * Math.PI * 2;
    arcs.push({
      id: slice.id,
      label: slice.label,
      value: slice.value,
      percent,
      startAngle: angle,
      endAngle: end,
      slot,
      fullRing: false,
      path: arcPath(center.x, center.y, outerRadius, innerRadius, angle, end),
    });
    angle = end;
  }
  const empty = total <= 0;
  return {
    kind: "donut",
    rendererVersion: CHART_RENDERER_VERSION,
    width,
    height,
    title: spec.title,
    description: spec.description,
    summary: empty
      ? `Donut chart with ${spec.slices.length} entries and no positive values.`
      : `Donut chart with ${spec.slices.length} entries totalling ${total}${spec.unit ? ` ${spec.unit}` : ""}.`,
    legend: legendFor(spec.slices, hidden),
    plot,
    center,
    outerRadius,
    innerRadius,
    arcs,
    total,
    empty,
  };
}

export function buildChartScene(spec: ChartSpecV1, options: ChartSceneOptions = {}): ChartScene {
  const width = Math.max(240, Math.min(4096, Math.round(options.width ?? DEFAULT_WIDTH)));
  const requested = options.height ?? (width < NARROW_WIDTH ? NARROW_HEIGHT : DEFAULT_HEIGHT);
  const hidden = options.hiddenSeriesIds ?? new Set<string>();
  const legendInside = options.legend !== "outside";
  const legendHeight = legendInside
    ? layoutChartLegend(chartLegendLabels(legendOf(spec, hidden)), width).height
    : 0;
  const top = legendInside ? Math.max(40, legendHeight + 8) : 14;
  // A legend past its usual room adds height; it never eats into the plot.
  const height =
    Math.max(160, Math.min(4096, Math.round(requested))) + (legendInside ? top - 40 : 0);
  switch (spec.kind) {
    case "bar":
      return buildBarScene(spec, { width, height, top, legendInside }, hidden);
    case "line":
    case "area":
    case "scatter":
      return buildXYScene(spec, width, height, top, hidden);
    case "donut":
      return buildDonutScene(spec, width, height, top, hidden);
  }
}

/**
 * Data view rows, always in source order; also the CSV schema. Missing values
 * stay empty cells. The group and interval columns exist only in a chart that
 * uses them, so the CSV of every other bar chart is unchanged.
 */
export function chartDataTable(
  spec: ChartSpecV1,
  options: { hiddenSeriesIds?: ReadonlySet<string> } = {},
): ChartDataTable {
  const hidden = options.hiddenSeriesIds ?? new Set<string>();
  switch (spec.kind) {
    case "bar": {
      const grouped = spec.series.some((series) => series.group !== undefined);
      const interval = spec.series.some((series) =>
        series.points.some((point) => point.low !== undefined),
      );
      const rows: TabularCell[][] = [];
      for (const series of spec.series) {
        if (hidden.has(series.id)) continue;
        const points = new Map(series.points.map((point) => [point.categoryId, point]));
        for (const category of spec.categories) {
          const point = points.get(category.id);
          rows.push([
            category.id,
            category.label,
            series.id,
            series.label,
            ...(grouped ? [series.group ?? null] : []),
            point?.value ?? null,
            ...(interval ? [point?.low ?? null, point?.high ?? null] : []),
          ]);
        }
      }
      return {
        header: [
          "category_id",
          "category_label",
          "series_id",
          "series_label",
          ...(grouped ? ["series_group"] : []),
          "value",
          ...(interval ? ["low", "high"] : []),
        ],
        rows,
        note: "Empty value cells are missing observations, not zero.",
      };
    }
    case "line":
    case "area":
    case "scatter": {
      const utc = spec.xAxis.kind === "utc-time";
      const rows: TabularCell[][] = [];
      for (const series of spec.series) {
        if (hidden.has(series.id)) continue;
        for (const point of series.points) {
          const row: TabularCell[] = [series.id, series.label, point.x];
          if (utc) row.push(new Date(point.x).toISOString());
          row.push(point.y);
          rows.push(row);
        }
      }
      return {
        header: utc
          ? ["series_id", "series_label", "x_epoch_ms", "x_utc", "y"]
          : ["series_id", "series_label", "x", "y"],
        rows,
        note: spec.kind === "scatter" ? undefined : "Empty y cells are gaps, not zero.",
      };
    }
    case "donut":
      return {
        header: ["id", "label", "value"],
        rows: spec.slices
          .filter((slice) => !hidden.has(slice.id))
          .map((slice) => [slice.id, slice.label, slice.value]),
      };
  }
}

export function chartToCsv(
  spec: ChartSpecV1,
  options: { hiddenSeriesIds?: ReadonlySet<string>; mode?: CsvMode } = {},
): string {
  const table = chartDataTable(spec, options);
  return toCsv(table.header, table.rows, options.mode ?? "exact");
}

/** The same table as `chartToCsv`, as HTML for the clipboard's `text/html` flavor. */
export function chartToHtmlTable(
  spec: ChartSpecV1,
  options: { hiddenSeriesIds?: ReadonlySet<string>; mode?: CsvMode } = {},
): string {
  const table = chartDataTable(spec, options);
  return toHtmlTable(table.header, table.rows, options.mode ?? "exact");
}
