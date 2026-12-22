import { describe, expect, test } from "bun:test";
import {
  exactTestPattern,
  isFailedExpectation,
  matchTestName,
  parseJunitTests,
  prove,
  sideOutcome,
  type SideOutcome,
  type SideRun,
} from "../../scripts/test-prove-verdict";

/** The shape Bun 1.5 writes: nested suites, and `classname` innermost first. */
const report = (cases: string) => `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" failures="1">
  <testsuite name="a.test.ts" file="a.test.ts" tests="3">
    <testsuite name="outer &lt;x&gt;" file="a.test.ts" line="1">
      <testsuite name="inner" file="a.test.ts" line="2">
        ${cases}
      </testsuite>
    </testsuite>
    <testcase name="other" classname="" file="a.test.ts"><failure type="AssertionError" message="unrelated" /></testcase>
  </testsuite>
</testsuites>`;
const CHAIN = ["outer <x>", "inner", "named"];
const named = (body = "") =>
  `<testcase name="named" classname="inner &gt; outer &lt;x&gt;" file="a.test.ts">${body}</testcase>`;
const failure = (type: string, message: string) =>
  named(`<failure type="${type}" message="${message}">text</failure>`);
const run = (over: Partial<SideRun>): SideRun => ({
  status: 1,
  signal: null,
  timedOut: false,
  timeoutSeconds: 300,
  report: report(named()),
  missingImports: () => [],
  ...over,
});
const CHECK = "expect(received).toBe(expected)&#10;&#10;Expected: 2&#10;Received: 1&#10;";

describe("reading Bun's report", () => {
  test("keeps the nesting, the status and the decoded failure", () => {
    expect(
      parseJunitTests(report(`${failure("AssertionError", CHECK)}${named("<skipped />")}`)),
    ).toEqual([
      {
        chain: CHAIN,
        status: "failed",
        failureType: "AssertionError",
        failureMessage: "expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1\n",
      },
      { chain: CHAIN, status: "skipped" },
      {
        chain: ["other"],
        status: "failed",
        failureType: "AssertionError",
        failureMessage: "unrelated",
      },
    ]);
  });

  test("prefers a full name to a test's own name", () => {
    const tests = [["a", "b"], ["b"], ["c", "b"]].map((chain) => ({
      chain,
      status: "skipped" as const,
    }));
    expect(matchTestName(tests, "b").map(({ chain }) => chain)).toEqual([["b"]]);
    expect(matchTestName(tests, "c > b")).toHaveLength(1);
    expect(matchTestName(tests.slice(0, 1).concat(tests.slice(2)), "b")).toHaveLength(2);
  });

  test("the filter matches the exact name only", () => {
    const pattern = new RegExp(exactTestPattern(["a (b)", "c+d?"]));
    expect(pattern.test("a (b) c+d?")).toBe(true);
    expect(pattern.test("x a (b) c+d?")).toBe(false);
    expect(pattern.test("a (b) c+d? more")).toBe(false);
  });
});

describe("what counts as a failed check", () => {
  test.each([
    ["AssertionError", "expect(received).toBe(expected)", true],
    ["UnreachableError", "reached unreachable code", true],
    // expect(value, "message") is reported as a plain Error.
    ["Error", "my message\n\nExpected: 2\nReceived: 1\n", true],
    [
      "Error",
      'why\n\n  {\n-   "a": 2,\n+   "a": 1,\n  }\n\n- Expected  - 1\n+ Received  + 1\n',
      true,
    ],
    ["Error", "boom", false],
    ["TypeError", "undefined is not an object", false],
    ["ResolveMessage", "Cannot find module './x' from 'y'", false],
    [
      "AssertionError",
      "expect(received).not.toThrow()\n\nError message: Cannot find module './x'",
      false,
    ],
    ["AssertionError", "test marked with .failing() did not throw", false],
  ])("%s %j: %p", (type, message, counts) => {
    expect(isFailedExpectation(type, message)).toBe(counts);
  });
});

describe("one side's outcome", () => {
  const cases: [string, Partial<SideRun>, SideOutcome["kind"], string][] = [
    ["a pass", { status: 0 }, "passed", ""],
    [
      "a failed check",
      { report: report(failure("AssertionError", CHECK)) },
      "failed-check",
      "Expected: 2",
    ],
    [
      "a thrown error",
      { report: report(failure("TypeError", "x")) },
      "failed-otherwise",
      "TypeError: x",
    ],
    [
      "a test timeout",
      { report: report(failure("TimeoutError", "")) },
      "failed-otherwise",
      "timed out",
    ],
    ["a skipped test", { report: report(named("<skipped />")) }, "could-not-run", "skipped"],
    ["a run past its limit", { status: null, timedOut: true }, "could-not-run", "300 s"],
    ["a run that wrote no report", { report: undefined }, "could-not-run", "exit 1"],
    [
      "a crash after a failed check",
      { status: null, signal: "SIGSEGV", report: report(failure("AssertionError", CHECK)) },
      "could-not-run",
      "SIGSEGV",
    ],
    ["a run that did not start", { startError: "ENOENT" }, "could-not-run", "ENOENT"],
    ["an absent test beside a failure", { report: report("") }, "could-not-run", "unrelated"],
    ["a pass in a failed run", {}, "could-not-run", "failed outside it"],
  ];
  test.each(cases)("%s", (_, over, kind, detail) => {
    const outcome = sideOutcome(run(over), CHAIN);
    expect(outcome.kind).toBe(kind);
    if ("detail" in outcome) expect(outcome.detail).toContain(detail);
  });

  test("a rejected import of code the fix added is not a failed check", () => {
    const rejected = report(
      failure("AssertionError", "expect(received).resolves&#10;Received promise that rejected"),
    );
    expect(sideOutcome(run({ report: rejected }), CHAIN).kind).toBe("failed-check");
    expect(
      sideOutcome(run({ report: rejected, missingImports: () => ["./new"] }), CHAIN),
    ).toMatchObject({ kind: "could-not-run", detail: expect.stringContaining("./new") });
  });
});

describe("the result", () => {
  const passed: SideOutcome = { kind: "passed" };
  const check: SideOutcome = { kind: "failed-check", detail: "d" };
  const threw: SideOutcome = { kind: "failed-otherwise", detail: "d" };
  const broken: SideOutcome = { kind: "could-not-run", detail: "d" };
  test.each([
    [check, passed, "proven"],
    [passed, passed, "not-detecting"],
    [check, check, "fix-failed"],
    [check, threw, "fix-failed"],
    [passed, check, "fix-failed"],
    [broken, passed, "not-proven"],
    [threw, passed, "not-proven"],
    [broken, check, "not-proven"],
    [check, broken, "not-proven"],
    [passed, broken, "not-proven"],
  ] as const)("old %o, fixed %o: %s", (old, fixed, verdict) => {
    expect(prove(old, fixed).verdict).toBe(verdict);
  });

  test("still says the fix fails when the old code could not run the test", () => {
    expect(prove(broken, check).message).toContain("the fix does not work or the test is wrong");
  });
});
