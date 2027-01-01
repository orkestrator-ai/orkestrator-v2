import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  utimesSync,
} from "node:fs";
import path from "node:path";

// Playwright empties a config's `outputDir` when a run starts. With one fixed
// folder per config, a second run started in the same checkout deleted the
// traces the first was still writing, and its tests failed on
// `browserContext.close: ENOENT` (flake 10430). So each run of the component,
// public-site or preview suite writes to a folder of its own,
// `<runs root>/<UTC start time>-<runner pid>-<random>`. The names sort by start
// time, so the newest is last. A person's runs root is
// `output/playwright/runs/<suite>`. In review validation it is the folder the
// config had before: that step runs commands of one suite side by side, and one
// command can start two runs, so that folder alone did not keep runs apart. An
// explicit `--output` still wins over the config.
//
// Containers can share the checkout, and each has PIDs of its own: the same PID
// can belong to two runs at once, or to every run a container ever starts, and
// a running runner's PID can be invisible here. So a PID never decides anything
// about a folder. The random part keeps names apart, and a running runner keeps
// its folder's modification time fresh (`keepRunFolderFresh`), which any other
// process on the checkout can read.

/**
 * Names the run that owns the folder, as `<runner pid>:<folder>`. The runner
 * sets it when it first loads the config, and its workers, which load the
 * config again, inherit it and so resolve to the same folder.
 */
export const RUN_OUTPUT_ENV = "ORKESTRATOR_PLAYWRIGHT_RUN_OUTPUT";
/** Playwright's own variable for where `--last-failed` reads and writes `.last-run.json`. */
export const LAST_RUN_FILE_ENV = "PLAYWRIGHT_LAST_RUN_OUTPUT_FILE";
/** A suite's published last run, beside its run folders. */
export const SHARED_LAST_RUN_FILE = "last-run.json";
/** How many of a suite's newest run folders are kept. */
export const KEPT_RUNS = 10;
/**
 * A folder is removed only when it has not changed for this long. A running
 * runner refreshes its folder every {@link RUN_REFRESH_INTERVAL_MS}, so an
 * older one belongs to a run that ended.
 */
export const RUN_IDLE_BEFORE_REMOVAL_MS = 60 * 60 * 1_000;
/** How often a running runner refreshes its folder's modification time. */
export const RUN_REFRESH_INTERVAL_MS = 15_000;

const RUN_NAME = /^\d{8}-\d{6}-[1-9]\d*-[0-9a-f]{8}$/;
const PRIVATE_LAST_RUN_NAME = /^\.last-run-(.+)\.json$/;

export interface BrowserRunOutputOptions {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  pid?: number;
  ppid?: number;
  now?: Date;
}

/**
 * `20261231-204148-<pid>-<random>`: the UTC start time, the runner's process
 * id, and eight random hex digits, because runners in two containers can share
 * both the second and the PID.
 */
export function browserRunName(
  now: Date,
  pid: number,
  random: string = randomBytes(4).toString("hex"),
): string {
  const stamp = now.toISOString().replace(/\.\d+Z$/, "");
  return `${stamp.slice(0, 10).replaceAll("-", "")}-${stamp.slice(11).replaceAll(":", "")}-${pid}-${random}`;
}

/** Whether the command line names its own output folder (`--output <dir>` or `--output=<dir>`). */
export function hasExplicitOutput(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--output" || arg.startsWith("--output="));
}

/** Splits a `<runner pid>:<folder>` variable, as {@link RUN_OUTPUT_ENV} holds. */
function parseRunnerFolder(
  value: string | undefined,
): { owner: number; directory: string } | undefined {
  const match = /^([1-9]\d*):(.+)$/.exec(value ?? "");
  return match ? { owner: Number(match[1]), directory: match[2]! } : undefined;
}

/**
 * The folder in a `<runner pid>:<folder>` variable when this process is that
 * runner (a second load of the config) or one of its workers. Any other
 * process that inherited the variable is a run of its own.
 */
export function runnerFolder(
  value: string | undefined,
  pid: number = process.pid,
  ppid: number = process.ppid,
): string | undefined {
  const parsed = parseRunnerFolder(value);
  return parsed && (parsed.owner === pid || parsed.owner === ppid) ? parsed.directory : undefined;
}

/** The folder the run that owns this process chose, when it is under `runsRoot`. */
export function inheritedRunOutputDir(
  runsRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
  ppid: number = process.ppid,
): string | undefined {
  const directory = runnerFolder(env[RUN_OUTPUT_ENV], pid, ppid);
  return directory && path.dirname(directory) === runsRoot ? directory : undefined;
}

/** Where the run that owns `directory` has Playwright write its last-run file. */
export function privateLastRunFile(directory: string): string {
  return path.join(path.dirname(directory), `.last-run-${path.basename(directory)}.json`);
}

/**
 * Moves a finished run's last-run file into place as the suite's shared one,
 * which `--last-failed` reads. A rename replaces the file whole, so a reader
 * never sees part of a report and two runs that finish together never mix
 * theirs: the later one wins. A file that is missing or incomplete (a run
 * stopped while writing it) is not published. Never throws.
 */
export function publishLastRun(privateFile: string, sharedFile: string): boolean {
  try {
    JSON.parse(readFileSync(privateFile, "utf8"));
    renameSync(privateFile, sharedFile);
    return true;
  } catch {
    removeQuietly(privateFile);
    return false;
  }
}

function removeQuietly(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    // Left for a later run's prune.
  }
}

/**
 * The `outputDir` for a browser config: a new folder for this run, recorded in
 * {@link RUN_OUTPUT_ENV} for its workers. It is under `personRunsRoot`, or in
 * review validation under `reviewDirectory`, the folder the config used before
 * runs had folders of their own. Unless the command line names its own
 * `--output` (or the caller a last-run file), Playwright writes the run's
 * last-run file to {@link privateLastRunFile}, and the global setup publishes
 * it as `last-run.json` beside the run folders when the runner exits.
 * Playwright reads the file it writes, so `--last-failed` starts from a copy
 * of the published one.
 */
export function browserRunOutputDir(
  personRunsRoot: string,
  reviewDirectory: string,
  options: BrowserRunOutputOptions = {},
): string {
  const env = options.env ?? process.env;
  const runsRoot = env.ORKESTRATOR_REVIEW_VALIDATION === "1" ? reviewDirectory : personRunsRoot;
  const pid = options.pid ?? process.pid;
  const inherited = inheritedRunOutputDir(runsRoot, env, pid, options.ppid ?? process.ppid);
  if (inherited) return inherited;
  const argv = options.argv ?? process.argv;
  // A run started from inside another inherits that run's private last-run
  // file, which is not a choice its caller made.
  const outer = parseRunnerFolder(env[RUN_OUTPUT_ENV]);
  if (outer && env[LAST_RUN_FILE_ENV] === privateLastRunFile(outer.directory)) {
    delete env[LAST_RUN_FILE_ENV];
  }
  const directory = path.join(runsRoot, browserRunName(options.now ?? new Date(), pid));
  env[RUN_OUTPUT_ENV] = `${pid}:${directory}`;
  if (!hasExplicitOutput(argv) && !env[LAST_RUN_FILE_ENV]) {
    const lastRunFile = privateLastRunFile(directory);
    env[LAST_RUN_FILE_ENV] = lastRunFile;
    if (argv.includes("--last-failed")) {
      try {
        copyFileSync(path.join(runsRoot, SHARED_LAST_RUN_FILE), lastRunFile);
      } catch {
        // No run has finished yet, so Playwright runs every test.
      }
    }
  }
  return directory;
}

export interface KeepRunFolderFreshOptions {
  /** Calls `refresh` repeatedly until the function it returns is called. */
  every?: (refresh: () => void) => () => void;
  now?: () => Date;
}

function everyRefreshInterval(refresh: () => void): () => void {
  const timer = setInterval(refresh, RUN_REFRESH_INTERVAL_MS);
  // Never keeps the runner alive on its own.
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Marks `directory` as in use for as long as this runner works, by refreshing
 * its modification time. Tests write inside subfolders, which leaves the run
 * folder's own time alone, so without this a long run would look idle. It
 * works across PID namespaces and on container mounts that do not pass file
 * locks on, and a runner that is killed simply stops refreshing. Returns the
 * function that stops it, which refreshes once more so that a run's files
 * stay for an hour after it ends.
 */
export function keepRunFolderFresh(
  directory: string,
  options: KeepRunFolderFreshOptions = {},
): () => void {
  const refresh = () => {
    const now = options.now?.() ?? new Date();
    try {
      utimesSync(directory, now, now);
    } catch {
      // Playwright makes the folder when a test first writes to it.
    }
  };
  refresh();
  const stop = (options.every ?? everyRefreshInterval)(refresh);
  return () => {
    stop();
    refresh();
  };
}

export interface PruneBrowserRunsOptions {
  keep?: number;
  now?: number;
}

/**
 * Removes the run folders under `runsRoot` beyond the newest `keep`, and
 * returns their paths. The `current` one, and one changed within
 * {@link RUN_IDLE_BEFORE_REMOVAL_MS} (every running run's, see
 * {@link keepRunFolderFresh}), is never removed. Also removes private last-run
 * files as old, which runs that were killed left behind. Only names this
 * module makes are considered. Never throws: two runs that start together
 * prune side by side, and a failure leaves a folder for the next run.
 */
export function pruneBrowserRuns(
  runsRoot: string,
  current: string,
  options: PruneBrowserRunsOptions = {},
): string[] {
  const keep = options.keep ?? KEPT_RUNS;
  const now = options.now ?? Date.now();
  let names: string[];
  try {
    names = readdirSync(runsRoot);
  } catch {
    return [];
  }
  const isIdle = (target: string, kind: "directory" | "file"): boolean => {
    try {
      const info = lstatSync(target);
      const matches = kind === "directory" ? info.isDirectory() : info.isFile();
      return matches && now - info.mtimeMs > RUN_IDLE_BEFORE_REMOVAL_MS;
    } catch {
      // Already removed by another run's prune.
      return false;
    }
  };

  for (const name of names) {
    const run = PRIVATE_LAST_RUN_NAME.exec(name)?.[1];
    const target = path.join(runsRoot, name);
    if (run && RUN_NAME.test(run) && isIdle(target, "file")) removeQuietly(target);
  }

  const removed: string[] = [];
  const runs = names.filter((name) => RUN_NAME.test(name));
  for (const name of runs.sort().reverse().slice(keep)) {
    const target = path.join(runsRoot, name);
    if (target === current || !isIdle(target, "directory")) continue;
    try {
      rmSync(target, { recursive: true, force: true });
      removed.push(target);
    } catch {
      // Left for the next run.
    }
  }
  return removed;
}

/** Whether a run folder holds anything besides Playwright's `.last-run.json`. */
export function runLeftEvidence(directory: string): boolean {
  try {
    return readdirSync(directory).some((name) => name !== ".last-run.json");
  } catch {
    return false;
  }
}

/** A path relative to the working directory when it is inside it, for shorter log lines. */
export function displayPath(directory: string, cwd: string = process.cwd()): string {
  const relative = path.relative(cwd, directory);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative
    : directory;
}
