import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import { Writable } from "node:stream";
import {
  DrainRateEstimator,
  PUSH_BACKLOG_MIN_BYTES,
  PUSH_BACKLOG_UNMEASURED_BYTES,
  pushBacklogLimit,
} from "./gateway-drain-rate.js";
import { GzipEventClientWriter, IdentityEventClientWriter } from "./gateway-support-extra.js";

const MAX = 1024 * 1024;

function harness() {
  const clock = { now: 0 };
  const estimator = new DrainRateEstimator(() => clock.now);
  let drained = 0;
  /** `ms` pass in which `bytes` leave; `behind` says whether some are still queued. */
  const step = (ms: number, bytes: number, behind = true) => {
    clock.now += ms;
    drained += bytes;
    return estimator.sample(behind, drained);
  };
  return { step };
}

describe("pushBacklogLimit", () => {
  test("is about a second of what the client drains, between the floor and the maximum", () => {
    expect(pushBacklogLimit(50_000, MAX)).toBe(50_000);
    expect(pushBacklogLimit(1_000, MAX)).toBe(PUSH_BACKLOG_MIN_BYTES);
    expect(pushBacklogLimit(0, MAX)).toBe(PUSH_BACKLOG_MIN_BYTES);
    expect(pushBacklogLimit(50_000_000, MAX)).toBe(MAX);
  });

  test("an unmeasured client gets a provisional limit", () => {
    expect(pushBacklogLimit(null, MAX)).toBe(PUSH_BACKLOG_UNMEASURED_BYTES);
    expect(pushBacklogLimit(null, 1_000)).toBe(1_000);
  });
});

describe("DrainRateEstimator", () => {
  test("measures a client while it is behind", () => {
    const { step } = harness();
    expect(step(0, 0)).toBeNull();
    expect(step(100, 5_000)).toBeNull();
    expect(step(100, 5_000)).toBe(50_000);
    // A change of rate is followed, not jumped to.
    expect(step(200, 20_000)).toBe(75_000);
  });

  test("a client that takes nothing is measured as such", () => {
    const { step } = harness();
    step(0, 0);
    expect(step(1_000, 0)).toBe(0);
  });

  test("an idle or drained client says nothing about its link", () => {
    const { step } = harness();
    step(0, 0, false);
    expect(step(10_000, 100, false)).toBeNull();
    step(1, 0);
    // It emptied somewhere in this second, so it may be far faster than this.
    expect(step(1_000, 1_000, false)).toBeNull();
    // An idle minute does not dilute a measured rate.
    step(1, 0);
    expect(step(200, 10_000)).toBe(50_000);
    step(60_000, 10, false);
    expect(step(60_000, 10, false)).toBe(50_000);
  });

  test("emptying a backlog quickly lifts an estimate that was too low", () => {
    const { step } = harness();
    step(0, 0);
    expect(step(200, 2_000)).toBe(10_000);
    expect(step(100, 100_000, false)).toBe(1_000_000);
  });

  test("a link that slows while it is behind is believed at the first measurement", () => {
    const { step } = harness();
    step(0, 0);
    expect(step(200, 200_000)).toBe(1_000_000);
    expect(pushBacklogLimit(step(200, 10_000), MAX)).toBe(50_000);
  });

  test("a new backlog starts at the unmeasured limit at most, however fast the last one drained", () => {
    const { step } = harness();
    step(0, 0);
    expect(step(200, 200_000)).toBe(1_000_000);
    step(100, 0, false);
    // The link may have changed since, after a minute or a moment.
    expect(pushBacklogLimit(step(1, 0), MAX)).toBe(PUSH_BACKLOG_UNMEASURED_BYTES);
    expect(step(200, 10_000)).toBe(50_000);
    // A link known to be slower than that keeps its own limit.
    step(100, 0, false);
    expect(step(1, 0)).toBe(50_000);
  });
});

/** A response whose connection takes 10 KiB every 10 ms: at most 1 MB a second. */
function slowResponse() {
  return new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      setTimeout(done, Math.max(1, (chunk.byteLength / 10_240) * 10));
    },
  }) as unknown as ServerResponse;
}

describe("the event-stream writers", () => {
  test.each([
    ["identity", IdentityEventClientWriter],
    ["gzip", GzipEventClientWriter],
  ] as const)("%s reports the rate its connection drains at", async (_name, Writer) => {
    const writer = new Writer(slowResponse());
    try {
      expect(writer.drainRate()).toBeNull();
      // Random text does not compress, so both write about these bytes.
      for (let index = 0; index < 64; index += 1) writer.write(randomBytes(8_192).toString("hex"));
      let rate: number | null = null;
      for (let waited = 0; waited < 40; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        rate = writer.drainRate() ?? rate;
      }
      // The timers only make it slower than its nominal rate, never faster.
      expect(rate).toBeGreaterThan(20_000);
      expect(rate).toBeLessThan(2_000_000);
      expect(writer.writableLength).toBeGreaterThan(0);
    } finally {
      writer.destroy();
    }
  });
});
