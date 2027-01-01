import { describe, expect, test } from "bun:test";
import { rendererErrorEntryProblems } from "./renderer-error-entry";

const ENTRY = {
  boundary: "window",
  count: 1,
  errorClass: "TypeError",
  fingerprint: "0badf00d",
  route: "browser",
};

describe("rendererErrorEntryProblems", () => {
  test("accepts the five documented fields", () => {
    expect(rendererErrorEntryProblems(ENTRY)).toEqual([]);
  });

  test("accepts the count of entries the log held back before this one (flake 11145)", () => {
    expect(rendererErrorEntryProblems({ ...ENTRY, suppressed: 3 })).toEqual([]);
  });

  test("names an undocumented field, also beside a suppressed count", () => {
    expect(rendererErrorEntryProblems({ ...ENTRY, message: "private" })).toEqual([
      "undocumented field message",
    ]);
    expect(rendererErrorEntryProblems({ ...ENTRY, suppressed: 3, stack: "private" })).toEqual([
      "undocumented field stack",
    ]);
  });

  test("names a missing field, and every one when the entry has none", () => {
    const { fingerprint: _fingerprint, ...rest } = ENTRY;
    expect(rendererErrorEntryProblems(rest)).toEqual(["missing field fingerprint"]);
    expect(rendererErrorEntryProblems(undefined)).toHaveLength(5);
  });

  test.each([0, -1, 1.5, "3", null, undefined])(
    "refuses %p as a suppressed count",
    (suppressed) => {
      expect(rendererErrorEntryProblems({ ...ENTRY, suppressed })).toEqual([
        "suppressed is not a positive whole number",
      ]);
    },
  );
});
