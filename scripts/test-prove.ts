/**
 * Shows that a bug fix's new test catches its bug: runs the test on the code
 * before the fix and on the fixed code, and reports whether it fails before
 * and passes after.
 *
 *   mise run test:prove -- <test file> --test "<test name>"
 *     [--old <commit>] [--with <path>]... [--slow] [--timeout <seconds>]
 *
 * The rules for using it are in docs/development/testing-guide.md ("Prove a
 * bug-fix test"). It is run by hand once per bug fix; no suite, CI job or
 * validation plan runs it.
 *
 * - The old code is where the branch left `origin/main`, or `--old <commit>`.
 *   It gets the test file as it is now, its snapshot file and each `--with`
 *   path; everything else is the old commit's.
 * - The fixed code is `HEAD` with the working tree's uncommitted changes.
 * - Both run in their own copy inside one temporary folder (the file's tests are
 *   listed in a third, so nothing has run in these before), so neither has
 *   ignored files (build output, `.env`) that could make them differ, and the
 *   user's checkout is only read. The folder is removed at the end, also after
 *   a failure, SIGINT, SIGTERM or SIGHUP.
 * - The test runs through its owning suite (`test-files.ts`) with a filter for
 *   that one test, and Bun's JUnit report decides. Only a failed expectation
 *   on the old code counts as showing the bug.
 *
 * Every result exits 0, because the result is information and must not block
 * anything. Exit 2 is a usage error, 1 an internal failure, 128+n a signal.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { checkPatchedDependencies } from "../tests/source-guards/patched-dependencies";
import {
  CHANGED_BASE_REFS,
  CLI_BUILD_ARGS,
  CLI_TEST_OWNER,
  isSlowTestFile,
  loadTestSuiteOwners,
  ownerOf,
  planFocusedRuns,
  rootSuiteOwner,
  selectFocusedFiles,
} from "./test-files";
import {
  copyBetween,
  copyUncommitted,
  createCheckout,
  gitIn,
  linkDependencies,
  packageDirectories,
  sameDependencies,
  uncommittedPaths,
  UnsafePathError,
  withoutRepositoryVariables,
  type Git,
} from "./test-prove-checkout";
import { createStepRunner, InterruptedError, type StepRunner } from "./test-prove-process";
import {
  exactTestPattern,
  filterKey,
  LIST_ONLY_PATTERN,
  matchTestName,
  parseJunitTests,
  prove,
  sideOutcome,
  testLabel,
  type SideOutcome,
  type SideRun,
  type SourceLocation,
  type Verdict,
} from "./test-prove-verdict";

export const DEFAULT_TIMEOUT_SECONDS = 300;
export const TEMPORARY_FOLDER_PREFIX = "orkestrator-test-prove-";
const OUTPUT_TAIL_LINES = 30;
const LISTED_TEST_NAMES = 40;

export const USAGE =
  'Usage: mise run test:prove -- <test file> --test "<test name>" ' +
  "[--old <commit>] [--with <path>]... [--slow] [--timeout <seconds>]";

export class UsageError extends Error {}

export interface ProveOptions {
  file: string;
  test: string;
  /** The commit to use as the old code; default is where the branch left its base. */
  old?: string;
  /** Test support files the old code gets as well. */
  with: string[];
  slow: boolean;
  timeoutSeconds: number;
}

export function parseArguments(argv: readonly string[]): ProveOptions {
  const options = { with: [] as string[], slow: false, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS };
  const files: string[] = [];
  let test: string | undefined;
  let old: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    const inline = /^(--[a-z]+)=(.*)$/s.exec(token);
    const flag = inline?.[1] ?? token;
    const value = () => {
      const given = inline ? inline[2] : argv[(index += 1)];
      if (!given) throw new UsageError(`${flag} needs a value\n${USAGE}`);
      return given;
    };
    switch (flag) {
      case "--":
        break;
      case "-t":
      case "--test":
        if (test !== undefined) throw new UsageError(`Name one test only\n${USAGE}`);
        test = value();
        break;
      case "--old":
        old = value();
        break;
      case "--with":
        options.with.push(value());
        break;
      case "--slow":
        options.slow = true;
        break;
      case "--timeout": {
        const given = value();
        // The upper bound keeps the limit inside what a timer can hold.
        if (!/^[1-9]\d{0,5}$/.test(given)) {
          throw new UsageError(`--timeout needs whole seconds (1 to 999999), got ${given}`);
        }
        options.timeoutSeconds = Number(given);
        break;
      }
      default:
        if (token.startsWith("-")) throw new UsageError(`Unknown option ${token}\n${USAGE}`);
        files.push(token);
    }
  }
  if (files.length !== 1) throw new UsageError(`Give one test file\n${USAGE}`);
  if (test === undefined) throw new UsageError(`Name the test with --test\n${USAGE}`);
  return { ...options, file: files[0]!, test, ...(old === undefined ? {} : { old }) };
}

export interface ProveDependencies {
  /** A directory inside the repository to work on. */
  cwd: string;
  env: NodeJS.ProcessEnv;
  log: (message: string) => void;
  steps: StepRunner;
  /** Where the temporary folder is made. */
  temporaryRoot: string;
}

export type ProveResult = Verdict | "skipped";

const short = (commit: string) => commit.slice(0, 12);

/** The commit to use as the old code, and how it was chosen. */
async function resolveOldCommit(
  git: Git,
  requested: string | undefined,
): Promise<{ commit: string; origin: string }> {
  const commitOf = async (ref: string) =>
    (
      await git.query("rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`)
    )?.trim();
  if (requested !== undefined) {
    const commit = await commitOf(requested);
    if (!commit) throw new UsageError(`--old ${requested} is not a commit in this repository`);
    return { commit, origin: `--old ${requested}` };
  }
  for (const ref of CHANGED_BASE_REFS) {
    if (!(await commitOf(ref))) continue;
    const commit = (await git.query("merge-base", "HEAD", ref))?.trim();
    if (commit) return { commit, origin: `where this branch left ${ref}` };
  }
  throw new UsageError(
    `This branch has no common commit with ${CHANGED_BASE_REFS.join(" or ")}; ` +
      "name the commit before the fix with --old <commit>",
  );
}

/** Repository-relative path of an existing `--with` file or directory. */
function supportPath(root: string, bases: readonly string[], input: string): string {
  for (const base of bases) {
    const relative = path.relative(root, path.resolve(base, input));
    if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    if (existsSync(path.join(root, relative))) return relative;
  }
  throw new UsageError(`--with ${input}: no such file or directory in this checkout`);
}

/** The source under `directory` from a reported position to the end of its line. */
function sourceAt(directory: string, { file, line, column }: SourceLocation): string | undefined {
  try {
    const lines = readFileSync(path.resolve(directory, file), "utf8").split("\n");
    return lines[line - 1]?.slice(column - 1);
  } catch {
    return undefined;
  }
}

function outputTail(run: { stdout: string; stderr: string }): string | undefined {
  const lines = Bun.stripANSI(`${run.stdout}\n${run.stderr}`).trimEnd().split("\n");
  const tail = lines.slice(-OUTPUT_TAIL_LINES).filter((line) => line.trim() !== "");
  return tail.length > 0 ? tail.map((line) => `    | ${line}`).join("\n") : undefined;
}

/** Compares the test on both sides; resolves to what was reported. */
export async function runProve(
  options: ProveOptions,
  { cwd, env, log: write, steps, temporaryRoot }: ProveDependencies,
): Promise<ProveResult> {
  let folder: string | undefined;
  // The copies are gone when the report is read, so name their files as the
  // repository does.
  const log = (message: string) =>
    write(
      folder
        ? ["old", "fixed", "listing"].reduce(
            (text, side) => text.replaceAll(`${folder}/${side}/`, ""),
            message,
          )
        : message,
    );
  const top = await gitIn(steps, cwd, env).query("rev-parse", "--show-toplevel");
  if (!top) throw new UsageError(`${cwd} is not inside a Git working tree`);
  const root = top.replace(/\r?\n$/, "");
  const git = gitIn(steps, root, env);
  const bases = [realpathSync(cwd), env.MISE_ORIGINAL_CWD, root].filter((base): base is string =>
    Boolean(base),
  );

  const selection = selectFocusedFiles(root, [options.file], bases);
  const refusal = selection.refused[0];
  if (refusal) throw new UsageError(`${refusal.input}: ${refusal.reason}`);
  if (selection.files.length !== 1 || lstatSync(path.join(root, selection.files[0]!)).isDirectory())
    throw new UsageError(`Give one test file, not a directory\n${USAGE}`);
  const file = selection.files[0]!;
  const support = options.with.map((input) => supportPath(root, bases, input));
  const owner = ownerOf(file, loadTestSuiteOwners(root), rootSuiteOwner());

  if (!options.slow && isSlowTestFile(file, owner)) {
    log(
      `RESULT: skipped: ${file} is in the slow test tier (scripts/test-tiers.ts). ` +
        "Add --slow to run it.",
    );
    return "skipped";
  }

  const head = (await git.must("rev-parse", "--verify", "HEAD^{commit}")).trim();
  const old = await resolveOldCommit(git, options.old);
  const uncommitted = await uncommittedPaths(git);
  log(`Test:       ${file}: ${options.test}`);
  log(`Old code:   ${short(old.commit)} (${old.origin})`);
  log(`Fixed code: ${short(head)}${uncommitted.length > 0 ? " with uncommitted changes" : ""}`);
  const report = (verdict: Verdict, message: string): Verdict => {
    log(
      `RESULT: ${message} (old ${short(old.commit)}, fixed ${short(head)}` +
        `${uncommitted.length > 0 ? " with uncommitted changes" : ""}).`,
    );
    return verdict;
  };
  if (old.commit === head && uncommitted.length === 0) {
    return report(
      "not-proven",
      "not proven: the old and the fixed code are the same commit; name the commit before the fix with --old <commit>",
    );
  }
  const stalePatches = checkPatchedDependencies(root, { directories: [owner.directory] });
  if (stalePatches.length > 0) throw new Error(stalePatches.join("\n"));

  const childEnv = withoutRepositoryVariables(env);
  // As `test-files.ts` does: Bun sets NODE_ENV=test only when it is unset.
  delete childEnv.NODE_ENV;
  delete childEnv.ORKESTRATOR_BRIDGE_DEBUG;
  delete childEnv.ORKESTRATOR_BUILD_COMMIT;
  const timeoutMs = options.timeoutSeconds * 1000;

  folder = mkdtempSync(path.join(realpathSync(temporaryRoot), TEMPORARY_FOLDER_PREFIX));
  try {
    const sides = { old: path.join(folder, "old"), fixed: path.join(folder, "fixed") };
    const reports = path.join(folder, "reports");
    mkdirSync(reports);
    const packages = await packageDirectories(git);
    const createFixed = async (side: string) => {
      await createCheckout(steps, env, git, head, side);
      copyUncommitted(root, side, uncommitted);
      linkDependencies(root, side, packages);
    };
    await createFixed(sides.fixed);
    await createCheckout(steps, env, git, old.commit, sides.old);
    let oldSetupFailure: SideOutcome | undefined;
    const snapshot = path.join(path.dirname(file), "__snapshots__", `${path.basename(file)}.snap`);
    const sameInstall = sameDependencies(sides.old, sides.fixed);
    try {
      for (const relative of [file, snapshot, ...support]) {
        if (existsSync(path.join(sides.fixed, relative)))
          copyBetween(sides.fixed, sides.old, relative);
        else if (relative !== snapshot)
          throw new UsageError(
            `${relative} is ignored by Git, so it is not part of the fixed code`,
          );
      }
      if (support.length > 0) log(`Also given to the old code: ${support.join(", ")}`);
      if (sameInstall) {
        log("Dependencies: the same on both sides; using the installed ones");
        linkDependencies(root, sides.old, packages);
      }
    } catch (error) {
      if (!(error instanceof UnsafePathError)) throw error;
      oldSetupFailure = {
        kind: "could-not-run",
        detail: `its files could not be put in place: ${error.message}`,
      };
    }
    if (!sameInstall && !oldSetupFailure) {
      log("Dependencies: bun.lock or a patch differs; installing the old code's separately");
      const install = await steps.run(process.execPath, ["install", "--frozen-lockfile"], {
        cwd: sides.old,
        env: childEnv,
        timeoutMs,
      });
      if (install.status !== 0) {
        const tail = outputTail(install);
        if (tail) log(tail);
        oldSetupFailure = {
          kind: "could-not-run",
          detail: install.timedOut
            ? `installing its dependencies was stopped after ${options.timeoutSeconds} s`
            : "its dependencies could not be installed",
        };
      }
    }

    /** Builds what the suite needs; returns why it could not. */
    const prepareSide = async (side: string): Promise<string | undefined> => {
      const sideOwner = ownerOf(file, loadTestSuiteOwners(side), rootSuiteOwner());
      if (sideOwner.directory !== owner.directory)
        return `its test suite ${owner.directory} does not exist there`;
      if (owner.directory !== CLI_TEST_OWNER) return undefined;
      const build = await steps.run(process.execPath, [...CLI_BUILD_ARGS], {
        cwd: side,
        env: childEnv,
        timeoutMs,
      });
      if (build.status === 0) return undefined;
      const tail = outputTail(build);
      if (tail) log(tail);
      return build.timedOut
        ? `building the CLI was stopped after ${options.timeoutSeconds} s`
        : "the CLI could not be built";
    };
    let runs = 0;
    const runTest = async (side: string, pattern: string) => {
      const reportFile = path.join(reports, `${(runs += 1)}.xml`);
      const [plan] = planFocusedRuns([file], loadTestSuiteOwners(side), rootSuiteOwner(), [
        "--parallel=1",
        "-t",
        pattern,
        "--reporter=junit",
        `--reporter-outfile=${reportFile}`,
      ]);
      const cwd = path.join(side, plan!.owner.directory);
      const result = await steps.run(process.execPath, ["test", ...plan!.args], {
        cwd,
        env: { ...childEnv, ...plan!.env },
        timeoutMs,
      });
      const run: SideRun = {
        ...result,
        timeoutSeconds: options.timeoutSeconds,
        report: existsSync(reportFile) ? readFileSync(reportFile, "utf8") : undefined,
        sourceAt: (location) => sourceAt(cwd, location),
      };
      return { run, tail: outputTail(result) };
    };

    // List the file's tests first, so the name resolves to exactly one. Listing
    // runs the file's top-level code and its preloads, so it gets a copy of its
    // own: both judged runs start from a copy nothing has run in.
    const listingSide = path.join(folder, "listing");
    await createFixed(listingSide);
    const listingFailure = await prepareSide(listingSide);
    if (listingFailure) {
      return report("not-proven", `not proven: the fixed code: ${listingFailure}`);
    }
    const listing = await runTest(listingSide, LIST_ONLY_PATTERN);
    const listed = listing.run.report ? parseJunitTests(listing.run.report) : [];
    const matches = matchTestName(listed, options.test);
    if (matches.length === 0 && !listed.some(({ status }) => status === "skipped")) {
      if (listing.tail) log(listing.tail);
      const outcome = sideOutcome(listing.run, [options.test]);
      return report(
        "not-proven",
        `not proven: the test could not run on the fixed code: ${"detail" in outcome ? outcome.detail : "it holds no tests"}`,
      );
    }
    const keys = new Set(matches.map(({ chain }) => filterKey(chain)));
    const sharing = listed.filter(({ chain }) => keys.has(filterKey(chain)));
    if (keys.size === 1 && sharing.length > 1) {
      throw new UsageError(
        [
          `"${options.test}" cannot run alone: Bun's filter does not tell these tests in ${file} apart; rename one:`,
          ...sharing.map(({ chain }) => `  ${testLabel(chain)}`),
        ].join("\n"),
      );
    }
    if (matches.length !== 1) {
      const names = (matches.length > 1 ? matches : listed).map(({ chain }) => testLabel(chain));
      throw new UsageError(
        [
          matches.length > 1
            ? `"${options.test}" names ${matches.length} tests in ${file}; give one full name:`
            : `${file} has no test named "${options.test}". Its tests:`,
          ...names.slice(0, LISTED_TEST_NAMES).map((name) => `  ${name}`),
          ...(names.length > LISTED_TEST_NAMES
            ? [`  … and ${names.length - LISTED_TEST_NAMES} more`]
            : []),
        ].join("\n"),
      );
    }
    const { chain } = matches[0]!;

    const judge = async (side: string, name: string): Promise<SideOutcome> => {
      const { run, tail } = await runTest(side, exactTestPattern(chain));
      const outcome = sideOutcome(run, chain);
      log(`${name}: ${describeOutcome(outcome)}`);
      if (outcome.kind !== "passed" && outcome.kind !== "failed-check" && tail) log(tail);
      return outcome;
    };
    if (!oldSetupFailure) {
      const failure = await prepareSide(sides.old);
      if (failure) oldSetupFailure = { kind: "could-not-run", detail: failure };
    }
    const oldOutcome = oldSetupFailure ?? (await judge(sides.old, "On the old code"));
    const fixedSetupFailure = await prepareSide(sides.fixed);
    const fixedOutcome: SideOutcome = fixedSetupFailure
      ? { kind: "could-not-run", detail: fixedSetupFailure }
      : await judge(sides.fixed, "On the fixed code");
    const proof = prove(oldOutcome, fixedOutcome);
    return report(proof.verdict, proof.message);
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function describeOutcome(outcome: SideOutcome): string {
  switch (outcome.kind) {
    case "passed":
      return "passed";
    case "failed-check":
      return `failed its own check: ${outcome.detail}`;
    case "failed-otherwise":
      return `failed: ${outcome.detail}`;
    case "could-not-run":
      return `could not run: ${outcome.detail}`;
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const steps = createStepRunner();
  // Installed before the temporary folder exists, and never removed: a second
  // signal must not end the process halfway through the clean-up.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => steps.interrupt(signal));
  }
  try {
    await runProve(parseArguments(argv), {
      cwd: process.cwd(),
      env: process.env,
      log: (message) => console.log(message),
      steps,
      temporaryRoot: tmpdir(),
    });
    return 0;
  } catch (error) {
    if (error instanceof InterruptedError) {
      console.error(`test:prove was ${error.message}; its temporary folder is removed.`);
      return 128 + osConstants.signals[error.signal];
    }
    if (error instanceof UsageError) {
      console.error(error.message);
      return 2;
    }
    console.error(`test:prove failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
