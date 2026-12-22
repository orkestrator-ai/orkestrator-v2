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
  named(
    `<failure type="${type}" message="${message}">${type}: ${message}&#10;      at check (src/a.ts:3:9)&#10;      at a.test.ts:7:1&#10;</failure>`,
  );
const run = (over: Partial<SideRun>): SideRun => ({
  status: 1,
  signal: null,
  timedOut: false,
  timeoutSeconds: 300,
  report: report(named()),
  sourceAt: () => undefined,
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
        failureLocation: { file: "src/a.ts", line: 3, column: 9 },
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

  test("does not take a stack line inside the message for the failure's position", () => {
    const [test] = parseJunitTests(report(failure("Error", "x&#10;      at b.ts:1:2&#10;y")));
    expect(test?.failureLocation).toEqual({ file: "src/a.ts", line: 3, column: 9 });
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
  // The messages are Bun 1.5's own.
  const MISSING = "Cannot find module './x'";
  test.each([
    ["AssertionError", "expect(received).toBe(expected)", true],
    ["UnreachableError", "reached unreachable code", true],
    ["Error", "boom", false],
    ["TypeError", "undefined is not an object", false],
    ["ResolveMessage", `${MISSING} from 'y'`, false],
    ["AssertionError", "test marked with .failing() did not throw", false],
    // A caught error about code the old side lacks.
    ["AssertionError", `expect(received).not.toThrow()\n\nError message: "${MISSING}"\n`, false],
    [
      "AssertionError",
      `expect(received).not.toThrow()\n\nThrown value: error: ${MISSING} from 'y'\n`,
      false,
    ],
    [
      "AssertionError",
      `expect(received).toThrow(expected)\n\nExpected substring: "bad"\nReceived message: "${MISSING}"\n`,
      false,
    ],
    [
      "AssertionError",
      `expect(received).toBe(expected)\n\nExpected: "bad"\nReceived: error: ${MISSING} from 'y'\n`,
      false,
    ],
    ["AssertionError", `Got unwanted exception.\nActual message: "${MISSING}"`, false],
    // The same words as a compared value: the bug's symptom.
    [
      "AssertionError",
      `expect(received).not.toContain(expected)\n\nExpected to not contain: "Cannot find module"\nReceived: "a\nError message: ${MISSING}\n"\n`,
      true,
    ],
    [
      "AssertionError",
      `expect(received).toThrow(expected)\n\nExpected substring: "${MISSING}"\n\nReceived function did not throw\nReceived value: undefined\n`,
      true,
    ],
    ["AssertionError", `Expected values to be strictly equal:\n\n'${MISSING}' !== ''\n`, true],
    ["UnreachableError", "Module not found", true],
    [
      "AssertionError",
      'expect(received).toBe(expected)\n\nReceived: "marked with .failing()"',
      true,
    ],
  ])("%s %j: %p", (type, message, counts) => {
    expect(isFailedExpectation(type, message)).toBe(counts);
  });

  // expect(value, "message") is reported as a plain Error.
  test.each([
    ["my message\n\nExpected: 2\nReceived: 1\n", "toBe(2);", true],
    [
      'why\n\n  {\n-   "a": 2,\n+   "a": 1,\n  }\n\n- Expected  - 1\n+ Received  + 1\n',
      "toEqual<T>({ a: 2 });",
      true,
    ],
    [`why\n\nReceived: "${MISSING}"\n`, "toBeEmpty();", true],
    [`why\n\nThrown value: error: ${MISSING} from 'y'\n`, "toThrow();", false],
    ["Invalid fixture\n\nExpected a valid record", 'Error("Invalid…");', false],
    ["Invalid fixture\n\nExpected: 1\nReceived: 2\n", 'Error("Invalid…");', false],
    ["Invalid fixture\n\nExpected: 1\nReceived: 2\n", undefined, false],
    ["Received value does not have a length property: 5", "toHaveLength(1);", false],
  ])("Error %j raised at %j: %p", (message, raisedBy, counts) => {
    expect(isFailedExpectation("Error", message, raisedBy)).toBe(counts);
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

  test("a plain error is judged by the source at the position it was raised", () => {
    const own = report(failure("Error", "why&#10;&#10;Expected: 2&#10;Received: 1&#10;"));
    const outcome = (source: string) =>
      sideOutcome(
        run({
          report: own,
          sourceAt: ({ file, line }) => (file === "src/a.ts" && line === 3 ? source : undefined),
        }),
        CHAIN,
      );
    expect(outcome("toBe(2);").kind).toBe("failed-check");
    expect(outcome('Error("why");')).toMatchObject({
      kind: "failed-otherwise",
      detail: expect.stringContaining("remove the message to have it count"),
    });
  });

  test("a rejection .resolves does not explain is not a failed check", () => {
    const rejection =
      "&#10;&#10;Expected promise that resolves&#10;Received promise that rejected: Promise { &lt;rejected&gt; }&#10;";
    const outcome = (message: string) =>
      sideOutcome(run({ report: report(failure("AssertionError", message)) }), CHAIN);
    expect(outcome(`expect(received).resolves.toBe(expected)${rejection}`)).toMatchObject({
      kind: "failed-otherwise",
      detail: expect.stringContaining("does not say why"),
    });
    // The same text as a compared value.
    expect(
      outcome(`expect(received).toBe(expected)&#10;&#10;Received: &quot;x${rejection}&quot;&#10;`)
        .kind,
    ).toBe("failed-check");
  });

  test("another test that ran under the same filter leaves the run unusable", () => {
    const flat = (body: string) =>
      `</testsuite></testsuite><testcase name="outer &lt;x&gt; inner named">${body}</testcase><testsuite name="p"><testsuite name="q">`;
    const both = (body: string) =>
      sideOutcome(
        run({ report: report(`${failure("AssertionError", CHECK)}${flat(body)}`) }),
        CHAIN,
      );
    expect(both("")).toMatchObject({
      kind: "could-not-run",
      detail: "another test ran with it: outer <x> inner named",
    });
    expect(both("<skipped />").kind).toBe("failed-check");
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
