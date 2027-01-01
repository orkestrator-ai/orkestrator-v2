import type { ProjectMachineNeeds } from "@orkestrator/protocol/contract/domains/projects";
import { MACHINE_CONDITION_BOUNDS } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";

import type { CommandContext } from "../commands/index.js";
import {
  gitFileReader,
  readDefaultBranchConfigText,
  type GitBlobReader,
} from "../setup-approval.js";
import type { TicketChecks } from "../test-selection/index.js";
import { PREREQUISITES } from "./prerequisites.js";

/**
 * What a project's checks need of a machine: what it names itself under
 * `machine` in its rules file (docs/architecture/test-step.md, "Project
 * rules"), and what the commands of a ticket say by themselves.
 *
 * Everything here is text that is compared. Nothing of it is ever run.
 */

/** `CHANGE_TEST_RULES_FILE` of `test-selection/config.ts`. */
const RULES_FILE = ".orkestrator-change-tests.json";
const MAX_RULES = 50;
const MAX_WHEN = 20;
/**
 * How long a reader of a machine waits for the project's names. Git may hang on
 * a slow disk, and the machine has to be asked all the same.
 */
export const PROJECT_NEEDS_TIMEOUT_MS = 3_000;

const NOTHING: ProjectMachineNeeds = { needs: [], checks: [], problem: null };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function texts(value: unknown, name: string, most: number): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > most ||
    !value.every(
      (entry) =>
        typeof entry === "string" && entry.trim() && entry.length <= MACHINE_CONDITION_BOUNDS.label,
    )
  ) {
    throw new Error(
      `${name} must be a list of at most ${most} names of up to ${MACHINE_CONDITION_BOUNDS.label} characters`,
    );
  }
  return (value as string[]).map((entry) => entry.trim());
}

/** The `machine` part of the rules file. A mistake in it is reported, never passed over. */
export function parseProjectMachineNeeds(text: string): ProjectMachineNeeds {
  if (!text.trim()) return NOTHING;
  try {
    const rules: unknown = JSON.parse(text);
    if (!isRecord(rules)) throw new Error("the file must be an object");
    if (rules.machine === undefined) return NOTHING;
    const { machine } = rules;
    if (!isRecord(machine)) throw new Error("machine must be an object");
    const { checks = [] } = machine;
    if (!Array.isArray(checks) || checks.length > MAX_RULES)
      throw new Error(`machine.checks must be a list of at most ${MAX_RULES}`);
    return {
      needs: texts(machine.needs, "machine.needs", MACHINE_CONDITION_BOUNDS.lookFor),
      checks: checks.map((entry: unknown, index) => {
        const name = `machine.checks[${index}]`;
        if (!isRecord(entry)) throw new Error(`${name} must be an object`);
        const when = texts(entry.when, `${name}.when`, MAX_WHEN);
        const needs = texts(entry.needs, `${name}.needs`, MACHINE_CONDITION_BOUNDS.lookFor);
        if (!when.length || !needs.length)
          throw new Error(`${name} must say when it counts and what it needs`);
        return { when, needs };
      }),
      problem: null,
    };
  } catch (error) {
    return {
      ...NOTHING,
      problem:
        `The machine part of ${RULES_FILE} could not be read: ${(error as Error).message}`.slice(
          0,
          MACHINE_CONDITION_BOUNDS.text,
        ),
    };
  }
}

/** From the default branch of this machine's checkout, without fetching. */
export async function readProjectMachineNeeds(
  projectId: string,
  context: Pick<CommandContext, "storage">,
  readBlob?: GitBlobReader,
  signal?: AbortSignal,
): Promise<ProjectMachineNeeds> {
  const project = await context.storage.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const unread = {
    ...NOTHING,
    problem: `${RULES_FILE} could not be read from this machine's checkout of the default branch.`,
  };
  if (!project.localPath) return unread;
  const { defaultBranch } = await context.storage.getRepositoryConfig(projectId);
  const text = await readDefaultBranchConfigText(
    project.localPath,
    defaultBranch,
    readBlob ?? gitFileReader(RULES_FILE, { unreadable: "throw", signal }),
  ).catch(() => null);
  return text === null ? unread : parseProjectMachineNeeds(text);
}

const P = PREREQUISITES;
/** Programs that a check may start, and what each needs besides itself. */
const TOOLS: Readonly<Record<string, readonly string[]>> = {
  docker: [P.docker],
  "docker-compose": [P.docker, P.compose],
  "docker-buildx": [P.docker, P.buildx],
  xcodebuild: [P.xcodeTools, P.xcodeSetup],
  xcrun: [P.xcodeTools],
  electron: [P.electron, P.display],
  cypress: [P.electron],
  chromium: [P.chromium],
  puppeteer: [P.chromium],
  firefox: [P.firefox],
};
const DOCKER_PLUGINS: Readonly<Record<string, string>> = { compose: P.compose, buildx: P.buildx };
/** Playwright's own option for a browser; a project there is usually named after one. */
const PLAYWRIGHT_BROWSER = /--(?:project|browser)[= ]("[^"]*"|'[^']*'|\S+)/gi;
/** What a line may start with before the program that does the work. */
const LAUNCHERS =
  /^(?:(?:\w+=\S*|env|time|sudo|xvfb-run|npx|bunx|pnpx|bun x|npm exec|pnpm (?:exec|dlx)|yarn(?: dlx| exec)?|(?:uv|poetry|pipenv) run|python3? -m)\s+(?:-\S+\s+)*)+/;

/** Programs a machine brings along. One a project installs for itself is not among them. */
const TOOLCHAINS = new Set(
  (
    "actionlint bazel bun bundle cargo cmake composer deno dotnet elixir ffmpeg git go gradle helm " +
    "java just kubectl make mise mix mvn ninja node npm php pnpm podman poetry psql python3 ruby " +
    "rustc shellcheck sqlite3 swift terraform uv yarn zig"
  ).split(" "),
);

/** Each command of a command line. */
const partsOf = (command: string) =>
  command.split(/&&|\|\||[;|\n]/).map((part) => part.trim().replace(/\s+/g, " "));

/** The program a command starts, when it is one a machine brings along. */
function toolchainOf(part: string): string[] {
  const program = part
    .split(" ")
    .find((word) => !/^\w+=/.test(word) && word !== "env" && word !== "time");
  return program && TOOLCHAINS.has(program) ? [program] : [];
}

/**
 * What the program a command starts needs. Its arguments are not read for
 * tools: a test file named after Docker needs no Docker.
 */
function toolNeedsOf(part: string): readonly string[] {
  const [first = "", ...words] = part.replace(LAUNCHERS, "").split(" ");
  const program = /(?:^|\/)\.?bin\/([\w.-]+)$/.exec(first)?.[1] ?? first;
  if (program === "playwright") {
    const named = [...part.matchAll(PLAYWRIGHT_BROWSER)].map((match) => match[1]!).join(" ");
    const other = [
      ...(/firefox/i.test(named) ? [P.firefox] : []),
      ...(/webkit|safari/i.test(named) ? [P.webkit] : []),
    ];
    // Without a browser's name it may use any it installs; Chromium is its default.
    return other.length && !/chrom|edge/i.test(named) ? other : [P.chromium, ...other];
  }
  if (!Object.hasOwn(TOOLS, program)) return [];
  const subcommand = program === "docker" && words.find((word) => !word.startsWith("-"));
  return subcommand && Object.hasOwn(DOCKER_PLUGINS, subcommand)
    ? [...TOOLS[program]!, DOCKER_PLUGINS[subcommand]!]
    : TOOLS[program]!;
}

/**
 * What the ticket's checks need, each with the first check that needs it. All of
 * it: a caller that asks a machine keeps to the limit with `namesToLookFor`.
 */
export function needsOfChecks(
  checks: Pick<TicketChecks, "commands" | "refused" | "notRunnable">,
  project: Pick<ProjectMachineNeeds, "checks">,
): Map<string, string> {
  const needs = new Map<string, string>();
  const add = (names: readonly string[], check: string) => {
    for (const name of names) if (!needs.has(name)) needs.set(name, check);
  };
  const commands = [...checks.commands, ...checks.refused.map(({ text }) => text)];
  // A line that is no command says nothing by itself; a project's rule may know it.
  for (const line of [...commands, ...checks.notRunnable.map(({ text }) => text)]) {
    const text = line.toLowerCase();
    for (const rule of project.checks)
      if (rule.when.some((words) => text.includes(words.toLowerCase()))) add(rule.needs, line);
  }
  for (const command of commands) add(partsOf(command).flatMap(toolNeedsOf), command);
  for (const command of checks.commands) add(partsOf(command).flatMap(toolchainOf), command);
  return needs;
}
