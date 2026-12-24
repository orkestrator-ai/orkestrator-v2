import { describe, expect, test } from "bun:test";
import { parseChartSpec, validateChartSpec, type BarChartSpecV1 } from "./chart-spec";
import { REPRESENTATIVE_BAR_CHART } from "./testing/rich-content-fixtures";
import { CHART_POLICY } from "./rich-content-policy";

function errorsOf(value: unknown) {
  const result = validateChartSpec(value);
  return result.ok ? [] : result.errors;
}

describe("ChartSpecV1 validation", () => {
  test("accepts the representative fixture", () => {
    expect(validateChartSpec(REPRESENTATIVE_BAR_CHART).ok).toBe(true);
  });

  test("rejects unknown executable or configuration fields with a stable path", () => {
    const errors = errorsOf({ ...REPRESENTATIVE_BAR_CHART, formatter: "x => x" });
    expect(errors).toContainEqual(
      expect.objectContaining({ path: "formatter", code: "unknown_field" }),
    );
    const colourErrors = errorsOf({
      ...REPRESENTATIVE_BAR_CHART,
      series: [
        { ...REPRESENTATIVE_BAR_CHART.series[0], color: "red" },
        REPRESENTATIVE_BAR_CHART.series[1],
      ],
    });
    expect(colourErrors).toContainEqual(
      expect.objectContaining({ path: "series[0].color", code: "unknown_field" }),
    );
  });

  test("rejects unknown schema versions and kinds", () => {
    expect(errorsOf({ ...REPRESENTATIVE_BAR_CHART, schemaVersion: 2 })).toEqual([
      {
        path: "schemaVersion",
        code: "unsupported_version",
        message: "Only schemaVersion 1 is supported",
      },
    ]);
    expect(errorsOf({ ...REPRESENTATIVE_BAR_CHART, kind: "pie3d" })[0]?.path).toBe("kind");
  });

  test("says a missing schema version is missing", () => {
    const { schemaVersion: _, ...unversioned } = REPRESENTATIVE_BAR_CHART;
    expect(errorsOf(unversioned)).toEqual([
      {
        path: "schemaVersion",
        code: "unsupported_version",
        message: "Missing; set schemaVersion to 1",
      },
    ]);
  });

  test("names a Chart.js config instead of blaming its schema version", () => {
    const errors = errorsOf({
      type: "doughnut",
      data: {
        labels: ["Completed", "In progress", "Backlog"],
        datasets: [{ data: [161, 11, 74] }],
      },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ path: "$", code: "chartjs_config" });
    expect(errors[0]!.message).toContain("Chart.js");
    expect(errors[0]!.message).toContain("schemaVersion 1");
  });

  test("does not mistake other JSON with a type for a Chart.js config", () => {
    for (const text of [
      '{"type":"bar","values":[1]}',
      '{"type":"bar","data":[1]}',
      '{"type":"bar","data":{"values":[1]}}',
      '{"data":{"datasets":[]}}',
    ]) {
      const result = parseChartSpec(text);
      expect(result.ok ? [] : result.errors).toEqual([
        {
          path: "schemaVersion",
          code: "unsupported_version",
          message: "Missing; set schemaVersion to 1",
        },
      ]);
    }
  });

  test("requires exactly one point per category with explicit null for gaps", () => {
    const missing = structuredClone(REPRESENTATIVE_BAR_CHART);
    missing.series[1]!.points.pop();
    expect(errorsOf(missing)).toContainEqual(
      expect.objectContaining({ path: "series[1].points", code: "missing_point" }),
    );
    const duplicate = structuredClone(REPRESENTATIVE_BAR_CHART);
    duplicate.series[0]!.points[1] = { categoryId: "unit", value: 1 };
    const codes = errorsOf(duplicate).map((error) => error.code);
    expect(codes).toContain("duplicate_point");
    const dangling = structuredClone(REPRESENTATIVE_BAR_CHART);
    dangling.series[0]!.points[0] = { categoryId: "nope", value: 1 };
    expect(errorsOf(dangling).map((error) => error.code)).toContain("dangling_category");
  });

  test("rejects NaN, infinities, coerced strings and oversized magnitudes", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, "40", 1e16]) {
      const spec = structuredClone(REPRESENTATIVE_BAR_CHART) as unknown as {
        series: Array<{ points: Array<{ value: unknown }> }>;
      };
      spec.series[0]!.points[0]!.value = bad;
      expect(errorsOf(spec).length).toBeGreaterThan(0);
    }
  });

  test("rejects duplicate ids and too many series", () => {
    const dup = structuredClone(REPRESENTATIVE_BAR_CHART);
    dup.series[1]!.id = "a";
    expect(errorsOf(dup).map((error) => error.code)).toContain("duplicate_id");
    const many = structuredClone(REPRESENTATIVE_BAR_CHART);
    many.series = Array.from({ length: CHART_POLICY.maxSeries + 1 }, (_, index) => ({
      ...REPRESENTATIVE_BAR_CHART.series[0]!,
      id: `s${index}`,
    }));
    expect(errorsOf(many).map((error) => error.code)).toContain("too_many");
  });

  test("line x values must be strictly increasing and UTC values safe integers", () => {
    const line = {
      schemaVersion: 1,
      kind: "line",
      title: "t",
      description: "",
      xAxis: { kind: "utc-time", label: "Time" },
      yAxis: { label: "v" },
      series: [
        {
          id: "s",
          label: "S",
          points: [
            { x: 2, y: 1 },
            { x: 2, y: null },
          ],
        },
      ],
    };
    expect(errorsOf(line).map((error) => error.code)).toContain("not_increasing");
    line.series[0]!.points = [{ x: 1.5, y: 1 }];
    expect(errorsOf(line).map((error) => error.code)).toContain("not_integer");
    line.series[0]!.points = [
      { x: 0, y: 1 },
      { x: 86_400_000, y: null },
    ];
    expect(errorsOf(line)).toEqual([]);
  });

  test("area allows one nonnegative series; donut rejects negative slices", () => {
    const area = {
      schemaVersion: 1,
      kind: "area",
      title: "t",
      description: "",
      xAxis: { kind: "number", label: "x" },
      yAxis: { label: "y" },
      series: [{ id: "s", label: "S", points: [{ x: 1, y: -1 }] }],
    };
    expect(errorsOf(area).map((error) => error.code)).toContain("negative");
    const donut = {
      schemaVersion: 1,
      kind: "donut",
      title: "t",
      description: "",
      valueLabel: "v",
      slices: [{ id: "a", label: "A", value: -1 }],
    };
    expect(errorsOf(donut).length).toBeGreaterThan(0);
  });

  test("enforces the total Cartesian point budget at and above the limit", () => {
    const points = (count: number) => Array.from({ length: count }, (_, x) => ({ x, y: x }));
    const atLimit = {
      schemaVersion: 1,
      kind: "scatter",
      title: "t",
      description: "",
      xAxis: { kind: "number", label: "x" },
      yAxis: { label: "y" },
      series: [{ id: "s", label: "S", points: points(CHART_POLICY.maxCartesianPoints) }],
    };
    expect(errorsOf(atLimit)).toEqual([]);
    const over = {
      ...atLimit,
      series: [{ id: "s", label: "S", points: points(CHART_POLICY.maxCartesianPoints + 1) }],
    };
    expect(errorsOf(over).length).toBeGreaterThan(0);
  });

  test("parses JSON text strictly: duplicate keys, trailing content and oversize payloads fail", () => {
    expect(parseChartSpec(JSON.stringify(REPRESENTATIVE_BAR_CHART)).ok).toBe(true);
    const duplicate = parseChartSpec('{"schemaVersion":1,"kind":"bar","kind":"line"}');
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.errors[0]?.message).toContain("Duplicate object key");
    expect(parseChartSpec(`${JSON.stringify(REPRESENTATIVE_BAR_CHART)} x`).ok).toBe(false);
    const huge = parseChartSpec(
      `{"schemaVersion":1,"pad":"${"x".repeat(CHART_POLICY.maxPayloadBytes)}"}`,
    );
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.errors[0]?.code).toBe("too_large");
  });

  test("rejects excessive nesting before walking fields", () => {
    let nested: unknown = 1;
    for (let i = 0; i < 40; i++) nested = [nested];
    expect(errorsOf({ ...REPRESENTATIVE_BAR_CHART, categories: nested })[0]?.code).toBe("too_deep");
  });
});

describe("bar comparison options", () => {
  const base = REPRESENTATIVE_BAR_CHART as BarChartSpecV1;
  const found = (spec: unknown) => errorsOf(spec).map((error) => [error.path, error.code]);
  const grouped = (groups: Array<string | undefined>): BarChartSpecV1 => ({
    ...base,
    series: base.series.map((series, index) => ({
      ...series,
      ...(groups[index] === undefined ? {} : { group: groups[index] }),
    })),
  });
  /** The first point (value 40) with extra fields. */
  const interval = (fields: Record<string, unknown>) => {
    const spec = structuredClone(base);
    Object.assign(spec.series[0]!.points[0]!, fields);
    return spec;
  };

  test("accepts every option, and each combination that can be read", () => {
    for (const options of [
      { orientation: "vertical", layout: "grouped", sort: "none" },
      { orientation: "horizontal", sort: "ascending" },
      { layout: "small-multiples", sort: "descending" },
      { layout: "small-multiples", orientation: "horizontal" },
    ]) {
      expect(found({ ...base, ...options })).toEqual([]);
    }
    expect(found(grouped(["Acme", "Bolt"]))).toEqual([]);
    expect(found(grouped(["Acme", undefined]))).toEqual([]);
    expect(found({ ...grouped(["Acme", "Acme"]), orientation: "horizontal" })).toEqual([]);
    expect(found(interval({ low: 38, high: 40 }))).toEqual([]);
  });

  test("rejects unknown values with the field's path, and the options on other kinds", () => {
    expect(found({ ...base, orientation: "diagonal" })).toEqual([["orientation", "enum"]]);
    expect(found({ ...base, layout: "stacked" })).toEqual([["layout", "enum"]]);
    expect(found({ ...base, sort: true })).toEqual([["sort", "enum"]]);
    expect(found(grouped([""]))).toEqual([["series[0].group", "empty"]]);
    const donut = {
      schemaVersion: 1,
      kind: "donut",
      title: "t",
      description: "",
      valueLabel: "v",
      slices: [],
      sort: "descending",
    };
    expect(found(donut)).toEqual([["sort", "unknown_field"]]);
  });

  test("rejects combinations no reader could use", () => {
    const small = { ...base, layout: "small-multiples" as const };
    expect(found({ ...small, orientation: "vertical" })).toEqual([["orientation", "incompatible"]]);
    expect(found({ ...small, series: base.series.slice(0, 1) })).toEqual([
      ["layout", "incompatible"],
    ]);
    expect(found(grouped(["Acme", "Acme"]))).toEqual([["series[1].group", "incompatible"]]);
  });

  test("an interval is a complete pair around a value", () => {
    const point = "series[0].points[0]";
    expect(found(interval({ low: 38 }))).toEqual([[`${point}.high`, "incomplete_interval"]]);
    expect(found(interval({ low: 41, high: 39 }))).toEqual([
      [`${point}.low`, "out_of_range"],
      [`${point}.high`, "out_of_range"],
    ]);
    expect(found(interval({ low: "38", high: 42 }))).toEqual([[`${point}.low`, "type"]]);
    expect(found(interval({ value: null, low: 1, high: 2 }))).toEqual([
      [`${point}.low`, "interval_without_value"],
    ]);
  });

  test("bounds panels and rows, which set the height of the chart", () => {
    const sized = (categories: number, series: number): BarChartSpecV1 => {
      const ids = Array.from({ length: categories }, (_, index) => `c${index}`);
      return {
        ...base,
        categories: ids.map((id) => ({ id, label: id })),
        series: Array.from({ length: series }, (_, index) => ({
          id: `s${index}`,
          label: `S${index}`,
          points: ids.map((categoryId) => ({ categoryId, value: 1 })),
        })),
      };
    };
    const panels = CHART_POLICY.maxSmallMultiplePanels;
    const small = { layout: "small-multiples" };
    expect(found({ ...sized(panels, CHART_POLICY.maxSeries), ...small })).toEqual([]);
    expect(found({ ...sized(panels + 1, 2), ...small })).toEqual([["categories", "too_many"]]);
    const horizontal = { orientation: "horizontal" };
    expect(found({ ...sized(100, 1), ...horizontal })).toEqual([]);
    expect(found({ ...sized(100, 2), ...horizontal })).toEqual([["categories", "too_many"]]);
    expect(found(sized(100, 2))).toEqual([]);
  });
});
