/**
 * A project's own rules for its changes' tests: the `changeTests` section of
 * `.orkestrator-test-scheduler.json`, plus the on-demand suites its
 * `commandProfiles` already declare. Older workers ignore the section.
 *
 * Every part is optional. A project without the file, or without a part,
 * falls back to what the agent handed over; an unreadable section is reported
 * in the list's notes, never silently ignored.
 */

export interface ChangeTestRunner {
  files: string[];
  /** Runs the named files, with `{files}` where they go; null when they cannot run here. */
  command: string | null;
  /** Why they cannot run here. */
  reason?: string;
}

export interface ChangeTestSuiteRule {
  when: string[];
  command: string;
  reason?: string;
}

export interface ChangeTestConfig {
  runners: ChangeTestRunner[];
  checks: string[];
  suites: ChangeTestSuiteRule[];
  documentation?: { files: string[]; checks: string[] };
  /** The whole suite, and which test files a run of it includes. */
  fullSuite?: { command: string; covers: string[]; except: string[] };
  /** On-demand suites from `commandProfiles`, already reduced to one command each. */
  onDemand: ChangeTestSuiteRule[];
  /** Whether the project states any rule of its own under `changeTests`. */
  declared: boolean;
  problem?: string;
}

const EMPTY: ChangeTestConfig = {
  runners: [],
  checks: [],
  suites: [],
  onDemand: [],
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

/** Suites whose `onDemand.when` rule may match, without wrappers and duplicates. */
function onDemandSuites(profiles: unknown): ChangeTestSuiteRule[] {
  if (!record(profiles)) return [];
  const rules: ChangeTestSuiteRule[] = [];
  for (const [command, profile] of Object.entries(profiles)) {
    if (!record(profile) || !record(profile.onDemand)) continue;
    // With `instead` the rule only permits a broader run of a suite the
    // project otherwise runs normally, so a match does not ask for it.
    if (profile.onDemand.instead !== undefined) continue;
    const when = profile.onDemand.when;
    if (!Array.isArray(when) || !when.every((entry) => word(entry))) continue;
    rules.push({ command, when: when as string[] });
  }
  // `test:logged -- … -- <command>` runs the same suite as `<command>`.
  return rules.filter(
    (rule) =>
      !rules.some((other) => other !== rule && rule.command.endsWith(` -- ${other.command}`)),
  );
}

export function parseChangeTestConfig(source: string | null): ChangeTestConfig {
  if (source === null) return EMPTY;
  let onDemand: ChangeTestSuiteRule[] = [];
  try {
    const root = section(JSON.parse(source), "the file");
    onDemand = onDemandSuites(root.commandProfiles);
    if (root.changeTests === undefined) return { ...EMPTY, onDemand };
    const rules = section(root.changeTests, "changeTests");
    const list = (value: unknown, name: string): Record<string, unknown>[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.length > 50) throw new Error(`${name} must be a list`);
      return value.map((entry, index) => section(entry, `${name}[${index}]`));
    };
    const runners = list(rules.runners, "changeTests.runners").map((entry, index) => {
      const name = `changeTests.runners[${index}]`;
      if (entry.command !== null && !(word(entry.command) && entry.command.includes("{files}"))) {
        throw new Error(`${name}.command must contain {files}, or be null`);
      }
      return {
        files: words(entry.files, `${name}.files`),
        command: entry.command as string | null,
        ...(word(entry.reason) ? { reason: entry.reason } : {}),
      };
    });
    const suites = list(rules.suites, "changeTests.suites").map((entry, index) => {
      const name = `changeTests.suites[${index}]`;
      if (!word(entry.command)) throw new Error(`${name}.command must be a command`);
      return {
        when: words(entry.when, `${name}.when`),
        command: entry.command,
        ...(word(entry.reason) ? { reason: entry.reason } : {}),
      };
    });
    const documentation =
      rules.documentation === undefined
        ? undefined
        : section(rules.documentation, "changeTests.documentation");
    const fullSuite =
      rules.fullSuite === undefined ? undefined : section(rules.fullSuite, "changeTests.fullSuite");
    if (fullSuite && !word(fullSuite.command)) {
      throw new Error("changeTests.fullSuite.command must be a command");
    }
    return {
      runners,
      suites,
      checks: words(rules.checks, "changeTests.checks", 12),
      ...(documentation
        ? {
            documentation: {
              files: words(documentation.files, "changeTests.documentation.files"),
              checks: words(documentation.checks, "changeTests.documentation.checks", 12),
            },
          }
        : {}),
      ...(fullSuite
        ? {
            fullSuite: {
              command: fullSuite.command as string,
              covers: words(fullSuite.covers, "changeTests.fullSuite.covers"),
              except: words(fullSuite.except, "changeTests.fullSuite.except", 400),
            },
          }
        : {}),
      onDemand,
      declared: true,
    };
  } catch (error) {
    return {
      ...EMPTY,
      onDemand,
      problem: `The project's test rules in .orkestrator-test-scheduler.json could not be read (${error instanceof Error ? error.message : String(error)}), so they were not applied.`,
    };
  }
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
