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
 * | Bun, one file after another | passed | the next listed file, its totals |
 * | Bun, `--parallel` | passed; failed with a JUnit report | its report, its totals |
 * | cargo test | passed | the totals of the file's program |
 * | Playwright | passed, also with a JUnit report | its report, its totals |
 * | pytest `-v` | passed (written by hand, not recorded) | its totals, unless it stopped early |
 * | Vitest | passed with `verbose` or projects (by hand) | the file's own line, its totals |
 * | Jest | passed with projects only (by hand) | the file's own line, its totals |
 * | unittest | no: it names a class and no file | a class of a later listed file, with all of its own list |
 * | Go, cargo-nextest | no: they name no file, so all run again | nothing |
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ChangeTestItem } from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import { checkTestList } from "./checker.js";
import {
  collected,
  read,
  recorded,
  removeCollected,
  type Output,
} from "./recorded-output-test-support.js";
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

afterEach(removeCollected);

const LIMIT = "Validation command was interrupted (exit 130); inspect captured output";
const STOPPED: Partial<ReviewValidationResult> = {
  status: "incomplete",
  exitCode: null,
  limitation: LIMIT,
};
const FAILED: Partial<ReviewValidationResult> = { status: "failed", exitCode: 1 };

/** Runs these files in one command that ended so, and answers their status by file. */
function settled(
  files: string[],
  output: Output,
  outcome: Partial<ReviewValidationResult> = STOPPED,
  /** How the scan found that the project runs its test files. */
  command?: string,
  /** The tests each file holds, for a runner that is asked. */
  tests?: Record<string, string[]>,
) {
  const scan = scanOf({}, files);
  if (command)
    for (const file of scan.files)
      file.run = { command, cwd: ".", args: [file.file], byDefault: true };
  const { state } = checkTestList({ state: handed(list(files, { checks: [] })), scan });
  runAll(
    state,
    scan,
    () => outcome,
    () => collected(output, outcome),
    tests &&
      ((asked) => {
        const names = files.flatMap((file) => (asked.endsWith(` ${file}`) ? tests[file]! : []));
        const lines = names.map((name) => `orkestrator-test ${name}\n`);
        const stdout = `${lines.join("")}orkestrator-tests ${names.length} 0\n`;
        return { exitCode: 0, stdout, file: null };
      }),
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
const UNITTEST = named("tests/test_*.py");
/** What Playwright's report says of each file besides its name. */
const SUITE = 'timestamp="2026-12-31T21:09:59.384Z" hostname=""';

describe("a command stopped in the middle of its second file", () => {
  test.each<[string, string[], Output, ChangeTestItem["status"][]]>([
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

  test("unittest: a class belongs to its file, and a later file's class shows that one is done", () => {
    const three = (name: string) => [1, 2, 3].map((index) => `tests.test_${name}.test_${index}`);
    const run = (name: string, files = UNITTEST, first = three("a.Ta")) =>
      settled(files, recorded(name), STOPPED, "python3 -m unittest {files}", {
        [files[0]!]: first,
      }).statuses;
    expect(run("unittest-stopped")).toEqual(["passed", "unfinished", "unfinished"]);
    // It holds a class of the later file and one behind that, so it was not done.
    const more = [...three("a.Ta"), ...three("b.Tb"), "tests.test_a.Z.test_1"];
    expect(run("unittest-stopped", UNITTEST, more)).toEqual(UNITTEST.map(() => "unfinished"));
    // Only a class that another one follows is done, whatever its tests say.
    expect(run("unittest-stopped", UNITTEST, more.slice(0, 6))[0]).toBe("unfinished");
    // What a test prints stands between its name and its verdict.
    const loud = ["tests/test_loud.py", "tests/test_slow.py"];
    expect(run("unittest-loud-stopped", loud, three("loud.Loud"))).toEqual([
      "passed",
      "unfinished",
    ]);
    // The classes of a run inside a test end no file.
    const nested = ["tests/test_outer.py", "tests/test_c.py", "tests/test_slow.py"];
    expect(run("unittest-nested-stopped", nested, three("outer.Outer"))).not.toContain("passed");
  });

  test.each([
    ["Bun --parallel", BUN, recorded("bun-parallel-stopped")],
    ["Playwright", PLAYWRIGHT, recorded("playwright-stopped")],
    ["Playwright at its own limit", PLAYWRIGHT, recorded("playwright-limit")],
    ["unittest in a command of the project's own", UNITTEST, recorded("unittest-stopped")],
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
    const result = settled(files, output);
    expect(result.again).toEqual(files);
    expect(result.statuses).toEqual(files.map(() => "unfinished"));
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
    // Between two suites: the last tag closes one, but not the report.
    const end = xml.indexOf("</testsuite>") + "</testsuite>".length;
    expect(settled(BUN, { xml: xml.slice(0, end) }).again).toEqual(BUN);
    // The same suite as a whole report, and with an outer suite left open.
    const suite = xml.slice(xml.indexOf("<testsuite "), end);
    expect(settled(["a.test.ts"], { xml: suite }).statuses).toEqual(["passed"]);
    expect(settled(["a.test.ts"], { xml: `<testsuite name="all">${suite}` }).again).toEqual([
      "a.test.ts",
    ]);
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

  test("Bun's files are judged the same in whatever order its two streams arrive", () => {
    const orders = (name: string): Output[] => {
      const { stdout, stderr } = recorded(name);
      const [first, ...rest] = stdout!.split(/(?<=\n)/);
      const inner = stderr!.indexOf("(pass) c 2");
      return [
        { stdout, stderr },
        {
          chunks: [
            [1, stderr!],
            [0, stdout!],
          ],
        },
        // The second banner only after the first test of the run it announces.
        {
          chunks: [
            [0, first!],
            [1, stderr!.slice(0, inner)],
            [0, rest.join("")],
            [1, inner < 0 ? stderr!.slice(-1) : stderr!.slice(inner)],
          ],
        },
        {
          chunks: [
            [0, first!],
            [1, stderr!.slice(0, inner)],
            [0, rest.join("")],
          ],
        },
      ];
    };
    for (const output of orders("bun-stopped")) {
      expect(settled(BUN, output).statuses).toEqual(["passed", "unfinished", "unfinished"]);
    }
    for (const output of orders("bun-nested-stopped")) {
      expect(settled(["x.test.ts"], output).statuses).toEqual(["unfinished"]);
    }
  });

  test("a run a Bun test started ends no file when only its headers show", () => {
    const stdout = "bun test v1.5.0 (9749a871a)\n";
    const stderr = "\na.test.ts:\n(pass) a 1\n\nx.test.ts:\n(pass) x 1\n\nc.test.ts:\n(pass) c 1\n";
    const files = ["a.test.ts", "x.test.ts"];
    expect(settled(files, { stdout, stderr }).statuses).toEqual(["passed", "unfinished"]);
    // Nor when its file has the name of a listed one in another folder.
    const listed = ["p/x.test.ts", "q/c.test.ts"];
    const other = stderr.replace("x.test.ts:", "p/x.test.ts:");
    expect(settled(listed, { stdout, stderr: other }).again).toEqual(listed);
    // Nor when it ended, and then the command was stopped.
    const ended = `${stderr}\n 1 pass\n 0 fail\nRan 1 test across 1 file. [1.00ms]\n(pass) x 2\n`;
    expect(settled(["x.test.ts"], { stdout, stderr: ended }).again).toEqual(["x.test.ts"]);
  });

  test("a file Bun runs again is done when that run is", () => {
    const stdout = "bun test v1.5.0 (9749a871a)\n";
    const stderr =
      "\na.test.ts:\n(pass) one\n(pass) two\n\nb.test.ts:\n(pass) one\n\na.test.ts:\n(pass) one\n";
    expect(settled(BUN, { stdout, stderr }).statuses).toEqual([
      "unfinished",
      "passed",
      "unfinished",
    ]);
  });

  test("pytest's totals after an early stop prove nothing", () => {
    const files = named("tests/test_*.py");
    const run = (lines: string[]) => ({
      stdout: ["====== test session starts ======", ...lines, ""].join("\n"),
    });
    const interrupted = run([
      "collected 3 items",
      "",
      "tests/test_a.py::test_1 PASSED                     [ 33%]",
      "",
      "!!!!!!!!!!!!!!! KeyboardInterrupt !!!!!!!!!!!!!!!!",
      "/work/tests/test_a.py:5: KeyboardInterrupt",
      "=============== 1 passed in 0.10s ================",
    ]);
    for (const outcome of [STOPPED, { status: "failed", exitCode: 2 } as const]) {
      const result = settled(["tests/test_a.py"], interrupted, outcome);
      expect(result.statuses).not.toEqual(["passed"]);
    }
    expect(settled(["tests/test_a.py"], interrupted).again).toEqual(["tests/test_a.py"]);
    const failing = [
      "collected 9 items",
      "tests/test_b.py::test_1 PASSED                     [ 11%]",
      "tests/test_a.py::test_1 FAILED                     [ 22%]",
      "FAILED tests/test_a.py::test_1 - assert 1 == 2",
    ];
    const totals = "========== 1 failed, 1 passed in 0.10s ==========";
    const banner = "!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!";
    // By the line it prints, and by the count alone.
    for (const lines of [
      [...failing, banner, totals],
      [...failing, totals],
      [...failing.slice(1), banner, totals],
      ["4 workers [9 items]", ...failing.slice(1), totals],
    ]) {
      expect(settled(files, run(lines), FAILED).statuses).toEqual([
        "failed",
        "unfinished",
        "unfinished",
      ]);
    }
    // Every test accounted for, with some left out by a filter or a skipped module.
    const whole = run([
      "collected 4 items / 2 deselected / 1 skipped / 2 selected",
      ...failing.slice(1),
      "===== 1 failed, 1 passed, 1 skipped, 2 deselected in 0.10s =====",
    ]);
    expect(settled(files.slice(0, 2), whole, FAILED).statuses).toEqual(["failed", "passed"]);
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

  test("a file that ran Bun itself is not done when that run is", () => {
    const { stdout, stderr } = recorded("bun-nested-stopped");
    const failure = "\nf.test.ts:\n(fail) f 1 [1.00ms]\n";
    const files = ["f.test.ts", "x.test.ts"];
    const crash = { status: "failed", exitCode: 139 } as const;
    const before = { stdout, stderr: failure + stderr };
    expect(settled(files, before, crash).statuses).toEqual(["failed", "unfinished"]);
    // The inner run printed no file, so its totals look like those of `x`.
    const quiet = `${failure}\nx.test.ts:\n(pass) x 1\n 9 pass\nRan 9 tests across 2 files. [1.00ms]\n(pass) x 2\n`;
    expect(settled(files, { stdout, stderr: quiet }, crash).statuses).toEqual([
      "failed",
      "unfinished",
    ]);
    // Its own totals follow, so it was done.
    const totals = "\n 2 pass\n 1 fail\nRan 3 tests across 2 files. [1.00ms]\n";
    for (const output of [before.stderr, quiet]) {
      expect(settled(files, { stdout, stderr: output + totals }, FAILED).statuses).toEqual([
        "failed",
        "passed",
      ]);
    }
  });

  test("tests that Playwright never ran are neither a pass nor a skip", () => {
    const { statuses } = settled(
      ["a.spec.ts", "b.spec.ts", "c.spec.ts"],
      {
        xml: `<testsuites id="" name=""><testsuite name="a.spec.ts" ${SUITE}><testcase name="fails" classname="a.spec.ts" time="0.1"><failure message="no"></failure></testcase></testsuite>
<testsuite name="b.spec.ts" ${SUITE}><testcase name="one" classname="b.spec.ts" time="0.1"></testcase><testcase name="two" classname="b.spec.ts"><skipped></skipped></testcase></testsuite>
<testsuite name="c.spec.ts" ${SUITE}><testcase name="one" classname="c.spec.ts" time="0.1"></testcase><testcase name="two" classname="c.spec.ts"><properties><property name="fixme" value=""></property></properties><skipped></skipped></testcase></testsuite></testsuites>`,
      },
      FAILED,
    );
    expect(statuses).toEqual(["failed", "unfinished", "passed"]);
  });

  test("a skip that another runner reports without a time is an ordinary skip", () => {
    const suites = (skipped: string) =>
      `<testsuites><testsuite name="a.test.ts"><testcase name="one" classname="a.test.ts"/><testcase name="two" classname="a.test.ts">${skipped}</testcase></testsuite><testsuite name="b.test.ts"><testcase name="one" classname="b.test.ts"><failure message="no"/></testcase></testsuite></testsuites>`;
    for (const skipped of ['<skipped message="disabled"/>', "<skipped/>"]) {
      const { statuses } = settled(BUN.slice(0, 2), { xml: suites(skipped) }, FAILED);
      expect(statuses).toEqual(["passed", "failed"]);
    }
  });

  test("a file stays partway when the row that says so is one too many to keep", () => {
    const suite = (file: string, cases: string) =>
      `<testsuite name="${file}" ${SUITE}>${cases}</testsuite>`;
    const one = (file: string, name: string, inner = "", time = ' time="0.1"') =>
      `<testcase name="${name}" classname="${file}"${time}>${inner}</testcase>`;
    const many = Array.from({ length: 20_000 }, (_, index) => one("c.spec.ts", `c ${index}`));
    const xml = `<testsuites id="" name="">${[
      suite("a.spec.ts", one("a.spec.ts", "a 1", '<failure message="no"></failure>')),
      suite("b.spec.ts", one("b.spec.ts", "b 1")),
      suite("c.spec.ts", many.join("")),
      suite("b.spec.ts", one("b.spec.ts", "b 2", "<skipped></skipped>", "")),
    ].join("")}</testsuites>`;
    const found = collected({ xml }, FAILED);
    expect(found.tests.filter((entry) => entry.file === "b.spec.ts")).toMatchObject([
      { name: "b 1", fileComplete: false },
    ]);
    expect(settled(PLAYWRIGHT, { xml }, FAILED).statuses).toEqual([
      "failed",
      "unfinished",
      "passed",
    ]);
  });

  test("a failure in a serial group takes no pass from another Playwright file", () => {
    const { stdout } = recorded("playwright-serial");
    for (const output of [{ stdout }, { xml: read("playwright-serial.xml") }]) {
      expect(settled(PLAYWRIGHT, output, FAILED).statuses).toEqual(["failed", "passed", "passed"]);
    }
    // One more never ran and is not listed, as after `-x`: it may be any file's.
    const stopped = stdout!
      .replace("Running 5 tests", "Running 6 tests")
      .replace("1 did not run", "2 did not run");
    expect(settled(PLAYWRIGHT, { stdout: stopped }, FAILED).statuses).toEqual([
      "failed",
      "unfinished",
      "unfinished",
    ]);
    // Listed, but in a file without a failure and more than were skipped on purpose.
    const elsewhere = stdout!
      .replace("  1 skipped\n", "")
      .replace("1 did not run", "2 did not run");
    expect(settled(PLAYWRIGHT, { stdout: elsewhere }, FAILED).statuses).toEqual([
      "failed",
      "unfinished",
      "passed",
    ]);
  });

  test("a failure from before Playwright's own limit stays, beside the test it cut off", () => {
    const failed = recorded("playwright-limit")
      .stdout!.replace("✓   4", "✘   4")
      .replace("  6 did not run\n  6 passed", "  1 failed\n  6 did not run\n  5 passed");
    const { state, statuses } = settled(PLAYWRIGHT, { stdout: failed }, FAILED);
    expect(statuses).toEqual(["unfinished", "failed", "unfinished"]);
    expect(entry(state, "b.spec.ts").detail).toBe("Failed: b 1");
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
    output: Output | ReviewValidationTestReport,
    outcome: Partial<ReviewValidationResult>,
    files = BUN,
  ) => {
    const scan = scanOf({}, files);
    const { state } = checkTestList({ state: handed(listWithSuite(files)), scan });
    runAll(
      state,
      scan,
      (command) => (command === "all" ? outcome : {}),
      (command) =>
        command !== "all" ? undefined : "tests" in output ? output : collected(output, outcome),
    );
    return { state, statuses: ["all", ...files].map((target) => entry(state, target).status) };
  };

  test("keep only what the stopped suite finished", () => {
    const { state, statuses } = suiteRun(recorded("bun-stopped"), STOPPED);
    expect(statuses).toEqual(["unfinished", "passed", "unfinished", "unfinished"]);
    expect(entry(state, "b.test.ts").detail).toBe(
      "`all` stopped before all tests of this file ran.",
    );
  });

  test("are found by a shorter name when the next file is in the same folder", () => {
    const run = (files: string[]) => suiteRun(recorded("bun-stopped"), STOPPED, files).statuses;
    expect(run(named("packages/x/*.test.ts"))).toEqual([
      "unfinished",
      "passed",
      "unfinished",
      "unfinished",
    ]);
    // Two files the name fits, and one whose folder nothing shows.
    const two = [...named("packages/x/*.test.ts"), "packages/y/a.test.ts"];
    expect(run(two).slice(1)).toEqual(two.map(() => "unfinished"));
    expect(run(["packages/x/a.test.ts", "packages/y/b.test.ts"]).slice(1)).toEqual([
      "unfinished",
      "unfinished",
    ]);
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
