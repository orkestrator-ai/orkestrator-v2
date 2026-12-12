import { describe, expect, test } from "bun:test";
import { NativeDiscoveryReads } from "./native-discovery-reads";
import { NativeDiscoveryReadSchedule } from "./native-session-read-policy";

describe("NativeDiscoveryReads (network-bytes 2011)", () => {
  test("a read started while another is in flight joins it", () => {
    const schedule = new NativeDiscoveryReadSchedule();
    const reads = new NativeDiscoveryReads();
    const flight = reads.start(schedule, false);
    expect(flight).not.toBeNull();
    expect(reads.start(schedule, false)).toBeNull();
    expect(reads.start(schedule, false)).toBeNull();
    // Nothing new arrived after it started: no trailing read.
    expect(reads.settle(flight!, schedule)).toBe(false);
    expect(reads.start(schedule, false)).not.toBeNull();
  });

  test("a cause that arrives after the read started is owed one trailing read", () => {
    const schedule = new NativeDiscoveryReadSchedule();
    const reads = new NativeDiscoveryReads();
    const flight = reads.start(schedule, false)!;
    schedule.markDue();
    expect(reads.start(schedule, false)).toBeNull();
    expect(reads.settle(flight, schedule)).toBe(true);
  });

  test("a forced joiner is owed a trailing read", () => {
    const schedule = new NativeDiscoveryReadSchedule();
    const reads = new NativeDiscoveryReads();
    const flight = reads.start(schedule, false)!;
    expect(reads.start(schedule, true)).toBeNull();
    expect(reads.settle(flight, schedule)).toBe(true);
  });

  test("section tokens are sent only with the whole-view token they came with", () => {
    const reads = new NativeDiscoveryReads({ token: "d1", sections: { runtime: "r1" } });
    expect(reads.tokensFor("d1")).toEqual({ runtime: "r1" });
    expect(reads.tokensFor("d2")).toEqual({});
    expect(reads.tokensFor(undefined)).toEqual({});
    reads.remember("d2", { commands: "c2", other: "x" } as never);
    expect(reads.tokensFor("d2")).toEqual({ commands: "c2" });
    reads.forget();
    expect(reads.heldFor("d2")).toBeUndefined();
  });

  test("restoring another view's tokens stops joining the read in flight", () => {
    const schedule = new NativeDiscoveryReadSchedule();
    const reads = new NativeDiscoveryReads();
    reads.start(schedule, false);
    reads.restore({ token: "d9", sections: {} });
    expect(reads.start(schedule, false)).not.toBeNull();
  });
});
