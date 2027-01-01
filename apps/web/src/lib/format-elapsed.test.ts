import { describe, test, expect } from "bun:test";
import { formatElapsed, formatElapsedTenths } from "./format-elapsed";

describe("formatElapsed", () => {
  test.each([
    [0, "0s"],
    [1, "1s"],
    [59, "59s"],
    [60, "1m 0s"],
    [125, "2m 5s"],
    [3_599, "59m 59s"],
    [3_600, "1h 0m"],
    [3_661, "1h 1m"],
    [4_200, "1h 10m"],
    // The minutes are complete ones: 33 seconds do not add another.
    [1_043 * 60 + 33, "17h 23m"],
    [90_061, "25h 1m"],
  ])("formats %p seconds as %p", (seconds, expected) => {
    expect(formatElapsed(seconds)).toBe(expected);
  });

  test.each([
    [59.4, "59s"],
    [59.5, "1m 0s"],
    [119.7, "2m 0s"],
    [3_599.6, "1h 0m"],
    [7_199.5, "2h 0m"],
  ])("rounds %p before splitting, so no unit reads 60", (seconds, expected) => {
    expect(formatElapsed(seconds)).toBe(expected);
  });
});

describe("formatElapsedTenths", () => {
  test.each([
    [0, "0.0s"],
    [300, "0.3s"],
    [46_200, "46.2s"],
    [59_900, "59.9s"],
    [59_960, "1m 0s"],
    [60_000, "1m 0s"],
    [781_500, "13m 2s"],
    [3_599_700, "1h 0m"],
    [3_969_300, "1h 6m"],
    [3_971_100, "1h 6m"],
  ])("formats %p ms as %p", (ms, expected) => {
    expect(formatElapsedTenths(ms)).toBe(expected);
  });
});
