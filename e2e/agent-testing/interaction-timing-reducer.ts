/**
 * The interaction timing harness's reducer and report
 * (`mise run timing:interactions`, docs/development/interaction-timing.md).
 *
 * Pure: it turns the samples one run of the harness collected into the rows
 * of the printed table and the JSON summary. It never sees a prompt, a
 * terminal's output or a file's contents; a sample is an interaction's name,
 * the page load it ran in and a number of milliseconds.
 */

/** Whether the sample was the first of its kind in its page load, or a later one. */
export type InteractionUse = "first use" | "repeat";

export interface InteractionSample {
  /** A fixed interaction name from the harness's list, never page content. */
  interaction: string;
  /** Which run (fresh page load) produced it, from 1. */
  run: number;
  /**
   * The 1-based count of this interaction in its page load: 1 is a first use
   * (the view's code may still have to be fetched and evaluated), 2 and later
   * are repeats.
   */
  occurrence: number;
  /** Input event to the frame that shows the result; `null` when it never showed. */
  durationMs: number | null;
}

export interface InteractionRow {
  interaction: string;
  use: InteractionUse;
  /** Samples with a duration. */
  samples: number;
  /** Samples whose result never showed within the harness's deadline. */
  timeouts: number;
  medianMs: number | null;
  worstMs: number | null;
}

export function useOf(occurrence: number): InteractionUse {
  if (!Number.isSafeInteger(occurrence) || occurrence < 1) {
    throw new Error(`occurrence must be a positive integer (got ${occurrence})`);
  }
  return occurrence === 1 ? "first use" : "repeat";
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/** The median of the values, averaging the middle pair of an even count. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((first, second) => first - second);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function worst(values: readonly number[]): number | null {
  return values.length === 0 ? null : Math.max(...values);
}

/**
 * One row per interaction and use, in the order each first appeared, so the
 * table follows the harness's list. A first use and a repeat of the same
 * interaction are separate rows: mixing a cold chunk load into a warm median
 * would hide both.
 */
export function reduceTimings(samples: readonly InteractionSample[]): InteractionRow[] {
  const groups = new Map<
    string,
    { interaction: string; use: InteractionUse; values: number[]; timeouts: number }
  >();
  for (const sample of samples) {
    if (
      sample.durationMs !== null &&
      (!Number.isFinite(sample.durationMs) || sample.durationMs < 0)
    ) {
      throw new Error(`${sample.interaction}: duration must be a non-negative number`);
    }
    const use = useOf(sample.occurrence);
    const key = `${sample.interaction}\u0000${use}`;
    let group = groups.get(key);
    if (!group) {
      group = { interaction: sample.interaction, use, values: [], timeouts: 0 };
      groups.set(key, group);
    }
    if (sample.durationMs === null) group.timeouts += 1;
    else group.values.push(sample.durationMs);
  }
  return [...groups.values()].map(({ interaction, use, values, timeouts }) => {
    const middle = median(values);
    const max = worst(values);
    return {
      interaction,
      use,
      samples: values.length,
      timeouts,
      medianMs: middle === null ? null : round1(middle),
      worstMs: max === null ? null : round1(max),
    };
  });
}

const formatMs = (value: number | null) => (value === null ? "—" : value.toFixed(1));

/** The short table the harness prints. */
export function formatTable(rows: readonly InteractionRow[]): string {
  const header = ["Interaction", "Use", "Median ms", "Worst ms", "Samples", "Timeouts"];
  const body = rows.map((row) => [
    row.interaction,
    row.use,
    formatMs(row.medianMs),
    formatMs(row.worstMs),
    String(row.samples),
    String(row.timeouts),
  ]);
  const widths = header.map((title, column) =>
    Math.max(title.length, ...body.map((cells) => cells[column]!.length)),
  );
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, column) =>
        column >= 2 ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!),
      )
      .join("  ")
      .trimEnd();
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...body.map(line)].join(
    "\n",
  );
}
