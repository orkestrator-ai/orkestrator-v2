import { expect, test } from "bun:test";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { REQUIRED_CHECKS_GRACE_MS, RequiredChecksWatch } from "./required-checks-watch.js";

const URL = "https://github.com/org/repo/pull/7";

test("asks GitHub only after a while, and not on every reading", async () => {
  let now = 0;
  let asked = 0;
  let answer: string | null = null;
  const watch = new RequiredChecksWatch(
    () => now,
    async () => {
      asked += 1;
      return answer;
    },
  );
  expect(await watch.blocked("follow", URL)).toBeNull();
  expect(asked).toBe(0);
  now += REQUIRED_CHECKS_GRACE_MS;
  expect(await watch.blocked("follow", URL)).toBeNull();
  answer = "“ci” failed.";
  expect(await watch.blocked("follow", URL)).toBeNull();
  expect(asked).toBe(1);
  now += 5 * 60_000;
  expect(await watch.blocked("follow", URL)).toBe("“ci” failed.");
  watch.forget("follow");
  expect(await watch.blocked("follow", URL)).toBeNull();
  expect(asked).toBe(2);
});

test("an unreadable answer is null, and without a reader nothing is asked", async () => {
  const logs = captureLogs();
  try {
    let now = 0;
    const watch = new RequiredChecksWatch(
      () => now,
      async () => {
        throw new Error("offline");
      },
    );
    await watch.blocked("follow", URL);
    now += REQUIRED_CHECKS_GRACE_MS;
    expect(await watch.blocked("follow", URL)).toBeNull();
    expect(await new RequiredChecksWatch(() => now, undefined).blocked("follow", URL)).toBeNull();
  } finally {
    logs.restore();
  }
});

test("what the monitor counted stands in once GitHub names no check, never before", async () => {
  const logs = captureLogs();
  try {
    for (const read of [
      async () => null,
      async () => {
        throw new Error("offline");
      },
    ]) {
      let now = 0;
      const watch = new RequiredChecksWatch(() => now, read);
      expect(await watch.blocked("follow", URL, "A check failed.")).toBeNull();
      now += REQUIRED_CHECKS_GRACE_MS;
      expect(await watch.blocked("follow", URL, "A check failed.")).toBe("A check failed.");
    }
  } finally {
    logs.restore();
  }
});
