import { expect, test } from "bun:test";
import { parseTimingArguments, timingProfileArgs } from "../timing-interactions.js";
import { isolatedProfileArguments } from "./isolated-browser.js";

test("interaction timing arguments keep every run isolated from the host installation", () => {
  expect(parseTimingArguments([])).toEqual({ selfTest: false, slowLink: false, runs: 5 });
  expect(parseTimingArguments(["--self-test"]).runs).toBe(1);
  expect(parseTimingArguments(["--runs", "20", "--self-test"]).runs).toBe(20);
  expect(parseTimingArguments(["--slow-link", "--runs", "1"])).toEqual({
    selfTest: false,
    slowLink: true,
    runs: 1,
  });
  for (const value of ["0", "21", "1.5", "abc"]) {
    expect(() => parseTimingArguments(["--runs", value])).toThrow("--runs takes an integer");
  }
  expect(() => parseTimingArguments(["--runs"])).toThrow("--runs takes an integer");
  expect(() => parseTimingArguments(["--host-seed"])).toThrow("Unknown option");
  expect(() => parseTimingArguments(["--unknown"])).toThrow("Unknown option");
  const flags = isolatedProfileArguments(timingProfileArgs);
  expect(flags).toContain("--no-host-seed");
  expect(flags).toContain("--no-agent-credentials");
  expect(flags).not.toContain("--host-seed");
});
