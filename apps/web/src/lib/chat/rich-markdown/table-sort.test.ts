import { describe, expect, test } from "bun:test";
import {
  isEmptyCell,
  nextTableSort,
  numericColumn,
  parseNumericCell,
  sortedRowOrder,
} from "./table-sort";

describe("parseNumericCell", () => {
  test.each([
    ["71.7%", 71.7, "%"],
    ["$1,204.50", 1204.5, "$"],
    ["-$5", -5, "$"],
    ["\u22123.2", -3.2, ""],
    ["€3.2M", 3_200_000, "€"],
    ["$5m", 5_000_000, "$"],
    ["12 €", 12, "€"],
    ["~1.5K", 1500, ""],
    ["±0.4", 0.4, ""],
    ["200k", 200_000, ""],
    ["1.2B", 1_200_000_000, ""],
    ["1M tokens", 1_000_000, "tokens"],
    ["71.7% ± 0.4", 71.7, "%"],
    ["71.7 (±0.4)", 71.7, ""],
    ["12 ms", 12, "ms"],
    ["5m", 5, "m"],
    ["1e-7", 1e-7, ""],
    [".5", 0.5, ""],
  ])("%s", (text, value, unit) => {
    const cell = parseNumericCell(text);
    expect(cell?.value).toBeCloseTo(value, 9);
    expect(cell?.unit).toBe(unit);
  });

  test("bytes of different sizes compare", () => {
    const values = ["2 GB", "512 MB", "900 KB"].map((text) => parseNumericCell(text));
    expect(new Set(values.map((cell) => cell?.unit))).toEqual(new Set(["B"]));
    expect(values[0]!.value).toBeGreaterThan(values[1]!.value);
    expect(values[1]!.value).toBeGreaterThan(values[2]!.value);
  });

  test.each(["GPT 5", "1.2.3", "2026-01-05", "10–20", "1,2", "a1", "--5", "1".repeat(100)])(
    "%s is text",
    (text) => expect(parseNumericCell(text)).toBeNull(),
  );
});

test("placeholders for nothing are empty; words are not", () => {
  for (const text of ["", " ", "–", "—", "-", "\u2212", "n/a", "N/A", "n.a."])
    expect(isEmptyCell(text)).toBe(true);
  for (const text of ["0", "none left", "na", "-1"]) expect(isEmptyCell(text)).toBe(false);
});

test("a column is numeric only when its cells share a unit", () => {
  expect(numericColumn(["5%", "0", "n/a"])).toEqual([5, 0, null]);
  expect(numericColumn(["1 s", "300 ms"])).toBeNull();
  expect(numericColumn(["5", "about 6"])).toBeNull();
  expect(numericColumn(["–", ""])).toBeNull();
});

describe("sortedRowOrder", () => {
  const order = (cells: string[], direction: "ascending" | "descending") =>
    sortedRowOrder(
      cells.map((cell) => [cell]),
      { column: 0, direction },
    ).map((index) => cells[index]!);

  test("compares by value, with empty cells last both ways and ties in source order", () => {
    const cells = ["$1,200", "n/a", "$90", "$1.1K", "–", "$90.0"];
    expect(order(cells, "ascending")).toEqual(["$90", "$90.0", "$1.1K", "$1,200", "n/a", "–"]);
    expect(order(cells, "descending")).toEqual(["$1,200", "$1.1K", "$90", "$90.0", "n/a", "–"]);
  });

  test("text compares naturally and ignores case", () => {
    expect(order(["item 10", "Item 2", "apple"], "ascending")).toEqual([
      "apple",
      "Item 2",
      "item 10",
    ]);
  });
});

test("a header cycles ascending, descending, source order; another column starts over", () => {
  const first = nextTableSort(null, 1);
  expect(first).toEqual({ column: 1, direction: "ascending" });
  const second = nextTableSort(first!, 1);
  expect(second).toEqual({ column: 1, direction: "descending" });
  expect(nextTableSort(second!, 1)).toBeUndefined();
  expect(nextTableSort(second!, 0)).toEqual({ column: 0, direction: "ascending" });
});
