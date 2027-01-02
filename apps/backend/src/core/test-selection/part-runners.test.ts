/**
 * A part of a file with each runner that has an adapter (`test-parts.ts`): from the list
 * of its tests, over the names it is given, to what its output says of the part. pytest and
 * Vitest in the words of their documentation, the others as in `review/fixtures/test-output/`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ChangeTestItem } from "@orkestrator/protocol/change-tests";
import type { ReviewValidationResult } from "@orkestrator/protocol/review-workflow";
import type { TestListing } from "./list-tests.js";
import { collected, removeCollected, type Output } from "./recorded-output-test-support.js";
import { chooseParts, markPartStarted, readPart, type PartOutcome } from "./test-parts.js";
import { testRunnerAdapter } from "./test-runners.js";

afterEach(removeCollected);

interface Runner {
  command: string;
  target: string;
  /** It lists and runs a whole package. */
  package?: true;
  listing: Partial<TestListing>;
}

/** Why all of the file runs, or the tests a run was asked for and what it then gave. */
function ask(
  runner: Runner,
  part: { tests?: string[]; section?: string },
  output: Output = {},
): { whole?: string; asked?: string[]; outcome?: PartOutcome } {
  const item: ChangeTestItem = {
    id: "t1",
    kind: "file",
    target: runner.target,
    addedBy: "build",
    reason: "",
    status: "pending",
    part: { tests: part.tests ?? [], sections: part.section ? [part.section] : [] },
  };
  const adapter = testRunnerAdapter(runner.command)!;
  const [chosen] = chooseParts(
    [
      {
        item,
        template: runner.command,
        command: adapter.naming(runner.command),
        cwd: ".",
        files: runner.package ? [] : [runner.target],
        package: runner.package === true,
        adapter,
      },
    ],
    [{ exitCode: 0, stdout: "", file: null, ...runner.listing }],
  );
  if (!chosen) return { whole: item.part!.whole };
  markPartStarted(chosen, "r1", "c1");
  const result = {
    id: "c1",
    command: runner.command,
    status: "passed",
    exitCode: 0,
    durationMs: 1,
  } as ReviewValidationResult;
  return {
    asked: item.part!.run!.asked,
    outcome: readPart(item, result, collected(output, result)),
  };
}

const CARGO: Runner = {
  command: "cargo test -p shelf {files}",
  target: "shelf/src/orders.rs",
  package: true,
  listing: {
    stdout: [
      "     Running unittests src/lib.rs (target/debug/deps/shelf-092ea0a0c6d23bc5)",
      "bills::tests::pays: test",
      "orders::tests::keeps: test",
      "orders::tests::opens: test",
      "     Running tests/b.rs (target/debug/deps/b-e90f0039247902e8)",
      "orders::tests::keeps: test",
      "",
    ].join("\n"),
  },
};
/** What Cargo prints of its programs, each with the tests that ran in it. */
const cargoOutput = (programs: Record<string, string[]>): Output => ({
  stderr: Object.keys(programs)
    .map((program) => `     Running ${program} (target/debug/deps/x-092ea0a0c6d23bc5)\n`)
    .join(""),
  stdout: Object.values(programs)
    .map((tests) =>
      [
        "",
        `running ${tests.length} ${tests.length === 1 ? "test" : "tests"}`,
        ...tests.map((name) => `test ${name} ... ok`),
        "",
        `test result: ok. ${tests.length} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`,
        "",
        "",
      ].join("\n"),
    )
    .join(""),
});

const VITEST = "vitest run --reporter=verbose {files}";
const vitest = (...names: string[]): Runner => ({
  command: VITEST,
  target: "src/b.test.ts",
  listing: { stdout: JSON.stringify(names.map((name) => ({ name, file: "/work/src/b.test.ts" }))) },
});

/** Each runner with a section of two tests, and how it prints that a test passed. */
const RUNNERS: Array<
  [
    string,
    {
      runner: Runner;
      section: string;
      /** The names it prints for the two tests, and for another one of the file. */
      tests: [string, string];
      other: string;
      ids: [string, string];
      output: (ran: string[]) => Output;
    },
  ]
> = [
  [
    "Bun",
    {
      runner: {
        command: "bun test {files}",
        target: "src/b.test.ts",
        listing: {
          exitCode: 1,
          file: `<testsuites><testsuite name="src/b.test.ts"><testsuite name="orders"><testcase name="keeps"><skipped /></testcase><testcase name="opens"><skipped /></testcase></testsuite><testcase name="ends"><skipped /></testcase></testsuite></testsuites>`,
        },
      },
      section: "orders",
      tests: ["orders > keeps", "orders > opens"],
      other: "ends",
      ids: ["orders > keeps", "orders > opens"],
      output: (ran) => ({
        stdout: "bun test v1.5.0 (9749a871a)\n",
        stderr: [
          "",
          "src/b.test.ts:",
          ...ran.map((name) => `(pass) ${name} [1.00ms]`),
          "",
          ` ${ran.length} pass`,
          " 0 fail",
          `Ran ${ran.length} tests across 1 file. [1.00ms]`,
          "",
        ].join("\n"),
      }),
    },
  ],
  [
    "Vitest",
    {
      runner: vitest("orders > keeps", "orders > opens", "ends"),
      section: "orders",
      tests: ["orders > keeps", "orders > opens"],
      other: "ends",
      ids: ["orders > keeps", "orders > opens"],
      output: (ran) => ({
        stdout: ran.map((name) => ` ✓ src/b.test.ts > ${name} 1ms\n`).join(""),
      }),
    },
  ],
  [
    "pytest",
    {
      runner: {
        command: "pytest {files}",
        target: "tests/test_b.py",
        listing: {
          stdout:
            "tests/test_b.py::test_1\ntests/test_b.py::Group::test_2[a b]\ntests/test_b.py::Group::test_3\n\n3 tests collected in 0.01s\n",
        },
      },
      section: "Group",
      tests: ["Group::test_2[a b]", "Group::test_3"],
      other: "test_1",
      ids: ["Group::test_2[a b]", "Group::test_3"],
      output: (ran) => ({
        stdout: [
          "============================= test session starts ==============================",
          `collected ${ran.length} items`,
          "",
          ...ran.map((name) => `tests/test_b.py::${name} PASSED                 [ 50%]`),
          "",
          `============================== ${ran.length} passed in 0.01s ===============================`,
          "",
        ].join("\n"),
      }),
    },
  ],
  [
    "unittest",
    {
      runner: {
        command: "python3 -m unittest {files}",
        target: "tests/test_b.py",
        listing: {
          stdout:
            "orkestrator-test tests.test_b.Other.test_9\norkestrator-test tests.test_b.Tb.test_1\norkestrator-test tests.test_b.Tb.test_2\norkestrator-tests 3 0\n",
        },
      },
      section: "Tb",
      tests: ["Tb.test_1", "Tb.test_2"],
      other: "Other.test_9",
      ids: ["tests.test_b.Tb.test_1", "tests.test_b.Tb.test_2"],
      output: (ran) => ({
        stderr: [
          ...ran.map((name) => `${name.split(".")[1]} (tests.test_b.${name}) ... ok`),
          "",
          "----------------------------------------------------------------------",
          `Ran ${ran.length} tests in 0.000s`,
          "",
          "OK",
          "",
        ].join("\n"),
      }),
    },
  ],
  [
    "cargo test",
    {
      runner: {
        ...CARGO,
        listing: { stdout: CARGO.listing.stdout!.replace(/ {5}Running tests[\s\S]*$/, "") },
      },
      section: "orders::tests",
      tests: ["orders::tests::keeps", "orders::tests::opens"],
      other: "bills::tests::pays",
      ids: ["src/lib.rs orders::tests::keeps", "src/lib.rs orders::tests::opens"],
      output: (ran) => cargoOutput({ "unittests src/lib.rs": ran }),
    },
  ],
];

describe("a section, from the list to its result", () => {
  test.each(RUNNERS)("%s", (_, { runner, section, tests, other, ids, output }) => {
    const both = ask(runner, { section }, output(tests));
    expect(both.asked).toEqual(ids);
    expect(both.outcome).toMatchObject({ status: "passed", passed: 2, skipped: 0 });
    expect(ask(runner, { section }, output([tests[0]])).outcome).toMatchObject({
      status: "whole",
      detail: expect.stringContaining(
        `1 of the 2 tests asked for by name gave no result: ${ids[1]}.`,
      ),
    });
    expect(ask(runner, { section }, output([...tests, other])).outcome).toMatchObject({
      status: "whole",
      why: "The runner ran other tests than the ones that were asked for by name.",
    });
  });
});

test("Cargo runs a name in every program that has it, and only the one asked for counts", () => {
  const programs = (ran: string[]) =>
    cargoOutput({ "unittests src/lib.rs": ran, "tests/b.rs": ["orders::tests::keeps"] });
  const part = { tests: ["src/lib.rs orders::tests::keeps"] };
  expect(ask(CARGO, part, programs(["orders::tests::keeps"])).outcome).toMatchObject({
    status: "passed",
    passed: 1,
  });
  expect(ask(CARGO, part, programs([])).outcome).toMatchObject({ status: "whole" });
  // The name alone could be either.
  expect(ask(CARGO, { tests: ["orders::tests::keeps"] }).whole).toContain("2 of its tests have");
});

describe("what a list of Vitest leaves open", () => {
  test("two tests its filter cannot tell apart", () => {
    const runner = vitest("orders > keeps", "orders keeps", "ends");
    expect(ask(runner, { tests: ["orders > keeps"] }).whole).toContain(
      'cannot tell "orders keeps" from a test that is asked for',
    );
    expect(ask(runner, { tests: ["ends"] }).asked).toEqual(["ends"]);
  });

  test("a section it goes into twice", () => {
    const runner = vitest("orders > in > keeps", "orders > ends", "bills > pays", "orders > opens");
    expect(ask(runner, { section: "orders" }).whole).toContain("More than one of its sections");
    expect(ask(runner, { section: "orders > in" }).asked).toEqual(["orders > in > keeps"]);
    expect(ask(runner, { section: "bills" }).asked).toEqual(["bills > pays"]);
  });
});
