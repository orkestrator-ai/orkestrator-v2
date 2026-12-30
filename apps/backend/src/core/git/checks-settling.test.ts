import { expect, test } from "bun:test";
import {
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
  expect(latestCheckAt([at(-5_000), undefined, "", at(-1_000), null])).toBe(at(-1_000));
  expect(latestCheckAt([])).toBeNull();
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
