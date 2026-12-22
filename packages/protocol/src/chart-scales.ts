/**
 * Numbers to pixels and text for native charts: linear scales, 1/2/5 ticks,
 * value formatting, and the width estimate that lays out labels without a DOM.
 */

export interface ChartTick {
  value: number;
  position: number;
  label: string;
}

export class ChartGeometryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChartGeometryError";
  }
}

export function finite(value: number, what: string): number {
  if (!Number.isFinite(value)) throw new ChartGeometryError(`Non-finite ${what}`);
  return value;
}

/** Map a value from a normalized domain to pixels: p0 + (v - d0) / (d1 - d0) * (p1 - p0). */
export function scaleLinear(
  value: number,
  domain: readonly [number, number],
  range: readonly [number, number],
): number {
  const [d0, d1] = domain;
  const [p0, p1] = range;
  const span = finite(d1 - d0, "domain span");
  if (span === 0) throw new ChartGeometryError("Degenerate domain");
  const ratio = finite((value - d0) / span, "scale ratio");
  return finite(p0 + ratio * (p1 - p0), "scaled position");
}

/** 1/2/5 × 10^n step closest to range/target, always positive and finite. */
export function niceStep(range: number, targetTicks = 5): number {
  const raw = Math.abs(range) / Math.max(1, targetTicks);
  if (!Number.isFinite(raw) || raw <= 0) return 1;
  const exponent = Math.floor(Math.log10(raw));
  const magnitude = 10 ** exponent;
  const fraction = raw / magnitude;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * magnitude;
}

/**
 * Normalize a raw [min, max] into a nonzero domain aligned to tick steps.
 * `includeZero` is required for bars and areas; a constant domain expands by
 * a magnitude-based pad with a positive minimum.
 */
export function normalizeDomain(
  min: number,
  max: number,
  options: { includeZero: boolean; pad: boolean },
): { domain: [number, number]; step: number } {
  let lo = min;
  let hi = max;
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = 0;
    hi = 1;
  }
  if (options.includeZero) {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  if (lo === hi) {
    const pad = Math.max(Math.abs(lo) * 0.1, 1);
    lo -= options.includeZero && lo === 0 ? 0 : pad;
    hi += pad;
  } else if (options.pad) {
    const pad = (hi - lo) * 0.05;
    lo -= options.includeZero && lo === 0 ? 0 : pad;
    hi += options.includeZero && hi === 0 ? 0 : pad;
  }
  const step = niceStep(hi - lo);
  const niceLo = Math.floor(lo / step) * step;
  const niceHi = Math.ceil(hi / step) * step;
  return {
    domain: [
      finite(niceLo === niceHi ? niceLo - step : niceLo, "domain"),
      finite(niceHi, "domain"),
    ],
    step,
  };
}

export function decimalsFor(step: number): number {
  if (step >= 1) return 0;
  return Math.min(12, Math.ceil(-Math.log10(step) - 1e-9));
}

/** Compact tick label; exact values stay available in the tooltip and data view. */
export function formatTickNumber(value: number, step: number): string {
  const abs = Math.abs(value);
  const units: Array<[number, string]> = [
    [1e12, "T"],
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "k"],
  ];
  for (const [size, suffix] of units) {
    if (abs >= size && step >= size / 100) {
      const scaled = value / size;
      const decimals = Math.max(0, Math.min(2, decimalsFor(step / size)));
      return `${trimZeros(scaled.toFixed(decimals))}${suffix}`;
    }
  }
  const text = value.toFixed(decimalsFor(step));
  return text === "-0" ? "0" : text;
}

function trimZeros(text: string): string {
  return text.includes(".") ? text.replace(/\.?0+$/, "") : text;
}

/** Units written against the number: `72%`, `$5.53`. Every other unit takes a space. */
const ATTACHED_UNITS = new Set(["%", "°", "×", "x"]);
const CURRENCY_UNITS = new Set(["$", "€", "£", "¥", "₹"]);

export function withUnit(text: string, unit?: string): string {
  if (!unit) return text;
  if (ATTACHED_UNITS.has(unit)) return `${text}${unit}`;
  if (CURRENCY_UNITS.has(unit)) {
    return text.startsWith("-") ? `-${unit}${text.slice(1)}` : `${unit}${text}`;
  }
  return `${text} ${unit}`;
}

/** Exact value text used in tooltips and the data view. */
export function formatExactValue(value: number | null, unit?: string): string {
  return value === null ? "missing" : withUnit(String(value), unit);
}

/** Longest unit that a label beside a bar repeats; longer ones stay in the axis title. */
const MAX_LABEL_UNIT_CHARACTERS = 4;

/**
 * Formatter for the values printed beside bars: one number of decimals for
 * the whole chart, so a column of them lines up, and compact from 10,000 up.
 * Three decimals at most, or as many as the smallest value needs for three
 * significant digits: a label is often a bar's only reading, so a value that
 * is not zero never prints as zero.
 */
export function valueLabelFormatter(
  values: readonly number[],
  unit?: string,
): (value: number) => string {
  // An exponent (1e-7) has no decimals to count; it is shown as it is.
  const plain = values.filter((value) => value !== 0 && !/e/.test(String(value)));
  const written = Math.max(0, ...plain.map((value) => String(value).split(".")[1]?.length ?? 0));
  const smallest = Math.min(1, ...plain.map(Math.abs));
  const decimals = Math.min(written, Math.max(3, 2 - Math.floor(Math.log10(smallest))));
  const shownUnit = unit && unit.length <= MAX_LABEL_UNIT_CHARACTERS ? unit : undefined;
  return (value) => {
    const abs = Math.abs(value);
    const compact = abs >= 10_000;
    const fixed = value.toFixed(decimals);
    const text = compact
      ? formatTickNumber(value, 10 ** Math.max(1, Math.floor(Math.log10(abs)) - 2))
      : /e/.test(String(value)) || (value !== 0 && Number(fixed) === 0)
        ? String(value)
        : fixed;
    return withUnit(text, shownUnit);
  };
}

export function numericTicks(
  domain: [number, number],
  step: number,
  range: [number, number],
): ChartTick[] {
  const ticks: ChartTick[] = [];
  const first = Math.ceil(domain[0] / step - 1e-9);
  const last = Math.floor(domain[1] / step + 1e-9);
  for (let i = first; i <= last && ticks.length < 25; i++) {
    const value = Number((i * step).toPrecision(12));
    ticks.push({
      value,
      position: scaleLinear(value, domain, range),
      label: formatTickNumber(value, step),
    });
  }
  return ticks;
}

const NARROW_CHARACTERS = /[\sil.,:;|!'()[\]jtfr]/;
const WIDE_CHARACTERS = /[mwMW@%\u2014]/;

/**
 * Approximate width of `text` in the system sans. The scene is built without a
 * DOM (the backend builds it too), so labels are placed by estimate; it errs
 * on the wide side, and a label that still does not fit is shortened.
 */
export function estimateTextWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const character of text) {
    if (character.codePointAt(0)! >= 0x2e80) em += 1;
    else if (NARROW_CHARACTERS.test(character)) em += 0.34;
    else if (WIDE_CHARACTERS.test(character)) em += 0.88;
    else if (/[A-Z0-9$€£]/.test(character)) em += 0.65;
    else em += 0.57;
  }
  return em * fontSize;
}

/** `text`, cut with an ellipsis when it is wider than `width`. */
export function fitChartText(text: string, width: number, fontSize: number): string {
  if (estimateTextWidth(text, fontSize) <= width) return text;
  const characters = Array.from(text);
  while (characters.length > 1) {
    characters.pop();
    const candidate = `${characters.join("").trimEnd()}…`;
    if (estimateTextWidth(candidate, fontSize) <= width) return candidate;
  }
  return `${characters.join("")}…`;
}

/** `text` on up to `maxLines` lines broken at spaces; the last one is cut to fit. */
export function wrapChartText(
  text: string,
  width: number,
  fontSize: number,
  maxLines: number,
): string[] {
  const lines: string[] = [];
  let current = "";
  // A word may also break after a hyphen between letters, never inside "GPT-5" or a date.
  const words = text
    .split(/\s+/)
    .filter(Boolean)
    .flatMap((word) =>
      word
        .split(/(?<=\p{L}-)(?=\p{L})/u)
        .map((part, index) => ({ part, lead: index === 0 ? " " : "" })),
    );
  const join = (start: string, rest: typeof words) =>
    rest.reduce((line, { part, lead }) => (line ? line + lead + part : part), start);
  for (const [index, word] of words.entries()) {
    const candidate = join(current, [word]);
    if (!current || estimateTextWidth(candidate, fontSize) <= width) {
      current = candidate;
      continue;
    }
    if (lines.length === maxLines - 1) {
      current = join(current, words.slice(index));
      break;
    }
    lines.push(current);
    current = word.part;
  }
  if (current) lines.push(current);
  return lines.map((line) => fitChartText(line, width, fontSize));
}

/** Left margin of a vertical value axis: its rotated title, then its widest tick label. */
export function valueAxisLabelWidth(
  domain: [number, number],
  step: number,
  fontSize: number,
): number {
  const labels = numericTicks(domain, step, [0, 1]).map((tick) =>
    estimateTextWidth(tick.label, fontSize),
  );
  return Math.ceil(30 + Math.max(10, ...labels));
}

/** Drop ticks, evenly, until their labels fit side by side along a horizontal axis. */
export function thinHorizontalTicks(ticks: ChartTick[], fontSize: number): ChartTick[] {
  if (ticks.length < 2) return ticks;
  const widest = Math.max(...ticks.map((tick) => estimateTextWidth(tick.label, fontSize)));
  const spacing = Math.abs(ticks[1]!.position - ticks[0]!.position);
  const stride = Math.max(1, Math.ceil((widest + 10) / Math.max(1, spacing)));
  return stride === 1 ? ticks : ticks.filter((_, index) => index % stride === 0);
}

/** Centre of a horizontal tick's label, moved inwards where it would leave the drawing. */
export function tickLabelCenter(tick: ChartTick, width: number, fontSize: number): number {
  const half = estimateTextWidth(tick.label, fontSize) / 2;
  return Math.max(half, Math.min(width - half, tick.position));
}

export interface ChartLegendSpot {
  text: string;
  x: number;
  /** Text baseline. */
  y: number;
}

const LEGEND_FONT_SIZE = 11;

/** Flow legend labels into lines of `width`, each after its swatch. */
export function layoutChartLegend(
  labels: readonly string[],
  width: number,
): { spots: ChartLegendSpot[]; height: number } {
  let x = 8;
  let y = 16;
  const spots = labels.map((label) => {
    const text = fitChartText(label, width - 40, LEGEND_FONT_SIZE);
    const size = 16 + estimateTextWidth(text, LEGEND_FONT_SIZE) + 14;
    if (x > 8 && x + size > width) {
      x = 8;
      y += 16;
    }
    const spot = { text, x, y };
    x += size;
    return spot;
  });
  return { spots, height: labels.length === 0 ? 0 : y + 8 };
}
