import { brotliCompressSync } from "node:zlib";
import { createImportTracer } from "../import-tracing.js";
import { INSTALLED_PACKAGES_FILE } from "../review/index.js";
import { readEnvironmentState } from "./environment-state.js";
import { createPythonTracer, type TestFileRun } from "./python-tracing.js";
import { createRustTracer } from "./rust-tracing.js";
import { createSettingsReader } from "./settings-change.js";
import { createSourceSearch } from "./source-search.js";
import { createTestKinds } from "./test-kinds.js";

/**
 * Environment-side scan behind a change's test list: which files the change
 * touches, which test files use them directly or are one file away in the same
 * folder, and which earlier results a later commit may have made out of date.
 *
 * It reads Git and source files and never runs a test, nor needs the project's
 * tools: JavaScript and TypeScript are traced by `import-tracing.ts`, Python by
 * `python-tracing.ts`, Rust by package in `rust-tracing.ts`, and shared files by
 * what changed in them (`settings-change.ts`). {@link scanChangeTests} executes
 * inside the environment (a local worktree or a container) through `bun -e`, so
 * it is self-contained: it uses only its arguments, Node built-ins reached
 * through `req`, and the `Bun` global. The parts above are passed in and shipped
 * beside it. Do not reference anything else outside the function body.
 */

export interface ChangeTestScanInput {
  root: string;
  /** The commit the change is compared with; its merge base with HEAD is used. */
  baseRef: string;
  /** Test files whose existence and owning package the caller asks for. */
  listed: readonly string[];
  /** Earlier passes to check against the commits made since, by the commit they ran at. */
  since: ReadonlyArray<{ readonly headRef: string; readonly tests: readonly string[] }>;
  /** Sentences a step quotes from the project's instructions, to look up. */
  quotes?: readonly string[];
  /** Test files of which a step asked for a part only. */
  parts?: readonly string[];
  budgetMs?: number;
}

/**
 * Why a test file belongs to the change:
 * - `changed`: the change edits it, or a file only it loads;
 * - `imports`, `names-path`: it imports or reads a changed file;
 * - `searches`: it searches the folder a changed file is in;
 * - `dependency`: its package uses a changed dependency;
 * - `script`: it names a changed script or task;
 * - `setup`: it starts with a changed test setup, so it is one of a sample.
 */
export type DirectTestReason =
  "changed" | "imports" | "names-path" | "searches" | "dependency" | "script" | "setup";

/** One reason a test is a candidate: what it uses, and how near it is to that. */
export interface TestUse {
  /** Tests with the same group compete for the places it has on the list. */
  group: string;
  via: string;
  reason: DirectTestReason;
  /** Lower is nearer. */
  distance: number;
  /** The dependency or script, where `via` only names the file that changes it. */
  name?: string;
}

/** A test that imports a file which imports a changed one, all three in one folder. */
export interface NearbyUse {
  file: string;
  /** The changed file. */
  via: string;
  /** The file between the two. */
  through: string;
  /** Lower is nearer. */
  distance: number;
}

/** The tests of one Rust package a change reaches. Cargo runs them, not a file. */
export interface ChangedRustPackage {
  name: string;
  /** Its folder, which tells it from a package of the same name in another project. */
  directory: string;
  /** The folder its command runs in. */
  workspace: string;
  command: string;
  via: string;
  /** The dependency that changed, when `via` is a shared manifest or lock file. */
  dependency?: true;
  /** It only stands for its workspace, whose settings changed. */
  sample?: true;
  hasTests: boolean;
  /** It has documentation examples, which `cargo nextest` leaves out. */
  doctests?: true;
  /** Packages of the repository that depend on it. */
  dependents: Array<{ name: string; directory: string }>;
}

export interface ChangeTestScan {
  head: string;
  mergeBase: string;
  changedFiles: Array<{ path: string; deleted: boolean }>;
  /** Changed files that are shared settings, dependency lists or test setup. */
  globalChanges: string[];
  /** Every test file in the checkout, by name in a language the scan does not follow. */
  testFileCount: number;
  /** Test files that drive a browser, whose use of the change imports cannot show. */
  browserTestCount: number;
  /** Whether the project's packages are managed by Bun, so `bun test` runs its tests. */
  bunProject: boolean;
  /** Test files that use the change directly, with the changed file each one uses. */
  direct: Array<{ file: string; via: string; reason: DirectTestReason; uses?: TestUse[] }>;
  /**
   * Tests one file away from a changed one they do not use directly. Browser
   * tests are left out, and so is Rust, whose packages always run whole.
   */
  nearby?: NearbyUse[];
  /** Languages besides JavaScript and TypeScript the scan followed. */
  traced?: Array<"python" | "rust">;
  /** Rust packages the change reaches. */
  rust?: ChangedRustPackage[];
  /** Test setup the change edits, with how many packages and tests start with it. */
  setup?: Array<{ file: string; packages: number; tests: number }>;
  /** What the scan could not read or place, in sentences for the result. */
  unread?: string[];
  /** Changed packages no manifest of the repository names, by lock file. */
  indirect?: Array<{ file: string; names: string[] }>;
  /** Changed files in which a dependency changed. */
  dependencyFiles?: string[];
  /**
   * Quoted sentences found word for word in the project's instructions, with
   * the file and each paragraph or list item there that holds one. A list item
   * comes with the line that introduces its list.
   */
  quotes?: Array<{
    text: string;
    file: string | null;
    passages?: Array<{ text: string; intro?: string }>;
  }>;
  /**
   * For each test file of which only a part is to run: the changed helper or shared
   * setting that may concern all of it, or null without one. `traced` is false when
   * nothing shows that the file uses it.
   */
  parts?: Array<{ file: string; via: string | null; traced?: false }>;
  /** Changed code files no scanned test uses directly. */
  untested: string[];
  /** The owning package and runner of every direct, nearby and listed test file. */
  files: Array<{
    file: string;
    package: string;
    runner: "bun" | "browser" | "python" | "cargo" | "other";
    /** How to run a file whose language has a runner of its own. */
    run?: TestFileRun;
    /**
     * No runner of the project takes a test from it, whatever its name says.
     * Absent also where the scan cannot tell.
     */
    notATest?: true;
    /**
     * Its text shows no test, or the project's settings leave it out. It runs
     * apart from the others, whose command it may fail.
     */
    unsure?: true;
  }>;
  /** Listed files that are not in the checkout. */
  missing: string[];
  /** Listed directories, with the test files under each. */
  directories: Array<{ path: string; files: string[] }>;
  since: Array<{
    headRef: string;
    /** False when the commit is no longer an ancestor of HEAD: nothing it covered is kept. */
    ancestor: boolean;
    /** Files changed since; empty when nothing was committed. */
    changedFiles: string[];
    globalChanges: string[];
    /** Tests the later commits may affect, with the changed file behind each. */
    affected: Array<{ file: string; via: string | null; reason: string }>;
  }>;
  /** The project's own rule files (`config.ts`), each null when it has none. */
  config: { rules: string | null; scheduler: string | null };
  /** The same files at the merge base, only when the change edits one of them. */
  baseConfig?: { rules: string | null; scheduler: string | null };
  /** Set when the scan stopped at its time limit, so tests may be missing. */
  incomplete: boolean;
  /** What is installed and set up (`environment-state.ts`); absent when it could not be read. */
  environment?: string;
}

export function scanChangeTests(
  input: ChangeTestScanInput,
  req: any,
  importTracer = createImportTracer,
  pythonTracer = createPythonTracer,
  rustTracer = createRustTracer,
  settingsReader = createSettingsReader,
  sourceSearch = createSourceSearch,
  testKinds = createTestKinds,
  environmentState = (root: string, require: unknown): string | undefined =>
    readEnvironmentState(root, require, INSTALLED_PACKAGES_FILE),
): ChangeTestScan {
  const fs = req("node:fs");
  const path = req("node:path");
  const childProcess = req("node:child_process");
  const root: string = fs.realpathSync(input.root);
  const deadline = Date.now() + Math.max(1_000, Math.min(120_000, input.budgetMs ?? 60_000));
  let incomplete = false;
  const outOfTime = (): boolean => {
    if (Date.now() <= deadline) return false;
    incomplete = true;
    return true;
  };
  function git(args: string[]): string {
    const result = childProcess.spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    });
    if (result.status !== 0 || typeof result.stdout !== "string") {
      throw new Error(`git ${args[0]} failed while selecting tests`);
    }
    return result.stdout;
  }
  function changesBetween(from: string, to: string): Array<{ path: string; deleted: boolean }> {
    const fields = git(["diff", "--name-status", "-z", "--no-renames", from, to]).split("\0");
    const changes: Array<{ path: string; deleted: boolean }> = [];
    for (let index = 0; index + 1 < fields.length; index += 2) {
      changes.push({ path: fields[index + 1]!, deleted: fields[index] === "D" });
    }
    return changes;
  }

  const head = git(["rev-parse", "--verify", "HEAD^{commit}"]).trim();
  const mergeBase = git(["merge-base", input.baseRef, head]).trim();
  const changedFiles = changesBetween(mergeBase, head);
  /** What changed since each earlier result; null when its commit is no longer an ancestor. */
  const laterChanges = new Map(
    input.since.map(({ headRef }) => {
      const ancestor =
        childProcess.spawnSync("git", ["merge-base", "--is-ancestor", headRef, head], {
          cwd: root,
          timeout: 30_000,
        }).status === 0;
      return [
        headRef,
        !ancestor ? null : headRef === head ? [] : changesBetween(headRef, head),
      ] as const;
    }),
  );
  const removed = [changedFiles, ...laterChanges.values()].flatMap((changes) =>
    (changes ?? []).filter(({ deleted }) => deleted).map((change) => change.path),
  );
  const tracer = importTracer(root, req, outOfTime, removed);
  const { isHelperFile, isRepositoryFile } = tracer;
  const python = pythonTracer(root, req, tracer, removed);
  const rust = rustTracer(req, tracer);
  const settings = settingsReader(req, tracer, python, rust);
  const isPython = python.isPythonFile;
  const isCodeFile = (file: string): boolean => tracer.isCodeFile(file) || isPython(file);
  const isTestFile = (file: string): boolean =>
    tracer.isTestFile(file) || python.isTestFile(file) || rust.isTestFile(file);
  const dependenciesOf = (
    file: string,
  ): { deps: string[]; incomplete: boolean; packages: string[] } =>
    isPython(file) ? python.dependenciesOf(file) : tracer.dependenciesOf(file);

  /** The test file and the helpers it reaches through other helpers. */
  const ownFilesCache = new Map<string, string[]>();
  function ownFilesOf(test: string): string[] {
    const known = ownFilesCache.get(test);
    if (known) return known;
    // pytest loads these without an import.
    const own = [test, ...(isPython(test) ? python.conftestsOf(test) : [])];
    const seen = new Set(own);
    for (let next = 0; next < own.length; next += 1) {
      for (const dependency of dependenciesOf(own[next]!).deps) {
        if (seen.has(dependency) || !isHelperFile(dependency)) continue;
        seen.add(dependency);
        // Another test file's own tests are not this one's.
        own.push(dependency);
      }
    }
    ownFilesCache.set(test, own);
    return own;
  }

  const textCache = new Map<string, string>();
  const textOf = (file: string): string => {
    let text = textCache.get(file);
    if (text === undefined) {
      text = tracer.readRepositoryText(file) ?? "";
      textCache.set(file, text);
    }
    return text;
  };
  const basenames = new Map<string, number>();
  for (const file of tracer.repositoryFiles) {
    const name = path.posix.basename(file);
    basenames.set(name, (basenames.get(name) ?? 0) + 1);
  }
  /** Every string in a file's own code that could be a path from the repository root. */
  const literalCache = new Map<string, Set<string>>();
  function pathsNamedIn(file: string): Set<string> {
    let named = literalCache.get(file);
    if (!named) {
      named = new Set();
      for (const match of textOf(file).matchAll(
        /(["'`])(?:\.{0,2}\/)*([\w@][^"'`\n\\]*\.\w+)\1/g,
      )) {
        named.add(match[2]!);
      }
      literalCache.set(file, named);
    }
    return named;
  }
  /** A path that can only mean this file: a whole one, or a name nothing else has. */
  const canBeNamed = (file: string): boolean => file.includes("/") || basenames.get(file) === 1;

  const testStem = (file: string): string =>
    path.posix
      .basename(file)
      .replace(/\.[^.]+$/, "")
      .replace(/[._](?:test|spec)$/, "")
      .replace(/^test_/, "");
  /** How far a test is from a file it uses: its namesake first, then by folder. */
  function distanceTo(test: string, via: string, throughHelper: boolean): number {
    const [stem, name] = [testStem(test), testStem(via)];
    const folders = (file: string): string[] =>
      path.posix
        .dirname(file)
        .split("/")
        .filter((part: string) => !/^(?:tests?|__tests__|unit|src)$/.test(part));
    const [from, to] = [folders(test), folders(via)];
    let shared = 0;
    while (shared < from.length && from[shared] === to[shared]) shared += 1;
    const hops = from.length + to.length - 2 * shared;
    const named = stem === name ? 0 : stem.startsWith(name) || name.startsWith(stem) ? 1 : 3;
    // Between equals, the test that uses the least else says the most about it.
    const breadth = Math.min(0.99, dependenciesOf(test).deps.length / 100);
    return named + hops + (throughHelper ? 5 : 0) + breadth;
  }

  /** Every changed file a test uses itself, nearest first. */
  function usesOf(test: string, changed: Set<string>): TestUse[] {
    if (changed.has(test)) {
      return [{ group: "changed", via: test, reason: "changed", distance: 0 }];
    }
    const uses = new Map<string, TestUse>();
    // Kept by reason: a test that names a file always runs, one that imports it may not.
    const use = (via: string, reason: DirectTestReason, distance: number): void => {
      const known = uses.get(`${reason}\0${via}`);
      if (known && known.distance <= distance) return;
      uses.set(`${reason}\0${via}`, { group: via, via, reason, distance });
    };
    for (const file of ownFilesOf(test)) {
      const helper = file !== test;
      // pytest loads a conftest for every test under it: that is test setup,
      // unless a test imports it, which the loop below sees.
      const implicit = path.posix.basename(file) === "conftest.py";
      if (helper && !implicit && changed.has(file))
        use(file, "imports", distanceTo(test, file, false));
      for (const dependency of dependenciesOf(file).deps) {
        if (changed.has(dependency)) {
          use(dependency, "imports", distanceTo(test, dependency, helper));
        }
      }
      if (!isCodeFile(file)) continue;
      for (const named of pathsNamedIn(file)) {
        if (!changed.has(named) || !canBeNamed(named) || named === test) continue;
        use(named, "names-path", distanceTo(test, named, helper));
      }
    }
    return [...uses.values()].sort((left, right) => left.distance - right.distance);
  }

  const allTests = [
    ...new Set([
      ...tracer.repositoryFiles.filter(tracer.isTestFile),
      ...python.tests,
      ...rust.tests,
    ]),
  ];
  const rustTests = new Set(rust.tests);
  /** The tests a file by file search can place; Cargo runs its own by package. */
  const traced = allTests.filter((test) => !rustTests.has(test) && isRepositoryFile(test));
  const changedSet = new Set<string>(changedFiles.map((file) => file.path));

  /** A file at a commit, or null when that commit does not have it. */
  function textAt(commit: string, file: string): string | null {
    const shown = childProcess.spawnSync("git", ["show", `${commit}:${file}`], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 30_000,
    });
    return shown.status === 0 && typeof shown.stdout === "string" ? shown.stdout : null;
  }
  const settingsBetween = (from: string, files: string[]) =>
    files
      .filter((file) => settings.isSettings(file))
      .map((file) => settings.read(file, textAt(from, file), textAt(head, file)));
  const settingsChanges = settingsBetween(mergeBase, [...changedSet]);
  /** Whether a shared file changed in more than its version or its layout. */
  const matters = (change: (typeof settingsChanges)[number]): boolean =>
    [
      change.setup,
      change.dependencies,
      change.indirect,
      change.rustPackages,
      change.scripts,
      change.entryPoints,
    ].some((part) => part.length > 0) || change.unread === true;

  const manifestDirectories = new Set<string>(
    tracer.repositoryFiles
      .filter((file) => /(?:^|\/)package\.json$/.test(file))
      .map((file) => path.posix.dirname(file)),
  );
  const packageCache = new Map<string, string>();
  /** The nearest package a test belongs to, in its own language. */
  function packageOf(test: string): string {
    if (isPython(test)) return python.projectOf(test);
    const start = path.posix.dirname(test);
    let found = packageCache.get(start);
    if (found === undefined) {
      found = start;
      while (found !== "." && !manifestDirectories.has(found!)) found = path.posix.dirname(found);
      packageCache.set(start, found!);
    }
    return found!;
  }

  const uses = new Map<string, TestUse[]>();
  const addUse = (test: string, use: TestUse): void => {
    const known = uses.get(test);
    if (
      known?.some(
        (entry) =>
          entry.group === use.group &&
          entry.reason === use.reason &&
          entry.distance <= use.distance,
      )
    ) {
      return;
    }
    uses.set(test, [...(known ?? []), use]);
  };

  // A changed entry point concerns the tests of the file behind it.
  function entryPointsOf(changes: typeof settingsChanges, changed: Set<string>) {
    const found = new Map<string, string>();
    for (const change of changes) {
      for (const file of change.entryPoints) if (!changed.has(file)) found.set(file, change.file);
    }
    return found;
  }
  const entryPoints = entryPointsOf(settingsChanges, changedSet);
  const wanted = new Set([...changedSet, ...entryPoints.keys()]);
  // Only files are searched for; settings and prose say nothing about source code.
  const searchable = [...changedSet].filter(
    (file) => !/\.(?:md|mdx|rst|adoc)$/.test(file) && !isTestFile(file),
  );
  const search = sourceSearch(tracer.repositoryFiles);
  const searchedCache = new Map<string, string[]>();
  const foldersSearchedBy = (file: string): string[] => {
    let folders = searchedCache.get(file);
    if (!folders) {
      folders = search(textOf(file), file);
      searchedCache.set(file, folders);
    }
    return folders;
  };
  const used = new Set<string>();
  for (const test of traced) {
    if (outOfTime()) break;
    const own = ownFilesOf(test);
    for (const use of usesOf(test, wanted)) {
      const entry = entryPoints.get(use.via);
      addUse(test, entry ? { ...use, group: `entry:${use.via}`, via: entry, name: use.via } : use);
      used.add(use.via);
    }
    if (searchable.length === 0 || changedSet.has(test)) continue;
    for (const file of own) {
      for (const folder of foldersSearchedBy(file)) {
        const via = searchable.find((entry) => entry.startsWith(`${folder}/`));
        if (via)
          addUse(test, {
            group: `search:${folder}`,
            via,
            reason: "searches",
            distance: 0,
            name: folder,
          });
      }
    }
  }
  for (const test of uses.keys()) {
    for (const file of ownFilesOf(test)) {
      used.add(file);
      for (const dependency of dependenciesOf(file).deps) used.add(dependency);
    }
  }

  type Language = (typeof settingsChanges)[number]["language"];
  const languageOf = (test: string): Language => (isPython(test) ? "python" : "javascript");
  /**
   * Whether a test takes its dependencies from the package in this folder, or
   * did so before the change removed that package's manifest.
   */
  function dependsOn(test: string, directory: string, language: Language): boolean {
    if (languageOf(test) !== language) return false;
    const own = packageOf(test);
    if (own === directory) return true;
    const gone =
      language === "python"
        ? python.projectOf(`${directory}/x.py`) !== directory
        : !manifestDirectories.has(directory);
    return gone && test.startsWith(`${directory}/`) && `${directory}/`.startsWith(prefixOf(own));
  }
  const prefixOf = (directory: string): string => (directory === "." ? "" : `${directory}/`);

  // What a shared file changes decides which tests it concerns.
  const dependencies = new Map<
    string,
    { directory: string; language: Language; names: Map<string, string> }
  >();
  for (const change of settingsChanges) {
    for (const { name, directories } of change.dependencies) {
      for (const directory of directories) {
        const key = `${change.language}\0${directory}`;
        const known = dependencies.get(key) ?? {
          directory,
          language: change.language,
          names: new Map<string, string>(),
        };
        // The manifest that names it says more than the lock file.
        if (!known.names.has(name) || path.posix.basename(change.file) === "package.json") {
          known.names.set(name, change.file);
        }
        dependencies.set(key, known);
      }
    }
  }
  /** Python packages are often imported under a name close to the one they install by. */
  const importName = (name: string): string => name.toLowerCase().replace(/[._]/g, "-");
  for (const { directory, language, names } of dependencies.values()) {
    const byImport = new Map([...names.keys()].map((name) => [importName(name), name]));
    const importedBy = (file: string): string | undefined =>
      dependenciesOf(file)
        .packages.map((name) => byImport.get(importName(name)))
        .find((name) => name !== undefined);
    for (const test of traced) {
      if (outOfTime()) break;
      if (!dependsOn(test, directory, language)) continue;
      const own = ownFilesOf(test);
      let name = importedBy(test);
      let distance = 0;
      if (!name) {
        name = own.map(importedBy).find(Boolean);
        distance = 1;
      }
      if (!name) {
        name = own
          .flatMap((file) => dependenciesOf(file).deps)
          .map(importedBy)
          .find(Boolean);
        distance = 2;
      }
      if (!name) {
        name = [...names.keys()].slice(0, 3).join(", ");
        distance = 3;
      }
      addUse(test, {
        group: `dependency:${language}:${directory}`,
        via: names.get(name) ?? [...names.values()][0]!,
        reason: "dependency",
        distance: distance + Math.min(0.99, dependenciesOf(test).deps.length / 100),
        name,
      });
    }
  }
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Between the words of a command, or of a list of its words.
  const GAP = "(?:[\"'`]?\\s*,\\s*\\[?\\s*[\"'`]|\\s+)";
  /** Finds the first of these scripts or tasks a test names. */
  function scriptFinder(scripts: string[]): (test: string) => string | undefined {
    const plain = scripts.filter((name) => !/[:_-]/.test(name)).map(escape);
    // `test` or `build` is in half of all files, so it counts only where a
    // command runs it. A longer name says enough on its own.
    const invoked =
      plain.length > 0
        ? new RegExp(
            `\\b(?:(?:npm|pnpm|yarn|mise|turbo|nx|just|make|task)(?:${GAP}-[\\w=./@-]+(?:${GAP}[\\w./@-]+)?)*?|run(?:-script)?(?:${GAP}-[\\w=./@-]+)*)${GAP}(${plain.join("|")})(?![\\w:/-]|\\.\\w)`,
          )
        : null;
    const long = scripts
      .filter((name) => /[:_-]/.test(name))
      .map((name) => ({
        name,
        pattern: new RegExp(`(?:["'\`\\s])${escape(name)}(?:["'\`\\s]|$)`),
      }));
    return (test) => {
      const text = textOf(test);
      return (
        long.find(({ name, pattern }) => text.includes(name) && pattern.test(text))?.name ??
        (invoked ? invoked.exec(text)?.[1] : undefined)
      );
    };
  }
  for (const change of settingsChanges) {
    if (change.scripts.length === 0) continue;
    const scriptIn = scriptFinder(change.scripts);
    for (const test of traced) {
      if (outOfTime()) break;
      const name = scriptIn(test);
      if (name === undefined) continue;
      addUse(test, {
        group: `script:${change.file}`,
        via: change.file,
        reason: "script",
        distance: distanceTo(test, change.file, false),
        name,
      });
    }
  }
  const setup: NonNullable<ChangeTestScan["setup"]> = [];
  const isBrowserSpec = (test: string): boolean => describeRunner(test).runner === "browser";
  const PYTHON_SETTING = /\.(?:ini|cfg|py)$|(?:^|\/)(?:pyproject\.toml|Pipfile)$/;
  const RUST_SETTING = /(?:^|\/)(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/[^/]+)$/;
  /** Whether a test starts with what a setting in one of these folders decides. */
  const startsWith = (test: string, file: string, directories: string[]): boolean =>
    !RUST_SETTING.test(file) &&
    (/(?:^|\/)\.?mise\.toml$/.test(file) || PYTHON_SETTING.test(file) === isPython(test)) &&
    directories.some((directory) => directory === "." || test.startsWith(`${directory}/`));

  const unread: string[] = [];
  /** Whether the project's rules let a test run on this machine: the first rule for it decides. */
  function canRun(test: string): boolean {
    const rule = runnerRules.find(({ globs }) => globs.some((glob: any) => glob.match(test)));
    return rule?.command !== null;
  }

  function addSamples(): void {
    for (const change of settingsChanges) {
      if (change.setup.length === 0) continue;
      if (RUST_SETTING.test(change.file)) {
        const reached = rust.packages.filter(
          (entry) =>
            rust.hasTests(entry) &&
            change.setup.some(
              (folder) => folder === "." || `${entry.directory}/`.startsWith(`${folder}/`),
            ),
        );
        // The list takes as many as it has places for and names the others.
        for (const entry of reached) changedPackage(entry, change.file, "sample");
        const tests = rust.tests.filter((test) =>
          rust.packagesOf(test).some((entry) => reached.includes(entry)),
        );
        setup.push({ file: change.file, packages: reached.length, tests: tests.length });
        continue;
      }
      const byPackage = new Map<string, string[]>();
      for (const test of traced) {
        if (!startsWith(test, change.file, change.setup)) continue;
        const directory = packageOf(test);
        byPackage.set(directory, [...(byPackage.get(directory) ?? []), test]);
      }
      let tests = 0;
      const browserSetup = /(?:^|\/)(?:playwright|cypress)[^/]*\.config\.[cm]?[jt]s$/.test(
        change.file,
      );
      for (const [directory, every] of byPackage) {
        const specs = every.filter(isBrowserSpec);
        const others = every.filter((test) => !specs.includes(test));
        // A browser test needs far more than another, so it stands for a
        // package only when it is all there is or the setup is its own.
        const all = browserSetup ? specs : every;
        if (all.length === 0) {
          byPackage.delete(directory);
          continue;
        }
        tests += all.length;
        const candidates = (browserSetup || others.length === 0 ? specs : others).filter(
          (test) => canRun(test) && kinds.kindOf(test) !== "none",
        );
        if (candidates.length === 0) {
          unread.push(
            `No test of ${directory === "." ? "the root package" : directory} can run here to stand for it, so nothing there checks the change to ${change.file}.`,
          );
          continue;
        }
        // Spread over the package, so one folder does not stand for all of it.
        const step = Math.max(1, Math.floor(candidates.length / 12));
        candidates
          .filter((_, index) => index % step === 0)
          .slice(0, 12)
          .forEach((test, index) =>
            addUse(test, {
              group: `setup:${isPython(test) ? "python:" : ""}${directory}`,
              via: change.file,
              reason: "setup",
              distance: index,
              name: directory,
            }),
          );
      }
      setup.push({ file: change.file, packages: byPackage.size, tests });
    }
  }

  /** The tests that reach a changed file through one other file, without leaving its folder. */
  function nearbyTests(): NearbyUse[] {
    // Keeps the output small where a huge folder changes as a whole.
    const NEARBY_PAIRS = 20_000;
    const found: NearbyUse[] = [];
    const folders = new Map<string, Set<string>>();
    for (const file of changedSet) {
      // A changed test runs itself, and what a shared file changes decides its tests.
      if (isTestFile(file) || settings.isSettings(file)) continue;
      const folder = path.posix.dirname(file);
      folders.set(folder, (folders.get(folder) ?? new Set<string>()).add(file));
    }
    for (const test of traced) {
      const folder = path.posix.dirname(test);
      const changed = folders.get(folder);
      if (!changed || changedSet.has(test)) continue;
      if (outOfTime()) break;
      const direct = new Set(
        (uses.get(test) ?? [])
          .filter(({ reason }) => reason === "imports" || reason === "names-path")
          .map(({ group }) => group),
      );
      const nearest = new Map<string, NearbyUse>();
      for (const through of dependenciesOf(test).deps) {
        if (path.posix.dirname(through) !== folder) continue;
        for (const via of dependenciesOf(through).deps) {
          if (!changed.has(via) || via === through || direct.has(via)) continue;
          const distance = Math.min(distanceTo(test, via, false), distanceTo(test, through, false));
          const known = nearest.get(via);
          if (!known || distance < known.distance) {
            nearest.set(via, { file: test, via, through, distance });
          }
        }
      }
      if (nearest.size === 0 || isBrowserSpec(test)) continue;
      if (found.length + nearest.size > NEARBY_PAIRS) {
        unread.push(
          "More tests reach the changed files through one other file than Orkestrator compares, so some of them were not considered.",
        );
        break;
      }
      found.push(...nearest.values());
    }
    return found;
  }

  // Cargo builds and runs tests by package.
  const rustPackages = new Map<string, ChangedRustPackage>();
  const changedPackage = (
    target: (typeof rust.packages)[number],
    via: string,
    kind?: "dependency" | "sample",
  ): void => {
    if (rustPackages.has(target.directory)) return;
    rustPackages.set(target.directory, {
      name: target.name,
      directory: target.directory,
      workspace: target.workspace,
      command: rust.commandOf(target),
      via,
      ...(kind ? { [kind]: true as const } : {}),
      hasTests: rust.hasTests(target),
      ...(rust.hasDocumentationTests(target) ? { doctests: true as const } : {}),
      dependents: rust.dependentsOf(target).map(({ name, directory }) => ({ name, directory })),
    });
  };
  for (const { path: file, deleted } of changedFiles) {
    if (rust.isIntegrationTest(file)) {
      if (!deleted) {
        addUse(file, { group: "changed", via: file, reason: "changed", distance: 0 });
      }
      used.add(file);
      continue;
    }
    for (const target of rust.packagesOf(file)) {
      changedPackage(target, file);
      if (rust.hasTests(target)) used.add(file);
    }
  }
  for (const change of settingsChanges) {
    for (const target of rust.packages) {
      if (change.rustPackages.includes(target.directory)) {
        changedPackage(target, change.file, "dependency");
      }
    }
  }

  const untested = changedFiles
    .filter(
      (file) =>
        !file.deleted &&
        (isCodeFile(file.path) || (file.path.endsWith(".rs") && rust.packages.length > 0)) &&
        !isHelperFile(file.path) &&
        !settings.isSettings(file.path),
    )
    .map((file) => file.path)
    .filter((file) => !used.has(file));

  /** The changed file a test reaches through its imports, at any distance. */
  function reaches(test: string, changed: Set<string>): string | null {
    const seen = new Set<string>([test, ...(isPython(test) ? ownFilesOf(test) : tracer.preloads)]);
    const queue = [...seen];
    for (let next = 0; next < queue.length; next += 1) {
      if (next % 256 === 0 && outOfTime()) return "";
      const file = queue[next]!;
      if (changed.has(file)) return file;
      for (const dependency of dependenciesOf(file).deps) {
        if (seen.has(dependency)) continue;
        seen.add(dependency);
        queue.push(dependency);
      }
    }
    return null;
  }

  /** Whether what this shared file changes may concern a test. */
  const concerns = (change: (typeof settingsChanges)[number], test: string): boolean =>
    startsWith(test, change.file, change.setup) ||
    // A package nobody names may be under any of those the tests use.
    (change.language === languageOf(test) &&
      (change.unread === true || change.indirect.length > 0)) ||
    change.dependencies.some((entry) =>
      entry.directories.some((directory) => dependsOn(test, directory, change.language)),
    );

  const since = input.since.map(({ headRef, tests }) => {
    const changes = laterChanges.get(headRef);
    if (!changes) {
      return { headRef, ancestor: false, changedFiles: [], globalChanges: [], affected: [] };
    }
    const ancestor = true;
    const later = changes.map((file) => file.path);
    const laterSet = new Set(later);
    const everySetting = settingsBetween(headRef, later);
    // A script or an entry point concerns the tests that use it, below. A new
    // version number changes no result.
    const scripts = everySetting
      .filter((change) => change.scripts.length > 0)
      .map((change) => ({ file: change.file, nameIn: scriptFinder(change.scripts) }));
    const laterEntries = entryPointsOf(everySetting, laterSet);
    const laterUsed = new Set([...laterSet, ...laterEntries.keys()]);
    const laterSettings = everySetting.filter(
      (change) =>
        change.unread === true ||
        change.setup.length + change.dependencies.length + change.indirect.length > 0 ||
        change.rustPackages.length > 0,
    );
    const globalChanges = laterSettings.map((change) => change.file);
    const affected: ChangeTestScan["since"][number]["affected"] = [];
    if (later.length > 0) {
      for (const test of tests) {
        if (test.endsWith(".rs")) {
          const target = rust.packagesOf(test)[0];
          const via = target && later.find((file) => rust.reaches(target, file));
          if (via) affected.push({ file: test, via, reason: "reaches" });
          continue;
        }
        const shared = laterSettings.find((change) => concerns(change, test));
        if (shared) {
          affected.push({ file: test, via: shared.file, reason: "shared-settings" });
          continue;
        }
        const [use] = usesOf(test, laterUsed);
        if (use) {
          affected.push({
            file: test,
            via: laterEntries.get(use.via) ?? use.via,
            reason: use.reason,
          });
          continue;
        }
        const script = scripts.find(({ nameIn }) => nameIn(test) !== undefined);
        if (script) {
          affected.push({ file: test, via: script.file, reason: "script" });
          continue;
        }
        const searched = ownFilesOf(test).flatMap(foldersSearchedBy);
        const via = later.find((file) => searched.some((folder) => file.startsWith(`${folder}/`)));
        if (via) {
          affected.push({ file: test, via, reason: "searches" });
          continue;
        }
        const reached = reaches(test, laterUsed);
        if (reached !== null) {
          affected.push({
            file: test,
            via: laterEntries.get(reached) ?? (reached || null),
            reason: "reaches",
          });
          continue;
        }
        // The test starts other programs or loads code by a computed name, so
        // its imports do not show everything it runs.
        const hidden =
          !isCodeFile(test) || ownFilesOf(test).some((file) => dependenciesOf(file).incomplete);
        if (hidden && later.some((file) => !file.endsWith(".md"))) {
          affected.push({ file: test, via: null, reason: "not-traceable" });
        }
      }
    }
    return { headRef, ancestor, changedFiles: later, globalChanges, affected };
  });

  // By its name or folder: in a language that is not traced nothing else tells.
  const SUPPORTS_TESTS = /test|spec|fixture|helper|support|mock|stub|fake|setup/i;
  const PROSE = /\.(?:md|mdx|rst|adoc)$/;
  const FIXTURES = /(?:^|\/)[^/]*(?:fixture|mock|stub|fake|test[-_]?data)[^/]*\//i;
  const TEST_FOLDER = /(?:^|\/)(?:__tests__|tests?|spec)\//i;
  /** Whether a file is there to be read by people, and not by a test. */
  const isDocumentation = (file: string): boolean =>
    PROSE.test(file) &&
    !FIXTURES.test(file) &&
    (!TEST_FOLDER.test(file) ||
      /(?:^|\/)(?:docs?|documentation)\//i.test(file) ||
      /^(?:README|CHANGELOG|CONTRIBUTING|AGENTS|CLAUDE)\b/i.test(path.posix.basename(file)));
  /** Whether only tests load this file, so that it is a helper whatever its name is. */
  const onlyForTests = (file: string): boolean => {
    const stem = path.posix.basename(file).replace(/\.[^.]+$/, "");
    const word = ["index", "__init__"].includes(stem)
      ? path.posix.basename(path.posix.dirname(file))
      : stem;
    return tracer.repositoryFiles.every(
      (other) =>
        other === file ||
        !isCodeFile(other) ||
        isHelperFile(other) ||
        isTestFile(other) ||
        outOfTime() ||
        !textOf(other).includes(word) ||
        !dependenciesOf(other).deps.includes(file),
    );
  };
  /** What the change edits that may concern every test of this file, and not only some. */
  function sharedChange(test: string): { via: string | null; traced?: false } {
    const others = [...changedSet].filter((file) => file !== test);
    const changed = others.filter((file) => !isDocumentation(file));
    const supports = changed.filter((file) => SUPPORTS_TESTS.test(file));
    const unknown = (via: string | undefined): { via: string | null; traced?: false } =>
      via === undefined ? { via: null } : { via, traced: false };
    if (test.endsWith(".rs")) {
      const target = rust.packagesOf(test)[0];
      if (!target) return unknown(changed[0]);
      const reached = changed.filter((file) => rust.reaches(target, file));
      return {
        via: reached.find((file) => supports.includes(file) || !file.endsWith(".rs")) ?? null,
      };
    }
    if (!isCodeFile(test)) {
      // A module list or a file of data says nothing about which tests it concerns.
      const extension = path.posix.extname(test);
      return unknown(supports[0] ?? changed.find((file) => path.posix.extname(file) !== extension));
    }
    const setting = settingsChanges.find((change) => matters(change) && concerns(change, test));
    if (setting) return { via: setting.file };
    const loaded = new Set<string>([...ownFilesOf(test), ...tracer.preloads]);
    const queue = [...loaded];
    for (let next = 0; next < queue.length; next += 1) {
      if (next % 256 === 0 && outOfTime()) return unknown(changed[0]);
      for (const dependency of dependenciesOf(queue[next]!).deps) {
        if (loaded.has(dependency)) continue;
        loaded.add(dependency);
        queue.push(dependency);
      }
    }
    // A text its tests load is no documentation to them, wherever it is.
    const helper = others.find(
      (file) => loaded.has(file) && (SUPPORTS_TESTS.test(file) || onlyForTests(file)),
    );
    if (helper) return { via: helper };
    // What it reads, and what it loads by a name that is only known when it runs.
    const own = packageOf(test);
    const hidden = ownFilesOf(test).some((file) => dependenciesOf(file).incomplete);
    return unknown(
      supports.find(
        (file) => hidden || (!isCodeFile(file) && (own === "." || file.startsWith(`${own}/`))),
      ),
    );
  }
  const parts = (input.parts ?? [])
    .filter(isRepositoryFile)
    .map((file) => ({ file, ...sharedChange(file) }));

  const kinds = testKinds({
    tracer,
    posix: path.posix,
    textOf,
    ownFilesOf,
    isPython,
    isTestFile,
  });
  const packages = new Set<string>(tracer.packageDirectories.values());
  function describe(file: string): ChangeTestScan["files"][number] {
    const described = describeRunner(file);
    const kind = kinds.kindOf(file);
    if (kind === "none") return { ...described, notATest: true };
    return kind === "unsure" ? { ...described, unsure: true } : described;
  }
  function describeRunner(file: string): ChangeTestScan["files"][number] {
    let directory = path.posix.dirname(file);
    while (directory !== "." && !packages.has(directory)) directory = path.posix.dirname(directory);
    if (isPython(file)) {
      return python.isTestFile(file)
        ? { file, package: python.projectOf(file), runner: "python", run: python.runOf(file) }
        : { file, package: directory, runner: "other" };
    }
    const cargo = rust.runOf(file);
    if (cargo) return { file, package: cargo.cwd, runner: "cargo", run: cargo };
    const runner = kinds.drivesBrowser(file) ? "browser" : isTestFile(file) ? "bun" : "other";
    return { file, package: directory, runner };
  }
  const ruleText = (name: string): string | null => {
    try {
      const file = path.join(root, name);
      return fs.statSync(file).size <= 262_144 ? fs.readFileSync(file, "utf8") : null;
    } catch {
      return null; // The project has no such file.
    }
  };
  const rulesFile = ".orkestrator-change-tests.json";
  const schedulerFile = ".orkestrator-test-scheduler.json";
  const config = { rules: ruleText(rulesFile), scheduler: ruleText(schedulerFile) };
  const runnerRules: Array<{ globs: any[]; command: unknown }> = [];
  try {
    for (const rule of JSON.parse(config.rules ?? "{}").runners ?? []) {
      const globs = rule.files.map((pattern: string) => new (globalThis as any).Bun.Glob(pattern));
      runnerRules.push({ globs, command: rule.command });
    }
  } catch {
    // The list says that the rules could not be read.
  }
  addSamples();
  const nearby = nearbyTests();
  const direct: ChangeTestScan["direct"] = [...uses].map(([file, all]) => {
    const sorted = [...all].sort((left, right) => left.distance - right.distance);
    // What the test does with the change says more than a shared setting.
    const first = sorted.find((use) => !["setup", "dependency"].includes(use.reason)) ?? sorted[0]!;
    return { file, via: first.via, reason: first.reason, uses: sorted };
  });
  /** Whether a found file really is a test. Sample data can have the name of one. */
  const isRealTest = ({ file }: { file: string }): boolean =>
    described.has(file) && described.get(file)!.notATest !== true;
  const isBrowserTest = (file: string): boolean => describeRunner(file).runner === "browser";
  const missing: string[] = [];
  const directories: ChangeTestScan["directories"] = [];
  const listed: string[] = [];
  for (const entry of input.listed) {
    const target = entry.replace(/\/+$/, "");
    const under = isRepositoryFile(target)
      ? []
      : allTests.filter((file) => file.startsWith(`${target}/`));
    if (under.length > 0) {
      directories.push({ path: entry, files: under });
      listed.push(...under);
    } else {
      listed.push(target);
    }
  }
  /** Tests the project's rules name, looked up so the list knows how to run them. */
  const ruled: string[] = [];
  try {
    for (const rule of JSON.parse(config.rules ?? "{}").tests ?? []) {
      for (const file of rule.files) if (typeof file === "string") ruled.push(file);
    }
  } catch {
    // The list says that the rules could not be read.
  }
  const described = new Map<string, ChangeTestScan["files"][number]>();
  for (const file of [...direct, ...nearby].map((entry) => entry.file).concat(listed)) {
    if (described.has(file)) continue;
    if (isRepositoryFile(file) && fs.existsSync(path.join(root, file))) {
      described.set(file, describe(file));
    } else if (!missing.includes(file)) {
      missing.push(file);
    }
  }
  for (const file of ruled) {
    if (!described.has(file) && isRepositoryFile(file) && fs.existsSync(path.join(root, file))) {
      described.set(file, describe(file));
    }
  }
  const ruleTextAtBase = (name: string): string | null => {
    // Nothing is printed for a file the merge base does not have.
    if (git(["ls-tree", "--name-only", mergeBase, "--", name]).trim() === "") return null;
    const text = git(["show", `${mergeBase}:${name}`]);
    return Buffer.byteLength(text) <= 262_144 ? text : null;
  };
  const baseConfig =
    changedSet.has(rulesFile) || changedSet.has(schedulerFile)
      ? { rules: ruleTextAtBase(rulesFile), scheduler: ruleTextAtBase(schedulerFile) }
      : undefined;
  const dependencyFiles = settingsChanges
    .filter((change) =>
      [change.dependencies, change.indirect, change.rustPackages].some((part) => part.length > 0),
    )
    .map((change) => change.file);
  /** Formatting is not part of a sentence, and a line may end anywhere in it. */
  const plain = (text: string): string =>
    text
      .replace(/^\s*(?:>|[-*+]|\d+[.)])\s+/gm, "")
      .replace(/[*_`"“”'‘’]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  /** The paragraphs, list items and table rows that hold a sentence. */
  const passagesWith = (
    sentence: string,
    source: string,
  ): Array<{ text: string; intro?: string }> => {
    const found: Array<{ text: string; intro?: string }> = [];
    const isItem = (block: string): boolean => /^\s*(?:[-*+]|\d+[.)])\s/.test(block);
    let intro: string | undefined;
    for (const block of source.split(/\n\s*\n|\n(?=\s*(?:[-*+]|\d+[.)])\s|\s*\||#)|(?<=^#.*)\n/m)) {
      if (!block.trim()) continue;
      if (!isItem(block)) intro = /:[*_\s]*$/.test(block) ? block.trim().slice(-600) : undefined;
      if (!plain(block).includes(sentence) || found.length >= 10) continue;
      const introduced = isItem(block) && intro !== undefined;
      found.push({ text: block.trim().slice(0, 4_000), ...(introduced ? { intro } : {}) });
    }
    return found;
  };
  const instructions = tracer.repositoryFiles.filter((file) =>
    /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|CONTRIBUTING|COPILOT|README)[^/]*\.md$|(?:^|\/)copilot-instructions\.md$|test[^/]*\.(?:md|rst|txt)$|(?:^|\/)\.cursor\/rules\//i.test(
      file,
    ),
  );
  const prose = tracer.repositoryFiles.filter((file) => /\.(?:md|mdx|rst|adoc|txt)$/.test(file));
  const quotes = (input.quotes ?? []).map((text) => {
    const sentence = plain(text);
    const file =
      sentence.length < 8
        ? undefined
        : [...new Set([...instructions, ...prose.slice(0, 5_000)])].find(
            (candidate) => !outOfTime() && plain(textOf(candidate)).includes(sentence),
          );
    return {
      text,
      file: file ?? null,
      ...(file ? { passages: passagesWith(sentence, textOf(file)) } : {}),
    };
  });

  // Tests in languages the scan does not follow still count towards the suite.
  const OTHER_TESTS =
    /_test\.(?:go|exs|dart)$|(?:Tests?|IT|Spec)\.(?:java|kt)$|_(?:spec|test)\.rb$|Tests?\.(?:cs|swift)$|Test\.php$|(?:^|[_/])(?:test_[^/]+|[^/]+_(?:unit)?test)\.(?:c|cc|cpp|cxx)$/;
  const followed: NonNullable<ChangeTestScan["traced"]> = [
    ...(tracer.repositoryFiles.some(isPython) ? (["python"] as const) : []),
    ...(rust.packages.length > 0 ? (["rust"] as const) : []),
  ];
  for (const change of settingsChanges.filter((entry) => entry.unread === true)) {
    unread.push(
      `${change.file} changed in a way Orkestrator could not read, so nothing says which tests use what changed.`,
    );
  }
  const problems = [...new Set([...unread, ...python.problems()])];
  const indirect = settingsChanges
    .filter((change) => change.indirect.length > 0)
    .map((change) => ({ file: change.file, names: change.indirect }));
  const environment = environmentState(root, req);
  return {
    head,
    mergeBase,
    changedFiles,
    globalChanges: settingsChanges.filter(matters).map((change) => change.file),
    testFileCount:
      allTests.length + tracer.repositoryFiles.filter((file) => OTHER_TESTS.test(file)).length,
    ...(followed.length > 0 ? { traced: followed } : {}),
    ...(rustPackages.size > 0 ? { rust: [...rustPackages.values()] } : {}),
    ...(setup.length > 0 ? { setup } : {}),
    ...(indirect.length > 0 ? { indirect } : {}),
    ...(problems.length > 0 ? { unread: problems } : {}),
    ...(dependencyFiles.length > 0 ? { dependencyFiles } : {}),
    ...(quotes.length > 0 ? { quotes } : {}),
    ...(parts.length > 0 ? { parts } : {}),
    browserTestCount: allTests.filter(isBrowserTest).length,
    bunProject: tracer.repositoryFiles.some((file) =>
      /(?:^|\/)(?:bun\.lockb?|bunfig\.toml)$/.test(file),
    ),
    direct: direct.filter(isRealTest),
    ...(nearby.length > 0 ? { nearby: nearby.filter(isRealTest) } : {}),
    untested,
    files: [...described.values()],
    missing,
    directories,
    since,
    config,
    ...(baseConfig ? { baseConfig } : {}),
    incomplete,
    ...(environment === undefined ? {} : { environment }),
  };
}

const scanSource = `(input, req) => (${scanChangeTests.toString()})(input, req, ${[
  createImportTracer,
  createPythonTracer,
  createRustTracer,
  createSettingsReader,
  createSourceSearch,
  createTestKinds,
]
  .map((part) => `(${part.toString()})`)
  .join(
    ", ",
  )}, (root, req) => (${readEnvironmentState.toString()})(root, req, ${JSON.stringify(INSTALLED_PACKAGES_FILE)}))`;

/**
 * `bun -e` source: reads the compressed base64 JSON input in argv[1] and prints
 * the scan. Script and input are compressed because both must fit in one shell
 * argument of 128 KiB inside a container. Brotli's window holds a whole list,
 * so a path that is in it twice costs next to nothing.
 */
export const CHANGE_TEST_SCAN_SCRIPT = `const unpack = (text) => require("node:zlib").brotliDecompressSync(Buffer.from(text, "base64")).toString();
const scan = (0, eval)(unpack("${brotliCompressSync(scanSource).toString("base64")}"));
process.stdout.write(JSON.stringify(scan(JSON.parse(unpack(process.argv[1])), require)));`;
