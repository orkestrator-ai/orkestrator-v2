/**
 * Runs the given test files, each from the suite that owns it, and fails when
 * any of them runs no tests.
 *
 * Usage:
 *   mise run test:files -- [--parallel=N] <test file or directory>... [--allow-skipped] [-- <bun test flags>]
 *
 * A focused `bun test <path>` from the repository root is easy to get wrong in
 * this repository, and Bun's answer when it goes wrong is quiet:
 *
 * - Bun treats an argument as a path only when it starts with `./` or `/`;
 *   anything else is a name filter.
 * - The root `bunfig.toml` ignores the backend and web package trees, so even
 *   `./apps/backend/src/x.test.ts` from the root is turned back into a filter
 *   that matches nothing.
 * - When one argument matches and another does not, Bun runs what matched,
 *   exits 0 and says nothing about the rest.
 *
 * So this runner resolves each file to its owning package (the nearest
 * `apps/*`, `packages/*` or `bridges/*` directory with a Bun test script, else
 * the repository root), runs `bun test ./<file>` from that package with the
 * package script's own preloads, reads Bun's JUnit report for per-file counts,
 * and prints how many tests ran in every file. A file that is missing, is not
 * a Bun test, or runs no tests fails the command, even when Bun exited 0. So
 * does one whose results cannot be read, which is reported as that and never as
 * a file without tests.
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { checkPatchedDependencies } from "../tests/source-guards/patched-dependencies";
import { isRootNodeTestFile, ROOT_NODE_TEST_ENV } from "./root-test-sets";
import { junitReportPath } from "./test-report-dir";
import { withProgressDots } from "./test-progress-dots";
import { CONTENTION_SENSITIVE_TESTS, SLOW_TESTS } from "./test-tiers";

const repositoryRoot = path.resolve(import.meta.dir, "..");

/** A Bun test file name: `.test.` or `_test.` with a JavaScript or TypeScript extension. */
const BUN_TEST_FILE = /(?:\.test|_test)\.[cm]?[jt]sx?$/;
/** Playwright specifications (`*.spec.ts`), which Bun must not load. */
const PLAYWRIGHT_SPEC_FILE = /(?:\.spec|_spec_)[^/]*\.[cm]?[jt]sx?$/;
/** Directories never searched when a directory is passed. */
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "release"]);
/** Package scripts that run a package's Bun suite through `bun-test-tier.ts`. */
const PACKAGE_TEST_SCRIPTS = ["test:workspace", "test:bridge"] as const;
const PACKAGE_PARENTS = ["apps", "packages", "bridges"] as const;
/** Bun workers per suite; focused runs are small. */
const MAX_FOCUSED_WORKERS = 4;
const PARALLEL_FLAG = /^--parallel=[1-9]\d*$/;

export const ALLOW_SKIPPED_FLAG = "--allow-skipped";

/** A suite that owns test files: where Bun runs and the flags its package script passes. */
export interface TestSuiteOwner {
  /** Repository-relative directory, `.` for the root group. */
  directory: string;
  /** Bun flags from the package's test script, without worker counts or timings. */
  flags: string[];
  /** The suite's own discovery roots, relative to `directory`. */
  discoveryPaths: string[];
}

/**
 * The Bun flags of a package's test script (`bun-test-tier.ts <dir> <paths>
 * -- <flags>`), for one file on one worker: shell expansions (timings, worker
 * counts) are dropped and `--parallel=1` added, so preloads stay as the suite
 * has them.
 */
export function rerunFlags(script: string): string[] {
  return [...packageTestFlags(script), "--parallel=1"];
}

/** A package test script's Bun flags without shell expansions or worker counts. */
export function packageTestFlags(script: string): string[] {
  const tokens = script.trim().split(/\s+/);
  const separator = tokens.indexOf("--");
  return (separator === -1 ? [] : tokens.slice(separator + 1)).filter(
    (token) => !/[${}]/.test(token) && !token.startsWith("--parallel"),
  );
}

/** The discovery roots a package script names between its directory and `--`. */
export function packageDiscoveryPaths(script: string): string[] {
  const tokens = script.trim().split(/\s+/);
  const tier = tokens.findIndex((token) => token.endsWith("bun-test-tier.ts"));
  const separator = tokens.indexOf("--");
  if (tier === -1 || separator === -1 || separator <= tier + 2) return [];
  return tokens.slice(tier + 2, separator).map(normalizeRelative);
}

/** Every package suite of `root`, longest directory first so nested owners win. */
export function loadTestSuiteOwners(root: string): TestSuiteOwner[] {
  const owners: TestSuiteOwner[] = [];
  for (const parent of PACKAGE_PARENTS) {
    let entries: string[] = [];
    try {
      entries = readdirSync(path.join(root, parent));
    } catch {
      continue;
    }
    for (const entry of entries) {
      let scripts: Record<string, string> | undefined;
      try {
        scripts = (
          JSON.parse(readFileSync(path.join(root, parent, entry, "package.json"), "utf8")) as {
            scripts?: Record<string, string>;
          }
        ).scripts;
      } catch {
        continue;
      }
      const script = PACKAGE_TEST_SCRIPTS.map((name) => scripts?.[name]).find(Boolean);
      if (!script) continue;
      owners.push({
        directory: `${parent}/${entry}`,
        flags: packageTestFlags(script),
        discoveryPaths: packageDiscoveryPaths(script),
      });
    }
  }
  return owners.sort((a, b) => b.directory.length - a.directory.length);
}

function normalizeRelative(file: string): string {
  return path.posix.normalize(file.replaceAll("\\", "/")).replace(/^\.\//, "").replace(/\/$/, "");
}

function isUnder(file: string, directory: string): boolean {
  return (
    directory === "." || directory === "" || file === directory || file.startsWith(`${directory}/`)
  );
}

/** The suite that owns a repository-relative file: a package, else the root. */
export function ownerOf(
  file: string,
  owners: readonly TestSuiteOwner[],
  rootOwner: TestSuiteOwner,
): TestSuiteOwner {
  return owners.find((owner) => isUnder(file, owner.directory)) ?? rootOwner;
}

/** `file` relative to its owner's directory. */
export function ownerRelative(file: string, owner: TestSuiteOwner): string {
  return owner.directory === "." ? file : file.slice(owner.directory.length + 1);
}

/** Whether the owner's normal suite discovers this file (its discovery roots contain it). */
export function suiteDiscovers(file: string, owner: TestSuiteOwner): boolean {
  const relative = ownerRelative(file, owner);
  return owner.discoveryPaths.some((entry) => isUnder(relative, entry));
}

/** Whether a repository-relative file is in the slow tier of its owner. */
export function isSlowTestFile(file: string, owner: TestSuiteOwner): boolean {
  const relative = ownerRelative(file, owner);
  return (SLOW_TESTS[owner.directory] ?? []).some((pattern) =>
    new Bun.Glob(pattern).match(relative),
  );
}

/**
 * Whether a repository-relative file is contention-sensitive: in the slow tier
 * or listed in `CONTENTION_SENSITIVE_TESTS` (`test-tiers.ts`).
 */
export function isContentionSensitiveTestFile(file: string, owner: TestSuiteOwner): boolean {
  const relative = ownerRelative(file, owner);
  return (
    isSlowTestFile(file, owner) ||
    (CONTENTION_SENSITIVE_TESTS[owner.directory] ?? []).some((pattern) =>
      new Bun.Glob(pattern).match(relative),
    )
  );
}

export function isBunTestFile(file: string): boolean {
  const name = file.split("/").pop() ?? "";
  return BUN_TEST_FILE.test(name) && !PLAYWRIGHT_SPEC_FILE.test(name);
}

export interface FocusedSelection {
  /** Repository-relative test files, in the order given, each once. */
  files: string[];
  /** Inputs that cannot run, with the reason. Any refusal fails the command. */
  refused: { input: string; reason: string }[];
}

/** Repository-relative Bun test files under `directory`, sorted. */
export function listTestFiles(root: string, directory: string): string[] {
  const found: string[] = [];
  const pending = [directory];
  while (pending.length > 0) {
    const current = pending.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(path.join(root, current), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = current === "" ? entry.name : `${current}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(child);
      } else if (entry.isFile() && isBunTestFile(child)) {
        found.push(child);
      }
    }
  }
  return found.sort();
}

/**
 * Resolves each input to repository-relative Bun test files. Inputs are tried
 * relative to each of `bases` in turn (the working directory first), and a
 * directory expands to the Bun test files under it.
 */
export function selectFocusedFiles(
  root: string,
  inputs: readonly string[],
  bases: readonly string[] = [root],
): FocusedSelection {
  const files: string[] = [];
  const refused: FocusedSelection["refused"] = [];
  const add = (file: string) => {
    if (!files.includes(file)) files.push(file);
  };
  for (const input of inputs) {
    let resolved: { relative: string; directory: boolean } | undefined;
    for (const base of bases) {
      const absolute = path.resolve(base, input);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      if (relative.startsWith("..") || path.isAbsolute(relative)) continue;
      try {
        const stats = statSync(absolute);
        resolved = { relative: relative === "" ? "." : relative, directory: stats.isDirectory() };
        break;
      } catch {
        // Try the next base.
      }
    }
    if (!resolved) {
      refused.push({ input, reason: "no such file in this checkout" });
      continue;
    }
    if (resolved.directory) {
      const found = listTestFiles(root, resolved.relative === "." ? "" : resolved.relative);
      if (found.length === 0) refused.push({ input, reason: "directory holds no Bun test files" });
      found.forEach(add);
      continue;
    }
    const name = resolved.relative.split("/").pop() ?? "";
    if (PLAYWRIGHT_SPEC_FILE.test(name)) {
      refused.push({
        input,
        reason: "a Playwright spec; run it through its Playwright config, not Bun",
      });
    } else if (!BUN_TEST_FILE.test(name)) {
      refused.push({
        input,
        reason: 'not a Bun test file (the name needs ".test." or "_test.")',
      });
    } else {
      add(resolved.relative);
    }
  }
  return { files, refused };
}

/** Executed, failed and skipped tests Bun reported for one file. */
export interface FileTestCounts {
  tests: number;
  failures: number;
  skipped: number;
}

export function decodeXml(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function encodeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** Stands in for the file of a test case that Bun reported without one. */
export const NO_FILE_NAME = "(no file name)";

/**
 * Per-file counts from Bun's JUnit report, keyed by the `file` attribute of
 * each test case (relative to the directory Bun ran in, without `./`), or by
 * {@link NO_FILE_NAME}, so that no reported test is left out.
 */
export function parseJunitFileCounts(xml: string): Map<string, FileTestCounts> {
  const counts = new Map<string, FileTestCounts>();
  const testcase = /<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const match of xml.matchAll(testcase)) {
    const file = /\sfile="([^"]*)"/.exec(match[1]!)?.[1];
    const key = file === undefined ? NO_FILE_NAME : normalizeRelative(decodeXml(file));
    const entry = counts.get(key) ?? { tests: 0, failures: 0, skipped: 0 };
    entry.tests += 1;
    const body = match[3] ?? "";
    if (/<skipped\b/.test(body)) entry.skipped += 1;
    else if (/<(?:failure|error)\b/.test(body)) entry.failures += 1;
    counts.set(key, entry);
  }
  return counts;
}

/**
 * Rewrites the `file` attributes of Bun's JUnit report to the names the files
 * have relative to `cwd`, the directory Bun was started in.
 *
 * Bun names a file relative to the working directory its process has when the
 * test finishes, not the one it was started in. With one worker the tests run
 * in that same process, so a test, or a module it imports, that calls
 * `process.chdir()` changes the names: a parent directory adds the path from
 * there, a child directory shortens it, and any other makes it absolute. The
 * Cursor bridge enters `$CWD` on import, which agent sessions set to the
 * checkout, so `src/http.test.ts` was reported as
 * `bridges/cursor-bridge/src/http.test.ts` and looked like a file without tests.
 *
 * A name is rewritten only when it can mean exactly one of `files`. One that
 * names an existing file under `cwd` is taken as it is.
 */
export function restoreReportedNames(xml: string, cwd: string, files: readonly string[]): string {
  const absolute = files.map((file) => normalizeRelative(path.resolve(cwd, file)));
  const restored = new Map<string, string | undefined>();
  const restore = (reported: string): string | undefined => {
    const name = normalizeRelative(reported);
    if (files.includes(name)) return undefined;
    if (!path.isAbsolute(name) && existsSync(path.join(cwd, name))) return undefined;
    const matches = files.filter((_, index) =>
      path.isAbsolute(name) ? absolute[index] === name : absolute[index]!.endsWith(`/${name}`),
    );
    return matches.length === 1 ? matches[0] : undefined;
  };
  return xml.replace(
    /(<test(?:suite|case)\b[^>]*?\sfile=")([^"]*)"/g,
    (whole, lead: string, encoded: string) => {
      if (!restored.has(encoded)) restored.set(encoded, restore(decodeXml(encoded)));
      const name = restored.get(encoded);
      return name === undefined ? whole : `${lead}${encodeXml(name)}"`;
    },
  );
}

/** What Bun's report says about the files of one run. */
export interface RunResults {
  /** The counts of the files the run named. */
  counts: Map<string, FileTestCounts>;
  /**
   * Tests under names that fit none of those files. They belong to one of
   * them, so its own counts may be too low: a test that changes directory
   * part-way through a file splits it over two names.
   */
  unattributed: Map<string, FileTestCounts>;
  /** Why a file without counts has no result; undefined when it had no tests. */
  unreadReason: (file: string) => string | undefined;
}

/** Reads a run's report (its names already restored); `files` are the ones the run named. */
export function readRunResults(
  xml: string | undefined,
  files: readonly string[],
  status: number,
): RunResults {
  const unread = (reason: string): RunResults => ({
    counts: new Map(),
    unattributed: new Map(),
    unreadReason: () => reason,
  });
  if (xml === undefined) return unread(`Bun left no readable report, exit ${status}`);
  // Bun closes the document last, so one without the end was cut short. Its
  // counts would be too low, and a missing failure would go unnoticed.
  if (!xml.trimEnd().endsWith("</testsuites>")) {
    return unread(`Bun's report is incomplete, exit ${status}`);
  }
  const counts = new Map<string, FileTestCounts>();
  const unattributed = new Map<string, FileTestCounts>();
  for (const [name, count] of parseJunitFileCounts(xml)) {
    (files.includes(name) ? counts : unattributed).set(name, count);
  }
  // Bun lists every file it loaded as a suite, with `tests="0"` when the file
  // held no tests. Only that shows a file is empty.
  const listedEmpty = new Map<string, boolean>();
  for (const [suite] of xml.matchAll(/<testsuite\b[^>]*>/g)) {
    const file = /\sfile="([^"]*)"/.exec(suite)?.[1];
    if (file === undefined) continue;
    const name = normalizeRelative(decodeXml(file));
    listedEmpty.set(name, /\stests="0"/.test(suite) && (listedEmpty.get(name) ?? true));
  }
  return {
    counts,
    unattributed,
    unreadReason: (file) => {
      const empty = listedEmpty.get(file);
      if (empty) return undefined;
      if (unattributed.size > 0) {
        return `Bun's report has tests under other names: ${[...unattributed.keys()].slice(0, 3).join(", ")}`;
      }
      return empty === undefined
        ? `Bun's report does not mention this file, exit ${status}`
        : `Bun's report lists this file without the results of its tests, exit ${status}`;
    },
  };
}

/** Why a file has no result at all, as opposed to a result of no tests. */
export interface MissingResult {
  kind: "unread" | "not-started";
  reason: string;
}

/** One file's line in the report, and whether it counts as having run nothing. */
export interface FileVerdict {
  file: string;
  counts: FileTestCounts | undefined;
  ranNothing: boolean;
  /** Set when nothing is known about the file's tests. */
  missing?: MissingResult["kind"];
  line: string;
}

export function fileVerdict(
  file: string,
  counts: FileTestCounts | undefined,
  allowSkipped: boolean,
  missing?: MissingResult,
): FileVerdict {
  if (missing) {
    return {
      file,
      counts: undefined,
      ranNothing: false,
      missing: missing.kind,
      line:
        missing.kind === "unread"
          ? `  ${file}: results could not be read (${missing.reason})`
          : `  ${file}: not started (${missing.reason})`,
    };
  }
  if (!counts || counts.tests === 0) {
    return {
      file,
      counts,
      ranNothing: true,
      line: `  ${file}: 0 tests ran (Bun collected no tests from this file)`,
    };
  }
  const run = counts.tests - counts.skipped;
  const detail = `${run - counts.failures} pass, ${counts.failures} fail, ${counts.skipped} skip`;
  if (run === 0) {
    return {
      file,
      counts,
      ranNothing: !allowSkipped,
      line: `  ${file}: 0 tests ran (all ${counts.skipped} skipped)${allowSkipped ? "" : `; pass ${ALLOW_SKIPPED_FLAG} if that is intended`}`,
    };
  }
  return {
    file,
    counts,
    ranNothing: false,
    line: `  ${file}: ${run} ${run === 1 ? "test" : "tests"} ran (${detail})`,
  };
}

/** One `bun test` invocation for the files one suite owns. */
export interface FocusedRun {
  owner: TestSuiteOwner;
  /** Repository-relative files. */
  files: string[];
  /** Bun arguments after `test`, without the JUnit reporter flags. */
  args: string[];
  /** Variables layered over the runner's environment (the root node set's). */
  env?: Record<string, string>;
}

export function planFocusedRuns(
  files: readonly string[],
  owners: readonly TestSuiteOwner[],
  rootOwner: TestSuiteOwner,
  extraFlags: readonly string[] = [],
): FocusedRun[] {
  const byOwner = new Map<
    string,
    { owner: TestSuiteOwner; files: string[]; env?: Record<string, string> }
  >();
  for (const file of files) {
    const owner = ownerOf(file, owners, rootOwner);
    // Root files of the node set run in their own invocation without the DOM
    // preload, as the aggregate runs them (scripts/root-test-sets.ts).
    const nodeSet = owner.directory === "." && isRootNodeTestFile(file);
    const key = nodeSet ? `${owner.directory}\0node` : owner.directory;
    const entry = byOwner.get(key) ?? {
      owner,
      files: [],
      ...(nodeSet ? { env: { ...ROOT_NODE_TEST_ENV } } : {}),
    };
    entry.files.push(file);
    byOwner.set(key, entry);
  }
  return Array.from(byOwner.values()).map(({ owner, files: owned, env }) => {
    const flags = owner.flags.includes("--only-failures")
      ? owner.flags
      : [...owner.flags, "--only-failures"];
    return {
      owner,
      files: owned,
      ...(env ? { env } : {}),
      args: [
        // A `./` prefix makes Bun treat each argument as a path, never a name filter.
        ...owned.map((file) => `./${ownerRelative(file, owner)}`),
        // Dots feed the no-output watchdog of `test:logged` while a long file
        // passes, which `--only-failures` alone leaves silent.
        ...withProgressDots([
          ...flags,
          ...(extraFlags.some((flag) => PARALLEL_FLAG.test(flag))
            ? []
            : [`--parallel=${Math.min(MAX_FOCUSED_WORKERS, owned.length)}`]),
          ...extraFlags,
        ]),
      ],
    };
  });
}

export interface ParsedArguments {
  inputs: string[];
  allowSkipped: boolean;
  bunFlags: string[];
}

export function parseArguments(argv: readonly string[]): ParsedArguments {
  const separator = argv.indexOf("--");
  const own = separator === -1 ? argv : argv.slice(0, separator);
  const bunFlags = separator === -1 ? [] : argv.slice(separator + 1);
  const [first, ...rest] = own;
  const parallel = first && PARALLEL_FLAG.test(first) ? first : undefined;
  return {
    inputs: (parallel ? rest : own).filter((argument) => argument !== ALLOW_SKIPPED_FLAG),
    allowSkipped: own.includes(ALLOW_SKIPPED_FLAG),
    bunFlags: parallel ? [parallel, ...bunFlags] : [...bunFlags],
  };
}

/** Refs a branch's changes are measured from, most trustworthy first. */
export const CHANGED_BASE_REFS = ["origin/main", "main"] as const;

/** Runs `git <args>` in the repository; resolves its status and stdout. */
export type GitRunner = (args: string[]) => { status: number; stdout: string };

/** The branch's own test files, for `mise run test:changed`. */
export interface ChangedTestSelection {
  /** The ref the changes were measured from (`origin/main` when it exists). */
  baseRef: string;
  /** The commit compared against: the merge base of `HEAD` and `baseRef`. */
  base: string;
  /** Changed or added test files the tier runs, repository-relative. */
  files: string[];
  /** Changed slow-tier test files the tier leaves out. */
  slowSkipped: string[];
}

/**
 * Test files the branch changed or added since it left the main line,
 * committed or not. The merge base with `origin/main` is used rather than a
 * local `main`, which is usually stale. Only files a suite normally discovers
 * count, so intentionally failing fixtures stay out; slow-tier files are left
 * to `mise run test:slow` unless the tier includes them. Returns a reason
 * when no base ref resolves.
 */
export function changedTestFiles(
  root: string,
  tier: "default" | "slow" | "all",
  rootDiscoveryPaths: readonly string[],
  git: GitRunner,
  exists: (file: string) => boolean = (file) => {
    try {
      return statSync(path.join(root, file)).isFile();
    } catch {
      return false;
    }
  },
): ChangedTestSelection | { error: string } {
  const baseRef = CHANGED_BASE_REFS.find(
    (ref) => git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).status === 0,
  );
  if (!baseRef) return { error: `none of ${CHANGED_BASE_REFS.join(", ")} resolves to a commit` };
  const mergeBase = git(["merge-base", "HEAD", baseRef]);
  const base =
    mergeBase.status === 0 && mergeBase.stdout.trim()
      ? mergeBase.stdout.trim()
      : git(["rev-parse", `${baseRef}^{commit}`]).stdout.trim() || baseRef;
  const listed: string[] = [];
  for (const args of [
    ["diff", "--name-only", "--diff-filter=d", "-z", base],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ]) {
    const result = git(args);
    if (result.status !== 0) return { error: `git ${args[0]} failed (exit ${result.status})` };
    listed.push(...result.stdout.split("\0"));
  }
  const owners = loadTestSuiteOwners(root);
  const rootOwner = rootSuiteOwner(rootDiscoveryPaths);
  const files: string[] = [];
  const slowSkipped: string[] = [];
  for (const entry of listed) {
    const file = normalizeRelative(entry);
    if (!file || files.includes(file) || slowSkipped.includes(file)) continue;
    if (!isBunTestFile(file) || !exists(file)) continue;
    const owner = ownerOf(file, owners, rootOwner);
    if (!suiteDiscovers(file, owner)) continue;
    const slow = isSlowTestFile(file, owner);
    if (tier === "all" || (tier === "slow") === slow) files.push(file);
    else if (slow) slowSkipped.push(file);
  }
  return { baseRef, base, files: files.sort(), slowSkipped: slowSkipped.sort() };
}

// The CLI suite reads the bundles and staged resources produced by its build.
export const CLI_TEST_OWNER = "packages/cli";

/**
 * Builds the CLI through Turbo from the repository root, never with a bare
 * `bun run build` in the package. Turbo restores the build from its cache when
 * nothing it bundles changed, as it is right after the aggregate run's
 * workspace group built it; a package build rebuilt the CLI and the backend
 * inside it every time (V-8 of the 2026-12-05 efficiency report,
 * `git show 57152c1e1:docs/reports/2026-12-05-efficiency.md`).
 */
export const CLI_BUILD_ARGS = [
  "x",
  "turbo",
  "run",
  "build",
  "--filter=orkestrator",
  "--output-logs=new-only",
] as const;

export interface FocusedRunnerDependencies {
  root: string;
  /** Directories inputs are resolved against, in order. */
  bases: string[];
  env: NodeJS.ProcessEnv;
  log: (message: string) => void;
  /** Builds the CLI's test artifacts; `root` is the repository root ({@link CLI_BUILD_ARGS}). */
  buildCli: (root: string, env: NodeJS.ProcessEnv) => Promise<number>;
  /** Runs `bun test <args>` in `cwd`; resolves to its exit status. */
  runBun: (cwd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<number>;
  /** Reads the JUnit report, or undefined when Bun wrote none. */
  readReport: (file: string) => string | undefined;
  makeReportDirectory: () => string;
  removeReportDirectory: (directory: string) => void;
}

/** The repository root's own suite; `discoveryPaths` are its discovery roots. */
export const rootSuiteOwner = (discoveryPaths: readonly string[] = ["."]): TestSuiteOwner => ({
  directory: ".",
  flags: [],
  discoveryPaths: discoveryPaths.map(normalizeRelative),
});

/** Runs the focused files; returns the process exit status. */
/**
 * In review validation, leaves a copy of a suite's JUnit report in the
 * worker's report folder so the Tests table lists each test
 * (`test-report-dir.ts`). Best effort: the copy never fails the run.
 */
function keepReviewReport(
  env: NodeJS.ProcessEnv,
  owner: string,
  xml: string,
  reporterCwd: string,
): void {
  const outfile = junitReportPath(env, `files-${owner === "." ? "root" : owner}`, reporterCwd);
  if (!outfile) return;
  try {
    writeFileSync(outfile, xml, { flag: "wx", mode: 0o600 });
  } catch {
    // The worker then falls back to the test lines the command printed.
  }
}

export async function runFocusedTests(
  argv: readonly string[],
  dependencies: FocusedRunnerDependencies,
): Promise<number> {
  const { inputs, allowSkipped, bunFlags } = parseArguments(argv);
  const { log } = dependencies;
  if (inputs.length === 0) {
    log(
      "Usage: mise run test:files -- [--parallel=N] <test file or directory>... [--allow-skipped] [-- <bun test flags>]",
    );
    return 2;
  }
  const selection = selectFocusedFiles(dependencies.root, inputs, dependencies.bases);
  for (const { input, reason } of selection.refused) log(`REFUSED ${input}: ${reason}`);
  if (selection.files.length === 0) {
    log("FAIL: no test file to run, so no tests ran.");
    return 1;
  }
  const owners = loadTestSuiteOwners(dependencies.root);
  const runs = planFocusedRuns(selection.files, owners, rootSuiteOwner(), bunFlags);
  const patchProblems = checkPatchedDependencies(dependencies.root, {
    directories: [...new Set(runs.map(({ owner }) => owner.directory))],
  });
  if (patchProblems.length > 0) {
    log(`FAIL: patched-dependencies\n${patchProblems.join("\n")}`);
    return 1;
  }
  const env: NodeJS.ProcessEnv = { ...dependencies.env };
  // Bun defaults NODE_ENV to "test" only when it is unset; an inherited
  // "production" loads React's production build, which has no `act`.
  delete env.NODE_ENV;
  delete env.ORKESTRATOR_BRIDGE_DEBUG;
  delete env.ORKESTRATOR_BUILD_COMMIT;

  const verdicts: FileVerdict[] = [];
  const unattributed: { suite: string; name: string; counts: FileTestCounts }[] = [];
  let failedStatus = 0;
  let interrupted = false;
  const notStarted = (run: FocusedRun, reason: string) => {
    for (const file of run.files) {
      verdicts.push(fileVerdict(file, undefined, allowSkipped, { kind: "not-started", reason }));
    }
  };
  const reportDirectory = dependencies.makeReportDirectory();
  try {
    for (const [index, run] of runs.entries()) {
      if (interrupted) {
        notStarted(run, "the run was interrupted");
        continue;
      }
      const report = path.join(reportDirectory, `suite-${index}.xml`);
      const cwd = path.join(dependencies.root, run.owner.directory);
      if (run.owner.directory === CLI_TEST_OWNER) {
        log(`\n$ bun ${CLI_BUILD_ARGS.join(" ")}`);
        const status = await dependencies.buildCli(dependencies.root, env);
        if (status !== 0) {
          log(`CLI build failed (exit ${status}); its tests could not run.`);
          failedStatus ||= status;
          interrupted = status > 128;
          notStarted(run, "the CLI build failed");
          continue;
        }
      }
      log(`\n$ (cd ${run.owner.directory} && bun test ${run.args.join(" ")})`);
      const status = await dependencies.runBun(
        cwd,
        [...run.args, "--reporter=junit", `--reporter-outfile=${report}`],
        run.env ? { ...env, ...run.env } : env,
      );
      if (status !== 0 && failedStatus === 0) failedStatus = status;
      // Stopped by a signal: report what ran and start nothing more.
      if (status > 128) interrupted = true;
      const names = run.files.map((file) => ownerRelative(file, run.owner));
      const written = dependencies.readReport(report);
      const xml = written === undefined ? undefined : restoreReportedNames(written, cwd, names);
      if (xml !== undefined) keepReviewReport(env, run.owner.directory, xml, cwd);
      const results = readRunResults(xml, names, status);
      for (const [name, counts] of results.unattributed) {
        unattributed.push({ suite: run.owner.directory, name, counts });
      }
      for (const [position, file] of run.files.entries()) {
        const name = names[position]!;
        const found = results.counts.get(name);
        const reason = found ? undefined : results.unreadReason(name);
        verdicts.push(
          fileVerdict(file, found, allowSkipped, reason ? { kind: "unread", reason } : undefined),
        );
      }
    }
  } finally {
    dependencies.removeReportDirectory(reportDirectory);
  }

  const totals = [
    ...verdicts.map(({ counts }) => ({ counts, named: true })),
    ...unattributed.map(({ counts }) => ({ counts, named: false })),
  ].reduce(
    (sum, { counts, named }) => {
      if (!counts) return sum;
      const run = counts.tests - counts.skipped;
      return {
        run: sum.run + run,
        fail: sum.fail + counts.failures,
        skip: sum.skip + counts.skipped,
        files: sum.files + (named && run > 0 ? 1 : 0),
      };
    },
    { run: 0, fail: 0, skip: 0, files: 0 },
  );
  log(`\nFocused test files (${verdicts.length}):`);
  for (const verdict of verdicts) log(verdict.line);
  for (const { suite, name, counts } of unattributed) {
    const pass = counts.tests - counts.failures - counts.skipped;
    log(
      `  reported as ${name} in suite ${suite}, which fits no single named file: ` +
        `${pass} pass, ${counts.failures} fail, ${counts.skipped} skip`,
    );
  }
  const unread = verdicts.filter(({ missing }) => missing === "unread").length;
  const unstarted = verdicts.filter(({ missing }) => missing === "not-started").length;
  // Review validation and `test:changed` read the total from "Focused tests: N
  // ran", and take 0 to mean that no tests ran. An unknown total must not match.
  const uncertain = unread > 0 || unattributed.length > 0;
  log(
    `Focused tests: ${uncertain ? "at least " : ""}${totals.run} ran across ${totals.files} of ${verdicts.length} files — ` +
      `${totals.run - totals.fail} pass, ${totals.fail} fail, ${totals.skip} skip`,
  );
  const empty = verdicts.filter((verdict) => verdict.ranNothing);
  if (
    uncertain ||
    unstarted > 0 ||
    empty.length > 0 ||
    selection.refused.length > 0 ||
    (totals.run === 0 && !allowSkipped)
  ) {
    const reasons = [
      unread > 0
        ? `the results of ${unread} file(s) could not be read, so whether their tests passed is unknown`
        : undefined,
      unattributed.length > 0
        ? "some tests were reported under a name that fits no single named file, so the counts above may be too low"
        : undefined,
      unstarted > 0 ? `${unstarted} file(s) were not started` : undefined,
      empty.length > 0 ? `${empty.length} file(s) ran no tests` : undefined,
      selection.refused.length > 0 ? `${selection.refused.length} input(s) refused` : undefined,
      totals.run === 0 &&
      empty.length + unread + unattributed.length + unstarted === 0 &&
      !allowSkipped
        ? "no tests ran"
        : undefined,
    ].filter(Boolean);
    log(`FAIL: ${reasons.join("; ")}. A focused run must run every file it names.`);
    return failedStatus || 1;
  }
  // A test can set the exit status of the process it shares with Bun.
  return failedStatus || (totals.fail > 0 ? 1 : 0);
}

function runChild(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit" });
    // Pass the runner's signals on so Bun can stop its own workers.
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.on(signal, forward);
    const settle = (status: number) => {
      for (const signal of signals) process.off(signal, forward);
      resolve(status);
    };
    child.once("error", () => settle(1));
    child.once("close", (code, signal) =>
      settle(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 1) : 1)),
    );
  });
}

const defaultDependencies = (): FocusedRunnerDependencies => ({
  root: repositoryRoot,
  bases: [process.cwd(), process.env.MISE_ORIGINAL_CWD, repositoryRoot].filter(
    (base): base is string => Boolean(base),
  ),
  env: process.env,
  log: (message) => console.log(message),
  buildCli: (root, env) => runChild(root, [...CLI_BUILD_ARGS], env),
  runBun: (cwd, args, env) => runChild(cwd, ["test", ...args], env),
  readReport: (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
  },
  makeReportDirectory: () => mkdtempSync(path.join(tmpdir(), "orkestrator-test-files-")),
  removeReportDirectory: (directory) => rmSync(directory, { recursive: true, force: true }),
});

if (import.meta.main) {
  process.exitCode = await runFocusedTests(process.argv.slice(2), defaultDependencies());
}
