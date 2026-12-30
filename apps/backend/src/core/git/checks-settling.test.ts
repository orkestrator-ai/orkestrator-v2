import { expect, test } from "bun:test";
import {
  CHECKS_SETTLE_CALL_MS,
  CHECKS_SETTLE_MS,
  ChecksUnsettledError,
  checksSettleWait,
  latestCheckAt,
  retryWhileChecksSettle,
} from "./checks-settling.js";

const now = Date.parse("2026-01-01T12:00:00Z");
const at = (offsetMs: number) => new Date(now + offsetMs).toISOString();

test("counts the short wait from the last finished check", () => {
  expect(checksSettleWait(at(0), now)).toBe(CHECKS_SETTLE_MS);
  expect(checksSettleWait(at(-10_000), now)).toBe(CHECKS_SETTLE_MS - 10_000);
  expect(checksSettleWait(at(-CHECKS_SETTLE_MS), now)).toBe(0);
  // Nothing finished, or GitHub gave no usable time.
  for (const none of [null, "", "soon"]) expect(checksSettleWait(none, now)).toBe(0);
});

test("a clock that is behind waits no longer; a time no clock explains does not hold a merge", () => {
  expect(checksSettleWait(at(60_000), now)).toBe(CHECKS_SETTLE_MS);
  expect(checksSettleWait(at(365 * 24 * 60 * 60_000), now)).toBe(0);
});

test("the newest time wins, and a missing one counts for nothing", () => {
  expect(latestCheckAt([at(-5_000), undefined, "", at(-1_000), null], now)).toBe(at(-1_000));
  expect(latestCheckAt([], now)).toBeNull();
});

test("an unusable time does not hide a job that just finished, whatever their order", () => {
  const recent = at(-1_000);
  for (const odd of [at(365 * 24 * 60 * 60_000), "soon"])
    for (const times of [
      [odd, recent],
      [recent, odd],
    ])
      expect(checksSettleWait(latestCheckAt(times, now), now)).toBe(CHECKS_SETTLE_MS - 1_000);
});

test("waits only for checks to settle; another failure is passed on at once", async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  let calls = 0;
  const settled = await retryWhileChecksSettle(async () => {
    calls += 1;
    if (calls === 1) throw new ChecksUnsettledError(undefined, 7);
    return "merged";
  }, sleep);
  expect([settled, waits]).toEqual(["merged", [7]]);
  await expect(
    retryWhileChecksSettle(async () => {
      throw new Error("conflict");
    }, sleep),
  ).rejects.toThrow("conflict");
  expect(waits).toEqual([7]);
});

test("one call never waits longer than a tool call lasts, and says that nothing merged", async () => {
  const waits: number[] = [];
  const endless = retryWhileChecksSettle(
    async () => {
      throw new ChecksUnsettledError(undefined, 20_000);
    },
    async (ms) => void waits.push(ms),
  );
  await expect(endless).rejects.toThrow(/^Not merged yet: .*again in 20 seconds/);
  await expect(endless).rejects.toBeInstanceOf(ChecksUnsettledError);
  expect(waits).toEqual([20_000, 20_000]);
  expect(CHECKS_SETTLE_CALL_MS).toBeLessThan(60_000);
});
