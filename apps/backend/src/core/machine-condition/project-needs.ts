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
  readBlob: GitBlobReader = gitFileReader(RULES_FILE),
): Promise<ProjectMachineNeeds> {
  const project = await context.storage.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  const unread = {
    ...NOTHING,
    problem: `${RULES_FILE} could not be read from this machine's checkout of the default branch.`,
  };
  if (!project.localPath) return unread;
  const { defaultBranch } = await context.storage.getRepositoryConfig(projectId);
  const text = await readDefaultBranchConfigText(project.localPath, defaultBranch, readBlob);
  return text === null ? unread : parseProjectMachineNeeds(text);
}

const P = PREREQUISITES;
/** Words in a check that say by themselves what it needs. */
const SPOKEN: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\bdocker[ -]compose\b/i, [P.docker, P.compose]],
  [/\bdocker\s+buildx\b|\bbuildx\b/i, [P.docker, P.buildx]],
  [/\bdocker\b/i, [P.docker]],
  [/\bxcodebuild\b/i, [P.xcodeTools, P.xcodeSetup]],
  [/\bxcrun\b/i, [P.xcodeTools]],
  [/\belectron\b/i, [P.electron, P.display]],
  [/\bcypress\b/i, [P.electron]],
  [/\bchromium\b|\bpuppeteer\b/i, [P.chromium]],
  [/\bfirefox\b/i, [P.firefox]],
  [/\bwebkit\b/i, [P.webkit]],
];
/** Playwright without a browser's name may use any it installs; Chromium is its default. */
const PLAYWRIGHT = /\bplaywright\b/i;
const NAMES_BROWSER = /\bfirefox\b|\bwebkit\b/i;

/** Programs a machine brings along. One a project installs for itself is not among them. */
const TOOLCHAINS = new Set(
  (
    "actionlint bazel bun bundle cargo cmake composer deno dotnet elixir ffmpeg git go gradle helm " +
    "java just kubectl make mise mix mvn ninja node npm php pnpm podman poetry psql python3 ruby " +
    "rustc shellcheck sqlite3 swift terraform uv yarn zig"
  ).split(" "),
);

/** The program each part of a command line starts. */
function programsOf(command: string): string[] {
  return command.split(/&&|\|\||[;|\n]/).flatMap((part) => {
    const words = part.trim().split(/\s+/);
    const program = words.find((word) => !/^\w+=/.test(word) && word !== "env" && word !== "time");
    return program && TOOLCHAINS.has(program) ? [program] : [];
  });
}

/** What the ticket's checks need, each with the first check that needs it. */
export function needsOfChecks(
  checks: Pick<TicketChecks, "commands" | "refused" | "notRunnable">,
  project: Pick<ProjectMachineNeeds, "checks">,
): Map<string, string> {
  const needs = new Map<string, string>();
  const add = (names: readonly string[], check: string) => {
    for (const name of names)
      if (!needs.has(name) && needs.size < MACHINE_CONDITION_BOUNDS.lookFor) needs.set(name, check);
  };
  const lines = [
    ...checks.commands,
    ...checks.refused.map(({ text }) => text),
    ...checks.notRunnable.map(({ text }) => text),
  ];
  for (const line of lines) {
    const text = line.toLowerCase();
    for (const rule of project.checks)
      if (rule.when.some((words) => text.includes(words.toLowerCase()))) add(rule.needs, line);
    for (const [said, names] of SPOKEN) if (said.test(line)) add(names, line);
    if (PLAYWRIGHT.test(line) && !NAMES_BROWSER.test(line)) add([P.chromium], line);
  }
  for (const command of checks.commands) add(programsOf(command), command);
  return needs;
}
