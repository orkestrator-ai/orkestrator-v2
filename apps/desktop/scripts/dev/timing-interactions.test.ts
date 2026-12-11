import { expect, test } from "bun:test";
import {
  parseTimingArguments,
  timingProfileArgs,
  timingProfileArgsFor,
} from "../timing-interactions.js";
import { isolatedProfileArguments } from "./isolated-browser.js";

test("interaction timing arguments keep every run isolated from the host installation", () => {
  expect(parseTimingArguments([])).toEqual({
    selfTest: false,
    slowLink: false,
    environmentSwitch: false,
    focusedTabs: false,
    productionRenderer: false,
    runs: 5,
  });
  expect(parseTimingArguments(["--self-test"]).runs).toBe(1);
  expect(parseTimingArguments(["--runs", "20", "--self-test"]).runs).toBe(20);
  expect(parseTimingArguments(["--slow-link", "--runs", "1"])).toEqual({
    selfTest: false,
    slowLink: true,
    environmentSwitch: false,
    focusedTabs: false,
    productionRenderer: false,
    runs: 1,
  });
  expect(parseTimingArguments(["--environment-switch", "--runs", "3"])).toMatchObject({
    environmentSwitch: true,
    runs: 3,
  });
  expect(() => parseTimingArguments(["--environment-switch", "--self-test"])).toThrow(
    "separate modes",
  );
  expect(parseTimingArguments(["--environment-switch", "--focused-tabs"])).toMatchObject({
    environmentSwitch: true,
    focusedTabs: true,
  });
  expect(() => parseTimingArguments(["--focused-tabs"])).toThrow("needs --environment-switch");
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
  expect(flags).not.toContain("--production-renderer");
});

test("--production-renderer asks the profile for a bundled renderer", () => {
  const options = parseTimingArguments(["--environment-switch", "--production-renderer"]);
  expect(options).toMatchObject({ environmentSwitch: true, productionRenderer: true });
  const flags = isolatedProfileArguments(timingProfileArgsFor(options));
  expect(flags).toContain("--production-renderer");
  expect(flags).toContain("--no-host-seed");
});
