/**
 * A test file counts as passed only when all of it ran, also when its command
 * was stopped or crashed. From recorded output (`review/fixtures/test-output/`)
 * of made-up projects with the files a, b and c, stopped while b ran, through
 * the scanners to the entries of the list.
 * Only folders and host names were taken out of the recordings.
 *
 * Whether such a file passed before this was checked, by runner:
 *
 * | Runner | Before | Shows that a file is done |
 * | --- | --- | --- |
 * | Bun, one file after another | passed | the next file, its totals |
 * | Bun, `--parallel` | passed; failed with a JUnit report | its report, its totals |
 * | cargo test | passed | the totals of the file's program |
 * | Playwright | passed, also with a JUnit report | its report, its totals |
 * | pytest `-v` | passed (written by hand, not recorded) | its totals |
 * | Vitest | passed with `verbose` or projects (by hand) | the file's own line, its totals |
 * | Jest | passed with projects only (by hand) | the file's own line, its totals |
 * | unittest, Go, cargo-nextest | no: they name no file, so all run again | nothing |
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ChangeTestItem } from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import {
  collectValidationTests,
  createValidationTestCaseScanner,
  parseJUnitXml,
} from "../review/validation-test-cases.js";
import { checkTestList } from "./checker.js";
import { requeueUnfinished } from "./settle.js";
import {
  entry,
  handed,
  list,
  listWithSuite,
  report,
  runAll,
  scanOf,
} from "./test-selection-test-support.js";

const FIXTURES = path.join(import.meta.dir, "..", "review", "fixtures", "test-output");
const LIMIT = "Validation command was interrupted (exit 130); inspect captured output";
const STOPPED: Partial<ReviewValidationResult> = {
  status: "incomplete",
  exitCode: null,
  limitation: LIMIT,
};
const FAILED: Partial<ReviewValidationResult> = { status: "failed", exitCode: 1 };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The per-test results of a command that printed this, or left this report. */
function collected(
  output: { stdout?: string; stderr?: string; xml?: string },
  outcome: Partial<ReviewValidationResult>,
): ReviewValidationTestReport {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "stopped-partway-")));
  roots.push(root);
  const reportDir = path.join(root, "reports");
  mkdirSync(reportDir);
  if (output.xml !== undefined) writeFileSync(path.join(reportDir, "junit.xml"), output.xml);
  const found = collectValidationTests(
    {
      reportDir,
      cwd: root,
      root,
      parseJUnit: parseJUnitXml,
      consoleCases: () => {
        const scanner = createValidationTestCaseScanner();
        [output.stdout, output.stderr].forEach((text, stream) =>
          scanner.push(stream, new TextEncoder().encode(text ?? "")),
        );
        const tests = scanner.finish();
        return { tests, partial: scanner.partial, lowerBound: scanner.lowerBound };
      },
    },
    require,
  );
  const status = outcome.status ?? "passed";
  if (!found) return { resultId: "", status, tests: [], omitted: 0 };
  const { version: _version, ...rest } = found;
  return { resultId: "", status, ...rest };
}

const read = (file: string): string => readFileSync(path.join(FIXTURES, file), "utf8");
const recorded = (name: string) => {
  const [stdout, stderr] = ["stdout", "stderr"].map((stream) => {
    const file = `${name}.${stream}.txt`;
    return existsSync(path.join(FIXTURES, file)) ? read(file) : "";
  });
  return { stdout, stderr };
};

/** Runs these files in one command that ended so, and answers their status by file. */
function settled(
  files: string[],
  output: Parameters<typeof collected>[0],
  outcome: Partial<ReviewValidationResult> = STOPPED,
) {
  const scan = scanOf({}, files);
  const { state } = checkTestList({ state: handed(list(files, { checks: [] })), scan });
  runAll(
    state,
    scan,
    () => outcome,
    () => collected(output, outcome),
  );
  const statuses = files.map((file) => entry(state, file).status);
  requeueUnfinished(state);
  const again = files.filter((file) => entry(state, file).status === "pending");
  return { statuses, again, state };
}

const named = (pattern: string) => ["a", "b", "c"].map((name) => pattern.replace("*", name));
const BUN = named("*.test.ts");
const CARGO = named("tests/*.rs");
const PLAYWRIGHT = named("*.spec.ts");

describe("a command stopped in the middle of its second file", () => {
  test.each<[string, string[], Parameters<typeof collected>[0], ChangeTestItem["status"][]]>([
    ["Bun", BUN, recorded("bun-stopped"), ["passed", "unfinished", "unfinished"]],
    ["cargo test", CARGO, recorded("cargo-stopped"), ["passed", "unfinished", "unfinished"]],
    [
      "Bun --parallel, by its report",
      BUN,
      { xml: read("bun-parallel-stopped.xml") },
      ["passed", "unfinished", "passed"],
    ],
    [
      "Playwright at its own limit, by its report",
      PLAYWRIGHT,
      { xml: read("playwright-limit.xml") },
      ["passed", "unfinished", "unfinished"],
    ],
  ])("%s: the finished files keep their pass", (_, files, output, statuses) => {
    const result = settled(files, output);
    expect(result.statuses).toEqual(statuses);
    expect(result.again).toEqual(files.filter((_file, index) => statuses[index] !== "passed"));
    expect(entry(result.state, files[0]!).status).toBe("passed");
  });

  test.each([
    ["Bun --parallel", BUN, recorded("bun-parallel-stopped")],
    ["Playwright", PLAYWRIGHT, recorded("playwright-stopped")],
    ["Playwright at its own limit", ["a.spec.ts", "c.spec.ts"], recorded("playwright-limit")],
    ["unittest", named("tests/test_*.py"), recorded("unittest-stopped")],
    [
      "pytest -v, which may return to a file",
      named("tests/test_*.py"),
      {
        stdout: [
          "============================= test session starts ==============================",
          "collected 9 items",
          "",
          "tests/test_a.py::test_1 PASSED                                           [ 11%]",
          "tests/test_b.py::test_1 PASSED                                           [ 22%]",
          "",
        ].join("\n"),
      },
    ],
    [
      "Vitest's verbose reporter",
      BUN,
      { stdout: " ✓ a.test.ts > works 1ms\n ✓ b.test.ts > works 1ms\n" },
    ],
    [
      "Vitest and Jest with projects",
      BUN,
      {
        stdout: " ✓ |node| a.test.ts (2 tests) 3ms\n",
        stderr: "PASS browser b.test.ts\n  ✓ works (1 ms)\n",
      },
    ],
    [
      "go test",
      named("p/*_test.go"),
      { stdout: "--- PASS: TestA (0.01s)\nok  \texample.com/p\t0.1s\n=== RUN   TestB\n" },
    ],
    ["cargo-nextest", CARGO, { stderr: "        PASS [   0.004s] (1/9) shelf::a t_1\n" }],
  ])("%s does not show which files are done, so all run again", (_, files, output) => {
    expect(settled(files, output).again).toEqual(files);
  });

  test("Vitest and Jest print a file's own line when it is done", () => {
    const vitest = settled(BUN, { stdout: " ✓ a.test.ts (2 tests) 3ms\n" });
    expect(vitest.again).toEqual(["b.test.ts", "c.test.ts"]);
    const jest = settled(BUN, {
      stderr: "PASS ./a.test.ts\n  ✓ works (1 ms)\n  ✓ stops (1 ms)\n",
    });
    expect(jest.again).toEqual(["b.test.ts", "c.test.ts"]);
  });

  test("a failure from before the stop stays, in a finished and in a cut file", () => {
    const cargo = settled(CARGO, recorded("cargo-stopped-failed"));
    expect(cargo.statuses).toEqual(["passed", "failed", "unfinished"]);
    expect(entry(cargo.state, "tests/b.rs").detail).toBe("Failed: t_2");
    const bun = settled(BUN, {
      stdout: "bun test v1.5.0 (9749a871a)\n",
      stderr:
        "\na.test.ts:\n(pass) one [1.00ms]\n(fail) two [1.00ms]\n\nb.test.ts:\n(pass) one [1.00ms]\n",
    });
    expect(bun.statuses).toEqual(["failed", "unfinished", "unfinished"]);
  });

  test("the entry says that only a part ran, and why", () => {
    const { state } = settled(BUN, recorded("bun-stopped"));
    expect(entry(state, "b.test.ts").rerunReason).toContain(`Not all of its tests ran. ${LIMIT}`);
  });

  test("a report cut while it was written proves nothing", () => {
    const xml = read("bun-parallel-stopped.xml");
    expect(settled(BUN, { xml: xml.slice(0, xml.indexOf('name="c 2"')) }).again).toEqual(BUN);
  });

  test("two files of the reported name are not told apart", () => {
    const files = ["one/tests/a.rs", "two/tests/a.rs"];
    expect(settled(files, recorded("cargo-stopped")).again).toEqual(files);
    expect(settled(["one/tests/a.rs"], recorded("cargo-stopped")).again).toEqual([]);
  });

  test("a crate's unit tests wait for the examples in the same sources", () => {
    expect(settled(["src/lib.rs"], recorded("cargo-stopped")).again).toEqual(["src/lib.rs"]);
  });

  test("Bun run by a test, or a file name a test prints, ends no file", () => {
    expect(settled(["x.test.ts"], recorded("bun-nested-stopped")).again).toEqual(["x.test.ts"]);
    const printed = {
      stdout: "bun test v1.5.0 (9749a871a)\n",
      stderr: "\na.test.ts:\n(pass) one [1.00ms]\nReading b.test.ts:\nc.test.ts:\n",
    };
    expect(settled(BUN, printed).again).toEqual(BUN);
  });
});

describe("a command that ended by itself", () => {
  test("a crash leaves the file it hit without a pass", () => {
    const crash = { status: "failed", exitCode: 139 } as const;
    // The failure in the first file used to explain the crash away.
    const bun = settled(["f.test.ts", "k.test.ts", "c.test.ts"], recorded("bun-crashed"), crash);
    expect(bun.statuses).toEqual(["failed", "unfinished", "unfinished"]);
    // Here no test failed, so the file that was left partway answers for it.
    const cargo = settled(CARGO, recorded("cargo-crashed"), { status: "failed", exitCode: 101 });
    expect(cargo.statuses).toEqual(["passed", "failed", "passed"]);
  });

  test("tests that Playwright never ran are neither a pass nor a skip", () => {
    const { statuses } = settled(
      ["a.spec.ts", "b.spec.ts", "c.spec.ts"],
      {
        xml: `<testsuites><testsuite name="a.spec.ts"><testcase name="fails" classname="a.spec.ts" time="0.1"><failure message="no"></failure></testcase></testsuite>
<testsuite name="b.spec.ts"><testcase name="one" classname="b.spec.ts" time="0.1"></testcase><testcase name="two" classname="b.spec.ts"><skipped></skipped></testcase></testsuite>
<testsuite name="c.spec.ts"><testcase name="one" classname="c.spec.ts" time="0.1"></testcase><testcase name="two" classname="c.spec.ts"><properties><property name="fixme" value=""></property></properties><skipped></skipped></testcase></testsuite></testsuites>`,
      },
      FAILED,
    );
    expect(statuses).toEqual(["failed", "unfinished", "passed"]);
  });

  test("keeps its passes when its totals were printed", () => {
    const totals = " 2 pass\n 1 fail\nRan 3 tests across 2 files. [1.00ms]\n";
    const stderr = `\na.test.ts:\n(pass) one\n(fail) two\n\nb.test.ts:\n(pass) one\n\n${totals}`;
    for (const stdout of [
      "bun test v1.5.0 (9749a871a)\n",
      "bun test v1.5.0 (9749a871a) 2x PARALLEL\n",
      // Without its first line, and beside a second run of Bun.
      "",
      "bun test v1.5.0 (9749a871a)\n".repeat(2),
    ]) {
      const { statuses } = settled(["a.test.ts", "b.test.ts"], { stdout, stderr }, FAILED);
      expect(statuses).toEqual(["failed", "passed"]);
    }
    const playwright = [
      "Running 3 tests using 2 workers",
      "  ✘  1 a.spec.ts:1:1 › one (1ms)",
      "  ✓  2 b.spec.ts:1:1 › one (1ms)",
      "  -  3 b.spec.ts:2:1 › two",
      "  1 failed",
      "    a.spec.ts:1:1 › one",
      "  1 skipped",
      "  1 passed (1.0s)",
      "",
    ].join("\n");
    expect(settled(["a.spec.ts", "b.spec.ts"], { stdout: playwright }, FAILED).statuses).toEqual([
      "failed",
      "passed",
    ]);
    const pytest =
      "a_test.py::one FAILED [ 50%]\nb_test.py::one PASSED [100%]\n==== 1 failed, 1 passed in 0.10s ====\n";
    expect(settled(["a_test.py", "b_test.py"], { stdout: pytest }, FAILED).statuses).toEqual([
      "failed",
      "passed",
    ]);
  });

  test("with exit code 0 its results count as they are", () => {
    const { statuses } = settled(BUN.slice(0, 2), recorded("bun-stopped"), {});
    expect(statuses).toEqual(["passed", "passed"]);
  });
});

describe("files a suite runs in their place", () => {
  const suiteRun = (
    output: Parameters<typeof collected>[0] | ReviewValidationTestReport,
    outcome: Partial<ReviewValidationResult>,
  ) => {
    const scan = scanOf({}, BUN);
    const { state } = checkTestList({ state: handed(listWithSuite(BUN)), scan });
    runAll(
      state,
      scan,
      (command) => (command === "all" ? outcome : {}),
      (command) =>
        command !== "all" ? undefined : "tests" in output ? output : collected(output, outcome),
    );
    return { state, statuses: ["all", ...BUN].map((target) => entry(state, target).status) };
  };

  test("keep only what the stopped suite finished", () => {
    const { state, statuses } = suiteRun(recorded("bun-stopped"), STOPPED);
    expect(statuses).toEqual(["unfinished", "passed", "unfinished", "unfinished"]);
    expect(entry(state, "b.test.ts").detail).toBe(
      "`all` stopped before all tests of this file ran.",
    );
  });

  test("keep a failure from before the stop, beside passes of the same file", () => {
    const { statuses } = suiteRun(
      {
        stdout: "bun test v1.5.0 (9749a871a)\n",
        stderr: "\na.test.ts:\n(pass) one\n(fail) two\n",
      },
      STOPPED,
    );
    expect(statuses).toEqual(["unfinished", "failed", "unfinished", "unfinished"]);
  });

  test("do not replace a suite that left another file partway", () => {
    const found = report({ "a.test.ts": "failed", "z.test.ts": "passed" }, { status: "failed" });
    expect(suiteRun(found, FAILED).statuses[0]).toBe("passed");
    found.tests[1]!.fileComplete = false;
    expect(suiteRun(found, FAILED).statuses[0]).toBe("failed");
  });
});
