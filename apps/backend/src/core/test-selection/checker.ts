/**
 * Turns the list an agent handed over into the list that runs.
 *
 * The agent's entries are a claim. This keeps every one of them, adds the
 * tests the scan found for the change (`selection.ts`) and the tests and suites
 * the project's rules ask for, and records what it could not check. Nothing
 * here runs a test, and an agent has no way to take an added entry off again.
 *
 * The full suite is only ever on the list because somebody asked for it: the
 * project's instructions, which a step quotes, the ticket, or the project's
 * rules file. A quoted sentence about certain changes only counts when the
 * changed files show that this is one of them (`suite-request.ts`). A long list
 * or a change to shared settings never adds it.
 *
 * A later list (after a repair) extends the earlier one. Results that still
 * hold at the new commit stay; only the rest is marked to run again, each with
 * the reason.
 *
 * Under the rules for required checks (`requiresChangeTests`) it also adds
 * every check the ticket names, and a requested entry runs for every change. A
 * ticket's command that cannot run as written, or that comes from an outside
 * issue and is not plainly a test, is on the list as a gap from the start.
 *
 * A suite has one entry, also when it is named inside a wrapper the project's
 * rules declare (`wrappers.ts`, `suite-forms.ts`).
 */
import {
  CHANGE_TEST_LIMITS,
  CHANGE_TEST_SOURCE_LABELS,
  changeTestPart,
  isChangeTestHandoverStep,
  isPassedPart,
  isPreExistingChangeTestFailure,
  isRefusedTicketCheck,
  isSkippedTestFile,
  requiresChangeTests,
  type ChangeTestItem,
  type ChangeTestSource,
  type ChangeTestState,
  type LeftOutTest,
  type SubmittedTest,
  type SubmittedTestList,
} from "@orkestrator/protocol/change-tests";
import { recordGap } from "./gaps.js";
import { lackingOnMachine, MISSED_GROUPS_LIMITATION } from "./missing-tool.js";
import {
  CHANGE_TEST_RULES_FILE,
  changeTestConfigFor,
  commandRunnerFor,
  editedRuleFiles,
  matchesAny,
  parseChangeTestConfig,
  type ChangeTestConfig,
} from "./config.js";
import { commandCovers, filesCommandFits, fullSuiteCovers } from "./command-coverage.js";
import type { ChangeTestScan } from "./scanner.js";
import {
  howChosen,
  RUST_PACKAGES,
  selectTests,
  type ListedTests,
  type SelectedTest,
} from "./selection.js";
import { leftOutSuiteNote, MAX_TIMED_OUT_RUNS, suiteFailureReason } from "./settle.js";
import { mergeSuiteForms, nameForm, separateForms, strengthOf } from "./suite-forms.js";
import {
  asksForThisChange,
  quotedRequests,
  sentenceAround,
  type SuiteRequestChange,
} from "./suite-request.js";
import { joinPart, runWhole, widenParts } from "./test-parts.js";
import { isCheckCommand, type TicketCheckNote, type TicketChecks } from "./ticket-checks.js";
import { insideRepository, isRoutineTestCommand } from "./ticket-trust.js";
import { freeWordsOf, unwrapped } from "./wrappers.js";

const DOCUMENTATION = [
  "**/*.md",
  "**/*.mdx",
  "**/*.rst",
  "**/*.adoc",
  "docs/**/*.{png,jpg,jpeg,gif,svg,webp}",
];
const DOCUMENTATION_CHECK = /format|fmt|prettier|markdown|\bdocs?\b|spell|link/i;
const TRACEABLE_CODE = /\.(?:[cm]?[jt]sx?)$/;
const OTHER_CODE =
  /\.(?:py|go|rs|rb|java|kt|kts|swift|m|mm|c|cc|cpp|h|hpp|cs|php|scala|ex|exs|dart|lua|sh|sql|vue|svelte)$/;

export const EMPTY_TEST_LIST_PROBLEM =
  "The test list is empty, but this change edits code. Name a test file or a command that checks it.";
export const NO_TEST_FILES_COMMAND_PROBLEM =
  "The test list names test files, but not how this project runs them. Set testFilesCommand, with {files} where the paths go.";

/** Why an entry the ticket names is on the list. */
const TICKET_REASON = "The ticket asks for it.";
const EXTERNAL_COMMAND =
  "it comes from an outside issue, and is neither a command the project declares nor plainly a test";
const NOT_FOUND = "Orkestrator did not find the sentence in the project's instructions";
/** Said of a refused command that ran and failed before it was refused. */
const FAILED_EARLIER = "An earlier run of it failed.";
/** Refused commands of one ticket that get an entry of their own. */
const MAX_REFUSED = 20;
const NO_FILE_COMMAND = "Not run: the project does not say how to run this file on its own.";
const REMOVED_FAILURE =
  "It failed in code this change touches, and its file was then removed or renamed instead of passing.";

export interface CheckedTestList {
  state: ChangeTestState;
  config: ChangeTestConfig;
  /** What the agent has to correct before the list can run. */
  problem?: string;
  /** Only documentation changed, so no code test runs. */
  documentationOnly: boolean;
}

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;
/** One spelling per command. `./gradlew` and `gradlew` are two programs. */
const commandKey = (command: string): string => command.replace(/\s+/g, " ").trim();
const short = (sha: string | undefined): string => (sha ?? "an earlier commit").slice(0, 9);

function names(files: readonly string[], shown = 5): string {
  const rest = files.length - shown;
  return rest > 0 ? `${files.slice(0, shown).join(", ")} and ${rest} more` : files.join(", ");
}

/** Whether a changed file is documentation under the project's rule, or by its type. */
export function isDocumentationFile(file: string, config: ChangeTestConfig): boolean {
  return matchesAny(file, config.documentation?.files ?? DOCUMENTATION);
}

function runnerFor(file: string, config: ChangeTestConfig) {
  return config.runners.find((runner) => matchesAny(file, runner.files));
}

/** An entry without the result it had, waiting for its next run. */
function runAgain(item: ChangeTestItem, rerunReason: string): ChangeTestItem {
  const {
    coveredBy: _covered,
    detail: _detail,
    verdict: _verdict,
    alreadyBroken: _broken,
    runId: _run,
    commandId: _command,
    gap: _gap,
    causeTried: _tried,
    unrepaired: _unrepaired,
    machineProblem: _machine,
    failedFiles: _files,
    continued: _continued,
    ...rest
  } = item;
  if (rest.part) {
    const { passed: _passed, owed: _owed, ...part } = rest.part;
    rest.part = part;
  }
  return { ...rest, status: "pending", rerunReason: clip(rerunReason, CHANGE_TEST_LIMITS.reason) };
}

/**
 * Marks each earlier result that no longer holds at the scanned commit. An
 * unfinished or failing entry, or a file that skipped itself, always runs
 * again; a passed one only when a commit since its run could change its result.
 * `requested` are the suites someone asked for by name: a project's rule for one
 * of them no longer says for which files alone it runs.
 */
function carryResults(
  items: ChangeTestItem[],
  scan: ChangeTestScan,
  config: ChangeTestConfig,
  strict: boolean,
  requested: ReadonlySet<string>,
): ChangeTestItem[] {
  return items.map((item) => {
    if (item.status === "pending" || !item.headRef) return { ...item, status: "pending" };
    const again = (rerunReason: string): ChangeTestItem => runAgain(item, rerunReason);
    // A gap is for the commit it was recorded at, and so is what a Fix that
    // committed nothing left without a result: another run there says the same.
    if (
      item.headRef === scan.head &&
      (item.gap ||
        // Its time limit ended it as often as it may at one commit.
        (item.status === "unfinished" && (item.timedOut?.runs ?? 0) >= MAX_TIMED_OUT_RUNS) ||
        (strict && item.fixAsked && item.status === "unfinished" && !item.caused))
    ) {
      return item;
    }
    // Its time was cut short for its own failure, and Fix had its look at that.
    if (
      item.headRef === scan.head &&
      item.status === "failed" &&
      item.fixAsked === true &&
      item.detail?.includes(MISSED_GROUPS_LIMITATION)
    ) {
      return again("Parts of it had not run when it was ended for its failure.");
    }
    // A part that passed has its result, for as long as nothing it uses changes.
    if (item.status === "unfinished" && !isPassedPart(item))
      return again(`It did not finish at ${short(item.headRef)}.`);
    if (item.status === "failed" && !isPreExistingChangeTestFailure(item)) {
      return item.headRef === scan.head
        ? item
        : again(`It failed at ${short(item.headRef)}, before the repair.`);
    }
    if (item.headRef === scan.head) return item;
    if (isSkippedTestFile(item)) {
      return again(`Every test in it skipped itself at ${short(item.headRef)}.`);
    }
    const since = scan.since.find((entry) => entry.headRef === item.headRef);
    if (!since)
      return again(`The commit it ran at (${short(item.headRef)}) could not be compared.`);
    if (!since.ancestor) {
      return again(`The branch was rewritten after it ran at ${short(item.headRef)}.`);
    }
    if (item.kind === "file") {
      const rules = config.tests.filter((rule) => rule.files.includes(item.target));
      const watched = since.changedFiles.find((file) =>
        rules.some((rule) => matchesAny(file, rule.when)),
      );
      if (watched) return again(`A later commit changed ${watched}, which this test checks.`);
      const affected = since.affected.find((entry) => entry.file === item.target);
      if (!affected) return item;
      if (affected.reason === "shared-settings") {
        return again(`A later commit changed shared settings (${affected.via}).`);
      }
      return again(
        affected.via
          ? `A later commit changed ${affected.via}, which this test uses.`
          : "A later commit changed code, and this test runs programs Orkestrator cannot trace.",
      );
    }
    if (since.changedFiles.length === 0) return item;
    const suite = unwrapped(item.target, config.wrappers);
    const rules = [...config.suites, ...config.onDemand].filter(
      (entry) => unwrapped(entry.command, config.wrappers) === suite,
    );
    if (
      item.addedBy === "project-rule" &&
      item.kind === "command" &&
      rules.length > 0 &&
      !requested.has(suite)
    ) {
      const match = since.changedFiles.find((file) =>
        rules.some((rule) => matchesAny(file, rule.when)),
      );
      return match ? again(`A later commit changed ${match}, which this suite covers.`) : item;
    }
    const relevant =
      item.kind === "check" || strict
        ? since.changedFiles
        : since.changedFiles.filter((file) => !isDocumentationFile(file, config));
    return relevant.length > 0
      ? again(
          item.kind === "check"
            ? "It checks the whole project, and a later commit changed files."
            : `A later commit changed ${strict ? "files" : "code"}, and a command's result cannot be traced to files.`,
        )
      : item;
  });
}

const NO_LIST: SubmittedTestList = {
  tests: [],
  checks: [],
  testFilesCommand: null,
  fullSuiteCommand: null,
  notCovered: [],
  noTestsReason: null,
};

/** How to run the entries: a newer hand-over wins where it says anything. */
function mergeSubmissions(earlier: SubmittedTestList, next: SubmittedTestList): SubmittedTestList {
  // The state keeps the claims, with what became of each.
  const { cannotRunHere: _claims, ...list } = next;
  return {
    ...list,
    // The entries themselves live in the state's items.
    tests: [],
    checks: next.checks.length > 0 ? next.checks : earlier.checks,
    testFilesCommand: next.testFilesCommand ?? earlier.testFilesCommand,
    fullSuiteCommand: next.fullSuiteCommand ?? earlier.fullSuiteCommand,
    fullSuiteRequest: next.fullSuiteRequest ?? earlier.fullSuiteRequest ?? null,
  };
}

/** The test files the scan has to look up for this state. */
export function listedTestFiles(state: ChangeTestState): string[] {
  return [
    ...new Set([
      ...state.items.filter((item) => item.kind === "file").map((item) => item.target),
      ...(state.leftOut ?? []).map(({ target }) => target),
      ...(state.handovers ?? []).flatMap(({ list }) =>
        list.tests.filter((test) => test.kind === "file").map((test) => test.target),
      ),
    ]),
  ];
}

/** Earlier results a later commit may have made out of date, grouped by the commit they are for. */
export function earlierResults(
  state: ChangeTestState,
): Array<{ headRef: string; tests: string[] }> {
  const byHead = new Map<string, string[]>();
  for (const item of state.items) {
    if (!item.headRef || item.status === "pending") continue;
    const tests = byHead.get(item.headRef) ?? [];
    if (item.kind === "file") tests.push(item.target);
    byHead.set(item.headRef, tests);
  }
  return [...byHead].map(([headRef, tests]) => ({ headRef, tests }));
}

/**
 * Whether an entry an agent named can come off the list because the newer
 * list leaves it out: it never was a test (no such file, no such command), or
 * it cannot run here because Docker cannot be used.
 * Everything else on the list stays on it. Once checks are required every
 * requested entry stays: a test that was never written is missing, and a
 * missing tool looks the same as a command that never existed.
 */
function isUnusableEntry(
  item: ChangeTestItem,
  missing: ReadonlySet<string>,
  strict: boolean,
): boolean {
  if (strict || !isChangeTestHandoverStep(item.addedBy)) return false;
  return item.kind === "file"
    ? missing.has(item.target)
    : item.status === "failed" &&
        (/^Exit code 12[67]\b/.test(item.detail ?? "") ||
          lackingOnMachine(item.detail) !== undefined);
}

export function checkTestList(input: {
  /**
   * The state so far, with the lists handed over since the last check. Its
   * results are kept where they still hold.
   */
  state: ChangeTestState;
  scan: ChangeTestScan;
  /**
   * Set by a workflow that goes on without an agent's list when Orkestrator or
   * the project's rules found something to run. Says why there is none.
   */
  withoutList?: string;
  /** What the ticket asks to run; counts only under the rules for required checks. */
  ticket?: TicketChecks;
  /** No step can be asked to correct the list, so what it lacks is a gap. */
  noCorrection?: boolean;
}): CheckedTestList {
  const { scan } = input;
  const strict = requiresChangeTests(input.state);
  const ticket = strict ? input.ticket : undefined;
  const handovers = input.state.handovers ?? [];
  const newest = handovers.at(-1);
  const submittedBy = newest?.by ?? "fix";
  const config = changeTestConfigFor(scan);
  /** The suite a command runs: the same for it and for its form inside a declared wrapper. */
  const suiteIn = (command: string): string => unwrapped(command, config.wrappers);
  /** What a refusal goes by: another spelling or form of a refused command stays refused. */
  const refusalKey = (command: string): string => commandKey(suiteIn(command)).replace(/^\.\//, "");
  const limits = CHANGE_TEST_LIMITS;
  const changed = scan.changedFiles.map((file) => file.path);
  const deleted = new Set(
    scan.changedFiles.filter((file) => file.deleted).map((file) => file.path),
  );
  const editedRules = editedRuleFiles(scan);
  const editsRules = editedRules.length > 0;
  // Edited rules cannot declare their own change documentation.
  const documentationOnly =
    changed.length > 0 &&
    !(strict && editsRules) &&
    changed.every((file) => isDocumentationFile(file, config));
  const notes: string[] = [];
  const notCovered: string[] = [];
  if (config.problem) notes.push(clip(config.problem, limits.note));
  // The rules in force are the branch's own, so say when the change edits them.
  if (editsRules) {
    notes.push(
      `The change edits the project's own test rules (${names(editedRules)}), and this list follows the edited rules.`,
    );
  }

  // The project's word counts for an outside issue only where this change did
  // not write it.
  const declaredCommands = new Set(
    editsRules
      ? []
      : [
          ...config.checks,
          ...(config.documentation?.checks ?? []),
          ...[...config.suites, ...config.onDemand].map((rule) => rule.command),
          ...(config.fullSuite ? [config.fullSuite.command] : []),
        ].map(suiteIn),
  );
  const outside = (command: string): boolean =>
    ticket?.external === true &&
    !declaredCommands.has(suiteIn(command)) &&
    !isRoutineTestCommand(command) &&
    !isRoutineTestCommand(suiteIn(command));
  // One the ticket names in a form that runs as well is not refused.
  const allowed = new Set(
    (ticket?.commands ?? []).filter((command) => !outside(command)).map(suiteIn),
  );
  const refusedChecks: TicketCheckNote[] = [
    ...(ticket?.refused ?? []).filter(
      ({ text, command }) => !allowed.has(suiteIn(command ?? text)),
    ),
    ...(ticket?.commands ?? [])
      .filter(outside)
      .map((command) => ({ text: command, why: EXTERNAL_COMMAND })),
  ];
  // All of them, also those the list names together. A refused command stays
  // refused, whoever else names it and as what, unless the project declares it.
  const denied = new Set(refusedChecks.map(({ text, command }) => refusalKey(command ?? text)));
  const isDenied = (command: string): boolean =>
    denied.has(refusalKey(command)) && !declaredCommands.has(suiteIn(command));

  const handedOver = handovers.reduce(
    (merged, { list }) => mergeSubmissions(merged, list),
    input.state.submission ?? NO_LIST,
  );
  // The command for test files is a template, which reads as a placeholder in a
  // ticket. One an outside issue wrote has to be plainly a test all the same.
  const template = handedOver.testFilesCommand;
  const submission: SubmittedTestList =
    template &&
    ticket?.external &&
    isDenied(template) &&
    !isRoutineTestCommand(template.replaceAll("{files}", "a.test.ts"))
      ? { ...handedOver, testFilesCommand: null }
      : handedOver;

  // A listed file that is not there cannot pass by being absent.
  const missing = new Set(scan.missing);
  const relisted = new Set(
    handovers.flatMap(({ list }) =>
      list.tests.map(({ kind, target }) =>
        kind === "file" ? `${kind}\0${target}` : `${kind}\0${suiteIn(target)}`,
      ),
    ),
  );
  const unrunnable = new Map<string, string[]>();
  const cannotRun = (file: string, why: string): void => {
    unrunnable.set(why, [...(unrunnable.get(why) ?? []), file]);
  };
  // A change cannot take a required test off its own list by editing the
  // rules: they leave a file out only where the target branch's did already.
  // Any other stays, and is a gap when it does not pass.
  const baseConfig =
    strict && editsRules
      ? parseChangeTestConfig(scan.baseConfig ?? { rules: null, scheduler: null })
      : undefined;
  const ownWaivers = new Set<string>();
  const unrunnableReason = (file: string): string | undefined => {
    const runner = runnerFor(file, config);
    if (runner?.command !== null) return undefined;
    if (baseConfig && runnerFor(file, baseConfig)?.command !== null) {
      ownWaivers.add(file);
      return undefined;
    }
    return runner.reason ?? "the project's rules say they cannot run here";
  };
  const dropNote = (file: string, why: string): void => {
    if (strict) notes.push(clip(`${file} ${why}, so it does not run.`, limits.note));
  };
  const described = new Map(scan.files.map((file) => [file.file, file]));
  // What a step named as a test although no runner of the project takes it for
  // one. Run with the others it would fail their whole command.
  const notTests = new Map<string, LeftOutTest>();
  // One with the name of a test that ran was one then. A change that empties it
  // does not answer for its result.
  const ran = new Set(
    input.state.items
      .filter((item) => item.kind === "file" && item.headRef !== undefined)
      .map((item) => item.target),
  );
  const isNoTest = (file: string, addedBy: ChangeTestSource, reason: string): boolean => {
    if (!isChangeTestHandoverStep(addedBy) || described.get(file)?.notATest !== true) return false;
    // The project's own rules say how to run it, so it is one.
    if (commandRunnerFor(file, config)) return false;
    if (ran.has(file) && described.get(file)!.runner !== "other") return false;
    notTests.set(file, { target: file, addedBy, reason: clip(reason, limits.reason) });
    return true;
  };
  // Suites whose failed file goes off the list without a pass of its own.
  const reopened = new Set<string>();
  const retained = input.state.items.filter((item) => {
    if (item.kind === "file" && deleted.has(item.target)) {
      dropNote(item.target, "was deleted by the change");
      return false;
    }
    if (item.kind === "file" && isNoTest(item.target, item.addedBy, item.reason)) {
      return false;
    }
    // The way out for a file that skips itself on this machine: the project's
    // rules now say so. A file that ever ran here stays.
    const why = isSkippedTestFile(item) ? unrunnableReason(item.target) : undefined;
    if (why) {
      cannotRun(item.target, why);
      return false;
    }
    const named = item.kind === "file" ? item.target : suiteIn(item.target);
    if (relisted.has(`${item.kind}\0${named}`)) return true;
    if (newest && isUnusableEntry(item, missing, strict)) return false;
    // A file whose failure this commit still has to answer for is not gone: a
    // suite reported it under a name the repository does not know.
    const answers = strict && item.headRef === scan.head && item.status !== "passed";
    if (
      item.kind === "file" &&
      missing.has(item.target) &&
      item.addedBy === "orkestrator" &&
      !answers
    ) {
      if (strict && item.status !== "passed") reopened.add(item.reason);
      notes.push(
        clip(`${item.target} is no longer in the repository, so it does not run.`, limits.note),
      );
      return false;
    }
    return true;
  });
  // A format, lint or type check shows nothing about behaviour, wherever it is listed.
  const isCheck = (command: string): boolean =>
    config.checks.some((check) => suiteIn(check) === suiteIn(command)) ||
    isCheckCommand(command, config.wrappers);
  let nextId = input.state.items.reduce(
    (highest, item) => Math.max(highest, Number(item.id.slice(1)) || 0),
    0,
  );
  const newId = (): string => {
    nextId += 1;
    return `t${nextId}`;
  };
  const kept = separateForms({
    items: retained,
    suiteIn,
    kindOf: (item, form) =>
      item.kind === "check" || (strict && isCheck(form)) ? "check" : "command",
    inTicket: (form) =>
      !ticket || ticket.commands.some((command) => suiteIn(command) === suiteIn(form)),
    newId,
    runAgain,
  });
  // Every suite asked for by name, now or earlier, in whatever form.
  const requestedSuites = new Set(
    [
      ...kept
        .filter((item) => item.kind !== "file" && strengthOf(item) === 2)
        .map((item) => item.target),
      ...(ticket?.commands ?? []),
      ...(ticket?.fullSuite ? [config.fullSuite?.command, submission.fullSuiteCommand] : []),
      ...(strict
        ? handovers.flatMap(({ list }) => [
            ...list.tests.filter((test) => test.kind === "command").map((test) => test.target),
            ...list.checks,
          ])
        : []),
    ].flatMap((command) => (command ? [suiteIn(command)] : [])),
  );
  const results = carryResults(kept, scan, config, strict, requestedSuites).map((item, index) => {
    const stored = kept[index]!;
    // Without the ticket nothing says that a command it refused may run now.
    if (!ticket && isRefusedTicketCheck(stored)) return { stored, item: { ...stored } };
    return {
      stored,
      item:
        item.kind === "command" &&
        item.status === "passed" &&
        reopened.has(suiteFailureReason(item.target))
          ? runAgain(item, "A test file that failed in it is not in the repository.")
          : item,
    };
  });
  // What an earlier check refused is judged anew below, and what is refused now
  // never waits for a run, whatever form or entry of an older list it is in.
  const isBarred = ({ stored, item }: (typeof results)[number]): boolean =>
    item.kind !== "file" &&
    ticket !== undefined &&
    (isRefusedTicketCheck(stored) || (item.status === "pending" && isDenied(item.target)));
  const barred = results.filter(isBarred);
  const carried = results.filter((result) => !isBarred(result));
  const failedEarlier = (item: ChangeTestItem): boolean =>
    item.caused === true ||
    (item.status === "failed" && !isPreExistingChangeTestFailure(item)) ||
    item.detail?.includes(FAILED_EARLIER) === true;
  const failedBarred = new Set(
    barred
      .filter(({ stored }) => failedEarlier(stored))
      .map(({ stored }) => refusalKey(stored.target)),
  );
  /**
   * One entry for each file and suite. The older rules tell a check from a
   * command, except where a wrapper can give the same check two forms.
   */
  const keyOf = (kind: ChangeTestItem["kind"], target: string): string => {
    if (kind === "file") return `file\0${target}`;
    const shared = strict || (config.wrappers.length > 0 && isCheck(target));
    return `${shared ? "command" : kind}\0${suiteIn(target)}`;
  };
  // An outside issue may not choose where a wrapper writes, so such a form of it
  // runs without the wrapper.
  const unsafeForms = new Set(
    ticket?.external
      ? ticket.commands.filter(
          (command) => !freeWordsOf(command, config.wrappers).every(insideRepository),
        )
      : [],
  );
  /**
   * The form of a suite to run: the one the project's rules name, else the first
   * one listed. The worker leaves out a form that the scheduler file restricts to
   * other files, unless it was asked for, so that one is no choice then, whichever
   * rule names it.
   */
  const formToRun = (targets: readonly string[], item: Partial<ChangeTestItem>): string => {
    const suite = suiteIn(targets[0]!);
    const asked = strict && strengthOf({ addedBy: "orkestrator", ...item }) === 2;
    const runs = (command: string): boolean =>
      asked ||
      config.restricted.every(
        (rule) => rule.command !== command || changed.some((file) => matchesAny(file, rule.when)),
      );
    const ruled = [
      ...config.checks,
      ...(config.documentation?.checks ?? []),
      ...config.suites.map((rule) => rule.command),
      ...(config.fullSuite ? [config.fullSuite.command] : []),
      ...config.onDemand.map((rule) => rule.command),
    ].filter((command) => suiteIn(command) === suite);
    const listed = targets.map((target) => (unsafeForms.has(target) ? suite : target));
    return ruled.find(runs) ?? listed.find(runs) ?? listed[0]!;
  };
  const { items: earlier, replaced } = mergeSuiteForms({
    items: carried.map(({ item }) => item),
    stored: carried.map(({ stored }) => stored),
    keyOf: (item) => keyOf(item.kind, item.target),
    formToRun,
    // By the older rules a check that is listed as a test stands for one.
    isCheck: (command) => strict && isCheck(command),
    runAgain,
  });
  const requested = (item: ChangeTestItem): boolean =>
    item.ticket === true || isChangeTestHandoverStep(item.addedBy);
  // What failed inside a requested suite stands on its own entry while the
  // suite's says it passed, so one that ran and is still owed outlives a check
  // of a documentation-only change.
  const owed = new Set(
    kept
      .filter(
        (item) =>
          item.headRef !== undefined &&
          item.status !== "passed" &&
          (item.kind === "file" || item.status !== "skipped") &&
          !isPreExistingChangeTestFailure(item),
      )
      .map((item) => replaced.get(item.id) ?? item.id),
  );
  const items = documentationOnly
    ? earlier.filter(
        (item) => item.kind === "check" || (strict && (requested(item) || owed.has(item.id))),
      )
    : earlier;
  const known = new Map(items.map((item) => [keyOf(item.kind, item.target), item]));
  /** The entry that reports each refused command. */
  const refused = new Map<string, ChangeTestItem>();
  /** Runs a suite the on-demand rules had left out. */
  const wake = (item: ChangeTestItem, rerunReason = "A step asked for it by name."): void => {
    item.status = "pending";
    item.rerunReason = rerunReason;
    delete item.detail;
  };
  /** Marks an entry as the ticket's, which the on-demand rules leave out no longer. */
  const askedByTicket = (item: ChangeTestItem): void => {
    item.ticket = true;
    if (item.status === "skipped") wake(item, "The ticket asks for it by name.");
  };
  /** Puts the entry of an earlier refusal back on the list, to be refused again. */
  const unbar = (target: string): ChangeTestItem | undefined => {
    const found = barred.find(({ item }) => item.kind === "command" && item.target === target);
    if (!found) return undefined;
    const item = { ...found.item };
    items.push(item);
    return item;
  };
  const add = (
    kind: ChangeTestItem["kind"],
    target: string,
    addedBy: ChangeTestSource,
    reason: string,
  ): ChangeTestItem => {
    const key = keyOf(kind, target);
    const denies = kind !== "file" && isDenied(target);
    // A refusal is an entry of its own: an older list may hold a result of the
    // same suite in another form, and that stays for as long as it holds.
    const existing = denies
      ? (refused.get(refusalKey(target)) ??
        items.find((item) => item.kind === "command" && item.target === target) ??
        unbar(target))
      : known.get(key);
    if (existing) {
      if (!denies && existing.target !== target) {
        if (strengthOf({ addedBy }) > strengthOf(existing)) {
          existing.addedBy = addedBy;
          if (reason) existing.reason = clip(reason, limits.reason);
          if (strict && isChangeTestHandoverStep(addedBy) && existing.status === "skipped") {
            wake(existing);
          }
        } else if (
          isChangeTestHandoverStep(addedBy) &&
          !isChangeTestHandoverStep(existing.addedBy)
        ) {
          // The ticket's entry is this step's as well, should the forms part again.
          existing.addedBy = addedBy;
        }
        nameForm(items, existing, target, formToRun([existing.target, target], existing));
      }
      // Asked for by name it is a requested entry, whatever listed it first, and
      // the project's on-demand rules no longer leave it out.
      if (strict && kind !== "file" && isChangeTestHandoverStep(addedBy) && !requested(existing)) {
        existing.addedBy = addedBy;
        if (existing.status === "skipped") wake(existing);
      }
      // Listed as a check before, and named as the test it is now.
      if (
        !denies &&
        kind === "command" &&
        existing.kind === "check" &&
        !(strict && isCheck(target))
      ) {
        existing.kind = "command";
      }
      // A test the project asks for is not one of Orkestrator's own finds, also
      // when the search found it first: a long list drops those that have not run.
      if (
        kind === "file" &&
        addedBy === "project-rule" &&
        existing.addedBy === "orkestrator" &&
        existing.headRef === undefined
      ) {
        existing.addedBy = addedBy;
        if (!existing.ticket) existing.reason = clip(reason, limits.reason);
      }
      return existing;
    }
    const item: ChangeTestItem = {
      id: newId(),
      kind,
      target,
      addedBy,
      reason: clip(reason, limits.reason),
      status: "pending",
    };
    if (kind !== "file" && !denies) nameForm(items, item, target, formToRun([target], item));
    items.push(item);
    known.set(key, item);
    return item;
  };

  const untraced = changed.filter(
    (file) =>
      !TRACEABLE_CODE.test(file) &&
      OTHER_CODE.test(file) &&
      !(file.endsWith(".py") && scan.traced?.includes("python")) &&
      !(file.endsWith(".rs") && scan.traced?.includes("rust")),
  );
  // A static check cannot stand for the full suite either.
  const suiteOf = (...commands: Array<string | null | undefined>): string | null =>
    commands.find((command) => command && !(strict && (isCheck(command) || isDenied(command)))) ??
    null;
  const suiteCommand = suiteOf(config.fullSuite?.command, submission.fullSuiteCommand);
  const suiteCommands = [
    config.fullSuite?.command,
    submission.fullSuiteCommand,
    ...handovers.map(({ list }) => list.fullSuiteCommand),
  ].flatMap((command) => (command ? [command] : []));
  const fullSuites = new Set(suiteCommands.map((command) => commandKey(suiteIn(command))));
  const isFullSuite = (command: string): boolean => fullSuites.has(commandKey(suiteIn(command)));
  const suiteChange: SuiteRequestChange = {
    files: changed,
    dependencies: scan.dependencyFiles ?? [],
    isDocumentation: (file) => isDocumentationFile(file, config),
  };
  let namedChecks = 0;
  /** Listed files the project has no known way to run. */
  const needsFilesCommand = new Set<string>();
  const leftOut: string[] = [];
  const runnable = (file: string): boolean =>
    commandRunnerFor(file, config) !== undefined ||
    (submission.testFilesCommand !== null &&
      filesCommandFits(submission.testFilesCommand, described.get(file))) ||
    // One that does not exist is reported as missing. The scan reads how to run
    // it once it is there.
    (missing.has(file) &&
      ((file.endsWith(".py") && scan.traced?.includes("python") === true) ||
        (file.endsWith(".rs") && scan.traced?.includes("rust") === true))) ||
    described.get(file)?.run !== undefined ||
    (scan.bunProject && described.get(file)?.runner === "bun");
  /** Whether a found test would run, without putting it on the list. */
  const canRun = (file: string): boolean => {
    const waived = runnerFor(file, config)?.command === null;
    const waivedBefore = !baseConfig || runnerFor(file, baseConfig)?.command === null;
    return runnable(file) && !(waived && waivedBefore);
  };
  /** `asked` is the entry of a step that names a part of the file; nobody else asks for one. */
  const addFile = (
    file: string,
    addedBy: ChangeTestSource,
    reason: string,
    asked?: SubmittedTest,
  ): void => {
    if (isNoTest(file, addedBy, reason)) return;
    const forbidden = unrunnableReason(file);
    if (forbidden) {
      cannotRun(file, forbidden);
      return;
    }
    if (!runnable(file)) {
      if (addedBy !== "orkestrator") needsFilesCommand.add(file);
      // One whose runner the change itself took away stays, as a gap below.
      else if (!ownWaivers.has(file)) {
        cannotRun(file, "the project does not say how to run them on their own");
        return;
      }
    }
    const isNew = !known.has(keyOf("file", file));
    const who = isChangeTestHandoverStep(addedBy)
      ? `${CHANGE_TEST_SOURCE_LABELS[addedBy]} asked for the whole file.`
      : `${addedBy === "orkestrator" ? "Orkestrator" : "A rule of the project"} asks for the whole file: ${reason}`;
    joinPart(add("file", file, addedBy, reason), asked, isNew, who);
  };

  /** The entry of the full suite, when somebody asked for it and it has yet to run. */
  const pendingFullSuite = (): ChangeTestItem | undefined =>
    items.find(
      (item) => item.kind === "command" && item.status === "pending" && isFullSuite(item.target),
    );
  const fullSuiteRuns = (): boolean => pendingFullSuite() !== undefined;

  /**
   * The full suite, where the project's instructions or the ticket ask for it.
   * The sentence that does is shown with it.
   */
  function addRequestedSuite(): void {
    const requests = quotedRequests(input.state);
    const listed = items.filter((item) => item.kind === "command" && isFullSuite(item.target));
    if (ticket?.fullSuite) {
      const why = `The ticket asks for the full suite: “${ticket.fullSuite}”`;
      if (suiteCommand) {
        const item = listed[0] ?? add("command", suiteCommand, "orkestrator", why);
        askedByTicket(item);
        item.reason = clip(why, limits.reason);
        notes.push(clip(why, limits.note));
      } else {
        notCovered.push(`${why}. It did not run, because no command for it is known.`);
      }
    }
    if (requests.length === 0) {
      const by = listed.find((item) => isChangeTestHandoverStep(item.addedBy) && !item.ticket);
      if (by && !ticket?.fullSuite) {
        notes.push(
          `The full suite is on the list because ${CHANGE_TEST_SOURCE_LABELS[by.addedBy]} named it. It quoted no instruction of the project that asks for it.`,
        );
      }
      return;
    }
    const judged = requests.map((text) => {
      const sameText = (quote: { text: string }): boolean => quote.text === text;
      const found = scan.quotes?.find(sameText);
      // Each place that holds the words may set a condition of its own, and one
      // that asks for this change is enough.
      const places = [
        ...(found?.passages ?? []).map((passage) => ({
          where: passage.file,
          sentence: sentenceAround(text, passage),
        })),
        ...(ticket?.quoted?.find(sameText)?.passages ?? []).map((passage) => ({
          where: "The ticket",
          sentence: sentenceAround(text, passage),
        })),
      ];
      if (places.length === 0) places.push({ where: found?.file ?? "", sentence: text });
      const asking = places.find(({ sentence }) =>
        asksForThisChange(sentence, suiteChange, suiteCommands),
      );
      return { text, ...(asking ?? places[0]!), asking: asking !== undefined };
    });
    // The newest sentence that holds for this change is the one to show.
    const holding = judged.findLast((entry) => entry.asking);
    if (!holding) {
      refuseSuite(judged.at(-1)!, listed);
      return;
    }
    const { text: request, where } = holding;
    // The one the later checks go by, whatever a newer step quoted beside it.
    submission.fullSuiteRequest = request;
    const why = where
      ? `${where} asks for the full suite: “${request}”`
      : `A step quotes this request for the full suite: “${clip(request, 400)}” ${NOT_FOUND}, so it may come from the ticket.`;
    if (!suiteCommand && listed.length === 0) {
      notCovered.push(`${why} It did not run, because no command for it is known.`);
      return;
    }
    const by = handovers.find(({ list }) => list.fullSuiteRequest === request)?.by ?? submittedBy;
    const item = listed[0] ?? add("command", suiteCommand!, by, why);
    if (!item.ticket) item.reason = clip(why, limits.reason);
    notes.push(clip(why, limits.note));
  }

  /**
   * Takes the full suite off the list again when the quoted sentence asks for
   * it for other changes only. The project's rules may still add it. A project
   * that cannot run less keeps it, because nothing else would test the change.
   */
  function refuseSuite(
    quoted: { where: string; sentence: string },
    listed: readonly ChangeTestItem[],
  ): void {
    if (ticket?.fullSuite) return;
    const quote = `“${clip(quoted.sentence, 250)}”`;
    const said = quoted.where
      ? `${quoted.where} says ${quote}`
      : `A step quotes ${quote} ${NOT_FOUND}.`;
    const unasked = `${said} Nothing in the changed files shows that this asks for the full suite for this change`;
    const runsLess =
      submission.testFilesCommand !== null ||
      scan.bunProject ||
      [...described.keys()].some(runnable) ||
      (scan.rust ?? []).some((entry) => entry.hasTests) ||
      items.some(
        (item) => item.kind !== "check" && !isRefusedTicketCheck(item) && !listed.includes(item),
      );
    if (!runsLess) {
      if (listed.length > 0) {
        notes.push(
          clip(
            `${unasked}. It runs all the same, because the project has no way to run fewer tests.`,
            limits.note,
          ),
        );
      }
      return;
    }
    for (const item of listed) {
      if (item.ticket || item.status !== "pending") continue;
      items.splice(items.indexOf(item), 1);
      known.delete(keyOf(item.kind, item.target));
    }
    notes.push(
      clip(
        `${unasked}, so it was not added. A \`suites\` rule in ${CHANGE_TEST_RULES_FILE} can say exactly which files need it.`,
        limits.note,
      ),
    );
  }

  /** The test files on the list, and those the project's rules are about to add. */
  function listedTests(): ListedTests {
    const requestedFiles = new Set(
      config.tests
        .filter((rule) => changed.some((file) => matchesAny(file, rule.when)))
        .flatMap((rule) => rule.files),
    );
    const found = new Set<string>();
    for (const item of items) {
      if (item.kind !== "file") continue;
      // A part is not the whole test, which Orkestrator may find as well.
      if (changeTestPart(item)) continue;
      const own = item.addedBy === "orkestrator" && item.ticket !== true;
      (own ? found : requestedFiles).add(item.target);
    }
    return { requested: requestedFiles, found };
  }

  /** Tests the project's rules tie to the changed files. */
  function addRuledTests(): void {
    const absent = new Set<string>();
    for (const rule of config.tests) {
      const match = changed.find((file) => matchesAny(file, rule.when));
      if (!match) continue;
      for (const file of rule.files) {
        if (deleted.has(file)) continue;
        if (!described.has(file)) absent.add(file);
        else {
          addFile(
            file,
            "project-rule",
            rule.reason
              ? `${rule.reason} (${match})`
              : `The project runs it when ${match} changes.`,
          );
        }
      }
    }
    if (absent.size > 0) {
      notCovered.push(
        `The project's test rules name files that are not in the repository: ${names([...absent])}.`,
      );
    }
  }

  /** Cargo runs the tests of a package, so a change adds the packages it is in. */
  function addRustPackages(): void {
    const reached = scan.rust ?? [];
    const withTests = reached.filter((entry) => entry.hasTests);
    // An edited package always runs. The limit is for those a shared file reaches.
    const edited = withTests.filter((entry) => !entry.dependency && !entry.sample);
    const shared = [
      ...withTests.filter((entry) => entry.dependency),
      ...withTests.filter((entry) => entry.sample),
    ];
    const running = [...edited, ...shared.slice(0, RUST_PACKAGES)];
    for (const entry of running) {
      const file = (doctests: boolean): ChangeTestScan["files"][number] => ({
        file: entry.via,
        package: entry.name,
        runner: "cargo",
        run: {
          command: entry.command.replace(/^cd .+? && (?=cargo )/, ""),
          cwd: entry.workspace,
          args: [],
          byDefault: true,
          ...(doctests ? { doctests: true } : {}),
        },
      });
      const covered = (doctests: boolean): boolean =>
        coveringCommand(file(doctests), items, config, isFullSuite) !== undefined;
      if (covered(entry.doctests === true)) continue;
      if (entry.doctests && covered(false)) {
        add(
          "command",
          `${entry.command} --doc`,
          "orkestrator",
          `A listed command runs the tests of the Rust package ${entry.name}, but not its documentation examples.`,
        );
        continue;
      }
      add(
        "command",
        entry.command,
        "orkestrator",
        entry.dependency
          ? `The Rust package ${entry.name} uses a dependency that ${entry.via} changes.`
          : entry.sample
            ? `${entry.name} stands for its workspace, whose settings change in ${entry.via}.`
            : `The change edits the Rust package ${entry.name} (${entry.via}).`,
      );
    }
    const rest = shared.slice(RUST_PACKAGES);
    if (rest.length > 0) {
      notCovered.push(
        `${rest.length} more Rust ${rest.length === 1 ? "package uses" : "packages use"} a dependency or a setting the change moves: ${names(
          rest.map((entry) => entry.name),
          20,
        )}. They are left to a full run.`,
      );
    }
    const runs = new Set(running.map((entry) => entry.directory));
    const dependents = new Map(
      reached
        .filter((entry) => !entry.dependency && !entry.sample)
        .flatMap((entry) => entry.dependents)
        .filter(({ directory }) => !runs.has(directory))
        .map(({ directory, name }) => [directory, name] as const),
    );
    if (dependents.size > 0 && !fullSuiteRuns()) {
      notCovered.push(
        `Rust packages that only depend on the changed ones were not tested: ${names([...dependents.values()])}.`,
      );
    }
  }

  // The ticket's own checks come first, whatever else decides the list.
  const refusals = refusedChecks.map(({ text, why, command }) => ({
    text,
    why,
    commands: [command ?? text],
  }));
  if (refusals.length > MAX_REFUSED) {
    const rest = refusals.splice(MAX_REFUSED - 1);
    refusals.push({
      text: `${rest.length} more commands the ticket names: ${rest.map(({ text }) => clip(text, 100)).join("; ")}`,
      why: "the ticket names too many commands that cannot run as written",
      commands: rest.flatMap(({ commands }) => commands),
    });
  }
  for (const { text, why, commands } of refusals) {
    const target = clip(text, limits.command);
    const item = add("command", target, "orkestrator", TICKET_REASON);
    for (const command of commands) refused.set(refusalKey(command), item);
    const failed =
      failedEarlier(item) ||
      [target, ...commands].some((command) => failedBarred.has(refusalKey(command)));
    item.ticket = true;
    delete item.otherForms;
    delete item.rerunReason;
    delete item.runId;
    delete item.commandId;
    item.status = "unfinished";
    item.headRef = scan.head;
    item.detail = clip(`Not run: ${why}.${failed ? ` ${FAILED_EARLIER}` : ""}`, limits.note);
    recordGap(item);
  }
  for (const command of ticket?.commands ?? []) {
    if (outside(command)) continue;
    const kind = isCheck(command) ? "check" : "command";
    const agents = handovers
      .flatMap(({ by, list }) =>
        list.tests.map((test) => ({ by, target: test.target, reason: test.reason })),
      )
      .find((test) => suiteIn(test.target) === suiteIn(command));
    const item = add(kind, command, agents?.by ?? "orkestrator", agents?.reason ?? "");
    if (!item.ticket) {
      askedByTicket(item);
      item.reason = clip(`${TICKET_REASON} ${item.reason}`.trim(), limits.reason);
      // Asked for, it runs in the form of an on-demand rule too.
      nameForm(items, item, item.target, formToRun([item.target], item));
    }
  }
  // What an earlier check left out stays named, until the file is gone or a rule
  // or an edit makes a test of it.
  for (const { target, addedBy, reason } of input.state.leftOut ?? []) {
    if (!described.has(target) || isNoTest(target, addedBy, reason)) continue;
    if (!documentationOnly || strict) addFile(target, addedBy, reason);
  }
  if (!documentationOnly || strict) {
    const directories = new Map(scan.directories.map((entry) => [entry.path, entry.files]));
    for (const { by, list } of handovers) {
      for (const test of list.tests) {
        if (test.kind === "command") {
          if (strict && isCheck(test.target)) {
            namedChecks += 1;
            add("check", test.target, by, test.reason);
            continue;
          }
          const rule = config.onDemand.find((entry) => entry.command === test.target);
          if (
            !strict &&
            rule &&
            !changed.some((file) => matchesAny(file, rule.when)) &&
            !known.has(keyOf("command", test.target))
          ) {
            // The worker would skip it, so it cannot stand for a test.
            leftOut.push(test.target);
            continue;
          }
          add("command", test.target, by, test.reason);
        } else if (directories.has(test.target)) {
          for (const file of directories.get(test.target)!) addFile(file, by, test.reason);
        } else if (!deleted.has(test.target)) {
          addFile(test.target.replace(/\/+$/, ""), by, test.reason, test);
        }
      }
    }
    if (namedChecks > 0) {
      notes.push(
        "A listed command that only formats, lints or type checks does not count as a test. It runs with the project's checks.",
      );
    }
  }
  if (!documentationOnly || strict) addRequestedSuite();
  const selected = documentationOnly
    ? { tests: [], left: [] }
    : selectTests(scan, new Set(config.tests.flatMap((rule) => rule.files)), canRun, listedTests());
  if (!documentationOnly) {
    for (const test of selected.tests) addFile(test.file, "orkestrator", test.reason);
    addRuledTests();
    for (const rule of [...config.suites, ...config.onDemand]) {
      const match = changed.find((file) => matchesAny(file, rule.when));
      if (!match) continue;
      add(
        strict && isCheck(rule.command) ? "check" : "command",
        rule.command,
        "project-rule",
        rule.reason ? `${rule.reason} (${match})` : `The project runs it when ${match} changes.`,
      );
      if (config.suites.includes(rule)) {
        notes.push(
          clip(
            `The list grew to include \`${rule.command}\` because ${match} changed.`,
            limits.note,
          ),
        );
      }
    }
    addRustPackages();
    if (!fullSuiteRuns()) notCovered.push(...selected.left);
    notCovered.push(...(scan.unread ?? []));
    for (const { file, names: changedNames } of scan.indirect ?? []) {
      notCovered.push(
        `${file} changes packages that no package of this project names (${names(changedNames)}), so nothing says which tests use them.`,
      );
    }
  } else {
    notes.push(
      items.some((item) => item.kind !== "check")
        ? "Only documentation changed, so Orkestrator added no code tests of its own. The tests the ticket or a step asked for run."
        : "Only documentation changed, so no code test runs.",
    );
  }

  // Format, lint and type checks run once per code state.
  // Those every step handed over are requested checks, beside the project's
  // own; the earlier ones are on the list already.
  const handedChecks = strict
    ? [...new Set([...handovers.flatMap(({ list }) => list.checks), ...submission.checks])]
    : submission.checks;
  const projectChecks = documentationOnly
    ? (config.documentation?.checks ??
      config.checks.filter((check) => DOCUMENTATION_CHECK.test(check)))
    : config.checks;
  const projectDecides =
    config.checks.length > 0 || (documentationOnly && config.documentation !== undefined);
  const checks = strict
    ? [...new Set([...projectChecks, ...handedChecks])]
    : projectDecides
      ? projectChecks
      : handedChecks.filter((check) => !documentationOnly || DOCUMENTATION_CHECK.test(check));
  const wanted = new Set(checks.map(suiteIn));
  // A rule may name a static check for the files it watches.
  if (strict && !documentationOnly) {
    for (const rule of [...config.suites, ...config.onDemand]) {
      if (isCheck(rule.command) && changed.some((file) => matchesAny(file, rule.when))) {
        wanted.add(suiteIn(rule.command));
      }
    }
  }
  const baseChecks = new Set(
    [
      ...(baseConfig?.checks ?? []),
      ...(baseConfig?.documentation?.checks ?? []),
      ...(baseConfig ? [...baseConfig.suites, ...baseConfig.onDemand] : []).map(
        (rule) => rule.command,
      ),
    ].map(suiteIn),
  );
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind !== "check" || wanted.has(suiteIn(item.target))) continue;
    // Nor can the change's own edit of the rules drop a check that blocks it.
    const ruledOut = owed.has(item.id) && baseChecks.has(suiteIn(item.target));
    if (!strict || !(requested(item) || ruledOut)) {
      items.splice(index, 1);
      known.delete(keyOf(item.kind, item.target));
    }
  }
  for (const check of checks) {
    const by = strict
      ? handovers.findLast(({ list }) =>
          list.checks.some((entry) => suiteIn(entry) === suiteIn(check)),
        )?.by
      : undefined;
    // Listed as a test already, so it does not run twice.
    if (strict && (isDenied(check) || known.get(keyOf("command", check))?.kind === "command")) {
      if (by) add("command", check, by, "");
      continue;
    }
    const ruled = config.declared && (!strict || projectChecks.includes(check));
    add(
      "check",
      check,
      by ?? (ruled ? "project-rule" : submittedBy),
      "The project's own check of the finished change.",
    );
  }
  if (!documentationOnly && checks.length === 0) {
    notCovered.push("No format, lint or type check command is known for this project.");
  }

  // Entries of earlier lists are not looked up again above.
  if (baseConfig) {
    for (const item of items) {
      if (item.kind !== "file") continue;
      unrunnableReason(item.target);
      // A newer list may say how to run one that had no command.
      if (
        item.gap &&
        item.runId === undefined &&
        ownWaivers.has(item.target) &&
        !missing.has(item.target)
      ) {
        item.status = "pending";
        delete item.gap;
        delete item.detail;
      }
    }
  }
  if (ownWaivers.size > 0) {
    notes.push(
      clip(
        `The change's own edit of the test rules says these cannot run here, but the target branch's rules do not, so they stay on the list: ${names([...ownWaivers])}. One that does not pass is a gap.`,
        limits.note,
      ),
    );
  }

  const unlisted = shortenLongList(items, notCovered);
  widenParts(items, input.state, scan);
  coverByCommands(items, described, config, isFullSuite);
  for (const item of items) {
    if (!item.coveredBy || !changeTestPart(item)) continue;
    const command = items.find((entry) => entry.id === item.coveredBy);
    runWhole(item, `\`${clip(command?.target ?? "A listed command", 200)}\` runs all of it.`);
  }

  for (const item of items) {
    if (item.kind !== "file" || !missing.has(item.target)) continue;
    // A suite's result at this commit says more, and a recorded gap says the same.
    if (strict && item.headRef === scan.head && (item.gap || item.status === "failed")) {
      continue;
    }
    item.status = "unfinished";
    item.headRef = scan.head;
    item.detail = "There is no such file in the repository.";
    delete item.part?.passed;
    // A Fix took the failing file away and names it no more. No other Fix can
    // make it pass, so it is reported instead of going round again.
    if (
      strict &&
      item.caused &&
      (newest !== undefined || item.fixAsked) &&
      !relisted.has(`file\0${item.target}`)
    ) {
      item.detail = REMOVED_FAILURE;
      item.gap = item.detail;
    }
  }
  // Without a runner of its own, only a suite can still run a waived test.
  for (const item of items) {
    if (item.kind !== "file" || item.status !== "pending" || item.coveredBy) continue;
    if (!ownWaivers.has(item.target) || needsFilesCommand.has(item.target)) continue;
    if (runnable(item.target)) continue;
    item.waived = true;
    item.status = "unfinished";
    item.headRef = scan.head;
    item.detail = NO_FILE_COMMAND;
    recordGap(item);
  }

  const leftOutNote =
    notTests.size === 0
      ? undefined
      : `Left out: ${names([...notTests.keys()])}. A step named ${notTests.size === 1 ? "it as a test, but it is" : "them as tests, but they are"} none that the project's test runner accepts. If that is wrong, say how to run ${notTests.size === 1 ? "it" : "them"} under \`runners\` in \`${CHANGE_TEST_RULES_FILE}\`.`;
  if (leftOutNote) notCovered.unshift(leftOutNote);
  notCovered.unshift(
    ...(ticket?.notRunnable ?? []).map(
      ({ text, why }) => `The ticket asks for “${clip(text, 200)}”: not run, because ${why}.`,
    ),
  );
  if (!documentationOnly || strict) {
    for (const [why, files] of unrunnable) {
      const unique = [...new Set(files)];
      notCovered.push(`${names(unique)}: not run, because ${why}.`);
    }
    for (const command of new Set(leftOut)) {
      notCovered.push(
        `\`${command}\`: not run, because the project runs it only when other files change.`,
      );
    }
  }
  if (!documentationOnly) {
    for (const item of items) {
      const note = leftOutSuiteNote(item);
      if (note) notCovered.push(note);
    }
    if (scan.untested.length > 0) {
      notCovered.push(`No test uses these changed files directly: ${names(scan.untested)}.`);
    }
    if (untraced.length > 0) {
      notCovered.push(
        `Orkestrator cannot trace tests for ${names(untraced)}, so it relied on the handed-over list and the project's rules there.`,
      );
    }
    if (scan.browserTestCount > 0) {
      notCovered.push(
        "Browser tests drive the whole app, so Orkestrator cannot tell which of them a change affects. It relied on the handed-over list and the project's rules for those.",
      );
    }
    if (scan.testFileCount === 0) {
      notCovered.push(
        "Orkestrator found no JavaScript, TypeScript, Python or Rust tests in this project, so it could not check the handed-over list.",
      );
    }
    if (scan.incomplete) {
      notCovered.push(
        "The search for tests that use the change ran out of time, so some may be missing from the list.",
      );
    }
    notCovered.push(...submission.notCovered);
  }

  // A suite the rules left out ran nothing, so it does not stand for a test.
  // Neither does a command of the ticket that cannot run.
  const tests = items.filter(
    (item) =>
      item.kind !== "check" && leftOutSuiteNote(item) === undefined && !isRefusedTicketCheck(item),
  );
  const named = tests.some(requested);
  const editsCode = changed.some(
    (file) =>
      TRACEABLE_CODE.test(file) || OTHER_CODE.test(file) || scan.globalChanges.includes(file),
  );
  const reason = newest?.list.noTestsReason ?? submission.noTestsReason;
  // The handed-over list has to name a test for a change to code, even where
  // tracing found some: only the author knows what else the change needs.
  let problem: string | undefined;
  if (!documentationOnly && !named && (editsCode || !reason)) problem = EMPTY_TEST_LIST_PROBLEM;
  else if (needsFilesCommand.size > 0) problem = NO_TEST_FILES_COMMAND_PROBLEM;
  // Asked once and answered with a reason, or nobody to ask: the change goes on
  // with what Orkestrator and the project's rules found. That has to be
  // something, and code tracing cannot follow needs a rule or a named test of
  // its own.
  const unruledCode = untraced.filter(
    (file) =>
      ![...config.suites, ...config.onDemand].some(
        (rule) => !(strict && isCheck(rule.command)) && matchesAny(file, rule.when),
      ),
  );
  const asked = input.state.listProblem !== undefined || input.state.listAsked === true;
  const why = asked || input.withoutList ? reason || input.withoutList : undefined;
  if (problem === EMPTY_TEST_LIST_PROBLEM && why && tests.length > 0 && unruledCode.length === 0) {
    problem = undefined;
    notCovered.unshift(
      `No step named a test for this change, so only the tests Orkestrator found run. The reason given: ${why}`,
    );
  }
  let noTestsReason: string | undefined;
  if (strict && !documentationOnly && tests.length === 0) {
    // A project without a single test cannot be asked to name one.
    const ruled =
      suiteCommand !== null ||
      [...config.suites, ...config.onDemand].some((rule) => !isCheck(rule.command));
    const bare = scan.testFileCount === 0 && scan.browserTestCount === 0 && !ruled;
    if (problem === EMPTY_TEST_LIST_PROBLEM && why && reason && bare) {
      problem = undefined;
    }
    if (!problem && reason) {
      noTestsReason = clip(reason, limits.note);
    }
  }
  // Nobody corrects the list any more: it runs as far as it goes, and what it
  // lacks is a gap instead of the end of the workflow.
  let listGap: string | undefined;
  if (strict && problem && (asked || input.noCorrection)) {
    if (problem === EMPTY_TEST_LIST_PROBLEM) {
      listGap = clip(
        `No step named a test for this change to code.${reason ? ` The reason given: ${reason}` : ""}`,
        limits.note,
      );
    }
    problem = undefined;
    for (const item of items) {
      if (item.kind !== "file" || item.status !== "pending" || item.coveredBy) continue;
      if (!needsFilesCommand.has(item.target)) continue;
      item.status = "unfinished";
      item.headRef = scan.head;
      item.detail = NO_FILE_COMMAND;
      item.gap = item.detail;
    }
  }
  if (unlisted > 0) {
    const why = `The list names ${unlisted.toLocaleString("en-US")} more test files than a record holds, and those did not run. Name a command that runs them instead.`;
    notCovered.unshift(why);
    if (strict) listGap ??= why;
  }
  if (strict) {
    for (const item of items) {
      if (item.kind === "file" && ownWaivers.has(item.target)) item.waived = true;
      else delete item.waived;
    }
  }
  for (const { target, otherForms } of items) {
    if (!otherForms) continue;
    const forms = otherForms.map((form) => `\`${form}\``).join(" and ");
    notes.push(
      clip(
        `\`${target}\` was also listed as ${forms}. That is the same suite, so it has one entry, and its result counts for each.`,
        limits.note,
      ),
    );
  }
  const how = howListed(items, selected.tests);
  if (how) notes.unshift(clip(how, limits.note));
  const correctionOpen = !named || needsFilesCommand.size > 0;

  const {
    handovers: _checked,
    submission: _earlier,
    noTestsReason: _reason,
    listGap: _gap,
    listAsked: _asked,
    listProblem,
    suiteFiles: _size,
    leftOut: _leftOut,
    ...rest
  } = input.state;
  const state: ChangeTestState = {
    ...rest,
    status: "listed",
    headRef: scan.head,
    items,
    // Without a test the scan recognises, the size of the suite is unknown.
    ...(scan.testFileCount > 0 ? { suiteFiles: scan.testFileCount } : {}),
    notes: notes.slice(0, limits.notes),
    notCovered: [...new Set(notCovered)]
      .slice(0, limits.notes)
      .map((entry) => clip(entry, limits.note)),
    submission,
    ...(noTestsReason ? { noTestsReason } : {}),
    ...(listGap ? { listGap } : {}),
    // The next list names only what is to run, so the note would go with it.
    ...(notTests.size > 0
      ? { leftOut: [...notTests.values()].slice(0, limits.requestedItems) }
      : {}),
    // Kept until a step names a test, so the correction is asked for once.
    ...(strict
      ? asked && correctionOpen
        ? { listAsked: true as const }
        : {}
      : !named && listProblem !== undefined
        ? { listProblem }
        : {}),
  };
  // Whoever corrects the list has to know why the one test it named does not count.
  if (problem === EMPTY_TEST_LIST_PROBLEM && leftOutNote) {
    problem = clip(`${problem} ${leftOutNote}`, limits.note);
  }
  return { state, config, documentationOnly, ...(problem ? { problem } : {}) };
}

/** How the tests came onto the list, by who or what put them there. */
function howListed(items: ChangeTestItem[], found: readonly SelectedTest[]): string | undefined {
  const tests = items.filter((item) => item.kind !== "check");
  const parts = (["build", "prepare", "fix"] as const).flatMap((step) => {
    const count = tests.filter((item) => item.addedBy === step && !item.ticket).length;
    return count > 0 ? [`${count} named by ${CHANGE_TEST_SOURCE_LABELS[step]}`] : [];
  });
  const asked = tests.filter((item) => item.ticket).length;
  if (asked > 0) parts.unshift(`${asked} named by the ticket`);
  const own = new Set(
    tests
      .filter((item) => item.addedBy === "orkestrator" && !item.ticket)
      .map(({ target }) => target),
  );
  const chosen = found.filter(({ file }) => own.has(file));
  parts.push(...howChosen(chosen));
  const rest = own.size - chosen.length;
  if (rest > 0) parts.push(`${rest} added by Orkestrator for another reason`);
  const ruled = tests.filter((item) => item.addedBy === "project-rule" && !item.ticket).length;
  if (ruled > 0) parts.push(`${ruled} by the project's rules`);
  return parts.length > 0 ? `Where the tests came from: ${parts.join(", ")}.` : undefined;
}

/**
 * A long list keeps the nearest of the tests Orkestrator found. What was asked
 * for by name and what has a result stays, up to what a record can hold at all.
 * Returns how many requested tests are past that, which is a gap.
 */
function shortenLongList(items: ChangeTestItem[], notCovered: string[]): number {
  const { items: found, requestedItems } = CHANGE_TEST_LIMITS;
  const files = items.filter((item) => item.kind === "file");
  // Found and not run yet, nearest first.
  const isOwn = (item: ChangeTestItem): boolean =>
    item.addedBy === "orkestrator" &&
    item.ticket !== true &&
    item.status === "pending" &&
    item.headRef === undefined;
  const own = files.filter(isOwn);
  const nearest = own.splice(0, Math.max(0, found - (files.length - own.length)));
  // Results first, so a repair never loses the failure it has to answer for.
  const rank = (item: ChangeTestItem): number => (item.headRef === undefined ? 1 : 0);
  const over = files
    .filter((item) => !isOwn(item))
    .sort((left, right) => rank(left) - rank(right))
    .slice(requestedItems);
  if (own.length > 0) {
    notCovered.push(
      `The change needs more tests than a list holds, so the ${nearest.length.toLocaleString("en-US")} nearest that Orkestrator found run and ${own.length.toLocaleString("en-US")} are left to a full run.`,
    );
  }
  const dropped = new Set([...own, ...over]);
  if (dropped.size > 0) {
    const kept = items.filter((item) => !dropped.has(item));
    items.length = 0;
    for (const item of kept) items.push(item);
  }
  return over.length;
}

/** The waiting command that runs this file anyway. */
function coveringCommand(
  file: ChangeTestScan["files"][number],
  items: readonly ChangeTestItem[],
  config: ChangeTestConfig,
  isFullSuite: (command: string) => boolean,
): ChangeTestItem | undefined {
  return items.find((item) => {
    if (item.kind !== "command" || item.status !== "pending") return false;
    if (config.fullSuite && isFullSuite(item.target)) {
      return (
        matchesAny(file.file, config.fullSuite.covers) &&
        !matchesAny(file.file, config.fullSuite.except)
      );
    }
    return isFullSuite(item.target)
      ? fullSuiteCovers(unwrapped(item.target, config.wrappers), file)
      : commandCovers(unwrapped(item.target, config.wrappers), file) === true;
  });
}

/**
 * Files a listed command runs anyway are not run on their own as well. Only
 * pending files are taken over: a file with a result of its own keeps it.
 */
function coverByCommands(
  items: ChangeTestItem[],
  described: ReadonlyMap<string, ChangeTestScan["files"][number]>,
  config: ChangeTestConfig,
  isFullSuite: (command: string) => boolean,
): void {
  for (const item of items) {
    if (item.kind !== "file" || item.status !== "pending") continue;
    delete item.coveredBy;
    const file = described.get(item.target);
    const command = file && coveringCommand(file, items, config, isFullSuite);
    if (command) item.coveredBy = command.id;
  }
}
