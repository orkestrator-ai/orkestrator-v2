/**
 * Which commands of an outside ticket may run without anyone's say.
 *
 * A Linear or GitHub issue is written by whoever can file one, and a command
 * it names would run in a shell of the user's machine. So its text is data: a
 * command from it runs only when the project itself declares it, or when it is
 * plainly a test, lint or build of this repository, spelled without anything a
 * shell expands and with only options that cannot name code or a program to
 * run. This is an allow-list on purpose: what it does not know is refused and
 * reported as a gap.
 */

/** Script names that say they test, check or build. */
const TEST_SCRIPT =
  /^(?:tests?|specs?|unit|integration|e2e|smoke|lint|fmt|format|type-?check|types?|check|checks|ci|verify|validate|build|coverage|guards?)$/;
/** Script names that change something outside the repository, whatever else they say. */
const OUTWARD_SCRIPT =
  /^(?:deploy|publish|release|push|upload|install|prod|production|migrate|seed|reset|login|sign)$/;

/** Options that only shape a run or its output, for every tool below. */
const PLAIN_OPTION =
  /^(?:-[aiqsvVx]|-vv+|-race|-short|-count=\d+|-j\d*|--(?:all|all-features|all-targets|bail|cached|check|ci|color|colors|coverage|continue|fail-fast|frozen|info|list-different|locked|no-cache|no-color|no-coverage|no-daemon|no-fail-fast|noEmit|offline|only-failures|parallel(?:=\d+)?|pretty|quiet|release|run|runInBand|silent|stacktrace|staged|strict|verbose|watch=false|watchAll=false|workspace|workspaces|max-warnings(?:=\d+)?|maxfail=\d+|tb=[a-z]+|reporter=(?:basic|default|dot|json|junit|line|list|min|spec|verbose)))$/;

/** One word of a tox environment's or nox session's name: what it tests, or a Python version. */
const SESSION_WORD = /^(?:(?:py|pypy|python)?\d*(?:\.\d+)*)$/;

const JS_TOOLS =
  "ava biome cypress eslint jest mocha oxfmt oxlint playwright prettier stylelint tsc vitest vue-tsc";
const PYTHON_TOOLS = "black flake8 isort mypy pylint pyright pytest ruff";
const RUBY_TOOLS = "rspec rubocop standardrb";
const OTHER_TOOLS =
  "actionlint ctest gofmt hadolint markdownlint phpstan phpunit pre-commit shellcheck yamllint";
const words = (list: string): Set<string> => new Set(list.split(" "));
const JS = words(JS_TOOLS);
const PYTHON = words(PYTHON_TOOLS);
const RUBY = words(RUBY_TOOLS);
const TOOLS = words(`${JS_TOOLS} ${PYTHON_TOOLS} ${RUBY_TOOLS} ${OTHER_TOOLS}`);

/** Tools whose next word is a subcommand, with the ones that only test, check or build. */
const SUBCOMMANDS: Record<string, Set<string>> = {
  biome: words("check ci format lint"),
  cargo: words("build check clippy fmt test"),
  cypress: words("run"),
  dart: words("analyze format test"),
  deno: words("check fmt lint test"),
  dotnet: words("build format test"),
  flutter: words("analyze test"),
  go: words("build fmt test vet"),
  "golangci-lint": words("run"),
  mix: words("format test"),
  playwright: words("test"),
  "pre-commit": words("run"),
  ruff: words("check format"),
  swift: words("build test"),
};
/** Build tools that take a list of tasks, every one of which has to be harmless. */
const TASKS: Record<string, Set<string>> = {
  gradle: words("assemble build check clean lint test"),
  mvn: words("clean compile package test verify"),
};
const SCRIPT_RUNNERS = words("bun composer just make mise npm pnpm rake task turbo yarn");

/** A word no shell expands into something else and no tool reads as a place outside the repository. */
const SAFE_WORD = /^[\w.,:/*@+=-]+$/;

/** A path or pattern inside the repository, or a plain name. */
export function insideRepository(word: string): boolean {
  return (
    /^[\w.*][\w.,:/*@+-]*$/.test(word) &&
    !/(?:^|\/)\.\.(?:\/|$)/.test(word) &&
    !/:\/\/|^data:/i.test(word)
  );
}

/** Whether a word names a file or folder, and not another program or task. */
const namesPath = (word: string): boolean =>
  insideRepository(word) && (/\//.test(word) || /\.\w+$/.test(word));

const option = (word: string): boolean => PLAIN_OPTION.test(word);

function isTestScript(name: string): boolean {
  const parts = name.split(/[:./_-]/).filter(Boolean);
  return (
    /^[\w][\w:./@-]*$/.test(name) &&
    insideRepository(name) &&
    (TEST_SCRIPT.test(name) || parts.some((part) => TEST_SCRIPT.test(part))) &&
    !parts.some((part) => OUTWARD_SCRIPT.test(part))
  );
}

/** "npm run lint", "mise run test:files -- src/a.test.ts", "make check". */
function isScriptRun(program: string, args: string[]): boolean {
  let rest = args;
  while (/^--(?:cwd|prefix|filter|workspace)$/.test(rest[0] ?? "") || rest[0] === "-C") {
    if (!insideRepository(rest[1] ?? "")) return false;
    rest = rest.slice(2);
  }
  while (rest[0] !== undefined && option(rest[0])) rest = rest.slice(1);
  if (/^(?:run|run-script)$/.test(rest[0] ?? "")) {
    if (program === "make" || program === "just" || program === "rake" || program === "task") {
      return false;
    }
    rest = rest.slice(1);
    if (/^--(?:cwd|prefix|filter|workspace)$/.test(rest[0] ?? "")) {
      if (!insideRepository(rest[1] ?? "")) return false;
      rest = rest.slice(2);
    }
  } else if (program === "mise") {
    return false;
  } else if (
    /^(?:npm|pnpm|yarn|bun|composer)$/.test(program) &&
    !/^(?:test|t)$/.test(rest[0] ?? "")
  ) {
    // `yarn lint` runs a script, and so may `npm publish-check`; only the plain names are known.
    if (program === "npm" || program === "bun" || !TEST_SCRIPT.test(rest[0] ?? "")) return false;
  }
  const [name, ...given] = rest;
  if (program === "npm" && name === "t") return given.length === 0;
  if (!name || !isTestScript(name)) return false;
  // Some scripts run what they are given, so a script gets files and plain
  // options, never another program's name.
  let separated = false;
  return given.every((word) => {
    if (word === "--") {
      const first = !separated;
      separated = true;
      return first;
    }
    return option(word) || namesPath(word);
  });
}

/**
 * "tox -e py312,lint", "nox -s tests-3.12". Their sessions are the project's
 * own programs, and one may publish or deploy. So each has to be named, in
 * words that all say test, check, build or a Python version: any other session,
 * and a bare `nox`, which runs every one, takes a project declaration.
 */
function isSessionRun(program: string, args: string[]): boolean {
  const split = args.indexOf("--");
  const own = split < 0 ? args : args.slice(0, split);
  const passed = split < 0 ? [] : args.slice(split + 1);
  if (!passed.every((word) => option(word) || namesPath(word))) return false;
  const isSession = (name: string): boolean =>
    name.split(/[-_]/).every((part) => TEST_SCRIPT.test(part) || SESSION_WORD.test(part)) &&
    /\w/.test(name);
  const selector = program === "tox" ? /^-e$/ : /^-[es]$/;
  let sessions = 0;
  for (let index = 0; index < own.length; index += 1) {
    if (!selector.test(own[index]!)) {
      if (option(own[index]!) || (program === "tox" && index === 0 && own[0] === "run")) continue;
      return false;
    }
    const start = index + 1;
    while (index + 1 < own.length && !own[index + 1]!.startsWith("-")) {
      index += 1;
      if (!own[index]!.split(",").every(isSession)) return false;
      // tox takes one list; what follows it is no session.
      if (program === "tox") break;
    }
    if (index < start) return false;
    sessions += 1;
  }
  return sessions > 0 || program === "tox";
}

function isToolRun(given: string[]): boolean {
  let [program = "", ...args] = given;
  program = program.replace(/^\.\/(?=(?:gradlew|mvnw)$)/, "");
  if (program === "gradlew" || program === "mvnw") program = program === "mvnw" ? "mvn" : "gradle";
  if (program === "git") return args.join(" ") === "diff --check";
  if (program === "tox" || program === "nox") return isSessionRun(program, args);
  const tasks = Object.hasOwn(TASKS, program) ? TASKS[program] : undefined;
  if (tasks) {
    const named = args.filter((word) => !option(word));
    return named.length > 0 && named.every((word) => tasks.has(word));
  }
  if (Object.hasOwn(SUBCOMMANDS, program)) {
    if (!SUBCOMMANDS[program]!.has(args[0] ?? "")) return false;
    args = args.slice(1);
  } else if (!TOOLS.has(program)) {
    return false;
  }
  const valued = program === "tsc" || program === "vue-tsc" ? /^(?:-p|--project)$/ : undefined;
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index]!;
    if (valued?.test(word)) {
      index += 1;
      if (!insideRepository(args[index] ?? "")) return false;
    } else if (word.startsWith("-") ? !option(word) && word !== "--" : !insideRepository(word)) {
      return false;
    }
  }
  return true;
}

function isRoutinePart(part: string): boolean {
  let given = part.split(" ").filter(Boolean);
  if (given.length === 0 || !given.every((word) => SAFE_WORD.test(word))) return false;
  if (given[0] === "cd") return given.length === 2 && insideRepository(given[1]!);
  if (/^CI=(?:1|true)$/.test(given[0]!)) given = given.slice(1);
  const [first = "", second = "", third = ""] = given;
  if (/^python[\d.]*$/.test(first) && second === "-m") {
    if (third === "unittest") {
      return given.slice(3).every((word) => option(word) || insideRepository(word));
    }
    return PYTHON.has(third) && isToolRun(given.slice(2));
  }
  // These run a tool of the project's own, or one published under a name its makers hold.
  if (first === "npx" || first === "bunx") return JS.has(second) && isToolRun(given.slice(1));
  if (/^(?:pnpm|yarn)$/.test(first) && second === "exec") {
    return JS.has(third) && isToolRun(given.slice(2));
  }
  if (/^(?:uv|poetry|pipenv)$/.test(first) && second === "run") {
    return PYTHON.has(third) && isToolRun(given.slice(2));
  }
  if (first === "bundle" && second === "exec") return RUBY.has(third) && isToolRun(given.slice(2));
  if (isToolRun(given)) return true;
  return SCRIPT_RUNNERS.has(first) && isScriptRun(first, given.slice(1));
}

/** Whether a command is plainly a routine test, check or build of this repository. */
export function isRoutineTestCommand(command: string): boolean {
  if (/[\r\n\t]/.test(command)) return false;
  const parts = command.split(" && ");
  return parts.every(isRoutinePart) && !parts.at(-1)!.trim().startsWith("cd ");
}
