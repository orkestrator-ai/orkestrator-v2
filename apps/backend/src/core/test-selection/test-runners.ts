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
  /** The sections around it of which the file has more than one with the same full name. */
  reopened?: string[];
}

export interface TestRunnerAdapter {
  /** The command, made to name each test when it ends. */
  naming(template: string): string;
  /**
   * A command that lists the tests of these files and runs none. `files` are the words
   * that name them to the command, as they are and not quoted for a shell.
   */
  listing(template: string, files: readonly string[]): string;
  /** Every test of the files; null when that is not certain, as for generated or equal names. */
  readListing(listing: TestListing): ListedTest[] | null;
  /**
   * A command that runs these tests and no others, and what the file it reads them from
   * holds. `listFile` is that file's path from where the command runs.
   */
  running(
    template: string,
    files: readonly string[],
    tests: readonly ListedTest[],
    listFile: string,
  ): { command: string; contents: string };
  /** The id of the test a result is for; null for one that stands for several. */
  idOf(row: ReviewValidationTestCase): string | null;
  /** The id says which file or module the test is from, so no other file has the same one. */
  idNamesFile: boolean;
  /** Whether it runs one file after another, so that only one can be stopped partway. */
  oneByOne(template: string): boolean;
  /**
   * For a runner that names no file: which of these files the results of a stopped
   * command seem to show as done, by their place in `files`, which has the order of the
   * command. What a file imports can run in the middle of it, so one counts only once
   * every test of its own list has its result as well (`withListedFiles`).
   */
  doneFiles?(tests: readonly ReviewValidationTestCase[], files: readonly string[]): number[];
  /** Whether the result belongs to this file, a path from where the command runs. */
  isOf(row: ReviewValidationTestCase, file: string, target: string): boolean;
  /**
   * Whether "skipped" in a run of named tests is the test's own doing. A runner that
   * filters may report what it was not asked for in the same way.
   */
  skippedItself(row: ReviewValidationTestCase): boolean;
  /**
   * The full names a step may ask for this listed test by, and what stands between a
   * section and the names in it. `file` is its path from where the command runs.
   */
  spellings(test: ListedTest, file: string, target: string): string[];
  separators: readonly string[];
  /**
   * One of the `others` that runs as well when only `chosen` are asked for, or whose result
   * reads like one of theirs. It is absent where the ids and the filter rule that out.
   */
  mistakenFor?(
    chosen: readonly ListedTest[],
    others: readonly ListedTest[],
  ): ListedTest | undefined;
  /** Tells which other ids the runner cannot leave out of a run of the `asked` ones. */
  runsWith?(asked: readonly string[]): (id: string) => boolean;
  /**
   * For a list of a whole package: whether it is certain that the test is from this file.
   */
  isFrom?(test: ListedTest, target: string): boolean;
}

/** What a saved result keeps of a name and of its groups (`collectValidationTests`). */
export const MAX_NAME = 500;
const MAX_GROUPS = 8;

/** One spelling for a path of names, whichever way a result split it. */
export const joined = (parts: readonly string[], separator: string): string =>
  parts
    .flatMap((part) => part.split(separator))
    .map((part) => part.trim())
    .filter(Boolean)
    .join(separator);
const rowId = (row: ReviewValidationTestCase, separator: string): string | null =>
  row.count === undefined ? joined([...row.groups, row.name], separator) || null : null;
const inFile = (row: ReviewValidationTestCase, _file: string, target: string): boolean =>
  samePath(row.file, target);
/** A word as a shell reads it back. */
export const quote = (value: string): string =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
export const quoted = (files: readonly string[]): string => files.map(quote).join(" ");
export const withWords = (template: string, words: string): string =>
  template.replaceAll("{files}", () => words).trim();
const after = (template: string, files: readonly string[], options: string): string =>
  `${withWords(template, quoted(files))} ${options}`;
const escaped = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** A list that is certain: one test for each id, and every name as a result would hold it. */
export function certain(tests: ListedTest[]): ListedTest[] | null {
  const ids = new Set(tests.map((test) => test.id));
  return tests.length > 0 &&
    ids.size === tests.length &&
    tests.every(({ id, name }) => id !== "" && !/[\r\n\0]/.test(name))
    ? tests
    : null;
}
/** Notes on each test which of its sections were `opened` more than once, by their full names. */
function withReopened(tests: ListedTest[] | null, opened: readonly string[]): ListedTest[] | null {
  const once = new Set<string>();
  const again = new Set<string>();
  for (const section of opened) (once.has(section) ? again : once).add(section);
  if (again.size === 0 || !tests) return tests;
  return tests.map((test) => {
    const reopened = [...again].filter((section) => test.id.startsWith(`${section} > `));
    return reopened.length > 0 ? { ...test, reopened } : test;
  });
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
  idNamesFile: true,
  oneByOne: () => true,
  isOf: inFile,
  skippedItself: () => true,
  // The name alone, or with its program in front: two programs can have the same one.
  spellings: ({ id, name }) => [name, id],
  separators: ["::"],
  // `--exact` takes a name in every program of the package.
  runsWith(asked) {
    const nameOf = (id: string): string => id.slice(id.indexOf(" ") + 1);
    const names = new Set(asked.map(nameOf));
    return (id) => names.has(nameOf(id));
  },
  isFrom({ id, name, group }, target) {
    const program = id.slice(0, id.indexOf(" "));
    // An example names the file it is in, and not a program.
    if (group) return samePath(program, target);
    let inside: string | undefined;
    if (samePath(program, target)) inside = name;
    else if (/(?:^|\/)(?:lib|main)\.rs$/.test(program)) {
      // The modules of a program lie beside the file it starts with.
      const beside = `/${path.posix.dirname(program)}/`;
      const at = `/${target}`.indexOf(beside);
      const module = `/${target}`
        .slice(at + beside.length)
        .replace(/(?:\/mod)?\.rs$/, "")
        .replaceAll("/", "::");
      if (at >= 0 && name.startsWith(`${module}::`)) inside = name.slice(module.length + 2);
    }
    // Any other module in it may be a file of its own, which the list does not say.
    return inside !== undefined && /^(?:tests?::.+|[^:]+)$/.test(inside);
  },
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
/** A class or a whole module that skipped itself before its tests, and so none of them. */
const unittestFixtureSkip = ({ name, status }: ReviewValidationTestCase): boolean =>
  status === "skipped" && /^setUp(?:Class|Module)$/.test(name);

/**
 * unittest runs one class after another, and the next one starting shows that a class is
 * done. A file may be done once a class of a later one on the command started. It is not
 * when it imports that class and has others behind it, which only its own list shows.
 */
function unittestDoneFiles(
  tests: readonly ReviewValidationTestCase[],
  files: readonly string[],
): number[] {
  const fileOf = (name: string): number =>
    files.findIndex((file) => name.startsWith(`${unittestModule(file)}.`));
  const classes = new Map<string, { at: number; next?: string }>();
  const failed = new Set<number>();
  for (const row of tests) {
    if (row.file === null || unittestFixtureSkip(row)) continue;
    // Totals in a stopped command are those of a run inside a test.
    if (row.fileComplete === true && row.nextFile === undefined) return [];
    const at = fileOf(row.file);
    if (row.status === "failed") failed.add(at);
    classes.set(row.file, { at, ...(row.fileComplete ? { next: row.nextFile } : {}) });
  }
  const order = [...classes];
  const listed = order.filter(([, { at }]) => at >= 0);
  // A file may also hold the classes of another one that it imports.
  if (listed.some(([, { at }], index) => index > 0 && at < listed[index - 1]![1].at)) return [];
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
  return [...finished];
}

const unittest: TestRunnerAdapter = {
  naming: (template) =>
    /\s(?:-v|--verbose)\s/.test(template)
      ? template
      : template.replace(/(\s-m\s+unittest)\s/, "$1 -v "),
  listing: (template, files) =>
    template.replace(/\s-m\s+unittest\s.*$/s, () => ` -c '${UNITTEST_LIST}' ${quoted(files)}`),
  readListing({ exitCode, stdout }) {
    const lines = stdout.split(/\r?\n/);
    const names = lines.flatMap((line) => /^orkestrator-test (.+)$/.exec(line)?.[1] ?? []);
    if (exitCode !== 0 || !lines.includes(`orkestrator-tests ${names.length} 0`)) return null;
    // Others cannot be loaded again by name, such as a class made in a function.
    if (!names.every((name) => /^\w+(?:\.\w+)+$/.test(name) && fits([name]))) return null;
    return certain(names.map((name) => ({ id: name, name })));
  },
  running: (template, _files, tests, listFile) => ({
    command: withWords(template, `$(cat ${listFile})`),
    contents: `${tests.map((test) => test.name).join("\n")}\n`,
  }),
  // It names a class, `tests.test_orders.Orders`, and not a file.
  idOf: (row) =>
    row.file && row.count === undefined && !unittestFixtureSkip(row)
      ? `${row.file}.${row.name}`
      : null,
  idNamesFile: true,
  // `setUpModule` is named with its module alone.
  isOf: (row, file) => `${row.file ?? ""}.`.startsWith(`${unittestModule(file)}.`),
  oneByOne: () => true,
  doneFiles: unittestDoneFiles,
  skippedItself: () => true,
  spellings: ({ id }, file) => {
    const module = `${unittestModule(file)}.`;
    return id.startsWith(module) ? [id, id.slice(module.length)] : [id];
  },
  separators: ["."],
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
  running(template, [file], tests, listFile) {
    // The file is read back without a shell looking at it, so nothing in it is quoted.
    const names = tests.map((test) => `${file}::${test.name}`);
    const command = withWords(template, `$(cat ${listFile})`);
    return {
      // A parameter may hold spaces or what a shell takes for a file pattern.
      command: names.every((name) => /^[\w./:=,@+-]+$/.test(name))
        ? command
        : `(IFS=$'\\n'; set -f; ${command})`,
      contents: `${names.join("\n")}\n`,
    };
  },
  idOf: (row) => rowId(row, "::"),
  idNamesFile: false,
  isOf: inFile,
  // Nothing shows that a file is done, so each of a stopped command has a part.
  oneByOne: () => false,
  skippedItself: () => true,
  spellings: ({ id }, file, target) => [id, `${file}::${id}`, `${target}::${id}`],
  separators: ["::"],
};

/**
 * The tests of Bun's JUnit report and each suite it opens, with their names as they are;
 * null for one that is cut or names a character that does not exist.
 */
function bunTests(xml: string): { tests: string[][]; opened: string[][] } | null {
  let valid = true;
  const decode = (text: string): string =>
    text.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(lt|gt|amp|quot|apos));/g, (_, dec, hex, named) => {
      if (named) return { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" }[named as "lt"];
      const code = dec ? Number(dec) : parseInt(hex as string, 16);
      if (code > 0 && code <= 0x10ffff) return String.fromCodePoint(code);
      valid = false;
      return "";
    });
  const tests: string[][] = [];
  const opened: string[][] = [];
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
    else if (!attributes!.endsWith("/")) {
      suites.push(decode(name));
      if (suites.length > 1) opened.push(suites.slice(1));
    }
  }
  return valid && suites.length === 0 ? { tests, opened } : null;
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
    const found = file === null ? null : bunTests(file);
    if (!found?.tests.every(fits)) return null;
    const named = found.tests.map((parts) => ({ id: joined(parts, " > "), name: parts.join(" ") }));
    // Two paths can read the same once they are joined, and a filter sees only that.
    if (new Set(named.map((test) => test.name)).size !== named.length) return null;
    return withReopened(
      certain(named),
      found.opened.map((parts) => joined(parts, " > ")),
    );
  },
  running: (template, files, tests, listFile) => ({
    command: after(template, files, `-t "$(cat ${listFile})"`),
    contents: pattern(tests.map((test) => escaped(test.name))),
  }),
  idOf: (row) => rowId(row, " > "),
  idNamesFile: false,
  isOf: inFile,
  oneByOne: (template) => !/\s--(?:parallel|concurrent)\b/.test(template),
  // Its printed lines leave out what a filter does, its report does not.
  skippedItself: (row) => row.runner === "bun",
  // With arrows as the results have it, or with spaces as its own filter does.
  spellings: ({ id, name }) => [id, name],
  separators: [" > "],
};

/** The name a filter of Vitest sees, which has a space between the groups. */
const vitestName = ({ id }: ListedTest): string => id.replaceAll(" > ", " ");

/** The sections a list goes into from one name to the next. It has those of one together. */
function openedByNames(names: readonly string[]): string[] {
  const opened: string[] = [];
  let open: string[] = [];
  for (const name of names) {
    const groups = joined([name], " > ").split(" > ").slice(0, -1);
    const sections = groups.map((_, index) => groups.slice(0, index + 1).join(" > "));
    opened.push(...sections.filter((section) => !open.includes(section)));
    open = sections;
  }
  return opened;
}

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
    return withReopened(
      certain(names.map((name) => ({ id: joined([name], " > "), name }))),
      openedByNames(names),
    );
  },
  running: (template, files, tests, listFile) => ({
    command: after(template, files, `-t "$(cat ${listFile})"`),
    // The list joins groups with an arrow and the filter sees a space.
    contents: pattern(tests.map((test) => escaped(test.name).replaceAll(" > ", "(?: >)? "))),
  }),
  idOf: (row) => rowId(row, " > "),
  idNamesFile: false,
  isOf: inFile,
  oneByOne: () => false,
  skippedItself: () => false,
  spellings: (test) => [test.id, vitestName(test)],
  separators: [" > "],
  mistakenFor(chosen, others) {
    const names = new Set(chosen.map(vitestName));
    return others.find((test) => names.has(vitestName(test)));
  },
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
