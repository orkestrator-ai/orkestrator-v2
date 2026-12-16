import { describe, expect, test } from "bun:test";
// The real child is exercised by the native test in diagnostic-logging.test.ts;
// these drive the bracket selection with scripted readings.
import {
  CLOCK_BRACKET_COUNT,
  MAX_CLOCK_BRACKET_WIDTH_NS,
  parseClockBrackets,
  sleepOffsetMsFromBrackets,
  type ClockBracket,
} from "../electron/macos-sleep-clock.js";

// `before awake after` with `awake` placed so the midpoint offset is `offsetNs`.
function bracket(before: bigint, width: bigint, offsetNs: bigint): ClockBracket {
  const after = before + width;
  return { before, awake: (before + after) / 2n - offsetNs, after };
}

const SECOND = 1_000_000_000n;

describe("sleepOffsetMsFromBrackets", () => {
  test("keeps the narrowest valid bracket when an earlier reading was preempted", () => {
    expect(
      sleepOffsetMsFromBrackets([
        // Preempted for 1 ms between the continuous readings.
        bracket(10n * SECOND, 1_000_000n, 900_000_000n),
        bracket(11n * SECOND, 50_000n, 600_025_000n),
        bracket(12n * SECOND, 10_000n, 600_015_000n),
        bracket(13n * SECOND, 30_000n, 600_035_000n),
      ]),
    ).toBe(600.015);
  });

  test("prefers the first of equally narrow brackets", () => {
    expect(
      sleepOffsetMsFromBrackets([
        bracket(10n * SECOND, 20_000n, 1_000_000n),
        bracket(11n * SECOND, 20_000n, 2_000_000n),
      ]),
    ).toBe(1);
  });

  test("rejects a bracket at the precision cutoff and accepts one just under it", () => {
    expect(
      sleepOffsetMsFromBrackets([bracket(SECOND, MAX_CLOCK_BRACKET_WIDTH_NS, 5_000_000n)]),
    ).toBeNull();
    expect(
      sleepOffsetMsFromBrackets([
        bracket(SECOND, MAX_CLOCK_BRACKET_WIDTH_NS * 10n, 7_000_000n),
        bracket(2n * SECOND, MAX_CLOCK_BRACKET_WIDTH_NS - 1n, 5_000_000n),
      ]),
    ).toBeCloseTo(5, 6);
  });

  test("returns null when every bracket is preempted", () => {
    expect(
      sleepOffsetMsFromBrackets(
        Array.from({ length: CLOCK_BRACKET_COUNT }, (_, index) =>
          bracket(BigInt(index + 1) * SECOND, MAX_CLOCK_BRACKET_WIDTH_NS + 1n, 1_000_000n),
        ),
      ),
    ).toBeNull();
  });

  test("rejects zero readings and a continuous clock that went backwards", () => {
    expect(
      sleepOffsetMsFromBrackets([
        { before: 0n, awake: SECOND, after: 10_000n },
        { before: SECOND, awake: 0n, after: SECOND + 10_000n },
        { before: SECOND, awake: SECOND / 2n, after: SECOND - 1n },
      ]),
    ).toBeNull();
    expect(sleepOffsetMsFromBrackets([])).toBeNull();
  });

  test("keeps a zero offset when the host never slept", () => {
    expect(sleepOffsetMsFromBrackets([bracket(SECOND, 2_000n, 0n)])).toBe(0);
  });
});

describe("parseClockBrackets", () => {
  test("reads each line of raw readings and ignores anything else", () => {
    expect(
      parseClockBrackets("1000 400 1010\n\nnot a sample\n-1 2 3\n12 34\n2000 600 2020 \n"),
    ).toEqual([
      { before: 1000n, awake: 400n, after: 1010n },
      { before: 2000n, awake: 600n, after: 2020n },
    ]);
  });

  test("keeps readings beyond Number's safe integer range exact", () => {
    expect(
      parseClockBrackets("18446744073709551000 18446744073709550000 18446744073709551010"),
    ).toEqual([
      {
        before: 18_446_744_073_709_551_000n,
        awake: 18_446_744_073_709_550_000n,
        after: 18_446_744_073_709_551_010n,
      },
    ]);
  });
});
