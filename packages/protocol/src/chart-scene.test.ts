import { describe, expect, test } from "bun:test";
import {
  AXIS_FONT_SIZE,
  buildChartScene,
  chartDataTable,
  chartToCsv,
  estimateTextWidth,
  formatExactValue,
  niceStep,
  normalizeDomain,
  scaleLinear,
  stableSum,
  valueLabelFormatter,
  wrapChartText,
} from "./chart-scene";
import { chartSceneToSvg } from "./chart-svg";
import type { BarChartSpecV1, ChartSpecV1 } from "./chart-spec";
import { REPRESENTATIVE_BAR_CHART } from "./testing/rich-content-fixtures";

describe("scales and ticks", () => {
  test("maps with p0 + (v - d0) / (d1 - d0) * (p1 - p0)", () => {
    expect(scaleLinear(5, [0, 10], [100, 0])).toBe(50);
    expect(scaleLinear(0, [-10, 10], [0, 200])).toBe(100);
    expect(() => scaleLinear(1, [3, 3], [0, 1])).toThrow("Degenerate domain");
  });

  test("uses 1/2/5 steps", () => {
    expect(niceStep(10, 5)).toBe(2);
    expect(niceStep(100, 5)).toBe(20);
    expect(niceStep(0.7, 5)).toBe(0.2);
    expect(niceStep(37, 5)).toBe(10);
  });

  test("bars and areas include zero; constants get a nonzero domain", () => {
    expect(normalizeDomain(5, 9, { includeZero: true, pad: false }).domain[0]).toBe(0);
    const constant = normalizeDomain(7, 7, { includeZero: false, pad: true }).domain;
    expect(constant[1]).toBeGreaterThan(constant[0]);
    const zeroConstant = normalizeDomain(0, 0, { includeZero: true, pad: false }).domain;
    expect(zeroConstant[1]).toBeGreaterThan(zeroConstant[0]);
    const negative = normalizeDomain(-4, -1, { includeZero: true, pad: false }).domain;
    expect(negative[1]).toBe(0);
    expect(negative[0]).toBeLessThanOrEqual(-4);
  });

  test("stable sum handles many small values", () => {
    expect(stableSum(Array.from({ length: 10 }, () => 0.1))).toBeCloseTo(1, 12);
  });
});

describe("representative bar chart geometry", () => {
  const scene = buildChartScene(REPRESENTATIVE_BAR_CHART, { width: 640, height: 360 });
  if (scene.kind !== "bar") throw new Error("expected bar scene");
  const bar = (series: string, category: string) =>
    scene.bars.find(
      (candidate) => candidate.seriesId === series && candidate.categoryId === category,
    )!;

  test("six category/series positions with one visibly missing value", () => {
    expect(scene.bars).toHaveLength(6);
    expect(scene.bars.filter((candidate) => candidate.missing)).toHaveLength(1);
    expect(bar("b", "browser").missing).toBe(true);
    expect(bar("b", "browser").value).toBeNull();
  });

  test("44 is taller than 40 and heights match the scale exactly", () => {
    expect(bar("b", "unit").height).toBeGreaterThan(bar("a", "unit").height);
    const [d0, d1] = scene.yAxis.domain;
    const plotHeight = scene.plot.height;
    expect(bar("a", "unit").height).toBeCloseTo((40 / (d1 - d0)) * plotHeight, 9);
    expect(bar("a", "integration").height).toBeCloseTo(bar("b", "integration").height, 9);
  });

  test("zero baseline sits at the bottom of a nonnegative domain", () => {
    expect(scene.yAxis.domain[0]).toBe(0);
    expect(scene.baselines[0]!.y1).toBeCloseTo(scene.plot.y + scene.plot.height, 9);
  });

  test("legend keeps source order and stable slots; toggling only changes the view", () => {
    expect(scene.legend.map((entry) => [entry.label, entry.slot])).toEqual([
      ["Run A", 0],
      ["Run B", 1],
    ]);
    const hidden = buildChartScene(REPRESENTATIVE_BAR_CHART, { hiddenSeriesIds: new Set(["a"]) });
    if (hidden.kind !== "bar") throw new Error("expected bar scene");
    expect(hidden.bars.every((candidate) => candidate.seriesId === "b")).toBe(true);
    expect(hidden.legend.find((entry) => entry.id === "b")?.slot).toBe(1);
    expect(REPRESENTATIVE_BAR_CHART.series).toHaveLength(2);
  });

  test("data view and CSV keep exact values, order and empty missing cells", () => {
    const table = chartDataTable(REPRESENTATIVE_BAR_CHART);
    expect(table.rows.map((row) => row[4])).toEqual([40, 12, 8, 44, 12, null]);
    const csv = chartToCsv(REPRESENTATIVE_BAR_CHART);
    expect(csv.split("\r\n")[6]).toBe("browser,Browser,b,Run B,");
    expect(csv).not.toContain("null");
  });

  test("SVG export is self-contained and readable in both themes", () => {
    for (const theme of ["light", "dark"] as const) {
      const svg = chartSceneToSvg(scene, theme);
      expect(svg).toContain("<title>Illustrative test outcomes</title>");
      expect(svg).toContain('viewBox="0 0 640 360"');
      // `url(#…)` names a pattern inside the document; nothing outside it is reachable.
      expect(svg).not.toMatch(/href|<script|url\((?!#)|@import|https?:\/\/(?!www\.w3\.org)/);
    }
  });
});

describe("line, area, scatter and donut geometry", () => {
  test("a null closes the line segment instead of becoming zero", () => {
    const spec: ChartSpecV1 = {
      schemaVersion: 1,
      kind: "line",
      title: "t",
      description: "",
      xAxis: { kind: "number", label: "x" },
      yAxis: { label: "y" },
      series: [
        {
          id: "s",
          label: "S",
          points: [
            { x: 0, y: 1 },
            { x: 1, y: 2 },
            { x: 2, y: null },
            { x: 3, y: 3 },
          ],
        },
      ],
    };
    const scene = buildChartScene(spec);
    if (scene.kind !== "line") throw new Error("expected line");
    expect(scene.segments.map((segment) => segment.points.length)).toEqual([2, 1]);
    expect(scene.points).toHaveLength(3);
  });

  test("area closes each nonnull run down to the zero baseline", () => {
    const spec: ChartSpecV1 = {
      schemaVersion: 1,
      kind: "area",
      title: "t",
      description: "",
      xAxis: { kind: "utc-time", label: "time" },
      yAxis: { label: "y" },
      series: [
        {
          id: "s",
          label: "S",
          points: [
            { x: 0, y: 5 },
            { x: 3_600_000, y: 10 },
            { x: 7_200_000, y: null },
            { x: 10_800_000, y: 4 },
          ],
        },
      ],
    };
    const scene = buildChartScene(spec);
    if (scene.kind !== "area") throw new Error("expected area");
    expect(scene.areas).toHaveLength(2);
    expect(scene.yAxis.domain[0]).toBe(0);
    for (const area of scene.areas) {
      expect(area.points.at(-1)!.py).toBeCloseTo(scene.baselineY!, 9);
    }
    expect(scene.xAxis.ticks.every((tick) => /^\d{4}-\d{2}-\d{2}/.test(tick.label))).toBe(true);
    expect(chartDataTable(spec).header).toContain("x_utc");
  });

  test("scatter keeps coincident points", () => {
    const spec: ChartSpecV1 = {
      schemaVersion: 1,
      kind: "scatter",
      title: "t",
      description: "",
      xAxis: { kind: "number", label: "x" },
      yAxis: { label: "y" },
      series: [
        {
          id: "s",
          label: "S",
          points: [
            { x: 1, y: 1 },
            { x: 1, y: 1 },
          ],
        },
      ],
    };
    const scene = buildChartScene(spec);
    if (scene.kind !== "scatter") throw new Error("expected scatter");
    expect(scene.points).toHaveLength(2);
    expect(chartDataTable(spec).rows).toHaveLength(2);
  });

  test("donut: empty, all-zero and single-slice cases", () => {
    const base = {
      schemaVersion: 1 as const,
      kind: "donut" as const,
      title: "t",
      description: "",
      valueLabel: "v",
    };
    const empty = buildChartScene({ ...base, slices: [] });
    if (empty.kind !== "donut") throw new Error("expected donut");
    expect(empty.empty).toBe(true);
    const zeros = buildChartScene({ ...base, slices: [{ id: "a", label: "A", value: 0 }] });
    if (zeros.kind !== "donut") throw new Error("expected donut");
    expect(zeros.empty).toBe(true);
    expect(zeros.arcs[0]!.percent).toBe(0);
    const single = buildChartScene({
      ...base,
      slices: [
        { id: "a", label: "A", value: 3 },
        { id: "z", label: "Z", value: 0 },
      ],
    });
    if (single.kind !== "donut") throw new Error("expected donut");
    expect(single.arcs[0]!.fullRing).toBe(true);
    expect(single.arcs[0]!.percent).toBe(100);
    expect(single.arcs[1]!.path).toBe("");
    const split = buildChartScene({
      ...base,
      slices: [
        { id: "a", label: "A", value: 1 },
        { id: "b", label: "B", value: 3 },
      ],
    });
    if (split.kind !== "donut") throw new Error("expected donut");
    expect(split.arcs.map((arc) => arc.percent)).toEqual([25, 75]);
    expect(split.arcs[1]!.endAngle).toBeCloseTo(Math.PI * 2, 9);
  });

  test("negative bar values extend below a visible zero baseline", () => {
    const spec: ChartSpecV1 = {
      ...REPRESENTATIVE_BAR_CHART,
      series: [
        {
          id: "a",
          label: "A",
          points: [
            { categoryId: "unit", value: -5 },
            { categoryId: "integration", value: 5 },
            { categoryId: "browser", value: 0 },
          ],
        },
      ],
    };
    const scene = buildChartScene(spec);
    if (scene.kind !== "bar") throw new Error("expected bar");
    const negative = scene.bars[0]!;
    expect(negative.y).toBeCloseTo(scene.baselines[0]!.y1, 9);
    expect(negative.height).toBeGreaterThan(0);
    const zero = scene.bars[2]!;
    expect(zero.missing).toBe(false);
    expect(zero.height).toBe(0);
  });
});

test("SVG escapes hostile labels and large-magnitude axes have finite geometry", () => {
  const chart = {
    ...REPRESENTATIVE_BAR_CHART,
    title: '<script>"&',
    categories: REPRESENTATIVE_BAR_CHART.categories.map((c) => ({
      ...c,
      label: '<img onerror="bad()">&',
    })),
    series: REPRESENTATIVE_BAR_CHART.series.map((s) => ({
      ...s,
      points: s.points.map((p) => ({ ...p, value: p.value === null ? null : p.value * 1e100 })),
    })),
  };
  const svg = chartSceneToSvg(buildChartScene(chart), "light");
  expect(svg).not.toMatch(/NaN|Infinity|<script|<img/);
  expect(svg).toContain("&lt;img");
  expect(chartToCsv(chart, { mode: "exact" })).toContain("<img");
});

/** Two benchmarks, four models of three vendors, in an order no sort produces. */
const COMPARISON: BarChartSpecV1 = {
  schemaVersion: 1,
  kind: "bar",
  title: "Scores",
  description: "",
  layout: "small-multiples",
  sort: "descending",
  xAxis: { kind: "category", label: "Benchmark" },
  yAxis: { label: "Score", unit: "%" },
  categories: [
    { id: "code", label: "Coding" },
    { id: "sci", label: "Science" },
  ],
  series: [
    ["m1", "Model 1", "Acme", 60, 55.5],
    ["m2", "Model 2", "Bolt", 72, 40],
    ["m3", "Model 3", "Acme", 66, 81.4],
    ["m4", "Model 4", "Cato", null, 50],
  ].map(([id, label, group, code, sci]) => ({
    id: id as string,
    label: label as string,
    group: group as string,
    points: [
      { categoryId: "code", value: code as number | null },
      { categoryId: "sci", value: sci as number | null },
    ],
  })),
};

function barScene(spec: BarChartSpecV1, options?: Parameters<typeof buildChartScene>[1]) {
  const scene = buildChartScene(spec, options);
  if (scene.kind !== "bar") throw new Error("expected bar scene");
  return scene;
}

/** Series ids of a category in display order. */
function orderOf(scene: ReturnType<typeof barScene>, categoryId: string): string[] {
  return scene.bars.filter((bar) => bar.categoryId === categoryId).map((bar) => bar.seriesId);
}

describe("comparison bars", () => {
  test("small multiples: sorted named rows per panel on one scale, missing last", () => {
    const scene = barScene(COMPARISON, { width: 704, legend: "outside" });
    expect(orderOf(scene, "code")).toEqual(["m2", "m3", "m1", "m4"]);
    expect(orderOf(scene, "sci")).toEqual(["m3", "m1", "m4", "m2"]);
    const [first, second] = scene.categories;
    expect(first!.y).toBe(second!.y);
    expect(second!.x).toBeGreaterThan(first!.x);
    // One scale: pixels per unit agree between panels.
    const perUnit = scene.bars.filter((bar) => bar.value).map((bar) => bar.width / bar.value!);
    for (const ratio of perUnit) expect(ratio).toBeCloseTo(perUnit[0]!, 9);
    const top = scene.bars[0]!;
    expect(top.rowLabel?.text).toBe("Model 2");
    expect(top.valueLabel?.text).toBe("72.0%");
    expect(scene.bars.find((bar) => bar.missing)?.valueLabel?.text).toBe("missing");
    expect(scene.summary).toContain("every panel runs from 0% to 100%");
  });

  test("a narrow transcript gets one column, and names give way before bars do", () => {
    const long = structuredClone(COMPARISON);
    long.series[0]!.label = "A model with a remarkably long marketing name and a date";
    const scene = barScene(long, { width: 366, legend: "outside" });
    expect(scene.categories[1]!.x).toBe(scene.categories[0]!.x);
    expect(scene.categories[1]!.y).toBeGreaterThan(scene.categories[0]!.y);
    const row = scene.bars.find((bar) => bar.seriesId === "m1")!;
    expect(row.rowLabel!.text.endsWith("…")).toBe(true);
    expect(row.rowLabel!.full).toBe(long.series[0]!.label);
    for (const bar of scene.bars) {
      expect(bar.x + bar.width).toBeLessThan(bar.valueLabel!.x);
      expect(bar.valueLabel!.x).toBeLessThanOrEqual(scene.width);
    }
  });

  test("colour and legend follow the group, and hiding one never repaints the others", () => {
    const scene = barScene(COMPARISON);
    expect(scene.legend.map((entry) => [entry.label, entry.slot, entry.seriesIds])).toEqual([
      ["Acme", 0, ["m1", "m3"]],
      ["Bolt", 1, ["m2"]],
      ["Cato", 2, ["m4"]],
    ]);
    const hidden = barScene(COMPARISON, { hiddenSeriesIds: new Set(["m1", "m3"]) });
    expect(hidden.legend.map((entry) => entry.hidden)).toEqual([true, false, false]);
    expect(new Set(hidden.bars.map((bar) => `${bar.seriesId}:${bar.slot}`))).toEqual(
      new Set(["m2:1", "m4:2"]),
    );
    // A series without a group stands for itself, even under a group's name.
    const mixed = structuredClone(COMPARISON);
    delete mixed.series[3]!.group;
    mixed.series[3]!.label = "Acme";
    expect(barScene(mixed).legend.map((entry) => entry.seriesIds)).toEqual([
      ["m1", "m3"],
      ["m2"],
      ["m4"],
    ]);
  });

  test("horizontal bars grow from the zero line and rank a single series' categories", () => {
    const spec: BarChartSpecV1 = {
      ...COMPARISON,
      layout: undefined,
      orientation: "horizontal",
      sort: "ascending",
      categories: ["a", "b", "c", "d"].map((id) => ({ id, label: id.toUpperCase() })),
      series: [
        {
          id: "s",
          label: "S",
          points: [
            { categoryId: "a", value: 5 },
            { categoryId: "b", value: null },
            { categoryId: "c", value: -3 },
            { categoryId: "d", value: 2 },
          ],
        },
      ],
    };
    const scene = barScene(spec);
    expect(scene.categories.map((category) => category.id)).toEqual(["c", "d", "a", "b"]);
    const zero = scene.baselines[0]!.x1;
    const [negative, positive] = scene.bars;
    expect(negative!.x + negative!.width).toBeCloseTo(zero, 9);
    expect(positive!.x).toBeCloseTo(zero, 9);
    expect(chartDataTable(spec).rows.map((row) => row[0])).toEqual(["a", "b", "c", "d"]);
  });

  test("horizontal bars that share a group are named row by row under category headings", () => {
    const scene = barScene({ ...COMPARISON, layout: undefined, orientation: "horizontal" });
    expect(scene.categories.every((category) => category.heading)).toBe(true);
    expect(scene.bars.every((bar) => bar.rowLabel !== undefined)).toBe(true);
    // Gridlines and the zero line stop at a heading, which spans the full width.
    expect(scene.gridSpans).toHaveLength(scene.categories.length);
    expect(scene.baselines).toHaveLength(scene.categories.length);
    for (const { y } of scene.categories) {
      expect(scene.gridSpans.some(({ from, to }) => y > from && y - 10 < to)).toBe(false);
    }
    const distinct = structuredClone(COMPARISON);
    distinct.series = distinct.series.slice(0, 2);
    const plain = barScene({ ...distinct, layout: undefined, orientation: "horizontal" });
    expect(plain.bars.some((bar) => bar.rowLabel !== undefined)).toBe(false);
  });

  test("rows set the height, so a long list is never squeezed", () => {
    const categories = Array.from({ length: 100 }, (_, index) => ({
      id: `c${index}`,
      label: `C${index}`,
    }));
    const scene = barScene({
      ...COMPARISON,
      layout: undefined,
      orientation: "horizontal",
      categories,
      series: [
        {
          id: "s",
          label: "S",
          points: categories.map(({ id }, value) => ({ categoryId: id, value })),
        },
      ],
    });
    expect(scene.height).toBeGreaterThan(2_000);
    expect(new Set(scene.bars.map((bar) => bar.height))).toEqual(new Set([14]));
  });

  test("whiskers widen the scale and reach the data view and CSV", () => {
    const spec = structuredClone(COMPARISON);
    Object.assign(spec.series[1]!.points[0]!, { low: 68, high: 104 });
    const scene = barScene(spec);
    expect(scene.yAxis.domain[1]).toBeGreaterThanOrEqual(104);
    const bar = scene.bars[0]!;
    expect(bar.whisker!.from).toBeLessThan(bar.x + bar.width);
    expect(bar.whisker!.to).toBeGreaterThan(bar.x + bar.width);
    const lines = chartToCsv(spec).split("\r\n");
    expect(lines[0]).toBe(
      "category_id,category_label,series_id,series_label,series_group,value,low,high",
    );
    expect(lines).toContain("code,Coding,m2,Model 2,Bolt,72,68,104");
    // Source order, whatever the display order is.
    expect(lines[1]).toBe("code,Coding,m1,Model 1,Acme,60,,");
  });

  test("columns stay thin, and labels wrap or thin out before they collide", () => {
    const scene = barScene(
      {
        ...REPRESENTATIVE_BAR_CHART,
        categories: [
          { id: "unit", label: "Terminal Bench Science" },
          ...REPRESENTATIVE_BAR_CHART.categories.slice(1),
        ],
      } as BarChartSpecV1,
      { width: 320 },
    );
    expect(Math.max(...scene.bars.map((bar) => bar.width))).toBeLessThanOrEqual(24);
    expect(scene.categories[0]!.lines).toHaveLength(2);
    const hour = 3_600_000;
    const time = buildChartScene(
      {
        schemaVersion: 1,
        kind: "line",
        title: "t",
        description: "",
        xAxis: { kind: "utc-time", label: "Time" },
        yAxis: { label: "v" },
        series: [
          { id: "s", label: "S", points: [0, 1, 2, 3, 4, 5].map((x) => ({ x: x * hour, y: x })) },
        ],
      },
      { width: 340 },
    );
    if (time.kind !== "line") throw new Error("expected line");
    const [a, b] = time.xAxis.ticks;
    if (b) {
      expect(b.position - a!.position).toBeGreaterThan(estimateTextWidth(a!.label, AXIS_FONT_SIZE));
    }
  });
});

describe("label wrapping", () => {
  test("breaks at spaces and between hyphenated words, never inside a number", () => {
    expect(wrapChartText("Terminal-Bench Science", 62, 11, 3)).toEqual([
      "Terminal-",
      "Bench",
      "Science",
    ]);
    expect(wrapChartText("Terminal-Bench 4.1", 400, 11, 3)).toEqual(["Terminal-Bench 4.1"]);
    expect(wrapChartText("GPT-6.3", 30, 11, 3)).toHaveLength(1);
    expect(wrapChartText("one-two three", 20, 11, 1)).toHaveLength(1);
  });
});

describe("value text", () => {
  test("units sit where readers write them", () => {
    expect(formatExactValue(71.7, "%")).toBe("71.7%");
    expect(formatExactValue(-5.5, "$")).toBe("-$5.5");
    expect(formatExactValue(40, "tests")).toBe("40 tests");
    expect(formatExactValue(null, "%")).toBe("missing");
  });

  test("row values share their decimals, turn compact, and leave long units to the axis", () => {
    expect([5.53, 2].map(valueLabelFormatter([5.53, 2], "$"))).toEqual(["$5.53", "$2.00"]);
    expect(valueLabelFormatter([128_400], "ms")(128_400)).toBe("128k ms");
    expect(valueLabelFormatter([40], "requests")(40)).toBe("40");
  });

  // A bar's label is often its only reading: a value that is there never prints as zero.
  test("values below a thousandth keep the digits that tell them apart", () => {
    const labels = (values: number[], unit?: string) =>
      values.map(valueLabelFormatter(values, unit));
    expect(labels([0.000015, 0.000003], "$")).toEqual(["$0.000015", "$0.000003"]);
    expect(labels([0.0004, 0.0002])).toEqual(["0.0004", "0.0002"]);
    expect(labels([-0.0004, 0])).toEqual(["-0.0004", "0.0000"]);
    // Beside a large value too, and written as an exponent.
    expect(labels([128_400, 0.0004])).toEqual(["128k", "0.0004"]);
    expect(labels([2, 1e-9])).toEqual(["2", "1e-9"]);
    // No more digits than the smallest needs, and none for zeros alone.
    expect(labels([0.123456789, 0.5])).toEqual(["0.123", "0.500"]);
    expect(labels([0, 0])).toEqual(["0", "0"]);
  });
});
