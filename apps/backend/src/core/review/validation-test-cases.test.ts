import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isReviewValidationTestCase } from "@orkestrator/protocol/review-workflow";
import { readValidationArtifact, withValidationArtifact } from "./validation-artifact-read.js";
import {
  collectValidationTests,
  createValidationTestCaseScanner,
  parseJUnitXml,
  validationReportStamp,
} from "./validation-test-cases.js";

function scan(output: string, stream = 1) {
  const scanner = createValidationTestCaseScanner();
  scanner.push(stream, new TextEncoder().encode(output));
  return scanner.finish();
}

const brief = (cases: ReturnType<typeof scan>) =>
  cases.map((c) => [c.file, [...c.groups, c.name].join(" / "), c.status]);

describe("console output", () => {
  test("Bun: file headers, nested names, durations and the failure's error", () => {
    const cases = scan(
      [
        "bun test v1.5.0 (9749a871a) 2x PARALLEL",
        "",
        "src/a.test.ts:",
        "(pass) Outer > Inner > passes [0.02ms]",
        "error: expect(received).toBe(expected)",
        "",
        "Expected: 2",
        "Received: 1",
        "",
        "(fail) Outer > Inner > fails [0.23ms]",
        "(skip) Outer > skipped",
        "(todo) Outer > later",
        "",
        "src/b.test.ts:",
        "(pass) top [1.50ms]",
        "",
        " 2 pass",
        "Ran 5 tests across 2 files. [22.00ms]",
      ].join("\n"),
    );
    expect(brief(cases)).toEqual([
      ["src/a.test.ts", "Outer / Inner / passes", "passed"],
      ["src/a.test.ts", "Outer / Inner / fails", "failed"],
      ["src/a.test.ts", "Outer / skipped", "skipped"],
      ["src/a.test.ts", "Outer / later", "skipped"],
      ["src/b.test.ts", "top", "passed"],
    ]);
    expect(cases[1]!.message).toBe(
      "error: expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1",
    );
    expect(cases[4]!.durationMs).toBe(2);
    expect(cases.every(isReviewValidationTestCase)).toBe(true);
  });

  test("lines split across chunks, ANSI colour and Turbo prefixes", () => {
    const scanner = createValidationTestCaseScanner();
    const encode = (text: string) => new TextEncoder().encode(text);
    scanner.push(0, encode("web:test: src/x.test.tsx:\r\nweb:test: \u001b[32m(pa"));
    scanner.push(0, encode("ss)\u001b[0m renders [3.00ms]\r"));
    scanner.push(0, encode("\n"));
    expect(brief(scanner.finish())).toEqual([["web/src/x.test.tsx", "renders", "passed"]]);
  });

  test("Vitest: file totals, failures listed under the file, and verbose lines", () => {
    const cases = scan(
      [
        " ✓ src/b.test.ts (2 tests) 3ms",
        " ❯ src/a.test.ts (3 tests | 1 failed | 1 skipped) 5ms",
        "   × D > fails 2ms",
        " ✓ src/c.test.ts > Group > works 1ms",
        " FAIL  src/a.test.ts > D > fails",
      ].join("\n"),
      0,
    );
    expect(brief(cases)).toEqual([
      ["src/b.test.ts", "2 tests", "passed"],
      ["src/a.test.ts", "1 test", "passed"],
      ["src/a.test.ts", "1 test", "skipped"],
      ["src/a.test.ts", "D / fails", "failed"],
      ["src/c.test.ts", "Group / works", "passed"],
    ]);
    expect(cases[0]!.count).toBe(2);
  });

  test("Jest: verbose nesting by indent and failure details", () => {
    const cases = scan(
      [
        "PASS src/sum.test.js",
        "  Math",
        "    ✓ adds (3 ms)",
        "    ○ skipped later",
        "FAIL src/bad.test.js (1.2 s)",
        "  Bad",
        "    ✕ breaks (5 ms)",
        "",
        "  ● Bad › breaks",
        "",
        "    expect(received).toBe(expected)",
      ].join("\n"),
    );
    expect(brief(cases)).toEqual([
      ["src/sum.test.js", "Math / adds", "passed"],
      ["src/sum.test.js", "Math / later", "skipped"],
      ["src/bad.test.js", "Bad / breaks", "failed"],
    ]);
  });

  test("Playwright list reporter with projects and retries", () => {
    const cases = scan(
      [
        "Running 3 tests using 2 workers",
        "  ✓  1 [chromium] › e2e/a.spec.ts:3:5 › Dashboard › loads (1.2s)",
        "  ✘  2 [chromium] › e2e/a.spec.ts:9:5 › Dashboard › saves (30.0s)",
        "  ✘  3 [chromium] › e2e/a.spec.ts:9:5 › Dashboard › saves (retry #1) (30.0s)",
        "  -  4 e2e/b.spec.ts:2:1 › skipped one",
      ].join("\n"),
      0,
    );
    expect(brief(cases)).toEqual([
      ["e2e/a.spec.ts", "chromium / Dashboard / loads", "passed"],
      ["e2e/a.spec.ts", "chromium / Dashboard / saves", "failed"],
      ["e2e/b.spec.ts", "skipped one", "skipped"],
    ]);
    expect(cases[0]!.durationMs).toBe(1200);
  });

  test("pytest verbose lines and the short summary's message", () => {
    const cases = scan(
      [
        "tests/test_x.py::TestCls::test_ok PASSED                    [ 33%]",
        "tests/test_x.py::test_param[a-b] SKIPPED (no db)            [ 66%]",
        "tests/test_x.py::test_bad FAILED                            [100%]",
        "FAILED tests/test_x.py::test_bad - AssertionError: assert 1 == 2",
        "[gw1] [ 55%] SKIPPED tests/test_x.py::test_dep (missing service)",
        "tests/test_x.py::test_known XFAIL (upstream issue) [100%]",
      ].join("\n"),
      0,
    );
    expect(brief(cases)).toEqual([
      ["tests/test_x.py", "TestCls / test_ok", "passed"],
      ["tests/test_x.py", "test_param[a-b]", "skipped"],
      ["tests/test_x.py", "test_bad", "failed"],
      ["tests/test_x.py", "test_dep", "skipped"],
      ["tests/test_x.py", "test_known", "skipped"],
    ]);
    expect(cases[2]!.message).toBe("AssertionError: assert 1 == 2");
  });

  test("go test: subtests nest under their parent, the package names the group", () => {
    const cases = scan(
      [
        "=== RUN   TestParse",
        "=== RUN   TestParse/empty",
        "    --- PASS: TestParse/empty (0.00s)",
        "    --- FAIL: TestParse/bad (0.01s)",
        "--- FAIL: TestParse (0.01s)",
        "--- PASS: TestOther (0.20s)",
        "FAIL",
        "FAIL\texample.com/parser\t0.215s",
      ].join("\n"),
      0,
    );
    expect(brief(cases)).toEqual([
      ["example.com/parser", "TestParse / empty", "passed"],
      ["example.com/parser", "TestParse / bad", "failed"],
      ["example.com/parser", "TestOther", "passed"],
    ]);
  });

  test("go test -json events", () => {
    const cases = scan(
      [
        '{"Action":"run","Package":"p","Test":"TestA"}',
        '{"Action":"pass","Package":"p","Test":"TestA","Elapsed":0.5}',
        '{"Action":"fail","Package":"p","Elapsed":0.6}',
      ].join("\n"),
      0,
    );
    expect(brief(cases)).toEqual([["p", "TestA", "passed"]]);
    expect(cases[0]!.durationMs).toBe(500);
  });

  test("cargo test and cargo-nextest", () => {
    const cases = scan(
      [
        "     Running unittests src/lib.rs (target/debug/deps/demo-1a2b)",
        "test parser::tests::reads ... ok",
        "test parser::tests::breaks ... FAILED",
        "test slow ... ignored, needs network",
        "        PASS [   0.004s] demo::it tests::works",
        "   Doc-tests demo",
        "test src/parser.rs - Parser (line 28) ... FAILED",
      ].join("\n"),
      0,
    );
    expect(brief(cases)).toEqual([
      ["src/lib.rs", "parser / tests / reads", "passed"],
      ["src/lib.rs", "parser / tests / breaks", "failed"],
      ["src/lib.rs", "slow", "skipped"],
      ["demo::it", "tests / works", "passed"],
      ["src/parser.rs", "Parser (line 28)", "failed"],
    ]);
  });

  test("keeps a failed Go parent with only passing children across interleaved packages", () => {
    const result = scan(
      [
        "a:test:     --- PASS: TestCase/sub (0.01s)",
        "b:test: --- PASS: TestCase (0.00s)",
        "a:test: --- FAIL: TestCase (0.01s)",
        "b:test: ok example/b 0.01s",
        "a:test: FAIL example/a 0.02s",
        '{"Action":"pass","Package":"example/c","Test":"TestCase/sub"}',
        '{"Action":"fail","Package":"example/c","Test":"TestCase"}',
      ].join("\n"),
    );
    expect(brief(result)).toEqual([
      ["example/b", "TestCase", "passed"],
      ["example/a", "TestCase / sub", "passed"],
      ["example/a", "TestCase", "failed"],
      ["example/c", "TestCase / sub", "passed"],
      ["example/c", "TestCase", "failed"],
    ]);
  });

  test("associates each Playwright and Jest diagnostic with its named failure", () => {
    const playwright = scan(
      [
        "  ✘  1 [chromium] › e2e/sample.spec.ts:2:1 › Suite › first (20ms)",
        "  ✘  2 [chromium] › e2e/sample.spec.ts:3:1 › Suite › second (30ms)",
        "  1) [chromium] › e2e/sample.spec.ts:2:1 › Suite › first ─────────",
        "",
        "    Error: first diagnostic",
        "  2) [chromium] › e2e/sample.spec.ts:3:1 › Suite › second ────────",
        "    Error: second diagnostic",
      ].join("\n"),
    );
    expect(playwright.map(({ name, message, durationMs }) => [name, message, durationMs])).toEqual([
      ["first", "Error: first diagnostic", 20],
      ["second", "Error: second diagnostic", 30],
    ]);
    const jest = scan(
      [
        "FAIL src/test.js",
        "  Suite",
        "    ✕ first (20 ms)",
        "    ✕ second (30 ms)",
        "  ● Suite › first",
        "    Error: first diagnostic",
        "  ● Suite › second",
        "    Error: second diagnostic",
      ].join("\n"),
    );
    expect(jest.map(({ name, message, durationMs }) => [name, message, durationMs])).toEqual([
      ["first", "Error: first diagnostic", 20],
      ["second", "Error: second diagnostic", 30],
    ]);
  });

  test("unrelated output names no tests", () => {
    expect(
      scan("$ tsc --noEmit\nsrc/a.ts(3,1): error TS2304: Cannot find name 'x'.\nFound 1 error.\n"),
    ).toEqual([]);
  });
});

describe("JUnit XML", () => {
  test("Bun's nested suites become groups; failure text and skips are kept", () => {
    const cases = parseJUnitXml(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="5">
  <testsuite name="src/a.test.ts" file="src/a.test.ts">
    <testsuite name="Outer" file="src/a.test.ts" line="2">
      <testsuite name="Inner" file="src/a.test.ts" line="2">
        <testcase name="passes" classname="Inner &gt; Outer" time="0.000017" file="src/a.test.ts" />
        <testcase name="fails" classname="Inner &gt; Outer" time="0.00023" file="src/a.test.ts">
          <failure type="AssertionError" message="expect(received).toBe(expected)&#10;">AssertionError: expect(received).toBe(expected)&#10;&#10;Expected: 2&#10;</failure>
        </testcase>
      </testsuite>
      <testcase name="later" classname="Outer" time="0" file="src/a.test.ts"><skipped message="TODO" /></testcase>
    </testsuite>
    <testcase name="top" classname="" time="1.5" file="src/a.test.ts" />
  </testsuite>
</testsuites>`);
    expect(brief(cases)).toEqual([
      ["src/a.test.ts", "Outer / Inner / passes", "passed"],
      ["src/a.test.ts", "Outer / Inner / fails", "failed"],
      ["src/a.test.ts", "Outer / later", "skipped"],
      ["src/a.test.ts", "top", "passed"],
    ]);
    expect(cases[1]!.message).toBe(
      "AssertionError: expect(received).toBe(expected)\n\nExpected: 2",
    );
    expect(cases[3]!.durationMs).toBe(1500);
  });

  test("Playwright: the suite names the file and › splits the title", () => {
    const cases = parseJUnitXml(`<testsuites><testsuite name="e2e/a.spec.ts" hostname="chromium">
<testcase name="Dashboard › saves" classname="e2e/a.spec.ts" time="30"><failure message="a.spec.ts:9:5 saves"><![CDATA[Error: expect(locator).toHaveText(expected) <div>]]></failure></testcase>
</testsuite></testsuites>`);
    expect(brief(cases)).toEqual([["e2e/a.spec.ts", "Dashboard / saves", "failed"]]);
    expect(cases[0]!.message).toBe(
      "a.spec.ts:9:5 saves\nError: expect(locator).toHaveText(expected) <div>",
    );
  });

  test("pytest and Surefire: the class names the group", () => {
    const pytest = parseJUnitXml(
      `<testsuites><testsuite name="pytest"><testcase classname="tests.test_x.TestCls" name="test_ok" time="0.01"/><testcase classname="tests.test_x" name="test_err"><error message="boom"/></testcase></testsuite></testsuites>`,
    );
    expect(brief(pytest)).toEqual([
      ["tests.test_x.TestCls", "test_ok", "passed"],
      ["tests.test_x", "test_err", "failed"],
    ]);
    expect(pytest[1]!.message).toBe("boom");
    const surefire = parseJUnitXml(
      `<testsuite name="com.example.FooTest"><testcase name="works" classname="com.example.FooTest"/></testsuite>`,
    );
    expect(brief(surefire)).toEqual([["com.example.FooTest", "works", "passed"]]);
  });

  test("stops at the case bound", () => {
    const xml = `<testsuite name="s">${'<testcase name="t" classname="c"/>'.repeat(10)}</testsuite>`;
    expect(parseJUnitXml(xml, 3)).toHaveLength(3);
  });
});

describe("collectValidationTests", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const workspace = () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "validation-tests-")));
    roots.push(root);
    const reportDir = path.join(root, ".orkestrator", "run", "validation-01.reports");
    mkdirSync(reportDir, { recursive: true });
    return { root, reportDir };
  };
  const junit = (name: string, status = "") =>
    `<testsuite name="s.test.ts" file="s.test.ts"><testcase name="${name}" file="s.test.ts">${status}</testcase></testsuite>`;
  const consoleCase = {
    file: "c.test.ts",
    groups: [],
    name: "from output",
    status: "passed" as const,
    runner: "bun",
  };

  test("prefers reports in the command's report folder over printed lines", () => {
    const { root, reportDir } = workspace();
    writeFileSync(path.join(reportDir, "bun.xml"), junit("from report", "<failure/>"));
    const report = collectValidationTests(
      {
        reportDir,
        cwd: root,
        root,
        consoleCases: [consoleCase],
        parseJUnit: parseJUnitXml,
      },
      require,
    );
    expect(report?.summary).toEqual({
      passed: 0,
      failed: 1,
      skipped: 0,
      source: "junit",
      files: [["s.test.ts", 0, 1, 0]],
    });
    expect(report?.tests.map((t) => t.name)).toEqual(["from report"]);
  });

  test("reads default report folders, but not files from before the command", () => {
    const { root, reportDir } = workspace();
    mkdirSync(path.join(root, "target", "surefire-reports"), { recursive: true });
    const fresh = path.join(root, "target", "surefire-reports", "TEST-Fresh.xml");
    const stale = path.join(root, "junit.xml");
    writeFileSync(stale, junit("stale"));
    const defaultReportSnapshot = [validationReportStamp(stale, statSync(stale), require)];
    writeFileSync(fresh, junit("fresh"));
    const report = collectValidationTests(
      {
        reportDir,
        cwd: root,
        root,
        defaultReportSnapshot,
        consoleCases: [],
        parseJUnit: parseJUnitXml,
      },
      require,
    );
    expect(report?.tests.map((t) => t.name)).toEqual(["fresh"]);
  });

  test("falls back to printed lines, and answers null when there are none", () => {
    const { root, reportDir } = workspace();
    const options = {
      reportDir,
      cwd: root,
      root,
      parseJUnit: parseJUnitXml,
    };
    expect(
      collectValidationTests({ ...options, consoleCases: [consoleCase] }, require)?.summary,
    ).toMatchObject({ passed: 1, failed: 0, skipped: 0, source: "output" });
    expect(collectValidationTests({ ...options, consoleCases: [] }, require)).toBeNull();
    const none = { passed: 0, failed: 0, skipped: 0, source: "output" };
    expect(
      collectValidationTests({ ...options, consoleCases: [], emptyRun: true }, require)?.summary,
    ).toEqual(none as never);
  });

  test("keeps package-relative paths distinct and ignores immediately preceding default reports", () => {
    const { root, reportDir } = workspace();
    const old = path.join(root, "junit.xml");
    writeFileSync(old, junit("earlier command"));
    const defaultReportSnapshot = [validationReportStamp(old, statSync(old), require)];
    const options = {
      reportDir,
      cwd: root,
      root,
      defaultReportSnapshot,
      consoleCases: [consoleCase],
      parseJUnit: parseJUnitXml,
    };
    expect(collectValidationTests(options, require)?.tests.map((test) => test.name)).toEqual([
      "from output",
    ]);
    for (const pkg of ["a", "b"]) {
      const owner = path.join(root, "packages", pkg);
      mkdirSync(owner, { recursive: true });
      const file = path.join(reportDir, pkg + ".xml");
      writeFileSync(file, junit("same title"));
      writeFileSync(file + ".cwd", owner);
    }
    symlinkSync(old, path.join(reportDir, "linked.xml"));
    expect(collectValidationTests(options, require)?.tests.map((test) => test.file)).toEqual([
      "packages/a/s.test.ts",
      "packages/b/s.test.ts",
    ]);
  });

  test("leaves out a report of a throwaway suite that ran outside the workspace", () => {
    const { root, reportDir } = workspace();
    const elsewhere = mkdtempSync(path.join(tmpdir(), "nested-suite-"));
    const options = {
      reportDir,
      cwd: root,
      root,
      consoleCases: [consoleCase],
      parseJUnit: parseJUnitXml,
    };
    try {
      writeFileSync(path.join(reportDir, "own.xml"), junit("own test"));
      writeFileSync(path.join(reportDir, "own.xml.cwd"), root);
      writeFileSync(
        path.join(reportDir, "nested.xml"),
        junit("fails on purpose", "<failure>expected</failure>"),
      );
      writeFileSync(path.join(reportDir, "nested.xml.cwd"), elsewhere);
      const report = collectValidationTests(options, require)!;
      expect(report.tests.map((test) => test.name)).toEqual(["own test"]);
      expect(report.summary).toMatchObject({ passed: 1, failed: 0, source: "junit" });
      expect(report.summary.partial).toBeUndefined();

      // Nothing but the nested one: the command's own output decides.
      rmSync(path.join(reportDir, "own.xml"));
      expect(collectValidationTests(options, require)?.summary).toMatchObject({
        passed: 1,
        failed: 0,
        source: "output",
      });
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  test("counts past fifty thousand JUnit cases and retains a failure from a later report", () => {
    const { root, reportDir } = workspace();
    writeFileSync(
      path.join(reportDir, "a.xml"),
      "<testsuite>" + '<testcase name="pass"/>'.repeat(50_001) + "</testsuite>",
    );
    writeFileSync(path.join(reportDir, "b.xml"), junit("late failure", "<failure/>"));
    const report = collectValidationTests(
      {
        reportDir,
        cwd: root,
        root,
        consoleCases: [],
        parseJUnit: parseJUnitXml,
      },
      require,
    )!;
    expect(report.summary).toEqual({
      failed: 1,
      passed: 50_001,
      skipped: 0,
      source: "junit",
      files: [["s.test.ts", 0, 1, 0]],
      filesOmitted: true,
    });
    expect(report.omitted).toBe(30_002);
    expect(report.tests.at(-1)?.name).toBe("late failure");
  });

  test("counts every failure even when failures exhaust the serialized or row budget", () => {
    const { root, reportDir } = workspace();
    const tests = Array.from({ length: 20_005 }, (_, index) => ({
      ...consoleCase,
      status: "failed" as const,
      file: "é".repeat(1_024),
      groups: Array(8).fill("é".repeat(500)),
      name: String(index),
    }));
    const options = {
      root,
      cwd: root,
      reportDir,
      parseJUnit: parseJUnitXml,
    };
    const report = collectValidationTests({ ...options, consoleCases: tests }, require)!;
    expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(report.summary.failed).toBe(20_005);
    expect(report.tests.length).toBeLessThan(20_000);
    expect(report.tests.length + report.omitted).toBe(20_005);
    const rowBound = collectValidationTests(
      {
        ...options,
        consoleCases: tests.map((test) => ({ ...test, file: null, groups: [] })),
      },
      require,
    )!;
    expect(rowBound.tests).toHaveLength(20_000);
    expect(rowBound.omitted).toBe(5);
  });

  test("bounded reads follow the checked descriptor and reject a growing file", () => {
    const { reportDir } = workspace();
    const file = path.join(reportDir, "report.xml");
    const replacement = path.join(reportDir, "replacement.xml");
    writeFileSync(file, "original");
    writeFileSync(replacement, "replaced");
    expect(
      withValidationArtifact(file, 8, require, (fd, info) => {
        renameSync(replacement, file);
        return readValidationArtifact(fs, fd, info.size)?.toString();
      }),
    ).toBe("original");
    expect(
      withValidationArtifact(file, 8, require, (fd, info) => {
        appendFileSync(file, " grew");
        return readValidationArtifact(fs, fd, info.size);
      }),
    ).toBeNull();
    expect(withValidationArtifact(file, 8, require, () => true)).toBeNull();
  });

  test.skipIf(process.platform === "win32")("a named pipe is rejected without a writer", () => {
    const { reportDir } = workspace();
    const pipe = path.join(reportDir, "pipe.xml");
    expect(spawnSync("mkfifo", [pipe], { timeout: 1_000 }).status).toBe(0);
    expect(withValidationArtifact(pipe, 8, require, () => true)).toBeNull();
  });

  test("keeps every failure when the list is cut to its bound", () => {
    const { root, reportDir } = workspace();
    const many = Array.from({ length: 20_005 }, (_, i) => ({
      ...consoleCase,
      name: `t${i}`,
      status: i === 20_004 ? ("failed" as const) : ("passed" as const),
    }));
    const report = collectValidationTests(
      {
        reportDir,
        cwd: root,
        root,
        consoleCases: many,
        parseJUnit: parseJUnitXml,
      },
      require,
    )!;
    expect(report.tests).toHaveLength(20_000);
    expect(report.omitted).toBe(5);
    expect(report.summary.failed).toBe(1);
    expect(report.tests.some((t) => t.name === "t20004")).toBe(true);
  });
});
