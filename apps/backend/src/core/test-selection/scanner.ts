import { createImportTracer } from "../import-tracing.js";

/**
 * Environment-side scan behind a change's test list: which files the change
 * touches, which test files use them directly, and which earlier results a
 * later commit may have made out of date.
 *
 * It reads Git and source files and never runs a test. {@link scanChangeTests}
 * executes inside the environment (a local worktree or a container) through
 * `bun -e`, so it is self-contained: it uses only its arguments, Node
 * built-ins reached through `req`, and the `Bun` global. The import tracer it
 * shares with the failure classifier is passed in and shipped beside it. Do
 * not reference anything else outside the function body.
 */

export interface ChangeTestScanInput {
  root: string;
  /** The commit the change is compared with; its merge base with HEAD is used. */
  baseRef: string;
  /** Test files whose existence and owning package the caller asks for. */
  listed: string[];
  /** Earlier passes to check against the commits made since, by the commit they ran at. */
  since: Array<{ headRef: string; tests: string[] }>;
  budgetMs?: number;
}

/** Why a test file uses the change directly. */
export type DirectTestReason = "changed" | "imports" | "names-path";

export interface ChangeTestScan {
  head: string;
  mergeBase: string;
  changedFiles: Array<{ path: string; deleted: boolean }>;
  /** Changed files that are shared settings, dependency lists or test setup. */
  globalChanges: string[];
  /** Every test file in the checkout. */
  testFileCount: number;
  /** Test files that drive a browser, whose use of the change imports cannot show. */
  browserTestCount: number;
  /** Whether the project's packages are managed by Bun, so `bun test` runs its tests. */
  bunProject: boolean;
  /** Test files that use the change directly, with the changed file each one uses. */
  direct: Array<{ file: string; via: string; reason: DirectTestReason }>;
  /** Changed code files no scanned test uses directly. */
  untested: string[];
  /** The owning package and runner of every direct and listed test file. */
  files: Array<{ file: string; package: string; runner: "bun" | "browser" | "other" }>;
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
}

export function scanChangeTests(
  input: ChangeTestScanInput,
  req: any,
  importTracer = createImportTracer,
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
  const tracer = importTracer(root, req, outOfTime);
  const { dependenciesOf, isCodeFile, isHelperFile, isRepositoryFile, isTestFile } = tracer;

  /** The test file and the helpers it reaches through other helpers. */
  const ownFilesCache = new Map<string, string[]>();
  function ownFilesOf(test: string): string[] {
    const known = ownFilesCache.get(test);
    if (known) return known;
    const own = [test];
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

  const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const textCache = new Map<string, string>();
  const textOf = (file: string): string => {
    let text = textCache.get(file);
    if (text === undefined) {
      text = tracer.readRepositoryText(file) ?? "";
      textCache.set(file, text);
    }
    return text;
  };
  /**
   * Full paths of changed files a test can only read at run time: anything
   * that is not code. The path must be a whole string in the test's own code.
   */
  function namedPaths(files: string[]): Array<{ path: string; pattern: RegExp }> {
    return files
      .filter((file) => !isCodeFile(file) && file.includes("/"))
      .map((file) => ({
        path: file,
        pattern: new RegExp(`["'\`](?:\\.{0,2}/)*${escapeRegExp(file)}["'\`]`),
      }));
  }

  function directUse(
    test: string,
    changed: Set<string>,
    named: Array<{ path: string; pattern: RegExp }>,
  ): { via: string; reason: DirectTestReason } | null {
    if (changed.has(test)) return { via: test, reason: "changed" };
    const own = ownFilesOf(test);
    for (const file of own) {
      if (file !== test && changed.has(file)) return { via: file, reason: "imports" };
      for (const dependency of dependenciesOf(file).deps) {
        if (changed.has(dependency)) return { via: dependency, reason: "imports" };
      }
    }
    for (const { path: changedPath, pattern } of named) {
      for (const file of own) {
        const text = textOf(file);
        if (text.includes(changedPath) && pattern.test(text)) {
          return { via: changedPath, reason: "names-path" };
        }
      }
    }
    return null;
  }

  const allTests = tracer.repositoryFiles.filter(isTestFile);
  const changedSet = new Set<string>(changedFiles.map((file) => file.path));
  const named = namedPaths([...changedSet]);
  const direct: ChangeTestScan["direct"] = [];
  const used = new Set<string>();
  for (const test of allTests) {
    if (outOfTime()) break;
    if (!isRepositoryFile(test)) continue;
    const use = directUse(test, changedSet, named);
    if (!use) continue;
    direct.push({ file: test, ...use });
    used.add(use.via);
    for (const file of ownFilesOf(test)) {
      used.add(file);
      for (const dependency of dependenciesOf(file).deps) used.add(dependency);
    }
  }
  const untested = changedFiles
    .filter((file) => !file.deleted && isCodeFile(file.path) && !isHelperFile(file.path))
    .map((file) => file.path)
    .filter((file) => !used.has(file));

  /** The changed file a test reaches through its imports, at any distance. */
  function reaches(test: string, changed: Set<string>): string | null {
    const seen = new Set<string>([test, ...tracer.preloads]);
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

  const since = input.since.map(({ headRef, tests }) => {
    const ancestor =
      childProcess.spawnSync("git", ["merge-base", "--is-ancestor", headRef, head], {
        cwd: root,
        timeout: 30_000,
      }).status === 0;
    if (!ancestor) {
      return { headRef, ancestor, changedFiles: [], globalChanges: [], affected: [] };
    }
    const later = headRef === head ? [] : changesBetween(headRef, head).map((file) => file.path);
    const laterSet = new Set(later);
    const laterNamed = namedPaths(later);
    const globalChanges = later.filter((file) => tracer.isGlobalChange(file));
    const affected: ChangeTestScan["since"][number]["affected"] = [];
    if (later.length > 0) {
      for (const test of tests) {
        if (globalChanges.length > 0) {
          affected.push({ file: test, via: globalChanges[0]!, reason: "shared-settings" });
          continue;
        }
        const use = directUse(test, laterSet, laterNamed);
        if (use) {
          affected.push({ file: test, via: use.via, reason: use.reason });
          continue;
        }
        const reached = reaches(test, laterSet);
        if (reached !== null) {
          affected.push({ file: test, via: reached || null, reason: "reaches" });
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

  // A spec may take its test function from a shared fixture, so its own
  // helpers count; any other test file has to name the browser driver itself.
  const BROWSER_DRIVER = /["'](?:@playwright\/test|playwright|cypress)["']/;
  function drivesBrowser(file: string): boolean {
    if (BROWSER_DRIVER.test(textOf(file))) return true;
    return (
      /\.spec\.[cm]?[jt]sx?$/.test(file) &&
      ownFilesOf(file).some((own) => BROWSER_DRIVER.test(textOf(own)))
    );
  }
  const packages = new Set<string>(tracer.packageDirectories.values());
  function describe(file: string): ChangeTestScan["files"][number] {
    let directory = path.posix.dirname(file);
    while (directory !== "." && !packages.has(directory)) directory = path.posix.dirname(directory);
    const runner = !isTestFile(file) ? "other" : drivesBrowser(file) ? "browser" : "bun";
    return { file, package: directory, runner };
  }
  const isBrowserTest = (file: string): boolean => describe(file).runner === "browser";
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
  const described = new Map<string, ChangeTestScan["files"][number]>();
  for (const file of [...direct.map((entry) => entry.file), ...listed]) {
    if (described.has(file)) continue;
    if (isRepositoryFile(file) && fs.existsSync(path.join(root, file))) {
      described.set(file, describe(file));
    } else if (!missing.includes(file)) {
      missing.push(file);
    }
  }
  const settings = (name: string): string | null => {
    try {
      const file = path.join(root, name);
      return fs.statSync(file).size <= 262_144 ? fs.readFileSync(file, "utf8") : null;
    } catch {
      return null; // The project has no such file.
    }
  };
  const rulesFile = ".orkestrator-change-tests.json";
  const schedulerFile = ".orkestrator-test-scheduler.json";
  const config = { rules: settings(rulesFile), scheduler: settings(schedulerFile) };
  const settingsAtBase = (name: string): string | null => {
    // Nothing is printed for a file the merge base does not have.
    if (git(["ls-tree", "--name-only", mergeBase, "--", name]).trim() === "") return null;
    const text = git(["show", `${mergeBase}:${name}`]);
    return Buffer.byteLength(text) <= 262_144 ? text : null;
  };
  const baseConfig =
    changedSet.has(rulesFile) || changedSet.has(schedulerFile)
      ? { rules: settingsAtBase(rulesFile), scheduler: settingsAtBase(schedulerFile) }
      : undefined;
  return {
    head,
    mergeBase,
    changedFiles,
    globalChanges: changedFiles
      .map((file) => file.path)
      .filter((file) => tracer.isGlobalChange(file)),
    testFileCount: allTests.length,
    browserTestCount: allTests.filter(isBrowserTest).length,
    bunProject: tracer.repositoryFiles.some((file) =>
      /(?:^|\/)(?:bun\.lockb?|bunfig\.toml)$/.test(file),
    ),
    direct: direct.filter((entry) => described.has(entry.file)),
    untested,
    files: [...described.values()],
    missing,
    directories,
    since,
    config,
    ...(baseConfig ? { baseConfig } : {}),
    incomplete,
  };
}

/**
 * `bun -e` source: reads the gzipped base64 JSON input in argv[1] and prints
 * the scan. Compressed because a long list of paths must fit one argument.
 */
export const CHANGE_TEST_SCAN_SCRIPT = `const input = JSON.parse(require("node:zlib").gunzipSync(Buffer.from(process.argv[1], "base64")).toString());
process.stdout.write(JSON.stringify((${scanChangeTests.toString()})(input, require, (${createImportTracer.toString()}))));`;
