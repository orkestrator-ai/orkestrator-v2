import { summarizeRequests } from "./environment-switch-timing";
import {
  collectStreamTyping,
  displayedDelta,
  hasCompleteStream,
  timingSamples,
} from "./interaction-timing-samples";
import { describe, expect, test } from "bun:test";
import {
  formatTable,
  median,
  reduceTimings,
  useOf,
  worst,
  type InteractionSample,
} from "./interaction-timing-reducer";

const sample = (
  interaction: string,
  run: number,
  occurrence: number,
  durationMs: number | null,
): InteractionSample => ({ interaction, run, occurrence, durationMs });

describe("interaction timing reducer", () => {
  test("median averages the middle pair and worst is the maximum", () => {
    expect(median([])).toBeNull();
    expect(median([30])).toBe(30);
    expect(median([40, 10, 30])).toBe(30);
    expect(median([40, 10, 30, 20])).toBe(25);
    expect(worst([])).toBeNull();
    expect(worst([12, 98.5, 40])).toBe(98.5);
  });

  test("the first occurrence in a page load is a first use and later ones are repeats", () => {
    expect(useOf(1)).toBe("first use");
    expect(useOf(2)).toBe("repeat");
    expect(useOf(7)).toBe("repeat");
    expect(() => useOf(0)).toThrow();
    expect(() => useOf(1.5)).toThrow();
  });

  test("first use and repeat of one interaction are separate rows in list order", () => {
    const rows = reduceTimings([
      sample("Cmd+K palette", 1, 1, 220),
      sample("Cmd+K palette", 1, 2, 31),
      sample("Settings", 1, 1, 410.04),
      sample("Cmd+K palette", 2, 1, 180),
      sample("Cmd+K palette", 2, 2, 29),
      sample("Settings", 2, 1, 390),
      sample("Cmd+K palette", 3, 1, 260),
      sample("Cmd+K palette", 3, 2, 45.26),
      sample("Settings", 3, 1, null),
    ]);
    expect(rows).toEqual([
      {
        interaction: "Cmd+K palette",
        use: "first use",
        samples: 3,
        timeouts: 0,
        medianMs: 220,
        worstMs: 260,
      },
      {
        interaction: "Cmd+K palette",
        use: "repeat",
        samples: 3,
        timeouts: 0,
        medianMs: 31,
        worstMs: 45.3,
      },
      {
        interaction: "Settings",
        use: "first use",
        samples: 2,
        timeouts: 1,
        medianMs: 400,
        worstMs: 410,
      },
    ]);
  });

  test("many samples of one repeat (typed keys) reduce to one row", () => {
    const keys = Array.from({ length: 20 }, (_, index) =>
      sample("Type idle", 1, index + 1, 10 + index),
    );
    const rows = reduceTimings(keys);
    expect(rows.map((row) => [row.use, row.samples, row.medianMs, row.worstMs])).toEqual([
      ["first use", 1, 10, 10],
      ["repeat", 19, 20, 29],
    ]);
  });

  test("an interaction that never showed reports no figures, only timeouts", () => {
    expect(reduceTimings([sample("Stop", 1, 1, null)])).toEqual([
      {
        interaction: "Stop",
        use: "first use",
        samples: 0,
        timeouts: 1,
        medianMs: null,
        worstMs: null,
      },
    ]);
  });

  test("negative or non-finite durations are refused", () => {
    expect(() => reduceTimings([sample("Board", 1, 1, -1)])).toThrow();
    expect(() => reduceTimings([sample("Board", 1, 1, Number.NaN)])).toThrow();
  });

  test("the table aligns its columns and shows missing figures as a dash", () => {
    const table = formatTable(
      reduceTimings([sample("Board", 1, 1, 120.26), sample("Stop", 1, 1, null)]),
    );
    expect(table.split("\n")).toEqual([
      "Interaction  Use        Median ms  Worst ms  Samples  Timeouts",
      "-----------  ---------  ---------  --------  -------  --------",
      "Board        first use      120.3     120.3        1         0",
      "Stop         first use          —         —        0         1",
    ]);
  });
});

test("records split rows, counts occurrences per name, and reduces competing acknowledgements", () => {
  const { record, samples, details } = timingSamples(7);
  const event = { eventDurationMs: 24, inputDelayMs: 4 };
  record(["send row", "composer"], { ...event, durationsMs: [12, null] });
  record(["send row"], { ...event, durationsMs: [20] });
  record(["stop"], { ...event, durationsMs: [null, 8, 3] }, true);
  expect(samples).toEqual([
    { interaction: "send row", run: 7, occurrence: 1, durationMs: 12 },
    { interaction: "composer", run: 7, occurrence: 1, durationMs: null },
    { interaction: "send row", run: 7, occurrence: 2, durationMs: 20 },
    { interaction: "stop", run: 7, occurrence: 1, durationMs: 3 },
  ]);
  expect(details).toEqual(samples.map(({ interaction, run }) => ({ interaction, run, ...event })));
});

test("waits for the first renderer delta and discards typing if the stream aborts", async () => {
  expect(displayedDelta("partial assistant echo", 600)).toBe(0);
  expect(displayedDelta("step 3 of 600: data\nstep 4 of 600: data", 600)).toBe(4);
  const firstDelta = Promise.withResolvers<void>();
  let delta = 0;
  let active = true;
  let typed = false;
  const timing = { durationsMs: [15], eventDurationMs: null, inputDelayMs: null };
  const pending = collectStreamTyping({
    total: 600,
    readDelta: async () => delta,
    isActive: async () => active,
    waitForDeltaAfter: () => firstDelta.promise,
    type: async () => {
      typed = true;
      active = false;
      return [timing];
    },
  });
  await Promise.resolve();
  expect(typed).toBe(false);
  delta = 1;
  firstDelta.resolve();
  expect(await pending).toEqual([]);
  expect(typed).toBe(true);
});

test("keeps typing only when the renderer advances after the keys and stays active", async () => {
  const timing = { durationsMs: [15], eventDurationMs: null, inputDelayMs: null };
  for (const [lastDelta, expected] of [
    [2, []],
    [3, [timing]],
    [4, []],
  ] as const) {
    let delta = 0;
    expect(
      await collectStreamTyping({
        total: 4,
        readDelta: async () => delta,
        isActive: async () => true,
        waitForDeltaAfter: async (previous) => {
          delta = previous === 0 ? 1 : lastDelta;
        },
        type: async () => {
          delta = 2;
          return [timing];
        },
      }),
    ).toEqual([...expected]);
  }
});

test("environment switch counts reads separately from other invokes and stream opens", () => {
  expect(
    summarizeRequests([
      { command: "get_terminal_output_snapshot" },
      { command: "save_session_buffer" },
      { command: "(event stream)" },
    ]),
  ).toEqual({
    total: 3,
    reads: 1,
    otherInvokes: 1,
    streamOpens: 1,
    byCommand: { get_terminal_output_snapshot: 1, save_session_buffer: 1, "(event stream)": 1 },
  });
});

test("inactive agent completion requires each fixture step exactly once and in order", () => {
  const stream = (steps: number[]) => steps.map((step) => `step ${step} of 40: data`).join("\n");
  const complete = Array.from({ length: 40 }, (_, index) => index + 1);
  expect(hasCompleteStream(stream(complete), 40)).toBe(true);
  expect(hasCompleteStream(stream([1, 40]), 40)).toBe(false);
  expect(hasCompleteStream(stream([1, 2, ...complete.slice(1)]), 40)).toBe(false);
  expect(hasCompleteStream(stream([2, 1, ...complete.slice(2)]), 40)).toBe(false);
});
