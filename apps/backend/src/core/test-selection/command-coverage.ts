/**
 * Whether a command on the list already runs a test file, read from the
 * command's text, so nothing runs twice.
 *
 * It answers only for the common runners and only for commands it can read
 * whole. A command with a name filter, a shell operator or an unknown program
 * gives `undefined`: running a test twice is better than leaving it out.
 */
import path from "node:path";
import type { ChangeTestScan } from "./scanner.js";

type TestFile = ChangeTestScan["files"][number];

/** Splits a command into words; null when it holds more than plain words. */
function words(command: string): string[] | null {
  if (/[|&;<>()$`\\\n*?{}[\]]/.test(command)) return null;
  const found: string[] = [];
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)) {
    found.push(match[1] ?? match[2] ?? match[3]!);
  }
  return found;
}

const WRAPPER =
  /^(?:(?:uv|poetry|pipenv|pdm|hatch)\s+run\s+|(?:npx|bunx|uvx)\s+|pnpm\s+exec\s+|yarn\s+(?:exec\s+)?(?=jest|vitest)|(?:\.venv\/bin\/|venv\/bin\/)?python[\d.]*\s+-m\s+(?=pytest|unittest)|\.?venv\/bin\/(?=pytest))/;
/** Options whose next word is their value. */
const VALUED: Record<string, RegExp> = {
  cargo:
    /^(?:-p|--package|--test|--features|-F|--target|--target-dir|--profile|--manifest-path|-j|--jobs|--color)$/,
  pytest:
    /^(?:-n|-p|-W|--maxfail|--rootdir|--cov|--cov-report|--tb|--junitxml|--junit-xml|--timeout|--durations|--log-level|--log-cli-level)$/,
  unittest: /^(?:-s|--start-directory|-p|--pattern|--top-level-directory)$/,
  script:
    /^(?:-c|--config|--timeout|--reporter|--project|--preload|-r|--maxWorkers|--max-workers)$/,
};

/**
 * Options that change how the tests run and not which. Any other may narrow the
 * run, also with its value attached (`-ksmoke`), so the command is then unclear.
 */
const HARMLESS: Record<string, RegExp> = {
  cargo:
    /^(?:--workspace|--all|--all-features|--release|-r|--locked|--frozen|--offline|--no-fail-fast|--keep-going|--quiet|--verbose|-q|-v+|-j\d+)$/,
  pytest:
    /^(?:-[qvsxl]+|-r[A-Za-z]+|-n\w+|--quiet|--verbose|--exitfirst|--showlocals|--strict|--strict-markers|--strict-config|--no-header|--no-summary|--disable-warnings|--full-trace|--color|--capture|--show-capture|--import-mode|--cache-clear|--no-cov|--cov-append|--cov-branch|--cov-fail-under|--dist)$/,
  unittest: /^(?:-[vqfbc]+|--verbose|--quiet|--failfast|--buffer|--catch|--locals)$/,
  script:
    /^(?:--coverage|--no-coverage|--silent|--verbose|--bail|--run|--ci|--parallel|--concurrent|--dots|--only-failures|--runInBand|-i|--randomize|--no-cache|--no-file-parallelism|--passWithNoTests|--color|--no-color)$/,
};

interface Parsed {
  named: string[];
  options: Map<string, string[]>;
}

/** The options and the plain words; null when one narrows the run in its own way. */
function read(args: string[], runner: "cargo" | "pytest" | "unittest" | "script"): Parsed | null {
  const [valued, harmless] = [VALUED[runner]!, HARMLESS[runner]!];
  const parsed: Parsed = { named: [], options: new Map() };
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    // What follows goes to the test program and may filter by name.
    if (word === "--") return index === args.length - 1 ? parsed : null;
    if (!word.startsWith("-")) {
      parsed.named.push(word);
      continue;
    }
    const [name, inline] = word.split(/=(.*)/s) as [string, string | undefined];
    if (!valued.test(name) && !harmless.test(name)) return null;
    const value = inline ?? (valued.test(name) ? args[++index] : "");
    parsed.options.set(name, [...(parsed.options.get(name) ?? []), value ?? ""]);
  }
  return parsed;
}

export type NamedFilesRunner = "cargo" | "pytest" | "unittest" | "bun" | "vitest";

/** Options that keep a runner from naming the tests that passed, or name them elsewhere. */
const UNNAMED = /^(?:-[a-z]*q[a-z]*|--quiet|--silent|--dots|--only-failures|--reporter)$/;

/**
 * The runner of a command that takes test files at its end and runs all of each, when
 * its text says so and the runner names the tests that pass. Options of the runner can
 * then follow the files.
 */
export function namedFilesRunner(template: string): NamedFilesRunner | undefined {
  const text = /^([^{}]*)\s\{files\}\s*$/.exec(template.trim())?.[1];
  if (!text) return undefined;
  let rest = text.replace(/^uv\s+run\s+(?:--(?:group|extra)\s+[\w.-]+\s+)+/, "uv run ");
  while (WRAPPER.test(rest)) rest = rest.replace(WRAPPER, "");
  const [program, ...args] = words(rest) ?? [];
  const [runner, options]: [NamedFilesRunner | undefined, string[]] =
    program === "pytest" || program === "unittest"
      ? [program, args]
      : program === "cargo" && args[0] === "test"
        ? ["cargo", args.slice(1)]
        : program === "bun" && args[0] === "test"
          ? ["bun", args.slice(1)]
          : program === "vitest" && args[0] === "run"
            ? ["vitest", args.slice(1)]
            : [undefined, []];
  if (!runner || options.includes("--")) return undefined;
  const parsed = read(options, runner === "bun" || runner === "vitest" ? "script" : runner);
  if (!parsed || parsed.named.length > 0) return undefined;
  for (const [name, values] of parsed.options) {
    // The one reporter of Vitest that names each test as it ends.
    if (runner === "vitest" && name === "--reporter" && values.every((one) => one === "verbose"))
      continue;
    if (UNNAMED.test(name)) return undefined;
  }
  return runner;
}

/** Whether a word that names a file or folder, from the command's own folder, holds this one. */
function holds(cwd: string, word: string, file: string): boolean {
  const target = path.posix.normalize(path.posix.join(cwd, word)).replace(/\/$/, "");
  return target === "." || file === target || file.startsWith(`${target}/`);
}

function cargoCovers(
  args: string[],
  cwd: string,
  file: TestFile,
  nextest = false,
): boolean | undefined {
  const run = file.run;
  if (!run) return undefined;
  const parsed = read(args.slice(1), "cargo");
  if (!parsed) return undefined;
  const { named, options } = parsed;
  const targets = options.get("--test") ?? [];
  // A plain word filters by test name.
  if (named.length > 0 || options.has("--manifest-path")) return undefined;
  const own = /\s-p\s+(\S+)/.exec(run.command)?.[1];
  const packages = [...(options.get("-p") ?? []), ...(options.get("--package") ?? [])];
  // A folder further down may be a workspace of its own.
  if (cwd !== run.cwd) return false;
  // It leaves documentation examples out.
  if (nextest && run.doctests) return false;
  if (packages.length > 0) {
    if (!packages.includes(own ?? "")) return false;
  } else if (!options.has("--workspace") && !options.has("--all")) {
    // At a workspace's root Cargo may run only its default members.
    return undefined;
  }
  if (targets.length > 0) return targets.includes(run.args[1] ?? "");
  return run.byDefault || options.has("--all-features");
}

function pythonCovers(
  program: "pytest" | "unittest",
  args: string[],
  cwd: string,
  file: TestFile,
): boolean | undefined {
  const parsed = read(args, program);
  if (!parsed) return undefined;
  if (program === "unittest") {
    const { named } = parsed;
    if (named.length === 0 || named[0] === "discover") return undefined;
    return named.some((word) =>
      word.endsWith(".py")
        ? holds(cwd, word, file.file)
        : path.posix.join(cwd, `${word.replaceAll(".", "/")}.py`) === file.file,
    );
  }
  // `a_test.py::test_one` runs a part of it.
  const paths = parsed.named.filter((word) => !word.includes("::"));
  if (parsed.named.length > 0) {
    if (paths.some((word) => path.posix.join(cwd, word) === file.file)) return true;
    if (!paths.some((word) => holds(cwd, word, file.file))) return false;
    // A run of its folder may pass a file over that runs when it is named.
    return file.run?.uncollected ? undefined : true;
  }
  if (cwd !== "." && !file.file.startsWith(`${cwd}/`)) return false;
  return file.run?.cwd === cwd && file.run.byDefault ? true : undefined;
}

/**
 * Whether the command runs this test file: true or false when its text says
 * so, undefined when it does not.
 */
export function commandCovers(command: string, file: TestFile): boolean | undefined {
  let cwd = ".";
  let text = command.trim();
  const folder = /^cd\s+([\w@%+=:,./-]+)\s*&&\s*/.exec(text);
  if (folder) {
    cwd = path.posix.normalize(folder[1]!).replace(/\/$/, "");
    text = text.slice(folder[0].length);
  }
  while (WRAPPER.test(text)) text = text.replace(WRAPPER, "");
  const [program, ...args] = words(text) ?? [];
  if (!program) return undefined;
  if (program === "cargo") {
    if (file.runner !== "cargo") return false;
    if (args[0] === "nextest" && args[1] === "run") {
      return cargoCovers(args.slice(1), cwd, file, true);
    }
    return args[0] === "test" ? cargoCovers(args, cwd, file) : undefined;
  }
  if (program === "pytest" || program === "unittest") {
    return file.runner === "python" ? pythonCovers(program, args, cwd, file) : false;
  }
  const script =
    program === "bun" && args[0] === "test"
      ? args.slice(1)
      : program === "vitest" || program === "jest"
        ? args.filter((word, index) => !(index === 0 && word === "run"))
        : // A task that takes test files, such as `mise run test:files -- a.test.ts`.
          /^(?:mise|npm|pnpm|yarn|bun|just|make)$/.test(program) &&
            args.some((word) => /^test:?files$/.test(word)) &&
            args.includes("--")
          ? args.slice(args.indexOf("--") + 1)
          : undefined;
  if (!script || file.runner === "python" || file.runner === "cargo") return undefined;
  const parsed = read(script, "script");
  if (!parsed || parsed.options.has("--cwd") || parsed.options.has("--dir")) return undefined;
  // A path that names the whole file; a shorter word is a filter.
  return parsed.named.some(
    (word) => /\.[cm]?[jt]sx?$/.test(word) && path.posix.join(cwd, word) === file.file,
  )
    ? true
    : undefined;
}

/** The languages whose test tools a command's text names. */
function languagesOf(command: string): { python: boolean; rust: boolean; script: boolean } {
  return {
    python: /\b(?:pytest|unittest|tox|nox|manage\.py|python[\d.]*)\b/.test(command),
    rust: /\b(?:cargo|nextest)\b/.test(command),
    script: /\b(?:bun|bunx|vitest|jest|mocha|ava|node|deno|npm|npx|pnpm|yarn|playwright)\b/.test(
      command,
    ),
  };
}

/** Whether a command that runs named test files is for this file, when its text says. */
export function filesCommandFits(command: string, file: TestFile | undefined): boolean {
  const { python, rust, script } = languagesOf(command);
  // `make test`, `mise run …` and a project's own script say nothing, and a
  // file that does not exist has a fault of its own to report.
  if (!file || (!python && !rust && !script) || file.runner === "other") return true;
  if (file.runner === "python") return python;
  // Cargo takes no file, only the target the scan read from the manifest.
  if (file.runner === "cargo") return false;
  return script;
}

/**
 * Whether the command for the full suite runs a file its text does not name.
 * One that says nothing stands for the JavaScript tests only: a test of another
 * language needs its tool in the text, or a project rule that says what the
 * suite covers.
 */
export function fullSuiteCovers(command: string, file: TestFile): boolean {
  const covers = commandCovers(command, file);
  if (covers !== undefined) return covers;
  const { python, rust, script } = languagesOf(command);
  if (file.runner === "bun") return script || (!python && !rust);
  if (file.runner === "python") return python;
  if (file.runner !== "cargo" || !rust) return false;
  return !file.run?.doctests || /\bcargo\s+(?:\+\S+\s+)?test\b/.test(command);
}
