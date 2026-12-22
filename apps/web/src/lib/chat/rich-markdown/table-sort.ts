/**
 * Reading order for a Markdown table the reader sorts. Cells stay text; this
 * only decides how two of them compare. A column whose cells are all numbers
 * of one kind (`71.7%`, `$1,204`, `~3.2M`, `12 ms`) compares by value, and
 * everything else as text with natural digits. Cells that say "nothing here"
 * come last in both directions.
 */
import type { RichTableSort } from "@/stores/richContentViewStore";

const EMPTY_CELL = /^(?:[-\u2010-\u2015\u2212]*|n\/a|n\.a\.)$/i;

export function isEmptyCell(text: string): boolean {
  return EMPTY_CELL.test(text.trim());
}

const CURRENCY = "[$€£¥₹]|(?:USD|EUR|GBP|US\\$)\\s?";
const NUMBER_CELL = new RegExp(
  // ± ~ ≈ < > before the number say how exact it is, not how large.
  `^[±~≈<>≤≥]?\\s*([-+\u2212]?)\\s*(${CURRENCY})?\\s*([-+\u2212]?)` +
    // 1,234,567.8 (or spaced thousands), 1234.5, .5, 1e6
    `(\\d{1,3}(?:[,\u00a0\u2009\u202f]\\d{3})+(?:\\.\\d+)?|\\d*\\.?\\d+(?:e[-+]?\\d+)?)` +
    `\\s?((?:[kKMBT]|G(?=i?B)|bn|[mb])(?![a-z](?!B)))?\\+?` +
    `\\s*(%|[€£¥₹]|[a-zA-Zµ°×/]{1,8})?` +
    // An error after the value: 71.7 ± 0.4, 71.7% (±0.4)
    `\\s*(?:\\(?\\s*±.*)?$`,
);
const MAGNITUDE: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, bn: 1e9, g: 1e9, t: 1e12 };

export interface NumericCell {
  value: number;
  /** `$`, `%`, `ms`; empty for a bare number. Cells of two units do not compare by value. */
  unit: string;
}

/** Longer cells are prose or hashes; not matching them also bounds the pattern's work. */
const MAX_NUMBER_CHARACTERS = 64;

export function parseNumericCell(text: string): NumericCell | null {
  if (text.length > MAX_NUMBER_CHARACTERS) return null;
  const match = NUMBER_CELL.exec(text.trim());
  if (!match) return null;
  const [, outerSign, currency, innerSign, digits, magnitude, suffix] = match;
  if (outerSign && innerSign) return null;
  const size = Number(digits!.replace(/[,\u00a0\u2009\u202f]/g, ""));
  if (!Number.isFinite(size)) return null;
  // A lone lowercase m or b is a unit (minutes, metres, bytes) unless money is counted in it.
  const scaled = magnitude !== undefined && (currency !== undefined || !/^[mb]$/.test(magnitude));
  const sign = /[-\u2212]/.test(outerSign || innerSign || "") ? -1 : 1;
  return {
    value: sign * size * (scaled ? MAGNITUDE[magnitude.toLowerCase()]! : 1),
    unit: currency?.trim() ?? suffix ?? (scaled ? "" : (magnitude ?? "")),
  };
}

/**
 * The column's values when every cell that has one is a number of the same
 * unit (a bare number may stand among them, as `0` among percentages); null
 * for a text column. Empty cells are null entries.
 */
export function numericColumn(cells: readonly string[]): Array<number | null> | null {
  let unit = "";
  let numbers = 0;
  const values: Array<number | null> = [];
  for (const cell of cells) {
    if (isEmptyCell(cell)) {
      values.push(null);
      continue;
    }
    const parsed = parseNumericCell(cell);
    if (!parsed || (unit && parsed.unit && parsed.unit !== unit)) return null;
    unit ||= parsed.unit;
    numbers += 1;
    values.push(parsed.value);
  }
  return numbers > 0 ? values : null;
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Source row indices in the order `sort` shows them; ties keep source order. */
export function sortedRowOrder(
  rows: readonly (readonly string[])[],
  sort: RichTableSort,
): number[] {
  const cells = rows.map((row) => row[sort.column] ?? "");
  const values = numericColumn(cells);
  const sign = sort.direction === "ascending" ? 1 : -1;
  const empty = cells.map(isEmptyCell);
  return rows
    .map((_, index) => index)
    .sort((a, b) => {
      if (empty[a] || empty[b]) return Number(empty[a]) - Number(empty[b]);
      const order = values ? values[a]! - values[b]! : collator.compare(cells[a]!, cells[b]!);
      return order * sign;
    });
}

/** What a header click does next: ascending, descending, then source order again. */
export function nextTableSort(
  current: RichTableSort | null,
  column: number,
): RichTableSort | undefined {
  if (current?.column !== column) return { column, direction: "ascending" };
  return current.direction === "ascending" ? { column, direction: "descending" } : undefined;
}
