import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { fileTreeFixtures, parseThrottleRates } from "../../scripts/benchmark-list-decode";

describe("list-decode benchmark fixtures", () => {
  test("rejects malformed throttle lists and accepts the default rates", () => {
    for (const flag of [
      "--cpu-throttle",
      "--cpu-throttle=",
      "--cpu-throttle=foo",
      "--cpu-throttle=1,0",
    ]) {
      expect(() => parseThrottleRates([flag])).toThrow("--cpu-throttle expects");
    }
    expect(parseThrottleRates([])).toEqual([1, 4]);
    expect(parseThrottleRates(["--cpu-throttle=1,4"])).toEqual([1, 4]);
  });

  test("generates exactly 5,000 nodes and a stable wire digest", () => {
    const first = fileTreeFixtures();
    const second = fileTreeFixtures();
    expect(first.nodes).toBe(5_000);
    expect(second.nodes).toBe(5_000);
    expect(second.conditional.digest).toBe(first.conditional.digest);
    expect(first.conditional.digest).toBe(
      createHash("sha256").update(JSON.stringify(second.bare)).digest("hex"),
    );
  });
});
