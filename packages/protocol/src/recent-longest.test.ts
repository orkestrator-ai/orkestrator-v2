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

test("a long one leaves the window on time, and a shorter one from its minute stays", () => {
  const longest = new RecentLongest(60 * MINUTE);
  longest.record(32_000, 1_000);
  longest.record(40, 50_000);
  expect(longest.within(5 * MINUTE, 300_000)).toBe(32_000);
  expect(longest.within(5 * MINUTE, 320_000)).toBe(40);
  expect(longest.within(5 * MINUTE, 359_000)).toBeNull();
  expect(longest.within(60 * MINUTE, 359_000)).toBe(32_000);
});

test("ever shorter durations at every tick keep the longest of each window", () => {
  const longest = new RecentLongest(5 * MINUTE);
  const ticks = 20 * 60 * 10;
  for (let tick = 0; tick < ticks; tick += 1) longest.record(ticks - tick, tick * 100);
  const now = (ticks - 1) * 100;
  // The first tick of the window, to within the second that is kept as one.
  const expected = ticks - (now - 5 * MINUTE) / 100;
  const found = longest.within(5 * MINUTE, now)!;
  expect(found).toBeLessThanOrEqual(expected);
  expect(found).toBeGreaterThan(expected - 10);
});
