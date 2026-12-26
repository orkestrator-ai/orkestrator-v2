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
/** Options that choose tests by something other than their file. */
const FILTERS =
  /^(?:-k|-m|-t|--lf|--last-failed|--ff|--deselect|--ignore|--ignore-glob|--testNamePattern|--test-name-pattern|--grep|--changed|--shard|--related|--onlyChanged|-o|--co|--collect-only|--exclude|--skip|--ignored|--no-run|--lib|--bins?|--doc|--examples?|--benches|--bench|-E|--filter-expr|--partition)(?:=|$)/;
/** Options whose next word is their value. */
const VALUED: Record<string, RegExp> = {
  cargo:
    /^(?:-p|--package|--test|--features|-F|--target|--target-dir|--profile|--manifest-path|-j|--jobs|--color)$/,
  pytest:
    /^(?:-n|-c|-p|-W|--maxfail|--rootdir|--confcutdir|--cov|--cov-report|--tb|--junitxml|--junit-xml|--timeout|--durations|--log-level|--log-cli-level)$/,
  unittest: /^(?:-s|--start-directory|-p|--pattern|--top-level-directory)$/,
  script:
    /^(?:-c|--config|--timeout|--reporter|--project|--preload|-r|--maxWorkers|--max-workers)$/,
};

interface Parsed {
  named: string[];
  options: Map<string, string[]>;
}

/** The options and the plain words; null when one narrows the run in its own way. */
function read(args: string[], valued: RegExp): Parsed | null {
  const parsed: Parsed = { named: [], options: new Map() };
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    // What follows goes to the test program and may filter by name.
    if (word === "--") return index === args.length - 1 ? parsed : null;
    if (!word.startsWith("-")) {
      parsed.named.push(word);
      continue;
    }
    if (FILTERS.test(word) && !valued.test(word)) return null;
    const [name, inline] = word.split(/=(.*)/s) as [string, string | undefined];
    const value = inline ?? (valued.test(name) ? args[++index] : "");
    parsed.options.set(name, [...(parsed.options.get(name) ?? []), value ?? ""]);
  }
  return parsed;
}

/** Whether a word that names a file or folder, from the command's own folder, holds this one. */
function holds(cwd: string, word: string, file: string): boolean {
  const target = path.posix.normalize(path.posix.join(cwd, word)).replace(/\/$/, "");
  return target === "." || file === target || file.startsWith(`${target}/`);
}

function cargoCovers(args: string[], cwd: string, file: TestFile): boolean | undefined {
  const run = file.run;
  if (!run) return undefined;
  const parsed = read(args.slice(1), VALUED.cargo!);
  if (!parsed) return undefined;
  const { named, options } = parsed;
  const targets = options.get("--test") ?? [];
  // A plain word filters by test name.
  if (named.length > 0 || options.has("--manifest-path")) return undefined;
  const own = /\s-p\s+(\S+)/.exec(run.command)?.[1];
  const packages = [...(options.get("-p") ?? []), ...(options.get("--package") ?? [])];
  const inside = cwd === run.cwd || run.cwd === "." || cwd.startsWith(`${run.cwd}/`);
  if (!inside) return false;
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
  const parsed = read(args, VALUED[program]!);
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
  if (parsed.named.length > 0) return paths.some((word) => holds(cwd, word, file.file));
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
    if (args[0] === "nextest" && args[1] === "run") return cargoCovers(args.slice(1), cwd, file);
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
  const parsed = read(script, VALUED.script!);
  if (!parsed || parsed.options.has("--cwd") || parsed.options.has("--dir")) return undefined;
  // A path that names the whole file; a shorter word is a filter.
  return parsed.named.some(
    (word) => /\.[cm]?[jt]sx?$/.test(word) && path.posix.join(cwd, word) === file.file,
  )
    ? true
    : undefined;
}

/** What language a command that runs named test files is for, when its text says. */
export function filesCommandFits(command: string, file: TestFile | undefined): boolean {
  const python = /\b(?:pytest|unittest|tox|nox|manage\.py|python[\d.]*)\b/.test(command);
  const rust = /\b(?:cargo|nextest)\b/.test(command);
  const script =
    /\b(?:bun|bunx|vitest|jest|mocha|ava|node|deno|npm|npx|pnpm|yarn|playwright)\b/.test(command);
  // `make test`, `mise run …` and a project's own script say nothing.
  if ((!python && !rust && !script) || file?.runner === "other") return true;
  if (file?.runner === "python") return python;
  if (file?.runner === "cargo") return rust;
  return script;
}
