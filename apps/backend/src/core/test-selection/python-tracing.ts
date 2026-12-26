/**
 * Finds a repository's Python tests, what each one imports and how the project
 * runs it, by reading files only: neither Python nor the project's packages
 * have to be installed.
 *
 * {@link createPythonTracer} runs inside the environment beside the scan
 * (`scanner.ts`), so it is self-contained: only its arguments, Node built-ins
 * reached through `req`, and the `Bun` global.
 */
import type { ImportTracer } from "../import-tracing.js";

/** How one test file runs with its project's own tools. */
export interface TestFileRun {
  /** The command, with `{files}` where {@link args} go. */
  command: string;
  /** The directory it runs in, from the repository root. */
  cwd: string;
  /** What names this file to the command. Empty when the command alone runs it. */
  args: string[];
  /** Whether the command runs this file without naming any. */
  byDefault: boolean;
  /** Set when a run of the folder it is in leaves it out, or may do so. */
  uncollected?: true;
  /** Set for a Rust file with documentation examples, which not every runner runs. */
  doctests?: true;
}

export interface PythonTracer {
  tests: string[];
  isPythonFile(file: string): boolean;
  isTestFile(file: string): boolean;
  /** The files this one imports; `packages` are the imports from outside the repository. */
  dependenciesOf(file: string): { deps: string[]; incomplete: boolean; packages: string[] };
  /** The `conftest.py` files pytest loads for a test. */
  conftestsOf(test: string): string[];
  /** The directory of the project a file belongs to. */
  projectOf(file: string): string;
  runOf(test: string): TestFileRun;
  /** What a project's settings hold that could not be used, in sentences. */
  problems(): string[];
}

export function createPythonTracer(
  root: string,
  req: any,
  tracer: Pick<ImportTracer, "repositoryFiles" | "isRepositoryFile" | "readRepositoryText">,
  /** Files the change removed. A test that still imports one of them has to run. */
  removed: readonly string[] = [],
): PythonTracer {
  const fs = req("node:fs");
  const path = req("node:path");
  const posix = path.posix;
  const { isRepositoryFile } = tracer;
  const texts = new Map<string, string>();
  const read = (file: string): string => {
    let text = texts.get(file);
    if (text === undefined) {
      text = (isRepositoryFile(file) ? tracer.readRepositoryText(file) : null) ?? "";
      texts.set(file, text);
    }
    return text;
  };
  const join = (directory: string, name: string): string =>
    posix.normalize(posix.join(directory, name));
  /** The directory and everything above it, nearest first. */
  const upwards = (directory: string): string[] => {
    const found = [directory];
    while (found[found.length - 1] !== ".") found.push(posix.dirname(found[found.length - 1]!));
    return found;
  };

  const isPythonFile = (file: string): boolean => file.endsWith(".py");
  const pythonFiles = tracer.repositoryFiles.filter(isPythonFile);
  /** Every directory with Python code under it. */
  const directories = new Set<string>();
  const removedModules = new Set(removed.filter(isPythonFile));
  for (const file of [...pythonFiles, ...removedModules]) {
    for (const directory of upwards(posix.dirname(file))) {
      if (directories.has(directory)) break;
      directories.add(directory);
    }
  }

  // ------------------------------------------------------------------ projects
  interface Project {
    directory: string;
    manifest: any;
    /** Folders its modules are imported from. */
    sources: string[];
    testPaths: string[];
    testPatterns: string[];
    /** Whether its settings leave out tests that lie in its test folders. */
    narrowed: boolean;
    runner?: "pytest" | "unittest" | "django";
  }
  const projects = new Map<string, Project>();
  const STRONG = ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "manage.py"];
  const WEAK = ["pytest.ini", "tox.ini", "requirements.txt"];
  const projectDirectories = new Map<string, string>();
  function projectDirectoryOf(directory: string): string {
    const known = projectDirectories.get(directory);
    if (known !== undefined) return known;
    const above = upwards(directory);
    const holding = (names: string[]): string | undefined =>
      above.find((entry) => names.some((name) => isRepositoryFile(join(entry, name))));
    const found = holding(STRONG) ?? holding(WEAK) ?? ".";
    projectDirectories.set(directory, found);
    return found;
  }
  /** A key of an INI file, whose value may go on over indented lines. */
  function iniWords(text: string, section: string, key: string): string[] {
    const lines = text.split(/\r?\n/);
    const start = lines.findIndex((line) => line.trim() === `[${section}]`);
    if (start < 0) return [];
    const found: string[] = [];
    let inside = false;
    for (const line of lines.slice(start + 1)) {
      if (line.startsWith("[")) break;
      const entry = /^([\w.-]+)\s*[=:]\s*(.*)$/.exec(line);
      if (entry) inside = entry[1] === key;
      if (inside) found.push(...(entry ? entry[2]! : line).replace(/#.*$/, "").split(/[\s,]+/));
    }
    return found.filter(Boolean);
  }
  const words = (value: unknown): string[] =>
    typeof value === "string"
      ? value.split(/[\s,]+/).filter(Boolean)
      : Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
  function projectAt(directory: string): Project {
    const known = projects.get(directory);
    if (known) return known;
    let manifest: any = {};
    try {
      manifest = (globalThis as any).Bun.TOML.parse(read(join(directory, "pyproject.toml"))) ?? {};
    } catch {
      // Without a readable manifest the defaults apply.
    }
    const settings =
      manifest.tool?.pytest?.ini_options ??
      manifest.tool?.pytest ??
      ({} as Record<string, unknown>);
    const configured = (key: string): string[] => [
      ...words(settings[key]),
      ...iniWords(read(join(directory, "pytest.ini")), "pytest", key),
      ...iniWords(read(join(directory, "tox.ini")), "pytest", key),
      ...iniWords(read(join(directory, "setup.cfg")), "tool:pytest", key),
    ];
    const setuptools = manifest.tool?.setuptools ?? {};
    const poetry: unknown[] = Array.isArray(manifest.tool?.poetry?.packages)
      ? manifest.tool.poetry.packages
      : [];
    const sources = [
      ...configured("pythonpath"),
      ...words(setuptools.packages?.find?.where),
      ...words(setuptools["package-dir"]?.[""]),
      ...poetry.flatMap((entry: any) => words(entry?.from)),
      ...iniWords(read(join(directory, "setup.cfg")), "options.packages.find", "where"),
      "src",
      ".",
    ];
    const project: Project = {
      directory,
      manifest,
      sources: [...new Set(sources.map((entry) => join(directory, entry)))].filter(
        (entry) => !entry.startsWith(".."),
      ),
      testPaths: configured("testpaths").map((entry) => join(directory, entry)),
      testPatterns: configured("python_files"),
      narrowed:
        configured("norecursedirs").length > 0 ||
        configured("addopts").some((option) =>
          /^["']?(?:-[km]|--(?:ignore|ignore-glob|deselect|lf|last-failed)\b)/.test(option),
        ),
    };
    projects.set(directory, project);
    return project;
  }
  const projectOf = (file: string): string => projectDirectoryOf(posix.dirname(file));

  // --------------------------------------------------------------------- tests
  const matches = (name: string, pattern: string): boolean =>
    new RegExp(
      `^${pattern
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".")}$`,
    ).test(name);
  const testCache = new Map<string, boolean>();
  function isTestFile(file: string): boolean {
    if (!isPythonFile(file)) return false;
    let test = testCache.get(file);
    if (test === undefined) {
      const name = posix.basename(file);
      const patterns = projectAt(projectOf(file)).testPatterns;
      test =
        /^test_.*\.py$|_test\.py$/.test(name) ||
        patterns.some((pattern) => matches(name, pattern)) ||
        // `test.py` may be a script and `testing.py` a helper, so these have to hold a test.
        (/^tests?.*\.py$/.test(name) &&
          /^\s*(?:async\s+)?def test|^class \w*Test\w*\(.*Test(?:Case)?\b/m.test(read(file)));
      testCache.set(file, test);
    }
    return test;
  }
  const tests = pythonFiles.filter(isTestFile);

  // ------------------------------------------------------------------- imports
  interface Statement {
    /** Leading dots: 0 for an absolute import. */
    level: number;
    module: string;
    /** Imported names; null for `import module`. `*` stands for all of them. */
    names: Array<{ name: string; as: string }> | null;
  }
  const statementCache = new Map<string, Statement[]>();
  function statementsOf(file: string): Statement[] {
    const known = statementCache.get(file);
    if (known) return known;
    const text = read(file)
      .replace(/("""|''')[\s\S]*?\1/g, '""')
      .replace(/#.*$/gm, "")
      .replace(/\\\r?\n/g, " ");
    const found: Statement[] = [];
    const statement =
      /^[ \t]*(?:\w[^\n:]*:[ \t]*)?(?:from[ \t]+(\.*)[ \t]*([\w.]*)[ \t]+import[ \t]+(?:\(([^)]*)\)|([^\n;]+))|import[ \t]+([\w. \t,]+))/gm;
    for (const match of text.matchAll(statement)) {
      if (match[5] !== undefined) {
        for (const part of match[5].split(",")) {
          const module = part.trim().split(/\s+/)[0]!;
          if (module) found.push({ level: 0, module, names: null });
        }
        continue;
      }
      const names = (match[3] ?? match[4] ?? "")
        .split(",")
        .map((part) => part.trim().split(/\s+/))
        .filter((part) => part[0])
        .map((part) => ({ name: part[0]!, as: part[2] ?? part[0]! }));
      found.push({ level: match[1]!.length, module: match[2]!, names });
    }
    statementCache.set(file, found);
    return found;
  }

  /** Folders that hold a top-level package, wherever they are in the repository. */
  const packageRoots = new Set<string>();
  for (const file of pythonFiles) {
    if (posix.basename(file) !== "__init__.py") continue;
    const parent = posix.dirname(posix.dirname(file));
    if (!isRepositoryFile(join(parent, "__init__.py"))) packageRoots.add(parent);
  }
  const rootsCache = new Map<string, string[]>();
  /** Where an absolute import in a file of this directory is looked up, nearest first. */
  function rootsFor(directory: string): string[] {
    const known = rootsCache.get(directory);
    if (known) return known;
    const shared = (other: string): number => {
      const [left, right] = [directory.split("/"), other.split("/")];
      let length = 0;
      while (length < left.length && left[length] === right[length]) length += 1;
      return length;
    };
    const near = upwards(directory).find((entry) => !isRepositoryFile(join(entry, "__init__.py")));
    const found = [
      ...new Set([
        directory,
        ...(near === undefined ? [] : [near]),
        ...projectAt(projectDirectoryOf(directory)).sources,
        ...[...packageRoots].sort((left, right) => shared(right) - shared(left)),
        ".",
      ]),
    ];
    rootsCache.set(directory, found);
    return found;
  }
  /** The file a module path names under a folder; a folder without one is a namespace. */
  function moduleAt(base: string): string | null {
    const files = [`${base}.py`, join(base, "__init__.py")];
    return (
      files.find((file) => isRepositoryFile(file)) ??
      files.find((file) => removedModules.has(file)) ??
      null
    );
  }
  /** The path of a module without its extension, or null for one from outside. */
  function locate(statement: Statement, file: string): string | null {
    const directory = posix.dirname(file);
    const parts = statement.module.replaceAll(".", "/");
    if (statement.level > 0) {
      const from = posix.join(directory, ...Array<string>(statement.level - 1).fill(".."));
      const base = parts ? join(from, parts) : posix.normalize(from);
      return base.startsWith("..") ? null : base;
    }
    const bases = rootsFor(directory).map((entry) => join(entry, parts));
    const present = (base: string): boolean => {
      const file = moduleAt(base);
      return file !== null && isRepositoryFile(file);
    };
    return (
      bases.find(present) ??
      bases.find((base) => moduleAt(base) !== null) ??
      bases.find((base) => base !== "." && directories.has(base)) ??
      null
    );
  }
  /** The files a name of a package comes from when its `__init__.py` takes it from elsewhere. */
  function reexported(init: string, name: string, depth: number): string[] {
    if (depth > 3) return [];
    const found: string[] = [];
    for (const statement of statementsOf(init)) {
      const entry = statement.names?.find((one) => one.as === name || one.name === "*");
      if (!entry) continue;
      const base = locate(statement, init);
      if (base === null) continue;
      const own = entry.name === "*" ? null : moduleAt(join(base, entry.name));
      const target = own ?? moduleAt(base);
      if (!target || target === init) continue;
      found.push(target);
      if (!own && target.endsWith("__init__.py")) {
        found.push(...reexported(target, entry.name === "*" ? name : entry.name, depth + 1));
      }
    }
    return found;
  }
  const dependencyCache = new Map<
    string,
    { deps: string[]; incomplete: boolean; packages: string[] }
  >();
  function dependenciesOf(file: string): {
    deps: string[];
    incomplete: boolean;
    packages: string[];
  } {
    const known = dependencyCache.get(file);
    if (known) return known;
    const deps = new Set<string>();
    const packages = new Set<string>();
    for (const statement of statementsOf(file)) {
      const base = locate(statement, file);
      if (base === null) {
        if (statement.level === 0) packages.add(statement.module.split(".")[0]!);
        continue;
      }
      const target = moduleAt(base);
      if (target) deps.add(target);
      // Importing `a.b.c` runs `a` and `a.b` first.
      const parts = statement.module.split(".").filter(Boolean).length;
      let parent = posix.dirname(base);
      for (let index = 1; index < parts; index += 1, parent = posix.dirname(parent)) {
        const init = join(parent, "__init__.py");
        if (isRepositoryFile(init)) deps.add(init);
      }
      for (const { name } of statement.names ?? []) {
        const submodule = name === "*" ? null : moduleAt(join(base, name));
        if (submodule) deps.add(submodule);
        else if (target?.endsWith("__init__.py")) {
          for (const origin of reexported(target, name, 0)) deps.add(origin);
        }
      }
    }
    deps.delete(file);
    const result = {
      deps: [...deps],
      incomplete:
        /\b(?:importlib|__import__|runpy|subprocess|multiprocessing)\b|\bos\.(?:system|exec|spawn|popen)/.test(
          read(file),
        ),
      packages: [...packages],
    };
    dependencyCache.set(file, result);
    return result;
  }

  const conftestsOf = (test: string): string[] =>
    upwards(posix.dirname(test))
      .map((directory) => join(directory, "conftest.py"))
      .filter((file) => file !== test && isRepositoryFile(file));

  // ------------------------------------------------------------------- running
  const present = (relative: string): boolean => fs.existsSync(path.join(root, relative));
  const quote = (value: string): string =>
    /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;
  const testsOf = (directory: string): string[] =>
    tests.filter((test) => projectOf(test) === directory);
  function runnerOf(project: Project): NonNullable<Project["runner"]> {
    if (project.runner) return project.runner;
    const at = (name: string): string => read(join(project.directory, name));
    const own = testsOf(project.directory);
    const declares =
      project.manifest.tool?.pytest !== undefined ||
      isRepositoryFile(join(project.directory, "pytest.ini")) ||
      /^\[(?:tool:)?pytest\]/m.test(`${at("setup.cfg")}\n${at("tox.ini")}`) ||
      own.some((test) => conftestsOf(test).length > 0) ||
      tracer.repositoryFiles.some(
        (file) =>
          /(?:^|\/)(?:pyproject\.toml|setup\.py|setup\.cfg|Pipfile|[\w-]*requirements[\w-]*\.(?:txt|in)|requirements\/[\w-]+\.(?:txt|in))$/.test(
            file,
          ) &&
          projectOf(file) === project.directory &&
          /\bpytest\b/.test(read(file)),
      ) ||
      own.some((test) => dependenciesOf(test).packages.includes("pytest"));
    project.runner = declares
      ? "pytest"
      : isRepositoryFile(join(project.directory, "manage.py"))
        ? "django"
        : own.some((test) => /\bunittest\b|\bTestCase\b/.test(read(test)))
          ? "unittest"
          : "pytest";
    return project.runner;
  }
  /** Where pytest is declared when the tool that runs it does not install it by default. */
  const problems = new Set<string>();
  function uvOptions({ manifest, directory }: Project): string {
    // The name comes from the project's file and goes into a command.
    const option = (kind: "group" | "extra", name: string): string => {
      if (/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i.test(name)) return `--${kind} ${name} `;
      problems.add(
        `${join(directory, "pyproject.toml")} declares pytest under a ${kind} whose name uv does not accept, so its tests run without that ${kind}.`,
      );
      return "";
    };
    const named = (groups: any): string | undefined =>
      Object.keys(groups ?? {}).find((group) =>
        words(groups[group]).some((entry) => /^pytest\b/.test(entry)),
      );
    if (words(manifest.project?.dependencies).some((entry) => /^pytest\b/.test(entry))) return "";
    const group = named(manifest["dependency-groups"]);
    if (group !== undefined) return group === "dev" ? "" : option("group", group);
    const extra = named(manifest.project?.["optional-dependencies"]);
    return extra === undefined ? "" : option("extra", extra);
  }
  const commands = new Map<string, string>();
  function commandOf(project: Project): string {
    const known = commands.get(project.directory);
    if (known) return known;
    const runner = runnerOf(project);
    const above = upwards(project.directory);
    const holds = (name: string): boolean =>
      above.some((directory) => isRepositoryFile(join(directory, name)));
    const wrapper = holds("uv.lock")
      ? `uv run ${runner === "pytest" ? uvOptions(project) : ""}`
      : holds("poetry.lock")
        ? "poetry run "
        : holds("pdm.lock")
          ? "pdm run "
          : holds("Pipfile.lock") || holds("Pipfile")
            ? "pipenv run "
            : "";
    let python = "python";
    if (!wrapper) {
      const environment = above
        .flatMap((directory) => [".venv", "venv"].map((name) => join(directory, name)))
        .find((directory) => present(join(directory, "bin/python")));
      python = environment
        ? quote(posix.relative(project.directory, join(environment, "bin/python")))
        : "python3";
    }
    const command =
      wrapper +
      (runner === "pytest"
        ? wrapper
          ? "pytest"
          : `${python} -m pytest`
        : runner === "django"
          ? `${python} manage.py test`
          : `${python} -m unittest`) +
      " {files}";
    commands.set(project.directory, command);
    return command;
  }
  function runOf(test: string): TestFileRun {
    const project = projectAt(projectOf(test));
    const command = commandOf(project);
    const relative = posix.relative(project.directory, test);
    const patterns =
      project.testPatterns.length > 0 ? project.testPatterns : ["test_*.py", "*_test.py"];
    const collected =
      !project.narrowed && patterns.some((pattern) => matches(posix.basename(test), pattern));
    return {
      command,
      cwd: project.directory,
      args: [
        project.runner === "django" ? relative.replace(/\.py$/, "").replaceAll("/", ".") : relative,
      ],
      byDefault:
        project.runner === "pytest" &&
        collected &&
        (project.testPaths.length === 0 ||
          project.testPaths.some((entry) => test === entry || test.startsWith(`${entry}/`))),
      ...(collected ? {} : { uncollected: true as const }),
    };
  }

  return {
    tests,
    isPythonFile,
    isTestFile,
    dependenciesOf,
    conftestsOf,
    projectOf,
    runOf,
    problems: () => [...problems],
  };
}
