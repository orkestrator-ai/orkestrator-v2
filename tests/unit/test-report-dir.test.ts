import { describe, expect, test } from "bun:test";
import path from "node:path";
import { junitReportFlags, TEST_REPORT_DIR_ENV } from "../../scripts/test-report-dir";

describe("junitReportFlags", () => {
  test("adds nothing outside review validation", () => {
    expect(junitReportFlags({}, "root")).toEqual([]);
    expect(junitReportFlags({ [TEST_REPORT_DIR_ENV]: "  " }, "root")).toEqual([]);
    // A relative folder would land wherever the child runs.
    expect(junitReportFlags({ [TEST_REPORT_DIR_ENV]: "reports" }, "root")).toEqual([]);
  });

  test("writes a separate JUnit file per run in the worker's folder", () => {
    const directory = path.resolve("/tmp/reports");
    const env = { [TEST_REPORT_DIR_ENV]: directory };
    const first = junitReportFlags(env, "apps/web");
    const second = junitReportFlags(env, "apps/web");
    expect(first[0]).toBe("--reporter=junit");
    const file = first[1]!.slice("--reporter-outfile=".length);
    expect(path.dirname(file)).toBe(directory);
    expect(path.basename(file)).toMatch(new RegExp(`^apps-web-${process.pid}-\\d+\\.xml$`));
    expect(second[1]).not.toBe(first[1]);
  });

  test("a name with nothing usable still gets a file name", () => {
    const [, outfile] = junitReportFlags({ [TEST_REPORT_DIR_ENV]: path.resolve("/r") }, "///");
    expect(path.basename(outfile!)).toMatch(/^bun-\d+-\d+\.xml$/);
  });
});
