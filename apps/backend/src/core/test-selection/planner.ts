/**
 * Turns the entries that still need a run into one plan for the existing
 * validation worker (`review/validation-worker.ts`), which queues for the
 * machine, keeps waiting time out of time limits and survives a backend
 * restart.
 *
 * Files are run in small groups, so a time limit or a stop loses at most one
 * group: every finished command is a checkpoint.
 */
import path from "node:path";
import {
  CHANGE_TEST_LIMITS,
  isChangeTestHandoverStep,
  requiresChangeTests,
  type ChangeTestItem,
  type ChangeTestRun,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import type { ReviewValidationPlan } from "@orkestrator/protocol/review-workflow";
import { commandRunnerFor, timeLimitFor, type ChangeTestConfig } from "./config.js";
import { filesCommandFits } from "./command-coverage.js";
import type { ChangeTestScan } from "./scanner.js";
import { dropPartial, isSpent, type ContinuedUnit, type PartialUnit } from "./partial-runs.js";
import { skipControls } from "./skip-check.js";
import { testRunnerAdapter, type TestRunnerAdapter } from "./test-runners.js";

/** Commands one plan may hold (the worker's own bound is 32). */
export const MAX_PLAN_COMMANDS = 30;
/** Test files per command, unless that would need more commands than fit. */
export const FILES_PER_COMMAND = 12;
/** A longer command names its files through a list file instead. */
export const MAX_INLINE_COMMAND_LENGTH = 700;

/** Bytes of commands one plan may hold (the worker's own bound is 24,000 for the plan). */
const MAX_PLAN_BYTES = 20_000;
const MINUTE = 60_000;
const COMMAND_TIMEOUT_MS = 120 * MINUTE;
const CHECK_TIMEOUT_MS = 30 * MINUTE;

export interface PlannedTestRun {
  plan: ReviewValidationPlan;
  /** The entries each plan command settles. */
  itemsByCommand: Map<string, string[]>;
  /** Files to write into the workspace before the run, by path. */
  listFiles: Array<{ path: string; contents: string }>;
  /** Entries left for a later run because the plan is full. */
  deferred: number;
  /** The commands whose files can go on after a stop. */
  partable: NonNullable<ChangeTestRun["partable"]>;
  /** The commands that hold only the tests a file still needs. */
  continued: Map<string, ContinuedUnit>;
}

const quote = (value: string): string =>
  /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;

interface FileGroup {
  template: string;
  /** What is known of its runner, and the command with what that needs to name each test. */
  adapter: TestRunnerAdapter | undefined;
  command: string;
  cwd: string;
  /** The command runs a whole package, however many of its files are listed. */
  whole: boolean;
  /** The scan is not sure that these are tests, so none of them runs with another. */
  unsure: boolean;
  /** The words that name a file to the command. */
  words: (file: string) => string[];
  items: ChangeTestItem[];
}

function groupFiles(
  items: ChangeTestItem[],
  scan: Pick<ChangeTestScan, "files">,
  config: ChangeTestConfig,
  testFilesCommand: string | null,
  controls: ReadonlySet<string>,
): FileGroup[] {
  const described = new Map(scan.files.map((file) => [file.file, file]));
  // A unit test names no target, so its package runs as a whole. That runs the
  // package's integration tests too, but a command for one of those would leave
  // the unit tests out.
  const packageOf = (file: string): string | undefined => {
    const { runner, run } = described.get(file) ?? {};
    return runner === "cargo" && run ? `${run.command}\0${run.cwd}` : undefined;
  };
  const wholePackages = new Set(
    items.flatMap(({ target }) =>
      described.get(target)?.run?.args.length === 0 ? (packageOf(target) ?? []) : [],
    ),
  );
  const groups = new Map<string, FileGroup>();
  for (const item of items) {
    const file = described.get(item.target);
    // The project's own rule first, then the command a step handed over where
    // it is for this file's language, then what the scan read from the project.
    const template =
      commandRunnerFor(item.target, config)?.command ??
      (testFilesCommand && filesCommandFits(testFilesCommand, file) ? testFilesCommand : undefined);
    const run = template ? undefined : file?.run;
    // Without any of them `bun test` runs a file from its package, where that
    // package's settings apply.
    const cwd = template ? "." : (run?.cwd ?? file?.package ?? ".");
    const command = template ?? run?.command ?? "bun test {files}";
    const whole =
      run !== undefined && run.byDefault && wholePackages.has(packageOf(item.target) ?? "");
    const unsure = !whole && file?.unsure === true;
    // A runner may fail for a file that skips itself, which would leave the
    // passes beside it in doubt, and the control shows that the runner succeeds
    // without one (`skip-check.ts`). A command for a whole package takes both in
    // any case, so a second one would only repeat it.
    let apart = "";
    if (!whole && item.skipCheck) apart = `${item.skipCheck.runId} ${item.skipCheck.commandId}`;
    else if (!whole && controls.has(item.id)) apart = `control ${item.id}`;
    const key = `${command}\0${cwd}\0${whole}\0${unsure}\0${apart}`;
    let group = groups.get(key);
    if (!group) {
      const adapter = testRunnerAdapter(command, template !== undefined);
      group = {
        template: command,
        adapter,
        command: adapter?.naming(command) ?? command,
        cwd,
        whole,
        unsure,
        words: whole
          ? () => []
          : template
            ? (target) => [target]
            : (target) =>
                described.get(target)?.run?.args ?? [
                  `./${cwd === "." ? target : path.posix.relative(cwd, target)}`,
                ],
        items: [],
      };
      groups.set(key, group);
    }
    group.items.push(item);
  }
  return [...groups.values()];
}

/** The entries a run started now would settle; with `only` that one entry, whatever covers it. */
export function runnableItems(state: ChangeTestState, only?: string): ChangeTestItem[] {
  return state.items.filter(
    (item) =>
      item.status === "pending" && (only === undefined ? !item.coveredBy : item.id === only),
  );
}

const groupsOf = (
  state: ChangeTestState,
  files: ChangeTestItem[],
  scan: Pick<ChangeTestScan, "files">,
  config: ChangeTestConfig,
): FileGroup[] =>
  groupFiles(files, scan, config, state.submission?.testFilesCommand ?? null, skipControls(state));

/** The words that name these entries to their command, each once. */
function wordsOf(group: FileGroup, items: readonly ChangeTestItem[]): string[] {
  // Files of one integration test name the same target.
  const named = new Map(
    items.map((item) => {
      const words = group.words(item.target);
      return [words.join("\0"), words];
    }),
  );
  return [...named.values()].flat();
}

/**
 * The entries a run started now could go on with. What was kept for another command
 * than the one they would run with now is forgotten.
 */
export function partialUnits(
  state: ChangeTestState,
  scan: Pick<ChangeTestScan, "files">,
  config: ChangeTestConfig,
  only?: string,
): PartialUnit[] {
  const waiting = (state.partial ?? []).filter((one) => !one.whole && one.done.length > 0);
  if (waiting.length === 0) return [];
  const runnable = runnableItems(state, only).filter((item) => item.kind === "file");
  const groups = groupsOf(state, runnable, scan, config);
  return waiting.flatMap((partial): PartialUnit[] => {
    const entries = runnable.filter((item) => partial.items.includes(item.id));
    if (entries.length < partial.items.length || entries.some((item) => item.skipCheck)) return [];
    const group = groups.find((one) => one.items.includes(entries[0]!))!;
    if (
      !group.adapter ||
      group.command !== partial.command ||
      group.cwd !== partial.cwd ||
      group.whole !== (partial.package === true) ||
      (group.whole ? group.items.length !== entries.length : entries.length !== 1) ||
      entries.some((item) => !group.items.includes(item))
    ) {
      dropPartial(state, partial);
      return [];
    }
    if (entries.some((item) => isSpent(state, item))) return [];
    const files = wordsOf(group, entries).map(quote).join(" ");
    return [{ partial, entries, template: group.template, files }];
  });
}

export function planTestRun(input: {
  state: ChangeTestState;
  scan: Pick<ChangeTestScan, "files" | "head">;
  config: ChangeTestConfig;
  /** Where list files go, relative to the workspace root. */
  listDirectory: string;
  /** The id of the one entry to run. */
  only?: string;
  /** False when no Fix starts on a failure, so nothing is ended early for one. */
  fixFollows?: boolean;
  /** Entries of which only some tests run. */
  continued?: readonly ContinuedUnit[];
}): PlannedTestRun | null {
  const { state, scan, config } = input;
  const items = runnableItems(state, input.only);
  if (items.length === 0) return null;
  const commands: ReviewValidationPlan["commands"] = [];
  const itemsByCommand = new Map<string, string[]>();
  const listFiles: PlannedTestRun["listFiles"] = [];
  const partable: PlannedTestRun["partable"] = [];
  const continued: PlannedTestRun["continued"] = new Map();
  // The project's on-demand rules do not overrule the ticket, nor a suite or a
  // check a step asked for by name.
  const strict = requiresChangeTests(state);
  const always = (item: ChangeTestItem): boolean =>
    item.ticket === true ||
    (strict && item.kind !== "file" && isChangeTestHandoverStep(item.addedBy));
  // Fix had its one look at an entry it was asked for, and leaves a failure of
  // the target branch alone. What else such a suite holds has to run.
  const endsForFailure = (settles: ChangeTestItem[]): boolean =>
    strict &&
    input.fixFollows !== false &&
    !settles.some((item) => item.fixAsked === true || item.knownBroken === true);
  let deferred = 0;
  let bytes = 0;
  const push = (
    command: string,
    cwd: string,
    settles: ChangeTestItem[],
    options: { weight: 1 | 2; timeoutMs: number; scope: "changed" | "general" },
  ): boolean => {
    const id = `test-${String(commands.length + 1).padStart(2, "0")}`;
    const planned: ReviewValidationPlan["commands"][number] = {
      id,
      command,
      cwd,
      dependsOn: [],
      resources: [],
      ...options,
      ...(settles.some(always) ? { always: true } : {}),
      ...(endsForFailure(settles) ? { endsForFailure: true } : {}),
    };
    const size = Buffer.byteLength(JSON.stringify(planned));
    if (
      deferred > 0 ||
      commands.length >= MAX_PLAN_COMMANDS ||
      (commands.length > 0 && bytes + size > MAX_PLAN_BYTES)
    ) {
      deferred += settles.length;
      return false;
    }
    bytes += size;
    commands.push(planned);
    itemsByCommand.set(
      id,
      settles.map((item) => item.id),
    );
    return true;
  };

  for (const item of items.filter((entry) => entry.kind === "check")) {
    push(item.target, ".", [item], {
      weight: 1,
      timeoutMs: timeLimitFor(item.target, config) ?? CHECK_TIMEOUT_MS,
      scope: "general",
    });
  }
  for (const item of items.filter((entry) => entry.kind === "command")) {
    push(item.target, ".", [item], {
      weight: 2,
      timeoutMs: timeLimitFor(item.target, config) ?? COMMAND_TIMEOUT_MS,
      scope: "general",
    });
  }
  const limitOf = (template: string, files: number): number =>
    timeLimitFor(template, config) ?? Math.min(COMMAND_TIMEOUT_MS, 15 * MINUTE + files * MINUTE);
  const apart = new Set<string>();
  for (const unit of input.continued ?? []) {
    const { partial, entries, template, tests } = unit;
    for (const item of entries) apart.add(item.id);
    const file = `${input.listDirectory}/continued-${String(commands.length + 1).padStart(2, "0")}.txt`;
    const { command, contents } = testRunnerAdapter(partial.command)!.running(
      partial.command,
      unit.files,
      tests,
      quote(path.posix.relative(partial.cwd, file)),
    );
    const added = push(command, partial.cwd, entries, {
      weight: 1,
      timeoutMs: limitOf(template, entries.length),
      scope: "changed",
    });
    if (!added) continue;
    listFiles.push({ path: file, contents });
    continued.set(commands.at(-1)!.id, unit);
  }
  const files = items.filter((entry) => entry.kind === "file" && !apart.has(entry.id));
  const groups = groupsOf(state, files, scan, config);
  // A runner that finds no test in one file fails for all of them. Only a long
  // list of doubtful files shares its commands, away from the others.
  const runsAlone = (group: FileGroup): boolean =>
    group.unsure && group.items.length <= FILES_PER_COMMAND;
  // Each group may end in one part-full command.
  const taken = groups.reduce((sum, group) => sum + (runsAlone(group) ? group.items.length : 1), 0);
  const room = Math.max(1, MAX_PLAN_COMMANDS - commands.length - taken);
  const size = Math.max(FILES_PER_COMMAND, Math.ceil(files.length / room));
  for (const group of groups) {
    const step = group.whole ? group.items.length : runsAlone(group) ? 1 : size;
    for (let start = 0; start < group.items.length; start += step) {
      const batch = group.items.slice(start, start + step);
      const paths = wordsOf(group, batch);
      let listFile: PlannedTestRun["listFiles"][number] | undefined;
      let command = group.command.replaceAll("{files}", () => paths.map(quote).join(" ")).trim();
      if (command.length > MAX_INLINE_COMMAND_LENGTH && paths.every((file) => !/\s/.test(file))) {
        const file = `${input.listDirectory}/tests-${String(commands.length + 1).padStart(2, "0")}.txt`;
        const fromCwd = path.posix.relative(group.cwd, file);
        command = group.command.replaceAll("{files}", () => `$(cat ${quote(fromCwd)})`);
        listFile = { path: file, contents: `${paths.join("\n")}\n` };
      }
      const added = push(command, group.cwd, batch, {
        weight: batch.length > 3 ? 2 : 1,
        timeoutMs: limitOf(group.template, batch.length),
        scope: "changed",
      });
      if (!added) continue;
      if (listFile) listFiles.push(listFile);
      if (group.adapter && group.command.length <= CHANGE_TEST_LIMITS.command) {
        partable.push({
          commandId: commands.at(-1)!.id,
          command: group.command,
          cwd: group.cwd,
          ...(group.whole ? { package: true as const } : {}),
        });
      }
    }
  }
  return {
    plan: { headRef: scan.head, commands, limitations: [] },
    itemsByCommand,
    listFiles,
    deferred,
    partable,
    continued,
  };
}
