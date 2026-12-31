import { lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { isProcessAlive } from "./temp-sweep";

// Playwright empties a config's `outputDir` when a run starts. With one fixed
// folder per config, a second run started in the same checkout deleted the
// traces the first was still writing, and its tests failed on
// `browserContext.close: ENOENT` (flake 10430). So a person's run of the
// component, public-site or preview suite writes to a folder of its own,
// `output/playwright/runs/<suite>/<UTC start time>-<runner pid>`. The names sort
// by start time, so the newest is last. Review validation keeps the folder it
// had (`reviewValidationOutputDir` gives each of its commands one), and an
// explicit `--output` still wins over the config.

/**
 * Names the run that owns the folder, as `<runner pid>:<folder>`. The runner
 * sets it when it first loads the config, and its workers, which load the
 * config again, inherit it and so resolve to the same folder.
 */
export const RUN_OUTPUT_ENV = "ORKESTRATOR_PLAYWRIGHT_RUN_OUTPUT";
/** Playwright's own variable for where `--last-failed` reads and writes `.last-run.json`. */
export const LAST_RUN_FILE_ENV = "PLAYWRIGHT_LAST_RUN_OUTPUT_FILE";
/** How many of a suite's newest run folders are kept. */
export const KEPT_RUNS = 10;
/**
 * A folder changed this recently is kept even when its owner looks dead: a
 * run in another PID namespace (a container sharing the checkout) has an
 * owner this process cannot see.
 */
export const RUN_IDLE_BEFORE_REMOVAL_MS = 60 * 60 * 1_000;

const RUN_NAME = /^\d{8}-\d{6}-([1-9]\d*)$/;

export interface BrowserRunOutputOptions {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  pid?: number;
  ppid?: number;
  now?: Date;
}

/** `20261231-204148-<pid>`: the UTC start time, then the runner's process id. */
export function browserRunName(now: Date, pid: number): string {
  const stamp = now.toISOString().replace(/\.\d+Z$/, "");
  return `${stamp.slice(0, 10).replaceAll("-", "")}-${stamp.slice(11).replaceAll(":", "")}-${pid}`;
}

/** Whether the command line names its own output folder (`--output <dir>` or `--output=<dir>`). */
export function hasExplicitOutput(argv: readonly string[]): boolean {
  return argv.some((arg) => arg === "--output" || arg.startsWith("--output="));
}

/** The folder the run that owns this process chose, when it is under `runsRoot`. */
export function inheritedRunOutputDir(
  runsRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
  ppid: number = process.ppid,
): string | undefined {
  const match = /^([1-9]\d*):(.+)$/.exec(env[RUN_OUTPUT_ENV] ?? "");
  if (!match) return undefined;
  const owner = Number(match[1]);
  const directory = match[2]!;
  // Only the runner itself (a second load of the config) and its workers
  // share its folder; any other process that inherited the variable is a run
  // of its own.
  if (owner !== pid && owner !== ppid) return undefined;
  return path.dirname(directory) === runsRoot ? directory : undefined;
}

/**
 * The `outputDir` for a browser config. `reviewDirectory` is what the config
 * used before runs had folders of their own; review validation keeps it.
 * Any other run gets a new folder under `runsRoot`, recorded in
 * {@link RUN_OUTPUT_ENV} for its workers. Unless the command line names its
 * own `--output` (or last-run file), `--last-failed` reads the suite's
 * `runsRoot/last-run.json`, which every run writes, as it read the fixed
 * folder's `.last-run.json` before.
 */
export function browserRunOutputDir(
  runsRoot: string,
  reviewDirectory: string,
  options: BrowserRunOutputOptions = {},
): string {
  const env = options.env ?? process.env;
  if (env.ORKESTRATOR_REVIEW_VALIDATION === "1") return reviewDirectory;
  const pid = options.pid ?? process.pid;
  const inherited = inheritedRunOutputDir(runsRoot, env, pid, options.ppid ?? process.ppid);
  if (inherited) return inherited;
  const directory = path.join(runsRoot, browserRunName(options.now ?? new Date(), pid));
  env[RUN_OUTPUT_ENV] = `${pid}:${directory}`;
  if (!hasExplicitOutput(options.argv ?? process.argv) && !env[LAST_RUN_FILE_ENV]) {
    env[LAST_RUN_FILE_ENV] = path.join(runsRoot, "last-run.json");
  }
  return directory;
}

export interface PruneBrowserRunsOptions {
  keep?: number;
  now?: number;
  isAlive?: (pid: number) => boolean;
}

/**
 * Removes the run folders under `runsRoot` beyond the newest `keep`, and
 * returns their paths. A folder whose runner is alive, the `current` one, or
 * one changed within {@link RUN_IDLE_BEFORE_REMOVAL_MS} is never removed.
 * Only names this module makes are considered. Never throws: two runs that
 * start together prune side by side, and a failure leaves a folder for the
 * next run.
 */
export function pruneBrowserRuns(
  runsRoot: string,
  current: string,
  options: PruneBrowserRunsOptions = {},
): string[] {
  const keep = options.keep ?? KEPT_RUNS;
  const now = options.now ?? Date.now();
  const alive = options.isAlive ?? isProcessAlive;
  let names: string[];
  try {
    names = readdirSync(runsRoot).filter((name) => RUN_NAME.test(name));
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of [...names].sort().reverse().slice(keep)) {
    const target = path.join(runsRoot, name);
    if (target === current) continue;
    const pid = Number(RUN_NAME.exec(name)![1]);
    if (pid === process.pid || alive(pid)) continue;
    try {
      const info = lstatSync(target);
      if (!info.isDirectory() || now - info.mtimeMs <= RUN_IDLE_BEFORE_REMOVAL_MS) continue;
      rmSync(target, { recursive: true, force: true });
      removed.push(target);
    } catch {
      // Already removed by another run's prune.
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
