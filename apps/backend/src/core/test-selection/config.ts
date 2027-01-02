/**
 * A project's own rules for its changes' tests: `.orkestrator-change-tests.json`,
 * plus the on-demand suites the `commandProfiles` of
 * `.orkestrator-test-scheduler.json` already declare. They are two files
 * because a validation worker ignores a scheduler file over 16 KiB.
 *
 * Every part is optional. A project without the file, or without a part,
 * falls back to what the agent handed over; an unreadable file is reported in
 * the list's notes, never silently ignored.
 */
import { REVIEW_VALIDATION_MAX_TIMEOUT_MS } from "@orkestrator/protocol/review-workflow";
import type { ChangeTestScan } from "./scanner.js";
import { checkWrappers, unwrapped } from "./wrappers.js";

export const CHANGE_TEST_RULES_FILE = ".orkestrator-change-tests.json";
export const SCHEDULER_RULES_FILE = ".orkestrator-test-scheduler.json";

/** The longest limit a project may set for one command. */
export const MAX_TIME_LIMIT_MINUTES = REVIEW_VALIDATION_MAX_TIMEOUT_MS / 60_000;

/** The two files' contents, as the scan read them. */
export interface ChangeTestConfigSources {
  rules: string | null;
  scheduler: string | null;
}

export interface ChangeTestRunner {
  files: string[];
  /** Runs the named files, with `{files}` where they go; null when they cannot run here. */
  command: string | null;
  /** Why they cannot run here. */
  reason?: string;
  /**
   * How to run only some tests of a file, and how to list all of them, for a runner
   * without an adapter (`ruled-runner.ts`). Keys of their own, because a version that
   * does not know them still has to run `command` as it is.
   */
  tests?: ChangeTestNamedRunner;
}

export interface ChangeTestNamedRunner {
  /** Holds `{files}` and `{tests}`; each test's full name becomes one argument. */
  command: string;
  /** Holds `{files}`; prints the full name of each test on a line of its own. */
  list: string;
}

export interface ChangeTestSuiteRule {
  when: string[];
  command: string;
  reason?: string;
}

/** Test files a change to these paths needs, for a link imports do not show. */
export interface ChangeTestFileRule {
  when: string[];
  files: string[];
  reason?: string;
}

/** How long a command may run, where the default is too short for this project. */
export interface ChangeTestTimeLimit {
  /** The command as it is listed, or a runner's command with its `{files}`. */
  command: string;
  minutes: number;
}

export interface ChangeTestConfig {
  runners: ChangeTestRunner[];
  tests: ChangeTestFileRule[];
  checks: string[];
  suites: ChangeTestSuiteRule[];
  documentation?: { files: string[]; checks: string[] };
  /** The whole suite, and which test files a run of it includes. */
  fullSuite?: { command: string; covers: string[]; except: string[] };
  timeLimits: ChangeTestTimeLimit[];
  /** Commands that change nothing about the one they run (`wrappers.ts`). */
  wrappers: string[];
  /** On-demand suites from `commandProfiles`, without a second form that adds nothing. */
  onDemand: ChangeTestSuiteRule[];
  /**
   * Every command the worker skips or replaces when none of these files changed,
   * unless it was asked for by name.
   */
  restricted: ChangeTestSuiteRule[];
  /** Whether the project states any rule of its own in its rules file. */
  declared: boolean;
  problem?: string;
}

const EMPTY: ChangeTestConfig = {
  runners: [],
  tests: [],
  checks: [],
  suites: [],
  timeLimits: [],
  wrappers: [],
  onDemand: [],
  restricted: [],
  declared: false,
};

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const word = (value: unknown, max = 1_024): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

function words(value: unknown, name: string, max = 200): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max || !value.every((entry) => word(entry))) {
    throw new Error(`${name} must be a list of at most ${max} non-empty strings`);
  }
  return value as string[];
}

function section(value: unknown, name: string): Record<string, unknown> {
  if (!record(value)) throw new Error(`${name} must be an object`);
  return value;
}

/** A runner rule's commands for some tests of a file. One of them alone could not be used. */
function namedRunner(
  { command, testsCommand, listCommand }: Record<string, unknown>,
  name: string,
): ChangeTestNamedRunner | undefined {
  if (testsCommand === undefined && listCommand === undefined) return undefined;
  if (command === null) throw new Error(`${name} needs a command beside its testsCommand`);
  if (!word(testsCommand) || !testsCommand.includes("{files}")) {
    throw new Error(`${name}.testsCommand must contain {files} and {tests}`);
  }
  // In quotes, or joined to other text, the names would not stay one argument each.
  if (!/^(?:(?!\{tests\}).)*\s\{tests\}(?=\s|$)(?:(?!\{tests\}).)*$/s.test(testsCommand)) {
    throw new Error(`${name}.testsCommand must contain {tests} once, with a space on each side`);
  }
  if (!word(listCommand) || !listCommand.includes("{files}")) {
    throw new Error(`${name}.listCommand must contain {files}, and goes with testsCommand`);
  }
  return { command: testsCommand, list: listCommand };
}

/** Suites whose `onDemand.when` rule may match, and every command with such a rule. */
function onDemandSuites(profiles: unknown): Pick<ChangeTestConfig, "onDemand" | "restricted"> {
  const onDemand: ChangeTestSuiteRule[] = [];
  const restricted: ChangeTestSuiteRule[] = [];
  if (!record(profiles)) return { onDemand, restricted };
  for (const [command, profile] of Object.entries(profiles)) {
    if (!record(profile) || !record(profile.onDemand)) continue;
    const when = profile.onDemand.when;
    if (!Array.isArray(when) || !when.every((entry) => word(entry))) continue;
    const rule = { command, when: when as string[] };
    restricted.push(rule);
    // With `instead` the rule only permits a broader run of a suite the
    // project otherwise runs normally, so a match does not ask for it.
    if (profile.onDemand.instead === undefined) onDemand.push(rule);
  }
  return { onDemand, restricted };
}

/** Leaves out a wrapped suite whose own command has a rule for all the same files. */
function withoutWrapped(
  rules: ChangeTestSuiteRule[],
  wrappers: readonly string[],
): ChangeTestSuiteRule[] {
  return rules.filter(
    (rule) =>
      !rules.some(
        (other) =>
          other !== rule &&
          other.command === unwrapped(rule.command, wrappers) &&
          rule.when.every((pattern) => other.when.includes(pattern)),
      ),
  );
}

const unread = (file: string, error: unknown): string =>
  `The project's test rules in ${file} could not be read (${error instanceof Error ? error.message : String(error)}), so they were not applied.`;

/**
 * Reads the project's rules. `base` are those of the merge base, for a change
 * that edits them: a wrapper counts only where both declare it. One the change
 * adds could otherwise name a command that runs nothing as the same suite as a
 * required test, and take its place.
 */
export function parseChangeTestConfig(
  sources: ChangeTestConfigSources,
  base?: ChangeTestConfigSources,
): ChangeTestConfig {
  const config = readRules(sources);
  const before = base && readRules(base).wrappers;
  const wrappers = before
    ? config.wrappers.filter((wrapper) => before.includes(wrapper))
    : config.wrappers;
  return { ...config, wrappers, onDemand: withoutWrapped(config.onDemand, wrappers) };
}

/** The rules in force for a scanned change. */
export function changeTestConfigFor(
  scan: Pick<ChangeTestScan, "changedFiles" | "config" | "baseConfig">,
): ChangeTestConfig {
  return parseChangeTestConfig(
    scan.config,
    editedRuleFiles(scan).length > 0
      ? (scan.baseConfig ?? { rules: null, scheduler: null })
      : undefined,
  );
}

/** The project's rule files this change edits. */
export function editedRuleFiles({ changedFiles }: Pick<ChangeTestScan, "changedFiles">): string[] {
  return changedFiles
    .map((file) => file.path)
    .filter((file) => file === CHANGE_TEST_RULES_FILE || file === SCHEDULER_RULES_FILE);
}

function readRules(sources: ChangeTestConfigSources): ChangeTestConfig {
  let scheduled = onDemandSuites(undefined);
  let schedulerProblem: string | undefined;
  try {
    if (sources.scheduler !== null) {
      scheduled = onDemandSuites(
        section(JSON.parse(sources.scheduler), "the file").commandProfiles,
      );
    }
  } catch (error) {
    schedulerProblem = unread(SCHEDULER_RULES_FILE, error);
  }
  const base = {
    ...EMPTY,
    ...scheduled,
    ...(schedulerProblem ? { problem: schedulerProblem } : {}),
  };
  if (sources.rules === null) return base;
  try {
    const rules = section(JSON.parse(sources.rules), "the file");
    const list = (value: unknown, name: string): Record<string, unknown>[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.length > 100) throw new Error(`${name} must be a list`);
      return value.map((entry, index) => section(entry, `${name}[${index}]`));
    };
    const runners = list(rules.runners, "runners").map((entry, index) => {
      const name = `runners[${index}]`;
      if (entry.command !== null && !(word(entry.command) && entry.command.includes("{files}"))) {
        throw new Error(`${name}.command must contain {files}, or be null`);
      }
      const tests = namedRunner(entry, name);
      return {
        files: words(entry.files, `${name}.files`),
        command: entry.command as string | null,
        ...(tests ? { tests } : {}),
        ...(word(entry.reason) ? { reason: entry.reason } : {}),
      };
    });
    const suites = list(rules.suites, "suites").map((entry, index) => {
      const name = `suites[${index}]`;
      if (!word(entry.command)) throw new Error(`${name}.command must be a command`);
      return {
        when: words(entry.when, `${name}.when`),
        command: entry.command,
        ...(word(entry.reason) ? { reason: entry.reason } : {}),
      };
    });
    const tests = list(rules.tests, "tests").map((entry, index) => {
      const name = `tests[${index}]`;
      const files = words(entry.files, `${name}.files`);
      if (files.length === 0) throw new Error(`${name}.files must name a test file`);
      const when = words(entry.when, `${name}.when`);
      // It would add nothing, and keep the tests it names from being found.
      if (when.length === 0) throw new Error(`${name}.when must name the files it watches`);
      return {
        when,
        files,
        ...(word(entry.reason) ? { reason: entry.reason } : {}),
      };
    });
    const timeLimits = list(rules.timeLimits, "timeLimits").map((entry, index) => {
      const name = `timeLimits[${index}]`;
      if (!word(entry.command)) throw new Error(`${name}.command must be a command`);
      const { minutes } = entry;
      if (
        !Number.isSafeInteger(minutes) ||
        (minutes as number) < 1 ||
        (minutes as number) > MAX_TIME_LIMIT_MINUTES
      ) {
        throw new Error(
          `${name}.minutes must be a whole number from 1 to ${MAX_TIME_LIMIT_MINUTES}`,
        );
      }
      return { command: entry.command, minutes: minutes as number };
    });
    const documentation =
      rules.documentation === undefined ? undefined : section(rules.documentation, "documentation");
    const fullSuite =
      rules.fullSuite === undefined ? undefined : section(rules.fullSuite, "fullSuite");
    if (fullSuite && !word(fullSuite.command)) {
      throw new Error("fullSuite.command must be a command");
    }
    return {
      ...base,
      runners,
      tests,
      suites,
      timeLimits,
      wrappers: checkWrappers(words(rules.wrappers, "wrappers", 20)),
      checks: words(rules.checks, "checks", 12),
      ...(documentation
        ? {
            documentation: {
              files: words(documentation.files, "documentation.files"),
              checks: words(documentation.checks, "documentation.checks", 12),
            },
          }
        : {}),
      ...(fullSuite
        ? {
            fullSuite: {
              command: fullSuite.command as string,
              covers: words(fullSuite.covers, "fullSuite.covers"),
              except: words(fullSuite.except, "fullSuite.except", 400),
            },
          }
        : {}),
      declared: true,
    };
  } catch (error) {
    return {
      ...base,
      problem: [schedulerProblem, unread(CHANGE_TEST_RULES_FILE, error)].filter(Boolean).join(" "),
    };
  }
}

/**
 * How the project runs this test file: the first runner for it with a command.
 * A file only gets here when no rule that counts leaves it out, so a null one
 * is passed over.
 */
export function commandRunnerFor(
  file: string,
  config: ChangeTestConfig,
): (ChangeTestRunner & { command: string }) | undefined {
  return config.runners.find(
    (runner): runner is ChangeTestRunner & { command: string } =>
      runner.command !== null && matchesAny(file, runner.files),
  );
}

/**
 * The project's own time limit for a command, in milliseconds: the one that
 * names it as it is, else the one for the same suite.
 */
export function timeLimitFor(command: string, config: ChangeTestConfig): number | undefined {
  const key = (value: string): string => value.replace(/\s+/g, " ").trim();
  const suite = (value: string): string => key(unwrapped(value, config.wrappers));
  const rule =
    config.timeLimits.find((entry) => key(entry.command) === key(command)) ??
    config.timeLimits.find((entry) => suite(entry.command) === suite(command));
  return rule && rule.minutes * 60_000;
}

const globs = new Map<string, Bun.Glob>();

export function matchesAny(file: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    let glob = globs.get(pattern);
    if (!glob) {
      if (globs.size > 2_000) globs.clear();
      glob = new Bun.Glob(pattern);
      globs.set(pattern, glob);
    }
    return glob.match(file);
  });
}
