/**
 * What each runner prints, and the commands it is given to continue a file. Bun, cargo
 * and unittest from recorded output (`review/fixtures/test-output/`: a made-up file `b`
 * of six tests, of which three ran before a stop). pytest and Vitest were not installed
 * where this was written: their output here is written by hand from their documentation.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ReviewValidationTestCase } from "@orkestrator/protocol/review-workflow";
import {
  collected,
  read,
  recorded,
  removeCollected,
  type Output,
} from "./recorded-output-test-support.js";
import { testRunnerAdapter, type TestRunnerAdapter } from "./test-runners.js";

afterEach(removeCollected);

const BUN = "bun test {files}";
const CARGO = "cargo test -p shelf {files}";
const UNITTEST = "python3 -m unittest {files}";
const PYTEST = "pytest {files}";
const VITEST = "vitest run --reporter=verbose {files}";
const adapterOf = (command: string): TestRunnerAdapter => testRunnerAdapter(command)!;
const listed = (stdout: string, exitCode = 0) => ({ stdout, exitCode, file: null });
const ids = (adapter: TestRunnerAdapter, output: Output): (string | null)[] =>
  collected(output, {}).tests.map(adapter.idOf).sort();
const row = (overrides: Partial<ReviewValidationTestCase>): ReviewValidationTestCase => ({
  file: null,
  groups: [],
  name: "a",
  status: "passed",
  runner: "bun",
  ...overrides,
});

describe("the list of a file and the results of a run name the same tests", () => {
  const unittestStopped = recorded("unittest-stopped");
  test.each<[string, string, ReturnType<typeof listed> | object, Output, Output]>([
    [
      "Bun",
      BUN,
      { stdout: "", exitCode: 1, file: read("bun-list.xml") },
      {
        ...recorded("bun-stopped"),
        stderr: recorded("bun-stopped").stderr!.replace(/^[\s\S]*(?=\nb\.test)/, ""),
      },
      recorded("bun-continued"),
    ],
    [
      "unittest",
      UNITTEST,
      listed(read("unittest-list.stdout.txt")),
      { stderr: unittestStopped.stderr!.replace(/^.*test_a\..*\n/gm, "") },
      recorded("unittest-continued"),
    ],
  ])("%s", (_, command, listing, stopped, continued) => {
    const adapter = adapterOf(command);
    const all = adapter.readListing(listing as never)!.map((one) => one.id);
    expect(all).toHaveLength(6);
    expect(ids(adapter, stopped)).toEqual(all.slice(0, 3));
    expect(ids(adapter, continued)).toEqual(all.slice(3));
  });

  test("cargo test", () => {
    const adapter = adapterOf(CARGO);
    const all = adapter.readListing(listed(read("cargo-list.stdout.txt")))!.map((one) => one.id);
    expect(all).toEqual([1, 2, 3, 4, 5, 6].map((index) => `tests/b.rs t_${index}`));
    const stopped = ids(adapter, recorded("cargo-stopped"));
    expect(stopped.filter((id) => id!.startsWith("tests/b.rs"))).toEqual(all.slice(0, 3));
    expect(ids(adapter, recorded("cargo-continued"))).toEqual(all.slice(3));
  });

  test("cargo test, for a package with unit tests and examples", () => {
    const adapter = adapterOf(CARGO);
    const all = adapter.readListing(listed(read("cargo-list-package.stdout.txt")))!;
    // `should panic` stands behind a name only in the results.
    expect(ids(adapter, recorded("cargo-package"))).toEqual(all.map((one) => one.id).sort());
    expect(all.filter((one) => one.group).map((one) => one.name)).toEqual([
      "src/lib.rs - one (line 1)",
    ]);
  });

  test("Bun, for names with signs a pattern or a report writes in its own way", () => {
    const adapter = adapterOf(BUN);
    const all = adapter.readListing({
      stdout: "",
      exitCode: 1,
      file: read("bun-list-names.xml"),
    })!;
    expect(ids(adapter, recorded("bun-names"))).toEqual(all.map((one) => one.id).sort());
    const { contents } = adapter.running(BUN, ["./names.test.ts"], all, "list");
    for (const one of all) {
      expect(new RegExp(contents).test(one.name)).toBe(true);
      expect(new RegExp(contents).test(`${one.name} too`)).toBe(false);
    }
  });

  test("pytest, by hand", () => {
    const adapter = adapterOf(PYTEST);
    const all = adapter.readListing(
      listed(
        "tests/test_b.py::test_1\ntests/test_b.py::Group::test_2[a b]\n\n2 tests collected in 0.01s\n",
      ),
    )!;
    const printed = [
      "============================= test session starts ==============================",
      "collected 2 items",
      "",
      "tests/test_b.py::test_1 PASSED                                           [ 50%]",
      "tests/test_b.py::Group::test_2[a b] PASSED                               [100%]",
      "============================== 2 passed in 0.01s ===============================",
    ];
    expect(ids(adapter, { stdout: printed.join("\n") })).toEqual(all.map((one) => one.id).sort());
  });

  test("Vitest, by hand", () => {
    const adapter = adapterOf(VITEST);
    const all = adapter.readListing(
      listed(
        JSON.stringify([
          { name: "orders > keeps", file: "/work/b.test.ts" },
          { name: "opens", file: "/work/b.test.ts" },
        ]),
      ),
    )!;
    const printed = " ✓ b.test.ts > orders > keeps 1ms\n ✓ b.test.ts > opens 1ms\n";
    expect(ids(adapter, { stdout: printed })).toEqual(all.map((one) => one.id).sort());
    const { contents } = adapter.running(VITEST, ["b.test.ts"], all, "list");
    // The list joins groups with an arrow; the filter sees a space.
    expect(new RegExp(contents).test("orders keeps")).toBe(true);
    expect(new RegExp(contents).test("orders keeps more")).toBe(false);
  });
});

describe("a list that is not certain", () => {
  const bun = (...names: string[]) => ({
    stdout: "",
    exitCode: 1,
    file: `<testsuites><testsuite name="a">${names
      .map((name) => `<testcase name="${name}"><skipped /></testcase>`)
      .join("")}</testsuite></testsuites>`,
  });
  test.each<[string, string, object]>([
    ["Bun wrote no report", BUN, { stdout: "", exitCode: 1, file: null }],
    ["a report was cut", BUN, { ...bun("one"), file: bun("one").file.slice(0, -30) }],
    ["two tests of one name", BUN, bun("one", "one")],
    ["a character past the last one", BUN, bun("one", "two &#1114112;")],
    ["the same, in hexadecimal", BUN, bun("one", "two &#x110000;")],
    ["a test without a name", BUN, bun("one", " ")],
    ["a name that a result would cut", BUN, bun("one", "x".repeat(501))],
    ["no test", BUN, bun()],
    ["cargo did not build", CARGO, listed("error: could not compile\n", 101)],
    ["a test of an unknown program", CARGO, listed("t_1: test\n")],
    ["a benchmark", CARGO, listed("     Running tests/b.rs (x)\nt_1: benchmark\n")],
    [
      "a module that did not load",
      UNITTEST,
      listed("orkestrator-test a.B.c\norkestrator-tests 1 1\n"),
    ],
    ["a list that was cut", UNITTEST, listed("orkestrator-test a.B.c\norkestrator-tests 2 0\n")],
    [
      "a class made in a function",
      UNITTEST,
      listed("orkestrator-test a.make.<locals>.B.c\norkestrator-tests 1 0\n"),
    ],
    ["pytest found an error", PYTEST, listed("tests/a.py::one\n\n1 test collected in 0.1s\n", 2)],
    ["pytest counted others", PYTEST, listed("tests/a.py::one\n\n2 tests collected in 0.1s\n")],
    ["a plugin printed between the names", PYTEST, listed("hello\n\n1 test collected in 0.1s\n")],
    ["Vitest printed no list", VITEST, listed("No test files found\n")],
  ])("%s: nothing is joined", (_, command, listing) => {
    expect(adapterOf(command).readListing(listing as never)).toBeNull();
  });
});

describe("the commands", () => {
  const one = [{ id: "x", name: "x y" }];
  test.each([
    ["bun test {files}", "bun test ./a", "bun test ./a"],
    ["python3 -m unittest {files}", "python3 -m unittest -v ./a", "python3 -m unittest -v"],
    ["pytest --tb=short {files}", "pytest --tb=short -v ./a", "pytest --tb=short -v"],
    ["cargo test -p shelf {files}", "cargo test -p shelf ./a", "cargo test -p shelf ./a"],
  ])("%s names each test, and runs some of them from a file", (template, all, some) => {
    const adapter = adapterOf(template);
    const naming = adapter.naming(template);
    expect(naming.replace("{files}", "./a")).toBe(all);
    expect(adapter.naming(naming)).toBe(naming);
    const { command } = adapter.running(naming, ["./a"], one, "list.txt");
    expect(command).toContain(some);
    expect(command).toContain("$(cat list.txt)");
  });

  test("cargo runs the examples together, because it cannot name one", () => {
    const tests = [...one, { id: "d", name: "src/lib.rs - one (line 1)", group: true as const }];
    const { command, contents } = adapterOf(CARGO).running(CARGO, [], tests, "list.txt");
    expect(command).toBe(
      "cargo test -p shelf -- --exact $(cat list.txt) && cargo test -p shelf --doc",
    );
    expect(contents).toBe("x y\n");
  });

  test.each([
    "mise run test:files -- {files}",
    "npm test -- {files}",
    "pytest -q {files}",
    "bun test --only-failures {files}",
    "bun test -t some {files}",
    "bun test {files} && echo done",
    "cargo nextest run {files}",
    "go test {files}",
    "vitest {files}",
    "vitest run --reporter=dot {files}",
    "bun test",
  ])("%s: its files run only as a whole", (command) => {
    expect(testRunnerAdapter(command)).toBeUndefined();
  });

  test("cargo with words of a step's own, which are no files", () => {
    expect(testRunnerAdapter(CARGO, true)).toBeUndefined();
    expect(testRunnerAdapter(BUN, true)).toBeDefined();
  });

  test("a skip in Bun's report may be the filter's, in its lines it is the test's", () => {
    expect(adapterOf(BUN).skippedItself(row({ status: "skipped" }))).toBe(true);
    expect(adapterOf(BUN).skippedItself(row({ status: "skipped", runner: "junit" }))).toBe(false);
  });

  test("a row that stands for several tests names none", () => {
    for (const command of [BUN, CARGO, UNITTEST, PYTEST, VITEST])
      expect(adapterOf(command).idOf(row({ file: "a", count: 3 }))).toBeNull();
  });
});

test("unittest: no file seems done when two of them may hold a class", () => {
  const files = ["t/a.py", "t/b.py", "t/c.py"];
  const of = (name: string, next?: string) =>
    row({ file: `t.${name}`, ...(next ? { fileComplete: true, nextFile: `t.${next}` } : {}) });
  const done = (...rows: ReviewValidationTestCase[]) =>
    adapterOf(UNITTEST).doneFiles!(rows, files).map((at) => files[at]!);
  expect(done(of("a.A", "b.B"), of("b.B", "c.C"), of("c.C"))).toEqual(["t/a.py", "t/b.py"]);
  // `b` imports a class of `c`, and the other classes of `c` have not run.
  expect(done(of("c.C", "b.B"), of("b.B", "a.A"))).toEqual([]);
  // A class between them that was not done, and one of no listed file.
  expect(done(of("a.A", "a.Z"), of("b.B", "c.C"))).toEqual([]);
  expect(done(of("a.A", "base.X"), of("base.X", "b.B"), of("b.B"))).toEqual(["t/a.py"]);
  expect(done(of("base.X", "a.A"), of("a.A"))).toEqual([]);
  expect(done(of("a.A", "b.B"), { ...of("a.A", "b.B"), status: "failed" }, of("b.B"))).toEqual([]);
});

test("unittest: a class or module that skipped itself is of its file, and no test of it", () => {
  const adapter = adapterOf(UNITTEST);
  const skip = (file: string, name: string) => row({ file, name, status: "skipped" });
  const ofClass = skip("t.a.A", "setUpClass");
  const ofModule = skip("t.a", "setUpModule");
  for (const one of [ofClass, ofModule]) {
    expect(adapter.isOf(one, "t/a.py", "t/a.py")).toBe(true);
    expect(adapter.isOf(one, "t/ab.py", "t/ab.py")).toBe(false);
    // A list of the file does not have it, so a run that goes on must not look for it.
    expect(adapter.idOf(one)).toBeNull();
  }
  expect(adapter.idOf(skip("t.a.A", "test_1"))).toBe("t.a.A.test_1");
  expect(adapter.idOf({ ...ofClass, status: "failed" })).toBe("t.a.A.setUpClass");
  const next = { ...ofClass, fileComplete: true, nextFile: "t.b.B" };
  expect(adapter.doneFiles!([next, row({ file: "t.b.B" })], ["t/a.py", "t/b.py"])).toEqual([]);
});

test("Bun runs exactly the named tests, for real", () => {
  const root = mkdtempSync(path.join(tmpdir(), "named-tests-"));
  try {
    writeFileSync(
      path.join(root, "odd.test.ts"),
      `import { describe, test } from "bun:test";
describe("prices ($)", () => { test("a|b", () => {}); test("a", () => {}); test("it's \\"1.5\\"", () => {}); });
test("a", () => {});
test.skip("left out", () => {});
`,
    );
    const adapter = adapterOf(BUN);
    const bun = process.execPath.replaceAll("'", "");
    const shell = (command: string) => {
      const env: Record<string, string | undefined> = {
        ...process.env,
        ORKESTRATOR_TEST_LIST_FILE: path.join(root, "list.xml"),
      };
      // Bun leaves passes out for an agent.
      for (const name of ["CLAUDECODE", "AI_AGENT", "AGENT", "REPL_ID"]) delete env[name];
      const ran = Bun.spawnSync(["bash", "-c", command.replace(/^bun /, `'${bun}' `)], {
        cwd: root,
        env,
      });
      return { stdout: ran.stdout.toString(), stderr: ran.stderr.toString(), code: ran.exitCode };
    };
    shell(adapter.listing(BUN, ["./odd.test.ts"]));
    const file = require("node:fs").readFileSync(path.join(root, "list.xml"), "utf8") as string;
    const all = adapter.readListing({ stdout: "", exitCode: 1, file })!;
    expect(all).toHaveLength(5);
    const asked = all.filter((one) => /a\|b|1\.5|left/.test(one.name));
    const { command, contents } = adapter.running(BUN, ["./odd.test.ts"], asked, "names.txt");
    writeFileSync(path.join(root, "names.txt"), contents);
    const ran = shell(command);
    expect(ran.code).toBe(0);
    expect(ids(adapter, ran)).toEqual(asked.map((one) => one.id).sort());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("the names a step may ask for a listed test by", () => {
  const spelled = (command: string, listing: object, file: string, target = file): string[] => {
    const adapter = adapterOf(command);
    const all = adapter.readListing(listing as never)!;
    return adapter.spellings(all[0]!, file, target);
  };

  test("with the groups as a result has them, or as the runner's own filter does", () => {
    const report = `<testsuites><testsuite name="b.test.ts"><testsuite name="orders"><testcase name="keeps"><skipped /></testcase></testsuite></testsuite></testsuites>`;
    expect(spelled(BUN, { stdout: "", exitCode: 1, file: report }, "b.test.ts")).toEqual([
      "orders > keeps",
      "orders keeps",
    ]);
    const json = JSON.stringify([{ name: "orders > keeps", file: "/work/b.test.ts" }]);
    expect(spelled(VITEST, listed(json), "b.test.ts")).toEqual(["orders > keeps", "orders keeps"]);
  });

  test("with the module or the file in front, or without it", () => {
    const unittest = "orkestrator-test tests.test_b.Group.test_2\norkestrator-tests 1 0\n";
    expect(spelled(UNITTEST, listed(unittest), "tests/test_b.py")).toEqual([
      "tests.test_b.Group.test_2",
      "Group.test_2",
    ]);
    const pytest = "tests/test_b.py::Group::test_2\n\n1 test collected in 0.01s\n";
    expect(spelled(PYTEST, listed(pytest), "tests/test_b.py", "api/tests/test_b.py")).toEqual([
      "Group::test_2",
      "tests/test_b.py::Group::test_2",
      "api/tests/test_b.py::Group::test_2",
    ]);
  });

  test("cargo lists a package, and only the module's own tests are its file's", () => {
    const adapter = adapterOf(CARGO);
    const inUnits = { id: "src/lib.rs orders::tests::keeps", name: "orders::tests::keeps" };
    expect(adapter.spellings(inUnits, "src/orders.rs", "shelf/src/orders.rs")).toEqual([
      "orders::tests::keeps",
      "src/lib.rs orders::tests::keeps",
    ]);
    expect(adapter.isFrom!(inUnits, "shelf/src/orders.rs")).toBe(true);
    expect(adapter.isFrom!(inUnits, "shelf/src/orders/mod.rs")).toBe(true);
    expect(adapter.isFrom!(inUnits, "shelf/src/bills.rs")).toBe(false);
    expect(adapter.isFrom!(inUnits, "shelf/src/main.rs")).toBe(false);
    // Nor are they of the file the program starts with, or of a module inside another.
    expect(adapter.isFrom!(inUnits, "shelf/src/lib.rs")).toBe(false);
    const inside = { id: "src/lib.rs orders::bills::keeps", name: "orders::bills::keeps" };
    expect(adapter.isFrom!(inside, "shelf/src/orders.rs")).toBe(false);
    for (const name of ["keeps", "tests::keeps"])
      expect(adapter.isFrom!({ id: `src/lib.rs ${name}`, name }, "shelf/src/lib.rs")).toBe(true);
    // A program of its own may have a module of that name.
    const elsewhere = { id: "tests/api.rs orders::keeps", name: "orders::keeps" };
    expect(adapter.isFrom!(elsewhere, "shelf/src/orders.rs")).toBe(false);
    const example = {
      id: "src/orders.rs orders::keep (line 3)",
      name: "src/orders.rs - orders::keep (line 3)",
      group: true as const,
    };
    expect(adapter.isFrom!(example, "shelf/src/orders.rs")).toBe(true);
    expect(adapter.isFrom!(example, "shelf/src/lib.rs")).toBe(false);
    const own = { id: "tests/b.rs t_1", name: "t_1" };
    expect(adapter.isFrom!(own, "shelf/tests/b.rs")).toBe(true);
    expect(adapter.isFrom!(own, "shelf/tests/a.rs")).toBe(false);
  });
});
