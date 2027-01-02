/**
 * Counts read from recorded output (`fixtures/test-output/`): real runs of
 * made-up projects, kept as cargo, unittest and pytest printed them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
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
import {
  isReviewValidationTestCase,
  isReviewValidationTestSummary,
} from "@orkestrator/protocol/review-workflow";
import { createValidationTestCaseScanner } from "./validation-test-cases.js";
import { REVIEW_VALIDATION_TEST_COLLECTOR } from "./validation-test-collector.js";

/** What `go test ./...` prints for a package without tests and one that passed. */
const GO_MIXED = "?   \texample.com/a\t[no test files]\nok  \texample.com/b\t0.1s\n";

const FIXTURES = path.join(import.meta.dir, "fixtures", "test-output");
const STREAMS = ["stdout", "stderr"] as const;
const recorded = (name: string, stream: (typeof STREAMS)[number]) =>
  path.join(FIXTURES, `${name}.${stream}.txt`);

function scan(...outputs: { stream?: number; text: string }[]) {
  const scanner = createValidationTestCaseScanner();
  for (const { stream = 0, text } of outputs) {
    scanner.push(stream, new TextEncoder().encode(text));
  }
  const cases = scanner.finish();
  expect(cases.every(isReviewValidationTestCase)).toBe(true);
  const totals = { passed: 0, failed: 0, skipped: 0 };
  for (const entry of cases) totals[entry.status] += entry.count ?? 1;
  return { cases, totals, ranNone: scanner.ranNone, lowerBound: scanner.lowerBound };
}

function scanRecorded(name: string) {
  return scan(
    ...STREAMS.flatMap((stream, index) =>
      existsSync(recorded(name, stream))
        ? [{ stream: index, text: readFileSync(recorded(name, stream), "utf8") }]
        : [],
    ),
  );
}

describe("recorded output", () => {
  test.each([
    ["cargo-programs", { passed: 46, failed: 0, skipped: 1 }],
    ["cargo-quiet", { passed: 46, failed: 0, skipped: 1 }],
    ["cargo-workspace", { passed: 5, failed: 1, skipped: 1 }],
    ["unittest-passed", { passed: 26, failed: 0, skipped: 1 }],
    ["unittest-failed", { passed: 1, failed: 3, skipped: 2 }],
    ["unittest-verbose", { passed: 1, failed: 3, skipped: 2 }],
    ["pytest-passed", { passed: 26, failed: 0, skipped: 1 }],
    ["pytest-quiet", { passed: 27, failed: 3, skipped: 3 }],
  ])("%s", (name, totals) => {
    const result = scanRecorded(name);
    expect(result.totals).toEqual(totals);
    expect(result.lowerBound).toBe(false);
  });

  test.each(["cargo-filter-none", "unittest-none", "pytest-none"])("%s ran no tests", (name) => {
    const result = scanRecorded(name);
    expect(result.cases).toEqual([]);
    expect(result.ranNone).toBe(true);
  });

  test("equal names in several Rust programs stay apart, each under its own file", () => {
    const { cases } = scanRecorded("cargo-programs");
    const files = new Map<string | null, number>();
    for (const entry of cases) files.set(entry.file, (files.get(entry.file) ?? 0) + 1);
    expect(Object.fromEntries(files)).toEqual({
      "src/lib.rs": 19,
      "tests/borrow.rs": 15,
      "tests/returns.rs": 13,
    });
  });

  test("workspace crates that share a source path are told apart by crate", () => {
    const { cases } = scanRecorded("cargo-workspace");
    expect(cases.filter((entry) => entry.name === "adds").map((entry) => entry.groups)).toEqual([
      ["alpha", "tests"],
      ["beta", "tests"],
    ]);
  });

  test("a stopped unittest run shows which classes were done, by the next one starting", () => {
    const shown = (name: string) =>
      scanRecorded(name).cases.map((entry) =>
        [entry.file?.split(".").at(-1), entry.name, entry.fileComplete, entry.nextFile].join(" "),
      );
    expect(shown("unittest-stopped")).toEqual([
      "Ta test_1 true tests.test_b.Tb",
      "Ta test_2 true tests.test_b.Tb",
      "Ta test_3 true tests.test_b.Tb",
      "Tb test_1 false ",
      "Tb test_2 false ",
      "Tb test_3 false ",
    ]);
    // A warning behind a test's name puts its verdict on a line of its own.
    expect(shown("unittest-loud-stopped")).toEqual([
      "Loud test_1 true tests.test_slow.Slow",
      "Loud test_2 true tests.test_slow.Slow",
      "Loud test_3 true tests.test_slow.Slow",
    ]);
    // `test_2` of Outer runs Tc, whose first verdict stands behind its name.
    expect(shown("unittest-nested-stopped")).toEqual([
      "Outer test_1 false ",
      "Tc test_2 true tests.test_slow.Slow",
      "Tc test_3 true tests.test_slow.Slow",
    ]);
  });

  test("a unittest class that did not run as it should is not done", () => {
    const shown = (...lines: string[]) =>
      scan({ stream: 1, text: lines.join("\n") }).cases.map(
        ({ name, status, fileComplete }) => `${name} ${status} ${fileComplete}`,
      );
    const next = "test_1 (m.B.test_1) ... ok";
    expect(shown("test_1 (m.A.test_1) ... ok", next)).toEqual([
      "test_1 passed true",
      "test_1 passed false",
    ]);
    // Its own verdict is another one, or cannot be told from what it printed.
    expect(shown("test_1 (m.A.test_1) ... ok", "test_2 (m.A.test_2) ... made up", next)[0]).toBe(
      "test_1 passed false",
    );
    expect(
      shown(
        "test_1 (m.A.test_1) ... ok",
        "tearDownClass (m.A) ... ERROR",
        "test_1 (m.B.test_1) ... ok",
      )[0],
    ).toBe("test_1 passed false");
    // The last test before the totals, which printed something too.
    expect(
      shown(
        "test_1 (m.A.test_1) ... made up",
        "ok",
        "",
        "-".repeat(70),
        "Ran 1 test in 0.0s",
        "",
        "OK",
      ),
    ).toEqual(["test_1 passed true"]);
  });

  test("unittest: the first verdict of a run counts, whatever it is", () => {
    const shown = (...lines: string[]) =>
      scan({ stream: 1, text: lines.join("\n") }).cases.map(({ name, status }) => [name, status]);
    const stopped = "test_2 (m.A.test_2) ... ";
    expect(shown("test_1 (m.A.test_1) ... skipped 'later'", stopped)).toEqual([
      ["test_1", "skipped"],
    ]);
    expect(shown("test_1 (m.A.test_1) ... FAIL", stopped)).toEqual([["test_1", "failed"]]);
    expect(shown("test_1 (m.A.test_1) ... ok")).toEqual([["test_1", "passed"]]);
  });

  test("unittest: the reason of a skip is no run inside the test", () => {
    const next = "test_1 (m.B.test_1) ... ok";
    for (const reason of ["requires numpy (1.20)", "see helper (m.A.helper) ... later"]) {
      const line = `test_1 (m.A.test_1) ... skipped '${reason}'`;
      for (const before of [[], ["test_0 (m.A.test_0) ... ok"]]) {
        const { cases } = scan({ stream: 1, text: [...before, line, next].join("\n") });
        expect(cases.find((one) => one.file === "m.A" && one.name === "test_1")).toMatchObject({
          status: "skipped",
          fileComplete: true,
          nextFile: "m.B",
        });
      }
    }
  });

  test("unittest: a class or module that skipped itself is named, and hides no test that ran", () => {
    // As Python 3.14 prints it: `Ran` leaves these skips out.
    const { cases, totals } = scan({
      stream: 1,
      text: [
        "setUpModule (test_top) ... skipped 'no db'",
        "setUpClass (tests.test_live.Live) ... skipped 'needs server (1.2) ...'",
        "test_one (tests.test_b.B.test_one) ... a line of its own",
        "and its verdict is lost",
        "tearDownClass (tests.test_b.B) ... skipped 'later'",
        "",
        "-".repeat(70),
        "Ran 1 test in 0.000s",
        "",
        "OK (skipped=3)",
      ].join("\n"),
    });
    expect(totals).toEqual({ passed: 1, failed: 0, skipped: 3 });
    expect(cases.map(({ file, name, status }) => [file, name, status])).toEqual([
      ["test_top", "setUpModule", "skipped"],
      ["tests.test_live.Live", "setUpClass", "skipped"],
      [null, "1 test", "passed"],
      [null, "1 test", "skipped"],
    ]);
  });

  test("pytest: only the next test of a process shows that one was cleaned up after", () => {
    const open = (...lines: string[]) =>
      scan({ text: ["=== test session starts ===", ...lines, ""].join("\n") })
        .cases.filter((one) => one.cleanupOpen)
        .map((one) => one.name);
    const passed = (index: number) => `tests/test_a.py::test_${index} PASSED   [ 10%]`;
    expect(open("collected 3 items", passed(1), passed(2))).toEqual(["test_2"]);
    const worker = (name: string, index: number) =>
      `[${name}] [ 10%] PASSED tests/test_a.py::test_${index}`;
    const workers = [worker("gw0", 1), worker("gw1", 2), worker("gw0", 3)];
    expect(open("2 workers [9 items]", ...workers)).toEqual(["test_2", "test_3"]);
    // Its totals come after the last clean-up, unless it was interrupted there.
    const totals = "=== 2 passed in 0.01s ===";
    expect(open("collected 2 items", passed(1), passed(2), totals)).toEqual([]);
    const interrupted = ["!!!!!! KeyboardInterrupt !!!!!!", totals];
    expect(open("collected 2 items", passed(1), passed(2), ...interrupted)).toEqual(["test_2"]);
  });

  test("unittest keeps the exception, not the source lines around it", () => {
    const { cases } = scanRecorded("unittest-failed");
    expect(cases.find((entry) => entry.name === "test_late")?.message).toBe(
      "AssertionError: 1 != 2 : made-up failure",
    );
  });
});

describe("totals", () => {
  const cargo = (passed: number, failed = 0, ignored = 0) =>
    `running ${passed + failed + ignored} tests\n\ntest result: ${failed ? "FAILED" : "ok"}. ${passed} passed; ${failed} failed; ${ignored} ignored; 0 measured; 0 filtered out; finished in 0.00s\n`;

  test("several runners in one command add up", () => {
    const { totals } = scan(
      { text: `${cargo(3)}\n${cargo(4, 0, 1)}\n` },
      { text: "......\n5 passed, 1 skipped in 0.10s\n" },
      { stream: 1, text: "..\n----\nRan 2 tests in 0.001s\n\nOK\n" },
    );
    expect(totals).toEqual({ passed: 14, failed: 0, skipped: 2 });
  });

  test("Rust output shown for a test that passed is no failure", () => {
    const shown = [
      "successes:",
      "",
      "---- tests::prints stdout ----",
      "hello",
      "",
      "successes:",
      "    tests::prints",
      "",
    ];
    const passed = "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out";
    for (const progress of ["test tests::prints ... ok", "."]) {
      const { totals, cases } = scan({
        text: ["running 1 test", progress, "", ...shown, passed, ""].join("\n"),
      });
      expect(totals).toEqual({ passed: 1, failed: 0, skipped: 0 });
      expect(cases.filter((entry) => entry.status === "failed")).toEqual([]);
    }
    const { totals, cases } = scan({
      text: [
        "running 2 tests",
        "test tests::breaks ... FAILED",
        "test tests::prints ... ok",
        "",
        ...shown,
        "failures:",
        "",
        "---- tests::breaks stdout ----",
        "thread 'tests::breaks' panicked at src/lib.rs:9:9:",
        "",
        "failures:",
        "    tests::breaks",
        "",
        "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out",
        "",
      ].join("\n"),
    });
    expect(totals).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(cases.find((entry) => entry.status === "failed")?.name).toBe("breaks");
  });

  test("a failing should_panic test is one failure under its own name", () => {
    const { totals, cases } = scan({
      text: [
        "running 1 test",
        "test tests::must_panic - should panic ... FAILED",
        "",
        "failures:",
        "",
        "---- tests::must_panic stdout ----",
        "note: test did not panic as expected",
        "",
        "failures:",
        "    tests::must_panic",
        "",
        "test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out",
        "",
      ].join("\n"),
    });
    expect(totals).toEqual({ passed: 0, failed: 1, skipped: 0 });
    expect(cases.map((entry) => entry.name)).toEqual(["must_panic"]);
  });

  test("a Rust program that crashed leaves a lower bound", () => {
    const { totals, lowerBound } = scan({
      text: `${cargo(3)}\nrunning 9 tests\ntest tests::one ... ok\n`,
    });
    expect(totals.passed).toBe(4);
    expect(lowerBound).toBe(true);
  });

  test("the same Rust program run twice by one command is counted once", () => {
    const header = "     Running unittests src/lib.rs (target/debug/deps/demo-0123456789abcdef)\n";
    const program = `${header}\nrunning 1 test\ntest tests::one ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n`;
    expect(scan({ text: program + program }).totals.passed).toBe(1);
  });

  test("cargo-nextest, whose skipped count includes filtered tests", () => {
    const { totals, ranNone } = scan({
      stream: 1,
      text: [
        "    Starting 2 tests across 1 binary (40 tests skipped)",
        "        PASS [   0.004s] (1/2) demo tests::works",
        "        FAIL [   0.005s] (2/2) demo tests::breaks",
        "     Summary [   0.006s] 2 tests run: 1 passed, 1 failed, 40 skipped",
        "        FAIL [   0.005s] (2/2) demo tests::breaks",
      ].join("\n"),
    });
    expect(totals).toEqual({ passed: 1, failed: 1, skipped: 0 });
    expect(ranNone).toBe(false);
  });

  test("Bun with only its failures listed", () => {
    const { totals, cases } = scan({
      stream: 1,
      text: "src/a.test.ts:\n(fail) breaks [1.00ms]\n\n 40 pass\n 2 skip\n 1 fail\n 90 expect() calls\nRan 43 tests across 5 files. [1.00s]\n",
    });
    expect(totals).toEqual({ passed: 40, failed: 1, skipped: 2 });
    expect(cases[0]?.name).toBe("breaks");
  });

  test("Jest, Vitest and Playwright totals without a list", () => {
    expect(
      scan({
        text: "PASS src/a.test.js\nTests:       1 failed, 2 skipped, 40 passed, 43 total\n",
      }).totals,
    ).toEqual({ passed: 40, failed: 1, skipped: 2 });
    expect(
      scan({
        text: " ✓ src/b.test.ts (2 tests) 3ms\n Test Files  2 passed (2)\n      Tests  5 passed | 1 skipped (6)\n",
      }).totals,
    ).toEqual({ passed: 5, failed: 0, skipped: 1 });
    expect(
      scan({
        text: "Running 6 tests using 2 workers\n····\n  1 flaky\n    e2e/a.spec.ts:3:5 › loads\n  1 skipped\n  4 passed (2.1s)\n",
      }).totals,
    ).toEqual({ passed: 5, failed: 0, skipped: 1 });
  });

  test("Go without -v names only failures, so its count is a lower bound", () => {
    const failed = scan({ text: "--- FAIL: TestA (0.01s)\nFAIL\nFAIL\texample.com/a\t0.1s\n" });
    expect(failed.totals.failed).toBe(1);
    expect(failed.lowerBound).toBe(true);
    const passed = scan({ text: "ok  \texample.com/a\t0.1s\n" });
    expect(passed.cases).toEqual([]);
    expect(passed.ranNone).toBe(false);
    // One package has no tests; how many the other ran is still not known.
    const mixed = scan({ text: GO_MIXED });
    expect(mixed.cases).toEqual([]);
    expect(mixed.lowerBound).toBe(true);
  });

  test("a pytest failure in teardown is one failed test", () => {
    const { totals } = scan({
      text: [
        "============ test session starts ============",
        "___________ ERROR at teardown of test_a ___________",
        "ERROR tests/test_x.py::test_a - RuntimeError: made up",
        "=========== 2 passed, 1 error in 0.10s ===========",
      ].join("\n"),
    });
    expect(totals).toEqual({ passed: 1, failed: 1, skipped: 0 });
  });
});

describe("the detached collector", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** Runs the collector as the validation worker does: from its source alone. */
  function collect(name: string | null, text = "All good.\n") {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "validation-programs-")));
    roots.push(root);
    const reportDir = path.join(root, "reports");
    mkdirSync(reportDir);
    const streams = STREAMS.map((stream) => {
      const file = path.join(root, `${stream}.log`);
      if (name && existsSync(recorded(name, stream))) copyFileSync(recorded(name, stream), file);
      else writeFileSync(file, name || stream === "stderr" ? "" : text);
      return file;
    });
    const options = {
      streams,
      maxStreamBytes: 1024 * 1024,
      reportDir,
      cwd: root,
      root,
      file: path.join(root, "tests.json"),
      temp: path.join(root, "tests.json.tmp"),
    };
    const child = spawnSync(
      process.execPath,
      ["--no-env-file", "-e", REVIEW_VALIDATION_TEST_COLLECTOR, JSON.stringify(options)],
      { encoding: "utf8", timeout: 20_000 },
    );
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    return child.stdout ? JSON.parse(child.stdout) : null;
  }

  test("counts, says when no tests ran, and stays silent when it cannot tell", () => {
    const counted = collect("cargo-programs");
    expect(isReviewValidationTestSummary(counted)).toBe(true);
    expect(counted).toMatchObject({ passed: 46, failed: 0, skipped: 1, source: "output" });
    expect(collect("pytest-none")).toEqual({
      passed: 0,
      failed: 0,
      skipped: 0,
      source: "output",
    });
    expect(collect(null)).toBeNull();
    // Stopped in its second file, so only the first is known to be done.
    expect(collect("bun-stopped")).toMatchObject({ passed: 6, failed: 0 });
    const { tests } = JSON.parse(readFileSync(path.join(roots.at(-1)!, "tests.json"), "utf8"));
    expect(tests.every(isReviewValidationTestCase)).toBe(true);
    expect(tests.map((entry: { fileComplete?: boolean }) => entry.fileComplete)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
    ]);
    expect(tests.map((entry: { nextFile?: string }) => entry.nextFile)).toEqual([
      "b.test.ts",
      "b.test.ts",
      "b.test.ts",
      undefined,
      undefined,
      undefined,
    ]);
    expect(collect(null, GO_MIXED)).toBeNull();
  });
});
