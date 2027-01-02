/**
 * Files whose every test skipped itself in a command that left no JUnit report. The worker
 * fails such a command because it tested nothing, and the output alone has to show that
 * nothing is broken.
 */
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  blockingChangeTestFailures,
  isChangeTestState,
  newChangeTestState,
  openChangeTests,
  requiresChangeTests,
} from "@orkestrator/protocol/change-tests";
import type {
  ReviewValidationResult,
  ReviewValidationTestReport,
} from "@orkestrator/protocol/review-workflow";
import {
  changedScopeTestCountFailure,
  createValidationTestCountScanner,
} from "../review/validation-test-counts.js";
import { checkTestList } from "./checker.js";
import { recordTestGaps } from "./gaps.js";
import { runnableItems } from "./planner.js";
import { collected, removeCollected, type Output } from "./recorded-output-test-support.js";
import { requeueUnfinished } from "./settle.js";
import { handed, list, runAll, scanOf } from "./test-selection-test-support.js";

// Each of these starts Bun for a small project of its own.
setDefaultTimeout(30_000);

const SKIPS = "src/skips.test.ts";
const TODO = "src/todo.test.ts";
const MIXED = "src/mixed.test.ts";
const EMPTY = "src/empty.test.ts";
const PASSES = "src/passes.test.ts";
const BROKEN = "src/broken.test.ts";
const TEARDOWN = "src/teardown.test.ts";
// The path of the second one ends with the path of the first.
const TWIN = "src/twin.test.ts";
const INNER_TWIN = "nested/src/twin.test.ts";
const SOURCES: Record<string, string> = {
  [SKIPS]: `import { describe, test } from "bun:test";
    test.skip("one", () => {});
    describe.skipIf(true)("group", () => { test("two", () => {}); });`,
  [TODO]: `import { test } from "bun:test"; test.todo("later");`,
  [MIXED]: `import { expect, test } from "bun:test";
    test.skip("one", () => {});
    test("breaks", () => { expect(1).toBe(2); });`,
  [EMPTY]: `export {};`,
  [PASSES]: `import { test } from "bun:test"; test("works", () => {});`,
  [BROKEN]: `import { test } from "bun:test"; test.skip("one", () => {}); throw new Error("boom");`,
  [TEARDOWN]: `import { afterAll, test } from "bun:test";
    test.skip("one", () => {});
    afterAll(() => { throw new Error("teardown"); });`,
  [TWIN]: `export {};`,
  [INNER_TWIN]: `import { test } from "bun:test"; test.skip("one", () => {});`,
};

const project = mkdtempSync(path.join(tmpdir(), "skipped-without-report-"));
writeFileSync(path.join(project, "package.json"), `{ "name": "throwaway" }`);
for (const [file, source] of Object.entries(SOURCES)) {
  mkdirSync(path.join(project, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(project, file), source);
}

afterEach(removeCollected);
afterAll(() => rmSync(project, { recursive: true, force: true }));

/** Bun prints only its totals when it thinks that an agent reads them. */
const QUIET = ["CLAUDECODE", "AI_AGENT", "AGENT", "REPL_ID"];

/** What Bun itself prints for a command, and how it ends. */
function bun(command: string, quiet: boolean): Output & { exitCode: number } {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of QUIET) delete env[name];
  if (quiet) env.CLAUDECODE = "1";
  const [, ...args] = command.split(" ");
  const ran = Bun.spawnSync([process.execPath, ...args], { cwd: project, env });
  expect(ran.exitCode).toBeNumber();
  return { stdout: ran.stdout.toString(), stderr: ran.stderr.toString(), exitCode: ran.exitCode! };
}

/** What the worker records of this output (`validation-worker.ts`). */
function worked(command: string, { exitCode, ...output }: Output & { exitCode: number }) {
  const scanner = createValidationTestCountScanner(command);
  scanner.push(0, new TextEncoder().encode(output.stdout ?? ""));
  scanner.push(1, new TextEncoder().encode(output.stderr ?? ""));
  const counts = scanner.finish();
  const limitation = changedScopeTestCountFailure("changed", counts);
  const result = {
    exitCode,
    status: exitCode === 0 && !limitation ? "passed" : "failed",
    limitation,
    ...(counts.testsRun === undefined ? {} : { testsRun: counts.testsRun }),
  } satisfies Partial<ReviewValidationResult>;
  const report = collected(output, result);
  return { report, result: { ...result, testSummary: report.summary } };
}

/** The list after one run of these files, each command with what `print` gives for it. */
function settled(
  files: string[],
  print: (command: string) => Output & { exitCode: number },
  {
    older = false,
    change,
  }: {
    /** The list is from before its tests were required. */
    older?: boolean;
    /** Changes what was collected before it is judged. */
    change?: (report: ReviewValidationTestReport) => void;
  } = {},
) {
  const scan = scanOf({}, files);
  for (const file of scan.files) {
    const own = { cwd: ".", byDefault: true };
    if (file.file.endsWith(".py")) {
      file.runner = "python";
      file.run = { ...own, command: "python3 -m unittest {files}", args: [file.file] };
    } else if (file.file.endsWith(".rs")) {
      file.runner = "cargo";
      file.run = { ...own, command: "cargo test {files}", args: [] };
    } else if (file.file.endsWith("_test.go")) {
      file.runner = "other";
      file.run = { ...own, command: "go test -v {files}", args: [file.file] };
    } else if (file.file.startsWith("pkg/")) {
      const args = [`./${path.posix.relative("pkg", file.file)}`];
      file.run = { ...own, cwd: "pkg", command: "bun test {files}", args };
    }
  }
  const { state } = checkTestList({
    state: handed(
      list(files, { checks: [] }),
      "build",
      newChangeTestState(older ? undefined : "required"),
    ),
    scan,
  });
  const commands: string[] = [];
  const results = new Map<string, ReturnType<typeof worked>>();
  runAll(
    state,
    scan,
    (command) => {
      commands.push(command);
      const made = worked(command, print(command));
      // The result holds the same summary.
      change?.(made.report);
      results.set(command, made);
      return made.result;
    },
    (command) => results.get(command)!.report,
  );
  expect(commands).toHaveLength(1);
  return {
    state,
    statuses: state.items.map((item) => item.status),
    result: results.get(commands[0]!)!,
  };
}

describe.each([
  ["names each test", false],
  ["prints only its totals", true],
])("a real run of Bun that %s", (_, quiet) => {
  const ran = (files: string[], older = false) =>
    settled(files, (command) => bun(command, quiet), { older });

  test.each([SKIPS, TODO])("%s is recorded as skipped and asks for no repair", (file) => {
    const { state, result } = ran([file]);
    // The command itself still counts as failed, and there is no JUnit report.
    expect(result.result).toMatchObject({ status: "failed", exitCode: 0, testsRun: 0 });
    expect(result.report.summary?.source).toBe("output");
    expect(state.items[0]).toMatchObject({
      status: "skipped",
      detail: "Every test in this file skipped itself.",
    });
    expect(state.items[0]!.verdict).toBeUndefined();
    expect(isChangeTestState(state)).toBe(true);
    expect(blockingChangeTestFailures(state)).toEqual([]);
    expect(requeueUnfinished(state)).toBe(0);
    expect(runnableItems(state)).toEqual([]);
    // It is no pass: it is named as not tested.
    recordTestGaps(state);
    expect(openChangeTests(state)).toEqual([]);
    expect(state.items[0]!.gap).toContain("Nothing in it was tested.");
  });

  test("a file without a test is not a pass and not skipped", () => {
    const { state } = ran([EMPTY]);
    expect(state.items[0]).toMatchObject({ status: "failed", verdict: "undetermined" });
    expect(state.items[0]!.detail).toStartWith("Ran no tests.");
  });

  test.each([MIXED, BROKEN, TEARDOWN])("%s has a failure beside its skip and failed", (file) => {
    expect(ran([file]).statuses).toEqual(["failed"]);
  });

  test("a file that is not there is not skipped", () => {
    expect(ran(["src/gone.test.ts"]).statuses).toEqual(["failed"]);
  });

  test("the older rules say the same of a file that skipped itself", () => {
    const { state } = ran([SKIPS], true);
    expect(requiresChangeTests(state)).toBe(false);
    expect(state.items[0]!.status).toBe("skipped");
  });
});

describe("several files in one command", () => {
  const ran = (files: string[], quiet = false) =>
    settled(files, (command) => bun(command, quiet)).statuses;

  test("are each skipped when each of them shows a test that skipped itself", () => {
    expect(ran([SKIPS, TODO])).toEqual(["skipped", "skipped"]);
  });

  test("one without a test still fails, and the one that skipped itself does not", () => {
    expect(ran([SKIPS, EMPTY])).toEqual(["skipped", "failed"]);
  });

  test("a skip does not excuse a file without a test whose path ends alike", () => {
    expect(ran([TWIN, INNER_TWIN])).toEqual(["failed", "skipped"]);
    expect(ran([INNER_TWIN, TWIN])).toEqual(["skipped", "failed"]);
  });

  test("a printed path is read from the command's folder, and one in a report is not", () => {
    const files = ["pkg/a.test.ts", "pkg/pkg/a.test.ts"];
    const { stderr } = bun(`bun test ./${INNER_TWIN}`, false);
    const printed = { exitCode: 0, stderr: stderr!.replaceAll(INNER_TWIN, "pkg/a.test.ts") };
    expect(settled(files, () => printed).statuses).toEqual(["failed", "skipped"]);
    const xml = `<testsuites><testsuite name="pkg/a.test.ts" file="pkg/a.test.ts"><testcase name="one" file="pkg/a.test.ts"><skipped /></testcase></testsuite></testsuites>`;
    expect(settled(files, () => ({ exitCode: 0, xml })).statuses).toEqual([
      "skipped",
      "unfinished",
    ]);
  });

  test("a path that could be either of them speaks for neither", () => {
    const { stderr } = bun(`bun test ./${INNER_TWIN}`, false);
    const printed = { exitCode: 0, stderr: stderr!.replaceAll(INNER_TWIN, "twin.test.ts") };
    expect(settled([TWIN, INNER_TWIN], () => printed).statuses).toEqual(["failed", "failed"]);
  });

  test("one that passed is a pass beside it", () => {
    expect(ran([SKIPS, PASSES])).toEqual(["skipped", "passed"]);
  });

  test("totals alone do not say which of them skipped itself, so it stays as it was", () => {
    expect(ran([SKIPS, TODO], true)).toEqual(["failed", "failed"]);
    expect(ran([SKIPS, EMPTY], true)).toEqual(["failed", "failed"]);
  });
});

describe("a runner that exits 0 and names no file", () => {
  const unittest = (tests: string, count: number): Output & { exitCode: number } => ({
    exitCode: 0,
    stderr: `${tests}\n${"-".repeat(70)}\nRan ${count} tests in 0.000s\n\nOK (skipped=${count})\n`,
  });
  const named = (...modules: string[]) =>
    unittest(
      modules
        .map((name) => `test_one (tests.${name}.Live.test_one) ... skipped 'no service'\n`)
        .join(""),
      modules.length,
    );

  test("one file is skipped by its totals, or by the class in it", () => {
    const file = ["tests/test_live.py"];
    expect(settled(file, () => unittest("ss", 2)).statuses).toEqual(["skipped"]);
    expect(settled(file, () => named("test_live")).statuses).toEqual(["skipped"]);
  });

  test("two files never pass when nothing in them was tested", () => {
    const files = ["tests/test_live.py", "tests/test_other.py"];
    expect(settled(files, () => unittest("ss", 2)).statuses).toEqual(["failed", "failed"]);
    expect(settled(files, () => named("test_live")).statuses).toEqual(["skipped", "failed"]);
    expect(settled(files, () => named("test_live", "test_other")).statuses).toEqual([
      "skipped",
      "skipped",
    ]);
  });

  test("two files whose class or module skipped itself before its tests", () => {
    // As Python 3.14 prints it. `Ran` leaves these out.
    const fixtures = (...lines: string[]) => ({
      exitCode: 0,
      stderr: `${lines.join("\n")}\n\n${"-".repeat(70)}\nRan 0 tests in 0.000s\n\nOK (skipped=${lines.length})\n`,
    });
    const live = "setUpClass (tests.test_live.Live) ... skipped 'no service'";
    const module = "setUpModule (tests.test_other) ... skipped 'no service'";
    const files = ["tests/test_live.py", "tests/test_other.py"];
    const other = live.replace("test_live", "test_other");
    expect(settled(files, () => fixtures(live, other)).statuses).toEqual(["skipped", "skipped"]);
    expect(settled(files, () => fixtures(live, module)).statuses).toEqual(["skipped", "skipped"]);
    expect(settled(files, () => fixtures(live)).statuses).toEqual(["skipped", "failed"]);
    const top = "setUpModule (test_top) ... skipped 'no service'";
    expect(settled([files[0]!, "test_top.py"], () => fixtures(live, top)).statuses).toEqual([
      "skipped",
      "skipped",
    ]);
  });

  test("one Go file is skipped although Go names its package", () => {
    const go = (name: string) => () => ({
      exitCode: 0,
      stdout: `=== RUN   TestLive\n    live_test.go:6: no service\n--- SKIP: TestLive (0.00s)\nPASS\nok  \t${name}\t0.001s\n`,
    });
    const file = "pkg2/live_test.go";
    expect(settled([file], go("command-line-arguments")).statuses).toEqual(["skipped"]);
    // A package may be named like a file.
    expect(settled([file], go("github.com/nats-io/nats.go")).statuses).toEqual(["skipped"]);
    // Of two files the package does not say which one skipped itself.
    const files = [file, "pkg2/other_test.go"];
    expect(settled(files, go("command-line-arguments")).statuses).toEqual(["failed", "failed"]);
  });

  test("a skip in another file says nothing of the only one on the list", () => {
    const { stderr } = bun(`bun test ./${SKIPS}`, false);
    expect(settled([EMPTY], () => ({ exitCode: 0, stderr })).statuses).toEqual(["failed"]);
  });
});

test("a package that runs as a whole speaks for each of its files", () => {
  // Cargo names the file a program starts with, and not the one a module is in.
  const cargo = (outcome: string, counts: string) => () => ({
    exitCode: 0,
    stderr: "     Running unittests src/lib.rs (target/debug/deps/throwaway-0123456789abcdef)\n",
    stdout: `\nrunning 1 test\ntest parse::tests::one ... ${outcome}\n\ntest result: ok. ${counts}; 0 measured; 0 filtered out; finished in 0.00s\n\n`,
  });
  const files = ["src/lib.rs", "src/parse.rs"];
  const skips = cargo("ignored", "0 passed; 0 failed; 1 ignored");
  expect(settled(files, skips).statuses).toEqual(["skipped", "skipped"]);
  const passes = cargo("ok", "1 passed; 0 failed; 0 ignored");
  expect(settled(files, passes).statuses).toEqual(["passed", "passed"]);
});

describe("output that is not clear keeps the failure", () => {
  const skips = bun(`bun test ./${SKIPS}`, false);

  test("a runner that exits with an error after only skips", () => {
    expect(settled([SKIPS], () => ({ ...skips, exitCode: 1 })).statuses).toEqual(["failed"]);
  });

  // The skips that are shown may hide a test that ran.
  test.each<[string, (report: ReviewValidationTestReport) => void]>([
    ["was cut", (report) => (report.summary!.partial = true)],
    ["counts only a part", (report) => (report.summary!.lowerBound = true)],
    ["leaves out a test", (report) => (report.omitted = 1)],
  ])("an account of only skips that %s", (_, change) => {
    expect(settled([SKIPS], () => skips).statuses).toEqual(["skipped"]);
    expect(settled([SKIPS], () => skips, { change }).statuses).toEqual(["failed"]);
  });

  test("totals without the lines that count the skips", () => {
    const stderr = "Ran 2 tests across 1 file. [1.00ms]\n";
    const { statuses } = settled([SKIPS], () => ({ exitCode: 0, stderr }));
    expect(statuses).not.toEqual(["skipped"]);
  });
});
