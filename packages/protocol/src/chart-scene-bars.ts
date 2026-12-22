/**
 * Bar layout for `buildChartScene`: vertical columns, horizontal rows and
 * small multiples (one panel of horizontal rows per category, all on one
 * scale). The three share values, colour slots, order and domain, and differ
 * only in where they put the bars.
 */
import type { BarChartPoint, BarChartSeries, BarChartSpecV1 } from "./chart-spec.js";
import {
  estimateTextWidth,
  fitChartText,
  normalizeDomain,
  numericTicks,
  scaleLinear,
  thinHorizontalTicks,
  valueAxisLabelWidth,
  valueLabelFormatter,
  wrapChartText,
} from "./chart-scales.js";
import {
  CHART_RENDERER_VERSION,
  type BarCategoryScene,
  type BarChartScene,
  type BarRect,
  type ChartLegendEntry,
  type PlotRect,
} from "./chart-scene-types.js";

/** Bars never fill their slot: past this the leftover band stays empty. */
const MAX_BAR_THICKNESS = 24;
/** Space between neighbouring bars, so that they separate without an outline. */
const BAR_GAP = 2;
const BAR_RADIUS = 4;
export const AXIS_FONT_SIZE = 11;
export const ROW_FONT_SIZE = 12;
export const HEADING_FONT_SIZE = 13;
/** Two panels side by side from this width; one column below it (a phone, a split pane). */
const TWO_COLUMN_WIDTH = 520;

/** Legend id of a group: a control character keeps it apart from every series id. */
function groupKey(group: string): string {
  return `\u0000${group}`;
}

/**
 * One legend entry per series, or per group when any series names one (a
 * series without a group then stands for itself). Slots follow first
 * appearance in the source, so hiding or sorting never repaints a bar.
 */
export function barLegend(
  series: readonly BarChartSeries[],
  hidden: ReadonlySet<string>,
): ChartLegendEntry[] {
  const entries = new Map<string, ChartLegendEntry>();
  for (const item of series) {
    const id = item.group === undefined ? item.id : groupKey(item.group);
    const entry = entries.get(id);
    if (entry) entry.seriesIds.push(item.id);
    else {
      entries.set(id, {
        id,
        label: item.group ?? item.label,
        slot: entries.size,
        hidden: false,
        seriesIds: [item.id],
      });
    }
  }
  return Array.from(entries.values(), (entry) => ({
    ...entry,
    hidden: entry.seriesIds.every((id) => hidden.has(id)),
  }));
}

interface Row {
  series: BarChartSeries;
  point: BarChartPoint | undefined;
}

interface BarModel {
  spec: BarChartSpecV1;
  categories: Array<{ id: string; label: string; rows: Row[] }>;
  visible: BarChartSeries[];
  legend: ChartLegendEntry[];
  slotOf: Map<string, number>;
  domain: [number, number];
  step: number;
  formatValue: (value: number) => string;
}

/** Order by value; missing values stay last and ties keep source order. */
function byValue<T>(
  items: readonly T[],
  valueOf: (item: T) => number | null,
  sort: BarChartSpecV1["sort"],
): T[] {
  if (sort === undefined || sort === "none") return [...items];
  const sign = sort === "ascending" ? 1 : -1;
  return [...items].sort((a, b) => {
    const left = valueOf(a);
    const right = valueOf(b);
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    return (left - right) * sign;
  });
}

function barModel(spec: BarChartSpecV1, hidden: ReadonlySet<string>): BarModel {
  const visible = spec.series.filter((series) => !hidden.has(series.id));
  const legend = barLegend(spec.series, hidden);
  const slotOf = new Map(
    legend.flatMap((entry) => entry.seriesIds.map((id) => [id, entry.slot] as const)),
  );
  const pointsOf = new Map(
    spec.series.map((series) => [
      series.id,
      new Map(series.points.map((point) => [point.categoryId, point])),
    ]),
  );
  const pointAt = (seriesId: string, categoryId: string) => pointsOf.get(seriesId)?.get(categoryId);

  let min = 0;
  let max = 0;
  for (const series of visible) {
    for (const point of series.points) {
      if (point.value === null) continue;
      min = Math.min(min, point.low ?? point.value);
      max = Math.max(max, point.high ?? point.value);
    }
  }
  const { domain, step } = normalizeDomain(min, max, { includeZero: true, pad: false });

  // A single series has nothing to order inside a category, so the
  // categories themselves are ranked: the ordinary ranked bar chart.
  const only = spec.series.length === 1 ? spec.series[0] : undefined;
  const categories = only
    ? byValue(spec.categories, (item) => pointAt(only.id, item.id)?.value ?? null, spec.sort)
    : spec.categories;
  return {
    spec,
    visible,
    legend,
    slotOf,
    domain,
    step,
    categories: categories.map((category) => ({
      ...category,
      rows: byValue(
        visible.map((series) => ({ series, point: pointAt(series.id, category.id) })),
        (row) => row.point?.value ?? null,
        spec.sort,
      ),
    })),
    formatValue: valueLabelFormatter(
      spec.series.flatMap((series) =>
        series.points.flatMap((point) => (point.value === null ? [] : [point.value])),
      ),
      spec.yAxis.unit,
    ),
  };
}

function coordinate(value: number): number {
  return Math.round(value * 100) / 100;
}

/** A bar from `zero` to `end` along the value axis, rounded only at `end`. */
function barPath(
  horizontal: boolean,
  zero: number,
  end: number,
  start: number,
  thickness: number,
): string {
  const length = Math.abs(end - zero);
  if (length === 0) return "";
  const radius = Math.min(BAR_RADIUS, thickness / 2, length);
  const inner = end - Math.sign(end - zero) * radius;
  const stop = start + thickness;
  const at = (along: number, across: number) =>
    horizontal
      ? `${coordinate(along)} ${coordinate(across)}`
      : `${coordinate(across)} ${coordinate(along)}`;
  return [
    `M${at(zero, start)}`,
    `L${at(inner, start)}`,
    `Q${at(end, start)} ${at(end, start + radius)}`,
    `L${at(end, stop - radius)}`,
    `Q${at(end, stop)} ${at(inner, stop)}`,
    `L${at(zero, stop)}Z`,
  ].join("");
}

function placeBar(
  model: BarModel,
  row: Row,
  categoryId: string,
  placement: {
    horizontal: boolean;
    range: [number, number];
    start: number;
    thickness: number;
    hit: PlotRect;
  },
): BarRect {
  const { horizontal, range, start, thickness, hit } = placement;
  const at = (value: number) => scaleLinear(value, model.domain, range);
  const { value = null, low, high } = row.point ?? {};
  const zero = at(0);
  const end = value === null ? zero : at(value);
  const near = Math.min(zero, end);
  const length = Math.abs(end - zero);
  return {
    seriesId: row.series.id,
    categoryId,
    value,
    slot: model.slotOf.get(row.series.id) ?? 0,
    missing: value === null,
    ...(horizontal
      ? { x: near, y: start, width: length, height: thickness }
      : { x: start, y: near, width: thickness, height: length }),
    path: barPath(horizontal, zero, end, start, thickness),
    ...(low !== undefined && high !== undefined
      ? { low, high, whisker: { from: at(low), to: at(high), at: start + thickness / 2 } }
      : {}),
    hit,
  };
}

function axisTitle(axis: { label: string; unit?: string }): string {
  return axis.unit ? `${axis.label} (${axis.unit})` : axis.label;
}

function missingNote(model: BarModel): string {
  const missing = model.categories.reduce(
    (count, category) =>
      count + category.rows.filter((row) => (row.point?.value ?? null) === null).length,
    0,
  );
  if (missing === 0) return "";
  return missing === 1
    ? "; 1 missing value shown as a gap"
    : `; ${missing} missing values shown as gaps`;
}

function countOf(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function sceneBase(model: BarModel, width: number, height: number) {
  const { spec } = model;
  return {
    kind: "bar" as const,
    rendererVersion: CHART_RENDERER_VERSION as typeof CHART_RENDERER_VERSION,
    width,
    height,
    title: spec.title,
    description: spec.description,
    legend: model.legend,
    xAxis: {
      label: spec.xAxis.label,
      kind: "category" as const,
      domain: [0, Math.max(1, spec.categories.length)] as [number, number],
      ticks: [],
    },
  };
}

function buildVertical(
  model: BarModel,
  width: number,
  height: number,
  top: number,
  bottom: number,
): BarChartScene {
  const { spec, domain, step } = model;
  const left = valueAxisLabelWidth(domain, step, AXIS_FONT_SIZE);
  const band = Math.max(1, width - left - 16) / Math.max(1, model.categories.length);
  // Too narrow for any label: name every n-th category instead of none.
  const stride = Math.max(1, Math.ceil(30 / band));
  const lines = model.categories.map((category, index) =>
    index % stride === 0
      ? wrapChartText(category.label, band * stride - 6, AXIS_FONT_SIZE, stride === 1 ? 3 : 1)
      : [],
  );
  const labelLines = Math.max(1, ...lines.map((entry) => entry.length));
  const plot = {
    x: left,
    y: top,
    width: Math.max(1, width - left - 16),
    height: Math.max(1, height - top - bottom - (labelLines - 1) * 13),
  };
  const yRange: [number, number] = [plot.y + plot.height, plot.y];
  const slot = Math.min(
    (band * 0.8) / Math.max(1, model.visible.length),
    MAX_BAR_THICKNESS + BAR_GAP,
  );
  const gap = Math.min(BAR_GAP, slot * 0.25);
  const bars: BarRect[] = [];
  const categories = model.categories.map((category, index): BarCategoryScene => {
    const center = plot.x + band * index + band / 2;
    category.rows.forEach((row, rowIndex) => {
      const x = center - (slot * category.rows.length) / 2 + slot * rowIndex;
      bars.push(
        placeBar(model, row, category.id, {
          horizontal: false,
          range: yRange,
          start: x + gap / 2,
          thickness: slot - gap,
          hit: { x, y: plot.y, width: slot, height: plot.height },
        }),
      );
    });
    return {
      id: category.id,
      label: category.label,
      center,
      lines: lines[index]!,
      x: center,
      y: plot.y + plot.height + 16,
      anchor: "middle",
      heading: false,
    };
  });
  const zero = scaleLinear(0, domain, yRange);
  return {
    ...sceneBase(model, width, height),
    orientation: "vertical",
    layout: "grouped",
    plot,
    summary: `Bar chart with ${spec.categories.length} categories and ${spec.series.length} series${missingNote(model)}. Y axis: ${axisTitle(spec.yAxis)}.`,
    yAxis: {
      label: spec.yAxis.label,
      unit: spec.yAxis.unit,
      kind: "number",
      domain,
      ticks: numericTicks(domain, step, yRange),
    },
    categories,
    bars,
    gridSpans: [{ from: plot.x, to: plot.x + plot.width }],
    baselines: [{ x1: plot.x, x2: plot.x + plot.width, y1: zero, y2: zero }],
  };
}

/** Column widths of a list of rows: names, bars, values. Long names are cut, never the bars. */
function rowColumns(
  x: number,
  width: number,
  names: readonly string[],
  values: readonly string[],
): { labelX: number; labelWidth: number; barX: number; barWidth: number; valueX: number } {
  const widest = (texts: readonly string[]) =>
    Math.max(0, ...texts.map((text) => estimateTextWidth(text, ROW_FONT_SIZE)));
  const labelWidth = Math.min(widest(names), width * 0.4);
  const valueWidth = Math.min(widest(values), width * 0.25);
  const barX = x + labelWidth + 10;
  return {
    labelX: x,
    labelWidth,
    barX,
    barWidth: Math.max(1, x + width - valueWidth - 10 - barX),
    valueX: x + width,
  };
}

/** Baseline of 12px text centred on `middle`. */
function textBaseline(middle: number): number {
  return middle + 4;
}

function placeRow(
  model: BarModel,
  row: Row,
  category: { id: string; label: string },
  columns: ReturnType<typeof rowColumns>,
  placement: { y: number; pitch: number; thickness: number; name: boolean },
): BarRect {
  const middle = placement.y + placement.pitch / 2;
  const value = row.point?.value ?? null;
  const text = value === null ? "missing" : model.formatValue(value);
  return {
    ...placeBar(model, row, category.id, {
      horizontal: true,
      range: [columns.barX, columns.barX + columns.barWidth],
      start: middle - placement.thickness / 2,
      thickness: placement.thickness,
      hit: {
        x: columns.labelX,
        y: placement.y,
        width: columns.valueX - columns.labelX,
        height: placement.pitch,
      },
    }),
    ...(placement.name
      ? {
          rowLabel: {
            text: fitChartText(row.series.label, columns.labelWidth + 1, ROW_FONT_SIZE),
            full: row.series.label,
            x: columns.labelX,
            y: textBaseline(middle),
          },
        }
      : {}),
    valueLabel: { text, full: text, x: columns.valueX, y: textBaseline(middle) },
  };
}

function valueTexts(model: BarModel): string[] {
  return model.categories.flatMap((category) =>
    category.rows.map((row) =>
      row.point?.value === null || row.point === undefined
        ? "missing"
        : model.formatValue(row.point.value),
    ),
  );
}

/**
 * Rows down the page on one value axis. Categories are named at the left;
 * when several series share a colour group the rows carry the series names
 * instead, and each category becomes a heading above its rows.
 */
function buildHorizontal(
  model: BarModel,
  width: number,
  top: number,
  bottom: number,
  inset: number,
): BarChartScene {
  const { spec, domain, step } = model;
  const named = model.legend.some((entry) => entry.seriesIds.length > 1);
  const single = spec.series.length === 1;
  const pitch = single ? 24 : named ? 20 : 16;
  const thickness = single ? 14 : 12;
  const heading = named ? 20 : 0;
  const gap = single ? 0 : 12;
  const columns = rowColumns(
    inset,
    width - inset * 2,
    named ? spec.series.map((series) => series.label) : spec.categories.map((item) => item.label),
    valueTexts(model),
  );
  const bars: BarRect[] = [];
  const headedSpans: BarChartScene["gridSpans"] = [];
  let y = top;
  const categories = model.categories.map((category): BarCategoryScene => {
    const blockTop = y;
    const rowsTop = blockTop + heading;
    category.rows.forEach((row, index) => {
      bars.push(
        placeRow(model, row, category, columns, {
          y: rowsTop + index * pitch,
          pitch,
          thickness,
          name: named,
        }),
      );
    });
    const rowsHeight = category.rows.length * pitch;
    y = rowsTop + rowsHeight + gap;
    if (named) headedSpans.push({ from: rowsTop, to: rowsTop + rowsHeight });
    const center = rowsTop + rowsHeight / 2;
    const lines = named
      ? [fitChartText(category.label, width - inset * 2, HEADING_FONT_SIZE)]
      : wrapChartText(
          category.label,
          columns.labelWidth + 1,
          ROW_FONT_SIZE,
          rowsHeight >= 28 ? 2 : 1,
        );
    return {
      id: category.id,
      label: category.label,
      center,
      lines,
      x: columns.labelX,
      y: named ? blockTop + 13 : textBaseline(center) - (lines.length - 1) * 7,
      anchor: "start",
      heading: named,
    };
  });
  const plot = {
    x: columns.barX,
    y: top,
    width: columns.barWidth,
    height: Math.max(1, y - gap - top),
  };
  const range: [number, number] = [plot.x, plot.x + plot.width];
  const zero = scaleLinear(0, domain, range);
  // A heading spans the full width, so the lines stop above it instead of crossing its text.
  const gridSpans = named ? headedSpans : [{ from: plot.y, to: plot.y + plot.height }];
  const sorted = spec.sort === "ascending" || spec.sort === "descending";
  return {
    ...sceneBase(model, width, Math.round(plot.y + plot.height + bottom)),
    orientation: "horizontal",
    layout: "grouped",
    plot,
    summary: `Horizontal bar chart with ${countOf(spec.categories.length, "category", "categories")} and ${spec.series.length} series${sorted ? `, sorted ${spec.sort}` : ""}${missingNote(model)}. Values: ${axisTitle(spec.yAxis)}.`,
    yAxis: {
      label: spec.yAxis.label,
      unit: spec.yAxis.unit,
      kind: "number",
      domain,
      ticks: thinHorizontalTicks(numericTicks(domain, step, range), AXIS_FONT_SIZE),
    },
    categories,
    bars,
    gridSpans,
    baselines: gridSpans.map((span) => ({ x1: zero, x2: zero, y1: span.from, y2: span.to })),
  };
}

/** One panel per category, each a list of named rows, all on the same scale. */
function buildSmallMultiples(
  model: BarModel,
  width: number,
  top: number,
  bottom: number,
  inset: number,
): BarChartScene {
  const { spec, domain, step } = model;
  const gapX = 28;
  const gapY = 20;
  const heading = 24;
  const pitch = 22;
  const count = width >= TWO_COLUMN_WIDTH && model.categories.length > 1 ? 2 : 1;
  const panelWidth = (width - inset * 2 - gapX * (count - 1)) / count;
  const panelHeight = heading + model.visible.length * pitch;
  const names = spec.series.map((series) => series.label);
  const values = valueTexts(model);
  const bars: BarRect[] = [];
  const baselines: BarChartScene["baselines"] = [];
  const categories = model.categories.map((category, index): BarCategoryScene => {
    const x = inset + (index % count) * (panelWidth + gapX);
    const y = top + Math.floor(index / count) * (panelHeight + gapY);
    const columns = rowColumns(x, panelWidth, names, values);
    category.rows.forEach((row, rowIndex) => {
      bars.push(
        placeRow(model, row, category, columns, {
          y: y + heading + rowIndex * pitch,
          pitch,
          thickness: 12,
          name: true,
        }),
      );
    });
    const zero = scaleLinear(0, domain, [columns.barX, columns.barX + columns.barWidth]);
    baselines.push({ x1: zero, x2: zero, y1: y + heading, y2: y + panelHeight });
    return {
      id: category.id,
      label: category.label,
      center: y + heading + (model.visible.length * pitch) / 2,
      lines: [fitChartText(category.label, panelWidth, HEADING_FONT_SIZE)],
      x,
      y: y + 14,
      anchor: "start",
      heading: true,
    };
  });
  const panelRows = Math.max(1, Math.ceil(model.categories.length / count));
  const plot = {
    x: inset,
    y: top,
    width: width - inset * 2,
    height: panelRows * panelHeight + (panelRows - 1) * gapY,
  };
  const groups =
    model.legend.length < spec.series.length ? ` in ${model.legend.length} groups` : "";
  const sorted = spec.sort === "ascending" || spec.sort === "descending";
  const [low, high] = domain.map((value) => valueLabelFormatter([value], spec.yAxis.unit)(value));
  return {
    ...sceneBase(model, width, Math.round(plot.y + plot.height + bottom)),
    orientation: "horizontal",
    layout: "small-multiples",
    plot,
    summary: `${countOf(spec.categories.length, "panel", "panels")} by ${spec.xAxis.label || "category"}, each comparing ${spec.series.length} series${groups}${sorted ? `, sorted ${spec.sort}` : ""}${missingNote(model)}. Values: ${axisTitle(spec.yAxis)}; every panel runs from ${low} to ${high}.`,
    yAxis: {
      label: spec.yAxis.label,
      unit: spec.yAxis.unit,
      kind: "number",
      domain,
      ticks: numericTicks(domain, step, [0, 1]),
    },
    categories,
    bars,
    gridSpans: [],
    baselines,
  };
}

export function buildBarScene(
  spec: BarChartSpecV1,
  size: { width: number; height: number; top: number; legendInside: boolean },
  hidden: ReadonlySet<string>,
): BarChartScene {
  const model = barModel(spec, hidden);
  // On screen the card pads the drawing; an export is its own page and needs a margin.
  const inset = size.legendInside ? 12 : 2;
  if (spec.layout === "small-multiples") {
    // An export has no summary line beside it, so it prints the scale below the panels.
    return buildSmallMultiples(model, size.width, size.top, size.legendInside ? 32 : 4, inset);
  }
  if (spec.orientation === "horizontal")
    return buildHorizontal(model, size.width, size.top, 44, inset);
  return buildVertical(model, size.width, size.height, size.top, 56);
}
