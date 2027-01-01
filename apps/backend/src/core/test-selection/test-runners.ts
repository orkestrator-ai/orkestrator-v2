/**
 * What the Test step has to know of a runner to continue a file that was stopped
 * partway: how it lists the tests of a file, how it runs some of them by name, and
 * which listed test a result belongs to. Everything a language or a runner does in
 * its own way is in here; `partial-runs.ts` knows none of it.
 *
 * A runner without an adapter, and every command that `namedFilesRunner` cannot read,
 * keeps running its files as a whole.
 *
 * Observed with Bun 1.5, Cargo 1.100 and Python 3.13 (recorded in
 * `review/fixtures/test-output/`). pytest and Vitest follow their documentation and
 * were not tried. What the runners do differently:
 *
 * | Runner | A name that is not there | Nothing matches |
 * | --- | --- | --- |
 * | Bun | says nothing, exit 0 | exit 1 |
 * | cargo test | says nothing, exit 0 | exit 0 with no tests |
 * | unittest | an error, exit 1 | the same |
 *
 * So an exit code of 0 never shows that every test asked for ran.
 */
import path from "node:path";
import type { ReviewValidationTestCase } from "@orkestrator/protocol/review-workflow";
import { namedFilesRunner, type NamedFilesRunner } from "./command-coverage.js";
import { samePath } from "./failing-tests.js";
import type { TestListing } from "./list-tests.js";

export interface ListedTest {
  /** What identifies it here, also in a result ({@link TestRunnerAdapter.idOf}). */
  id: string;
  /** What selects it on the command line. */
  name: string;
  /** It cannot be named, so it runs together with all others like it. */
  group?: true;
}

export interface TestRunnerAdapter {
  /** The command, made to name each test when it ends. */
  naming(template: string): string;
  /** A command that lists the tests of these files and runs none. */
  listing(template: string, files: string): string;
  /** Every test of the files; null when that is not certain, as for generated or equal names. */
  readListing(listing: TestListing): ListedTest[] | null;
  /**
   * A command that runs these tests and no others, and what the file it reads them from
   * holds. `listFile` is that file's path from where the command runs.
   */
  running(
    template: string,
    files: string,
    tests: readonly ListedTest[],
    listFile: string,
  ): { command: string; contents: string };
  /** The id of the test a result is for; null for one that stands for several. */
  idOf(row: ReviewValidationTestCase): string | null;
  /** Whether it runs one file after another, so that only one can be stopped partway. */
  oneByOne(template: string): boolean;
  /**
   * For a runner that names no file: the results with the listed file instead, for each
   * file they show to be done. `files` are in the order of the command.
   */
  byFile?(
    tests: ReviewValidationTestCase[],
    files: ReadonlyArray<{ target: string; file: string }>,
  ): ReviewValidationTestCase[];
  /** Whether the result belongs to this file, a path from where the command runs. */
  isOf(row: ReviewValidationTestCase, file: string, target: string): boolean;
  /**
   * Whether "skipped" in a run of named tests is the test's own doing. A runner that
   * filters may report what it was not asked for in the same way.
   */
  skippedItself(row: ReviewValidationTestCase): boolean;
}

/** What a saved result keeps of a name and of its groups (`collectValidationTests`). */
const MAX_NAME = 500;
const MAX_GROUPS = 8;

/** One spelling for a path of names, whichever way a result split it. */
const joined = (parts: readonly string[], separator: string): string =>
  parts
    .flatMap((part) => part.split(separator))
    .map((part) => part.trim())
    .filter(Boolean)
    .join(separator);
const rowId = (row: ReviewValidationTestCase, separator: string): string | null =>
  row.count === undefined ? joined([...row.groups, row.name], separator) || null : null;
const inFile = (row: ReviewValidationTestCase, _file: string, target: string): boolean =>
  samePath(row.file, target);
const withFiles = (template: string, files: string): string =>
  template.replace("{files}", () => files).trim();
const after = (template: string, files: string, options: string): string =>
  `${withFiles(template, files)} ${options}`;
const escaped = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** A list that is certain: one test for each id, and every name as a result would hold it. */
function certain(tests: ListedTest[]): ListedTest[] | null {
  const ids = new Set(tests.map((test) => test.id));
  return tests.length > 0 &&
    ids.size === tests.length &&
    tests.every(({ id, name }) => id !== "" && !/[\r\n\0]/.test(name))
    ? tests
    : null;
}
/** Whether a result can hold this path of names without cutting it. */
const fits = (parts: readonly string[]): boolean =>
  parts.length <= MAX_GROUPS + 1 && parts.every((part) => part.trim() && part.length <= MAX_NAME);

/** A filter that matches exactly these names, as the runner joins a test's groups and name. */
const pattern = (names: readonly string[]): string => `^(?:${names.join("|")})$`;

const cargo: TestRunnerAdapter = {
  naming: (template) => template,
  // Cargo names each program on the other stream, before the program prints its list.
  listing: (template, files) => after(template, files, "-- --list 2>&1"),
  readListing({ exitCode, stdout }) {
    if (exitCode !== 0) return null;
    const tests: ListedTest[] = [];
    let program: string | null | undefined;
    for (const line of stdout.split(/\r?\n/)) {
      const header = /^\s*Running (?:unittests )?(\S+\.rs) \(/.exec(line);
      if (header) program = header[1]!;
      else if (/^\s*Doc-tests \S+$/.test(line)) program = null;
      const listed = /^(.+): (test|benchmark)$/.exec(line);
      if (!listed) continue;
      if (listed[2] === "benchmark" || program === undefined) return null;
      const name = listed[1]!;
      const example = program === null ? /^(.+?\.rs) - (.+)$/.exec(name) : null;
      if (program === null && !example) return null;
      const parts = (example?.[2] ?? name).split("::");
      if (!fits(parts)) return null;
      tests.push({
        id: `${example?.[1] ?? program} ${joined(parts, "::")}`,
        name,
        // rustdoc splits what it is given at each space, and these names have some.
        ...(example ? { group: true as const } : {}),
      });
    }
    return certain(tests);
  },
  running(template, files, tests, listFile) {
    const named = tests.filter((test) => !test.group);
    const commands = [
      ...(named.length > 0 ? [after(template, files, `-- --exact $(cat ${listFile})`)] : []),
      ...(named.length < tests.length ? [after(template, files, "--doc")] : []),
    ];
    // A program that has one of these names as well runs it too.
    const names = [...new Set(named.map((test) => test.name))];
    return { command: commands.join(" && "), contents: `${names.join("\n")}\n` };
  },
  idOf(row) {
    const id = rowId(row, "::");
    return id && row.file ? `${row.file} ${id}` : null;
  },
  oneByOne: () => true,
  isOf: inFile,
  skippedItself: () => true,
};

/** Prints each test's id behind a word of its own, because a test file may print as well. */
const UNITTEST_LIST = [
  "import sys, unittest",
  'names = [a[:-3].replace("/", ".") if a.endswith(".py") else a for a in sys.argv[1:]]',
  "loader = unittest.defaultTestLoader",
  "def walk(suite):",
  "    for test in suite:",
  "        if isinstance(test, unittest.BaseTestSuite): yield from walk(test)",
  "        else: yield test",
  "tests = list(walk(loader.loadTestsFromNames(names)))",
  "print()",
  'for test in tests: print("orkestrator-test", test.id())',
  'print("orkestrator-tests", len(tests), len(loader.errors))',
].join("\n");

const unittestModule = (file: string): string =>
  file.replace(/^\.\//, "").replace(/\.py$/, "").replaceAll("/", ".");

/**
 * unittest runs one class after another, and the next one starting shows that a class is
 * done. A file is done once a class of a later one on the command started.
 */
function unittestByFile(
  tests: ReviewValidationTestCase[],
  files: ReadonlyArray<{ target: string; file: string }>,
): ReviewValidationTestCase[] {
  const fileOf = (name: string): number =>
    files.findIndex(({ file }) => name.startsWith(`${unittestModule(file)}.`));
  const classes = new Map<string, { at: number; next?: string }>();
  const failed = new Set<number>();
  for (const row of tests) {
    if (row.file === null) continue;
    // Totals in a stopped command are those of a run inside a test.
    if (row.fileComplete === true && row.nextFile === undefined) return tests;
    const at = fileOf(row.file);
    if (row.status === "failed") failed.add(at);
    classes.set(row.file, { at, ...(row.fileComplete ? { next: row.nextFile } : {}) });
  }
  const order = [...classes];
  const listed = order.filter(([, { at }]) => at >= 0);
  // A file may also hold the classes of another one that it imports.
  if (listed.some(([, { at }], index) => index > 0 && at < listed[index - 1]![1].at)) return tests;
  const finished = new Set<number>();
  let current = -1;
  for (const [index, [, { at, next }]] of order.entries()) {
    // After a class that was not done stand perhaps the tests of a run inside it.
    if (next === undefined) break;
    current = Math.max(current, at);
    if (current >= 0 && fileOf(next) > current) finished.add(current);
    if (next !== order[index + 1]?.[0]) break;
  }
  // A failure is judged by the whole command, as it was before.
  for (const at of failed) finished.delete(at);
  return tests.map((row) => {
    const at = classes.get(row.file ?? "")?.at ?? -1;
    if (!finished.has(at)) return row;
    const { nextFile: _next, ...rest } = row;
    return { ...rest, file: files[at]!.target };
  });
}

const unittest: TestRunnerAdapter = {
  naming: (template) =>
    /\s(?:-v|--verbose)\s/.test(template)
      ? template
      : template.replace(/(\s-m\s+unittest)\s/, "$1 -v "),
  listing: (template, files) =>
    template.replace(/\s-m\s+unittest\s.*$/s, () => ` -c '${UNITTEST_LIST}' ${files}`),
  readListing({ exitCode, stdout }) {
    const lines = stdout.split(/\r?\n/);
    const names = lines.flatMap((line) => /^orkestrator-test (.+)$/.exec(line)?.[1] ?? []);
    if (exitCode !== 0 || !lines.includes(`orkestrator-tests ${names.length} 0`)) return null;
    // Others cannot be loaded again by name, such as a class made in a function.
    if (!names.every((name) => /^\w+(?:\.\w+)+$/.test(name) && fits([name]))) return null;
    return certain(names.map((name) => ({ id: name, name })));
  },
  running: (template, _files, tests, listFile) => ({
    command: withFiles(template, `$(cat ${listFile})`),
    contents: `${tests.map((test) => test.name).join("\n")}\n`,
  }),
  // It names a class, `tests.test_orders.Orders`, and not a file.
  idOf: (row) => (row.file && row.count === undefined ? `${row.file}.${row.name}` : null),
  isOf: (row, file) => row.file?.startsWith(`${unittestModule(file)}.`) === true,
  oneByOne: () => true,
  byFile: unittestByFile,
  skippedItself: () => true,
};

const pytest: TestRunnerAdapter = {
  naming: (template) =>
    /\s(?:-v+|--verbose)\s/.test(template) ? template : template.replace("{files}", "-v {files}"),
  listing: (template, files) =>
    after(template.replace(/\s(?:-v+|--verbose)(?=\s)/g, ""), files, "--collect-only -q"),
  readListing({ exitCode, stdout }) {
    if (exitCode !== 0) return null;
    const tests: ListedTest[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      // The names end with an empty line.
      if (line === "") break;
      const name = /^\S+?\.py::(.+)$/.exec(line)?.[1];
      if (!name || !fits(name.split("::"))) return null;
      tests.push({ id: joined([name], "::"), name });
    }
    const counted = /^(?:=+ )?(\d+) tests? collected in /m.exec(stdout)?.[1];
    return counted === String(tests.length) ? certain(tests) : null;
  },
  running(template, files, tests, listFile) {
    const names = tests.map((test) => `${files}::${test.name}`);
    const command = withFiles(template, `$(cat ${listFile})`);
    return {
      // A parameter may hold spaces or what a shell takes for a file pattern.
      command: names.every((name) => /^[\w./:=,@+-]+$/.test(name))
        ? command
        : `(IFS=$'\\n'; set -f; ${command})`,
      contents: `${names.join("\n")}\n`,
    };
  },
  idOf: (row) => rowId(row, "::"),
  isOf: inFile,
  // Nothing shows that a file is done, so each of a stopped command has a part.
  oneByOne: () => false,
  skippedItself: () => true,
};

/** The suites and tests of Bun's JUnit report, with their names as they are. */
function bunTests(xml: string): string[][] | null {
  const decode = (text: string): string =>
    text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|amp|quot|apos));/g, (_, dec, hex, named) =>
      named
        ? { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[named as "lt"]
        : String.fromCodePoint(dec ? Number(dec) : parseInt(hex as string, 16)),
    );
  const tests: string[][] = [];
  const suites: string[] = [];
  for (const [, closing, tag, attributes] of xml.matchAll(
    /<(\/?)(testsuite|testcase)\b((?:[^>"]|"[^"]*")*)>/g,
  )) {
    if (closing) {
      if (tag === "testsuite") suites.pop();
      continue;
    }
    const name = /\sname="([^"]*)"/.exec(attributes!)?.[1];
    if (name === undefined) return null;
    // The outermost suite is the file.
    if (tag === "testcase") tests.push([...suites.slice(1), decode(name)]);
    else if (!attributes!.endsWith("/")) suites.push(decode(name));
  }
  return suites.length === 0 ? tests : null;
}

const bun: TestRunnerAdapter = {
  naming: (template) => template,
  // It has no list, but reports the tests a filter leaves out, and this one takes none.
  listing: (template, files) =>
    after(
      template,
      files,
      `-t '^(?!)' --reporter=junit --reporter-outfile="$ORKESTRATOR_TEST_LIST_FILE"`,
    ),
  readListing({ file }) {
    const tests = file === null ? null : bunTests(file);
    if (!tests?.every(fits)) return null;
    const named = tests.map((parts) => ({ id: joined(parts, " > "), name: parts.join(" ") }));
    // Two paths can read the same once they are joined, and a filter sees only that.
    return new Set(named.map((test) => test.name)).size === named.length ? certain(named) : null;
  },
  running: (template, files, tests, listFile) => ({
    command: after(template, files, `-t "$(cat ${listFile})"`),
    contents: pattern(tests.map((test) => escaped(test.name))),
  }),
  idOf: (row) => rowId(row, " > "),
  isOf: inFile,
  oneByOne: (template) => !/\s--(?:parallel|concurrent)\b/.test(template),
  // Its printed lines leave out what a filter does, its report does not.
  skippedItself: (row) => row.runner === "bun",
};

const vitest: TestRunnerAdapter = {
  // Another reporter would take the place of those in the project's settings.
  naming: (template) => template,
  listing: (template, files) =>
    after(template.replace(/\bvitest\s+run\b/, "vitest list"), files, "--json"),
  readListing({ exitCode, stdout }) {
    if (exitCode !== 0) return null;
    let found: unknown;
    try {
      found = JSON.parse(stdout.slice(stdout.search(/^\[/m)));
    } catch {
      return null;
    }
    if (!Array.isArray(found)) return null;
    const names = found.map((entry) => (entry as { name?: unknown } | null)?.name);
    if (!names.every((name): name is string => typeof name === "string")) return null;
    if (!names.every((name) => fits(name.split(" > ")))) return null;
    return certain(names.map((name) => ({ id: joined([name], " > "), name })));
  },
  running: (template, files, tests, listFile) => ({
    command: after(template, files, `-t "$(cat ${listFile})"`),
    // The list joins groups with an arrow and the filter sees a space.
    contents: pattern(tests.map((test) => escaped(test.name).replaceAll(" > ", "(?: >)? "))),
  }),
  idOf: (row) => rowId(row, " > "),
  isOf: inFile,
  oneByOne: () => false,
  skippedItself: () => false,
};

const ADAPTERS: Record<NamedFilesRunner, TestRunnerAdapter> = {
  cargo,
  unittest,
  pytest,
  bun,
  vitest,
};

/**
 * The adapter of a command that takes test files; undefined when it runs them only as a
 * whole. `handed`: a step or a rule wrote the command. Cargo takes no file, so only the
 * scan knows which words stand for one.
 */
export function testRunnerAdapter(template: string, handed = false): TestRunnerAdapter | undefined {
  const runner = namedFilesRunner(template);
  return runner && !(handed && runner === "cargo") ? ADAPTERS[runner] : undefined;
}

/** A test file's path from where its command runs. */
export const fromCwd = (cwd: string, target: string): string => path.posix.relative(cwd, target);
