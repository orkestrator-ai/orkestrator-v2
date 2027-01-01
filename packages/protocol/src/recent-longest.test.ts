import { expect, test } from "bun:test";
import { RecentLongest } from "./recent-longest.js";

const MINUTE = 60_000;

test("keeps the longest of each window and lets it age out", () => {
  const longest = new RecentLongest(60 * MINUTE);
  expect(longest.within(5 * MINUTE, 0)).toBeNull();
  longest.record(32_000, 1 * MINUTE);
  longest.record(40, 1 * MINUTE + 5);
  longest.record(700, 30 * MINUTE);
  expect(longest.within(5 * MINUTE, 31 * MINUTE)).toBe(700);
  expect(longest.within(60 * MINUTE, 31 * MINUTE)).toBe(32_000);
  // Nothing in the last five minutes is not the same as a pause of zero.
  expect(longest.within(5 * MINUTE, 50 * MINUTE)).toBeNull();
  expect(longest.within(60 * MINUTE, 62 * MINUTE)).toBe(700);
});

test("a later lap replaces an old minute in the same slot", () => {
  const longest = new RecentLongest(5 * MINUTE);
  longest.record(9_000, 0);
  longest.record(10, 6 * MINUTE);
  expect(longest.within(5 * MINUTE, 6 * MINUTE)).toBe(10);
});
